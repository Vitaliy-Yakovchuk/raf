import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestRunPorts } from '../src/test-run-runtime.ts';
import { runTestRun } from '../src/test-runs.ts';
import { RunHarness, files, policy } from './helpers/test-run-fixture.ts';

for (const blockedAt of ['body', 'import', 'none']) test(`Vitest file deadline and cleanup (${blockedAt})`, { timeout: 20000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'raf-file-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = new RunHarness();
  h.context.workspace = root;
  h.context.cwd = root;
  h.context.projectWorkspaces.raf.push(root);
  h.context.home = join(root, 'home');
  h.context.statePath = join(root, 'home/state.sqlite');
  h.context.tmpPath = join(root, 'tmp');
  for (const directory of ['tmp', 'home', 'test']) mkdirSync(join(root, directory));
  h.environment.canonicalWorkspace = root;
  h.environment.canonicalCwd = root;
  for (const [file, fact] of Object.entries(h.environment.files)) fact.realpath = join(root, file);
  const profile = h.config.projects.raf.profiles.node;
  profile.executable = process.execPath;
  profile.resultAdapter = 'vitest-events';
  profile.exactIds = 'vitest-test-name';
  profile.argv = ['node_modules/vitest/vitest.mjs', 'run', '--configLoader', 'runner'];
  symlinkSync(new URL('../../etchly-develop/node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  writeFileSync(join(root, 'vitest.config.ts'), 'export default { test: { pool: "forks", maxWorkers: 1 } }');
  writeFileSync(join(root, files[0]), `import { test } from 'vitest';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
${blockedAt === 'body' ? "test('blocked worker', () => {" : ''}
  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  writeFileSync('ready.json', JSON.stringify({ worker: process.pid, descendant: descendant.pid }));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
${blockedAt === 'body' ? '});' : ''}`);
  const selectedFiles = blockedAt === 'none' ? files.slice(0, 2) : [files[0]];
  if (blockedAt === 'none') {
    for (const file of selectedFiles) writeFileSync(join(root, file), `import { test } from 'vitest';
      test('finishes within the file budget', async () => { await new Promise(resolve => setTimeout(resolve, 600)); });`);
  }
  const filePolicy = { ...policy, timeoutMs: 1000 };
  const runtime = createTestRunPorts(h.config, {
    mode: 'qa', orchestratorRoot: root, codeRoot: root, homeDirectory: h.context.home,
    statePath: h.context.statePath, tmpRoot: h.context.tmpPath, tmuxSocketPath: join(root, 'socket'),
  }, () => { throw new Error('Fixture uses memory state'); }, {}, {
    flow: JSON.stringify({ unitTests: filePolicy }), testRuns: '{}', projects: '{}',
  });
  let managed: Awaited<ReturnType<typeof runtime.spawn>> | undefined;
  h.ports.spawn = async (command, onEvent, planned) => {
    command.environment.TMPDIR = h.context.tmpPath;
    managed = await runtime.spawn(command, onEvent, planned);
    return managed;
  };
  t.after(async () => { if (managed) await managed.cleanup(h.clock.now(), 'interruption'); });
  const guard = setTimeout(() => h.interrupt?.('SIGINT'), 8000);
  const started = Date.now();
  let result;
  try {
    result = await runTestRun({ project: 'raf', phase: 'hotfix', group: 'add-raf-test-run/unit', files: selectedFiles }, h.config, filePolicy, h.context, h.ports);
  } finally { clearTimeout(guard); }
  if (blockedAt === 'none') {
    assert.equal(result.outcome, 'passed');
    assert.equal(result.timedOut, false);
    assert.deepEqual(result.cleanup, { complete: true, remainingPids: [] });
    assert.equal(result.passed.length, 2);
    return;
  }
  assert.ok(existsSync(join(root, 'ready.json')), 'the test body must synchronously block');
  const ready = JSON.parse(readFileSync(join(root, 'ready.json'), 'utf8'));
  for (const pid of [ready.worker, ready.descendant]) {
    if (existsSync('/proc/' + pid + '/stat')) {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      assert.equal(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0], 'Z');
    } else assert.throws(() => process.kill(pid, 0));
  }
  assert.equal(result.timedOut, true);
  assert.equal(result.outcome, 'timed-out');
  assert.ok(result.failureKinds.includes('timeout'));
  assert.deepEqual(result.cleanup, { complete: true, remainingPids: [] });
  assert.ok(result.unexecuted.some(test => test.file === files[0]));
  assert.deepEqual(result.knownRed, []);
  assert.deepEqual(result.unknown, []);
  assert.ok(Date.now() - started < 8000, 'file deadline must finish before the interruption guard');
});
