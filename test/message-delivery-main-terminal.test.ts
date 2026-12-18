import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverCheckedMessage, type MessageDeliveryPorts } from '../src/message-delivery.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';

const settings = {
  runner: 'claude', version: 'fixture', navigation: [], markers: { ready: ['agent ready'] },
  native: {
    composer: '^❯(?:\\s|$)', pendingPaste: { pattern: '^\\[Pasted text #\\d+ \\+(\\d+) lines\\]$', unit: 'newlines' },
    working: '^Working', identity: { source: 'session_start' },
  },
  timeouts: { transitionMs: 20, pollMs: 5 },
} as ProtocolSettings;

const message = '[worker] first line\nsecond line';
const frame = (input: string) => `agent ready\n❯ ${input}\nfooter`;

function delivery(initial: string) {
  let screen = frame(initial);
  let clock = 0;
  const calls = { captures: 0, pastes: 0, enters: 0, releases: 0 };
  const ports: MessageDeliveryPorts = {
    settings,
    acquire: async () => ({ release: async () => { calls.releases++; } }),
    verify: async () => true,
    capture: async () => { calls.captures++; return screen; },
    paste: async (_message, beforeEnter) => {
      calls.pastes++;
      screen = frame('[Pasted text #10 +1 lines]');
      await beforeEnter?.();
      calls.enters++;
    },
    enter: async () => { calls.enters++; },
    now: () => clock,
    delay: async ms => {
      clock += ms;
      assert.ok(clock <= settings.timeouts.transitionMs, 'The delivery continued waiting beyond verification');
    },
  };
  return { ports, calls, time: () => clock };
}

test('a foreign paste marker refuses before editing the composer and releases delivery ownership', async () => {
  const { ports, calls, time } = delivery('[Pasted text #14824 +5 lines]');
  Object.assign(ports, { waitForComposer: true });
  assert.match((await deliverCheckedMessage(ports, message)).reason ?? '', /composer contains unsent text/);
  assert.deepEqual(calls, { captures: 1, pastes: 0, enters: 0, releases: 1 });
  assert.equal(time(), 0);
});

test('an unconfirmed insertion ends within the native transition budget and releases delivery ownership', async () => {
  const { ports, calls, time } = delivery('');
  assert.deepEqual(await deliverCheckedMessage(ports, message), {
    accepted: false, reason: 'Agent acceptance is unconfirmed after bounded delivery verification',
  });
  assert.equal(time(), settings.timeouts.transitionMs);
  assert.equal(calls.pastes, 1);
  assert.equal(calls.releases, 1);
});

test('a closed sender stops waiting on a competing delivery', async () => {
  const { ports, calls } = delivery('');
  let attempts = 0;
  ports.acquire = async () => {
    attempts++;
    assert.equal(attempts, 1, 'A closed sender tried to acquire delivery ownership again');
    return null;
  };
  ports.senderActive = async () => attempts === 0;
  ports.delay = async () => {};
  assert.match((await deliverCheckedMessage(ports, message)).reason ?? '', /Sender run is no longer active/);
  assert.equal(calls.pastes, 0);
});

test('a sender that closes during paste cannot submit the draft', async () => {
  const { ports, calls } = delivery('');
  ports.senderActive = async () => calls.pastes === 0;
  assert.match((await deliverCheckedMessage(ports, message)).reason ?? '', /Sender run is no longer active/);
  assert.equal(calls.pastes, 1);
  assert.equal(calls.enters, 0);
  assert.equal(calls.releases, 1);
});

test('a paste still owned by the tmux server does not hold a second delivery open', async () => {
  const { ports, calls, time } = delivery('');
  ports.pasteInProgress = async () => true;
  assert.match((await deliverCheckedMessage(ports, message)).reason ?? '', /previous message is still being pasted/);
  assert.deepEqual(calls, { captures: 0, pastes: 0, enters: 0, releases: 1 });
  assert.equal(time(), 0);
});
