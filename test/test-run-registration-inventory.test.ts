import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/register-test-runs.py', import.meta.url));
const inventory = (kind: string, files: string[]) => kind === 'integration'
  ? { testKind: kind, integrationFiles: files }
  : { unitFiles: files };

function register(t: test.TestContext, profiles: object, additions: object, otherProjects = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'registration-inventory-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, 'config.json');
  const entries = join(directory, 'entries.json');
  const before = JSON.stringify({ projects: { raf: { profiles, groups: {} }, ...otherProjects } });
  writeFileSync(config, before);
  writeFileSync(entries, JSON.stringify(additions));
  const child = spawnSync('python3', [script, '--config', config, '--project', 'raf', '--entries', entries], { encoding: 'utf8' });
  assert.ifError(child.error);
  return { child, before, after: readFileSync(config, 'utf8') };
}

for (const ownerKind of ['unit', 'integration']) {
  for (const targetKind of ['unit', 'integration']) {
    test(`refuses ${ownerKind} owner A to ${targetKind} profile B without changing configuration`, t => {
      const addition = targetKind === 'unit' ? { unitFiles: ['shared.test.ts', 'new.test.ts'] }
        : { integrationFiles: ['shared.test.ts', 'new.test.ts'] };
      const result = register(t, {
        B: { ...inventory(targetKind, ['b.test.ts']), cwd: 'other' },
        A: { ...inventory(ownerKind, ['shared.test.ts']), cwd: '.' },
      }, {
        profiles: { B: addition },
        groups: { 'change/new': { profileId: 'B', files: ['shared.test.ts'] } },
      });
      assert.notEqual(result.child.status, 0, 'duplicate inventory must be refused');
      assert.match(result.child.stderr, /shared\.test\.ts/);
      assert.match(result.child.stderr, /owner profileId: A/);
      assert.equal(result.after, result.before, 'refusal must preserve the complete file byte for byte');
    });
  }
}

test('refuses conflicting new profiles in one registration atomically', t => {
  const result = register(t, {}, { profiles: {
    A: inventory('unit', ['shared.test.ts']), B: inventory('integration', ['shared.test.ts']),
  } });
  assert.notEqual(result.child.status, 0);
  assert.match(result.child.stderr, /duplicate inventory membership/);
  assert.equal(result.after, result.before);
});

test('same profile registration is idempotent and other projects do not own its files', t => {
  const result = register(t, { A: inventory('unit', ['shared.test.ts']) }, {
    profiles: { A: inventory('unit', ['shared.test.ts', 'new.test.ts', 'new.test.ts']) },
    groups: { 'change/new': { profileId: 'A', files: ['new.test.ts'] } },
  }, { other: { profiles: { B: inventory('unit', ['new.test.ts']) }, groups: {} } });
  assert.equal(result.child.status, 0, result.child.stderr);
  const project = JSON.parse(result.after).projects.raf;
  assert.deepEqual(project.profiles.A.unitFiles, ['shared.test.ts', 'new.test.ts']);
  assert.deepEqual(project.groups['change/new'], { profileId: 'A', files: ['new.test.ts'] });
});
