import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readNativeSessionId, type ProtocolSettings } from '../src/runner-protocols.ts';
import { nativeStatusReadiness } from './helpers/native-status-readiness.ts';

const config = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8'));
const codex = config.runnerProtocols.find((runner: ProtocolSettings) => runner.runner === 'codex') as ProtocolSettings;
const ready = 'Ask Codex to do anything\n›';
const typed = '› /status';

const overview = [
  "  >_ Session status                                                                                           v0.175.0",
  "",
  "   Overview   Configuration   Session",
  "",
  "  Model:               GPT-6.2-Sol (reasoning low, summaries auto)",
  "  Token usage:         0 total  (0 input + 0 output)",
  "  Limits:              data not available yet",
  "",
  "",
  "",
  "  ←/→ tabs · ↑/↓/j/k select · c copy all · u usage settings · esc close",
].join('\n');
const session = [
  "  >_ Session status                                                                                           v0.175.0",
  "",
  "   Overview   Configuration   Session",
  "",
  "  Account:             API key configured (run codex login to use ChatGPT)",
  "  Collaboration mode:  Default",
  "  Session:             01a25b58-b48b-79c3-89cc-a00c693c7f52",
  "",
  "",
  "",
  "  ←/→ tabs · ↑/↓/j/k select · c copy all · u usage settings · esc close",
].join('\n');
const legacyStatus = [
  "  >_ OpenAI Codex (v0.172.0)",
  "",
  "  Visit https://chatgpt.com/settings/usage for up-to-date",
  "  information on rate limits and credits",
  "",
  "  Model:               GPT-6.2-Sol (reasoning low, summaries auto)",
  "  Model provider:      openai",
  "  Directory:           /fixture",
  "  Permissions:         Custom (workspace, never)",
  "  Agents.md:           <none>",
  "  Account:             API key configured (run codex login to use ChatGPT)",
  "  Collaboration mode:  Default",
  "  Session:             01a25b59-31c3-7ce1-bb4c-5ea654d0b096",
  "",
  "  Token usage:         0 total  (0 input + 0 output)",
  "  Limits:              data not available yet",
  "",
  "",
  "› Ask Codex to do anything",
].join('\n');

test('Codex 0.175 opens Session from the status Overview, then closes the dialog before readiness', async () => {
  const settings = { ...codex, version: '0.175.0' };
  const id = '01a25b58-b48b-79c3-89cc-a00c693c7f52';
  assert.equal(readNativeSessionId(settings, overview), null);
  let closing = false;
  const { context, calls } = nativeStatusReadiness(settings, ready, id, keys => {
    if (keys[0] === '-l') return typed;
    if (keys[0] === 'Enter') return overview;
    if (keys[0] === 'Right') return session;
    closing = true;
    return session;
  }, pane => {
    if (!closing) return pane;
    if (pane === session) return 'Ask Codex to do anything\n› pending';
    return ready;
  });

  const result = await context.waitReady(settings.timeouts.startupMs);
  assert.equal(result.state, 'ready');
  assert.equal(result.runnerSessionId, id);
  assert.equal(context.screen, ready);
  assert.deepEqual(calls, [['-l', '/status'], ['Enter'], ['Right', 'Right'], ['Escape']]);
});

test('Codex 0.172 reads the session ID from flat status without sending navigation keys', async () => {
  const settings = { ...codex, version: '0.172.0' };
  const id = '01a25b59-31c3-7ce1-bb4c-5ea654d0b096';
  const { context, calls } = nativeStatusReadiness(settings, ready, id, keys => keys[0] === '-l' ? typed : legacyStatus);
  const result = await context.waitReady(settings.timeouts.startupMs);
  assert.equal(result.state, 'ready');
  assert.equal(result.runnerSessionId, id);
  assert.deepEqual(calls, [['-l', '/status'], ['Enter']]);
});
