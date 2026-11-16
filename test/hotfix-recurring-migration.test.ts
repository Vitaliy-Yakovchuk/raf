import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activateHotfix, type HotfixActivationOptions, type VerifiedHotfix } from '../src/hotfix-activation.ts';
import { createHotfixServiceTransfer, migrateHotfixState } from '../src/hotfix-state-transfer.ts';
import { locked } from '../src/hotfix-host.ts';
import { openStateStore } from '../src/state-store.ts';
import type { StateContext } from '../src/state-migration-guard.ts';
import { fixture as hotfixFixture, timeoutMs } from './hotfix-fixture.ts';

function fixture(t: test.TestContext, failure?: 'migration' | 'start') {
  const root = mkdtempSync(join(tmpdir(), 'hotfix-recurring-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/production-entry.ts'), 'export async function runProductionCli(){return {exitCode:0,stdout:"",stderr:""}}');
  const events: string[] = [];
  let active = 'old';
  const options = {
    switchProvider: {
      probe: async () => ({ supported: true, sameDevice: true }),
      exchange: async () => { events.push('switch'); active = 'new'; },
    },
    publication: {
      currentDirectory: root, preparedDirectory: root, generationRoot: root,
      assertSnapshot: async () => {}, writeIntent: async () => {},
      reconcileGit: async () => { events.push('reconcile'); },
      clearIntent: async () => { events.push('clear'); },
      rollback: async () => { events.push('rollback'); active = 'old'; },
    },
    serviceTransfer: {
      stop: async () => { events.push('stop'); },
      migrate: async () => { events.push('migrate'); if (failure === 'migration') throw new Error('migration refused: client still open'); },
      start: async () => { events.push(`start:${active}`); if (failure === 'start' && active === 'new') throw new Error('new service failed'); },
      ready: async () => { events.push(`ready:${active}`); },
    },
  } as HotfixActivationOptions;
  return {
    events, options,
    host: { orchestratorRoot: root, qaHome: root, environment: {}, sandboxExecutable: 'codex' },
    candidate: { commit: 'candidate', fingerprint: 'fingerprint' } as VerifiedHotfix,
    active: () => active,
  };
}

function oldState(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hotfix-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const statePath = join(root, '.raf/state.sqlite');
  openStateStore(statePath).close();
  const database = new DatabaseSync(statePath);
  database.exec("DROP TABLE recurring_reminders; PRAGMA user_version = 20; CREATE TABLE preserved(value TEXT); INSERT INTO preserved VALUES('keep');");
  database.close();
  const context: StateContext = { mode: 'qa', orchestratorRoot: root, codeRoot: root, homeDirectory: root,
    statePath, tmpRoot: join(root, '.raf/tmp'), tmuxSocketPath: join(root, '.raf/tmp/tmux/server.sock') };
  return context;
}

test('recurring hotfix: internal service lifecycle works while activation refuses public CLI readers', { timeout: timeoutMs }, async t => {
  const f = await hotfixFixture(t, true);
  const transfer = createHotfixServiceTransfer(f.root, f.workingHome, f.environment);
  await locked(f.host, async route => {
    const intent = join(route.control, 'intent.json');
    writeFileSync(intent, JSON.stringify({ activation: 'in-progress' }));
    try {
      const refused = f.cli(f.main, ['service', 'status'], true);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /Hotfix activation busy; reader admission refused/);
      await transfer.stop(f.main);
      try {
        await transfer.start(f.main);
        await transfer.ready(f.main);
        const readers = readdirSync(join(route.control, 'readers')).filter(name => name.endsWith('.json'))
          .map(name => JSON.parse(readFileSync(join(route.control, 'readers', name), 'utf8')));
        assert.ok(readers.some(reader => reader.root === realpathSync(f.main) && reader.pid !== process.pid), 'Live service must retain its pinned slot');
      } finally {
        await transfer.stop(f.main);
      }
    } finally {
      rmSync(intent, { force: true });
    }
  });
});

test('recurring hotfix: explicit transfer preserves schema 20 backup and data, and a second transfer performs no DDL', async t => {
  const context = oldState(t);
  const ordinary = openStateStore(context.statePath);
  assert.throws(() => ordinary.recurringReminders.list(), /explicit state migration/);
  ordinary.close();
  let clientChecks = 0;
  const result = await migrateHotfixState(context, { inspectClients: async () => { clientChecks++; return 'quiescent'; } });
  assert.equal(clientChecks, 2);
  assert.equal(result?.fromVersion, 20);
  assert.equal(result?.toVersion, 21);
  const backup = new DatabaseSync(result!.backupPath, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 20);
  assert.equal(backup.prepare('SELECT value FROM preserved').get()?.value, 'keep');
  backup.close();
  const current = new DatabaseSync(context.statePath);
  assert.equal(current.prepare('PRAGMA user_version').get()?.user_version, 21);
  assert.equal(current.prepare('SELECT value FROM preserved').get()?.value, 'keep');
  assert.equal(current.prepare('SELECT count(*) AS total FROM recurring_reminders').get()?.total, 0);
  current.close();
  const before = readdirSync(join(context.homeDirectory, '.raf/backups')).sort();
  assert.equal(await migrateHotfixState(context), undefined);
  assert.deepEqual(readdirSync(join(context.homeDirectory, '.raf/backups')).sort(), before);
  assert.equal(before.filter(name => name.endsWith('.sqlite')).length, 1);
});

test('recurring hotfix: an active client refuses transfer before changing the old schema or data', async t => {
  const context = oldState(t);
  await assert.rejects(migrateHotfixState(context, { inspectClients: async () => 'incompatible' }), /stop all raf clients/);
  const database = new DatabaseSync(context.statePath, { readOnly: true });
  assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 20);
  assert.equal(database.prepare('SELECT value FROM preserved').get()?.value, 'keep');
  database.close();
  assert.deepEqual(readdirSync(join(context.homeDirectory, '.raf/backups')), []);
});

test('recurring hotfix: real verification transfers QA schema 20 before service-start and records the backup', { timeout: timeoutMs }, async t => {
  const f = await hotfixFixture(t);
  const statePath = join(f.home, '.raf/state.sqlite');
  openStateStore(statePath).close();
  const database = new DatabaseSync(statePath);
  database.exec('DROP TABLE recurring_reminders; PRAGMA user_version = 20;');
  database.close();
  const verified = await f.verified();
  const gate = verified.gates.find(gate => gate.name === 'service-start')!;
  assert.equal(gate.status, 'passed');
  const migration = JSON.parse(readFileSync(gate.logPath, 'utf8')).stateMigration;
  assert.equal(migration.fromVersion, 20);
  assert.equal(migration.toVersion, 21);
  const backup = new DatabaseSync(migration.backupPath, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 20);
  backup.close();
});

test('recurring hotfix: stops old service, explicitly migrates before starting and confirming the new slot', async t => {
  const f = fixture(t);
  await activateHotfix(f.host, f.candidate, f.options);
  assert.deepEqual(f.events, ['stop', 'switch', 'reconcile', 'migrate', 'start:new', 'ready:new', 'clear']);
  assert.equal(f.active(), 'new');
});

for (const failure of ['migration', 'start'] as const) {
  test(`recurring hotfix: ${failure} failure restores the old slot and service`, async t => {
    const f = fixture(t, failure);
    await assert.rejects(activateHotfix(f.host, f.candidate, f.options), failure === 'migration' ? /migration refused/ : /new service failed/);
    assert.equal(f.active(), 'old');
    assert.ok(f.events.indexOf('stop') < f.events.indexOf('switch'));
    assert.deepEqual(f.events.slice(-4), ['rollback', 'start:old', 'ready:old', 'clear']);
  });
}
