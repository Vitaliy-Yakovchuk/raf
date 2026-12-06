import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLaunchWrapper } from '../src/launch-wrapper.ts';
import type { ProtocolSettings } from '../src/runner-protocols.ts';
import { nativeStatusReadiness } from './helpers/native-status-readiness.ts';

const config = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8'));
const claude = config.runnerProtocols.find((runner: ProtocolSettings) => runner.runner === 'claude') as ProtocolSettings;
const sessionId = '11111111-2222-4333-8444-555555555555';
const ready = "don't ask on (shift+tab to cycle)\n$";
const typed = '/status   Show Claude Code status\n$  /status';

const fableReady = [
  '[Screen Reader Mode: on via flag]',
  'Claude Code v2.1.337',
  'Fable 5.2 with high effort · Claude Ultra',
  '[redacted-brief]',
  "don't ask on (shift+tab to cycle)",
  'effort: high · [redacted-path]',
  '$',
].join('\n');

test('Fable opens status when the ready screen redraws before the command echo', async () => {
  const { context, calls } = nativeStatusReadiness(claude, fableReady, sessionId, keys => {
    if (keys[0] === '-l') return fableReady + '\n';
    if (keys[0] === 'Enter') return 'Settings  Status\nSession ID: ' + sessionId;
    return fableReady;
  });

  const result = await context.waitReady(claude.timeouts.startupMs);
  assert.equal(result.state, 'ready');
  assert.equal(result.runnerSessionId, sessionId);
  assert.deepEqual(calls, [['-l', '/status'], ['Enter'], ['Escape']]);
});

test('Fable can process the literal status command before readiness presses Enter', async () => {
  let echoVisible = false;
  const { context, calls } = nativeStatusReadiness(claude, fableReady, sessionId, keys => {
    if (keys[0] === 'Enter' && echoVisible) return 'Session ID: ' + sessionId;
    return fableReady;
  }, pane => {
    if (echoVisible) return pane;
    echoVisible = true;
    return typed;
  });

  const result = await context.waitReady(claude.timeouts.startupMs);
  assert.equal(result.runnerSessionId, sessionId);
  assert.deepEqual(calls, [['-l', '/status'], ['Enter'], ['Escape']]);
});

test('Fable confirms the assigned UUID after the empty composer redraw from a3bd1dd5', async () => {
  const lastScreen = fableReady + '\n'.repeat(18);
  let pollsAfterEnter = 0;
  const { context, calls } = nativeStatusReadiness(claude, lastScreen, sessionId, keys => {
    if (keys[0] === 'Enter' && pollsAfterEnter >= 2) return 'Settings  Status\nSession ID: ' + sessionId;
    return lastScreen;
  }, pane => {
    if (calls.at(-1)?.[0] !== 'Enter') return pane;
    pollsAfterEnter += 1;
    return pollsAfterEnter < 2 ? pane : typed;
  });

  const result = await context.waitReady(claude.timeouts.startupMs);
  assert.equal(result.state, 'ready', result.reason);
  assert.equal(result.runnerSessionId, sessionId);
  assert.deepEqual(calls, [['-l', '/status'], ['Enter'], ['Enter'], ['Escape']]);
});

for (const [echo, firstCapture] of [['visible', typed], ['delayed', ready], ['partial', '$ /sta']]) {
  test('Claude confirms the assigned UUID with a ' + echo + ' command echo', async () => {
    const { context, calls } = nativeStatusReadiness(claude, ready, sessionId, keys => {
      if (keys[0] === '-l') return firstCapture;
      if (keys[0] === 'Enter') return 'Settings  Status\nSession ID: ' + sessionId + '\nEsc to cancel';
      assert.deepEqual([...keys], ['Escape']);
      return ready;
    });

    const result = await context.waitReady(claude.timeouts.startupMs);
    assert.equal(result.state, 'ready');
    assert.equal(result.runnerSessionId, sessionId);
    assert.deepEqual(calls, [['-l', '/status'], ['Enter'], ['Escape']]);
  });
}

const diagnosticsStatus = readFileSync(new URL('./fixtures/claude-status-63241ecb.txt', import.meta.url), 'utf8');

for (const [name, statusSessionId, expectedState] of [
  ['the assigned UUID', sessionId, 'ready'],
  ['another UUID', '22222222-3333-4444-8555-666666666666', 'unknown_screen'],
]) {
  test('Claude status with diagnostics and ' + name + ' above the visible pane', async () => {
    const { context, calls } = nativeStatusReadiness(claude, ready, sessionId, keys => {
      if (keys[0] === '-l') return typed;
      if (keys[0] === 'Enter') return diagnosticsStatus;
      assert.deepEqual([...keys], ['Escape']);
      return ready;
    });
    context.adapter.capture = async () => ({
      exited: false,
      exitCode: null,
      text: 'Settings  Status\nSession ID: ' + statusSessionId + '\n' + diagnosticsStatus,
    });

    const result = await context.waitReady(claude.timeouts.startupMs);
    assert.equal(result.state, expectedState, result.reason);
    if (expectedState === 'ready') {
      assert.equal(result.runnerSessionId, sessionId);
      assert.deepEqual(calls, [['-l', '/status'], ['Enter'], ['Escape']]);
    } else {
      assert.deepEqual(calls, [['-l', '/status'], ['Enter']]);
    }
  });
}

for (const [name, afterEnter] of [
  ['a Session dialog without a UUID', 'you: /status\nSettings  Status\nSession details unavailable\nEsc to cancel'],
  ['a return to the ready composer without a UUID', ready],
  ['a command that stays in the composer after Enter', typed],
]) {
  test('Claude finishes readiness on ' + name, async () => {
    const { context } = nativeStatusReadiness(claude, ready, sessionId, keys =>
      keys[0] === '-l' ? typed : afterEnter);
    const result = await context.waitReady(claude.timeouts.startupMs);
    assert.equal(result.state, 'unknown_screen');
    assert.equal(context.screen, afterEnter);
  });
}

test('Claude does not submit /status from history or a suggestion', async () => {
  const modal = 'you: /status\nSession settings\n$ unrelated input';
  const { context, calls } = nativeStatusReadiness(claude, ready, sessionId, () => modal);

  const result = await context.waitReady(claude.timeouts.startupMs);
  assert.equal(result.state, 'unknown_screen');
  assert.deepEqual(calls, [['-l', '/status']]);
  assert.equal(context.screen, modal);
});

test('Claude unknown status returns a recoverable launch failure with the masked last screen', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claude-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modal = 'Session details unavailable\nAccount: fixture@example.org';
  const { context } = nativeStatusReadiness(claude, ready, sessionId, keys =>
    keys[0] === '-l' ? typed : modal);
  const runId = 'claude-status';
  const path = join(root, '.last-screens', runId, 'last-screen.txt');
  const unexpected = async () => assert.fail('Readiness failed before identity or brief delivery');
  let reported = '';
  await assert.rejects(runLaunchWrapper({
    tmpRoot: root, statePath: join(root, 'state.sqlite'), cwd: root, runId,
    address: 'fixture', tmuxSession: 'fixture',
    selection: { runner: 'claude', model: 'claude-fable', effort: 'high' },
    brief: 'Synthetic launch', readinessTimeoutMs: claude.timeouts.startupMs,
    assignment: { root, baselineArchives: [], changes: [] },
  }, {
    transport: {
      startWithoutInput: async () => {}, waitReady: context.waitReady, lastScreen: context.lastScreen,
      ownership: async () => ({ state: 'unknown', reason: 'No confirmed native identity' }),
      stop: unexpected, deliver: unexpected, waitExit: unexpected,
    },
    report: {
      fs: { mkdir: async () => {}, readText: async () => null, removeTree: async () => {} },
      watch: () => () => {}, now: () => new Date().toISOString(),
      verifyAssignmentCompletion: unexpected, diagnostic: unexpected,
    },
    lifecycle: {
      started: unexpected, acceptReport: unexpected, finish: unexpected,
      failed: async (_run, reason, recoverable, beforeSession) => {
        assert.ok(recoverable && beforeSession);
        reported = reason;
      },
    },
    handshake: unexpected,
  }), /Runner readiness unknown_screen/);
  assert.ok(reported.endsWith('lastScreen ' + path));
  assert.equal(await readFile(path, 'utf8'), 'Session details unavailable\n[redacted-account]');
});
