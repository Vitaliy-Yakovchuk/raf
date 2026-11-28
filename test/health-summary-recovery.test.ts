import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { openStateStore } from '../src/state-store.ts';
import { scheduleWorkerHealthSummary } from '../src/health-summary-runtime.ts';

const hour = 3600000;
const epoch = Date.UTC(2026, 10, 27, 10, 57, 41);
const at = (elapsed: number) => new Date(epoch + elapsed).toISOString();

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  const root = mkdtempSync(join(tmpdir(), 'raf-summary-recovery-'));
  mkdirSync(join(root, 'conf'));
  writeFileSync(join(root, 'conf/raf.json'), JSON.stringify({ health: { summaryIntervalMs: hour, cpuThresholdCores: 1 } }));
  const path = join(root, 'state.sqlite');
  let store = openStateStore(path);
  let stop: (() => Promise<void>) | undefined;
  const start = () => { stop = scheduleWorkerHealthSummary(store, root, async () => {}); };
  const advance = async (elapsed: number) => { t.mock.timers.tick(elapsed); await flush(); };
  t.after(async () => { await stop?.(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    get store() { return store; }, start, advance,
    async handover() { await stop?.(); store.close(); store = openStateStore(path); },
    async shutdown() { await stop?.(); stop = undefined; },
  };
}

test('replacement worker recovers its timer after a failed SQLite read during handover', async t => {
  const run = fixture(t);
  const instance = run.store.healthSummary.readState().rafInstanceId;
  run.start();
  await flush();
  await run.advance(3 * 60000);
  await run.handover();
  t.mock.method(run.store.healthSummary, 'transaction', () => { throw new Error('SQLite 5: database is locked'); }, { times: 1 });
  run.start();
  await flush();
  await run.advance(hour);
  const state = run.store.healthSummary.readState();
  assert.equal(state.rafInstanceId, instance);
  assert.equal(state.lastSummary?.event.startedAt, at(0));
  assert.equal(state.lastSummary?.event.scheduledAt, at(hour));
  assert.equal(state.lastSummary?.event.completedAt, at(hour + 3 * 60000));
  assert.equal(state.lastSummary?.event.delayed, true);
  await run.advance(hour);
  assert.equal(run.store.healthSummary.readState().lastSummary?.event.delayed, false);
  assert.equal(run.store.healthSummary.readState().boundary, at(2 * hour + 3 * 60000));
});

test('SQLite failure at the hourly deadline preserves the missed window and resumes hourly reports', async t => {
  const run = fixture(t);
  run.start();
  await flush();
  t.mock.method(run.store.healthSummary, 'transaction', () => { throw new Error('SQLite 5: database is locked'); }, { times: 2 });
  await run.advance(hour);
  assert.equal(run.store.healthSummary.readState().lastSummary, null);
  await run.advance(hour);
  const event = run.store.healthSummary.readState().lastSummary?.event;
  assert.equal(event?.startedAt, at(0));
  assert.equal(event?.scheduledAt, at(hour));
  assert.equal(event?.completedAt, at(2 * hour));
  assert.equal(event?.delayed, true);
  await run.advance(hour);
  assert.equal(run.store.healthSummary.readState().lastSummary?.event.startedAt, at(2 * hour));
  assert.equal(run.store.healthSummary.readState().lastSummary?.event.delayed, false);
});

test('handover keeps the deadline and downtime produces one catch-up window', async t => {
  const run = fixture(t);
  run.start();
  await flush();
  await run.advance(3 * 60000);
  await run.handover();
  run.start();
  await flush();
  await run.advance(hour - 3 * 60000);
  assert.equal(run.store.healthSummary.readState().boundary, at(hour));
  assert.equal(run.store.healthSummary.readState().lastSummary?.event.delayed, false);
  await run.shutdown();
  await run.advance(15 * hour);
  await run.handover();
  run.start();
  await flush();
  const catchup = run.store.healthSummary.readState().lastSummary?.event;
  assert.equal(catchup?.startedAt, at(hour));
  assert.equal(catchup?.scheduledAt, at(2 * hour));
  assert.equal(catchup?.completedAt, at(16 * hour));
  assert.equal(catchup?.delayed, true);
  await run.advance(0);
  assert.deepEqual(run.store.healthSummary.readState().lastSummary?.event, catchup);
  await run.advance(hour);
  assert.equal(run.store.healthSummary.readState().lastSummary?.event.startedAt, at(16 * hour));
  assert.equal(run.store.healthSummary.readState().lastSummary?.event.delayed, false);
});
