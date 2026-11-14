import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestRunPorts } from '../src/test-run-runtime.ts';
import { runTestRun } from '../src/test-runs.ts';
import { RunHarness, files, policy } from './helpers/test-run-fixture.ts';

test('Vitest integration finishes its file, hook and body beyond the warning threshold', { timeout: 20000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'raf-integration-warning-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = new RunHarness();
  h.context.workspace = root;
  h.context.cwd = root;
  h.context.projectWorkspaces.raf.push(root);
  h.context.home = join(root, 'home');
  h.context.statePath = join(root, 'home/state.sqlite');
  h.context.tmpPath = join(root, 'tmp');
  for (const directory of ['tmp', 'home', 'test']) mkdirSync(join(root, directory), { mode: 0o700 });
  h.environment.canonicalWorkspace = root;
  h.environment.canonicalCwd = root;
  for (const [file, fact] of Object.entries(h.environment.files)) fact.realpath = join(root, file);
  const profile = h.config.projects.raf.profiles.node;
  delete profile.unitFiles;
  profile.testKind = 'integration';
  profile.integrationFiles = [files[0]];
  profile.executable = process.execPath;
  profile.resultAdapter = 'vitest-events';
  profile.exactIds = 'vitest-test-name';
  profile.argv = ['node_modules/vitest/vitest.mjs', 'run', '--configLoader', 'runner'];
  h.config.projects.raf.groups['add-raf-test-run/unit'].files = [files[0]];
  h.environment.unitFiles = [];
  h.environment.files[files[0]].unit = false;
  h.environment.files[files[0]].testKind = 'integration';
  h.context.integrationTests = { timeoutMs: 1000 };
  symlinkSync(new URL('../../etchly-develop/node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  writeFileSync(join(root, 'vitest.config.ts'), 'export default { test: { pool: "forks", maxWorkers: 1 } }');
  writeFileSync(join(root, files[0]), `import { test, beforeAll } from 'vitest';
    beforeAll(async () => { await new Promise(resolve => setTimeout(resolve, 1200)); });
    test('completes slow integration', async () => { await new Promise(resolve => setTimeout(resolve, 1200)); });`);
  const runtime = createTestRunPorts(h.config, {
    mode: 'qa', orchestratorRoot: root, codeRoot: root, homeDirectory: h.context.home,
    statePath: h.context.statePath, tmpRoot: h.context.tmpPath, tmuxSocketPath: join(root, 'socket'),
  }, () => { throw new Error('Fixture uses memory state'); }, {}, {
    flow: JSON.stringify({ unitTests: policy, integrationTests: h.context.integrationTests }), testRuns: '{}', projects: '{}',
  });
  let managed: Awaited<ReturnType<typeof runtime.spawn>> | undefined;
  h.ports.spawn = async (command, onEvent, planned) => {
    command.environment.TMPDIR = h.context.tmpPath;
    managed = await runtime.spawn(command, onEvent, planned);
    return managed;
  };
  t.after(async () => { if (managed) await managed.cleanup(h.clock.now(), 'interruption'); });
  const result = await runTestRun({ project: 'raf', phase: 'hotfix', group: 'add-raf-test-run/unit', files: [files[0]] }, h.config, policy, h.context, h.ports);
  assert.equal(result.outcome, 'passed', JSON.stringify({ outcome: result.outcome, timedOut: result.timedOut, diagnostics: result.diagnostics }));
  assert.equal(result.timedOut, false);
  assert.equal(result.timeoutCount, 0);
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.deepEqual(result.cleanup, { complete: true, remainingPids: [] });
  assert.equal(result.passed.length, 1);
  assert.deepEqual(result.knownRed, []);
  assert.deepEqual(result.unexecuted, []);
  assert.deepEqual(result.unknown, []);
});
