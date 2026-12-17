import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverCheckedMessage } from '../src/message-delivery.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';

const settings: ProtocolSettings = {
  runner: 'claude', executable: 'claude', version: '2.1.318', baseArgs: [],
  modelFlag: '--model', effortFlag: '--effort', effortFormat: 'literal', modelAliases: {},
  promptTransport: 'positional', sessionIdFlag: null, quotaCommand: null, navigation: [],
  markers: { ready: ['shift+tab to cycle'] }, quotaParser: 'claude_usage', modelPools: {},
  quotaReliable: true, liveTaskVerified: false,
  timeouts: { startupMs: 100, transitionMs: 10, overallMs: 100, pollMs: 2 },
  collection: { intervalMs: 100, failureBackoffMs: 100, staleAfterMs: 100 },
  native: {
    identity: { source: 'session_start' }, composer: '^(?:\\$|❯)(?:[\\s\\u00a0]|$)',
    pendingPaste: { pattern: '^\\[Pasted text #\\d+ \\+(\\d+) lines\\]$', unit: 'newlines' },
    working: 'esc to interrupt', writeScope: { directoryFlag: null, ruleFlag: null, rule: null },
    exitCommand: '/exit',
  },
};

const message = 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\n';
const ownMarker = '[Pasted text #4 +5 lines]';

async function deliverWithPasteMarker(afterInitialEnter: string, afterRetry: string) {
  let input = '';
  let elapsed = 0;
  let submitted = false;
  let enterRetries = 0;
  let clears = 0;
  const result = await deliverCheckedMessage({
    settings,
    finishUnconfirmedAtDeadline: true,
    verify: async () => true,
    capture: async () => `${submitted ? `${message}\n` : ''}❯ ${input}\nshift+tab to cycle`,
    paste: async (text, beforeEnter) => {
      assert.equal(text, message);
      input = ownMarker;
      await beforeEnter?.();
      input = afterInitialEnter;
    },
    enter: async () => {
      enterRetries++;
      input = afterRetry;
      submitted = input === '';
    },
    clearUnacceptedDraft: async () => {
      clears++;
      input = '';
    },
    now: () => elapsed,
    delay: async ms => { elapsed += ms; },
  }, message);
  return { result, input, enterRetries, clears };
}

test('Claude submits its observed paste marker even when the displayed line count differs', async () => {
  const delivery = await deliverWithPasteMarker(ownMarker, '');
  assert.deepEqual(delivery, { result: { accepted: true }, input: '', enterRetries: 1, clears: 0 });
});

test('Claude refusal clears its own paste marker when Enter leaves it in the composer', async () => {
  const delivery = await deliverWithPasteMarker(ownMarker, ownMarker);
  assert.equal(delivery.input, '', 'the refused delivery must leave the composer free');
  assert.deepEqual(delivery.result, { accepted: false, reason: 'Unaccepted agent message cleared from composer' });
  assert.equal(delivery.clears, 1);
});

test('Claude leaves a different paste marker in the composer untouched', async () => {
  const otherMarker = '[Pasted text #5 +5 lines]';
  const delivery = await deliverWithPasteMarker(otherMarker, otherMarker);
  assert.deepEqual(delivery, {
    result: { accepted: false, reason: 'Recipient composer contains unrelated input' },
    input: otherMarker,
    enterRetries: 0,
    clears: 0,
  });
});
