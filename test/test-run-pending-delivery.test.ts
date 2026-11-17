import assert from 'node:assert/strict';
import test from 'node:test';
import { runTestRun } from '../src/test-runs.ts';
import { recoverTestRun } from '../src/test-run-state-recovery.ts';
import { group, result, originalRunId, unitEntryFixture } from './helpers/state-recovery-fixture.ts';

for (const delivery of ['saved', 'failed'] as const) {
  test(`dead tree with incomplete cleanup and a different pending request: delivery ${delivery}`, async () => {
    const original = result({ outcome: 'setup-failed', cleanup: { complete: false, remainingPids: [2773293] } });
    const initial = group({ lastResult: original,
      delivery: { runId: originalRunId, pending: true, returned: false, forwardedToMain: false, receiptId: null } });
    const h = unitEntryFixture(initial);
    const delivered: unknown[] = [];
    h.f.ports.returnResult = async recovered => {
      if (delivery === 'failed') throw new Error('Cannot persist recovered result');
      delivered.push(structuredClone(recovered));
      return { returned: true };
    };
    h.ports.recoverGroup = async key => (await recoverTestRun({ key, authorized: true, nowMs: 12000 }, h.f.ports)).result;
    const next = await runTestRun(h.request, h.config, h.policy, h.context, h.ports);
    assert.equal(h.f.calls.cleanup.length, 1);
    assert.equal(h.f.calls.release.length, 1);
    if (delivery === 'failed') {
      assert.equal(next.errorCode, 'GROUP_IN_FLIGHT');
      assert.equal(h.spawns, 0);
      assert.equal(h.f.stored?.delivery?.pending, true);
      assert.equal(h.f.stored?.lastResult?.runId, originalRunId);
      return;
    }
    assert.equal(next.errorCode, undefined, JSON.stringify(next.diagnostics));
    assert.equal(h.spawns, 1);
    assert.equal(next.outcome, 'passed');
    assert.equal(next.timeoutCount, initial.timeoutCount);
    assert.deepEqual(delivered, [{ ...original, cleanup: { complete: true, remainingPids: [] }, groupState: 'idle', nextAction: 'retry' }]);
  });
}

test('a live owner keeps the group fenced and never delivers its result as recovered', async () => {
  const h = unitEntryFixture(group());
  h.f.observation.owner = 'alive';
  h.f.observation.tree = 'alive';
  h.ports.recoverGroup = async key => (await recoverTestRun({ key, authorized: true, nowMs: 12000 }, h.f.ports)).result;
  const next = await runTestRun(h.request, h.config, h.policy, h.context, h.ports);
  assert.equal(next.errorCode, 'GROUP_IN_FLIGHT');
  assert.equal(h.spawns, 0);
  assert.equal(h.f.calls.cleanup.length, 0);
  assert.equal(h.f.calls.returned.length, 0);
});
