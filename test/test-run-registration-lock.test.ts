import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runGitFreeCommand } from '../src/git.ts';
import { pruneArchivedChangeTestGroups } from '../src/prune-archived-test-groups.ts';

test('registration between prune read and write survives, while archived groups are removed', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'raf-registration-lock-'));
  const config = join(root, 'conf', 'test-runs.json');
  const marker = join(root, 'lock-state');
  const entries = join(root, 'entries.json');
  await fs.mkdir(join(root, 'conf'));
  await fs.mkdir(join(root, 'openspec', 'changes', 'active'), { recursive: true });
  await fs.writeFile(config, JSON.stringify({ projects: { raf: {
    profiles: { node: { unitFiles: ['old.test.ts'] } },
    groups: {
      'archived/unit': { profileId: 'node', files: ['old.test.ts'] },
      'active/unit': { profileId: 'node', files: ['old.test.ts'] },
    },
  } } }));
  const addedGroup = { profileId: 'node', files: ['new.test.ts'] };
  await fs.writeFile(entries, JSON.stringify({
    profiles: { node: { unitFiles: ['new.test.ts'] } },
    groups: { 'new-change/unit': addedGroup },
  }));
  await fs.writeFile(join(root, 'sitecustomize.py'), `import fcntl,os
original_flock = fcntl.flock
def observed_flock(file, operation):
    try:
        original_flock(file, operation | fcntl.LOCK_NB)
        state = 'acquired'
    except BlockingIOError:
        state = 'blocked'
    with open(os.environ['LOCK_MARKER'], 'w') as marker:
        marker.write(state)
    if state == 'blocked':
        original_flock(file, operation)
fcntl.flock = observed_flock
`);
  const readFile = fs.readFile;
  let registration: Promise<void> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (child && child.exitCode === null) child.kill();
    await registration?.catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  });
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
    const contents = await readFile(...args);
    if (args[0] !== config || registration) return contents;
    child = spawn('python3', [fileURLToPath(new URL('../scripts/register-test-runs.py', import.meta.url)),
      '--config', config, '--project', 'raf', '--entries', entries], {
      env: { ...process.env, PYTHONPATH: root, LOCK_MARKER: marker },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', data => { stderr += data; });
    registration = new Promise<void>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('close', code => code === 0 ? resolve() : reject(new Error(`Registrar exited ${code}: ${stderr}`)));
    });
    let state = '';
    while (!state) {
      state = await readFile(marker, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      if (!state) await Promise.race([setTimeout(5), registration.then(() => { throw new Error('Registrar did not attempt flock'); })]);
    }
    if (state === 'acquired') await registration;
    return contents;
  });
  syncBuiltinESMExports();
  await runGitFreeCommand('test', () => pruneArchivedChangeTestGroups(root, 'archived'));
  await registration;
  assert.ok(registration, 'the registrar ran after prune read the configuration');
  const project = JSON.parse(await readFile(config, 'utf8')).projects.raf;
  assert.deepEqual(project.groups['new-change/unit'], addedGroup);
  assert.deepEqual(project.profiles.node.unitFiles, ['old.test.ts', 'new.test.ts']);
  assert.equal(project.groups['archived/unit'], undefined);
  assert.ok(project.groups['active/unit']);
});
