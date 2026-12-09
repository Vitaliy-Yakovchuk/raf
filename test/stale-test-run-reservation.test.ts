import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateLaunchAdmissionInTransaction } from '../src/launch-state.ts';
import { evaluateResourceAdmission } from '../src/resource-admission.ts';
import type { AdmissionReservation } from '../src/session-state.ts';
import { openStateStore } from '../src/state-store.ts';
import { reconcileTestRunResources } from '../src/test-run-reservations.ts';
import { captureTestRunDiskScope } from '../src/test-run-disk.ts';
import { testWrapperIdentity } from '../src/test-run-resource-process.ts';
import { createTestRunResourcePort } from '../src/test-run-resource-runtime.ts';
import { createTestRunPorts } from '../src/test-run-runtime.ts';
import { config, context, fixture, policy } from './helpers/test-run-reservations-fixture.ts';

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

test('foreign committed reservation with a dead wrapper and dead bound tree is released with its private directory', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'raf-stale-bound-'));
  const store = openStateStore(join(home, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const resources = createTestRunResourcePort(store, { root, workspace: context.workspace, home, machineId: measurement.machineId, config: {} });
  const runtime = createTestRunPorts({ ...config, temporaryArtifacts: { root: home, minimumNestedSocketPathBytes: 1 } }, {
    mode: 'qa', orchestratorRoot: root, codeRoot: root, homeDirectory: home, statePath: join(home, 'state.sqlite'),
    tmpRoot: join(home, 'tmp'), tmuxSocketPath: join(home, 'socket'),
  }, () => store, {}, { flow: '{}', testRuns: '{}', projects: '{}' });
  const deadOwner = JSON.stringify({ ...owner, start: owner.start + '-old' });
  const deadTree = JSON.stringify({ ...owner, pid: 2_147_483_646 });
  const foreignGroup = {
    project: 'dash', workspace: '/qa/dash-workspace', group: 'fix-dash-worker-red-base-2026-12-04/temporary-evidence',
  };
  const rows = [
    reservation('9883ebe4', deadOwner, deadTree),
    reservation('reused-tree-pid', deadOwner, deadOwner),
    reservation('live-wrapper', liveOwner, deadTree),
    reservation('unknown-wrapper', 'unknown', deadTree),
    reservation('live-tree', deadOwner, liveOwner),
    reservation('unknown-tree', deadOwner, 'unknown'),
  ];
  const privatePaths = new Map<string, string>();
  const callerContext = { ...context, operationalHome: join(home, 'operational-home') };
  for (const row of rows) {
    const temporary = await runtime.prepareTemporary!(row.runId, callerContext, async () => {});
    const path = temporary.temporary.path;
    privatePaths.set(row.runId, path);
    row.testRun!.claim.groupKey = foreignGroup;
    row.testRun!.claim.diskScope = captureTestRunDiskScope([path], [{ id: 'data', paths: [home] }]);
  }
  store.sessionRepository.transaction(tx => { for (const row of rows) tx.putReservation(row); });
  const { ports } = fixture();
  const result = await reconcileTestRunResources(callerContext, policy, {
    ...ports, machineId: measurement.machineId, resources, cleanupTemporary: runtime.cleanupTemporary,
    recoverGroup: async () => { assert.fail('Foreign group state belongs to another workspace'); },
  });
  const released = ['9883ebe4', 'reused-tree-pid'];
  assert.deepEqual(result.released.map(claim => claim.testRunId).sort(), released);
  const remaining = store.sessionRepository.transaction(tx => tx.listReservations(), 'read');
  assert.deepEqual(remaining.map(row => row.runId).sort(), ['live-tree', 'live-wrapper', 'unknown-tree', 'unknown-wrapper']);
  for (const [runId, path] of privatePaths) assert.equal(existsSync(path), !released.includes(runId), runId);
});
