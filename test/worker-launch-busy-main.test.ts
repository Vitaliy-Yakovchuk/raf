import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentQueueState } from '../src/agent-queue-state.ts';
import { executeCommand } from '../src/os-runtime.ts';
import { observeWaitIdentity, tryWaitLease } from '../src/resource-wait-identity.ts';
import { prepareWorkerLaunches } from './launch-live-state-fixture.ts';
import { eventually, fixture, type ProductionFixture } from './production-fixture.ts';

async function busyMain(f: ProductionFixture) {
  const inbox = join(f.root, 'inbox');
  const runner = join(f.root, 'codex');
  await writeFile(inbox, '');
  await writeFile(runner, String.raw`
    const { appendFileSync } = require('node:fs');
    let input = 'unsent draft', count = 0;
    function draw() {
      process.stdout.write('\x1b[2J\x1b[HReceived ' + count + '\r\n› ' + (input || 'Ask Codex to do anything') + '\r\n');
    }
    process.stdin.setRawMode(true);
    process.stdout.write('\x1b[?2004h');
    process.on('SIGUSR2', () => { input = ''; draw(); });
    process.stdin.on('data', data => {
      input += data.toString();
      if (input.endsWith('\x1b[201~\r')) {
        const message = input.replace(/^\x1b\[200~/, '').slice(0, -7).replaceAll('\r', '\n');
        appendFileSync(process.argv[2], JSON.stringify(message) + '\n');
        count++;
        input = '';
      }
      draw();
    });
    draw();
  `);
  const tmux = (...args: string[]) => execFileSync(f.realTmuxPath, ['-S', f.socket, ...args], { encoding: 'utf8' }).trim();
  const [pane, pidText] = tmux('new-session', '-dP', '-F', '#{pane_id} #{pane_pid}', '-s', 'main', process.execPath, runner, inbox).split(' ');
  const pid = Number(pidText);
  const screen = () => tmux('capture-pane', '-p', '-t', pane);
  await eventually(screen, text => text.includes('› unsent draft'), 'main draft');
  const ps = (field: string) => execFileSync('ps', ['-ww', '-p', pidText, '-o', field + '='], { encoding: 'utf8' }).trim();
  const identity = { pid, startedAt: new Date(ps('lstart')).toISOString(), runner: 'main', runnerSessionId: pane,
    tmuxSession: 'main', evidence: { command: ps('command'), tmuxSocket: f.socket, tmuxPane: pane } };
  f.store.sessionRepository.transaction(tx => {
    tx.putSession({ runId: 'main-run', addressId: 'main', revision: 1, state: 'running', process: identity });
    for (const id of ['alpha', 'beta']) {
      tx.putSession({ runId: id, addressId: id, revision: 1, state: 'finished', finishedAt: new Date().toISOString(),
        result: { status: 'succeeded', response: id, proof: {} },
        launchContext: { assignment: f.assignment, briefPath: join(f.root, id + '.txt'), reportPath: join(f.root, id + '.json'),
          selection: { runner: 'codex', model: 'fixture', effort: 'high', reason: 'fixture' } } });
    }
  });
  const locks = join(f.tmpRoot, 'message-locks');
  await mkdir(locks, { recursive: true });
  const lease = await tryWaitLease(join(locks, createHash('sha256').update(f.socket + '\0' + pane).digest('hex')));
  assert.ok(lease);
  return { screen, lease, inbox, clear: async () => {
    process.kill(pid, 'SIGUSR2');
    await eventually(screen, text => text.includes('› Ask Codex'), 'main cleared its own draft');
  } };
}

function markQueuedLaunches(f: ProductionFixture) {
  const queue = createAgentQueueState(f.store);
  const queued = new Set<string>();
  return () => queue.transaction(tx => {
    for (const entry of queue.list()) {
      const session = tx.getSession(entry.record.owner.runId);
      if (session?.state !== 'reserved' || !session.launchContext?.agentQueue || queued.has(session.runId)) continue;
      if (!entry.record.eventHandle) {
        queue.save({ ...entry, phase: 'waiting' });
        queue.save({ ...entry, phase: 'rechecking' });
        queue.save({ ...entry, phase: 'starting' });
        tx.putSession({ ...session, launchContext: { ...session.launchContext, agentQueue: entry.record } });
      }
      assert.ok(entry.record.eventHandle);
      queued.add(session.runId);
    }
    return queued.size;
  });
}

test('two workers reach readiness while main holds a draft and queued reports drain exactly once', async t => {
  const f = await fixture(t, { productionQa: true, tasks: 2 });
  await copyFile(new URL('../../conf/raf-constants.json', import.meta.url), join(f.confRoot, 'raf-constants.json'));
  const { main, environment, launch } = await prepareWorkerLaunches(f);
  const recipient = await busyMain(f);
  const notices = () => f.store.resultNotices.list();
  const initial = notices();
  assert.equal(initial.length, 2);
  let done = false;
  const launches = Promise.all([launch('worker-a', '2.1'), launch('worker-b', '2.2')]);
  launches.then(() => { done = true; }, () => { done = true; });
  const firstClaim = () => f.store.startupContextDatabase.prepare(
    "SELECT target, pid, claimed_at FROM delivery_claims WHERE target LIKE 'result:%' LIMIT 1"
  ).get();
  let claimed;
  try {
    const queued = await eventually(markQueuedLaunches(f), count => count === 2 || done, 'two reserved queue entries');
    assert.equal(queued, 2, 'both workers must take the queue readiness path');
    claimed = await eventually(firstClaim, row => !!row || done, 'worker readiness or premature claim');
  } finally {
    await recipient.lease.release();
  }
  const workers = await launches;
  const service = JSON.parse(await readFile(join(f.home, '.raf', 'service.json'), 'utf8'));
  assert.equal((await observeWaitIdentity(service.identity)).state, 'alive', 'workers started the fixture service');
  t.after(async () => {
    assert.equal((await observeWaitIdentity(service.identity)).state, 'dead', 'fixture service exited');
  });
  for (const worker of workers) assert.ok(worker.timeline.some(row => row.stage === 'handshake-received'));
  if (claimed) {
    const worker = workers.find(w => w.timeline.some(row => row.stage === 'worker-start' && row.pid === claimed.pid));
    const handshake = worker?.timeline.find(row => row.stage === 'handshake-start');
    assert.fail(`Busy main: ${handshake ? 'worker' : 'CLI'} pid=${claimed.pid} claimed ${claimed.target} at ${claimed.claimed_at}, handshake=${handshake?.at}`);
  }
  assert.deepEqual(notices(), initial);
  assert.match(recipient.screen(), /› unsent draft/);
  assert.equal(await readFile(recipient.inbox, 'utf8'), '');
  await recipient.clear();
  const settle = async () => {
    const result = await executeCommand({ executable: process.execPath, args: [join(main, 'bin/raf.ts'), 'agent', 'ps'], cwd: f.cwd, environment });
    assert.equal(result.exitCode, 0, result.stderr);
  };
  await Promise.all([settle(), settle()]);
  await settle();
  for (const row of notices()) {
    assert.equal(row.state, 'delivered', row.lastError ?? row.id);
    assert.equal(row.attempts, 1);
  }
  const received = (await readFile(recipient.inbox, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(received.sort(), initial.map(row => '[raf] ' + row.text).sort());
});
