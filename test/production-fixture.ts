import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { TestContext } from 'node:test';
import { createProductionServices } from '../src/production-runtime.ts';
import { compileCatalog } from '../src/catalog.ts';
import { executeCommand } from '../src/os-runtime.ts';
import { observeWaitIdentity, readWaitIdentity } from '../src/resource-wait-identity.ts';
import { createBackgroundRuntime } from '../src/background-runtime.ts';
import type { ResourceWaitIdentity } from '../src/resource-wait-protocol.ts';
import { openStateStore } from '../src/state-store.ts';
import { bindWorkspaceBoundaries } from '../src/task-context.ts';
import type { RuntimeConfiguration, RuntimeContext, RuntimeLaunch, RuntimeRunParameters, RuntimeServices } from '../src/app-runtime.ts';
import type { AdapterCommand, AdapterCommandExecutor } from '../src/agent-adapters.ts';
import type { AssignmentSnapshot } from '../src/assignment.ts';
import { prepareProductionQaFixture } from './production-qa-fixture.ts';

const constants = JSON.parse(await readFile(new URL('../../conf/raf-constants.json', import.meta.url), 'utf8'));
const catalogModels = JSON.parse(await readFile(new URL('../../conf/models.json', import.meta.url), 'utf8'));
const projects = JSON.parse(await readFile(new URL('../../conf/projects.json', import.meta.url), 'utf8'));
const rafSettings = JSON.parse(await readFile(new URL('../../conf/raf.json', import.meta.url), 'utf8'));
const models: RuntimeConfiguration['models'] = {
  version: 1,
  runners: [{ id: 'codex', initialEnabled: true }],
  models: [{ id: 'gpt-6.1-sol', version: '6.1', runner: 'codex', effort: 'high', complexity: 'decision', enabled: true }],
  routing: { complexityOrder: ['decision'], taskClassification: {}, runnerPreferences: [], modelTransitions: [], roleModelBindings: {} },
};
const catalog = compileCatalog(constants, catalogModels, constants.commands.map((command: { path: string[] }) => command.path.join(' ')), projects);

export const configuration: RuntimeConfiguration = {
  catalog: { ...catalog, models },
  models,
  commandTiming: rafSettings.commandTiming,
  service: rafSettings.service,
};

export const realFlow = JSON.parse(await readFile(new URL('../../conf/flow.json', import.meta.url), 'utf8'));
export const fixtureResources = { normal: { ...realFlow.resources.normal, maxNormalizedLoad: Number.MAX_VALUE, minRamBytes: 1024, minDiskBytes: 1024 }, hotfix: { ...realFlow.resources.hotfix, maxNormalizedLoad: Number.MAX_VALUE, minRamBytes: 1024, minDiskBytes: 1024 }, home: { ...realFlow.resources.home } };
export const fixtureResourceEstimates = {
  agentTypes: {
    implement: { ramBytes: 2048, diskBytesPerFileSystem: 4096 },
    spec: { ramBytes: 2048, diskBytesPerFileSystem: 4096 },
    design: { ramBytes: 2048, diskBytesPerFileSystem: 4096 },
    'test-scaffold': { ramBytes: 2048, diskBytesPerFileSystem: 4096 },
    coordinator: { ramBytes: 2048, diskBytesPerFileSystem: 4096 },
    qa: { ramBytes: 2048, diskBytesPerFileSystem: 4096 },
    hotfix: { ramBytes: 1024, diskBytesPerFileSystem: 2048 },
  },
};
export const taskDescription = 'Виконати лише synthetic fixture';

export async function eventually<T>(read: () => Promise<T> | T, predicate: (value: T) => boolean, description: string, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  do {
    last = await read();
    if (predicate(last)) return last;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail(`${description}: ${JSON.stringify(last)}`);
}

async function signalOwnedProcess(pid: number): Promise<void> {
  let leader = false;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    leader = Number(fields[2]) === pid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const target of leader ? [-pid, pid] : [pid]) {
    try { process.kill(target, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
}

export async function fixture(t: TestContext, options: { productionQa?: boolean; externalHome?: boolean; tasks?: number } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'raf-prod-'));
  const root = options.externalHome ? join(base, 'orchestrator') : base;
  const confRoot = join(root, 'conf');
  const home = join(options.externalHome ? base : root, 'home');
  const tmpRoot = options.productionQa ? join(home, '.raf', 'tmp') : join(root, 'tmp');
  const cwd = join(root, 'raf-develop');
  const statePath = join(home, '.raf', 'isolated.sqlite');
  const binRoot = join(root, 'bin');
  const socket = join(root, 'tmux.sock');
  const questionsPath = join(root, 'questions', 'projects', 'raf', 'questions.md');
  let resolvedTmux: string | undefined;
  let openedStore: ReturnType<typeof openStateStore> | undefined;
  const owned = new Map<number, Promise<ResourceWaitIdentity | undefined>>();
  const ownedPidFiles = new Set<string>();
  const trackProcess = (pid: number) => {
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
    if (!owned.has(pid)) owned.set(pid, readWaitIdentity(pid).then(identity => identity, () => undefined));
  };
  const trackPidFile = (path: string) => ownedPidFiles.add(path);
  const stopOwnedResources = async () => {
    if (resolvedTmux) {
      for (const path of [socket, join(tmpRoot, 'tmux', 'server.sock')]) {
        await executeCommand({ executable: resolvedTmux, args: ['-S', path, 'kill-server'] }).catch(() => undefined);
      }
    }
    for (const path of ownedPidFiles) {
      const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (text === undefined) continue;
      const pid = Number(text.trim());
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) trackProcess(pid);
    }
    const identities = (await Promise.all([...owned.values()])).filter((identity): identity is ResourceWaitIdentity => identity !== undefined);
    for (const identity of identities) {
      if ((await observeWaitIdentity(identity)).state === 'alive') await signalOwnedProcess(identity.pid);
    }
    await Promise.all(identities.map(identity => eventually(async () => (await observeWaitIdentity(identity)).state === 'dead', dead => dead, `owned process ${identity.pid} exited before fixture removal`)));
  };
  const stopFixtureService = async () => {
    const stateDirectory = dirname(statePath);
    const service = createBackgroundRuntime({
      ...rafSettings.service, stateDirectory, socketPath: join(stateDirectory, 'service.sock'),
    }, { resolveMainPath: async () => join(root, projects.projects.raf.branchPaths.main) });
    const result = await service.stop();
    assert.equal(result.exitCode, 0, JSON.stringify(result));
  };
  t.after(async () => {
    try {
      try { await stopOwnedResources(); }
      finally {
        openedStore?.close();
        await stopFixtureService();
      }
    } finally { await rm(base, { recursive: true, force: true }); }
  });
  if (options.externalHome) await mkdir(root);
  await Promise.all([mkdir(confRoot), mkdir(dirname(statePath), { recursive: true }), mkdir(tmpRoot, { recursive: true }), mkdir(cwd), mkdir(binRoot), mkdir(dirname(questionsPath), { recursive: true })]);
  await writeFile(questionsPath, '# Питання\n');
  const tmuxLookup = spawnSync('which', ['tmux'], { encoding: 'utf8' });
  assert.equal(tmuxLookup.status, 0, tmuxLookup.stderr);
  resolvedTmux = tmuxLookup.stdout.trim();
  const realTmuxPath = resolvedTmux;
  const openspecLookup = spawnSync('which', ['openspec'], { encoding: 'utf8' });
  assert.equal(openspecLookup.status, 0, openspecLookup.stderr);
  const realOpenSpecPath = openspecLookup.stdout.trim();
  assert.ok(realOpenSpecPath.startsWith('/') && !realOpenSpecPath.startsWith(binRoot + '/'));
  const openspecVersion = spawnSync(realOpenSpecPath, ['--version'], { encoding: 'utf8' });
  assert.equal(openspecVersion.status, 0, openspecVersion.stderr);
  assert.equal(openspecVersion.stdout.trim(), '1.14.3');
  const tmuxPath = join(binRoot, 'tmux');
  await writeFile(tmuxPath, `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const result = spawnSync(${JSON.stringify(realTmuxPath)}, ['-S', ${JSON.stringify(socket)}, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  openedStore = openStateStore(statePath);
  const store = openedStore;
  const git = spawnSync('git', ['init', '--quiet', '--initial-branch=develop', cwd], { encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  await writeFile(join(confRoot, 'projects.json'), JSON.stringify({
    version: 1,
    projects: { raf: { path: 'raf-develop', profile: 'raf', branchPaths: { develop: 'raf-develop' }, usesSharedLibs: false } },
    profiles: { raf: { development: 'develop', integration: 'main', production: 'main' } },
    layout: { directoryPattern: '{project}-{branch}', sharedLibrariesLink: 'shared-libs', sharedLibrariesTarget: '../shared-libs-{branch}' },
  }));
  await writeFile(join(confRoot, 'models.json'), JSON.stringify(configuration.models));
  await writeFile(join(root, 'catalog.json'), JSON.stringify(configuration.catalog));
  await mkdir(join(cwd, 'dist'), { recursive: true });
  await writeFile(join(cwd, 'dist', 'catalog.json'), JSON.stringify(configuration.catalog));
  await writeFile(join(confRoot, 'raf.json'), JSON.stringify({ ...rafSettings, state: { ...rafSettings.state, fileName: 'isolated.sqlite' }, commandTiming: configuration.commandTiming }));
  const flowPath = join(confRoot, 'flow.json');
  const writeFlowResources = (resources: unknown) => writeFile(flowPath, JSON.stringify({ ...realFlow, resources, resourceEstimates: fixtureResourceEstimates }));
  const writeFlowResourceEstimates = (resourceEstimates: unknown) => writeFile(flowPath, JSON.stringify({ ...realFlow, resources: fixtureResources, resourceEstimates }));
  await writeFlowResources(fixtureResources);
  await writeFile(join(confRoot, 'test-runs.json'), await readFile(new URL('../../conf/test-runs.json', import.meta.url)));
  const { agentPhases, commands, eventIdKinds, events } = JSON.parse(await readFile(new URL('../../conf/raf-constants.json', import.meta.url), 'utf8'));
  await writeFile(join(confRoot, 'raf-constants.json'), JSON.stringify({
    version: 1,
    agentPhases,
    commands: commands.filter((command: { path: string[] }) => ['agent message', 'agent ps', 'agent update', 'agent run', 'test run', 'reminder list'].includes(command.path.join(' '))),
    agentTypes: [{ id: 'main', launchableByRaf: false }, { id: 'implement', launchableByRaf: true }, { id: 'spec', launchableByRaf: true }],
    reportStatuses: [{ id: 'succeeded', event: 'agent.succeeded' }, { id: 'failed', event: 'agent.failed' }],
    eventIdKinds,
    events,
  }));
  const templates = join(confRoot, 'briefs');
  await Promise.all([mkdir(join(templates, 'runners'), { recursive: true }), mkdir(join(templates, 'tasks'), { recursive: true })]);
  await Promise.all([
    writeFile(join(templates, 'runners', 'codex.md'), 'FIXTURE_CODEX_RUNNER'),
    writeFile(join(templates, 'tasks', 'implement.md'), 'FIXTURE_IMPLEMENT_STAGE'),
    writeFile(join(templates, 'tasks', 'spec.md'), 'FIXTURE_SPEC_STAGE'),
    writeFile(join(templates, 'completion.md'), 'FIXTURE_COMPLETION'),
  ]);
  const changeRoot = join(root, 'openspec', 'changes', 'fixture-launch');
  const specRoot = join(changeRoot, 'specs', 'projects', 'raf', 'agent-run');
  await mkdir(specRoot, { recursive: true });
  const tasksPath = join(changeRoot, 'tasks.md');
  await Promise.all([
    writeFile(tasksPath, `## 2. Fixture\n\n${Array.from({ length: options.tasks ?? 1 }, (_, index) => `- [ ] 2.${index + 1} ${taskDescription}${index ? ` ${index + 1}` : ''}\n`).join('')}\n## 3. Follow-up\n\n- [ ] 3.1 Unassigned fixture follow-up stays open\n`),
    writeFile(join(changeRoot, 'proposal.md'), '# Fixture launch\n\n## Why\n\nVerify isolated production composition.\n\n## What Changes\n\nRun a synthetic executable only.\n'),
    writeFile(join(changeRoot, 'design.md'), '# Fixture design\n\nUse the production composition with an isolated home and owned tmux socket.\n'),
    writeFile(join(specRoot, 'spec.md'), '## ADDED Requirements\n\n### Requirement: Synthetic execution\n\nThe fixture SHALL run only its synthetic executable.\n\n#### Scenario: Owned launch\n\n- **WHEN** the fixture starts\n- **THEN** its report belongs to the reserved run\n'),
  ]);
  const params: RuntimeRunParameters = { id: 'worker-fixture', type: 'implement', project: 'raf', features: ['fixture-launch'], phase: 'implement', complexity: 'decision', tasks: ['fixture-launch:2.1'] };
  const legacyTaskContextPath = join(tmpRoot, 'task-context', `${params.id}.json`);
  const cliCalls = join(root, 'openspec-calls.jsonl');
  const openspecPath = join(binRoot, 'openspec');
  await writeFile(openspecPath, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(cliCalls)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
const result = spawnSync(${JSON.stringify(realOpenSpecPath)}, args, { cwd: process.cwd(), stdio: 'inherit' });
if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
else process.exit(result.status ?? 1);
`, { mode: 0o700 });
  const calls: AdapterCommand[] = [];
  const execute: AdapterCommandExecutor = async command => {
    calls.push(structuredClone(command));
    if (command.executable === 'openspec') return executeCommand({ ...command, executable: openspecPath });
    if (command.executable === 'tmux') return executeCommand({ ...command, executable: realTmuxPath, args: ['-S', socket, ...command.args] });
    if (['codex', 'grok', 'agy', 'claude'].includes(command.executable) && !command.args.includes('--version')) throw new Error('Real model CLI is forbidden in this fixture');
    return executeCommand(command);
  };
  store.initializeRunners(configuration.models.runners);
  const context: RuntimeContext = { orchestratorRoot: root, confRoot, artifactPath: join(root, 'catalog.json'), statePath, tmpRoot, mode: 'test', commandStartedAtMs: 0, resolveCaller: async () => undefined };
  let createServices = createProductionServices;
  let runtimeUrl = new URL('../src/production-runtime.ts', import.meta.url).href;
  if (options.productionQa) {
    const projects = JSON.parse(await readFile(new URL('../../conf/projects.json', import.meta.url), 'utf8'));
    await writeFile(join(confRoot, 'projects.json'), JSON.stringify(projects));
    await prepareProductionQaFixture(t, { root, home });
    runtimeUrl = pathToFileURL(join(root, projects.projects.raf.branchPaths.develop, 'src', 'production-runtime.ts')).href;
    createServices = (await import(runtimeUrl) as typeof import('../src/production-runtime.ts')).createProductionServices;
  }
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const key of Object.keys(gitEnv)) if (key.startsWith('GIT_') && !['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL'].includes(key)) delete gitEnv[key];
  const repositoryGit = (repository: string, args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=Production fixture', '-c', 'user.email=production@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, env: gitEnv, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  if (options.productionQa) {
    repositoryGit(root, ['init', '--quiet', '--initial-branch=main']);
    repositoryGit(root, ['add', '--', 'openspec', 'questions']);
    repositoryGit(root, ['commit', '--quiet', '-m', 'fixture OpenSpec launch baseline']);
    await writeFile(join(cwd, 'fixture-seed.txt'), 'production fixture launch baseline\n');
    repositoryGit(cwd, ['add', '--', 'fixture-seed.txt']);
    repositoryGit(cwd, ['commit', '--quiet', '-m', 'fixture code launch baseline']);
  }
  const services = await createServices(store, configuration, context, { execute });
  const validation = await services.assignment.validate({ root, selections: [{ change: 'fixture-launch', items: [{ id: '2.1' }] }] });
  if (!validation.ok) assert.fail(JSON.stringify(validation));
  const assignment: AssignmentSnapshot = validation.snapshot;
  const completeAssignment = async () => {
    const current = await readFile(tasksPath, 'utf8');
    const pending = `- [ ] 2.1 ${taskDescription}`;
    assert.equal(current.split(pending).length, 2);
    const completed = current.replace(pending, `- [x] 2.1 ${taskDescription}`);
    const staging = join(changeRoot, 'tasks.next.md');
    await writeFile(staging, completed, { mode: 0o600, flag: 'wx' });
    await rename(staging, tasksPath);
    assert.equal(await readFile(tasksPath, 'utf8'), completed);
    repositoryGit(root, ['add', '--', 'openspec/changes/fixture-launch/tasks.md']);
    repositoryGit(root, ['commit', '--quiet', '-m', 'fixture completed assigned item']);
    return { repository: root, sha: repositoryGit(root, ['rev-parse', 'HEAD']) };
  };
  return { root, confRoot, home, cwd, tmpRoot, statePath, binRoot, context, store, createProductionServices: createServices, runtimeUrl, assignment, params, changeRoot, tasksPath, questionsPath, flowPath, writeFlowResources, writeFlowResourceEstimates, legacyTaskContextPath, execute, calls, completeAssignment, cliCalls, openspecPath, socket, realTmuxPath, realOpenSpecPath, trackProcess, trackPidFile };
}

export type ProductionFixture = Awaited<ReturnType<typeof fixture>>;

export async function derivedLaunch(services: RuntimeServices, f: Pick<ProductionFixture, 'params' | 'assignment'>, launch: RuntimeLaunch, parameters: RuntimeRunParameters = f.params) {
  const task = await services.resolveTask(parameters, launch.assignment);
  const commitRepositories = parameters.type === 'spec' || parameters.type === 'design' ? [launch.assignment.root] : [launch.assignment.root, launch.activity.cwd];
  return { task, launch: { ...launch, commitRepositories, writeBoundaries: bindWorkspaceBoundaries(task, launch.activity.cwd), taskContext: { parameters, context: task } } satisfies RuntimeLaunch };
}

export async function recordLaunchRunnerPath(tmpRoot: string, runId: string, runnerPath: string) {
  const manifestPath = join(tmpRoot, runId, 'runtime.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(`${manifestPath}.fixture.tmp`, JSON.stringify({ ...manifest, runnerPath }), { mode: 0o600, flag: 'wx' });
  await rename(`${manifestPath}.fixture.tmp`, manifestPath);
}
