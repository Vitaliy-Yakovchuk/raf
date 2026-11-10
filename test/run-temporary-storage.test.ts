import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { createTestRunPorts } from '../src/test-run-runtime.ts';
import { fixtureConfig } from './helpers/test-run-fixture.ts';
import type { StateContext } from '../src/state-migration-guard.ts';

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'run-storage-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'orchestrator');
  mkdirSync(root);
  const state = { orchestratorRoot: root, homeDirectory: join(base, 'qa'), statePath: join(base, 'qa/.raf/state.sqlite'), tmpRoot: join(base, 'qa/.raf/tmp') } as StateContext;
  const config = fixtureConfig();
  config.temporaryArtifacts.minimumNestedSocketPathBytes = 1;
  const ports = createTestRunPorts(config, state, () => { throw new Error('No state needed'); }, {},
    { flow: Buffer.from('{}'), testRuns: Buffer.from('{}'), projects: Buffer.from('{}') });
  return { base, state, ports };
}

test('Linux test run places private artifacts on the data volume and removes its own run only', async t => {
  const { base, state, ports } = fixture(t);
  const context = { home: state.homeDirectory, statePath: state.statePath, tmpPath: state.tmpRoot, workspace: join(base, 'workspace'), operationalHome: join(base, 'operational') };
  const first = await ports.prepareTemporary!('first', context as never, async () => {});
  const second = await ports.prepareTemporary!('second', context as never, async () => {});
  t.after(async () => { await ports.cleanupTemporary!(first, true); await ports.cleanupTemporary!(second, true); });
  assert.equal(dirname(first.temporary.path), base, 'system /tmp must be replaced by the Orchestrator data volume');
  assert.notEqual(first.temporary.path, second.temporary.path);
  assert.equal((await ports.cleanupTemporary!(first, false)).cleanup, 'incomplete');
  assert.ok(existsSync(first.temporary.path));
  assert.equal((await ports.cleanupTemporary!(first, true)).cleanup, 'complete');
  assert.ok(!existsSync(first.temporary.path));
  assert.ok(existsSync(second.temporary.path));
});

test('unit child TMP, TMPDIR and npm cache share the owned run directory', async t => {
  const { base, state, ports } = fixture(t);
  let environment: NodeJS.ProcessEnv | undefined;
  t.mock.method(childProcess, 'spawn', (_exe, _argv, options) => {
    environment = options.env;
    const child = Object.assign(new EventEmitter(), { pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await ports.spawn({ executable: process.execPath, argv: ['--version'], cwd: base, shell: false,
    environment: { HOME: state.homeDirectory, statePath: state.statePath, tmpPath: state.tmpRoot, TMPDIR: base } }, () => {});
  assert.equal(environment?.TMPDIR, base);
  assert.equal(environment?.TMP, base, 'TMP must not inherit host /tmp');
  assert.equal(environment?.npm_config_cache, join(base, 'npm-cache'));
});

test('Codex receives run-owned temporary variables even when shared /tmp is writable', async t => {
  const { promises: fs } = await import('node:fs');
  const { prepareCodexSandbox } = await import('../src/codex-sandbox.ts');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const { base } = fixture(t);
  const runDirectory = join(base, 'run');
  mkdirSync(runDirectory);
  const prepared = await prepareCodexSandbox({ runId: 'tmp-test', cwd: base, runDirectory,
    invocation: { executable: '/bin/true', args: ['--sandbox', 'workspace-write'], liveTaskVerified: true },
    writableDirectories: [base], readOnlyDirectories: [],
    scope: { hidden: [], readable: [], tmuxDirectory: runDirectory, excludedCommands: [] },
    environment: { PATH: '/usr/bin:/bin', HOME: base, TMPDIR: '/tmp', TMP: '/tmp', npm_config_cache: '/tmp/npm-cache' },
  });
  t.after(() => prepared.cleanup());
  assert.equal(prepared.environment.TMPDIR, runDirectory);
  assert.equal(prepared.environment.TMP, runDirectory);
  assert.equal(prepared.environment.npm_config_cache, join(runDirectory, 'npm-cache'));
  assert.ok(prepared.invocation.args.some(arg => arg === `shell_environment_policy.set.TMP=${JSON.stringify(runDirectory)}`));
  await fs.access(runDirectory);
});

test('Linux admission reports per-user tmp quota exhaustion with largest owned paths', async t => {
  const { promises: fs } = await import('node:fs');
  const { createResourceSnapshotReader } = await import('../src/os-runtime.ts');
  const write = fs.writeFile.bind(fs), list = fs.readdir.bind(fs), stat = fs.lstat.bind(fs);
  t.mock.method(fs, 'writeFile', async (path, ...args) => {
    if (String(path).startsWith('/tmp/.raf-tmp-probe-')) throw Object.assign(new Error('disk quota exceeded'), { code: 'EDQUOT' });
    return write(path, ...args);
  });
  t.mock.method(fs, 'readdir', async (path, ...args) => {
    if (path === '/tmp') return ['npm-cache', 'raf-unit-1000'];
    if (path === '/tmp/npm-cache' || path === '/tmp/raf-unit-1000') return [];
    return list(path, ...args);
  });
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (path === '/tmp/npm-cache' || path === '/tmp/raf-unit-1000') return {
      uid: process.getuid!(), blocks: path === '/tmp/npm-cache' ? 200 : 100,
      isSymbolicLink: () => false, isDirectory: () => true,
    };
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const snapshot = await createResourceSnapshotReader({ machineId: 'host', paths: [] }, {
    platform: () => 'linux', loadAverage1m: () => 0, availableCores: () => 4, totalRamBytes: () => 16 * 1024 ** 3,
    readFile: async () => '', execute: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
  }).read();
  assert.match(snapshot.reasons.join('\n'), /\/tmp.*EDQUOT.*npm-cache.*raf-unit-1000/);
});

test('legacy raf-unit artifacts are removed only when no group is in flight; the aggregate survives', async t => {
  const unitState = await import('../src/test-run-unit-state.ts');
  assert.equal(typeof unitState.cleanupUnitTestArtifacts, 'function');
  const { createHash } = await import('node:crypto');
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { base, state } = fixture(t);
  const key = { project: 'raf', workspace: join(base, 'workspace'), group: 'change/unit' };
  const home = join('/tmp', `raf-unit-${process.getuid!()}`, createHash('sha256').update(JSON.stringify([state.orchestratorRoot, key.project, key.workspace])).digest('hex'));
  const context = { ...state, mode: 'qa', homeDirectory: home, statePath: join(home, '.raf/state.sqlite'), tmpRoot: join(home, '.raf/tmp') };
  mkdirSync(context.tmpRoot, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(context.statePath, 'retained aggregate');
  writeFileSync(join(context.tmpRoot, 'old-build'), Buffer.alloc(4096));
  let inFlight: object | undefined = { runId: 'other' };
  const port = { transaction: async operation => operation({ list: () => [{ inFlight }] }) };
  await unitState.cleanupUnitTestArtifacts(context, key, port);
  assert.ok(existsSync(context.tmpRoot), 'a concurrent group still owns its artifacts');
  inFlight = undefined;
  await unitState.cleanupUnitTestArtifacts(context, key, port);
  assert.ok(!existsSync(context.tmpRoot));
  assert.equal(readFileSync(context.statePath, 'utf8'), 'retained aggregate');
});

test('agent close removes its compact data temporary directory and preserves a neighbouring run', async t => {
  const { createHash } = await import('node:crypto');
  const { writeFileSync } = await import('node:fs');
  const { startupContextRuntimeFiles } = await import('../src/startup-context-runtime.ts');
  const { base } = fixture(t);
  const tmpRoot = join(base, 'reports');
  const runDirectory = join(tmpRoot, 'run');
  const temporary = join(base, `a-${createHash('sha256').update(runDirectory).digest('hex').slice(0, 8)}`);
  const neighbour = join(base, 'a-neighbour');
  for (const path of [runDirectory, neighbour]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const { prepareAgentTemporaryDirectory } = await import('../src/run-temporary-storage.ts');
  assert.equal(await prepareAgentTemporaryDirectory(join(base, 'orchestrator'), runDirectory), temporary);
  assert.equal(await prepareAgentTemporaryDirectory(join(base, 'orchestrator'), runDirectory), temporary);
  writeFileSync(join(temporary, 'build-output'), Buffer.alloc(4096));
  const session = { runId: 'run', addressId: 'agent', launchContext: {
    briefPath: join(runDirectory, 'brief.txt'), reportPath: join(runDirectory, 'agent.json'),
  } };
  await startupContextRuntimeFiles(tmpRoot, base, join(base, 'orchestrator')).removeRunDirectory(session as never);
  assert.ok(!existsSync(temporary), 'closing the agent must remove the data-volume artifacts');
  assert.ok(existsSync(neighbour));
});
