import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { activateHotfix, verifyHotfixCandidate } from '../src/hotfix-activation.ts';
import { mainRoute } from '../src/hotfix-host.ts';
import { fixture, timeoutMs } from './hotfix-fixture.ts';

test('activating the second verified hotfix removes superseded run directories', { timeout: timeoutMs }, async t => {
  const f = await fixture(t, true);
  await f.startMain();
  const first = await f.verified('superseded');
  const second = await f.verified('published');
  const { control } = await mainRoute(f.host);
  const snapshots = join(control, 'snapshots');
  const storeSnapshot = join(snapshots, 'store-run');
  const registrySnapshot = join(snapshots, 'registry-run');
  for (const directory of [join(snapshots, first.workspace.runId), storeSnapshot, registrySnapshot]) {
    await fs.mkdir(directory, { recursive: true });
  }
  const storePath = join(control, 'main-store.json');
  const store = JSON.parse(await fs.readFile(storePath, 'utf8'));
  await fs.writeFile(storePath, JSON.stringify({ ...store, snapshot: { root: storeSnapshot } }));
  await fs.writeFile(join(control, 'registry.json'), JSON.stringify({ retained: [{ snapshot: { root: registrySnapshot } }] }));

  assert.equal((await activateHotfix(f.host, second)).status, 'activated');
  assert.deepEqual(await fs.readdir(join(control, 'verification')), [second.workspace.runId]);
  assert.deepEqual((await fs.readdir(snapshots)).sort(), ['registry-run', 'store-run']);
  await fs.access(second.evidencePath);
});

test('a refused hotfix verification removes its run and preserves published evidence', { timeout: timeoutMs }, async t => {
  const f = await fixture(t, true);
  await f.startMain();
  const published = await f.verified('published');
  assert.equal((await activateHotfix(f.host, published)).status, 'activated');
  const { workspace } = await f.candidate('refused');
  const { control } = await mainRoute(f.host);
  const snapshot = join(control, 'snapshots', workspace.runId);
  await fs.mkdir(snapshot, { recursive: true });

  await assert.rejects(verifyHotfixCandidate(f.host, {
    workspace,
    regression: { executable: process.execPath, args: ['-e', 'process.exit(29)'] },
    mainAddress: 'main',
    message: 'hotfix-refused',
  }), /regression failed/u);

  assert.deepEqual(await fs.readdir(join(control, 'verification')), [published.workspace.runId]);
  await fs.access(published.evidencePath);
  await assert.rejects(fs.access(snapshot), { code: 'ENOENT' });
});
