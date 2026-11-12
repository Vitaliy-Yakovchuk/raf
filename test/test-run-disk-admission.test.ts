import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, lstatSync, rmSync, writeFileSync, unlinkSync, linkSync, symlinkSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateLaunchAdmissionInTransaction } from '../src/launch-state.ts';
import { captureTestRunDiskScope, observeTestRunDisk } from '../src/test-run-disk.ts';
import { openStateStore } from '../src/state-store.ts';
import { runtimeResourceUsage } from '../src/resource-usage-runtime.ts';
import { createTestRunResourcePort } from '../src/test-run-resource-runtime.ts';
import { testWrapperIdentity } from '../src/test-run-resource-process.ts';

test('disk admission subtracts only unused test disk and remeasures removed output', t => {
  const path = mkdtempSync('/tmp/raf-disk-admission-');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const root = lstatSync(path);
  const diskScope = { roots: [{ path, device: root.dev, inode: root.ino }], volumes: { [String(root.dev)]: 'data' }, baseline: {} };
  const output = join(path, 'output');
  writeFileSync(output, Buffer.alloc(8 * 1024 * 1024, 1));
  const allocated = lstatSync(output).blocks * 512;
  assert.ok(allocated > 0);
  const requestedDisk = 10 * 1024 ** 3;
  const reservation = { runId: 'test', resource: 'test-run', amount: 0,
    resourceBundle: { machineId: 'host', resources: { ramBytes: 0, diskBytes: { data: requestedDisk } } },
    testRun: { claim: { processIdentity: testWrapperIdentity(), diskScope }, committed: true } };
  const unusedDisk = () => {
    let unused = -1;
    evaluateLaunchAdmissionInTransaction({ listReservations: () => [reservation] as any, getSession: () => null },
      { requested: { ramBytes: 0, diskBytes: { data: 0 } }, requiredFileSystemIds: ['data'] },
      { measurement: { machineId: 'host' } as any, observedProcesses: [] }, input => {
        unused = input.unusedReservations[0].diskBytes.data;
        return {} as any;
      });
    return unused;
  };
  assert.equal(unusedDisk(), requestedDisk - allocated, 'allocated test output is already deducted from df available bytes');
  unlinkSync(output);
  assert.equal(unusedDisk(), requestedDisk, 'removed output cannot leave stale consumption credit');
});

test('disk baseline excludes preexisting and linked bytes and never credits a failed scan', t => {
  const path = mkdtempSync('/tmp/raf-disk-baseline-');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const existing = join(path, 'existing');
  writeFileSync(existing, Buffer.alloc(4096, 1));
  const scope = captureTestRunDiskScope([path, path], [{ id: 'data', paths: [path] }]);
  assert.deepEqual(observeTestRunDisk(scope), { data: 0 });
  const output = join(path, 'output');
  writeFileSync(output, Buffer.alloc(8192, 1));
  symlinkSync(output, join(path, 'symlink'));
  assert.deepEqual(observeTestRunDisk(scope), { data: lstatSync(output).blocks * 512 });
  linkSync(output, join(path, 'hardlink'));
  assert.deepEqual(observeTestRunDisk(scope), { data: 0 }, 'shared hard links have no exclusive run attribution');
  assert.deepEqual(observeTestRunDisk({ ...scope, roots: [{ ...scope.roots[0], inode: -1 }] }), {});
  rmSync(path, { recursive: true });
  assert.deepEqual(observeTestRunDisk(scope), {});
  assert.deepEqual(observeTestRunDisk(), {}, 'old reservations retain their full disk estimate');
});

test('resource port persists the pre-spawn disk baseline in the fenced claim', async t => {
  const root = mkdtempSync('/tmp/raf-disk-port-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'conf'));
  for (const name of ['flow.json', 'raf.json']) writeFileSync(join(root, 'conf', name), readFileSync(new URL(`../../conf/${name}`, import.meta.url)));
  const store = openStateStore(join(root, 'state.sqlite'));
  t.after(() => store.close());
  const output = join(root, 'output');
  mkdirSync(output);
  writeFileSync(join(output, 'before'), Buffer.alloc(4096, 1));
  const claim = { machineId: 'host', testRunId: 'disk-port', fence: 'fence',
    groupKey: { project: 'raf', workspace: root, group: 'disk-port' }, deadlineMs: Date.now() + 1000,
    processIdentity: testWrapperIdentity() };
  store.sessionRepository.transaction(tx => tx.putReservation({ runId: claim.testRunId, resource: 'test-run', amount: 0,
    resourceBundle: { machineId: 'host', resources: { ramBytes: 0, diskBytes: { data: 100000 } } },
    testRun: { claim, committed: true, ownerIdentity: testWrapperIdentity() } }));
  const usage = runtimeResourceUsage(store.startupContextDatabase, root);
  usage.tracker.prepare({ identity: { kind: 'test', id: claim.testRunId, machineId: 'host',
    bootId: JSON.parse(claim.processIdentity).boot, fence: claim.fence, root: null }, project: 'raf', agentType: null,
    testProfile: 'node', items: [], requestedEstimate: { ramBytes: 0, diskBytes: { data: 100000 }, sources: [], confHash: '' },
    requiredFileSystems: [{ id: 'data', paths: [root] }] }, true, Date.now());
  const port = createTestRunResourcePort(store, { root, workspace: root, home: root, machineId: 'host', config: {} });
  await port.beforeSpawn!(claim, [output]);
  const persisted = store.sessionRepository.transaction(tx => tx.listReservations()[0].testRun!.claim, 'read');
  assert.ok(persisted.diskScope, 'other admission clients need the baseline from shared SQLite');
  const created = join(output, 'after');
  writeFileSync(created, Buffer.alloc(8192, 1));
  assert.equal((await port.observeTree(persisted)).consumed?.diskBytes.data, lstatSync(created).blocks * 512);
});
