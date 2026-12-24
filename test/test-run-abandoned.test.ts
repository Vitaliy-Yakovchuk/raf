import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServicePorts } from '../src/service-host.ts';
import { readMachineBootIdentity } from '../src/os-runtime.ts';
import { openStateStore, type StateStore } from '../src/state-store.ts';
import { sqliteTestRunState } from '../src/test-run-runtime.ts';
import { captureTestRunDiskScope } from '../src/test-run-disk.ts';
import { unitTestHome } from '../src/test-run-unit-state.ts';
import { observeReservedTestTree, observeTestRunOwner } from '../src/test-run-resource-process.ts';
import { darwinTestStart } from '../src/test-run-darwin-process.ts';
import { createStoredLaunchQueueEvents, storedLaunchQueueIdentity } from '../src/stored-launch-queue-events.ts';

const root = resolve('..');
const noop = () => () => {};
const group = 'abandoned/integration';

for (const reason of ['SIGKILL', 'finished', 'exited'] as const) {
  test(`service reclaims integration tree after ${reason} and permits immediate retry`, async t => {
    const workspace = mkdtempSync(join(tmpdir(), 'abandoned-'));
    const key = { project: 'raf', workspace, group };
    const home = unitTestHome(root, key);
    mkdirSync(dirname(home), { recursive: true, mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(workspace, { recursive: true, force: true }); });
    const stateDirectory = join(workspace, '.raf');
    mkdirSync(stateDirectory);
    let store!: StateStore;
    const service = await createServicePorts({ orchestratorRoot: root, homeDirectory: workspace, stateDirectory, socketPath: join(stateDirectory, 'service.sock') }, {
      now: Date.now, schedule: noop, bindStore: handle => { store = handle; }, disableLegacyResourceWait: true,
      resourceWait: { readSnapshot: async () => { throw new Error('unused'); }, isClientAlive: () => true,
        watchResources: noop, schedule: noop, loadLastGrant: () => null, saveLastGrant: noop },
    });
    t.after(() => service.shutdown());
    const file = join(workspace, 'slow.integration.test.mjs');
    writeFileSync(file, `
      import test from 'node:test';
      import { spawn } from 'node:child_process';
      import { writeFileSync, renameSync } from 'node:fs';
      test('integration', async () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
        writeFileSync('ready.tmp', JSON.stringify([process.pid, child.pid]));
        renameSync('ready.tmp', 'ready');
        await new Promise(resolve => child.on('exit', resolve));
      });
    `);
    const start = () => fork(new URL('./fixtures/abandoned-command.ts', import.meta.url), [root, workspace, home, group]);
    const watcher = watch(workspace);
    t.after(() => watcher.close());
    const ready = new Promise<void>(resolve => watcher.on('change', (_, name) => { if (name === 'ready') resolve(); }));
    const command = start();
    t.after(() => { command.kill('SIGKILL'); });
    await Promise.race([ready, once(command, 'message').then(([result]) => assert.fail(JSON.stringify(result))),
      once(command, 'exit').then(() => assert.fail('command exited before integration started'))]);
    const pids = JSON.parse(readFileSync(join(workspace, 'ready'), 'utf8'));
    const settings = JSON.parse(readFileSync(join(root, 'conf/raf.json'), 'utf8'));
    const qa = openStateStore(join(home, '.raf', settings.state.fileName));
    t.after(() => qa.close());
    const state = sqliteTestRunState(qa);
    const read = () => state.transaction(tx => tx.get(key));
    const flight = (await read())!.inFlight!;
    const { runId, ownerIdentity, processIdentity, deadlineMs } = flight;
    const tree = JSON.parse(processIdentity!);
    const members = [tree.pid, ...pids].map(pid => {
      const start = process.platform === 'darwin' ? darwinTestStart(pid)
        : readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[19];
      return { pid, identity: JSON.stringify({ pid, start, boot: tree.boot }) };
    });
    t.after(() => {
      for (const { pid, identity } of members) {
        if (observeTestRunOwner(identity) === 'alive') try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    });
    for (const member of members) assert.equal(observeTestRunOwner(member.identity), 'alive');
    const directory = flight.temporary!.temporary.path;
    const agentRunId = randomUUID();
    const { machineId } = await readMachineBootIdentity();
    const claim = { testRunId: runId, groupKey: key, deadlineMs, processIdentity, machineId, fence: randomUUID(), diskScope: captureTestRunDiskScope([directory], []) };
    store.sessionRepository.transaction(tx => {
      tx.putSession({ runId: agentRunId, addressId: 'fixture', revision: 0, state: 'running' });
      tx.putReservation({ runId, resource: 'test-run', amount: 1, testRun: { claim, ownerIdentity: ownerIdentity!, committed: true, agentRunId } });
    });
    const identity = storedLaunchQueueIdentity(store, machineId);
    createStoredLaunchQueueEvents(store, identity).queueId();
    store.eventRepository.transaction(tx => tx.saveQueue(identity, { ...tx.loadQueue(identity)!, pendingTests: [
      { testRunId: runId, groupKey: key, ownerIdentity: ownerIdentity!, processIdentity, handle: null, fence: randomUUID() },
    ] }));
    const reserved = () => store.sessionRepository.transaction(tx => tx.listReservations().some(row => row.runId === runId), 'read');
    assert.ok(Date.now() > deadlineMs || deadlineMs === Number.MAX_SAFE_INTEGER);
    await service.refresh();
    assert.equal(observeReservedTestTree(processIdentity).state, 'alive');
    assert.equal(observeTestRunOwner(ownerIdentity!), 'alive');
    assert.ok(reserved() && existsSync(directory));
    if (reason === 'SIGKILL') {
      command.kill('SIGKILL');
      await once(command, 'exit');
      assert.equal(observeTestRunOwner(ownerIdentity!), 'dead');
      assert.equal(observeReservedTestTree(processIdentity).state, 'alive');
    } else {
      store.sessionRepository.transaction(tx => tx.putSession({ ...tx.getSession(agentRunId)!, state: reason, revision: 1, ...(reason === 'finished' ? { finishedAt: new Date().toISOString() } : {}) }));
    }
    await service.refresh();
    assert.equal(observeReservedTestTree(processIdentity).state, 'dead', 'abandoned test-run-node.ts tree');
    for (const member of members) assert.equal(observeTestRunOwner(member.identity), 'dead');
    assert.equal(existsSync(directory), false);
    assert.equal(reserved(), false);
    assert.equal(store.eventRepository.transaction(tx => tx.loadQueue(identity)!.pendingTests?.length), 0);
    const recovered = (await read())!;
    assert.equal(recovered.inFlight, null);
    assert.equal(recovered.timeoutCount, 0);
    assert.equal(recovered.lastResult?.outcome, 'interrupted');
    assert.equal(recovered.lastResult?.cleanup.complete, true);
    if (reason === 'SIGKILL') assert.match(recovered.lastResult!.diagnostics[0].message, /owner loss/);
    writeFileSync(file, "import test from 'node:test'; test('retry', () => {});");
    const retry = start();
    t.after(() => { retry.kill('SIGKILL'); });
    const [result] = await once(retry, 'message');
    assert.equal(result.outcome, 'passed', JSON.stringify(result));
    assert.notEqual((await read())!.lastResult!.runId, runId);
  });
}
