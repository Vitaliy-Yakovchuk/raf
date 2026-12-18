import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compileCatalog } from '../src/catalog.ts';
import { prepareProductionQaFixture } from './production-qa-fixture.ts';

test('production CLI preserves success and refusal when SQLite rejects the timing write', async t => {
  const root = mkdtempSync(join(tmpdir(), 'raf-timing-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'isolated-home');
  mkdirSync(home);
  mkdirSync(join(root, 'conf'));
  const conf = (name: string) => {
    const source = readFileSync(new URL(`../../conf/${name}.json`, import.meta.url), 'utf8');
    writeFileSync(join(root, 'conf', `${name}.json`), source);
    return JSON.parse(source);
  };
  const constants = conf('raf-constants');
  const models = conf('models');
  const projects = conf('projects');
  conf('raf');
  const catalog = compileCatalog(constants, models, constants.commands.map((command: { path: string[] }) => command.path.join(' ')), projects);
  const artifactPath = join(root, 'catalog.json');
  writeFileSync(artifactPath, JSON.stringify(catalog));
  const run = await prepareProductionQaFixture(t, { root, home });
  const options = { orchestratorRoot: root, homeDirectory: home, artifactPath };
  const successArgs = ['runner', 'list'];
  const refusalArgs = ['bug', 'show', '--bug', 'projects/raf/bug#1'];
  const success = await run(successArgs, options);
  const refusal = await run(refusalArgs, options);
  assert.equal(success.exitCode, 0, success.stderr);
  assert.notEqual(refusal.exitCode, 0);

  let attempts = 0;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (/INSERT INTO command_timings\b/.test(sql)) {
      attempts++;
      throw Object.assign(new Error('attempt to write a readonly database'), { code: 'ERR_SQLITE_ERROR', errcode: 8 });
    }
    return prepare.call(this, sql);
  });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  assert.deepEqual(await run(successArgs, options), success);
  assert.deepEqual(await run(refusalArgs, options), refusal);
  assert.equal(attempts, 2);
  const warnings = stderr.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes('Command timing storage failed'));
  const warning = 'Warning: Command timing storage failed: State store recordCommandDuration failed (SQLite 8): attempt to write a readonly database\n';
  assert.deepEqual(warnings, [warning, warning]);
});
