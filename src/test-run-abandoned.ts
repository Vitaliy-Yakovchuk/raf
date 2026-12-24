import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { readMachineBootIdentity } from './os-runtime.ts';
import type { AdmissionReservation } from './session-state.ts';
import { productionStateContext } from './state-migration-guard.ts';
import { openStateStore, type StateStore } from './state-store.ts';
import { reconcilePendingTestQueues } from './test-run-queue-runtime.ts';
import { observeReservedTestTree, observeTestRunOwner } from './test-run-resource-process.ts';
import { createTestRunResourcePort } from './test-run-resource-runtime.ts';
import { cleanupAbandonedTestRunDisk } from './test-run-reservations.ts';
import { recordAbandonedTestRun, type RecoveryStatePort } from './test-run-state-recovery.ts';
import { prepareUnitTestState, unitTestHome } from './test-run-unit-state.ts';
import type { TestRunCleanup, TestRunPorts, TestRunStatePort } from './test-runs.ts';

type ReservedTest = NonNullable<AdmissionReservation['testRun']>;
type CleanupPorts = {
  state(store: StateStore): TestRunStatePort;
  stop(pid: number): Promise<TestRunCleanup>;
  settle(processes: { pid: number; start: string }[]): Promise<void>;
  cleanupTemporary: NonNullable<TestRunPorts['cleanupTemporary']>;
};

async function ensureCommandStopped(store: StateStore, test: ReservedTest, ports: CleanupPorts): Promise<boolean> {
  const owner = observeTestRunOwner(test.ownerIdentity);
  if (owner === 'dead') return true;
  const { agentRunId, claim } = test;
  if (owner !== 'alive' || !agentRunId) return false;
  const abandoned = store.sessionRepository.transaction(tx => {
    // Only finished sessions can be pruned. The run ID was captured from a persisted session.
    const session = tx.getSession(agentRunId);
    if (session && session.state !== 'finished' && session.state !== 'exited') return false;
    const current = tx.listReservations().find(row => row.runId === claim.testRunId)?.testRun;
    return current?.claim.fence === claim.fence && current.ownerIdentity === test.ownerIdentity;
  }, 'read');
  if (!abandoned) return false;
  const command = JSON.parse(test.ownerIdentity);
  if (command.pid === process.pid || observeTestRunOwner(test.ownerIdentity) !== 'alive') return false;
  process.kill(command.pid, 'SIGKILL');
  await ports.settle([command]);
  return observeTestRunOwner(test.ownerIdentity) === 'dead';
}

async function stopTree(identity: string, ports: CleanupPorts): Promise<boolean> {
  const observe = () => observeReservedTestTree(identity, undefined, { abandonedOwner: true }).state;
  const state = observe();
  if (state !== 'alive') return state === 'dead';
  const { pid } = JSON.parse(identity);
  if (pid === process.pid) return false;
  const cleanup = await ports.stop(pid);
  return cleanup.complete && !cleanup.remainingPids.length && observe() === 'dead';
}

async function recoverGroup(root: string, test: ReservedTest, ports: CleanupPorts): Promise<boolean> {
  const { groupKey, testRunId, processIdentity } = test.claim;
  const home = unitTestHome(root, groupKey);
  const context = productionStateContext(root, import.meta.filename, home, 'cli', { HOME: home, RAF_QA_HOME: home });
  if (!existsSync(context.statePath)) return true;
  await prepareUnitTestState(context, groupKey);
  const store = openStateStore(context.statePath, { context });
  try {
    const state = ports.state(store) as RecoveryStatePort;
    const flight = await state.transaction(tx => tx.get(groupKey)?.inFlight);
    if (flight?.runId !== testRunId) return true;
    if (flight.processIdentity && flight.processIdentity !== processIdentity) return false;
    const owner = flight.ownerIdentity ?? flight.wrapperIdentity;
    if (owner && owner !== test.ownerIdentity) return false;
    if (flight.temporary) {
      if (flight.temporary.runId !== testRunId) return false;
      const result = await ports.cleanupTemporary(flight.temporary, true);
      if (result.cleanup !== 'complete') return false;
    }
    return await state.transaction(tx => {
      const current = tx.get(groupKey);
      if (current?.inFlight?.runId !== testRunId) return true;
      if (current.inFlight.processIdentity !== flight.processIdentity) return false;
      recordAbandonedTestRun(current, testRunId);
      tx.put(current);
      return true;
    });
  } finally { store.close(); }
}

export async function reclaimAbandonedTests(store: StateStore, root: string, ports: CleanupPorts, machineId?: string): Promise<void> {
  const tests = store.sessionRepository.transaction(tx => tx.listReservations().flatMap(row => row.testRun ? [row.testRun] : []), 'read');
  if (!tests.length) return;
  const machine = machineId ?? (await readMachineBootIdentity()).machineId;
  for (const test of tests) {
    const { claim } = test;
    if (claim.machineId !== machine || !claim.processIdentity) continue;
    try {
      if (!await ensureCommandStopped(store, test, ports)) continue;
      const resources = createTestRunResourcePort(store, { root, workspace: claim.groupKey.workspace, home: userInfo().homedir, machineId: machine, config: null });
      if (!await resources.current(claim)) continue;
      if (!await stopTree(claim.processIdentity, ports)) continue;
      if (!await cleanupAbandonedTestRunDisk(claim, ports.cleanupTemporary)) continue;
      if (!await recoverGroup(root, test, ports)) continue;
      await resources.release(claim);
    } catch (error) { process.emitWarning(error as Error); }
  }
  reconcilePendingTestQueues(store, machine);
}
