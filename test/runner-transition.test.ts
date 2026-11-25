import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { refusedWithoutResult, type AgentReport } from '../src/agent-report.ts';
import { agentPsView } from '../src/agent-ps-view.ts';
import { createAppRuntime, type AppRuntimeDependencies, type RuntimeLaunch, type RuntimeServices } from '../src/app-runtime.ts';
import type { AssignmentSnapshot } from '../src/assignment.ts';
import { compileCatalog } from '../src/catalog.ts';
import { runLaunchWrapper, type LaunchReadiness, type LaunchWrapperPorts, type LaunchWrapperRequest } from '../src/launch-wrapper.ts';
import { handoffModelRun, handoffPolicy, type ModelHandoffLaunch, type ModelHandoffPorts, type ModelHandoffRequest } from '../src/model-routing-handoff.ts';
import { handoffCatalog, runnerTransitionTarget, selectModel, type ModelCatalog, type RoutingSnapshot } from '../src/model-routing.ts';
import { runProductionModelHandoffs } from '../src/production-model-handoff.ts';
import { readConfiguration } from '../src/production-entry.ts';
import { closeSessionInTransaction, type ProcessObservation, type SessionRecord, type SessionTransaction } from '../src/session-state.ts';
import { openStateStore, type StateStore } from '../src/state-store.ts';

const at = '2031-01-01T00:00:00.000Z';
const assignment: AssignmentSnapshot = {
  root: '/fixture/orchestrator', baselineArchives: [],
  changes: [{ id: 'work', items: [{ id: '1', description: 'First task' }, { id: '2', description: 'Second task' }] }],
};

function catalog(transitions: { from: string; to: string }[] | null = [{ from: 'codex', to: 'claude' }]): ModelCatalog {
  return {
    version: 1,
    runners: [{ id: 'codex', initialEnabled: true }, { id: 'claude', initialEnabled: true }, { id: 'grok', initialEnabled: true }],
    models: [
      { id: 'codex-ordinary', version: '1', runner: 'codex', effort: 'medium', complexity: 'ordinary', enabled: true },
      { id: 'codex-decision', version: '1', runner: 'codex', effort: 'high', complexity: 'decision', enabled: true },
      { id: 'grok-ordinary', version: '1', runner: 'grok', effort: 'medium', complexity: 'ordinary', enabled: true },
      { id: 'claude-mechanical', version: '1', runner: 'claude', effort: 'high', complexity: 'mechanical', enabled: true },
      { id: 'claude-ordinary', version: '1', runner: 'claude', effort: 'medium', complexity: 'ordinary', enabled: true },
      { id: 'claude-decision', version: '1', runner: 'claude', effort: 'high', complexity: 'decision', enabled: true },
    ],
    routing: {
      complexityOrder: ['mechanical', 'ordinary', 'decision'], taskClassification: {},
      runnerPreferences: [{ complexity: 'ordinary', runners: ['codex', 'grok', 'claude'] }],
      modelTransitions: [], roleModelBindings: {},
      ...(transitions ? { runnerTransitions: transitions } : {}),
    },
  };
}

function snapshot(overrides: Partial<RoutingSnapshot> = {}): RoutingSnapshot {
  return { runnerEnabled: { codex: true, claude: true, grok: true }, cliAvailable: { codex: true, claude: true, grok: true }, quotas: [], ...overrides };
}

function codexSession(trigger: 'refused' | 'launch-failed' | undefined, reason = 'Cannot perform the assignment'): SessionRecord {
  return {
    runId: 'codex-run', addressId: 'worker', revision: 4, state: 'finished', finishedAt: at,
    activity: { type: 'implement', project: 'raf', features: [], phase: 'implement', cwd: '/fixture/raf-develop' },
    launchContext: {
      assignment, selection: { runner: 'codex', model: 'codex-ordinary', effort: 'medium', reason: 'configured' },
      briefPath: '/fixture/codex/brief.txt', reportPath: '/fixture/codex/worker.json',
      modelRouting: {
        parameters: { id: 'worker', type: 'implement', project: 'raf', features: [], phase: 'implement', complexity: 'ordinary', tasks: ['work:1', 'work:2'] },
        cause: { status: 'failed', reason }, ...(trigger ? { transitionTrigger: trigger } : {}),
      },
    },
  };
}

function handoffFixture(session: SessionRecord, routing: ModelCatalog, routingSnapshot = snapshot()) {
  const state = {
    observation: { state: 'exited', observedAt: at, exitCode: 0, evidence: 'confirmed exit' } as ProcessObservation,
    finalization: { finalized: true, claimsReleased: true, reason: 'closed' },
  };
  const launches: ModelHandoffLaunch[] = [];
  const request: ModelHandoffRequest = {
    session, signal: { runId: session.runId, observation: session.launchContext!.modelRouting!.cause! }, ownerAction: 'continue',
    startupCleanup: { retrySafe: true, pending: [] },
  };
  const ports: ModelHandoffPorts = {
    currentSession: async () => structuredClone(session),
    inspect: async () => state.observation,
    checkFinalReport: async () => ({ runId: session.runId, status: 'failed', reason: 'accepted failed' }),
    finalize: async () => state.finalization,
    readCurrentWork: async () => ({ status: 'ready', assignment, request: { complexity: 'ordinary', role: 'implement' }, evidence: ['/fixture/codex/worker.json'] }),
    readRouting: async () => ({ catalog: routing, snapshot: routingSnapshot }),
    launchNew: async input => {
      launches.push(structuredClone(input));
      return { status: 'started', session: { ...structuredClone(session), runId: 'claude-run', state: 'running',
        launchContext: { ...session.launchContext!, selection: input.selection, reportPath: '/fixture/claude/worker.json' } } };
    },
  };
  return { request, ports, state, launches };
}

test('routing names the configured target runner and nothing without configuration', () => {
  assert.equal(runnerTransitionTarget(catalog(), 'codex'), 'claude');
  assert.equal(runnerTransitionTarget(catalog(), 'claude'), undefined);
  assert.equal(runnerTransitionTarget(catalog(null), 'codex'), undefined);
});

test('handoff catalog keeps only target runner models for a transition and drops only the cause model otherwise', () => {
  const transition = handoffCatalog(catalog(), { causeModel: 'codex-ordinary', targetRunner: 'claude' });
  assert.deepEqual(transition.models.map(model => model.runner), ['claude', 'claude', 'claude']);
  const general = handoffCatalog(catalog(), { causeModel: 'codex-ordinary' });
  assert.deepEqual(general.models.map(model => model.id), ['codex-decision', 'grok-ordinary', 'claude-mechanical', 'claude-ordinary', 'claude-decision']);
});

for (const trigger of ['refused', 'launch-failed'] as const) {
  test(`codex ${trigger} starts claude with a model of the same complexity for the same items`, async () => {
    const f = handoffFixture(codexSession(trigger), catalog());
    const result = await handoffModelRun(f.request, f.ports);
    assert.equal(result.status, 'started');
    assert.equal(f.launches.length, 1);
    assert.deepEqual({ runner: f.launches[0].selection.runner, model: f.launches[0].selection.model }, { runner: 'claude', model: 'claude-ordinary' });
    assert.deepEqual(f.launches[0].assignment, assignment);
    assert.deepEqual(f.launches[0].runnerTransition, { trigger, from: 'codex', cause: 'Cannot perform the assignment' });
    for (const part of ['codex → claude', trigger, 'Cannot perform the assignment', 'claude-ordinary']) assert.ok(result.reason.includes(part), `${part} in ${result.reason}`);
  });
}

test('refused run of a runner without a configured transition keeps the existing handoff to another model', async () => {
  const f = handoffFixture(codexSession('refused'), catalog([]));
  const result = await handoffModelRun(f.request, f.ports);
  assert.equal(result.status, 'started');
  assert.equal(f.launches[0].selection.model, 'codex-decision');
  assert.equal(f.launches[0].runnerTransition, undefined);
});

test('failed launch without a configured transition starts nothing and is settled', async () => {
  const f = handoffFixture(codexSession('launch-failed', 'CLI error'), catalog([]));
  const result = await handoffModelRun(f.request, f.ports);
  assert.equal(result.status, 'complete');
  assert.deepEqual(f.launches, []);
});

for (const [name, routingSnapshot, unavailable] of [
  ['disabled by main', snapshot({ runnerEnabled: { codex: true, claude: false, grok: true } }), 'No enabled models or runners'],
  ['out of quota', snapshot({ quotas: [{ runner: 'claude', pool: 'claude-ordinary', status: 'exhausted' }, { runner: 'claude', pool: 'claude-decision', status: 'exhausted' }] }), 'No suitable capacity'],
] as const) {
  test(`claude ${name} keeps the work waiting with the trigger and never substitutes another runner`, async () => {
    const f = handoffFixture(codexSession('refused'), catalog(), routingSnapshot);
    const result = await handoffModelRun(f.request, f.ports);
    assert.equal(result.status, 'waiting');
    assert.deepEqual(f.launches, []);
    for (const part of ['codex → claude', 'refused', 'Cannot perform the assignment', unavailable]) assert.ok(result.reason.includes(part), `${part} in ${result.reason}`);
  });
}

for (const observation of [
  { state: 'alive', observedAt: at, identity: { pid: 1, startedAt: at, runner: 'codex', runnerSessionId: null, tmuxSession: 'pane', evidence: {} } },
  { state: 'unknown', observedAt: at, error: 'scan failed' },
] as ProcessObservation[]) {
  test(`codex process ${observation.state} blocks the transition and no parallel attempt starts`, async () => {
    const session = { ...codexSession('refused'), process: { pid: 1, startedAt: at, runner: 'codex', runnerSessionId: null, tmuxSession: 'pane', evidence: {} } };
    const f = handoffFixture(session, catalog());
    f.state.observation = observation;
    assert.equal((await handoffModelRun(f.request, f.ports)).status, 'waiting');
    assert.deepEqual(f.launches, []);
  });
}

test('unreleased codex reservation blocks the transition', async () => {
  const f = handoffFixture(codexSession('launch-failed'), catalog());
  f.state.finalization = { finalized: true, claimsReleased: false, reason: 'claims are still held' };
  assert.equal((await handoffModelRun(f.request, f.ports)).status, 'waiting');
  assert.deepEqual(f.launches, []);
});

for (const ownerAction of ['paused', 'stopped'] as const) {
  test(`owner ${ownerAction} is not bypassed by the transition`, async () => {
    const f = handoffFixture(codexSession('refused'), catalog());
    assert.equal((await handoffModelRun({ ...f.request, ownerAction }, f.ports)).status, 'ignored');
    assert.deepEqual(f.launches, []);
  });
}

function memoryTransaction(session: SessionRecord): { tx: SessionTransaction; read(): SessionRecord } {
  const rows = new Map([[session.runId, session]]);
  const tx = {
    getSession: (runId: string) => rows.get(runId), putSession: (row: SessionRecord) => { rows.set(row.runId, row); }, deleteReservation: () => {},
  } as unknown as SessionTransaction;
  return { tx, read: () => rows.get(session.runId)! };
}

function liveSession(patch: Partial<SessionRecord>): SessionRecord {
  const closed = codexSession(undefined);
  const { cause, ...routing } = closed.launchContext!.modelRouting!;
  return { ...closed, state: 'exited', finishedAt: undefined, launchContext: { ...closed.launchContext!, modelRouting: routing },
    observation: { state: 'exited', observedAt: at, exitCode: 0, evidence: 'exit' }, ...patch };
}

test('accepted failed without result is saved for the transition with the report answer as the cause', () => {
  const f = memoryTransaction(liveSession({ result: { status: 'failed', response: 'Refusing the assignment', proof: { commits: [] }, refused: true } }));
  closeSessionInTransaction(f.tx, f.read(), at);
  const routing = f.read().modelHandoff?.launchContext.modelRouting;
  assert.equal(routing?.transitionTrigger, 'refused');
  assert.deepEqual(routing?.cause, { status: 'failed', reason: 'Refusing the assignment' });
});

test('accepted failed with a partial result keeps the existing handoff without a transition trigger', () => {
  const f = memoryTransaction(liveSession({ result: { status: 'failed', response: 'Half done', proof: { commits: [{ repository: '/r', sha: 'a' }] } } }));
  closeSessionInTransaction(f.tx, f.read(), at);
  const routing = f.read().modelHandoff?.launchContext.modelRouting;
  assert.equal(routing?.transitionTrigger, undefined);
  assert.deepEqual(routing?.cause, { status: 'exited', exitCode: 0 });
});

test('launch failed before the CLI session is saved for the transition although the launch was aborted', () => {
  const session = liveSession({ state: 'reserved', observation: undefined, abortReason: 'Runner readiness limited: quota' });
  session.launchContext!.modelRouting = { ...session.launchContext!.modelRouting!, cause: { status: 'failed', reason: 'Runner readiness limited: quota' }, transitionTrigger: 'launch-failed' };
  const f = memoryTransaction(session);
  closeSessionInTransaction(f.tx, f.read(), at);
  assert.equal(f.read().modelHandoff?.launchContext.modelRouting?.transitionTrigger, 'launch-failed');
});

test('aborted launch without an adapter confirmed failure is not handed off', () => {
  const f = memoryTransaction(liveSession({ state: 'reserved', observation: undefined, abortReason: 'Launch cancelled' }));
  closeSessionInTransaction(f.tx, f.read(), at);
  assert.equal(f.read().modelHandoff, undefined);
});

for (const result of [
  { status: 'failed', response: 'Claude refused too', proof: null, refused: true as const },
  { status: 'failed', response: 'Partial', proof: null },
  undefined,
]) {
  test(`run created by a transition is never handed off again: ${result ? result.response : 'exit without report'}`, () => {
    const transition = { trigger: 'refused' as const, from: 'codex', cause: 'Cannot perform the assignment', runner: 'claude', model: 'claude-ordinary' };
    const f = memoryTransaction(liveSession({ runnerTransition: transition, ...(result ? { result } : {}) }));
    closeSessionInTransaction(f.tx, f.read(), at);
    assert.equal(f.read().modelHandoff, undefined);
    assert.deepEqual(f.read().runnerTransition, transition);
  });
}

function report(patch: Partial<AgentReport>): AgentReport {
  return { status: 'failed', answer: 'No', commits: [], changes: [{ id: 'work', items: [{ id: '1', status: 'failed' }, { id: '2', status: 'failed' }] }], ...patch };
}

test('refusal is an accepted failed report without succeeded items and without own commits', () => {
  assert.equal(refusedWithoutResult(report({})), true);
  assert.equal(refusedWithoutResult(report({ commits: undefined })), true);
  assert.equal(refusedWithoutResult(report({ commits: [{ repository: '/fixture/raf-develop', sha: 'a'.repeat(40) }] })), false);
  assert.equal(refusedWithoutResult(report({ changes: [{ id: 'work', items: [{ id: '1', status: 'succeeded' }, { id: '2', status: 'failed' }] }] })), false);
  assert.equal(refusedWithoutResult(report({ status: 'succeeded', changes: [{ id: 'work', items: [{ id: '1', status: 'succeeded' }, { id: '2', status: 'succeeded' }] }] })), false);
});

async function wrapperFixture(t: { after(fn: () => Promise<void>): void }, readiness: LaunchReadiness, deliver: () => Promise<void>) {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'raf-transition-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));
  const request: LaunchWrapperRequest = {
    tmpRoot, statePath: join(tmpRoot, 'state.sqlite'), runId: 'run-one', address: 'worker', cwd: tmpRoot, tmuxSession: 'owned',
    selection: { runner: 'codex', model: 'codex-ordinary', effort: 'medium' }, brief: 'brief', readinessTimeoutMs: 50,
    assignment: { ...assignment, root: tmpRoot },
  };
  const identity = { pid: process.pid, startedAt: at, runner: 'codex', runnerSessionId: 'native', tmuxSession: 'owned', evidence: { runId: 'run-one', command: process.execPath } };
  const failures: boolean[] = [];
  const ports: LaunchWrapperPorts = {
    transport: {
      startWithoutInput: async () => {}, waitReady: async () => readiness,
      ownership: async () => ({ state: 'mismatch', reason: 'identity changed' }), deliver,
      waitExit: async () => ({ code: 0, signal: null }), stop: async () => {},
    },
    report: {
      fs: { mkdir: async path => { await mkdir(path, { recursive: true }); }, readText: async path => { try { return await readFile(path, 'utf8'); } catch { return null; } }, removeTree: async () => {} },
      watch: () => () => {}, now: () => at, verifyAssignmentCompletion: async () => ({ ok: true, issues: [] }), diagnostic: async () => {},
    },
    lifecycle: {
      started: async () => {}, acceptReport: async () => {}, finish: async () => {},
      failed: async (_runId, _reason, _recoverable, beforeSession) => { failures.push(beforeSession); },
    },
    handshake: async () => {},
  };
  ports.transport.ownership = (() => {
    let calls = 0;
    return async () => calls++ === 0 ? { state: 'owned', identity, processKind: 'agent' } : { state: 'mismatch', reason: 'identity changed' };
  })();
  return { request, ports, failures };
}

test('launch wrapper reports a failure before the CLI session only until the runner is ready', async t => {
  const limited = await wrapperFixture(t, { state: 'unknown_screen', reason: 'usage limit reached' }, async () => {});
  await assert.rejects(runLaunchWrapper(limited.request, limited.ports), /Runner readiness unknown_screen: usage limit reached/);
  assert.deepEqual(limited.failures, [true]);
  const delivered = await wrapperFixture(t, { state: 'ready', runnerSessionId: 'native' }, async () => { throw new Error('delivery failed'); });
  await assert.rejects(runLaunchWrapper(delivered.request, delivered.ports), /delivery failed/);
  assert.deepEqual(delivered.failures, [false]);
});

const constants = JSON.parse(readFileSync(new URL('../../conf/raf-constants.json', import.meta.url), 'utf8'));
const projects = JSON.parse(readFileSync(new URL('../../conf/projects.json', import.meta.url), 'utf8'));

const unitRoot = '/unit/orchestrator';
const unitContext = { orchestratorRoot: unitRoot, confRoot: `${unitRoot}/conf`, artifactPath: '/unit/catalog.json', statePath: '/unit/state.sqlite',
  tmpRoot: '/unit/tmp', mode: 'test' as const, commandStartedAtMs: 100, resolveCaller: async () => ({ addressId: 'main' }) };
const unitStore = { close: () => {}, initializeRunners: () => {}, recordCommandDuration: () => {}, getRunnerEnabled: () => undefined } as unknown as StateStore;

function launchServices(reserve: (launch: RuntimeLaunch) => void) {
  const seen: { brief?: string } = {};
  const services = {
    assignment: { validate: async () => ({ ok: true, snapshot: assignment }), compose: async () => 'stage brief' },
    resolveTask: async () => ({ branch: 'develop', outcome: 'unit', writeBoundaries: [unitRoot], sources: [], reportSchema: { type: 'object' }, requested: { ramBytes: 1, diskBytes: {} }, requiredFileSystemIds: [] }),
    route: async () => ({ ok: true, project: 'raf', branch: 'develop', cwd: `${unitRoot}/raf-develop` }),
    routingSnapshot: async () => snapshot(), selectModel, listModels: () => [],
    prepareReport: async () => ({ reportPath: '/unit/report.json', reportWrapper: { wrap: (command: unknown) => command }, cleanupUnstarted: async () => {} }),
    reserve: async (launch: RuntimeLaunch) => { reserve(launch); return { admitted: true, admission: null }; },
    adapter: { start: async (request: { brief: string; selection: unknown }) => { seen.brief = request.brief; return { tmuxSession: 'unit-session', selection: request.selection }; } },
    verifyStarted: async (launch: RuntimeLaunch) => ({ pid: 42, startedAt: at, runner: launch.selection.runner, runnerSessionId: 'native', tmuxSession: 'unit-session', evidence: {} }),
    commitStarted: async () => true, compensate: async () => ({ stopped: true }), abortLaunch: async () => {},
  } as unknown as RuntimeServices;
  return { services, seen };
}

function agentRunCatalog(models: ModelCatalog) {
  const handlers = createAppRuntime(unitContext, {} as AppRuntimeDependencies).handlers;
  return compileCatalog({ ...constants, commands: constants.commands.filter((command: { path: string[] }) => command.path.join(' ') === 'agent run') }, models, Object.keys(handlers), projects);
}

async function launchSuccessor(handoff: ModelHandoffLaunch) {
  const models = catalog();
  let reserved: RuntimeLaunch | undefined;
  const { services, seen } = launchServices(launch => { reserved = launch; });
  const dependencies: AppRuntimeDependencies = {
    loadConfiguration: async () => ({ catalog: agentRunCatalog(models), models, commandTiming: { emaAlpha: 0.5, sqliteOnlyMeanBudgetMs: 100 } }),
    openStore: async () => unitStore, createServices: async () => services,
    nextRunIdentity: () => ({ runId: '813e07e8-f351-49ba-bd81-264586af8227', tmuxSession: 'unit-session' }), now: () => 100,
  };
  const runtime = createAppRuntime(unitContext, dependencies);
  try {
    const result = await runtime.launchHandoff(codexSession('refused').launchContext!.modelRouting!.parameters, handoff) as { runner: string; model: string };
    return { brief: seen.brief, launch: reserved, result };
  } finally { await runtime.close(); }
}

function successorHandoff(transition: boolean): ModelHandoffLaunch {
  const models = catalog();
  const base = { predecessorRunId: 'codex-run', causeModel: 'codex-ordinary', assignment, evidence: ['/fixture/codex/worker.json'], cause: { status: 'failed' as const, reason: 'Cannot perform the assignment' } };
  const runnerTransition = transition ? { runnerTransition: { trigger: 'refused' as const, from: 'codex', cause: 'Cannot perform the assignment' } } : {};
  const selection = selectModel(handoffCatalog(models, { causeModel: 'codex-ordinary', ...(transition ? { targetRunner: 'claude' } : {}) }), snapshot(), { complexity: 'ordinary', role: 'implement', previousModel: 'codex-ordinary' });
  assert.equal(selection.status, 'selected');
  return { ...base, ...runnerTransition, selection: selection as ModelHandoffLaunch['selection'] };
}

test('transition launch delivers the unchanged stage brief to claude and carries the transition to the reservation', async () => {
  const handoff = successorHandoff(true);
  const launched = await launchSuccessor(handoff);
  assert.equal(launched.brief, 'stage brief');
  assert.deepEqual({ runner: launched.result.runner, model: launched.result.model }, { runner: 'claude', model: 'claude-ordinary' });
  assert.deepEqual(launched.launch?.handoff?.runnerTransition, handoff.runnerTransition);
  assert.deepEqual(handoffPolicy(catalog(), handoff).models.map(model => model.runner), ['claude', 'claude', 'claude']);
});

test('ordinary handoff launch still appends the predecessor evidence to the brief', async () => {
  const launched = await launchSuccessor(successorHandoff(false));
  assert.match(launched.brief ?? '', /^stage brief\nПопередній runId: codex-run\./);
  assert.equal(launched.result.model, 'codex-decision');
});

test('agent ps and agent.started payload expose the transition of the current run', () => {
  const transition = { trigger: 'refused' as const, from: 'codex', cause: 'Cannot perform the assignment', runner: 'claude', model: 'claude-ordinary' };
  const session: SessionRecord = { ...codexSession(undefined), runId: 'claude-run', state: 'running', runnerTransition: transition };
  assert.deepEqual(agentPsView(session).runnerTransition, transition);
  assert.equal('launchContext' in agentPsView(session), false);
});

function configurationRoot(t: { after(fn: () => void): void }, runnerTransitions: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'raf-transition-conf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'conf'));
  const models = catalog(null);
  writeFileSync(join(root, 'conf', 'models.json'), JSON.stringify({ ...models, routing: { ...models.routing, ...(runnerTransitions === undefined ? {} : { runnerTransitions }) } }));
  writeFileSync(join(root, 'conf', 'raf.json'), readFileSync(new URL('../../conf/raf.json', import.meta.url)));
  return root;
}

test('configuration accepts an absent or valid runner transition list', t => {
  assert.equal(readConfiguration(configurationRoot(t, undefined), compiledStub).models.routing.runnerTransitions, undefined);
  assert.deepEqual(readConfiguration(configurationRoot(t, [{ from: 'codex', to: 'claude' }]), compiledStub).models.routing.runnerTransitions, [{ from: 'codex', to: 'claude' }]);
});

for (const [name, value] of [
  ['unknown target runner', [{ from: 'codex', to: 'absent' }]],
  ['unknown source runner', [{ from: 'absent', to: 'claude' }]],
  ['transition to itself', [{ from: 'codex', to: 'codex' }]],
  ['two targets for one source', [{ from: 'codex', to: 'claude' }, { from: 'codex', to: 'grok' }]],
  ['not a list', { from: 'codex', to: 'claude' }],
] as const) {
  test(`configuration rejects runner transitions: ${name}`, t => {
    assert.throws(() => readConfiguration(configurationRoot(t, value), compiledStub), /Invalid models.json configuration/);
  });
}

const compiledStub = { reportStatuses: [], commands: [] } as unknown as Parameters<typeof readConfiguration>[1];

function productionFixture(t: { after(fn: () => void): void }, predecessor: SessionRecord, models: ModelCatalog) {
  const directory = mkdtempSync(join(tmpdir(), 'raf-transition-state-'));
  const store = openStateStore(join(directory, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.sessionRepository.transaction(tx => { tx.putSession(predecessor); closeSessionInTransaction(tx, predecessor, at); });
  const launches: RuntimeLaunch[] = [];
  const { services, seen } = launchServices(launch => {
    launches.push(launch);
    store.sessionRepository.transaction(tx => {
      tx.putSession({ runId: launch.runId, addressId: launch.addressId, revision: 0, state: 'reserved', activity: launch.activity });
      tx.putSession({ ...tx.getSession(predecessor.runId)!, successorRunId: launch.runId, modelHandoff: undefined });
    });
  });
  const settle = () => runProductionModelHandoffs({
    store, context: unitContext,
    loadConfiguration: async () => ({ catalog: agentRunCatalog(models), models, commandTiming: { emaAlpha: 0.5, sqliteOnlyMeanBudgetMs: 100 } }),
    createServices: async () => services, inspect: async () => ({ state: 'exited', observedAt: at, exitCode: 0, evidence: 'exit' }),
    assignmentPorts: { cli: { exec: async () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({ tasks: assignment.changes[0].items.map(item => ({ ...item, done: false })) }) }) } } as never,
  });
  const read = () => store.sessionRepository.transaction(tx => tx.getSession(predecessor.runId), 'read');
  return { settle, read, launches, seen };
}

test('settling a refused codex run launches claude once with the original parameters and the unchanged brief', async t => {
  const f = productionFixture(t, liveSession({ result: { status: 'failed', response: 'Cannot perform the assignment', proof: null, refused: true } }), catalog());
  const results = await f.settle();
  assert.deepEqual(results.map(result => result.status), ['started']);
  assert.equal(f.launches.length, 1);
  assert.deepEqual({ runner: f.launches[0].selection.runner, model: f.launches[0].selection.model }, { runner: 'claude', model: 'claude-ordinary' });
  assert.deepEqual(f.launches[0].activity.features, []);
  assert.deepEqual(f.launches[0].assignment, assignment);
  assert.deepEqual(f.launches[0].handoff?.runnerTransition, { trigger: 'refused', from: 'codex', cause: 'Cannot perform the assignment' });
  assert.equal(f.seen.brief, 'stage brief');
  assert.equal(f.read()?.modelHandoff, undefined);
  assert.deepEqual(await f.settle(), []);
  assert.equal(f.launches.length, 1);
});

test('settling a failed launch of a runner without a configured transition starts nothing and clears the pending handoff', async t => {
  const session = liveSession({ state: 'reserved', observation: undefined, abortReason: 'Runner readiness timeout' });
  session.launchContext!.modelRouting = { ...session.launchContext!.modelRouting!, cause: { status: 'failed', reason: 'Runner readiness timeout' }, transitionTrigger: 'launch-failed' };
  const f = productionFixture(t, session, catalog([]));
  assert.ok(f.read()?.modelHandoff);
  assert.deepEqual((await f.settle()).map(result => result.status), ['complete']);
  assert.deepEqual(f.launches, []);
  assert.equal(f.read()?.modelHandoff, undefined);
});
