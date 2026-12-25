import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeConfiguration } from '../src/app-runtime.ts';
import { readMachineBootIdentity } from '../src/os-runtime.ts';
import { createProductionServices, startReservedRunner } from '../src/production-runtime.ts';
import { openStateStore, type StateStore } from '../src/state-store.ts';
import { listTaskReservations, startTaskReservations, type TaskReservationDependencies, type TaskReservationSet } from '../src/task-reservations.ts';

async function fixture(store: StateStore) {
  const boot = await readMachineBootIdentity();
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  const processFor = (runId: string, pid: number, runner: string) => ({
    pid, startedAt, runner, runnerSessionId: runId, tmuxSession: runId,
    evidence: { ...boot, runId, command: runner + '-' + pid },
  });
  const handoff = (runId: string, wrapperPid: number) => {
    const owner = { runId, addressId: runId, fence: 'original-' + runId };
    const set: TaskReservationSet = { boot, stage: 'handoff', lease: { owner, revision: 1 },
      starter: processFor(runId, process.ppid, 'raf'), wrapper: processFor(runId, wrapperPid, 'raf'),
      tasks: [{ key: { project: 'raf', changeId: runId, taskId: '1.1' }, changeInstance: runId, fingerprint: 'task' }] };
    store.taskReservationRepository.transaction(tx => {
      tx.putSession({ runId, addressId: runId, state: 'reserved', revision: 1 });
      tx.putTaskReservation(set);
    });
    return { lease: set.lease, agent: processFor(runId, process.pid + 10, 'codex') };
  };
  const dependencies: TaskReservationDependencies = {
    store, currentBoot: async () => boot, newFence: () => 'unused', resolveTasks: async () => [],
    observe: async identity => ({ state: 'alive', observedAt: new Date().toISOString(), identity }),
  };
  return { dependencies, handoff, startedAt };
}

test('reconciliation sees a live handoff added after the process snapshot in the same second', async t => {
  const store = openStateStore(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'gate-'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'projects.json'), JSON.stringify({ projects: { raf: {} } }));
  const { dependencies, handoff, startedAt } = await fixture(store);
  handoff('earlier', process.ppid);
  const stamp = new Date(startedAt).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, '$1 $3 $2 $5 $4');
  let scans = 0;
  let probes = 0;
  let added: ReturnType<typeof handoff> | undefined;
  const services = await createProductionServices(store, { catalog: { commands: [] } } as unknown as RuntimeConfiguration, {
    orchestratorRoot: root, confRoot: root, artifactPath: root, statePath: root, tmpRoot: root,
    mode: 'test', commandStartedAtMs: Date.now(), resolveCaller: async () => undefined,
  }, { execute: async command => {
    assert.equal(command.executable, 'ps');
    if (command.args.includes('-axo')) {
      scans++;
      const stdout = `${process.ppid} 1 ${stamp} raf-${process.ppid}\n`;
      added = handoff('new', process.pid);
      return { exitCode: 0, stdout, stderr: '' };
    }
    assert.equal(command.args[command.args.indexOf('-p') + 1], String(process.pid));
    probes++;
    return { exitCode: 0, stdout: `${process.pid} ${stamp} raf-${process.pid}\n`, stderr: '' };
  } });
  await services.control.ps();
  assert.ok(added);
  assert.equal(store.sessionRepository.transaction(tx => tx.getSession('new')?.state), 'reserved');
  assert.ok(await startTaskReservations(dependencies, added));
  assert.equal(scans, 1);
  assert.equal(probes, 1);
});

test('parallel and repeated starts of the same handoff share one running revision', async t => {
  const store = openStateStore(':memory:');
  t.after(() => store.close());
  const { dependencies, handoff } = await fixture(store);
  const request = handoff('same', process.pid);
  const start = () => startTaskReservations(dependencies, request);
  const [first, second] = await Promise.all([start(), start()]);
  assert.ok(first);
  assert.deepEqual(second, first);
  assert.deepEqual(await start(), first);
  assert.deepEqual(await startTaskReservations(dependencies, { ...request, lease: first }), first);
  assert.equal(listTaskReservations(store)[0].lease.revision, 2);
  assert.equal(await startTaskReservations(dependencies, { ...request, agent: { ...request.agent, pid: process.pid + 11 } }), null);
  store.taskReservationRepository.transaction(tx => tx.deleteTaskReservation('same'));
  assert.equal(await start(), null);
});

test('a replaced fence during the probe cannot start the runner', async t => {
  const store = openStateStore(':memory:');
  t.after(() => store.close());
  const { dependencies, handoff } = await fixture(store);
  const request = handoff('lost', process.pid);
  const pending = startTaskReservations(dependencies, request);
  store.taskReservationRepository.transaction(tx => {
    const set = tx.listTaskReservations()[0];
    tx.putTaskReservation({ ...set, lease: { ...set.lease, owner: { ...set.lease.owner, fence: 'replacement' } } });
  });
  assert.equal(await pending, null);
  assert.equal(listTaskReservations(store)[0].stage, 'handoff');
});

test('gate commits a pending session exactly once and rechecks ownership even after success', async t => {
  const store = openStateStore(':memory:');
  t.after(() => store.close());
  const { dependencies, handoff } = await fixture(store);
  const { lease, agent } = handoff('gate', process.pid);
  const gate = () => startReservedRunner(dependencies, lease, agent, { transitionMs: 1000, pollMs: 10 });
  const [first, second] = await Promise.all([gate(), gate()]);
  assert.deepEqual(first, second);
  assert.deepEqual(await gate(), first);
  const session = store.sessionRepository.transaction(tx => tx.getSession('gate'));
  assert.equal(session?.revision, 2);
  assert.deepEqual(session?.process, agent);
  store.taskReservationRepository.transaction(tx => tx.deleteTaskReservation('gate'));
  await assert.rejects(gate, /startTaskReservations.*reservation=missing.*session=running/);
});

test('gate cannot commit a reserved session if ownership disappears after the running transition', async t => {
  const store = openStateStore(':memory:');
  t.after(() => store.close());
  const { dependencies, handoff } = await fixture(store);
  const request = handoff('interrupted', process.pid);
  assert.ok(await startTaskReservations(dependencies, request));
  const pending = startReservedRunner(dependencies, request.lease, request.agent, { transitionMs: 1000, pollMs: 10 });
  store.taskReservationRepository.transaction(tx => tx.deleteTaskReservation('interrupted'));
  await assert.rejects(pending, /commitStarted reservation check.*reservation=missing.*session=reserved/);
  assert.equal(store.sessionRepository.transaction(tx => tx.getSession('interrupted')?.state), 'reserved');
});

test('gate distinguishes a conflicting session from a changed reservation fence', async t => {
  const store = openStateStore(':memory:');
  t.after(() => store.close());
  const { dependencies, handoff } = await fixture(store);
  const { lease, agent } = handoff('conflict', process.pid);
  const gate = () => startReservedRunner(dependencies, lease, agent, { transitionMs: 1000, pollMs: 10 });
  const other = { ...agent, pid: agent.pid + 1 };
  store.sessionRepository.transaction(tx => tx.putSession({ ...tx.getSession('conflict')!, state: 'running', process: other }));
  await assert.rejects(gate, /commitStarted.*reservation=running.*revision=2.*session=running.*process=changed/);
  assert.deepEqual(store.sessionRepository.transaction(tx => tx.getSession('conflict')?.process), other);
  store.taskReservationRepository.transaction(tx => {
    const set = tx.listTaskReservations()[0];
    tx.putTaskReservation({ ...set, lease: { ...set.lease, owner: { ...set.lease.owner, fence: 'other' } } });
  });
  await assert.rejects(gate, /startTaskReservations.*reservation=running.*fence=changed/);
});
