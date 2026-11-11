import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { sealHotfixSnapshot } from '../src/hotfix-activation.ts';
import { fixture, timeoutMs } from './hotfix-fixture.ts';

test('activation script returns the busy reader diagnostic without retrying publication', async t => {
  const root = await fs.mkdtemp('/tmp/activation-bounded-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(join(root, 'conf'));
  await fs.writeFile(join(root, 'conf/raf.json'), JSON.stringify({ service: { hostTickIntervalMs: 1 } }));
  await fs.writeFile(join(root, 'proof.json'), '{}');
  const stub = join(root, 'activation.mjs');
  await fs.writeFile(stub, `export class HotfixSnapshotChangedError extends Error {};
export async function activateHotfix() { throw Object.assign(new Error('Inactive main slot busy: retained-reader.json pid=123; wait for reader'), {code:'MAIN_SLOT_BUSY'}); }
export async function recoverHotfixActivation() {};
export async function verifyHotfixCandidate() { throw new Error('unexpected verification'); }`);
  const source = await fs.readFile('scripts/activate-hotfix.ts', 'utf8');
  const script = join(root, 'activate.ts');
  await fs.writeFile(script, source.replace("'../src/hotfix-activation.ts'", JSON.stringify(stub)));
  let result: any;
  try { await promisify(execFile)(process.execPath, [script, root, root, join(root, 'proof.json')], { timeout: 5000 }); }
  catch (error) { result = error; }
  assert.equal(result?.code, 1, 'busy publication must exit itself rather than require a timeout kill');
  assert.match(result.stderr, /retained-reader.json pid=123/);
});

test('snapshot capture tolerates concurrent group and unitFiles registration', { timeout: timeoutMs }, async t => {
  const f = await fixture(t, true);
  const { workspace } = await f.candidate();
  const snapshot = await sealHotfixSnapshot(f.host, workspace, { checkpoint: async phase => {
    if (phase !== 'before-copy') return;
    const path = join(f.root, 'conf/test-runs.json');
    const registry = JSON.parse(await fs.readFile(path, 'utf8'));
    registry.projects.raf.profiles.node.unitFiles.push('test/new-regression.test.ts');
    registry.projects.raf.groups['parallel/regression'] = { profileId: 'node', files: ['test/new-regression.test.ts'] };
    await fs.writeFile(path, JSON.stringify(registry));
  } });
  assert.equal(snapshot.commit.length, 40);
});
