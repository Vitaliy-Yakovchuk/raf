import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runTestRun } from '../src/test-runs.ts';
import { fixtureConfig, policy, RunHarness } from './helpers/test-run-fixture.ts';

const group = 'speed-up-etchly-post-login-load/generation-critical-path-unit';
const files = [
  'worker/src/application/generation-critical-path.test.ts',
  'worker/src/platform/ai/price-overlap-1535.test.ts',
  'worker/src/application-agent-tests/question-gate-retry-agent.test.ts',
];

function fixture() {
  const h = new RunHarness();
  const { unitFiles, ...base } = fixtureConfig().projects.raf.profiles.node;
  const vitest = { ...base, cwd: 'worker', executable: 'node', argv: ['vitest', 'run'],
    resultAdapter: 'vitest-events' as const, exactIds: 'vitest-test-name' as const };
  h.config.projects = { etchly: {
    profiles: {
      'vitest-worker': { ...vitest, unitFiles: files },
      'vitest-import-legacy-native': { ...vitest, testKind: 'integration', integrationFiles: files.slice(1) },
    },
    groups: { [group]: { profileId: 'vitest-worker', files } },
  } };
  h.context.projectWorkspaces = { etchly: [h.context.workspace] };
  h.context.activeChanges = ['speed-up-etchly-post-login-load'];
  h.context.callerPhase = 'implement';
  h.context.integrationTests = { timeoutMs: 5000 };
  h.environment.unitFiles = files;
  h.environment.files = Object.fromEntries(files.map(file => [file, {
    kind: 'file' as const, unit: true, realpath: `${h.context.workspace}/${file}`,
  }]));
  const tests = files.map(file => ({ file, name: 'new workspace regression' }));
  h.events = [...tests.map(test => ({ kind: 'passed' as const, test })), { kind: 'complete', expected: tests }];
  return h;
}

for (const name of ['generation-critical-path-unit', 'statistics-unit']) {
  for (const explicit of [false, true]) {
    test(`current etchly ${name} launches with ${explicit ? 'exact files' : 'group only'}`, async t => {
      t.mock.method(process.stderr, 'write', () => true);
      const h = fixture();
      const registry = JSON.parse(readFileSync(new URL('../../conf/test-runs.json', import.meta.url), 'utf8'));
      h.config.projects.etchly = registry.projects.etchly;
      const selectedGroup = `speed-up-etchly-post-login-load/${name}`;
      const preset = h.config.projects.etchly.groups[selectedGroup];
      h.environment.unitFiles = preset.files;
      h.environment.files = Object.fromEntries(preset.files.map(file => [file, {
        kind: 'file' as const, unit: true, realpath: `${h.context.workspace}/${file}`,
      }]));
      const tests = preset.files.map(file => ({ file, name: 'new workspace regression' }));
      h.events = [...tests.map(test => ({ kind: 'passed' as const, test })), { kind: 'complete', expected: tests }];
      const result = await runTestRun({ project: 'etchly', phase: 'red', group: selectedGroup,
        ...(explicit ? { files: preset.files } : {}) }, h.config, policy, h.context, h.ports);
      assert.equal(result.outcome, 'passed', JSON.stringify(result.diagnostics));
      assert.equal(result.profileId, preset.profileId);
      assert.equal(result.testKind, 'unit');
      assert.deepEqual(result.selection.files, preset.files);
      assert.equal(h.spawns.length, 1);
    });
  }
}

for (const explicit of [false, true]) {
  test(`agent unit registry launches the preset Vitest profile with ${explicit ? 'exact files' : 'group only'}`, async t => {
    t.mock.method(process.stderr, 'write', () => true);
    const h = fixture();
    const result = await runTestRun({ project: 'etchly', phase: 'red', group,
      ...(explicit ? { files } : {}) }, h.config, policy, h.context, h.ports);
    assert.equal(result.outcome, 'passed', JSON.stringify(result.diagnostics));
    assert.equal(h.spawns.length, 1);
    assert.equal(result.profileId, 'vitest-worker');
    assert.equal(result.testKind, 'unit');
    assert.deepEqual(result.selection.files, files);
    assert.equal(h.spawns[0].cwd, `${h.context.workspace}/worker`);
    assert.deepEqual(h.spawns[0].argv, ['vitest', 'run', ...files.map(file => file.slice('worker/'.length))]);
  });
}
