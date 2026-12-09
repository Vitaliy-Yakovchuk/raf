import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateLaunchAdmissionInTransaction } from '../src/launch-state.ts';
import { evaluateResourceAdmission } from '../src/resource-admission.ts';
import type { AdmissionReservation } from '../src/session-state.ts';
import { openStateStore } from '../src/state-store.ts';
import { reconcileTestRunResources } from '../src/test-run-reservations.ts';
import { testWrapperIdentity } from '../src/test-run-resource-process.ts';
import { createTestRunResourcePort } from '../src/test-run-resource-runtime.ts';
import { context, fixture, policy } from './helpers/test-run-reservations-fixture.ts';

const GiB = 1024 ** 3;
const liveOwner = testWrapperIdentity();
const owner = JSON.parse(liveOwner);
const measurement = {
  machineId: 'fixture-machine', loadAverage1m: 0, availableCores: 8,
  totalRamBytes: 32 * GiB, availableRamBytes: 24 * GiB, memoryPressure: 'normal' as const,
  fileSystems: [{ id: 'data', totalBytes: 180 * GiB, availableBytes: 44 * GiB }],
};

function reservation(runId: string, ownerIdentity: string, processIdentity: string | null = null): AdmissionReservation {
  return {
    runId, resource: 'test-run', amount: 2 * GiB,
    resourceBundle: { machineId: measurement.machineId, resources: { ramBytes: 2 * GiB, diskBytes: { data: 10 * GiB } } },
    testRun: { ownerIdentity, committed: true, spawning: true, claim: {
      machineId: measurement.machineId, testRunId: runId, fence: 'old-fence',
      groupKey: { project: 'raf', workspace: context.workspace, group: 'old-group' }, deadlineMs: 1, processIdentity,
    } },
  };
}

for (const [scenario, ownerIdentity] of [
  ['owner PID is absent on the current boot', JSON.stringify({ ...owner, pid: 2_147_483_647 })],
  ['owner PID has a different start on the current boot', JSON.stringify({ ...owner, start: owner.start + '-old' })],
] as const) {
  test(`unbound spawning reservation stops charging RAM and disk when ${scenario}`, () => {
    const request = { requested: { ramBytes: 2 * GiB, diskBytes: { data: 20 * GiB } }, requiredFileSystemIds: ['data'] };
    const measured = { measurement, observedProcesses: [] };
    const baseline = evaluateLaunchAdmissionInTransaction({
      listReservations: () => [], getSession: () => undefined,
    }, request, measured, evaluateResourceAdmission);
    const result = evaluateLaunchAdmissionInTransaction({
      listReservations: () => [reservation('orphan', ownerIdentity)], getSession: () => undefined,
    }, request, measured, evaluateResourceAdmission);
    assert.deepEqual(result.remaining, baseline.remaining);
  });

  test(`reconciliation deletes only the abandoned spawning reservation when ${scenario}`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'raf-stale-test-reservation-'));
    const store = openStateStore(join(home, 'state.sqlite'));
    t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
    const abandoned = reservation('orphan', ownerIdentity);
    const live = reservation('live', liveOwner);
    const unknown = reservation('unknown', 'unknown');
    const bound = reservation('bound', ownerIdentity, liveOwner);
    store.sessionRepository.transaction(tx => {
      for (const row of [abandoned, live, unknown, bound]) tx.putReservation(row);
    });
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const resources = createTestRunResourcePort(store, { root, workspace: context.workspace, home, machineId: measurement.machineId, config: {} });
    const { ports } = fixture();
    const resourcePorts = { ...ports, machineId: measurement.machineId, resources };
    const assertReleased = async (reconciliationContext: typeof context, reconciliationPorts: typeof resourcePorts) => {
      const result = await reconcileTestRunResources(reconciliationContext, policy, reconciliationPorts);
      assert.deepEqual(result.released.map(claim => claim.testRunId), ['orphan']);
      const remaining = store.sessionRepository.transaction(tx => tx.listReservations(), 'read');
      assert.deepEqual(remaining.map(row => row.runId).sort(), ['bound', 'live', 'unknown']);
    };
    await assertReleased(context, resourcePorts);
    store.sessionRepository.transaction(tx => tx.putReservation(abandoned));
    await assertReleased({ ...context, workspace: '/qa/another-workspace' }, { ...resourcePorts, recoverGroup: async () => null });
  });
}
