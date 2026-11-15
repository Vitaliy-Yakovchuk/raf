import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareCodexSandbox } from '../src/codex-sandbox.ts';

test('Codex sandbox leaves missing metadata paths absent on the host while a command runs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'raf-metadata-mountpoints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'orchestrator');
  const runDirectory = join(root, 'run');
  const submodule = join(cwd, 'trumpet-main');
  const existingMetadata = join(cwd, '.codex');
  await Promise.all([mkdir(submodule, { recursive: true }), mkdir(runDirectory), mkdir(existingMetadata, { recursive: true })]);
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init');
  git('update-index', '--add', '--cacheinfo', '160000,bee9110cbba22062ced4ae46ede7fb235ea3e720,trumpet-main');
  await writeFile(join(existingMetadata, 'config.toml'), '# preserved\n');
  const prepared = await prepareCodexSandbox({
    runId: 'metadata-mountpoints', cwd, runDirectory,
    invocation: { executable: 'codex', args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'], liveTaskVerified: false },
    writableDirectories: [cwd, submodule, runDirectory],
    scope: { hidden: [], readable: [], tmuxDirectory: runDirectory, excludedCommands: [] },
    environment: { ...process.env },
  });
  t.after(() => prepared.cleanup());
  const output = join(cwd, 'result.txt');
  const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(output)}, 'allowed'); require('node:assert/strict').throws(() => fs.writeFileSync(${JSON.stringify(join(existingMetadata, 'config.toml'))}, 'blocked')); process.stdout.write('ready'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`;
  const child = spawn(prepared.toolSandbox.executable, [...prepared.toolSandbox.args, process.execPath, '-e', script], {
    cwd, env: prepared.environment, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const completion = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  const ready = await Promise.race([
    once(child.stdout, 'data').then(() => true),
    completion.then(() => false),
  ]);
  assert.equal(ready, true, stderr);
  try {
    for (const directory of [submodule, cwd, runDirectory]) {
      for (const name of ['.git', '.codex', '.agents', '.aws']) {
        const path = join(directory, name);
        if (path === existingMetadata || path === join(cwd, '.git')) continue;
        assert.equal(await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        }), null, `sandbox must not create host mountpoint ${path}`);
      }
    }
    assert.equal(await readFile(output, 'utf8'), 'allowed');
    assert.equal(await readFile(join(existingMetadata, 'config.toml'), 'utf8'), '# preserved\n');
    git('status', '--short');
  } finally {
    child.stdin.end();
    const [code] = await completion;
    assert.equal(code, 0, stderr);
  }
});
