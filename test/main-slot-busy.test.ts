import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ProductionMainSymlinkStorage } from '../src/main-symlink-storage.ts';
import { locked, processStart } from '../src/hotfix-host.ts';
import type { VerifiedHotfix } from '../src/hotfix-activation.ts';

async function fixture(t: import('node:test').TestContext) {
  const root = await fs.realpath(await fs.mkdtemp('/tmp/main-slot-busy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of ['conf', 'raf-main-a/.git', 'raf-main-b/.git', 'raf-develop/.git', 'candidate']) await fs.mkdir(join(root, name), { recursive: true });
  await fs.symlink('raf-main-a', join(root, 'raf-main'));
  await fs.writeFile(join(root, 'conf/projects.json'), JSON.stringify({ projects: { raf: {
    path: 'raf-main', branchPaths: { main: 'raf-main', develop: 'raf-develop' }, mainCopies: ['raf-main-a', 'raf-main-b'],
  } } }));
  const control = join(root, 'raf-develop/.git/raf-hotfix');
  await fs.mkdir(join(control, 'readers'), { recursive: true });
  await fs.writeFile(join(root, 'raf-main-b/marker'), 'retained reader bytes');
  const storage = new ProductionMainSymlinkStorage({ orchestratorRoot: root, qaHome: join(root, 'qa'), environment: {}, sandboxExecutable: 'codex' });
  const candidate = { snapshot: { root: join(root, 'candidate') }, files: [], workspace: { cwd: join(root, 'candidate') }, commit: 'candidate' } as unknown as VerifiedHotfix;
  return { root, control, storage, candidate };
}

test('busy inactive slot identifies live reader and refuses without modifying the slot or lease', async t => {
  const f = await fixture(t);
  const name = 'retained-agent.json';
  const reader = { root: join(f.root, 'raf-main-b'), pid: process.pid, start: await processStart(process.pid) };
  const path = join(f.control, 'readers', name);
  await fs.writeFile(path, JSON.stringify(reader));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.storage.prepareVerified(f.candidate, 'b'), (error: any) => {
      assert.match(error.message, /inactive main slot busy/i);
      assert.equal(error.code, 'MAIN_SLOT_BUSY');
      assert.equal(error.details.destination, 'b');
      assert.deepEqual(error.details.readers, [{ lease: name, ...reader }]);
      assert.match(error.message, new RegExp(String(process.pid)));
      assert.match(error.message, /retained-agent.json/);
      assert.match(error.message, /wait.*reader/i);
      return true;
    });
  }
  assert.equal(await fs.readFile(path, 'utf8'), JSON.stringify(reader));
  assert.equal(await fs.readFile(join(f.root, 'raf-main-b/marker'), 'utf8'), 'retained reader bytes');
  assert.equal(await fs.readlink(join(f.root, 'raf-main')), 'raf-main-a');
});

test('pending switch refusal identifies the recovery intent instead of reporting unspecified busy slot', async t => {
  const f = await fixture(t);
  const intentPath = join(f.control, 'main-symlink-intent.json');
  const intent = {
    id: 'interrupted-switch', destination: 'b',
    previous: { active: 'a', slots: { a: { root: join(f.root, 'raf-main-a') }, b: { root: join(f.root, 'raf-main-b') } } },
    candidate: { workspace: { cwd: join(f.root, 'raf-main-b') } },
  };
  await fs.writeFile(intentPath, JSON.stringify(intent));
  await assert.rejects(f.storage.prepareVerified(f.candidate, 'b'), (error: any) => {
    assert.match(error.message, /inactive main slot busy|recovery required/i);
    assert.equal(error.code, 'MAIN_PUBLICATION_RECOVERY_REQUIRED');
    assert.equal(error.details.intentPath, intentPath);
    assert.equal(error.details.intentId, 'interrupted-switch');
    assert.match(error.message, /recover/i);
    return true;
  });
  assert.equal(await fs.readFile(intentPath, 'utf8'), JSON.stringify(intent));
  assert.equal(await fs.readFile(join(f.root, 'raf-main-b/marker'), 'utf8'), 'retained reader bytes');
});

test('stale lease with reused PID does not block the inactive slot', async t => {
  const f = await fixture(t);
  const lease = { root: join(f.root, 'raf-main-b'), pid: process.pid, start: 'previous-process-identity' };
  const path = join(f.control, 'readers', 'stale.json');
  await fs.writeFile(path, JSON.stringify(lease));
  const state = await f.storage.inspect();
  assert.deepEqual(state.readers.b, []);
  assert.equal(state.handoverComplete, true);
  assert.equal(state.activationComplete, true);
  assert.equal(await fs.readFile(path, 'utf8'), JSON.stringify(lease));
});

test('publication preparation admits launch readers and serializes other publishers with fresh control state', async t => {
  const f = await fixture(t);
  const host = { orchestratorRoot: f.root, qaHome: join(f.root, 'qa'), environment: {}, sandboxExecutable: 'codex' };
  await fs.writeFile(join(f.root, 'conf/flow.json'), JSON.stringify({ unitTests: { timeoutMs: 1200000 } }));
  await fs.writeFile(join(f.root, 'conf/raf.json'), JSON.stringify({ runnerProtocols: {} }));
  await fs.rm(f.control, { recursive: true });
  const prepared = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const first = f.storage.withPreparationLock(async () => {
    prepared.resolve();
    await finish.promise;
  });
  try {
    await Promise.race([prepared.promise, first]);
    await locked(host, async () => {
      assert.equal((await fs.stat(join(f.control, 'activation.lock'))).isDirectory(), true);
    });
    let secondEntered = false;
    const second = f.storage.withPublicationLock(async () => { secondEntered = true; });
    await locked(host, async () => { assert.equal(secondEntered, false); });
    finish.resolve();
    await Promise.all([first, second]);
    assert.equal(secondEntered, true);
    await assert.rejects(fs.stat(join(f.control, 'activation.lock')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(join(f.control, 'raf-writer.lock')), { code: 'ENOENT' });
  } finally {
    finish.resolve();
    await first.catch(() => {});
  }
});
