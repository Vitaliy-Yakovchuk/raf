import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runGitFreeCommand } from '../src/git.ts';
import { pruneArchivedChangeTestGroups, pruneArchivedTestGroups } from '../src/prune-archived-test-groups.ts';
import { prepareAgentTemporaryDirectory } from '../src/run-temporary-storage.ts';
import type { SessionRecord } from '../src/session-state.ts';
import { startupContextRuntimeFiles } from '../src/startup-context-runtime.ts';

async function temporaryRoot(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'raf-leftovers-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('agent close retries removal and warns about a persistent ENOTEMPTY without blocking run cleanup', async t => {
  const root = await temporaryRoot(t);
  const orchestrator = join(root, 'orchestrator');
  const run = join(root, 'run');
  await fs.mkdir(run);
  const directory = await prepareAgentTemporaryDirectory(orchestrator, run);
  const session = {
    runId: 'run', addressId: 'worker',
    launchContext: { briefPath: join(run, 'brief.txt'), reportPath: join(run, 'worker.json') },
  } as SessionRecord;
  const warning = t.mock.method(process, 'emitWarning', () => {});
  const remove = fs.rm;
  const removal = t.mock.method(fs, 'rm', async (path, options) => {
    if (path === directory) throw Object.assign(new Error('still busy'), { code: 'ENOTEMPTY' });
    await remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    await startupContextRuntimeFiles(root, root, orchestrator).removeRunDirectory(session);
  } finally {
    removal.mock.restore();
    syncBuiltinESMExports();
  }
  const options = removal.mock.calls.find(call => call.arguments[0] === directory)?.arguments[1];
  assert.ok(options?.recursive && options.maxRetries > 0);
  assert.ok(warning.mock.calls.some(call => String(call.arguments[0]).includes(directory)));
  await assert.rejects(fs.stat(run), { code: 'ENOENT' });
});

test('Git-free archive leaves the registry intact until the worker commits only archived groups', async t => {
  const root = await temporaryRoot(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const archive = join(root, 'openspec', 'changes', 'archive', '2026-12-26-fix-old');
  await fs.mkdir(archive, { recursive: true });
  await fs.writeFile(join(archive, 'tasks.md'), '- [x] 1.1 Done\n');
  await fs.mkdir(join(root, 'conf'));
  const path = join(root, 'conf', 'test-runs.json');
  const group = { profileId: 'node', files: ['test/unit.test.ts'] };
  const profiles = { node: { unitFiles: group.files } };
  const registry = (groups: Record<string, typeof group>) => ({ projects: { raf: { profiles, groups } } });
  const groups = { 'fix-old/unit': group, 'fix-other/unit': group };
  await fs.writeFile(path, JSON.stringify(registry(groups)));
  git('init', '-q');
  git('add', '--', 'conf/test-runs.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'registry', '--only', '--', 'conf/test-runs.json');
  const original = JSON.stringify(registry({ ...groups, 'fix-local/unit': group }));
  await fs.writeFile(path, original);

  await runGitFreeCommand('agent close', () => pruneArchivedChangeTestGroups(root, 'fix-old'));
  assert.equal(await fs.readFile(path, 'utf8'), original);

  await pruneArchivedTestGroups(root);
  assert.deepEqual(JSON.parse(git('show', 'HEAD:conf/test-runs.json')), registry({ 'fix-other/unit': group }));
  assert.deepEqual(JSON.parse(await fs.readFile(path, 'utf8')), registry({ 'fix-other/unit': group, 'fix-local/unit': group }));
  assert.equal(git('diff', '--cached', '--name-only'), '');
});
