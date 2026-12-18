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

const marker = '[Pasted text #14824 +5 lines]';
const nextMessage = '[raf] Next result';
const screen = (history: string, input: string) => `${history}\n❯ ${input}\n────\nshift+tab to cycle`;

async function deliverAfterInterruption(initialInput: string, recorded: string | null) {
  let pane = screen('Transcript advanced after the paste', initialInput);
  const actions: string[] = [];
  const result = await deliverCheckedMessage({
    settings,
    recordedDraft: async () => recorded,
    finishUnconfirmedAtDeadline: true,
    verify: async () => true,
    capture: async () => pane,
    clearUnacceptedDraft: async () => {
      actions.push('clear');
      pane = screen('Transcript advanced after the paste', '');
    },
    paste: async (message) => {
      assert.equal(message, nextMessage);
      actions.push('paste');
      pane = screen(message, '');
    },
    enter: async () => { actions.push('enter'); },
    now: () => 0,
    delay: async () => {},
  }, nextMessage);
  return { result, actions, pane };
}

test('a later delivery clears the recorded interrupted paste before sending its own message', async () => {
  const { result, actions } = await deliverAfterInterruption(marker, screen('Before interruption', marker));
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(actions, ['clear', 'paste']);
});

test('a later delivery preserves a different marker with the same line count', async () => {
  const foreignMarker = '[Pasted text #14825 +5 lines]';
  const { result, actions, pane } = await deliverAfterInterruption(foreignMarker, screen('Before interruption', marker));
  assert.equal(result.accepted, false);
  assert.deepEqual(actions, []);
  assert.match(pane, /#14825/u);
});

test('a later delivery preserves a marker without a recorded snapshot', async () => {
  const { result, actions, pane } = await deliverAfterInterruption(marker, null);
  assert.equal(result.accepted, false);
  assert.deepEqual(actions, []);
  assert.match(pane, /#14824/u);
});
