import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverCheckedMessage, unsentComposerReason } from '../src/message-delivery.ts';
import { settleCommandState, settleResultNotices } from '../src/reminder-cli.ts';
import { tryWaitLease } from '../src/resource-wait-identity.ts';
import { createTestRunQueuePort } from '../src/test-run-queue-runtime.ts';
import { fixture as testRun } from './helpers/test-run-reservations-fixture.ts';
import { commandFixture, type CommandFixture } from './reminder-fixture.ts';

const settings = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8'))
  .runnerProtocols.find((protocol: { runner: string }) => protocol.runner === 'codex');

function backlog(f: CommandFixture, address: string, count: number) {
  const recipient = f.session(address);
  f.store.sessionRepository.transaction(tx => {
    for (let index = 0; index < count; index++) {
      const id = `${address}-worker-${index}`;
      tx.putSession({
        runId: id, addressId: id, revision: 1, state: 'finished', finishedAt: new Date(f.now()).toISOString(),
        notify: { addressId: address, runId: recipient.runId },
        result: { status: 'succeeded', response: id, proof: {} },
        launchContext: {
          assignment: { root: f.root, changes: [], baselineArchives: [] },
          briefPath: join(f.root, id + '.txt'), reportPath: join(f.root, id + '.json'),
          selection: { runner: 'codex', model: 'fixture', effort: 'high', reason: 'fixture' },
        },
      });
    }
  });
}

test('test run starts past 50 pending reports with an occupied main composer and an external lock', async t => {
  const f = await commandFixture(t);
  backlog(f, 'main', 50);
  const notices = () => f.store.resultNotices.list();
  const expected = notices().map(row => row.text).sort();
  assert.equal(expected.length, 50);
  const lock = join(f.root, 'composer.lock');
  const holder = spawn('python3', ['-c', `import fcntl,sys
with open(sys.argv[1], 'w') as file:
    fcntl.flock(file, fcntl.LOCK_EX)
    print('locked', flush=True)
    sys.stdin.read()`, lock]);
  const exited = once(holder, 'exit');
  const received: string[] = [];
  let input = 'unsent draft';
  let waits = 0;
  let captures = 0;
  const settle = async () => {
    await settleCommandState({
      ...f.ports(), deliveryReady: async () => true,
      deliver: async request => {
        const receipt = await deliverCheckedMessage({
          ...request, settings, verify: async () => true, now: Date.now,
          acquire: () => tryWaitLease(lock),
          capture: async () => {
            captures++;
            return `Received ${received.length}\n• Working (1s • esc to interrupt)\n› ${input || 'Ask Codex to do anything'}\n`;
          },
          paste: async text => { received.push(text); }, enter: async () => assert.fail('unexpected Enter'),
          delay: async () => { waits++; throw new Error('test run waited for the composer'); },
        }, request.text);
        return receipt.accepted ? { accepted: true, receiptId: request.text } : { accepted: false, reason: receipt.reason! };
      },
    });
  };
  try {
    await once(holder.stdout, 'data');
    const run = testRun();
    run.ports.queue = createTestRunQueuePort(f.store, { root: f.root, workspace: f.root, home: f.root, machineId: 'fixture', settle });
    const result = await run.run();
    assert.equal(result.outcome, 'passed', result.diagnostics?.[0]?.message);
    assert.equal(run.spawned.length, 1);
    assert.equal(waits, 0, 'a sweep must not wait on a composer lease');
    assert.equal(captures, 0);
    assert.equal(notices().filter(row => row.state === 'pending').length, 50);
    assert.equal(notices().reduce((sum, row) => sum + row.attempts, 0), 2, 'one try each at claim and release');
  } finally {
    holder.stdin.end();
    await exited;
  }

  await settle();
  assert.equal(captures, 1);
  assert.ok(notices().some(row => row.lastError === unsentComposerReason));
  assert.deepEqual(received, []);
  input = '';
  await settle();
  await settle();
  assert.deepEqual(received.sort(), expected);
  assert.ok(notices().every(row => row.state === 'delivered'));
});

for (const reason of [unsentComposerReason, 'Recipient has no recognized empty agent composer']) {
  test(`only the blocked recipient is skipped for this sweep: ${reason}`, async t => {
    const f = await commandFixture(t);
    backlog(f, 'main', 50);
    backlog(f, 'other', 1);
    await settleResultNotices({
      store: f.store, now: f.now, deliveryReady: async () => true,
      deliver: async request => request.to === 'main'
        ? { accepted: false, reason: 'Message delivery failed: ' + reason }
        : { accepted: true, receiptId: 'other' },
    }, 'sweep');
    const notices = f.store.resultNotices.list();
    assert.equal(notices.find(row => row.recipient === 'other')?.state, 'delivered');
    assert.equal(notices.filter(row => row.recipient === 'main' && row.attempts === 0 && row.state === 'pending').length, 49);
  });
}

test('direct message still waits for the lease and preserves the draft', async () => {
  let waits = 0;
  let released = false;
  const receipt = await deliverCheckedMessage({
    settings, verify: async () => true, now: Date.now,
    acquire: async () => waits ? { release: async () => { released = true; } } : null,
    capture: async () => '• Working (1s • esc to interrupt)\n› unsent draft\n',
    paste: async () => assert.fail('unexpected paste'), enter: async () => assert.fail('unexpected Enter'),
    delay: async () => { waits++; },
  }, 'direct');
  assert.equal(waits, 1);
  assert.equal(released, true);
  assert.deepEqual(receipt, { accepted: false, reason: unsentComposerReason });
});
