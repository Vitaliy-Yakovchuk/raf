import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverCheckedMessage } from '../src/message-delivery.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';

const settings = {
  runner: 'claude',
  version: 'fixture',
  navigation: [],
  markers: { ready: ['agent ready'] },
  native: {
    composer: '^❯(?:\\s|$)',
    pendingPaste: { pattern: '^\\[Pasted text #\\d+ \\+(\\d+) lines\\]$', unit: 'newlines' },
    working: '^Working',
    identity: { source: 'session_start' },
  },
  timeouts: { transitionMs: 20, pollMs: 5 },
} as unknown as ProtocolSettings;

test('a submitted main result that stays pending releases the composer after the configured verification budget', async () => {
  const message = '[raf] agent.succeeded worker';
  const idle = 'agent ready\n❯ \nfooter';
  const pending = `agent ready\n❯ ${message}\nfooter`;
  let time = 0;
  let pasted = false;
  let retries = 0;
  let leased = false;

  const result = await deliverCheckedMessage({
    settings,
    finishUnconfirmedAtDeadline: true,
    acquire: async () => {
      assert.equal(leased, false);
      leased = true;
      return { release: async () => { leased = false; } };
    },
    verify: async () => true,
    capture: async () => pasted ? pending : idle,
    paste: async text => {
      assert.equal(text, message);
      pasted = true;
    },
    enter: async () => { retries++; },
    now: () => time,
    delay: async ms => {
      assert.ok(time < settings.timeouts.transitionMs, 'Unaccepted text still occupies the lease after the verification budget');
      time += ms;
    },
  }, message);

  assert.deepEqual(result, { accepted: false, reason: 'Agent acceptance is unconfirmed after bounded delivery verification' });
  assert.equal(retries, 1);
  assert.equal(leased, false);
});
