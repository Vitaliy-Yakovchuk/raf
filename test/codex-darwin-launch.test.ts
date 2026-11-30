import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareCodexSandbox } from '../src/codex-sandbox.ts';

test('Darwin refuses a worker invocation without workspace-write isolation', { skip: process.platform !== 'darwin' }, async () => {
  await assert.rejects(prepareCodexSandbox({
    runId: 'darwin-launch', cwd: tmpdir(), runDirectory: tmpdir(),
    invocation: { executable: process.execPath, args: [], liveTaskVerified: false },
    environment: process.env, writableDirectories: [],
    scope: { hidden: [], readable: [], tmuxDirectory: tmpdir(), excludedCommands: [] },
  }), /invocation sandbox mode unset is not workspace-write/);
});

test('Linux still refuses a missing bwrap executable', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const access = fs.access.bind(fs);
  t.mock.method(fs, 'access', async (path, ...args) => {
    if (path === '/usr/bin/bwrap') throw Object.assign(new Error('missing bwrap'), { code: 'ENOENT' });
    return access(path, ...args);
  });
  await assert.rejects(prepareCodexSandbox({
    runId: 'linux-launch', cwd: tmpdir(), runDirectory: tmpdir(),
    invocation: { executable: process.execPath, args: ['--sandbox', 'workspace-write'], liveTaskVerified: false },
    environment: process.env, writableDirectories: [],
    scope: { hidden: [], readable: [], tmuxDirectory: tmpdir(), excludedCommands: [] },
  }), /\/usr\/bin\/bwrap executable is not available/);
});

test('Linux retains the permission profile, bwrap and seccomp policy', async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'raf-linux-policy-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const access = fs.access.bind(fs);
  const stat = fs.stat.bind(fs);
  t.mock.method(fs, 'access', async (path, ...args) => access(path === '/usr/bin/bwrap' ? '/bin/sh' : path, ...args));
  t.mock.method(fs, 'stat', async (path, ...args) => stat(path === '/usr/bin/bwrap' ? '/bin/sh' : path, ...args));
  const prepared = await prepareCodexSandbox({
    runId: 'linux-policy', cwd: root, runDirectory: root,
    invocation: { executable: process.execPath, args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'], liveTaskVerified: false },
    environment: process.env, writableDirectories: [root],
    scope: { hidden: [], readable: [], tmuxDirectory: root, excludedCommands: [] },
  });
  t.after(() => prepared.cleanup());
  assert.notEqual(prepared.invocation.executable, process.execPath);
  assert.ok(prepared.invocation.args.includes('default_permissions="linux"'));
  assert.ok(prepared.toolSandbox.args.includes('sandbox'));
  const policy = JSON.parse(await fs.readFile(join(prepared.policyPaths[0], 'policy.json'), 'utf8'));
  assert.equal(policy.bwrap, '/usr/bin/bwrap');
  assert.equal(policy.sandboxMode, 'workspace-write');
  assert.equal(policy.filesystem[root], 'write');
  assert.ok((await fs.stat(join(prepared.policyPaths[0], 'network.bpf'))).size > 0);
});
