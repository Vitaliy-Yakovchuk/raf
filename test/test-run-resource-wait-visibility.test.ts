import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createResourceWaitProtocol } from '../src/resource-wait-protocol.ts';
import { deferred, identity, options, ProtocolEnvironment, request } from './helpers/resource-wait-protocol-fixture.ts';

test('a blocked waiting-status socket cannot stall the other queued test runs', async () => {
  const env = new ProtocolEnvironment();
  env.admission = { status: 'NO_RESOURCES', reason: 'insufficient disk after reservations' };
  const blocked = deferred<void>();
  const sendWaiting = env.ports.sendWaiting!;
  env.ports.sendWaiting = async (connectionId, frame) => {
    await sendWaiting(connectionId, frame);
    if (connectionId === 'connection-101') await blocked.promise;
  };
  const queue = createResourceWaitProtocol(options(), env.ports);
  await queue.start(env.ownerEpoch);
  const tickets = [101, 102, 103, 104, 105].map(pid => queue.enqueue({ ...request(pid), workload: 'test' }));
  const pumping = queue.pump();
  try {
    await setImmediate();
    assert.equal(new Set(env.waiting.map(row => row.connectionId)).size, 5, 'each test must receive the shortage before any permit');
    env.admission = { status: 'ANY_RUN', reason: 'disk available' };
    env.clock.monotonic += options().hostTickIntervalMs;
    void queue.pump();
    await setImmediate();
    const offer = env.offers.find(row => row.offer.requestId === tickets[0].requestId)?.offer;
    assert.ok(offer, 'diagnostic backpressure must not hold the resource pump');
    assert.equal(await queue.ready(offer, identity(101)), 'issued');
  } finally {
    blocked.resolve();
    await pumping;
    await queue.stop('test complete');
  }
});

test('unchanged shortage does not fill client sockets on every host tick', async () => {
  const env = new ProtocolEnvironment();
  env.admission = { status: 'NO_RESOURCES', reason: 'insufficient disk after reservations' };
  const queue = createResourceWaitProtocol(options(), env.ports);
  await queue.start(env.ownerEpoch);
  queue.enqueue({ ...request(101), workload: 'test' });
  try {
    await queue.pump();
    await queue.pump();
    await queue.pump();
    assert.equal(env.waiting.length, 1, 'publish admission changes, without repeatedly buffering identical status');
    env.admission = { status: 'HOTFIX_ONLY', reason: 'normal disk floor not met' };
    env.clock.monotonic += options().hostTickIntervalMs;
    await queue.pump();
    assert.equal(env.waiting.length, 2, 'changed shortage must reach the waiting client');
  } finally { await queue.stop('test complete'); }
});

test('waiting status names the queue head and its requested resource estimate', async () => {
  const env = new ProtocolEnvironment();
  env.admission = { status: 'NO_RESOURCES', reason: 'insufficient disk after reservations' };
  const queue = createResourceWaitProtocol(options(), env.ports);
  await queue.start(env.ownerEpoch);
  const requested = { ramBytes: 1024 ** 3, diskBytes: { dev: 2 * 1024 ** 3 } };
  const head = queue.enqueue({ ...request(101), workload: 'test', requested });
  queue.enqueue({ ...request(102), workload: 'test' });
  try {
    await queue.pump();
    const reason = env.waiting.find(row => row.connectionId === 'connection-102')?.frame.admission.reason;
    assert.ok(reason?.includes('insufficient disk after reservations'));
    assert.ok(reason.includes(head.requestId), 'identify the request ahead of this client');
    assert.match(reason, /"pid":101/);
    assert.ok(reason.includes(JSON.stringify(requested)), 'show the head resource estimate rather than inventing a completion time');
  } finally { await queue.stop('test complete'); }
});
