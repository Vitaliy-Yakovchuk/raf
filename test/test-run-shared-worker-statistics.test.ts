import assert from 'node:assert/strict';
import test from 'node:test';
import { TestRunDiagnostics } from '../src/test-run-diagnostics.ts';
import { classifyVitestResult } from '../src/test-run-etchly.ts';
import type { VitestLifecycleEvent } from '../src/test-run-etchly.ts';

const limits = { maxEntries: 8, maxMessageBytes: 4096, maxStackFrames: 4, maxStackBytes: 4096,
  maxTotalBytes: 16384, maxStderrBytes: 8192, redactionPatterns: [] };
const paths = { workspace: '/workspace', qaHome: '/qa', fixtureRoots: [] };
const id = { file: 'app/behavior.test.ts', name: 'passes' };
const statistics = 'shared worker: startup=7566 ms; leases=0; setup max=0 ms; teardown max=0 ms';
const events: VitestLifecycleEvent[] = [{ kind: 'collected', tests: [id] }, { kind: 'passed', test: id }, { kind: 'finished' }];

test('shared worker statistics leave a successful lifecycle passed without failure diagnostics', () => {
  const result = classifyVitestResult(events, { exitCode: 0, signal: null,
    stderr: statistics + '\n' + statistics.replace('7566', '1386') + '\r\n' }, 'app', limits, paths);
  assert.equal(result.outcome, 'passed');
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.failureKinds, []);
  assert.deepEqual(result.passed, [id]);
  assert.deepEqual(result.knownRed, []);
  assert.deepEqual(result.unexecuted, []);
  assert.deepEqual(result.unknown, []);
});

test('shared worker statistics do not hide other stderr diagnostics', () => {
  const result = classifyVitestResult(events, { exitCode: 0, signal: null,
    stderr: statistics + '\nError: worker failed\n' }, 'app', limits, paths);
  assert.equal(result.outcome, 'passed');
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].kind, 'runner');
  assert.equal(result.diagnostics[0].message, 'Error: worker failed\n');
});

for (const variant of ['nonzero', 'signal', 'missing-protocol', 'assertion'] as const) {
  test(`shared worker statistics preserve ${variant} failure classification`, () => {
    let lifecycle = events;
    if (variant === 'missing-protocol') lifecycle = [];
    if (variant === 'assertion') lifecycle = [
      { kind: 'collected', tests: [id] },
      { kind: 'failed', test: id, origin: 'test-body', error: new Error('product failure') },
      { kind: 'finished' },
    ];
    const result = classifyVitestResult(lifecycle, { exitCode: variant === 'nonzero' || variant === 'assertion' ? 1 : 0,
      signal: variant === 'signal' ? 'SIGTERM' : null, stderr: statistics + '\n' }, 'app', limits, paths);
    assert.equal(result.outcome, variant === 'assertion' ? 'assertions-failed' : 'setup-failed');
    assert.deepEqual(result.knownRed, variant === 'assertion' ? [id] : []);
  });
}

test('statistics filtering preserves raw stderr for evidence and unknown worker messages', () => {
  const collector = new TestRunDiagnostics(limits, paths);
  const stderr = statistics + '\nshared worker: startup failed\n';
  for (const byte of Buffer.from(stderr)) collector.stderrChunk(Uint8Array.of(byte));
  collector.childExit({ exitCode: 0, signal: null, validProtocol: true });
  assert.equal(collector.stderrText(), stderr);
  const attachment = collector.attach({ runId: 'test', outcome: 'passed', failureKinds: [], knownRed: [], unexecuted: [],
    unknown: [], timeoutCount: 0, timedOut: false, cleanup: null, evidence: [] }, {} as any);
  assert.equal(attachment.diagnostics[0].message, 'shared worker: startup failed\n');
});
