import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, promises as fs, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { verifyHotfixCandidate, type VerifiedHotfix } from '../src/hotfix-activation.ts';
import { fixture, git, timeoutMs, until } from './hotfix-fixture.ts';

test('main verifies the composer candidate after the sandbox writer lock is refused, using its registered caller', { timeout: timeoutMs }, async t => {
  const f = await fixture(t);
  const protocol = 'evidence/fix-raf-main-event-duplicate-delivery/claude-protocol.json';
  mkdirSync(dirname(join(f.hotfix, protocol)), { recursive: true });
  copyFileSync(new URL('../' + protocol, import.meta.url), join(f.hotfix, protocol));
  git(f.hotfix, f.environment, 'add', '-f', protocol);
  git(f.hotfix, f.environment, 'commit', '-m', 'Include the composer protocol fixture');
  const { workspace, committed } = await f.candidate();
  const group = 'fix-raf-message-composer-race-2026-12-04/composer-race';
  const file = 'test/message-delivery-composer-race.test.ts';
  mkdirSync(join(f.root, 'openspec/changes', group.split('/')[0]), { recursive: true });
  if (process.platform === 'linux' && /^r-[A-Za-z0-9]+$/.test(basename(tmpdir()))) {
    const registryPath = join(f.root, 'conf/test-runs.json');
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    registry.temporaryArtifacts.root = dirname(tmpdir());
    writeFileSync(registryPath, JSON.stringify(registry));
  }
  const qaHome = join(f.root, 'verification-home');
  mkdirSync(qaHome);
  const host = { ...f.host, qaHome };
  const request = {
    workspace, mainAddress: 'main', message: 'Composer regression smoke',
    regression: { executable: process.execPath, args: [join(f.hotfix, 'bin/raf.ts'), 'test', 'run',
      '--project', 'raf', '--phase', 'hotfix', '--group', group, '--files', file] },
  };

  const mkdir = fs.mkdir.bind(fs);
  const lockOwner = join(workspace.gitDirectory, 'raf-writer.lock.owner-');
  const readOnly = t.mock.method(fs, 'mkdir', (path: string, ...args: []) => {
    if (String(path).startsWith(lockOwner)) throw Object.assign(new Error('Read-only hotfix Git metadata'), { code: 'EROFS' });
    return mkdir(path, ...args);
  });
  try {
    await assert.rejects(verifyHotfixCandidate(host, request), { code: 'EROFS' });
  } finally {
    readOnly.mock.restore();
  }

  const result = join(f.root, 'verification-result.json');
  const driver = join(f.root, 'verify.mjs');
  writeFileSync(driver, `
    import { writeFileSync } from 'node:fs';
    import { verifyHotfixCandidate } from ${JSON.stringify(new URL('../src/hotfix-activation.ts', import.meta.url).href)};
    let result;
    try {
      const proof = await verifyHotfixCandidate(${JSON.stringify(host)}, ${JSON.stringify(request)});
      result = { path: proof.evidencePath };
    } catch (error) { result = { error: error.message }; }
    writeFileSync(${JSON.stringify(result)}, JSON.stringify(result));
  `);
  appendFileSync(join(f.root, 'main-pane.mjs'), `\nexecFile(process.execPath, [${JSON.stringify(driver)}]);\n`);
  await f.startMain();
  const finished = await until(() => existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : undefined, timeoutMs, f.poll);
  if (!finished.path) {
    const nestedPath = finished.error.match(/^RAF test run result: (.+)$/m)?.[1];
    const nested = nestedPath && JSON.parse(readFileSync(nestedPath, 'utf8'));
    const diagnostic = nested?.diagnostics[0]?.message ?? '';
    assert.fail('Sandbox writer lock returned EROFS. Main verification: ' + finished.error + ' ' + diagnostic);
  }
  const proof: VerifiedHotfix = JSON.parse(readFileSync(finished.path, 'utf8'));
  assert.equal(proof.commit, committed.commit);
  assert.ok(proof.gates.every(gate => gate.status === 'passed'));
  const regression = proof.gates.find(gate => gate.name === 'regression')!;
  const run = JSON.parse(JSON.parse(readFileSync(regression.logPath, 'utf8')).stdout);
  assert.equal(run.outcome, 'passed');
  assert.equal(run.callerPhase, 'main');
  assert.equal(run.workspace, workspace.cwd);
  assert.deepEqual(run.selection.files, [file]);
  assert.equal(run.group, group);
  assert.notEqual(run.command.environment.HOME, f.home);
});
