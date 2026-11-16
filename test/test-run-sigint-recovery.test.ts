import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTestRunInterruption, interruptedTestRunResult } from '../src/test-run-interruption.ts';
import { runTestRun } from '../src/test-runs.ts';
import type { TestRunConfig, TestRunGroup, TestRunPorts } from '../src/test-runs.ts';
import { recoverTestRun } from '../src/test-run-state-recovery.ts';
import type { RecoveryGroup } from '../src/test-run-state-recovery.ts';

const file = 'test/browser.test.ts';
const key = { project: 'raf', workspace: '/workspace', group: 'change/browser' };
const diagnostics = { maxEntries: 64, maxMessageBytes: 4096, maxStackFrames: 16, maxStackBytes: 8192, maxTotalBytes: 65536, maxStderrBytes: 8192, redactionPatterns: [] };
const config: TestRunConfig = {
  diagnostics, temporaryArtifacts: { root: '/private-tmp', minimumNestedSocketPathBytes: 80 },
  phases: { hotfix: { hints: { refusal: 'fix', setup: 'fix', assertions: 'fix', timeout: 'fix', interruption: 'fix' } } },
  hints: { fix: 'Retry after fixing the failure' },
  projects: { raf: { profiles: { node: { cwd: '.', executable: 'node', argv: [], exactIds: 'node-test-name', resultAdapter: 'node-test-events', unitFiles: [file], environment: { isolatedHome: true, stateOrigin: true }, checks: [] } }, groups: { [key.group]: { profileId: 'node', files: [file] } } } },
};
const context = { cwd: key.workspace, workspace: key.workspace, projectWorkspaces: { raf: [key.workspace] }, agentPhases: ['hotfix'], activeChanges: ['change'], agentId: 'agent', sha: 'a'.repeat(40), home: '/qa', statePath: '/qa/state', tmpPath: '/qa/tmp', operationalHome: '/operational' };

test('command interruption survives subscription gaps until result publication', () => {
  const signals = new EventEmitter();
  const relay = createTestRunInterruption(signals);
  signals.emit('SIGINT');
  const delivered: string[] = [];
  const unsubscribe = relay.subscribe(signal => delivered.push(signal));
  assert.deepEqual(delivered, ['SIGINT']);
  unsubscribe();
  signals.emit('SIGINT');
  assert.equal(relay.current(), 'SIGINT');
  assert.equal(signals.listenerCount('SIGINT'), 1);
  relay.close();
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

function fixture() {
  let group: TestRunGroup | null = null;
  let signal: (signal: string) => void = () => {};
  let finishChild: (value: { exitCode: number; signal: null; stderr: string }) => void = () => {};
  const childExit = new Promise<{ exitCode: number; signal: null; stderr: string }>(resolve => { finishChild = resolve; });
  const ports: TestRunPorts = {
    state: { transaction: async operation => operation({ get: () => group, put: value => { group = value; }, list: () => group ? [group] : [], delete: () => { group = null; } }) },
    clock: { now: () => 1000, schedule: () => () => {} }, newRunId: () => 'interrupted-run',
    preflight: async () => ({ canonicalWorkspace: key.workspace, canonicalCwd: key.workspace, runtimeAvailable: true, localRunnerAvailable: true, dependenciesAvailable: true, resultAdapterAvailable: true, artifactsWritable: true, treeControlSupported: true, isolatedHome: true, stateOriginAllowed: true, stateAliasesOperational: false, tmpAliasesOperational: false, inheritedOperationalChannel: false, unitFiles: [file], files: { [file]: { kind: 'file', realpath: '/workspace/' + file, unit: true } } }),
    subscribeInterruption: callback => { signal = callback; return () => { signal = () => {}; }; },
    spawn: async () => { queueMicrotask(() => signal('SIGINT')); return { identity: 'child', wait: () => childExit, cleanup: async () => ({ complete: true, remainingPids: [] }) }; },
    reconcile: async () => ({ alive: false, deadlineReached: false, cleanup: { complete: true, remainingPids: [] } }),
  };
  return { ports, signal: () => signal('SIGINT'), finish: () => finishChild({ exitCode: 0, signal: null, stderr: '' }) };
}

test('SIGINT publishes interrupted after confirmed cleanup without waiting for runner pipes', async () => {
  const { ports, finish } = fixture();
  let completed = false;
  const running = runTestRun({ ...key, phase: 'hotfix' }, config, { timeoutMs: 10000, optimizeAfterTimeouts: 2, maxGroupTimeouts: 3 }, context, ports).then(result => { completed = true; return result; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const publishedBeforePipeClose = completed;
  finish();
  const result = await running;
  assert.equal(publishedBeforePipeClose, true, 'confirmed process cleanup must not wait for the runner close event');
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.signal, 'SIGINT');
  assert.equal(result.timedOut, false);
  assert.equal(result.timeoutCount, 0);
  assert.equal(result.cleanup.complete, true);
});

test('SIGINT during successful runner cleanup cannot publish passed', async () => {
  const harness = fixture();
  const id = { file, name: 'browser scenario' };
  harness.ports.spawn = async (_command, event) => {
    event({ kind: 'passed', test: id });
    event({ kind: 'complete', expected: [id] });
    return {
      identity: 'child', wait: async () => ({ exitCode: 0, signal: null, stderr: '' }),
      cleanup: async () => { harness.signal(); return { complete: true, remainingPids: [] }; },
    };
  };
  const result = await runTestRun({ ...key, phase: 'hotfix' }, config, { timeoutMs: 10000, optimizeAfterTimeouts: 2, maxGroupTimeouts: 3 }, context, harness.ports);
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.signal, 'SIGINT');
  assert.equal(result.timeoutCount, 0);
});

test('SIGINT remains handled while temporary artifacts are finalized', async () => {
  const harness = fixture();
  const id = { file, name: 'browser scenario' };
  harness.ports.spawn = async (_command, event) => {
    event({ kind: 'passed', test: id });
    event({ kind: 'complete', expected: [id] });
    return { identity: 'child', wait: async () => ({ exitCode: 0, signal: null, stderr: '' }), cleanup: async () => ({ complete: true, remainingPids: [] }) };
  };
  harness.ports.prepareTemporary = async runId => ({ runId, temporary: { path: '/private-tmp/run', realpath: '/private-tmp/run', device: '1', inode: '1', uid: 1000, mode: 0o700, symlink: false, runId } });
  harness.ports.cleanupTemporary = async () => { harness.signal(); return { cleanup: 'complete', diagnostic: null }; };
  const result = await runTestRun({ ...key, phase: 'hotfix' }, config, { timeoutMs: 10000, optimizeAfterTimeouts: 2, maxGroupTimeouts: 3 }, context, harness.ports);
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.signal, 'SIGINT');
  assert.equal(result.timeoutCount, 0);
});

test('late command interruption is persisted as incomplete without changing completed test facts', async () => {
  const harness = fixture();
  const id = { file, name: 'browser scenario' };
  harness.ports.spawn = async (_command, event) => {
    event({ kind: 'passed', test: id }); event({ kind: 'complete', expected: [id] });
    return { identity: 'child', wait: async () => ({ exitCode: 0, signal: null, stderr: '' }), cleanup: async () => ({ complete: true, remainingPids: [] }) };
  };
  const original = await runTestRun({ ...key, phase: 'hotfix' }, config, { timeoutMs: 10000, optimizeAfterTimeouts: 2, maxGroupTimeouts: 3 }, context, harness.ports);
  assert.equal(original.outcome, 'passed');
  const interrupted = interruptedTestRunResult({ ...original, testKind: 'integration' }, 'SIGINT', { id: 'interrupted', text: 'Retry the full preset' });
  assert.equal(interrupted.outcome, 'interrupted');
  assert.equal(interrupted.signal, 'SIGINT');
  assert.equal(interrupted.groupState, 'incomplete');
  assert.equal(interrupted.nextAction, 'complete-integration');
  assert.deepEqual(interrupted.passed, [id]);
  assert.equal(interrupted.timeoutCount, 0);
  assert.equal(original.outcome, 'passed');
  assert.deepEqual(original.hintIds, []);
  assert.deepEqual(interrupted.hintIds, ['interrupted']);
  const timedOut = { ...original, timedOut: true, outcome: 'timed-out' as const };
  assert.equal(interruptedTestRunResult(timedOut, 'SIGINT'), timedOut);
  const incompleteCleanup = interruptedTestRunResult({ ...original, cleanup: { complete: false, remainingPids: [123] } }, 'SIGINT');
  assert.equal(incompleteCleanup.groupState, 'reconcile');
  assert.equal(incompleteCleanup.nextAction, 'reconcile');
  assert.deepEqual(incompleteCleanup.cleanup.remainingPids, [123]);
});

for (const deadlineMs of [500, Infinity]) test(`lost integration owner recovers as interrupted without counting warning deadline ${deadlineMs}`, async () => {
  let group: RecoveryGroup = {
    key, testKind: 'integration', profileId: 'browser', timeoutCount: 0, state: 'running', selection: { files: [file], testIds: [] }, knownRed: [], unexecuted: [], unknown: [],
    inFlight: { runId: 'lost-run', agentId: 'lost-agent', deadlineMs, startedAtMs: 0, processIdentity: 'child', ownerIdentity: 'owner', phase: 'integration', callerPhase: 'qa', selection: { files: [file], testIds: [] }, command: null, testKind: 'integration', timeoutPolicy: { source: 'conf/flow.json#/integrationTests/timeoutMs', timeoutMs: 500 }, startedAt: new Date(0).toISOString(), finishedAtMs: null, deadlineObservedAtMs: deadlineMs === Infinity ? null : 1000 },
    lastResult: null, delivery: null,
  };
  const reply = await recoverTestRun({ key, authorized: true, nowMs: 1000 }, {
    state: { transaction: async operation => operation({ get: () => group, put: value => { group = value; }, list: () => [group], delete: () => {} }) },
    observe: async () => ({ owner: 'lost', tree: 'dead', identity: 'child', finishedAtMs: null, deadlineObservedAtMs: null, interrupted: false }),
    cleanup: async () => ({ complete: true, remainingPids: [] }), release: async () => true,
    returnResult: async () => ({ returned: true }), messageMain: async () => ({ accepted: true, receiptId: 'receipt', forwarded: true }),
  });
  assert.equal(reply.result?.outcome, 'interrupted');
  assert.equal(reply.result?.timedOut, false);
  assert.equal(reply.result?.timeoutCount, 0);
  assert.equal(reply.cliCode, 1);
  assert.equal(group.inFlight, null);
  assert.equal(group.state, 'incomplete');
});
