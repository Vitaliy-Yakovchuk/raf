import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deliverCheckedMessage } from '../src/message-delivery.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';

const settings: ProtocolSettings = JSON.parse(readFileSync(
  new URL('../evidence/fix-raf-main-event-duplicate-delivery/claude-protocol.json', import.meta.url), 'utf8',
));
const message = '[sender] first line\nsecond line';
const before = 'Working…\n❯ \n────────';
const pending = 'Working…\n❯ [sender] first line\n  second line\n────────';
const redrawn = `New output\n${pending}`;
const accepted = 'New output\nWorking…\n❯ \n────────';
const draft = 'Working…\n❯ owner draft\n────────';

async function deliverThroughFrames(frames: string[], retryFrame?: string) {
  const pastes: string[] = [];
  let retries = 0;
  let currentFrame: string;
  const result = await deliverCheckedMessage({
    settings,
    verify: async () => true,
    capture: async () => {
      const next = frames.shift();
      assert.notEqual(next, undefined, 'Delivery must resolve after the scripted composer observations');
      currentFrame = next!;
      return currentFrame;
    },
    paste: async text => { pastes.push(text); },
    enter: async () => {
      assert.equal(currentFrame, retryFrame, 'Enter may submit only the complete pending message');
      retries++;
    },
    now: () => 0,
    delay: async () => {},
  }, message);
  assert.deepEqual(pastes, [message]);
  return { result, retries };
}

test('a redraw before Enter still submits the complete pending message once', async () => {
  const { result, retries } = await deliverThroughFrames([before, pending, pending, redrawn, accepted], redrawn);
  assert.deepEqual(result, { accepted: true });
  assert.equal(retries, 1);
});

test('acceptance before Enter prevents submitting the same message again', async () => {
  const { result, retries } = await deliverThroughFrames([before, pending, pending, accepted]);
  assert.deepEqual(result, { accepted: true });
  assert.equal(retries, 0);
});

test('a foreign draft appearing before Enter is preserved', async () => {
  const { result, retries } = await deliverThroughFrames([before, pending, pending, draft, draft]);
  assert.deepEqual(result, { accepted: false, reason: 'Recipient composer contains unrelated input' });
  assert.equal(retries, 0);
});
