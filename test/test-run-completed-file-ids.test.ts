import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTestRun } from '../src/test-runs.ts';
import { alpha, beta, fixtureGroup, fixtureRequest, RunHarness, policy } from './helpers/test-run-fixture.ts';

const renamed = { ...alpha, name: 'previous name' };

test('retires a renamed test from a completed Vitest file when another file fails setup', async () => {
  const harness = new RunHarness();
  harness.state.seed(fixtureGroup({ knownRed: [renamed, beta] }));
  harness.events = [
    { kind: 'discovered', test: alpha },
    { kind: 'passed', test: alpha },
    { kind: 'file-setup-failed' },
    { kind: 'expected', test: alpha },
    { kind: 'complete', expectedCount: 1, adapter: 'vitest-events' },
  ];
  harness.exit.exitCode = 1;

  const result = await runTestRun(fixtureRequest({ phase: 'hotfix' }), harness.config, policy, harness.context, harness.ports);

  assert.equal(result.outcome, 'setup-failed');
  assert.deepEqual(result.removed, [renamed]);
  assert.deepEqual(result.removalReasons, [{ test: renamed, reason: 'not-collected' }]);
  assert.deepEqual(result.knownRed, [beta]);
  assert.deepEqual(harness.state.get()?.knownRed, [beta]);
});

test('retains a missing ID when the selected Vitest file has unexecuted tests', async () => {
  const harness = new RunHarness();
  harness.state.seed(fixtureGroup({ knownRed: [renamed] }));
  const unexecuted = { ...alpha, name: 'another current test' };
  harness.events = [
    { kind: 'passed', test: alpha },
    { kind: 'complete', expected: [alpha, unexecuted], adapter: 'vitest-events' },
  ];

  const result = await runTestRun(fixtureRequest({ phase: 'hotfix' }), harness.config, policy, harness.context, harness.ports);

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.knownRed, [renamed]);
  assert.deepEqual(result.unexecuted, [unexecuted]);
});

test('retains IDs absent from a Vitest name-filtered inventory', async () => {
  const harness = new RunHarness();
  harness.state.seed(fixtureGroup({ knownRed: [renamed] }));
  const complete = { kind: 'complete', expectedCount: 1, adapter: 'vitest-events', nameFiltered: true } as const;
  harness.events = [
    { kind: 'passed', test: alpha },
    { kind: 'expected', test: alpha },
    complete,
  ];

  const result = await runTestRun(fixtureRequest({ phase: 'hotfix' }), harness.config, policy, harness.context, harness.ports);

  assert.deepEqual(result.passed, [alpha]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.knownRed, [renamed]);
});
