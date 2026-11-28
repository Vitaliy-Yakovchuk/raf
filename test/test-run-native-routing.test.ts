import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runTestRun, type TestRunConfig } from '../src/test-runs.ts';
import { profileFiles, profileTestKind, validateProfileInventories } from '../src/test-run-integration-profiles.ts';
import { fixtureConfig, policy, RunHarness } from './helpers/test-run-fixture.ts';

const liveConfiguration = JSON.parse(readFileSync(new URL('../../conf/test-runs.json', import.meta.url), 'utf8'));
const flow = JSON.parse(readFileSync(new URL('../../conf/flow.json', import.meta.url), 'utf8'));
const recordGroup = 'limit-db-rows-read-per-query/etchly-record-body-native';
const duplicateFiles = [
  'worker/src/platform/pipeline-stage-trace.test.ts',
  'worker/src/reader-material-chat-agent-tests/context.test.ts',
];
const scenarios = [
  { group: recordGroup, explicit: true },
  { group: 'endpoint-row-budgets/etchly-write-transport-native', explicit: false },
  { group: 'endpoint-row-budgets/etchly-userhub-queue-native', explicit: false },
];

function nativeHarness() {
  const harness = new RunHarness();
  harness.config = { ...fixtureConfig(), projects: { etchly: structuredClone(liveConfiguration.projects.etchly) } };
  const profiles = harness.config.projects.etchly.profiles;
  profiles['vitest-worker'].unitFiles = [...new Set([...profiles['vitest-worker'].unitFiles!, ...duplicateFiles])];
  const unitInventory = new Set(Object.values(profiles).flatMap(profile => profile.unitFiles ?? []));
  profiles['vitest-import-legacy-native'].integrationFiles = profiles['vitest-import-legacy-native'].integrationFiles!
    .filter(file => !unitInventory.has(file));
  const workspace = harness.context.workspace;
  harness.context.projectWorkspaces = { etchly: [workspace] };
  harness.context.callerPhase = 'implement';
  harness.context.activeChanges = ['limit-db-rows-read-per-query', 'endpoint-row-budgets'];
  harness.context.integrationTests = flow.integrationTests;
  const validated = validateProfileInventories(harness.config as unknown as Record<string, unknown>, flow) as unknown as TestRunConfig;
  harness.environment.files = {};
  harness.environment.unitFiles = [];
  for (const profile of Object.values(validated.projects.etchly.profiles)) {
    const kind = profileTestKind(profile);
    for (const file of profileFiles(profile)) {
      harness.environment.files[file] = { kind: 'file', realpath: resolve(workspace, file), unit: kind === 'unit', testKind: kind };
      if (kind === 'unit') harness.environment.unitFiles.push(file);
    }
  }
  return harness;
}

for (const phase of ['implement', 'integration']) {
  for (const scenario of scenarios) {
    test(`native routing: ${phase} ${scenario.group} reaches the configured child`, async t => {
      t.mock.method(process.stderr, 'write', () => true);
      const harness = nativeHarness();
      const preset = harness.config.projects.etchly.groups[scenario.group];
      const tests = preset.files.map(file => ({ file, name: 'native scenario' }));
      harness.events = [...tests.map(test => ({ kind: 'passed' as const, test })), { kind: 'complete', expected: tests }];
      const result = await runTestRun({ project: 'etchly', phase, group: scenario.group,
        ...(scenario.explicit ? { files: preset.files } : {}) }, harness.config, policy, harness.context, harness.ports);
      assert.equal(harness.spawns.length, 1, JSON.stringify(result.diagnostics));
      assert.equal(result.profileId, preset.profileId);
      assert.equal(result.testKind, 'integration');
      assert.deepEqual(result.selection.files, preset.files);
      assert.equal(result.outcome, 'passed');
      assert.equal(result.cleanup.complete, true);
    });
  }
}

for (const duplicate of duplicateFiles) {
  for (const explicit of [false, true]) {
    test(`native routing: conflicting ${duplicate} gives an explicit configuration error (${explicit ? 'files' : 'preset'})`, async t => {
      t.mock.method(process.stderr, 'write', () => true);
      const harness = nativeHarness();
      const project = harness.config.projects.etchly;
      project.profiles['vitest-import-legacy-native'].integrationFiles!.push(duplicate);
      const preset = project.groups[recordGroup];
      const result = await runTestRun({ project: 'etchly', phase: 'implement', group: recordGroup,
        ...(explicit ? { files: preset.files } : {}) }, harness.config, policy, harness.context, harness.ports);
      assert.equal(result.errorCode, 'CONFIGURATION_INVALID');
      const diagnostic = result.diagnostics.map(entry => entry.message).join('\n');
      assert.ok(diagnostic.includes(duplicate), diagnostic);
      assert.ok(diagnostic.includes('profiles/vitest-worker'), diagnostic);
      assert.ok(diagnostic.includes('profiles/vitest-import-legacy-native'), diagnostic);
      assert.equal(harness.spawns.length, 0);
    });
  }
}
