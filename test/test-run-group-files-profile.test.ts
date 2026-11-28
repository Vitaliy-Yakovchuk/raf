import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planTestRun, validateTestRunConfig } from '../src/test-runs.ts';
import { files, fixtureConfig, fixtureContext, fixtureEnvironment, fixtureRequest, policy } from './helpers/test-run-fixture.ts';

function overlappingProfiles() {
  const config = fixtureConfig();
  const project = config.projects.raf;
  project.profiles = {
    vitest: {
      ...project.profiles.node, argv: ['vitest', 'run'],
      exactIds: 'vitest-test-name', resultAdapter: 'vitest-events',
    },
    node: project.profiles.node,
  };
  return config;
}

for (const selection of ['files', 'preset', 'only'] as const) {
  test(`configured group selects its node profile from overlapping inventories with ${selection}`, () => {
    const config = overlappingProfiles();
    const request = fixtureRequest({
      files: selection === 'files' ? [files[0]] : undefined,
      only: selection === 'only' ? [{ file: files[0], name: 'selected behavior' }] : undefined,
    });
    const validated = validateTestRunConfig(config, fixtureContext().agentPhases, policy, undefined, request);
    const plan = planTestRun(request, validated, fixtureContext(), fixtureEnvironment());
    assert.equal(plan.profileId, 'node');
    assert.equal(validated.projects.raf.profiles.node.resultAdapter, 'node-test-events');
    assert.equal(plan.command.executable, '/local/node');
    assert.equal(plan.command.cwd, fixtureContext().workspace);
    assert.deepEqual(plan.selection.files, selection === 'preset' ? files.slice(0, 2) : [files[0]]);
    assert.deepEqual(plan.command.argv, selection === 'only'
      ? ['--test', '--test-name-pattern=^(?:selected behavior)$', files[0]]
      : ['--test', ...plan.selection.files]);
    assert.deepEqual(Object.keys(config.projects.raf.profiles), ['vitest', 'node']);
  });
}

test('planner uses group profile even before inventory normalization', () => {
  const plan = planTestRun(fixtureRequest(), overlappingProfiles(), fixtureContext(), fixtureEnvironment());
  assert.equal(plan.profileId, 'node');
});

test('files outside the configured group profile cannot select a different runner', () => {
  const config = fixtureConfig();
  config.projects.raf.profiles.other = { ...config.projects.raf.profiles.node, unitFiles: [files[2]] };
  config.projects.raf.profiles.node.unitFiles = files.slice(0, 2);
  assert.throws(() => planTestRun(fixtureRequest({ files: [files[2]] }), config, fixtureContext(), fixtureEnvironment()), /PROFILE_AMBIGUOUS/);
});

test('ad-hoc file selection without a configured group keeps unique profile resolution', () => {
  const config = fixtureConfig();
  const request = fixtureRequest({ group: 'change/ad-hoc', files: [files[0]] });
  const validated = validateTestRunConfig(config, fixtureContext().agentPhases, policy, undefined, request);
  const plan = planTestRun(request, validated, fixtureContext(), fixtureEnvironment());
  assert.equal(plan.profileId, 'node');
  assert.deepEqual(plan.command.argv, ['--test', files[0]]);
});

test('ad-hoc overlapping inventories retain the existing configuration refusal', () => {
  const request = fixtureRequest({ group: 'change/ad-hoc', files: [files[0]] });
  assert.throws(() => validateTestRunConfig(overlappingProfiles(), fixtureContext().agentPhases, policy, undefined, request), /CONFIGURATION_INVALID/);
});

test('validation without a selection keeps the first valid inventory profile', () => {
  const config = validateTestRunConfig(overlappingProfiles(), fixtureContext().agentPhases, policy);
  assert.deepEqual(Object.keys(config.projects.raf.profiles), ['vitest']);
});
