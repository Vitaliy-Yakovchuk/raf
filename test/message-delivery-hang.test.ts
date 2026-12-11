import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverCheckedMessage, type MessageDeliveryPorts } from '../src/message-delivery.ts';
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

test('a result notice without any visible acceptance releases the main composer for a waiting sender', async () => {
  const idle = 'agent ready\n❯ \nfooter';
  const firstPoll = Promise.withResolvers<void>();
  const senderWaiting = Promise.withResolvers<void>();
  let owned = false;
  let resultPasted = false;
  let senderQueued = false;
  let senderPasted = false;
  const ports: MessageDeliveryPorts = {
    settings,
    acquire: async () => {
      if (owned) return null;
      owned = true;
      return { release: async () => { owned = false; } };
    },
    verify: async () => true,
    capture: async () => idle,
    paste: async text => {
      assert.equal(text, '[raf] agent.succeeded worker');
      resultPasted = true;
    },
    enter: async () => assert.fail('Do not press Enter against an empty composer'),
    now: () => 0,
    delay: async () => {
      assert.ok(resultPasted);
      assert.ok(owned);
      assert.ok(!senderQueued, 'A stable baseline cannot keep the main composer lease');
      firstPoll.resolve();
      await senderWaiting.promise;
    },
  };
  const result = deliverCheckedMessage(ports, '[raf] agent.succeeded worker');
  await firstPoll.promise;
  const sender = deliverCheckedMessage({
    ...ports,
    waitForComposer: true,
    capture: async () => senderPasted ? 'agent ready\n[worker] status accepted\n❯ \nfooter' : idle,
    paste: async text => {
      assert.ok(owned);
      assert.equal(text, '[worker] status');
      senderPasted = true;
    },
    delay: async () => {
      senderQueued = true;
      senderWaiting.resolve();
      await result;
    },
  }, '[worker] status');

  assert.deepEqual(await Promise.all([result, sender]), [
    { accepted: false, reason: 'Recipient screen cannot confirm agent acceptance' },
    { accepted: true },
  ]);
  assert.ok(senderQueued);
  assert.equal(owned, false);
});
