import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateLaunchAdmissionInTransaction } from '../src/launch-state.ts';
import { evaluateResourceAdmission } from '../src/resource-admission.ts';
import { testWrapperIdentity } from '../src/test-run-resource-process.ts';
import { createResourceWaitProtocol } from '../src/resource-wait-protocol.ts';
import { options, ProtocolEnvironment, request } from './helpers/resource-wait-protocol-fixture.ts';

const GiB = 1024 ** 3;
const deadIdentity = JSON.stringify({ pid: 1, start: 'old-start', boot: 'previous-machine-boot' });
const liveIdentity = testWrapperIdentity();
const measurement = { machineId: 'fixture-machine', loadAverage1m: 0, availableCores: 8,
  totalRamBytes: 32 * GiB, availableRamBytes: 24 * GiB, memoryPressure: 'normal' as const,
  fileSystems: [{ id: 'data', totalBytes: 180 * GiB, availableBytes: 44 * GiB }] };

function admission(ownerIdentity: string, processIdentity: string | null, spawning = false) {
  return evaluateLaunchAdmissionInTransaction({
    listReservations: () => [{ runId: 'orphan', resource: 'test-run', amount: 2 * GiB,
      resourceBundle: { machineId: 'fixture-machine', resources: { ramBytes: 2 * GiB, diskBytes: { data: 10 * GiB } } },
      testRun: { ownerIdentity, committed: true, spawning,
        claim: { machineId: 'fixture-machine', testRunId: 'orphan', fence: 'old-fence',
          groupKey: { project: 'raf', workspace: '/fixture', group: 'old-group' }, deadlineMs: 1, processIdentity } } }],
    getSession: () => undefined,
  }, { requested: { ramBytes: 2 * GiB, diskBytes: { data: 20 * GiB } }, requiredFileSystemIds: ['data'] },
  { measurement, observedProcesses: [] }, evaluateResourceAdmission);
}

for (const [name, owner, child, spawning, allowed] of [
  ['dead owner before spawn', deadIdentity, null, false, true],
  ['verified dead child tree', deadIdentity, deadIdentity, false, true],
  ['live owner before spawn', liveIdentity, null, false, false],
  ['unknown owner before spawn', 'unknown', null, false, false],
  ['unfinished spawn handoff with a live owner', liveIdentity, null, true, false],
  ['unfinished spawn handoff with an unknown owner', 'unknown', null, true, false],
  ['live child after owner death', deadIdentity, liveIdentity, false, false],
  ['unknown child after owner death', deadIdentity, 'unknown', false, false],
] as const) {
  test(`queued admission handles ${name} without releasing unverified capacity`, () => {
    const result = admission(owner, child, spawning);
    assert.equal(result.allowed.normal, allowed);
    assert.equal(result.remaining!.diskBytes.data, (allowed ? 24 : 14) * GiB);
  });
}

test('host tick admits a live queued request after an unspawned test owner dies', async () => {
  const env = new ProtocolEnvironment();
  let owner = liveIdentity;
  env.ports.evaluateSnapshot = () => {
    const result = admission(owner, null);
    return { status: result.level, reason: result.reasons.join('; ') };
  };
  const queue = createResourceWaitProtocol(options(), env.ports);
  await queue.start(env.ownerEpoch);
  queue.enqueue({ ...request(101), workload: 'test' });
  await queue.pump();
  assert.equal(env.offers.length, 0);
  assert.equal(env.waiting.at(-1)!.frame.admission.status, 'HOTFIX_ONLY');
  owner = deadIdentity;
  await env.clock.advanceTo(options().hostTickIntervalMs);
  assert.equal(env.offers.length, 1, 'existing request must progress without resubmission or epoch reset');
  await queue.stop('test complete');
});
