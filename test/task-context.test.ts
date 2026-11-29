import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rename, rm, stat, access, symlink, unlink } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAppRuntime, type RuntimeConfiguration, type RuntimeContext, type RuntimeRunParameters, type RuntimeServices, type RuntimeTaskContext } from '../src/app-runtime.ts';
import { createProductionServices } from '../src/production-runtime.ts';
import { compileCatalog } from '../src/catalog.ts';
import { failureContext } from '../src/cli-contract.ts';
import { openStateStore, type StateStore } from '../src/state-store.ts';
import { createAgentReportWatcher, type AgentReportExit, type AgentReportResult } from '../src/agent-report.ts';
import type { AdapterCommand, AdapterCommandExecutor } from '../src/agent-adapters.ts';
import type { AssignmentBriefContext, AssignmentSnapshot } from '../src/assignment.ts';
import type { ModelCatalog, ModelSelection } from '../src/model-routing.ts';
import {
  assignmentFingerprint, bindWorkspaceBoundaries, deriveTaskContext, rafCommandFor, rafEntrypointPath, rafSubcommandsFor, loadTaskContextConfiguration, resolveGitWriteBoundaries, writeTaskContextFile,
  TASK_CONTEXT_FILE_NAME, type TaskContextConfiguration, type TaskContextEnvelope,
} from '../src/task-context.ts';
import { agentChannelReadOnlyPaths } from '../src/main-switch-agent-launcher.ts';
import { configuredWorkspaceRoute } from '../src/workspace-routing.ts';
import { writeGitWorktreeLayout } from './git-worktree-fixture.ts';

const realConf = new URL('../../conf/', import.meta.url);
const constants = JSON.parse(readFileSync(new URL('raf-constants.json', realConf), 'utf8'));
const models: ModelCatalog = JSON.parse(readFileSync(new URL('models.json', realConf), 'utf8'));
const realProjects = JSON.parse(readFileSync(new URL('projects.json', realConf), 'utf8'));
const realFlow = readFileSync(new URL('flow.json', realConf), 'utf8');
const flowResources = JSON.parse(realFlow).resources;
const catalog = compileCatalog(constants, models, constants.commands.map((command: { path: string[] }) => command.path.join(' ')), realProjects);
const estimateReason = /resource estimate|оцінка резерву/i;
const fixtureResourceEstimates = {
  agentTypes: Object.fromEntries(constants.agentTypes.filter((type: { launchableByRaf: boolean }) => type.launchableByRaf).map((type: { id: string }) => [type.id, type.id === 'hotfix'
    ? { ramBytes: 2048, diskBytesPerFileSystem: 3072 }
    : { ramBytes: 4096, diskBytesPerFileSystem: 8192 }])),
};

const descriptions = {
  a11: 'Вивести контекст за `conf/flow.json`. Перевірка: node --test test/a.test.ts дає код 0.',
  a12: 'Друге завдання зміни A. Перевірка: ручний огляд звіту.',
  b11: 'Завдання зміни B з тим самим номером. Перевірка: інший доказ для B.',
  c11: 'Прочитати `conf/missing-source.json` перед роботою. Перевірка: файл прочитано.',
};

const changes: Record<string, { tasksMd: string; items: { id: string; description: string }[] }> = {
  'change-a': {
    tasksMd: `## Джерела за етапом\n\n- 1.1: openspec/specs/core/demo/spec.md — демо-вимога для 1.1; openspec/changes/change-a/design.md — контракт для 1.1; openspec/changes/change-a/extra-design.md — залежність для 1.1; openspec/changes/change-a/specs/projects/raf/change-a/spec.md — delta для 1.1.\n- 1.2: conf/stage-only-for-a12.json — джерело лише для 1.2.\n\n## 1. Робота\n\n- [ ] 1.1 ${descriptions.a11}\n- [ ] 1.2 ${descriptions.a12}\n`,
    items: [{ id: '1.1', description: descriptions.a11 }, { id: '1.2', description: descriptions.a12 }],
  },
  'change-b': {
    tasksMd: `## 1. Робота\n\n- [ ] 1.1 ${descriptions.b11}\n`,
    items: [{ id: '1.1', description: descriptions.b11 }],
  },
  'change-c': {
    tasksMd: `## 1. Робота\n\n- [ ] 1.1 ${descriptions.c11}\n`,
    items: [{ id: '1.1', description: descriptions.c11 }],
  },
};

const baseParams: RuntimeRunParameters = { id: 'worker', type: 'implement', project: 'raf', features: ['agent-run'], phase: 'implement', complexity: models.routing.complexityOrder[0], tasks: ['change-a:1.1'] };

function snapshotFor(root: string, tasks: readonly string[]): AssignmentSnapshot {
  const grouped = new Map<string, { id: string; description: string }[]>();
  for (const task of tasks) {
    const [change, item] = task.split(':');
    const found = changes[change].items.find(row => row.id === item)!;
    grouped.set(change, [...(grouped.get(change) ?? []), { ...found }]);
  }
  return { root, changes: [...grouped].map(([id, items]) => ({ id, items })), baselineArchives: [] };
}

function failureText(error: unknown): string {
  return `${error instanceof Error ? error.message : String(error)} ${JSON.stringify(failureContext(error) ?? {})}`;
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

const normalize = (root: string, path: string) => resolve(root, path).replace(/\/+$/, '');
const sourcePath = (line: string) => line.split(' — ')[0];

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'raf-task-context-'));
  const home = join(root, 'home');
  const confRoot = join(root, 'conf');
  const tmpRoot = join(home, '.raf', 'tmp');
  const statePath = join(home, '.raf', 'state.sqlite');
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(confRoot, { recursive: true }), mkdir(tmpRoot, { recursive: true, mode: 0o700 }), mkdir(join(root, 'raf-develop')), mkdir(join(root, 'raf-main')), mkdir(join(root, 'raf-hotfix')), mkdir(join(root, 'solo-develop'))]);
  const projects = {
    version: 1, profiles: realProjects.profiles, layout: realProjects.layout,
    projects: {
      raf: { path: 'raf-main', profile: 'raf', branchPaths: { main: 'raf-main', develop: 'raf-develop', hotfix: 'raf-hotfix' }, usesSharedLibs: false },
      solo: { path: 'solo-develop', profile: 'raf', branchPaths: { develop: 'solo-develop' }, usesSharedLibs: false },
      orchestrator: { path: '.', profile: 'orchestrator' },
    },
  };
  await Promise.all([
    writeFile(join(confRoot, 'projects.json'), JSON.stringify(projects)),
    writeFile(join(confRoot, 'raf-constants.json'), JSON.stringify(constants)),
    writeFile(join(confRoot, 'models.json'), JSON.stringify(models)),
    writeFile(join(confRoot, 'raf.json'), readFileSync(new URL('raf.json', realConf))),
    writeFile(join(confRoot, 'flow.json'), JSON.stringify({ ...JSON.parse(realFlow), resourceEstimates: fixtureResourceEstimates })),
    writeFile(join(confRoot, 'test-runs.json'), readFileSync(new URL('test-runs.json', realConf))),
    writeFile(join(confRoot, 'stage-only-for-a12.json'), '{}'),
  ]);
  await Promise.all([mkdir(join(confRoot, 'briefs', 'runners'), { recursive: true }), mkdir(join(confRoot, 'briefs', 'tasks'), { recursive: true })]);
  await Promise.all([
    writeFile(join(confRoot, 'briefs', 'runners', 'codex.md'), 'FIXTURE_RUNNER'),
    writeFile(join(confRoot, 'briefs', 'tasks', 'implement.md'), 'FIXTURE_STAGE'),
    writeFile(join(confRoot, 'briefs', 'completion.md'), 'FIXTURE_COMPLETION'),
  ]);
  const writeChange = async (change: string, extra: Record<string, string>) => {
    const changeRoot = join(root, 'openspec', 'changes', change);
    await mkdir(join(changeRoot, 'specs', 'projects', 'raf', change), { recursive: true });
    await Promise.all([
      writeFile(join(changeRoot, 'tasks.md'), changes[change].tasksMd),
      writeFile(join(changeRoot, 'proposal.md'), `# ${change}\n`),
      writeFile(join(changeRoot, 'design.md'), `# ${change} design\n`),
      writeFile(join(changeRoot, 'specs', 'projects', 'raf', change, 'spec.md'), '## ADDED Requirements\n'),
      ...Object.entries(extra).map(([name, content]) => writeFile(join(changeRoot, name), content)),
    ]);
  };
  await writeChange('change-a', { 'extra-design.md': '# extra\n', 'unrelated-design.md': '# не стосується 1.1\n', 'notes.md': 'не джерело\n' });
  await writeChange('change-b', {});
  await writeChange('change-c', {});
  await mkdir(join(root, 'openspec', 'specs', 'core', 'demo'), { recursive: true });
  await writeFile(join(root, 'openspec', 'specs', 'core', 'demo', 'spec.md'), '# demo\n');
  await mkdir(join(root, 'questions', 'projects', 'raf'), { recursive: true });
  await writeFile(join(root, 'questions', 'projects', 'raf', 'questions.md'), '# Питання\n');
  const configuration: TaskContextConfiguration = { projects, reportStatuses: constants.reportStatuses, resources: structuredClone(flowResources), resourceEstimates: structuredClone(fixtureResourceEstimates) };
  return { root, home, confRoot, tmpRoot, statePath, configuration };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

function fakeOpenSpec(args: readonly string[]) {
  const json = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
  if (args[0] === '--version') return { exitCode: 0, stdout: '1.14.3\n', stderr: '' };
  if (args[0] === 'list' && args.includes('--archived')) return json({ changes: [] });
  if (args[0] === 'list') return json({ changes: Object.entries(changes).map(([name, change]) => ({ name, completedTasks: 0, totalTasks: change.items.length })) });
  if (args[0] === 'instructions' && args[1] === 'apply') {
    const change = changes[args[args.indexOf('--change') + 1]];
    if (!change) return { exitCode: 1, stdout: '', stderr: 'unknown change' };
    return json({ tasks: change.items.map((item, index) => ({ id: String(index + 1), description: `${item.id} ${item.description}`, done: false })) });
  }
  return { exitCode: 2, stdout: '', stderr: `unexpected openspec ${args.join(' ')}` };
}

function fixtureGit(repository: string, args: readonly string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && !['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL'].includes(key)) delete env[key];
  const result = spawnSync('git', ['-c', 'user.name=Task context fixture', '-c', 'user.email=task-context@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${repository}: git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

async function writeCommittedGitWorktreeLayout(root: string) {
  const commonDir = join(root, '.git', 'modules', 'raf');
  const primary = join(root, 'raf-main');
  fixtureGit(root, ['init', '--quiet', '--initial-branch=main']);
  await mkdir(dirname(commonDir), { recursive: true });
  fixtureGit(primary, ['init', '--quiet', '--initial-branch=main', `--separate-git-dir=${commonDir}`]);
  fixtureGit(primary, ['commit', '--quiet', '--allow-empty', '-m', 'fixture main launch baseline']);
  fixtureGit(primary, ['worktree', 'add', '--quiet', '-b', 'develop', join(root, 'raf-develop')]);
  return {
    rootGitDir: realpathSync(join(root, '.git')),
    commonDir: realpathSync(commonDir),
    worktreeGitDir: realpathSync(join(commonDir, 'worktrees', 'raf-develop')),
  };
}

async function harness(t: TestContext, w: Workspace, override: (services: RuntimeServices) => RuntimeServices = services => services) {
  for (const [repository, branch] of [[w.root, 'main'], [join(w.root, 'raf-develop'), 'develop']]) {
    if (!(await exists(join(repository, '.git')))) fixtureGit(repository, ['init', '--quiet', `--initial-branch=${branch}`]);
    fixtureGit(repository, ['commit', '--quiet', '--allow-empty', '-m', 'fixture task-context launch baseline']);
    assert.equal(realpathSync(fixtureGit(repository, ['rev-parse', '--show-toplevel'])), realpathSync(repository));
  }
  const calls: AdapterCommand[] = [];
  const execute: AdapterCommandExecutor = async command => {
    calls.push(structuredClone(command));
    if (command.executable === 'openspec') return fakeOpenSpec(command.args);
    if (command.executable === 'git') return { exitCode: 0, stdout: `${fixtureGit(command.cwd ?? w.root, [...command.args])}\n`, stderr: '' };
    throw new Error(`Forbidden executable in unit fixture: ${command.executable}`);
  };
  let store: StateStore | undefined;
  const context: RuntimeContext = { orchestratorRoot: w.root, confRoot: w.confRoot, artifactPath: join(w.root, 'catalog.json'), statePath: w.statePath, tmpRoot: w.tmpRoot, mode: 'test', commandStartedAtMs: 0, resolveCaller: async () => undefined };
  const configuration: RuntimeConfiguration = { catalog, models, commandTiming: { emaAlpha: 0.1, sqliteOnlyMeanBudgetMs: 100 } };
  const runtime = createAppRuntime(context, {
    loadConfiguration: async () => configuration,
    openStore: async path => (store = openStateStore(path)),
    createServices: async (opened, config, ctx) => override({ ...await createProductionServices(opened, config, ctx, { execute }), agentQueue: undefined }),
    nextRunIdentity: () => ({ runId: randomUUID(), tmuxSession: randomUUID() }),
    now: () => Date.now(),
  });
  t.after(() => runtime.close());
  const run = (params: RuntimeRunParameters) => Promise.resolve(runtime.handlers['agent run']({ ...params } as unknown as Record<string, unknown>));
  const durable = () => store ? store.sessionRepository.transaction(tx => ({ sessions: tx.listSessions(), reservations: tx.listReservations() })) : { sessions: [], reservations: [] };
  const runDirectories = async () => (await readdir(w.tmpRoot)).filter(name => name !== 'task-context');
  return { calls, run, durable, runDirectories };
}

const fixtureSelection: ModelSelection = { status: 'selected', runner: 'codex', model: 'fixture-model', effort: 'fixture-effort', reason: 'fixture', quota: 'unknown' };

type ReserveInput = Parameters<RuntimeServices['reserve']>[0];

function refusingReserve(seen: ReserveInput[]) {
  return (services: RuntimeServices): RuntimeServices => ({
    ...services,
    routingSnapshot: async () => ({ runnerEnabled: { codex: true }, cliAvailable: { codex: true }, quotas: [] }),
    selectModel: () => fixtureSelection,
    reserve: async input => { seen.push(structuredClone(input)); return { admitted: false, reason: 'fixture admission refused' }; },
  });
}

async function writeFlowResourceEstimates(w: Workspace, resourceEstimates: unknown) {
  const flow = JSON.parse(realFlow);
  if (resourceEstimates === undefined) delete flow.resourceEstimates; else flow.resourceEstimates = resourceEstimates;
  await writeFile(join(w.confRoot, 'flow.json'), JSON.stringify(flow));
}

test('[task-context] 1. agent run без файла task-context/<id>.json виводить контекст і оцінку типу незалежно від порогів рівня', async t => {
  const w = await workspace(t);
  assert.equal(await exists(join(w.tmpRoot, 'task-context', `${baseParams.id}.json`)), false);
  const seen: ReserveInput[] = [];
  const h = await harness(t, w, refusingReserve(seen));
  const failure = await h.run(baseParams).then(() => undefined, error => error);
  assert.ok(failure, 'фікстура відмовляє в допуску, тож запуск не стартує');
  const text = failureText(failure);
  assert.doesNotMatch(text, /TASK_CONTEXT_UNAVAILABLE|TASK_CONTEXT_MISMATCH/);
  assert.doesNotMatch(text, estimateReason);
  assert.match(text, /fixture admission refused/);
  assert.equal(seen.length, 1, 'запуск має дійти до резервування');
  assert.equal(seen[0].requested.ramBytes, fixtureResourceEstimates.agentTypes.implement.ramBytes);
  for (const id of seen[0].requiredFileSystemIds) assert.equal(seen[0].requested.diskBytes[id], fixtureResourceEstimates.agentTypes.implement.diskBytesPerFileSystem, id);
  for (const value of Object.values(seen[0].requested.diskBytes)) assert.equal(value, fixtureResourceEstimates.agentTypes.implement.diskBytesPerFileSystem);
  assert.equal(h.calls.some(call => call.executable === 'tmux'), false);
  const derived = await deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), configuration: w.configuration });
  assert.equal(derived.branch, 'develop');
  assert.equal(derived.outcome, `change-a:1.1 — ${descriptions.a11}`);
  assert.deepEqual(derived.estimate, { status: 'KNOWN', tier: 'normal', ramBytes: fixtureResourceEstimates.agentTypes.implement.ramBytes, diskBytesPerFileSystem: fixtureResourceEstimates.agentTypes.implement.diskBytesPerFileSystem, source: 'conf/flow.json#/resourceEstimates/agentTypes/implement', sources: ['conf/flow.json#/resourceEstimates/agentTypes/implement'] });
  const derive = (parameters: Partial<RuntimeRunParameters>) => deriveTaskContext({ root: w.root, parameters: { ...baseParams, ...parameters }, assignment: snapshotFor(w.root, baseParams.tasks), configuration: w.configuration });
  const qa = await derive({ type: 'qa', phase: 'qa' });
  assert.equal(qa.estimate.status === 'KNOWN' && qa.estimate.tier, 'normal');
  const hotfix = await derive({ type: 'hotfix' });
  assert.deepEqual(hotfix.estimate, { status: 'KNOWN', tier: 'hotfix', ramBytes: fixtureResourceEstimates.agentTypes.hotfix.ramBytes, diskBytesPerFileSystem: fixtureResourceEstimates.agentTypes.hotfix.diskBytesPerFileSystem, source: 'conf/flow.json#/resourceEstimates/agentTypes/hotfix', sources: ['conf/flow.json#/resourceEstimates/agentTypes/hotfix'] });
});

test('[task-context] 2. старий чужий task-context/<id>.json ігнорується', async t => {
  const w = await workspace(t);
  const legacy = join(w.tmpRoot, 'task-context', `${baseParams.id}.json`);
  await mkdir(dirname(legacy), { mode: 0o700 });
  const foreign = { version: 1, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), context: {
    branch: 'main', outcome: 'FOREIGN_OUTCOME', writeBoundaries: ['/FOREIGN_BOUNDARY'], sources: ['FOREIGN_SOURCE — чуже; завжди'],
    requested: { ramBytes: 1, diskBytes: {} }, requiredFileSystemIds: [], reportSchema: { type: 'object', foreign: true },
  } };
  await writeFile(legacy, JSON.stringify(foreign), { mode: 0o600 });
  const seen: ReserveInput[] = [];
  const h = await harness(t, w, refusingReserve(seen));
  const failure = await h.run(baseParams).then(() => undefined, error => error);
  assert.ok(failure);
  const text = failureText(failure);
  assert.doesNotMatch(text, /FOREIGN|TASK_CONTEXT_MISMATCH|TASK_CONTEXT_UNAVAILABLE/);
  assert.match(text, /fixture admission refused/);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen[0]), /FOREIGN/);
  assert.notEqual(seen[0].requested.ramBytes, foreign.context.requested.ramBytes);
  assert.equal(h.calls.some(call => call.executable === 'tmux'), false);
  const derived = await deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), configuration: w.configuration });
  assert.doesNotMatch(JSON.stringify(derived), /FOREIGN/);
  assert.equal(derived.branch, 'develop');
});

test('[task-context] 3. гілка: implement і qa → develop, raf hotfix → hotfix, відсутній ключ → UNKNOWN_BRANCH без підстановки', async t => {
  const w = await workspace(t);
  const derive = (parameters: Partial<RuntimeRunParameters>) => deriveTaskContext({ root: w.root, parameters: { ...baseParams, ...parameters }, assignment: snapshotFor(w.root, baseParams.tasks), configuration: w.configuration });
  assert.equal((await derive({ type: 'implement' })).branch, 'develop');
  assert.equal((await derive({ type: 'qa', phase: 'qa' })).branch, 'develop');
  const hotfix = await derive({ type: 'hotfix' });
  assert.equal(hotfix.branch, 'hotfix');
  const hotfixBoundaries = bindWorkspaceBoundaries(hotfix, join(w.root, 'raf-hotfix'));
  assert.ok(hotfixBoundaries.includes(join(w.root, 'raf-hotfix')));
  for (const branch of ['main', 'develop']) assert.equal(hotfixBoundaries.includes(join(w.root, `raf-${branch}`)), false);
  const missingRoute = structuredClone(w.configuration);
  delete missingRoute.projects.projects.raf.branchPaths!.hotfix;
  await assert.rejects(deriveTaskContext({ root: w.root, parameters: { ...baseParams, type: 'hotfix' }, assignment: snapshotFor(w.root, baseParams.tasks), configuration: missingRoute }), error => {
    const text = failureText(error);
    for (const pattern of [/UNKNOWN_BRANCH/, /branchPaths\/hotfix/, /main/, /develop/]) assert.match(text, pattern);
    return true;
  });
  await assert.rejects(derive({ type: 'hotfix', project: 'solo' }), error => /UNKNOWN_BRANCH/.test(failureText(error)));
  assert.equal((await derive({ type: 'hotfix', project: 'orchestrator' })).branch, 'main');
});

for (const { project, type, description, branch } of [
  { project: 'stitchly', type: 'implement', description: '[implement] [candidate] stitchly: коло кандидата.', branch: 'pre-release' },
  { project: 'stitchly', type: 'hotfix', description: '[implement] stitchly: виправити prod.', branch: 'release' },
  { project: 'stitchly', type: 'implement', description: '[implement] stitchly: звичайне виправлення.', branch: 'develop' },
  { project: 'dash', type: 'hotfix', description: '[implement] dash: виправити prod.', branch: 'main' },
  { project: 'raf', type: 'hotfix', description: '[implement] raf: виправити runtime.', branch: 'hotfix' },
] as const) {
  test(`[task-context] ${project} ${type} routes to ${branch}`, async t => {
    const w = await workspace(t);
    const configuration = { ...w.configuration, projects: realProjects };
    const parameters = { ...baseParams, project, type, phase: type };
    const assignment = {
      ...snapshotFor(w.root, parameters.tasks),
      changes: [{ id: 'change-a', items: [{ id: '1.1', description }] }],
    };
    const task = await deriveTaskContext({ root: w.root, parameters, assignment, configuration });
    const route = configuredWorkspaceRoute({ root: w.root, project, branch: task.branch }, configuration.projects);
    assert.ok(route.ok);
    assert.equal(route.cwd, join(w.root, `${project}-${branch}`));
    assert.equal(bindWorkspaceBoundaries(task, route.cwd)[0], route.cwd);
  });
}

test('[task-context] 4. outcome зберігає зміна:пункт і дослівні описи для однакових номерів у порядку --tasks', async t => {
  const w = await workspace(t);
  const tasks = ['change-a:1.1', 'change-b:1.1', 'change-a:1.2'];
  const derived = await deriveTaskContext({ root: w.root, parameters: { ...baseParams, tasks }, assignment: snapshotFor(w.root, tasks), configuration: w.configuration });
  assert.deepEqual(derived.outcome.split('\n'), [
    `change-a:1.1 — ${descriptions.a11}`,
    `change-b:1.1 — ${descriptions.b11}`,
    `change-a:1.2 — ${descriptions.a12}`,
  ]);
  assert.ok(derived.outcome.includes('Перевірка: інший доказ для B.'));
});

test('[task-context] 5. Z438 spec отримує openspec і conf/briefs без cwd коду; implement зберігає каталоги змін', async t => {
  const w = await workspace(t);
  await writeFile(join(w.root, 'openspec/changes/change-b/tasks.md'), changes['change-b'].tasksMd + '- [ ] 1.2 Unselected remaining work\n');
  const tasks = ['change-a:1.1', 'change-b:1.1'];
  const cwd = join(w.root, 'raf-develop');
  const expected = [join(w.root, 'openspec', 'changes', 'change-a'), join(w.root, 'openspec', 'changes', 'change-b'), join(w.root, 'questions', 'projects', 'raf')];
  const spec = await deriveTaskContext({ root: w.root, parameters: { ...baseParams, type: 'spec', phase: 'spec', tasks }, assignment: snapshotFor(w.root, tasks), configuration: w.configuration });
  const specBound = bindWorkspaceBoundaries(spec, cwd).map(path => normalize(w.root, path));
  assert.equal(spec.workspaceWritable, false);
  assert.deepEqual(specBound.sort(), [join(w.root, 'openspec'), join(w.root, 'conf/briefs'), join(w.root, 'questions/projects/raf')].sort());
  assert.equal(specBound.includes(cwd), false);
  assert.equal(specBound.some(path => path.startsWith(cwd + '/')), false);
  const implement = await deriveTaskContext({ root: w.root, parameters: { ...baseParams, tasks }, assignment: snapshotFor(w.root, tasks), configuration: w.configuration });
  const implementBound = bindWorkspaceBoundaries(implement, cwd).map(path => normalize(w.root, path));
  assert.equal(implement.workspaceWritable, true);
  for (const path of [...expected, cwd]) assert.ok(implementBound.includes(path), path);
  assert.equal(implementBound.includes(w.root), false);
});

test('[task-context] M.2 spec отримує доручений файл затвердженого каталогу conf/raf-constants.json', async t => {
  const w = await workspace(t);
  const parameters = { ...baseParams, type: 'spec', phase: 'spec' };
  const description = 'Змінити затверджений каталог `conf/raf-constants.json` за дорученням власника. Прочитати `conf/flow.json` як джерело вимог.';
  const assignment: AssignmentSnapshot = { root: w.root, changes: [{ id: 'change-a', items: [{ id: '1.1', description }] }], baselineArchives: [] };
  await writeFile(join(w.root, 'openspec/changes/change-a/tasks.md'), `- [ ] 1.1 ${description}\n- [ ] 1.2 Інша робота\n`);
  const context = await deriveTaskContext({ root: w.root, parameters, assignment, configuration: w.configuration });
  const target = join(w.confRoot, 'raf-constants.json');
  assert.ok(context.writeBoundaries.includes(target), 'доручений каталог має бути у task-context до прив’язування cwd');
  assert.equal(context.workspaceWritable, false);
  const boundaries = bindWorkspaceBoundaries(context, join(w.root, 'raf-develop')).map(path => normalize(w.root, path));
  assert.ok(boundaries.includes(target), 'прив’язування cwd зберігає точний conf-файл');
  for (const path of [w.root, w.confRoot, join(w.confRoot, 'flow.json'), join(w.confRoot, 'models.json'), join(w.root, 'raf-develop')]) {
    assert.equal(boundaries.includes(path), false, `доручений каталог не дає запис у ${path}`);
  }
  assert.ok(boundaries.includes(join(w.root, 'questions/projects/raf')));
  assert.ok(boundaries.some(path => path === join(w.root, 'openspec') || path === join(w.root, 'openspec/changes/change-a')));
});

test('[task-context] M.2 spec отримує саме доручений інший файл конфігурації conf/raf.json', async t => {
  const w = await workspace(t);
  const parameters = { ...baseParams, type: 'spec', phase: 'spec' };
  const description = 'Змінити конфігурацію `conf/raf.json` за дорученням власника.';
  const assignment: AssignmentSnapshot = { root: w.root, changes: [{ id: 'change-a', items: [{ id: '1.1', description }] }], baselineArchives: [] };
  await writeFile(join(w.root, 'openspec/changes/change-a/tasks.md'), `- [ ] 1.1 ${description}\n- [ ] 1.2 Інша робота\n`);
  const context = await deriveTaskContext({ root: w.root, parameters, assignment, configuration: w.configuration });
  const target = join(w.confRoot, 'raf.json');
  assert.ok(context.writeBoundaries.includes(target), 'право запису не обмежене лише назвою raf-constants.json');
  assert.equal(context.workspaceWritable, false);
  const boundaries = bindWorkspaceBoundaries(context, join(w.root, 'raf-develop')).map(path => normalize(w.root, path));
  assert.ok(boundaries.includes(target));
  for (const path of [w.root, w.confRoot, join(w.confRoot, 'raf-constants.json'), join(w.confRoot, 'models.json'), join(w.root, 'raf-develop')]) {
    assert.equal(boundaries.includes(path), false, `доручений файл не дає запис у ${path}`);
  }
});

test('[task-context] M.2 spec не отримує conf-файл лише через джерело читання чи невибране доручення', async t => {
  const w = await workspace(t);
  const parameters = { ...baseParams, type: 'spec', phase: 'spec' };
  const description = 'Прочитати `conf/raf-constants.json` і `conf/flow.json` як джерела вимог та уточнити OpenSpec.';
  const assignment: AssignmentSnapshot = { root: w.root, changes: [{ id: 'change-a', items: [{ id: '1.1', description }] }], baselineArchives: [] };
  await writeFile(join(w.root, 'openspec/changes/change-a/tasks.md'), `## Джерела за етапом\n\n- 1.1: conf/raf.json — прочитати конфігурацію перед роботою.\n\n## Робота\n\n- [ ] 1.1 ${description}\n- [ ] 1.2 Змінити конфігурацію conf/models.json за окремим дорученням.\n`);
  const context = await deriveTaskContext({ root: w.root, parameters, assignment, configuration: w.configuration });
  const boundaries = bindWorkspaceBoundaries(context, join(w.root, 'raf-develop')).map(path => normalize(w.root, path));
  const sources = context.sources.map(sourcePath);
  for (const name of ['raf-constants.json', 'flow.json', 'raf.json']) assert.ok(sources.includes(join(w.confRoot, name)), name);
  for (const path of [w.root, w.confRoot, ...['raf-constants.json', 'flow.json', 'raf.json', 'models.json'].map(name => join(w.confRoot, name))]) {
    assert.equal(boundaries.includes(path), false, `читання або невибраний пункт не доручає запис у ${path}`);
  }
  assert.equal(context.workspaceWritable, false);
});

test('[task-context] M.2 implement без доручення змінити conf не отримує каталог чи весь conf через cwd', async t => {
  const w = await workspace(t);
  const context = await deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), configuration: w.configuration });
  const cwd = join(w.root, 'raf-develop');
  const boundaries = bindWorkspaceBoundaries(context, cwd).map(path => normalize(w.root, path));
  assert.equal(context.workspaceWritable, true);
  assert.ok(boundaries.includes(cwd));
  assert.ok(context.sources.map(sourcePath).includes(join(w.confRoot, 'flow.json')));
  for (const path of [w.root, w.confRoot, join(w.confRoot, 'raf-constants.json'), join(w.confRoot, 'flow.json')]) {
    assert.equal(boundaries.includes(path), false, `implement без доручення не отримує ${path}`);
  }
});

test('[task-context] 5a. координувальні типи отримують точну команду raf цієї гілки raf, виконавці — для agent message, agent ps і test runs; межі запису не містять стану raf', async t => {
  const w = await workspace(t);
  const entry = realpathSync(fileURLToPath(new URL('../bin/raf.ts', import.meta.url)));
  for (const type of ['coordinator', 'main']) assert.equal(rafCommandFor(), `node ${entry}`, type);
  for (const type of ['coordinator', 'main']) assert.equal(rafSubcommandsFor(type), null, type);
  for (const type of ['implement', 'hotfix', 'spec', 'design', 'test-scaffold', 'qa']) {
    assert.equal(rafCommandFor(), `node ${entry}`, type);
    assert.deepEqual(rafSubcommandsFor(type), [
      'agent message', 'agent ps', 'test run', 'bug show', 'bug comment add', 'bug status set',
    ], type);
  }
  const tasks = ['change-a:1.1'];
  const coordinator = await deriveTaskContext({ root: w.root, parameters: { ...baseParams, type: 'coordinator', phase: 'coordinator', tasks }, assignment: snapshotFor(w.root, tasks), configuration: w.configuration });
  assert.equal(bindWorkspaceBoundaries(coordinator, join(w.root, 'raf-develop')).some(path => path.includes('.raf')), false);
});

test('[task-context] 5a-slot. raf_command та entrypoint використовують стабільний шлях raf-main замість realpath фізичного слота і дозволені пісочницею після перемикання', async t => {
  const w = await workspace(t);
  const root = realpathSync(w.root);
  await rm(join(root, 'raf-main'), { recursive: true, force: true });
  for (const dir of ['raf-main-a', 'raf-main-b', 'raf-develop', 'raf-hotfix']) {
    await Promise.all([mkdir(join(root, dir, 'bin'), { recursive: true }), mkdir(join(root, dir, 'src'), { recursive: true })]);
    await Promise.all([writeFile(join(root, dir, 'bin', 'raf.ts'), 'export {};\n'), writeFile(join(root, dir, 'src', 'task-context.ts'), 'export {};\n')]);
  }
  await writeGitWorktreeLayout(root, 'raf', 'raf-develop', 'raf-main-a');
  await writeFile(join(root, 'raf-main-b', '.git'), 'gitdir: ../.git/modules/raf\n');
  await symlink(join(root, 'raf-main-a'), join(root, 'raf-main'));
  const projects = JSON.parse(await readFile(join(w.confRoot, 'projects.json'), 'utf8'));
  projects.projects.raf.mainCopies = ['raf-main-a', 'raf-main-b'];
  await writeFile(join(w.confRoot, 'projects.json'), JSON.stringify(projects));
  const stableEntry = join(root, 'raf-main', 'bin', 'raf.ts');
  assert.equal(rafEntrypointPath(pathToFileURL(join(root, 'raf-main-a', 'src', 'test-run-runtime.ts')).href, root), stableEntry);
  assert.equal(rafCommandFor(pathToFileURL(join(root, 'raf-main-a', 'src', 'task-context.ts')).href), `node ${stableEntry}`);
  assert.equal(rafCommandFor(pathToFileURL(join(root, 'raf-main', 'src', 'task-context.ts')).href), `node ${stableEntry}`);
  assert.equal(rafCommandFor(pathToFileURL(join(root, 'raf-develop', 'src', 'task-context.ts')).href), `node ${join(root, 'raf-develop', 'bin', 'raf.ts')}`);
  assert.equal(rafCommandFor(pathToFileURL(join(root, 'raf-hotfix', 'src', 'task-context.ts')).href), `node ${join(root, 'raf-hotfix', 'bin', 'raf.ts')}`);
  await unlink(join(root, 'raf-main'));
  await symlink(join(root, 'raf-main-b'), join(root, 'raf-main'));
  assert.equal(rafCommandFor(pathToFileURL(join(root, 'raf-main-a', 'src', 'task-context.ts')).href), `node ${stableEntry}`);
  assert.equal(realpathSync(stableEntry), join(root, 'raf-main-b', 'bin', 'raf.ts'));
  const readOnly = await agentChannelReadOnlyPaths(root, w.home);
  for (const allowedPath of [join(root, 'raf-main'), join(root, 'raf-main-a'), join(root, 'raf-main-b')]) {
    assert.ok(readOnly.includes(allowedPath), allowedPath);
  }
});

const realOrSame = (path: string) => { try { return realpathSync(path); } catch { return path; } };
const assignmentSection = (brief: string) => brief.slice(brief.indexOf('# Конкретне доручення'));

test('[task-context] 5b. точні git-межі: worktree git-dir/common-dir та Orchestrator; звичайний .git явно; без дублів і ширших меж', async t => {
  const w = await workspace(t);
  const git = await writeGitWorktreeLayout(w.root);
  assert.equal(git.worktreeGitDir, realpathSync(join(w.root, '.git', 'modules', 'raf', 'worktrees', 'raf-develop')));
  assert.equal(git.commonDir, realpathSync(join(w.root, '.git', 'modules', 'raf')));
  const develop = await resolveGitWriteBoundaries(join(w.root, 'raf-develop'), w.root);
  assert.deepEqual([...develop].sort(), [git.worktreeGitDir, git.commonDir, git.rootGitDir].sort());
  assert.equal(new Set(develop).size, develop.length);
  const main = await resolveGitWriteBoundaries(join(w.root, 'raf-main'), w.root);
  assert.deepEqual([...main].sort(), [git.commonDir, git.rootGitDir].sort());
  for (const path of [...develop, ...main]) {
    assert.ok(isAbsolute(path), path);
    assert.equal(path, realpathSync(path), path);
    assert.equal(path.startsWith(realpathSync(w.home)), false, path);
  }
  const plain = await mkdtemp(join(tmpdir(), 'raf-task-context-plain-'));
  t.after(() => rm(plain, { recursive: true, force: true }));
  await Promise.all([mkdir(join(plain, 'solo-develop', '.git', 'objects'), { recursive: true }), mkdir(join(plain, 'solo-develop', '.git', 'refs'), { recursive: true }), mkdir(join(plain, 'bare-develop'))]);
  await writeFile(join(plain, 'solo-develop', '.git', 'HEAD'), 'ref: refs/heads/develop\n');
  const codeGitDir = realpathSync(join(plain, 'solo-develop', '.git'));
  assert.deepEqual(await resolveGitWriteBoundaries(join(plain, 'solo-develop'), plain), [codeGitDir], 'Codex потребує явного дозволу на власний .git навіть усередині writable workspace');
  assert.deepEqual(await resolveGitWriteBoundaries(join(plain, 'bare-develop'), plain), [], 'каталог без .git не дає git-каталогів і не зриває запуск');
  await Promise.all([mkdir(join(plain, '.git', 'objects'), { recursive: true }), mkdir(join(plain, '.git', 'refs'), { recursive: true })]);
  await writeFile(join(plain, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const rootGitDir = realpathSync(join(plain, '.git'));
  const plainBoundaries = await resolveGitWriteBoundaries(join(plain, 'solo-develop'), plain);
  assert.deepEqual([...plainBoundaries].sort(), [codeGitDir, rootGitDir].sort(), 'лише точні .git коду та Orchestrator, без workspace або батьківських тек');
  assert.equal(new Set(plainBoundaries).size, plainBoundaries.length, 'git-dir і common-dir звичайного репозиторію не дублюються');
  assert.deepEqual(await resolveGitWriteBoundaries(plain, plain), [rootGitDir], 'спільний корінь коду й Orchestrator дає один .git');
});

for (const type of ['implement', 'spec'] as const) {
  test(`[task-context] 5c. agent run ${type}: коміт власних шляхів репозиторію з git-межами лише відповідного репозиторію`, async t => {
    const w = await workspace(t);
    const git = await writeCommittedGitWorktreeLayout(w.root);
    const gitDirectories = [git.worktreeGitDir, git.commonDir, git.rootGitDir];
    await writeFile(join(w.confRoot, 'briefs', 'tasks', `${type}.md`), 'FIXTURE_STAGE');
    const seen: ReserveInput[] = [];
    const composed: { context: AssignmentBriefContext; brief: string }[] = [];
    const h = await harness(t, w, services => {
      const refused = refusingReserve(seen)(services);
      return { ...refused, assignment: { ...refused.assignment, compose: async (snapshot, context) => {
        const brief = await refused.assignment.compose(snapshot, context);
        composed.push({ context: structuredClone(context), brief });
        return brief;
      } } };
    });
    const failure = await h.run({ ...baseParams, type, phase: type }).then(() => undefined, error => error);
    assert.match(failureText(failure), /fixture admission refused/, 'запуск має дійти до резервування');
    assert.equal(seen.length, 1);
    assert.equal(composed.length, 1);
    const launched = seen[0].writeBoundaries.map(realOrSame);
    const briefed = composed[0].context.writeBoundaries.map(realOrSame);
    const section = assignmentSection(composed[0].brief);
    const declared = JSON.parse(section.slice(section.indexOf('{'))).write_boundaries.map(realOrSame);
    if (type === 'implement') {
      for (const directory of gitDirectories) {
        assert.ok(launched.includes(directory), `межі запуску: ${directory}`);
        assert.ok(briefed.includes(directory), `межі брифа: ${directory}`);
        assert.ok(declared.includes(directory), `write_boundaries брифа: ${directory}`);
      }
      assert.equal(launched.includes(realpathSync(w.root)), false, 'корінь Orchestrator не стає межею запису цілком');
      assert.equal(composed[0].context.commitOwnWork, true);
      assert.match(section, /закоміт/i, 'бриф доручає закомітити свої зміни');
      assert.ok(section.includes('parallel-development'), 'бриф посилається на правила комітів parallel-development');
      assert.match(section, /хеш/i, 'бриф вимагає хеші комітів у звіті');
      assert.match(section, /push[^\n]*(?:не |без |лише )|(?:не |без )[^\n]*push/i, 'push не доручено за замовчуванням');
    } else {
      for (const paths of [launched, briefed, declared]) {
        assert.ok(paths.includes(git.rootGitDir), 'OpenSpec потребує git-каталогу Orchestrator');
        assert.equal(paths.includes(git.worktreeGitDir), false, 'git-dir коду не додається');
        assert.equal(paths.includes(git.commonDir), false, 'common-dir коду не додається');
        assert.equal(paths.includes(realpathSync(join(w.root, 'raf-develop'))), false, 'код лишається read-only');
        assert.equal(paths.includes(realpathSync(w.root)), false, 'Orchestrator не стає writable цілком');
      }
      assert.equal(composed[0].context.commitOwnWork, true);
      assert.match(section, /закоміт/i);
      assert.ok(section.includes('parallel-development'));
      assert.ok(section.includes('commits'));
      assert.match(section, /push[^\n]*(?:не |без |лише )|(?:не |без )[^\n]*push/i);
    }
  });
}

test('[task-context] 6. sources: файли зміни, шлях із пункту, «Джерела за етапом»', async t => {
  const w = await workspace(t);
  const derived = await deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), configuration: w.configuration });
  for (const line of derived.sources) assert.match(line, /^\S+ — .+; .+$/, line);
  const paths = derived.sources.map(line => normalize(w.root, sourcePath(line)));
  const change = join(w.root, 'openspec', 'changes', 'change-a');
  for (const path of [join(change, 'proposal.md'), join(change, 'design.md'), join(change, 'extra-design.md'), join(change, 'specs', 'projects', 'raf', 'change-a', 'spec.md'), join(w.root, 'conf', 'flow.json'), join(w.root, 'openspec', 'specs', 'core', 'demo', 'spec.md')]) assert.ok(paths.includes(path), path);
  assert.equal(paths.includes(join(change, 'notes.md')), false);
  assert.equal(paths.includes(join(change, 'unrelated-design.md')), false);
  assert.equal(paths.includes(join(w.root, 'conf', 'stage-only-for-a12.json')), false);
});

test('[task-context] 7. reportSchema будується з reportStatuses conf без зміни коду', async t => {
  const w = await workspace(t);
  const derive = (configuration: TaskContextConfiguration) => deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), configuration });
  const fromConf = await loadTaskContextConfiguration(w.confRoot, catalog);
  const schema = (await derive(fromConf)).reportSchema;
  const ids = constants.reportStatuses.map((status: { id: string }) => status.id);
  assert.deepEqual(schema.properties.status.enum, ids);
  for (const field of ['status', 'answer', 'changes']) assert.ok(schema.required.includes(field), field);
  assert.equal('assignments' in schema.properties, false);
  const change = schema.properties.changes.items;
  for (const field of ['id', 'items']) assert.ok(change.required.includes(field), field);
  assert.equal(change.required.includes('archive'), false);
  assert.equal(change.properties.archive.type, 'string');
  const item = change.properties.items.items;
  for (const field of ['id', 'status']) assert.ok(item.required.includes(field), field);
  assert.equal(item.required.includes('reason'), false);
  assert.deepEqual(item.properties.status.enum, ids);
  assert.equal(schema.additionalProperties, true);
  await writeFile(join(w.confRoot, 'raf-constants.json'), JSON.stringify({ ...constants, reportStatuses: [...constants.reportStatuses, { id: 'fixture-status', description: 'Фікстура', event: 'agent.failed' }] }));
  const changedConstants = JSON.parse(await readFile(join(w.confRoot, 'raf-constants.json'), 'utf8'));
  const changedCatalog = compileCatalog(changedConstants, models, catalog.commands.map(command => command.handlerName), realProjects);
  const changed = (await derive(await loadTaskContextConfiguration(w.confRoot, changedCatalog))).reportSchema;
  assert.deepEqual(changed.properties.status.enum, [...ids, 'fixture-status']);
  assert.deepEqual(changed.properties.changes.items.properties.items.items.properties.status.enum, [...ids, 'fixture-status']);
});

const brokenEstimates: { name: string; type: 'implement' | 'hotfix'; pointer: string; estimates: () => unknown }[] = [
  { name: 'без resourceEstimates', type: 'implement', pointer: '/resourceEstimates', estimates: () => undefined },
  { name: 'без типу implement', type: 'implement', pointer: '/resourceEstimates/agentTypes/implement', estimates: () => ({ agentTypes: { hotfix: fixtureResourceEstimates.agentTypes.hotfix } }) },
  ...[
    { name: 'без ramBytes', field: 'ramBytes', value: undefined },
    { name: 'рядковий diskBytesPerFileSystem', field: 'diskBytesPerFileSystem', value: '10GiB' },
    { name: 'від’ємний ramBytes', field: 'ramBytes', value: -1 },
    { name: 'від’ємний diskBytesPerFileSystem', field: 'diskBytesPerFileSystem', value: -1 },
    { name: 'дробовий ramBytes', field: 'ramBytes', value: 1.5 },
  ].map(({ name, field, value }) => ({ name, type: 'implement' as const, pointer: `/resourceEstimates/agentTypes/implement/${field}`, estimates: () => ({ agentTypes: { ...fixtureResourceEstimates.agentTypes, implement: { ...fixtureResourceEstimates.agentTypes.implement, [field]: value } } }) })),
  { name: 'неповна оцінка hotfix', type: 'hotfix', pointer: '/resourceEstimates/agentTypes/hotfix/diskBytesPerFileSystem', estimates: () => ({ agentTypes: { ...fixtureResourceEstimates.agentTypes, hotfix: { ramBytes: 2048 } } }) },
];

for (const broken of brokenEstimates) {
  test(`[task-context] 8. невалідні оцінки (${broken.name}) дають UNKNOWN з причиною, без нуля, резерву й сесії`, async t => {
    const w = await workspace(t);
    await writeFlowResourceEstimates(w, broken.estimates());
    const parameters: RuntimeRunParameters = { ...baseParams, type: broken.type };
    const seen: ReserveInput[] = [];
    const h = await harness(t, w, refusingReserve(seen));
    await assert.rejects(h.run(parameters), error => estimateReason.test(failureText(error)) && failureText(error).includes(broken.pointer));
    assert.deepEqual(seen, []);
    assert.deepEqual(h.durable(), { sessions: [], reservations: [] });
    assert.deepEqual(await h.runDirectories(), []);
    assert.equal(h.calls.some(call => call.executable === 'tmux' || call.executable === 'codex'), false);
    const configuration = await loadTaskContextConfiguration(w.confRoot);
    const derived = await deriveTaskContext({ root: w.root, parameters, assignment: snapshotFor(w.root, parameters.tasks), configuration });
    assert.equal(derived.estimate.status, 'UNKNOWN');
    assert.ok(derived.estimate.status === 'UNKNOWN' && estimateReason.test(derived.estimate.reason) && derived.estimate.reason.includes(broken.pointer), JSON.stringify(derived.estimate));
    assert.equal('ramBytes' in derived.estimate, false);
    assert.equal('diskBytesPerFileSystem' in derived.estimate, false);
    assert.doesNotMatch(JSON.stringify(derived.estimate), /:0[,}]/);
  });
}

test('[task-context] 8. явний нуль оцінки валідний і доходить до резервування', async t => {
  const w = await workspace(t);
  await writeFlowResourceEstimates(w, { agentTypes: { ...fixtureResourceEstimates.agentTypes, implement: { ramBytes: 0, diskBytesPerFileSystem: 0 } } });
  const seen: ReserveInput[] = [];
  const h = await harness(t, w, refusingReserve(seen));
  await assert.rejects(h.run(baseParams), /fixture admission refused/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].requested.ramBytes, 0);
  assert.ok(seen[0].requiredFileSystemIds.length > 0);
  for (const id of seen[0].requiredFileSystemIds) assert.equal(seen[0].requested.diskBytes[id], 0);
  const configuration = await loadTaskContextConfiguration(w.confRoot);
  const derived = await deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshotFor(w.root, baseParams.tasks), configuration });
  assert.deepEqual(derived.estimate, { status: 'KNOWN', tier: 'normal', ramBytes: 0, diskBytesPerFileSystem: 0, source: 'conf/flow.json#/resourceEstimates/agentTypes/implement', sources: ['conf/flow.json#/resourceEstimates/agentTypes/implement'] });
});

test('[task-context] 8. невалідна оцінка іншого типу не впливає на вибраний тип', async t => {
  const w = await workspace(t);
  const derive = (resourceEstimates: unknown, type: string) => deriveTaskContext({ root: w.root, parameters: { ...baseParams, type }, assignment: snapshotFor(w.root, baseParams.tasks), configuration: { ...w.configuration, resourceEstimates } });
  const brokenHotfix = { agentTypes: { ...fixtureResourceEstimates.agentTypes, hotfix: { ramBytes: -1, diskBytesPerFileSystem: 3072 } } };
  assert.equal((await derive(brokenHotfix, 'hotfix')).estimate.status, 'UNKNOWN');
  assert.deepEqual((await derive(brokenHotfix, 'implement')).estimate, { status: 'KNOWN', tier: 'normal', ramBytes: 4096, diskBytesPerFileSystem: 8192, source: 'conf/flow.json#/resourceEstimates/agentTypes/implement', sources: ['conf/flow.json#/resourceEstimates/agentTypes/implement'] });
  const brokenImplement = { agentTypes: { ...fixtureResourceEstimates.agentTypes, implement: { ramBytes: 4096 } } };
  assert.equal((await derive(brokenImplement, 'implement')).estimate.status, 'UNKNOWN');
  assert.equal((await derive(brokenImplement, 'hotfix')).estimate.status, 'KNOWN');
});

test('[task-context] 8. зміна порогів не змінює оцінки типу normal або hotfix', async t => {
  const w = await workspace(t);
  for (const type of ['implement', 'hotfix']) {
    const input = { root: w.root, parameters: { ...baseParams, type }, assignment: snapshotFor(w.root, baseParams.tasks) };
    const before = await deriveTaskContext({ ...input, configuration: w.configuration });
    const changedResources = { ...flowResources, normal: { ...flowResources.normal, minRamBytes: 123456, minDiskBytes: 654321 }, hotfix: { ...flowResources.hotfix, minRamBytes: 234567, minDiskBytes: 765432 } };
    const after = await deriveTaskContext({ ...input, configuration: { ...w.configuration, resources: changedResources } });
    assert.equal(before.estimate.status, 'KNOWN');
    assert.deepEqual(after.estimate, before.estimate);
    assert.deepEqual(after.requested, before.requested);
  }
});

test('[task-context] 9. атомарний запис: 0600 у каталозі 0700, без .tmp; збій перед rename не лишає валідного файла', async t => {
  const w = await workspace(t);
  const snapshot = snapshotFor(w.root, baseParams.tasks);
  const fingerprint = assignmentFingerprint(snapshot);
  assert.equal(fingerprint, assignmentFingerprint(snapshotFor(w.root, baseParams.tasks)));
  assert.notEqual(fingerprint, assignmentFingerprint({ ...snapshot, changes: [{ id: 'change-a', items: [{ id: '1.1', description: 'Змінений опис' }] }] }));
  const context = await deriveTaskContext({ root: w.root, parameters: baseParams, assignment: snapshot, configuration: w.configuration });
  const runDirectory = join(w.tmpRoot, 'run-atomic');
  await mkdir(runDirectory, { mode: 0o700 });
  const envelope: TaskContextEnvelope = { version: 1, runId: 'run-atomic', parameters: baseParams, assignmentFingerprint: fingerprint, context };
  const written = await writeTaskContextFile(runDirectory, envelope);
  assert.equal(written, join(runDirectory, TASK_CONTEXT_FILE_NAME));
  assert.equal((await stat(written)).mode & 0o777, 0o600);
  assert.equal((await stat(runDirectory)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(runDirectory), [TASK_CONTEXT_FILE_NAME]);
  assert.deepEqual(JSON.parse(await readFile(written, 'utf8')), JSON.parse(JSON.stringify(envelope)));
  const failingDirectory = join(w.tmpRoot, 'run-crash');
  await mkdir(failingDirectory, { mode: 0o700 });
  await assert.rejects(writeTaskContextFile(failingDirectory, { ...envelope, runId: 'run-crash' }, { rename: async () => { throw new Error('fixture crash before rename'); } }), /fixture crash before rename/);
  assert.equal(await exists(join(failingDirectory, TASK_CONTEXT_FILE_NAME)), false);
});

test('[task-context] 10. помилка після prepareReport прибирає <tmpRoot>/<runId>/, однаковий --id дає різні каталоги', async t => {
  const w = await workspace(t);
  const seen: { runId: string; contextFile: unknown; mode: number }[] = [];
  const fixedContext: RuntimeTaskContext = { branch: 'develop', outcome: `change-a:1.1 — ${descriptions.a11}`, writeBoundaries: [join(w.root, 'raf-develop'), join(w.root, 'openspec', 'changes', 'change-a')], sources: [join(w.root, 'openspec', 'changes', 'change-a', 'proposal.md') + ' — мета доручення; читати зараз'], requested: { ramBytes: fixtureResourceEstimates.agentTypes.implement.ramBytes, diskBytes: {} }, requiredFileSystemIds: [], reportSchema: { type: 'object' } };
  const h = await harness(t, w, services => ({
    ...services,
    resolveTask: async () => structuredClone(fixedContext),
    routingSnapshot: async () => ({ runnerEnabled: { codex: true }, cliAvailable: { codex: true }, quotas: [] }),
    selectModel: () => fixtureSelection,
    reserve: async input => {
      const path = join(w.tmpRoot, input.runId, TASK_CONTEXT_FILE_NAME);
      const content = await readFile(path, 'utf8').then(text => JSON.parse(text), () => undefined);
      const mode = await stat(path).then(info => info.mode & 0o777, () => -1);
      seen.push({ runId: input.runId, contextFile: content, mode });
      return { admitted: false, reason: 'fixture admission refused' };
    },
  }));
  for (let attempt = 0; attempt < 2; attempt += 1) await assert.rejects(h.run(baseParams), error => /fixture admission refused/.test(failureText(error)));
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].runId, seen[1].runId);
  assert.deepEqual(await h.runDirectories(), []);
  for (const entry of seen) {
    assert.equal(entry.mode, 0o600, `task-context.json у каталозі ${entry.runId}`);
    const file = entry.contextFile as { version?: number; runId?: string; parameters?: unknown; context?: { branch?: string } } | undefined;
    assert.equal(file?.version, 1);
    assert.equal(file?.runId, entry.runId);
    assert.deepEqual(file?.parameters, baseParams);
    assert.equal(file?.context?.branch, 'develop');
  }
  assert.deepEqual(h.durable(), { sessions: [], reservations: [] });
});

function reportPorts(results: AgentReportResult[], diagnostics: string[]) {
  let listener: (event: 'create' | 'modify' | 'rename', filename: string) => Promise<void> = async () => {};
  let exitListener: (exit: AgentReportExit) => Promise<void> = async () => {};
  const ports = {
    fs: {
      mkdir: async (path: string) => { await mkdir(path, { recursive: true, mode: 0o700 }); },
      readText: (path: string) => readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; }),
      removeTree: (path: string) => rm(path, { recursive: true, force: true }),
    },
    watch: (_directory: string, next: typeof listener) => { listener = next; return () => { listener = async () => {}; }; },
    process: { onExit: (next: typeof exitListener) => { exitListener = next; return () => { exitListener = async () => {}; }; } },
    now: () => '2026-10-22T12:00:00.000Z',
    verifyAssignmentCompletion: async () => ({ ok: true, issues: [] }),
    result: async (result: AgentReportResult) => { results.push(result); },
    diagnostic: async (reason: string) => { diagnostics.push(reason); },
  };
  return { ports, emit: (event: 'create' | 'modify' | 'rename', filename: string) => listener(event, filename), exit: (exit: AgentReportExit) => exitListener(exit) };
}

test('[task-context] 11. частковий .tmp не приймається, повний JSON після rename приймається, старий звіт іншого runId не використовується', async t => {
  const w = await workspace(t);
  const assignment = snapshotFor(w.root, ['change-a:1.1', 'change-b:1.1']);
  const report = { status: 'succeeded', answer: 'Виконано.', changes: [{ id: 'change-a', items: [{ id: '1.1', status: 'succeeded' }] }, { id: 'change-b', items: [{ id: '1.1', status: 'succeeded' }] }] };
  await mkdir(join(w.tmpRoot, 'run-old'), { mode: 0o700 });
  await writeFile(join(w.tmpRoot, 'run-old', 'worker.json'), JSON.stringify(report), { mode: 0o600 });
  const results: AgentReportResult[] = [];
  const diagnostics: string[] = [];
  const p = reportPorts(results, diagnostics);
  const watcher = await createAgentReportWatcher({ tmpRoot: w.tmpRoot, runId: 'run-new', address: 'worker', assignment }, p.ports);
  assert.equal(watcher.path, join(w.tmpRoot, 'run-new', 'worker.json'));
  assert.deepEqual(results, []);
  const staging = join(w.tmpRoot, 'run-new', 'worker.json.tmp');
  const full = JSON.stringify(report);
  await writeFile(staging, full.slice(0, Math.floor(full.length / 2)), { mode: 0o600 });
  await p.emit('create', 'worker.json.tmp');
  await p.emit('modify', 'worker.json.tmp');
  assert.deepEqual(results, []);
  await writeFile(staging, full, { mode: 0o600 });
  await rename(staging, watcher.path);
  await p.emit('rename', 'worker.json');
  assert.equal(results.length, 1, diagnostics.join('; '));
  assert.equal(results[0].runId, 'run-new');
  assert.equal(results[0].status, 'succeeded');
  assert.deepEqual(results[0].report?.changes, report.changes);
  await watcher.dispose();
});

test('[task-context] 11. старий succeeded попереднього runId не підтверджує новий запуск', async t => {
  const w = await workspace(t);
  const assignment = snapshotFor(w.root, baseParams.tasks);
  const report = { status: 'succeeded', answer: 'Старий запуск.', changes: [{ id: 'change-a', items: [{ id: '1.1', status: 'succeeded' }] }] };
  await mkdir(join(w.tmpRoot, 'run-old'), { mode: 0o700 });
  await writeFile(join(w.tmpRoot, 'run-old', 'worker.json'), JSON.stringify(report), { mode: 0o600 });
  const results: AgentReportResult[] = [];
  const p = reportPorts(results, []);
  const watcher = await createAgentReportWatcher({ tmpRoot: w.tmpRoot, runId: 'run-new', address: 'worker', assignment }, p.ports);
  await p.emit('create', 'worker.json');
  await watcher.finish({ code: 1, signal: null });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].event, 'agent.failed');
  assert.equal(results[0].report, undefined);
  assert.equal(await exists(join(w.tmpRoot, 'run-old', 'worker.json')), true);
});
