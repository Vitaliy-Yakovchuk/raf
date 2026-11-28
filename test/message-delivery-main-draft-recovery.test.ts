import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deliverCheckedMessage, messageComposerReady, type MessageDeliveryPorts } from '../src/message-delivery.ts';
import { resultNoticeViews, settleResultNotices } from '../src/reminder-cli.ts';
import { createSessionState } from '../src/session-state.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';
import { commandFixture } from './reminder-fixture.ts';

const evidence = new URL('../evidence/fix-raf-main-event-duplicate-delivery/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, evidence), 'utf8');
const settings: ProtocolSettings = JSON.parse(read('claude-protocol.json'));
const empty = read('main-before.txt');
const queued = read('main-queued.txt');
const draft = empty.replace(/^❯\s*$/mu, '❯ [Mac main → Linux] first unsent message\n  [Mac → Linux] second unsent message');

test('direct delivery explains the foreign draft once while preserving it until the owner clears it', async t => {
  const warning = t.mock.method(process.stderr, 'write', () => true);
  let screen = draft;
  let waits = 0;
  const pasted: string[] = [];
  const ports: MessageDeliveryPorts = {
    settings, waitForComposer: true, verify: async () => true,
    capture: async () => screen,
    paste: async text => { assert.equal(screen, empty); pasted.push(text); screen = queued; },
    enter: async () => assert.fail('Never submit the foreign draft'),
    now: () => waits * settings.timeouts.transitionMs,
    delay: async () => { if (++waits === 3) screen = empty; },
  };
  assert.deepEqual(await deliverCheckedMessage(ports, '[worker] hello'), { accepted: true });
  assert.deepEqual(pasted, ['[worker] hello']);
  assert.equal(warning.mock.calls.length, 1);
  assert.match(String(warning.mock.calls[0].arguments[0]), /composer contains unsent text.*submit or clear.*waiting for the owner/);
});

test('main draft blockage is actionable in agent ps and its pending event recovers once after clearing', async t => {
  assert.notEqual(draft, empty);
  const f = await commandFixture(t);
  const main = f.session('main');
  const worker = f.session('worker');
  f.store.sessionRepository.transaction(tx => tx.putSession({ ...worker,
    notify: { addressId: main.addressId, runId: main.runId },
    launchContext: {
      assignment: { root: f.root, changes: [{ id: 'fix-raf-cli-live-latency', items: [{ id: '1.1.46', description: 'Main draft recovery' }] }], baselineArchives: [] },
      selection: { runner: 'claude', model: 'fixture', effort: 'high', reason: 'fixture' },
      reportPath: `${f.root}/worker.json`, briefPath: `${f.root}/brief.txt`,
    },
  }));
  const state = createSessionState({ repository: f.store.sessionRepository, verifyMainAuthority: () => true, verifyWorkResult: () => true });
  assert.equal(state.acceptWorkResult(worker.runId, { status: 'succeeded', response: 'Done', proof: null }, { pending: [], domain: [] }), true);
  let screen = draft;
  let releases = 0;
  const pasted: string[] = [];
  const ports: MessageDeliveryPorts = {
    settings, waitForComposer: false, verify: async () => true,
    acquire: async () => ({ release: async () => { releases++; } }),
    capture: async () => screen,
    paste: async text => { pasted.push(text); screen = queued; },
    enter: async () => assert.fail('Never submit the foreign draft'),
    now: f.now, delay: async () => assert.fail('A pending notice must not wait on a foreign draft'),
  };
  const settle = () => settleResultNotices({ store: f.store, now: f.now,
    deliveryReady: async () => messageComposerReady(settings, screen),
    deliver: async request => {
      const result = await deliverCheckedMessage(ports, `[raf] ${request.text}`);
      return result.accepted ? { accepted: true, receiptId: 'accepted-event' } : { accepted: false, reason: result.reason! };
    },
  });
  await settle();
  assert.equal(screen, draft);
  assert.deepEqual(pasted, []);
  assert.equal(releases, 1);
  const view = resultNoticeViews(f.store, [worker])[0].resultNotice!;
  assert.equal(view.state, 'pending');
  assert.match(view.lastError!, /composer contains unsent text/i);
  assert.match(view.lastError!, /submit or clear/i);
  assert.match(view.lastError!, /agent ps/i);
  await settle();
  assert.equal(releases, 1, 'An unchanged draft must not repeatedly acquire a delivery lease');
  screen = empty;
  await settle();
  await settle();
  assert.equal(pasted.length, 1);
  assert.match(pasted[0], /agent.succeeded/);
  assert.equal(releases, 2);
  assert.equal(f.store.resultNotices.list()[0].state, 'delivered');
});
