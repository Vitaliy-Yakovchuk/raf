import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { fixture } from './production-fixture.ts';

test('reminder list reads one model and catalog snapshot with live-sized historical state', async t => {
  const f = await fixture(t, { productionQa: true });
  const projects = JSON.parse(fs.readFileSync(join(f.confRoot, 'projects.json'), 'utf8'));
  const codeRoot = join(f.root, projects.projects.raf.branchPaths.develop);
  const { runProductionCli } = await import(pathToFileURL(join(codeRoot, 'src/production-entry.ts')).href);
  const settings = JSON.parse(fs.readFileSync(join(f.confRoot, 'raf.json'), 'utf8'));
  const statePath = join(f.home, '.raf', settings.state.fileName);
  const { openStateStore } = await import(pathToFileURL(join(codeRoot, 'src/state-store.ts')).href);
  const store = openStateStore(statePath);
  const db = store.startupContextDatabase;
  const insertSession = db.prepare('INSERT INTO sessions(run_id,address_id,state,payload) VALUES(?,?,?,?)');
  for (let i = 0; i < 423; i++) {
    const row = { runId: `history-${i}`, addressId: `history-${i}`, state: 'finished', revision: 1, history: 'x'.repeat(18000) };
    insertSession.run(row.runId, row.addressId, row.state, JSON.stringify(row));
  }
  const insertReminder = db.prepare('INSERT INTO reminders(id,created_for,assigned_to,at,state,closed_at,payload) VALUES(?,?,?,?,?,?,?)');
  for (let i = 0; i < 1204; i++) {
    const row = { id: `future-${i}`, createdFor: 'main', assignedTo: 'main', text: 'fixture', at: '2099-01-01T00:00:00.000Z', binding: null, state: 'pending', closedAt: null, closeReason: null };
    insertReminder.run(row.id, row.createdFor, row.assignedTo, row.at, row.state, null, JSON.stringify(row));
  }
  store.close();
  const reads = new Map<string, number>();
  const read = fs.readFileSync;
  const modelPath = join(f.confRoot, 'models.json');
  const artifactPath = join(codeRoot, 'dist/catalog.json');
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === modelPath || path === artifactPath) reads.set(path, (reads.get(path) ?? 0) + 1);
    return Reflect.apply(read, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    const result = await runProductionCli(['reminder', 'list'], { orchestratorRoot: f.root, homeDirectory: f.home, artifactPath });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).length, 1204);
    assert.equal(reads.get(modelPath), 1, 'one invocation must reuse its model configuration');
    assert.equal(reads.get(artifactPath), 1, 'one invocation must reuse its parsed compiled catalog');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
