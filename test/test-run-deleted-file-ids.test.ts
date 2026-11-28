import assert from 'node:assert/strict';
import test from 'node:test';
import { runTestRun } from '../src/test-runs.ts';
import { alpha, beta, fixtureGroup, fixtureRequest, policy, RunHarness } from './helpers/test-run-fixture.ts';

for (const ledger of ['knownRed', 'unexecuted'] as const) {
  test(`full Vitest file selection retires deleted ${ledger} IDs without passing them`, async () => {
    const harness = new RunHarness();
    const deleted = [alpha, beta].map(id => ({ ...id, name: `deleted ${id.name}` }));
    harness.state.seed(fixtureGroup({ timeoutCount: 1, [ledger]: deleted }));
    harness.events = [
      { kind: 'discovered', test: alpha }, { kind: 'passed', test: alpha },
      { kind: 'discovered', test: beta }, { kind: 'passed', test: beta },
      { kind: 'expected', test: alpha }, { kind: 'expected', test: beta },
      { kind: 'complete', expectedCount: 2, adapter: 'vitest-events' },
    ];
    const result = await runTestRun(fixtureRequest({ phase: 'hotfix' }), harness.config, policy, harness.context, harness.ports);
    assert.deepEqual(result.removed, deleted);
    assert.deepEqual(result.passed, [alpha, beta]);
    assert.deepEqual(result.knownRed, []);
    assert.deepEqual(result.unexecuted, []);
    assert.equal(result.groupState, 'complete');
    assert.equal(result.outcome, 'passed');
    assert.equal(result.timeoutCount, 1);
    assert.deepEqual(harness.state.get()?.[ledger], []);
  });
}
