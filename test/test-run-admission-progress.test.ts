import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runResourceWaitCommand } from '../src/resource-wait-protocol.ts';
import { runSandboxTestCommand, type SandboxTestRunPorts } from '../src/sandbox-test-run.ts';
import { options, request as waitRequest } from './helpers/resource-wait-protocol-fixture.ts';
import { fixture, config, context, policy, request } from './helpers/test-run-reservations-fixture.ts';

test('resource wait reconnects after pre-ready EOF while the service epoch stays ready', async () => {
  const controller = new AbortController();
  const endpoint = { endpoint: '/fixture/service.sock', serviceEpoch: 'same-epoch' };
  let connections = 0;
  let readinessChecks = 0;
  const running = runResourceWaitCommand({ ...waitRequest(101), signal: controller.signal }, options(), {
    ensureReady: async () => { readinessChecks++; return endpoint; },
    refreshEndpoint: async () => { readinessChecks++; return endpoint; },
    watchService: async (_endpoint, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('watch stopped')), { once: true });
    }),
    connect: async () => {
      const attempt = ++connections;
      const ticket = { serviceEpoch: endpoint.serviceEpoch, requestId: `request-${attempt}` };
      const offer = { ...ticket, offerId: 'offer', deadline: 3000 };
      let ready = false;
      return {
        enqueue: async () => ticket,
        receive: async () => {
          if (attempt === 1) return { kind: 'closed' as const, reason: 'transient EOF' };
          if (!ready) return { kind: 'offer' as const, offer };
          return { kind: 'result' as const, result: { ...offer, kind: 'permit' as const, permit: { ...ticket, grantedAt: 1000 } } };
        },
        sendReady: async () => { ready = true; }, cancel: async () => {}, close: async () => {},
      };
    },
    recordDuration: () => {},
  });
  try {
    await setImmediate();
    assert.equal(connections, 2, 'EOF must not wait forever for a different service epoch');
    assert.equal(readinessChecks, 2, 'reconnect requires verified readiness');
    assert.equal((await running).kind, 'permit');
  } finally { controller.abort(); await running; }
});

test('sandbox test run streams admission reason before the queued invocation completes', async () => {
  const f = fixture();
  f.shared.setRefusal('unavailable');
  const caller = { pid: 101, startedAt: 'fixture-start' };
  const stderr: string[] = [];
  const ports: SandboxTestRunPorts & { stderr(line: string): void } = {
    caller, entrypoint: ['node', '/fixture/raf.ts'],
    control: async () => ({
      ancestors: [caller], sessions: [{ process: caller, state: 'running', assignment: {
        runId: 'fixture-run', agentId: context.agentId!, type: 'agent', phase: 'red', project: 'raf',
        workspace: context.workspace, branch: 'develop', changes: context.activeChanges,
      } }],
      workspaces: [{ project: 'raf', workspace: context.workspace, branch: 'develop' }],
      activeChanges: context.activeChanges, groups: [{ project: 'raf', workspace: context.workspace, group: request.group }],
    }),
    unitContext: async () => ({ config, context, policy, runtime: f.ports }),
    communicate: async () => { throw new Error('Unexpected communication'); },
    stderr: line => { stderr.push(line); },
  };
  const running = runSandboxTestCommand({
    command: `node /fixture/raf.ts test run --project raf --phase red --group ${request.group}`,
    cwd: context.workspace,
  }, ports);
  try {
    await f.testQueue.entered;
    assert.equal(stderr.length, 1, 'waiting diagnostics must arrive before the resource permit');
    const progress = JSON.parse(stderr[0]);
    assert.equal(progress.kind, 'launch-queue.waiting');
    assert.ok(progress.admission);
    assert.ok(progress.requestId);
  } finally {
    f.shared.setRefusal(null);
    f.testQueue.grant();
    const reply = await running;
    assert.equal(reply.code, 0);
    assert.equal(reply.stderr, '', 'streamed diagnostics must not be printed twice');
  }
});
