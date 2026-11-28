import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverTestRun } from '../src/test-run-state-recovery.ts';
import { runTestRun } from '../src/test-runs.ts';
import { group, key, originalRunId, otherRunId, unitEntryFixture } from './helpers/state-recovery-fixture.ts';

for (const deadline of [11000, null]) {
  for (const owner of ['missing', 'lost'] as const) {
    test(`hold with deadline ${deadline}, no process and ${owner} owner is abandoned and admits a new run`, async () => {
      const initial = group();
      Object.assign(initial.inFlight!, { deadlineMs: deadline });
      initial.inFlight!.processIdentity = null;
      initial.inFlight!.ownerIdentity = owner === 'missing' ? null : 'old-wrapper';
      const e = unitEntryFixture(initial);
      e.f.observation.identity = null;
      e.f.observation.tree = 'unknown';
      e.f.observation.owner = owner === 'missing' ? 'unknown' : 'lost';
      e.ports.recoverGroup = async groupKey => (await recoverTestRun({ key: groupKey, authorized: true, nowMs: 20000 }, e.f.ports)).result;
      const fresh = await runTestRun(e.request, e.config, e.policy, e.context, e.ports);
      assert.equal(fresh.runId, otherRunId);
      assert.equal(fresh.outcome, 'passed');
      assert.equal(e.spawns, 1);
      assert.deepEqual(e.f.calls.release, [originalRunId]);
      assert.equal(e.f.stored!.timeoutCount, initial.timeoutCount);
      assert.equal(e.f.stored!.inFlight, null);
    });
  }
}

for (const owner of ['alive', 'unknown'] as const) {
  test(`hold with a recorded ${owner} owner remains protected`, async () => {
    const initial = group();
    initial.inFlight!.processIdentity = null;
    const e = unitEntryFixture(initial);
    e.f.observation.identity = null;
    e.f.observation.tree = 'unknown';
    e.f.observation.owner = owner;
    await recoverTestRun({ key, authorized: true, nowMs: 20000 }, e.f.ports);
    assert.equal(e.f.stored!.inFlight!.runId, originalRunId);
    assert.deepEqual(e.f.calls.release, []);
    assert.deepEqual(e.f.calls.cleanup, []);
  });
}
