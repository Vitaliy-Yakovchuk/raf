import assert from 'node:assert/strict';
import test from 'node:test';
import { runCliEntry } from '../src/cli-output.ts';
import type { ExecutionDelivery } from '../src/cli-output.ts';

test('test run wrapper prints a long-wait hint before awaiting the result and preserves delivery', async () => {
  const writes: { fd: string; text: string }[] = [];
  let finish!: (result: ExecutionDelivery) => void;
  const pending = new Promise<ExecutionDelivery>(resolve => { finish = resolve; });
  let started = false;
  const running = runCliEntry(() => { started = true; return pending; }, {
    writeStdout: async chunk => { writes.push({ fd: 'stdout', text: String(chunk) }); },
    writeStderr: async chunk => { writes.push({ fd: 'stderr', text: String(chunk) }); },
  }, ['test', 'run', '--project', 'raf']);
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.equal(started, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].fd, 'stderr');
    assert.match(writes[0].text, /wait.*write_stdin/);
    assert.match(writes[0].text, /yield_time_ms.*>=\s*600000/);
    assert.ok(writes[0].text.endsWith('\n'));
    assert.equal(writes[0].text.trim().split('\n').length, 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(writes.length, 1);
  } finally {
    finish({ exitCode: 0, stdout: '{"outcome":"passed"}', stderr: 'RAF test run result: /unit/result.json' });
    assert.equal(await running, 0);
  }
  assert.deepEqual(writes.slice(1), [
    { fd: 'stdout', text: '{"outcome":"passed"}\n' },
    { fd: 'stderr', text: 'RAF test run result: /unit/result.json\n' },
  ]);
});

test('other CLI commands keep their existing output without a test wait hint', async () => {
  for (const argv of [[], ['agent', 'ps'], ['test', 'help']]) {
    const writes: string[] = [];
    const code = await runCliEntry(async () => ({ exitCode: 0, stdout: '{}', stderr: '' }), {
      writeStdout: async chunk => { writes.push(String(chunk)); },
      writeStderr: async chunk => { writes.push(String(chunk)); },
    }, argv);
    assert.equal(code, 0);
    assert.deepEqual(writes, ['{}\n']);
  }
});
