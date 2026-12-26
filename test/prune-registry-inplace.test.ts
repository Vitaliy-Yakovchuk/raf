import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pruneArchivedChangeTestGroups } from '../src/prune-archived-test-groups.ts';
import { commitInitialRegistry } from './registry-git-fixture.ts';

test('pruning preserves a concurrent registration and the agent’s mounted registry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'raf-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'conf'));
  const path = join(root, 'conf/test-runs.json');
  const groups = { 'archived/unit': {} };
  const registry = { projects: { raf: { groups } } };
  await writeFile(path, JSON.stringify(registry));
  const git = commitInitialRegistry(root);
  const mounted = await open(path, 'r');
  t.after(() => mounted.close());

  const lock = await open(path + '.lock', 'a');
  const added = { 'active/unit': { profileId: 'node', files: ['test/active.test.ts'] } };
  let pruning: Promise<void>;
  try {
    execFileSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'],
      { stdio: ['ignore', 'ignore', 'inherit', lock.fd] });
    pruning = pruneArchivedChangeTestGroups(root, 'archived');
    Object.assign(groups, added);
    await writeFile(path, JSON.stringify(registry));
  } finally {
    await lock.close();
  }
  await pruning;
  assert.deepEqual(JSON.parse(git('show', 'HEAD:conf/test-runs.json')).projects.raf.groups, {});
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).projects.raf.groups, added);
  assert.equal((await stat(path)).ino, (await mounted.stat()).ino);
  assert.deepEqual(JSON.parse(await mounted.readFile('utf8')).projects.raf.groups, added);
});
