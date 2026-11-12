import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { processStart } from '../src/hotfix-host.ts';
import type { MainReleaseIntent } from '../src/main-symlink-release.ts';
import { ProductionMainSymlinkStorage } from '../src/main-symlink-storage.ts';

async function fixture(t: test.TestContext, readerFile = 'bin/service.ts') {
  const root = await fs.realpath(await fs.mkdtemp('/tmp/raf-service-activation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const previous = join(root, 'raf-main-b');
  const next = join(root, 'raf-main-a');
  const control = join(root, 'control');
  await fs.mkdir(join(root, 'conf'));
  await fs.writeFile(join(root, 'conf/raf.json'), JSON.stringify({ service: { entryRelativePath: 'bin/service.ts' } }));
  await fs.mkdir(join(control, 'readers'), { recursive: true });
  await fs.mkdir(join(previous, 'bin'), { recursive: true });
  await fs.mkdir(next);
  const entry = join(previous, readerFile);
  await fs.writeFile(entry, "process.send('ready'); setInterval(() => {}, 1000);\n");
  const child = fork(entry, [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'exit');
    child.kill();
    await closed;
  });
  await once(child, 'message');
  const lease = join(control, 'readers/service.json');
  await fs.writeFile(lease, JSON.stringify({ root: previous, pid: child.pid, start: await processStart(child.pid!) }));
  const storage = new ProductionMainSymlinkStorage({ orchestratorRoot: root, qaHome: join(root, 'qa'), environment: {}, sandboxExecutable: 'unused' });
  const context = { control, active: 'b', roots: { a: next, b: previous }, intent: join(control, 'intent.json'), published: join(control, 'published.json') };
  Object.assign(storage, { context: async () => context });
  await fs.symlink(previous, storage.logicalPath);
  const temporary = await storage.createTemporarySymlink(next);
  const intent = { id: 'fixture', previous: { active: 'b', slots: { b: { root: previous } } }, destination: 'a', candidate: { workspace: { cwd: next } } } as MainReleaseIntent;
  const activate = async () => {
    await storage.writeIntent(intent);
    await storage.renameSymlink(temporary, storage.logicalPath);
  };
  return { storage, previous, next, temporary, lease, child, activate, context };
}

test('activation refuses before switching while the previous slot owns the service', async t => {
  const f = await fixture(t);
  await assert.rejects(f.activate(), /service.*handover/iu);
  assert.equal(await fs.realpath(f.storage.logicalPath), f.previous);
  await assert.rejects(fs.access(f.context.intent), { code: 'ENOENT' });
  assert.equal(f.child.exitCode, null, 'activation must preserve the service and its current operation');
  const closed = once(f.child, 'exit');
  f.child.kill();
  await closed;
  await f.activate();
  assert.equal(await fs.realpath(f.storage.logicalPath), f.next, 'a dead service lease must not block activation');
});

test('activation retains ordinary CLI readers without blocking the switch', async t => {
  const f = await fixture(t, 'bin/raf.ts');
  await f.activate();
  assert.equal(await fs.realpath(f.storage.logicalPath), f.next);
  assert.equal(f.child.exitCode, null);
});

test('rollback to the service slot is allowed', async t => {
  const f = await fixture(t);
  await fs.unlink(f.storage.logicalPath);
  await fs.symlink(f.next, f.storage.logicalPath);
  f.context.active = 'a';
  await f.storage.writeIntent({ id: 'rollback', previous: { active: 'a', slots: { a: { root: f.next } } }, destination: 'b', candidate: { workspace: { cwd: f.previous } } } as MainReleaseIntent);
  const rollback = await f.storage.createTemporarySymlink(f.previous);
  await f.storage.renameSymlink(rollback, f.storage.logicalPath);
  assert.equal(await fs.realpath(f.storage.logicalPath), f.previous);
});
