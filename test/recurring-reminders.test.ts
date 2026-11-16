import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { commandFixture } from './reminder-fixture.ts';
import { recurring, type RecurringOptions } from './recurring-reminder-contract.ts';
import type { StateStore } from '../src/state-store.ts';
import { dirname, join } from 'node:path';
import { createServicePorts } from '../src/service-host.ts';

const text = 'Буквальний текст\n$HOME `не виконувати` — всі проєкти';
const epoch = Date.parse('2026-11-16T12:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
const input = { to: 'main', text, every: 1200, at: iso(epoch) };

async function fixture(t: TestContext) {
  const f = await commandFixture(t);
  f.time(epoch - 1);
  const main = f.session('main');
  const worker = f.session('worker', { result: { status: 'succeeded', response: 'done', proof: {} } });
  const wakes = new Map<number, () => Promise<void>>();
  let sequence = 0;
  const make = (store: StateStore = f.store, deliver: RecurringOptions['deliver'] = f.ports().deliver!) => recurring({
    store, now: f.now, nextId: () => `recurring-${++sequence}`, deliver,
    schedule: (at, wake) => { wakes.set(at, wake); return () => { wakes.delete(at); }; },
  });
  const service = make();
  t.after(() => service.stop());
  // Drive scheduled callbacks, never invoke a CLI command to advance delivery.
  const advance = async (time: number) => {
    f.time(time);
    const due = [...wakes].filter(([at]) => at <= time);
    for (const [at, wake] of due) { wakes.delete(at); await wake(); }
  };
  return { ...f, main, worker, make, service, advance, wakes };
}

test('recurring: SQLite reopen preserves literal payload, ID and normalized first deadline', async t => {
  const f = await fixture(t);
  const row = f.service.add({ ...input, at: '2026-11-16T14:00:00+02:00' });
  assert.deepEqual(row, { id: row.id, target: 'main', text, periodSeconds: 1200, nextAt: iso(epoch) });
  assert.ok(row.id);
  assert.deepEqual(f.make(f.separateProcess()).list(), [row]);
});

test('recurring: author succeeds and one-shot activate/close/close-all/reassign do not change recurring rows', async t => {
  const f = await fixture(t);
  const row = f.service.add(input);
  const one = f.reminders.add({ to: 'worker', text: 'one shot', at: iso(epoch + 1000) });
  f.reminders.reassign(one.id, 'main');
  f.reminders.activate(one.id);
  f.reminders.close(one.id, 'done');
  await f.command('reminder close-all', { createdFor: 'main', reason: 'done' });
  f.finish(f.worker);
  assert.deepEqual(f.make(f.separateProcess()).list(), [row]);
  await f.service.recover();
  await f.advance(epoch);
  assert.equal(f.deliveries.filter(item => item.text === text && item.accepted).length, 1);
});

test('recurring: idle-free service clock delivers every 1200 seconds without CLI and without drift', async t => {
  const f = await fixture(t);
  f.service.add(input);
  await f.service.recover();
  assert.equal(f.deliveries.length, 0);
  await f.advance(epoch);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].text, text);
  assert.deepEqual(f.deliveries[0].sender, { kind: 'system' });
  assert.equal(f.deliveries[0].to, 'main');
  assert.equal(f.service.list()[0].nextAt, iso(epoch + 1200_000));
  await f.advance(epoch + 1200_000);
  assert.equal(f.deliveries.length, 2);
});

test('recurring: stop/start after missed periods sends one current message on the original grid', async t => {
  const f = await fixture(t);
  const row = f.service.add(input);
  await f.service.recover();
  await f.service.stop();
  await f.advance(epoch + 3 * 1200_000 + 7000);
  assert.equal(f.deliveries.length, 0);
  const restarted = f.make(f.separateProcess());
  t.after(() => restarted.stop());
  await restarted.recover();
  assert.equal(f.deliveries.length, 1);
  assert.equal(restarted.list()[0].id, row.id);
  assert.equal(restarted.list()[0].nextAt, iso(epoch + 4 * 1200_000));
  await restarted.recover();
  assert.equal(f.deliveries.length, 1);
});

test('recurring: absent main and refused native receipt preserve deadline until accepted by current main', async t => {
  const f = await fixture(t);
  const row = f.service.add(input);
  f.finish(f.main);
  f.time(epoch);
  await f.service.recover();
  assert.equal(f.service.list()[0].nextAt, row.nextAt);
  assert.equal(f.deliveries.filter(item => item.accepted).length, 0);
  const replacement = f.session('main');
  assert.notEqual(replacement.runId, f.main.runId);
  f.accept(() => false);
  await f.service.stop();
  const retry = f.make(f.separateProcess());
  t.after(() => retry.stop());
  await retry.recover();
  assert.equal(retry.list()[0].nextAt, row.nextAt);
  f.accept(() => true);
  // Retry via the scheduler, with no CLI or idle notification.
  const nextWake = Math.min(...f.wakes.keys());
  assert.ok(Number.isFinite(nextWake));
  await f.advance(nextWake);
  assert.equal(f.deliveries.filter(item => item.accepted).length, 1);
  assert.ok(Date.parse(retry.list()[0].nextAt) > f.now());
});

test('recurring: explicit agent address does not retarget a replacement run', async t => {
  const f = await fixture(t);
  const row = f.service.add({ ...input, to: 'worker' });
  f.finish(f.worker);
  f.session('worker');
  f.time(epoch);
  await f.service.recover();
  assert.equal(f.deliveries.filter(item => item.accepted).length, 0);
  assert.equal(f.service.list()[0].nextAt, row.nextAt);
});

test('recurring: partial update preserves deadline as new grid; invalid updates are atomic', async t => {
  const f = await fixture(t);
  const row = f.service.add(input);
  const changed = f.service.update(row.id, { every: 0.25, text: 'new' });
  assert.deepEqual(changed, { ...row, periodSeconds: 0.25, text: 'new' });
  for (const patch of [{}, { every: 0 }, { every: -1 }, { every: Infinity }, { every: NaN }, { at: '2026-11-16T12:00:00' }, { at: 'invalid' }]) {
    assert.throws(() => f.service.update(row.id, patch));
    assert.deepEqual(f.service.list(), [changed]);
  }
  assert.throws(() => f.service.update('missing', { text: 'x' }));
  assert.deepEqual(f.service.list(), [changed]);
  f.service.update(row.id, { at: iso(epoch - 2000), to: 'worker' });
  f.time(epoch);
  await f.service.recover();
  assert.equal(f.deliveries[0].to, 'worker');
  assert.equal(f.service.list()[0].nextAt, iso(epoch + 250));
});

test('recurring: finite positive periods have no arbitrary minimum or maximum', async t => {
  const f = await fixture(t);
  for (const every of [0.001, 0.5, 1200, 315360000]) {
    const row = f.service.add({ ...input, every });
    assert.equal(row.periodSeconds, every);
  }
});

function barrier() {
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { finish = resolve; });
  return { entered, enter, released, finish };
}

for (const operation of ['update', 'remove', 'claim'] as const) {
  test(`recurring: concurrent ${operation} through another SQLite handle fences stale acceptance`, async t => {
    const f = await fixture(t);
    const gate = barrier();
    const attempts: string[] = [];
    const deliver: RecurringOptions['deliver'] = async request => {
      attempts.push(request.text);
      gate.enter();
      await gate.released;
      return { accepted: true, receiptId: 'native-receipt' };
    };
    const row = f.service.add(input);
    const first = f.make(f.separateProcess(), deliver);
    const second = f.make(f.separateProcess(), deliver);
    t.after(() => first.stop());
    t.after(() => second.stop());
    f.time(epoch);
    const delivery = first.recover();
    try {
      await gate.entered;
      if (operation === 'update') second.update(row.id, { text: 'replacement', at: iso(epoch + 5000), every: 60 });
      if (operation === 'remove') second.remove(row.id);
      if (operation === 'claim') await second.recover();
    } finally { gate.finish(); }
    await delivery;
    assert.deepEqual(attempts, [text]);
    if (operation === 'remove') assert.deepEqual(second.list(), []);
    if (operation === 'update') {
      assert.deepEqual(second.list(), [{ ...row, text: 'replacement', nextAt: iso(epoch + 5000), periodSeconds: 60 }]);
      f.time(epoch + 5000);
      await f.service.recover();
      assert.equal(f.deliveries.at(-1)?.text, 'replacement');
    }
    if (operation === 'claim') {
      assert.equal(second.list()[0].nextAt, iso(epoch + 1200_000));
      await first.stop();
      await second.stop();
      const recovered = f.make(f.separateProcess(), deliver);
      t.after(() => recovered.stop());
      await recovered.recover();
      assert.deepEqual(attempts, [text]);
    }
  });
}

test('recurring: successful remove prevents any new scheduled delivery', async t => {
  const f = await fixture(t);
  const row = f.service.add(input);
  await f.service.recover();
  f.service.remove(row.id);
  await f.advance(epoch + 10 * 1200_000);
  assert.deepEqual(f.make(f.separateProcess()).list(), []);
  assert.equal(f.deliveries.length, 0);
});

test('recurring: actual service host discovers separate CLI writes and recovers without handling commands', async t => {
  const f = await fixture(t);
  const scheduled = new Map<number, () => Promise<void>>();
  const schedule = (at: number, wake: () => Promise<void>) => {
    scheduled.set(at, wake);
    return () => { scheduled.delete(at); };
  };
  const dependencies = {
    disableLegacyResourceWait: true,
    now: f.now,
    schedule,
    // Proposed new host port: the shared agent-message transport, not a text inserter.
    deliverRecurring: f.ports().deliver,
    resourceWait: {
      readSnapshot: async () => ({ status: 'ANY_RUN' as const, reason: 'fixture' }),
      isClientAlive: () => true,
      watchResources: () => () => {},
      schedule,
      loadLastGrant: () => null,
      saveLastGrant: (_at: number) => {},
    },
  };
  const context = { orchestratorRoot: f.root, homeDirectory: join(f.root, 'home'),
    stateDirectory: dirname(f.statePath), socketPath: join(dirname(f.statePath), 'service.sock') };
  let host = await createServicePorts(context, dependencies);
  t.after(() => host.shutdown());
  await host.recover();
  const author = f.make(f.separateProcess());
  const row = author.add(input);
  const oneShot = f.reminders.add({ to: 'worker', text: 'one shot outside service', at: iso(epoch) });
  const sessions = f.sessions();
  const pump = async (time: number) => {
    f.time(time);
    for (const [at, wake] of [...scheduled]) if (at <= time) { scheduled.delete(at); await wake(); }
  };
  // A background scan discovers a write made after host recovery.
  await pump(Math.max(epoch, Math.min(...scheduled.keys())));
  assert.equal(f.deliveries.filter(item => item.accepted && item.text === text).length, 1);
  assert.deepEqual(f.get(oneShot.id), oneShot);
  assert.deepEqual(f.sessions(), sessions);
  await host.shutdown();
  const count = f.deliveries.length;
  await pump(epoch + 4 * 1200_000 + 7000);
  assert.equal(f.deliveries.length, count);
  host = await createServicePorts(context, dependencies);
  await host.recover();
  assert.equal(f.deliveries.filter(item => item.accepted && item.text === text).length, 2);
  assert.equal(author.list()[0].id, row.id);
  assert.equal(author.list()[0].nextAt, iso(epoch + 5 * 1200_000));
  assert.deepEqual(f.get(oneShot.id), oneShot);
  assert.deepEqual(f.sessions(), sessions);
});
