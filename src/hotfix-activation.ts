import { readGitHead } from './git.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { alive, command, environment, runCommand, configurationDigest, configurationInventory, configurationWithoutSealedRegistry, durable, exists, hash, inventory, json, locked, mainRoute, readLease, processStart, sealedRegistryPath, validateReleaseWorkspace, withReleaseWriter } from './hotfix-host.ts';
import type { HotfixCleanupResult, HotfixHost, HotfixWorkspace } from "./hotfix-worktree.ts";
import type { HotfixServiceTransfer } from './hotfix-state-transfer.ts';
import { pruneHotfixEvidence, withHotfixEvidenceLock } from './hotfix-verification-retention.ts';

export type HotfixGateName = "build" | "regression" | "runtime-import" | "help" | "agent-ps" | "agent-message" | "service-start" | "service-ready" | "service-status" | "service-stop";
export type HotfixCheckpoint = "before-intent" | "after-intent" | "before-switch" | "after-switch" | "after-refs" | "after-index" | "after-smoke" | "before-cleanup" | "after-cleanup";
export type HotfixReaderKind = "cli" | "service" | "worker" | "hook" | "notice";

export interface HotfixSnapshotFile {
  path: string;
  sha256: string;
  mode?: number;
}

export interface HotfixGateEvidence {
  name: HotfixGateName;
  status: "passed" | "failed" | "skipped" | "timeout";
  code: number | null;
  command: readonly string[];
  cwd: string;
  home: string;
  controlHome?: string;
  commit: string;
  fingerprint: string;
  logPath: string;
}

export type HotfixSnapshotCheckpoint = "before-copy" | "after-copy";

export interface HotfixSnapshotOptions {
  source?: "hotfix" | "develop";
  sourceWorkspace?: HotfixWorkspace;
  checkpoint?: (phase: HotfixSnapshotCheckpoint) => Promise<void>;
}

export interface HotfixSealedSnapshot {
  source?: "hotfix" | "develop";
  sourceWorkspace?: HotfixWorkspace;
  root: string;
  configurationRoot: string;
  sourceCwd: string;
  sourceGitDirectory: string;
  sourceCommonDirectory: string;
  baseCommit: string;
  commit: string;
  tree: string;
  fingerprint: string;
  files: readonly HotfixSnapshotFile[];
  configuration: readonly HotfixSnapshotFile[];
  sealedConfigurationRoot?: string;
}

export interface VerifiedHotfix {
  verificationRequest?: HotfixVerificationRequest;
  verificationAttempts?: number;
  workspace: HotfixWorkspace;
  snapshot?: HotfixSealedSnapshot;
  commit: string;
  tree: string;
  fingerprint: string;
  files: readonly HotfixSnapshotFile[];
  configuration: readonly HotfixSnapshotFile[];
  gates: readonly HotfixGateEvidence[];
  evidencePath: string;
}

async function sourceIdentity(host: HotfixHost, workspace: HotfixWorkspace, source: "hotfix" | "develop" = "hotfix", sourceWorkspace?: HotfixWorkspace, sealedConfigurationRoot?: string) {
  await validateReleaseWorkspace(host, workspace, source, sourceWorkspace);
  const files = await inventory(workspace.cwd);
  const tree = hash(JSON.stringify(files));
  const configuration = await configurationFiles(host, workspace, sealedConfigurationRoot);
  return { tree, files, configuration, fingerprint: fingerprint(tree, files, configuration) };
}

async function sealRegistryCopy(host: HotfixHost, workspace: HotfixWorkspace, configuration: readonly HotfixSnapshotFile[], source: "hotfix" | "develop", sourceWorkspace?: HotfixWorkspace): Promise<string | undefined> {
  const recorded = configuration.find(file => file.path === sealedRegistryPath);
  if (!recorded) return undefined;
  const route = await validateReleaseWorkspace(host, workspace, source, sourceWorkspace);
  const sealedConfigurationRoot = join(route.control, 'sealed-configuration', workspace.runId, randomUUID());
  const target = join(sealedConfigurationRoot, sealedRegistryPath);
  await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const sourcePath = join(host.orchestratorRoot, sealedRegistryPath);
  try { await fs.copyFile(sourcePath, target); }
  catch (error: any) { if (error.code === 'ENOENT') throw new Error('Hotfix source/configuration changed while capturing snapshot'); throw error; }
  if (configurationDigest(sealedRegistryPath, await fs.readFile(target)) !== recorded.sha256) throw new Error('Hotfix source/configuration changed while capturing snapshot');
  return sealedConfigurationRoot;
}

async function captureHotfixSnapshot(host: HotfixHost, workspace: HotfixWorkspace, options: HotfixSnapshotOptions): Promise<HotfixSealedSnapshot> {
  const source = options.source ?? 'hotfix';
  const before = await sourceIdentity(host, workspace, source, options.sourceWorkspace);
  await options.checkpoint?.('before-copy');
  await options.checkpoint?.('after-copy');
  if (JSON.stringify(before) !== JSON.stringify(await sourceIdentity(host, workspace, source, options.sourceWorkspace))) throw new Error('Hotfix source/configuration changed while capturing snapshot');
  const sealedConfigurationRoot = await sealRegistryCopy(host, workspace, before.configuration, source, options.sourceWorkspace);
  return { source, sourceWorkspace: options.sourceWorkspace, root: workspace.cwd, configurationRoot: host.orchestratorRoot, sourceCwd: workspace.cwd, sourceGitDirectory: workspace.gitDirectory, sourceCommonDirectory: workspace.commonDirectory, baseCommit: workspace.baseCommit, commit: readGitHead(workspace.cwd).commit ?? '', sealedConfigurationRoot, ...before };
}

export async function sealHotfixSnapshot(host: HotfixHost, workspace: HotfixWorkspace, options: HotfixSnapshotOptions = {}): Promise<HotfixSealedSnapshot> {
  return withReleaseWriter(host, workspace, options.source ?? 'hotfix', () => captureHotfixSnapshot(host, workspace, options), options.sourceWorkspace);
}

export interface HotfixVerificationRequest {
  source?: "hotfix" | "develop";
  sourceWorkspace?: HotfixWorkspace;
  workspace: HotfixWorkspace;
  regression: { executable: string; args: readonly string[] };
  mainAddress: string;
  message: string;
}

export interface AtomicHotfixSwitch {
  probe(currentDirectory: string, preparedDirectory: string): Promise<{ supported: boolean; sameDevice: boolean }>;
  exchange(currentDirectory: string, preparedDirectory: string): Promise<void>;
}

export interface HotfixPublication {
  currentDirectory: string;
  preparedDirectory: string;
  assertSnapshot(): Promise<void>;
  writeIntent(): Promise<void>;
  reconcileGit(): Promise<void>;
  clearIntent(): Promise<void>;
  generationRoot?: string;
  afterSwitch?(): Promise<void>;
  reconcileRefs?(): Promise<void>;
  activated?(): Promise<void>;
  rollback?(): Promise<void>;
  cleanup?(): Promise<void>;
}

export interface HotfixActivationOptions {
  publication?: HotfixPublication;
  checkpoint?: (phase: HotfixCheckpoint) => Promise<void>;
  switchProvider?: AtomicHotfixSwitch;
  serviceTransfer?: HotfixServiceTransfer;
}

export interface HotfixActivationResult {
  status: "activated" | "already-active";
  commit: string;
  fingerprint: string;
  generationRoot: string;
}

export interface HotfixRecoveryResult {
  status: "idle" | "recovered";
  commit: string;
  fingerprint: string;
  pending: boolean;
}

export interface HotfixReaderLease {
  id: string;
  generationRoot: string;
  commit: string;
  fingerprint: string;
  release(): Promise<void>;
}

async function readSealedRegistry(sealedConfigurationRoot: string): Promise<{ sha256: string; mode: number }> {
  const path = join(sealedConfigurationRoot, sealedRegistryPath);
  try {
    const bytes = await fs.readFile(path);
    return { sha256: configurationDigest(sealedRegistryPath, bytes), mode: (await fs.lstat(path)).mode & 0o777 };
  } catch { throw new Error('Hotfix snapshot fingerprint changed'); }
}

async function configurationFiles(host: HotfixHost, workspace: HotfixWorkspace, sealedConfigurationRoot?: string): Promise<HotfixSnapshotFile[]> {
  const files: HotfixSnapshotFile[] = [];
  for (const root of new Set([join(host.orchestratorRoot, 'conf'), join(dirname(workspace.cwd), 'conf')])) files.push(...await configurationInventory(host.orchestratorRoot, root));
  if (!sealedConfigurationRoot) return files;
  const sealed = await readSealedRegistry(sealedConfigurationRoot);
  return files.map(file => file.path === sealedRegistryPath ? { path: file.path, sha256: sealed.sha256, mode: sealed.mode } : file);
}
const gateNames: readonly HotfixGateName[] = ['build', 'regression', 'runtime-import', 'help', 'agent-ps', 'agent-message', 'service-start', 'service-ready', 'service-status', 'service-stop'];
const fingerprint = (tree: string, files: readonly HotfixSnapshotFile[], configuration: readonly HotfixSnapshotFile[]) => hash(JSON.stringify({ tree, files, configuration: configurationWithoutSealedRegistry(configuration) }));

function sameRegistryDigest(recorded: readonly HotfixSnapshotFile[], current: readonly HotfixSnapshotFile[]): boolean {
  const expected = recorded.filter(file => file.path === sealedRegistryPath);
  const actual = current.filter(file => file.path === sealedRegistryPath);
  return expected.length > 0 && actual.length === expected.length && actual.every(file => file.sha256 === expected[0].sha256) && expected.every(file => file.sha256 === expected[0].sha256);
}

export class HotfixSnapshotChangedError extends Error {
  constructor() { super('Hotfix snapshot fingerprint changed'); }
}

async function checkSnapshot(host: HotfixHost, workspace: HotfixWorkspace, snapshot: HotfixSealedSnapshot): Promise<void> {
  await validateReleaseWorkspace(host, workspace, snapshot.source ?? 'hotfix', snapshot.sourceWorkspace);
  if (snapshot.root !== workspace.cwd || snapshot.configurationRoot !== host.orchestratorRoot || snapshot.sourceCwd !== workspace.cwd) throw new Error('Snapshot ownership mismatch');
  const recordedRegistry = snapshot.configuration.some(file => file.path === sealedRegistryPath);
  if (recordedRegistry && !snapshot.sealedConfigurationRoot) throw new Error('Hotfix snapshot fingerprint changed');
  const identity = await sourceIdentity(host, workspace, snapshot.source, snapshot.sourceWorkspace, snapshot.sealedConfigurationRoot);
  if (identity.fingerprint !== snapshot.fingerprint) throw new HotfixSnapshotChangedError();
  if (recordedRegistry && !sameRegistryDigest(snapshot.configuration, identity.configuration)) throw new Error('Hotfix snapshot fingerprint changed');
  if (snapshot.sourceWorkspace && (await sourceIdentity(host, snapshot.sourceWorkspace, snapshot.source, undefined, snapshot.sealedConfigurationRoot)).fingerprint !== snapshot.fingerprint) throw new Error('Release source fingerprint changed');
}

export async function verifyHotfixCandidate(host: HotfixHost, request: HotfixVerificationRequest, completedAttempts = 0): Promise<VerifiedHotfix> {
  const { control } = await mainRoute(host);
  return withReleaseWriter(host, request.workspace, request.source ?? 'hotfix', () => withHotfixEvidenceLock(host, control, async () => {
    try {
      for (let attempt = completedAttempts + 1; ; attempt++) {
        try { return await verifyHotfixSnapshot(host, request, attempt); }
        catch (error) {
          const changed = error instanceof HotfixSnapshotChangedError || error instanceof Error && error.cause instanceof HotfixSnapshotChangedError;
          if (!changed || attempt === 3) throw error;
        }
      }
    } catch (error) {
      try { await pruneHotfixEvidence(control); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], String(error) + '; hotfix evidence cleanup failed: ' + String(cleanupError));
      }
      throw error;
    }
  }), request.sourceWorkspace);
}

interface VerificationGate {
  name: HotfixGateName;
  argv: readonly string[];
  controlEnvironment?: NodeJS.ProcessEnv;
}

function regressionGate(request: HotfixVerificationRequest, main: Awaited<ReturnType<typeof mainRoute>>): VerificationGate {
  const { executable, args } = request.regression;
  const { cwd, orchestratorRoot } = request.workspace;
  const [entry, command, action] = args;
  const node = executable === process.execPath || executable === 'node';
  const cliPaths = [cwd, main.logical, main.cwd].map(root => join(root, 'bin/raf.ts'));
  if (!node || command !== 'test' || action !== 'run' || !cliPaths.includes(resolve(cwd, entry))) {
    return { name: 'regression', argv: [executable, ...args] };
  }
  return {
    name: 'regression',
    argv: [process.execPath, join(main.logical, 'bin/raf.ts'), ...args.slice(1)],
    controlEnvironment: { ...process.env, RAF_ORCHESTRATOR_ROOT: orchestratorRoot },
  };
}

async function verifyHotfixSnapshot(host: HotfixHost, request: HotfixVerificationRequest, attempt: number): Promise<VerifiedHotfix> {
  const workspace = request.workspace;
  const snapshot = await captureHotfixSnapshot(host, workspace, { source: request.source, sourceWorkspace: request.sourceWorkspace });
  const route = await validateReleaseWorkspace(host, workspace, request.source ?? "hotfix", request.sourceWorkspace);
  const evidenceRoot = join(route.control, 'verification', workspace.runId, randomUUID());
  const qaMain = workspace.cwd;
  const gateEnvironment: NodeJS.ProcessEnv = { ...environment(host), RAF_MAIN_PATH: qaMain };
  if (snapshot.sealedConfigurationRoot) gateEnvironment.RAF_SEALED_CONFIGURATION_ROOT = snapshot.sealedConfigurationRoot;
  const cli = [process.execPath, join(qaMain, 'bin/raf.ts')];
  const specifications: VerificationGate[] = [
    { name: 'build', argv: ['npm', 'run', 'build'] },
    regressionGate(request, route),
    { name: 'runtime-import', argv: [process.execPath, '--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(qaMain, 'src/production-entry.ts')).href)});await import(${JSON.stringify(pathToFileURL(join(qaMain, 'src/production-runtime.ts')).href)})`] },
    { name: 'help', argv: [...cli, 'help'] },
    { name: 'agent-ps', argv: [...cli, 'agent', 'ps'] },
    { name: 'agent-message', argv: [process.execPath, join(qaMain, 'scripts/hotfix-message-smoke.ts'), '--text', request.message] },
    { name: 'service-start', argv: [...cli, 'service', 'start'] },
    { name: 'service-ready', argv: [...cli, 'service', 'status'] },
    { name: 'service-status', argv: [...cli, 'service', 'status'] },
    { name: 'service-stop', argv: [...cli, 'service', 'stop'] },
  ];
  const gates: HotfixGateEvidence[] = [];
  let primary: unknown;
  for (const specification of specifications) {
    if (primary && specification.name !== 'service-stop') continue;
    let result: Awaited<ReturnType<typeof command>> | undefined;
    let verificationError: string | undefined;
    try {
      if (specification.name !== 'service-stop') {
        await checkSnapshot(host, workspace, snapshot);
      }
      result = await runCommand(snapshot.root, specification.argv[0], specification.argv.slice(1), specification.controlEnvironment ?? gateEnvironment);
      if (['service-ready', 'service-status'].includes(specification.name) && result.code === 0 && JSON.parse(result.stdout).state !== 'ready') throw new Error('Service is not ready');
      await checkSnapshot(host, workspace, snapshot);
    } catch (error) {
      verificationError = String(error);
      if (!primary) primary = new Error('Hotfix gate ' + specification.name + ' failed: ' + verificationError, { cause: error });
    }
    const logPath = join(evidenceRoot, specification.name + '.json');
    await durable(logPath, { ...(result ?? { code: null, signal: null, stdout: '', stderr: '' }), executed: result !== undefined, verificationError });
    gates.push({ name: specification.name, status: verificationError ? 'failed' : result?.code === 0 ? 'passed' : result?.signal ? 'timeout' : 'failed', code: result?.code ?? null, command: specification.argv, cwd: snapshot.root, ...(specification.controlEnvironment && { controlHome: specification.controlEnvironment.HOME }), home: host.qaHome, commit: snapshot.commit, fingerprint: snapshot.fingerprint, logPath });
    if ((verificationError || result?.code !== 0) && !primary) primary = new Error('Hotfix gate ' + specification.name + ' failed: ' + (verificationError ?? result?.stderr));
  }
  if (primary) throw primary;
  await checkSnapshot(host, workspace, snapshot);
  const verified: VerifiedHotfix = { verificationRequest: request, verificationAttempts: attempt, workspace, snapshot, commit: snapshot.commit, tree: snapshot.tree, fingerprint: snapshot.fingerprint, files: snapshot.files, configuration: snapshot.configuration, gates, evidencePath: join(evidenceRoot, 'verified.json') };
  await durable(verified.evidencePath, verified);
  return verified;
}

async function checkCandidate(host: HotfixHost, candidate: VerifiedHotfix) {
  const route = await validateReleaseWorkspace(host, candidate.workspace, candidate.snapshot?.source ?? "hotfix", candidate.snapshot?.sourceWorkspace);
  if (!candidate.snapshot || !candidate.evidencePath.startsWith(join(route.control, 'verification', candidate.workspace.runId) + '/') || JSON.stringify(await json(candidate.evidencePath)) !== JSON.stringify(candidate)) throw new Error('Hotfix verification evidence mismatch');
  await checkSnapshot(host, candidate.workspace, candidate.snapshot);
  if (candidate.commit !== candidate.snapshot.commit || candidate.tree !== candidate.snapshot.tree || candidate.fingerprint !== candidate.snapshot.fingerprint || JSON.stringify(candidate.files) !== JSON.stringify(candidate.snapshot.files) || JSON.stringify(candidate.configuration) !== JSON.stringify(candidate.snapshot.configuration)) throw new Error('Hotfix candidate snapshot mismatch');
  if (gateNames.some(name => !candidate.gates.some(gate => gate.name === name && gate.status === 'passed' && gate.code === 0 && gate.fingerprint === candidate.fingerprint && gate.commit === candidate.commit && gate.home === host.qaHome && gate.cwd === candidate.snapshot!.root))) throw new Error('Hotfix gates are incomplete');
  for (const gate of candidate.gates) {
  if (gate.logPath !== join(dirname(candidate.evidencePath), gate.name + '.json')) throw new Error('Hotfix gate log ownership changed');
  const log = await json(gate.logPath);
  if (log.code !== 0 || !log.executed || log.verificationError) throw new Error('Hotfix gate log changed');
  }
  return route;
}

async function mainSmoke(host: HotfixHost, root: string) {
  return command(host, root, process.execPath, ['--input-type=module', '-e', `const {runProductionCli}=await import(${JSON.stringify(pathToFileURL(join(root, 'src/production-entry.ts')).href)});const result=await runProductionCli(['agent','ps'],${JSON.stringify({ orchestratorRoot: host.orchestratorRoot, homeDirectory: host.qaHome, artifactPath: join(root, 'dist/catalog.json') })});if(result.stdout)process.stdout.write(result.stdout+'\\n');if(result.stderr)process.stderr.write(result.stderr+'\\n');process.exitCode=result.exitCode;`]);
}

async function publishHotfixSnapshot(host: HotfixHost, candidate: VerifiedHotfix, options: HotfixActivationOptions & { publication: HotfixPublication }): Promise<HotfixActivationResult> {
  const publication = options.publication;
  const provider = options.switchProvider;
  if (!provider) throw new Error('Publication requires an explicit atomic switch provider');
  const checkpoint = options.checkpoint ?? (async () => {});
  const support = await provider.probe(publication.currentDirectory, publication.preparedDirectory);
  if (!support.supported || !support.sameDevice) throw new Error('Atomic publication unsupported or EXDEV');
  await checkpoint('before-intent');
  await publication.assertSnapshot();
  await publication.writeIntent();
  await checkpoint('after-intent');
  await checkpoint('before-switch');
  try { await publication.assertSnapshot(); }
  catch (error) { await publication.clearIntent(); throw error; }
  const generationRoot = publication.generationRoot ?? publication.preparedDirectory;
  const transfer = options.serviceTransfer;
  let stopped = false;
  let switched = false;
  let starting = false;
  try {
    if (transfer) {
      await transfer.stop(publication.currentDirectory);
      stopped = true;
    }
    await provider.exchange(publication.currentDirectory, publication.preparedDirectory);
    switched = true;
    await publication.afterSwitch?.();
    await checkpoint('after-switch');
    await publication.reconcileRefs?.();
    await checkpoint('after-refs');
    await publication.reconcileGit();
    await checkpoint('after-index');
    if (transfer) {
      starting = true;
      await transfer.start(generationRoot);
      await transfer.ready(generationRoot);
    }
    const smoke = await mainSmoke(host, generationRoot);
    if (smoke.code !== 0) {
      if (!transfer) await publication.rollback?.();
      throw new Error('Activated main smoke failed: ' + smoke.stderr);
    }
    await checkpoint('after-smoke');
    await publication.activated?.();
    await publication.clearIntent();
  } catch (error) {
    if (!transfer) throw error;
    try {
      if (starting) await transfer.stop(generationRoot);
      if (switched) {
        if (!publication.rollback) throw new Error('Publication has no slot rollback');
        await publication.rollback();
      }
      if (stopped) {
        await transfer.start(publication.currentDirectory);
        await transfer.ready(publication.currentDirectory);
      }
      await publication.clearIntent();
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], 'Hotfix activation and service recovery failed; retain activation intent');
    }
    throw error;
  }
  await checkpoint('before-cleanup');
  await publication.cleanup?.();
  await checkpoint('after-cleanup');
  return { status: 'activated', commit: candidate.commit, fingerprint: candidate.fingerprint, generationRoot };
}

export async function activateHotfix(host: HotfixHost, candidate: VerifiedHotfix, options: HotfixActivationOptions = {}): Promise<HotfixActivationResult> {
  if (options.publication) {
    const { control } = await mainRoute(host);
    const publication = options.publication;
    return withHotfixEvidenceLock(host, control, () => publishHotfixSnapshot(host, candidate, {
      ...options,
      publication: {
        ...publication,
        async cleanup() {
          await publication.cleanup?.();
          await pruneHotfixEvidence(control);
        },
      },
    }));
  }
  await checkCandidate(host, candidate);
  const { activateMainSymlinkHotfix } = await import('./main-symlink-activation.ts');
  return activateMainSymlinkHotfix(host, candidate, options, checkCandidate, activateHotfix);
}

export interface HotfixPublicationRecovery {
  reconcile(): Promise<{ result: HotfixRecoveryResult; generationRoot: string }>;
  clearIntent(): Promise<void>;
}

export async function recoverHotfixActivation(host: HotfixHost, options: { publication?: HotfixPublicationRecovery } = {}): Promise<HotfixRecoveryResult> {
  const publication = options.publication;
  if (publication) {
    const { control } = await mainRoute(host);
    return withHotfixEvidenceLock(host, control, async () => {
      const { result, generationRoot } = await publication.reconcile();
      if (result.pending) return result;
      const smoke = await mainSmoke(host, generationRoot);
      if (smoke.code !== 0) throw new Error('Recovered main smoke failed: ' + smoke.stderr);
      await publication.clearIntent();
      await pruneHotfixEvidence(control);
      return result;
    });
  }
  const { recoverMainSymlinkHotfix } = await import('./main-symlink-activation.ts');
  return recoverMainSymlinkHotfix(host, recoverHotfixActivation);
}

export async function cleanupHotfixActivation(host: HotfixHost): Promise<HotfixCleanupResult> {
  return locked(host, async route => {
    const retained: string[] = [];
    for (const name of await fs.readdir(join(route.control, 'readers')).catch(() => [])) {
      const path = join(route.control, 'readers', name);
      const lease = await readLease(path);
      if (lease && await alive(lease.pid, lease.start)) retained.push(lease.root);
      else await fs.rm(path, { force: true });
    }
    return { removed: [], retained: [...new Set(retained)] };
  });
}

async function sweepDeadReaders(directory: string): Promise<void> {
  for (const name of await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!name.endsWith('.json')) continue;
    const path = join(directory, name);
    const reader = await readLease(path);
    if (reader && !await alive(reader.pid, reader.start)) await fs.rm(path, { force: true });
  }
}

export async function acquireHotfixReader(host: HotfixHost, _kind: HotfixReaderKind): Promise<HotfixReaderLease> {
  return locked(host, async () => {
    const route = await mainRoute(host);
    if (await exists(join(route.control, 'main-symlink-intent.json')) || await exists(join(route.control, 'intent.json'))) throw new Error('Main publication recovery pending; reader admission refused');
    const commit = readGitHead(route.cwd).commit ?? '';
    const id = randomUUID();
    const path = join(route.control, 'readers', id + '.json');
    const fingerprint = hash(commit);
    await sweepDeadReaders(join(route.control, 'readers'));
    await durable(path, { root: route.cwd, pid: process.pid, start: await processStart(process.pid) });
    return { id, generationRoot: route.cwd, commit, fingerprint, release: () => fs.rm(path, { force: true }) };
  }, true);
}

export function createAtomicHotfixSwitch(): AtomicHotfixSwitch {
  const execute = promisify(execFile);
  const exchange = async (left: string, right: string) => {
    const call = process.platform === 'darwin' ? 'c.renamex_np(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),2)' : 'c.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2)';
    await execute('python3', ['-c', 'import ctypes,os,sys; c=ctypes.CDLL(None,use_errno=True); r=' + call + '; e=ctypes.get_errno(); r==0 or (_ for _ in ()).throw(OSError(e,os.strerror(e)))', left, right]);
    for (const path of new Set([dirname(left), dirname(right)])) { const directory = await fs.open(path, 'r'); try { await directory.sync(); } finally { await directory.close(); } }
  };
  return { exchange, probe: async (left, right) => {
    const sameDevice = (await fs.stat(left)).dev === (await fs.stat(right)).dev;
    if (!sameDevice || (process.platform !== 'linux' && process.platform !== 'darwin')) return { supported: false, sameDevice };
    const a = join(dirname(right), '.probe-' + randomUUID());
    const b = join(dirname(right), '.probe-' + randomUUID());
    try { await fs.mkdir(a); await fs.mkdir(b); await exchange(a, b); return { supported: true, sameDevice }; }
    catch { return { supported: false, sameDevice }; }
    finally { await fs.rm(a, { recursive: true, force: true }); await fs.rm(b, { recursive: true, force: true }); }
  } };
}

export async function retainHotfixGeneration(host: HotfixHost, root: string): Promise<{ release(): Promise<void> } | undefined> {
  const route = await mainRoute(host);
  const copies = (await json(join(host.orchestratorRoot, 'conf/projects.json'))).projects?.raf?.mainCopies ?? [];
  if (root !== route.cwd && !copies.map((path: string) => join(host.orchestratorRoot, path)).includes(root)) return undefined;
  return locked(host, async () => {
    const current = await mainRoute(host);
    const directory = join(current.control, 'readers');
    await sweepDeadReaders(directory);
    if (root !== current.cwd) {
      let retained = false;
      for (const name of await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
        const reader = await readLease(join(directory, name));
        if (reader?.root === root && await alive(reader.pid, reader.start)) retained = true;
      }
      if (!retained) throw new Error('Inactive main slot has no retained readers');
    }
    const path = join(directory, randomUUID() + '.json');
    await durable(path, { root, pid: process.pid, start: await processStart(process.pid) });
    return { release: () => fs.rm(path, { force: true }) };
  });
}
