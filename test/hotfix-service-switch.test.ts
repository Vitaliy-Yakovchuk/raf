import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { ProductionMainSymlinkStorage } from '../src/main-symlink-storage.ts';
import { processStart } from '../src/hotfix-host.ts';

const execute = promisify(execFile);

test('publication retains a live old service reader until handover after switch', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'raf-service-switch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const a = join(root, 'a'), b = join(root, 'b'), control = join(root, 'control');
  await fs.mkdir(join(control, 'readers'), { recursive: true });
  await fs.mkdir(join(root, 'conf'));
  await fs.writeFile(join(root, 'conf/raf.json'), JSON.stringify({ service: { entryRelativePath: relative(a, process.execPath) } }));
  const lease = { root: a, pid: process.pid, start: await processStart(process.pid), kind: 'service' };
  const leasePath = join(control, 'readers/service.json');
  await fs.writeFile(leasePath, JSON.stringify(lease));
  const storage = new ProductionMainSymlinkStorage({ orchestratorRoot: root, qaHome: join(root, 'qa'), environment: {}, sandboxExecutable: 'codex' });
  const intentPath = join(control, 'intent.json');
  t.mock.method(storage as any, 'context', async () => ({ roots: { a, b }, active: 'a', control, intent: intentPath, published: join(control, 'published.json') }));
  const intent = { id: 'switch', previous: { active: 'a', slots: { a: { root: a }, b: { root: b } } }, destination: 'b', candidate: { workspace: { cwd: b } } };
  await storage.writeIntent(intent as any);
  assert.deepEqual(JSON.parse(await fs.readFile(intentPath, 'utf8')), intent);
  assert.deepEqual(JSON.parse(await fs.readFile(leasePath, 'utf8')), lease);
});

for (const failure of ['', 'activate', 'stop', 'start', 'ps']) {
  test(`main activation script switches then restarts service in live HOME (${failure || 'success'})`, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'raf-activation-script-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const log = join(root, 'calls.jsonl');
    const fakeNode = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
let operation = 'attach';
if (args[0]?.endsWith('verify-candidate.mjs')) operation = 'verify';
if (args[0]?.endsWith('activate-hotfix.ts')) operation = 'activate';
if (args[1] === 'service') operation = args[2];
if (args[1] === 'agent') operation = 'ps';
appendFileSync(process.env.CALL_LOG, JSON.stringify({ operation, home: process.env.HOME, qa: process.env.RAF_QA_HOME }) + '\\n');
if (operation === process.env.FAIL_OPERATION) process.exit(7);
if (operation === 'verify') console.log('/tmp/verified.json');
`;
    await fs.writeFile(join(root, 'node'), fakeNode, { mode: 0o755 });
    await fs.writeFile(join(root, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.mkdir(join(root, 'raf-hotfix'));
    const original = await fs.readFile(new URL('../evidence/hotfix-1.1.24/activate.sh', import.meta.url), 'utf8');
    const script = join(root, 'activate.sh');
    assert.match(original, /^raf_root=\/srv\/dev\/work\/orchestrator$/m);
    await fs.writeFile(script, original
      .replace(/^raf_root=\/srv\/dev\/work\/orchestrator$/m, 'raf_root="$FIXTURE_ROOT"')
      .replace('mktemp -d /tmp/', 'mktemp -d "$FIXTURE_ROOT"/'));
    const env = { ...process.env, PATH: root + ':' + process.env.PATH, HOME: join(root, 'live-home'), CALL_LOG: log, FAIL_OPERATION: failure, FIXTURE_ROOT: root };
    delete env.RAF_QA_HOME;
    const result = await execute('bash', [script], { env }).then(
      value => ({ ...value, code: 0 }), error => ({ ...error, code: error.code }),
    );
    const calls = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    t.after(() => fs.rm(calls[0].qa, { recursive: true, force: true }));
    const order = ['attach', 'verify', 'activate', 'stop', 'start', 'ps'];
    const expected = failure ? order.slice(0, order.indexOf(failure) + 1) : order;
    assert.deepEqual(calls.map(call => call.operation), expected);
    assert.equal(result.code, failure ? 7 : 0);
    for (const call of calls.slice(0, 3)) {
      assert.equal(call.home, call.qa);
      assert.notEqual(call.home, env.HOME);
    }
    for (const call of calls.slice(3)) {
      assert.equal(call.home, env.HOME);
      assert.equal(call.qa, undefined);
    }
  });
}
