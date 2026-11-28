import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fixture, git } from './hotfix-fixture.ts';
import { activateHotfix, recoverHotfixActivation } from '../src/hotfix-activation.ts';
import { createProductionMainSymlinkStorage } from '../src/main-symlink-storage.ts';

test('machine-local main stays untracked through activation and recovery without changing foreign staging', async t => {
  const f = await fixture(t, true);
  await f.startMain();
  const storage = createProductionMainSymlinkStorage(f.host);
  const g = (...args: string[]) => git(f.root, f.environment, ...args);
  await fs.writeFile(join(f.root, '.gitignore'), '/raf-main\n');
  g('rm', '--cached', '--force', '--', 'raf-main');
  g('add', '.gitignore');
  g('commit', '-m', 'Keep the active main slot local');
  await fs.writeFile(join(f.root, 'foreign.txt'), 'staged foreign bytes\n');
  g('add', 'foreign.txt');
  await fs.writeFile(join(f.root, 'foreign.txt'), 'unstaged foreign bytes\n');
  const foreign = () => g('ls-files', '--stage').split('\n').filter(row => !/\t(?:raf-main-[ab]|\.gitmodules)$/.test(row));
  const before = foreign();
  const head = g('rev-parse', 'HEAD');
  const initialTarget = await fs.readlink(storage.logicalPath);
  const candidate = await f.verified('machine-local');
  const assertLocal = async () => {
    assert.equal(g('ls-files', '--stage', '--', 'raf-main'), '', 'activation must not stage the machine-local symlink');
    assert.deepEqual(foreign(), before);
    assert.equal(g('rev-parse', 'HEAD'), head, 'activation must not commit in Orchestrator');
    assert.equal(await fs.readFile(join(f.root, 'foreign.txt'), 'utf8'), 'unstaged foreign bytes\n');
  };

  await assert.rejects(activateHotfix(f.host, candidate, { checkpoint: async phase => {
    if (phase === 'after-intent') throw new Error('interrupt-before-switch');
  } }), /interrupt-before-switch/);
  assert.equal((await recoverHotfixActivation(f.host)).status, 'recovered');
  assert.equal(await fs.readlink(storage.logicalPath), initialTarget);
  await assertLocal();

  await assert.rejects(activateHotfix(f.host, candidate, { checkpoint: async phase => {
    if (phase === 'after-index') throw new Error('interrupt-after-publication');
  } }), /interrupt-after-publication/);
  assert.notEqual(await fs.readlink(storage.logicalPath), initialTarget);
  await assertLocal();
  assert.equal((await recoverHotfixActivation(f.host)).status, 'recovered');
  assert.equal((await recoverHotfixActivation(f.host)).status, 'idle');
  assert.equal((await activateHotfix(f.host, candidate)).status, 'already-active');
  await assertLocal();
  const next = await f.verified('machine-local-next');
  assert.equal((await activateHotfix(f.host, next)).status, 'activated');
  assert.equal(await fs.readlink(storage.logicalPath), initialTarget);
  await assertLocal();
});
