import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStateStore } from '../src/state-store.ts';
import { initializeQaStartupContext } from './database-read-limit-qa-fixture.ts';
import { DatabaseSync } from 'node:sqlite';
import { openBugStore } from '../src/bug-store.ts';
import { observeDatabaseReads, type DatabaseReadExecution } from '../src/database-read-limit.ts';
import { createV1BugDatabase } from './bug-store-v1-fixture.ts';

test('QA fixture initializes the lazy startup-context schema before seeding completions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'raf-qa-startup-schema-'));
  const state = openStateStore(join(directory, 'state.sqlite'));
  try {
    const db = initializeQaStartupContext(state.startupContextDatabase);
    const columns = db.prepare('PRAGMA table_info(startup_context_completions)').all();
    assert.ok(columns.some(column => column.name === 'run_id'), 'Fresh state store needs startup-context initialization before fixture inserts');
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('bug v1 migration preserves 120 bugs with every statement inside its read budget', () => {
  const directory = mkdtempSync(join(tmpdir(), 'raf-qa-bug-migration-'));
  const path = join(directory, 'bugs.sqlite');
  try {
    createV1BugDatabase(path, { sectionId: 'fixture', project: 'raf', env: 'prod', canonicalProject: 'raf', rawId: '1', claimToken: 'fixture', at: '2026-11-05T00:00:00Z' });
    const seed = new DatabaseSync(path);
    try {
      const insert = seed.prepare(`INSERT INTO bugs(section_id,project,env,source,owner,raw_id,problem_id,canonical_project,revision,status,state,presence)
        VALUES ('fixture','raf','prod','qa','owner-1',?,?,'raf',1,'new','new','present')`);
      for (let id = 2; id <= 120; id++) insert.run(String(id), `problem-${id}`);
    } finally { seed.close(); }
    const reads: DatabaseReadExecution[] = [];
    let bugs: ReturnType<typeof openBugStore> | undefined;
    assert.doesNotThrow(() => { bugs = observeDatabaseReads(() => openBugStore(path), read => reads.push(read)); }, 'Migration must work on a representative database without raising read budgets');
    try {
      assert.equal(bugs!.schemaVersion(), 2);
      assert.equal(bugs!.presentBugKeys('fixture').length, 120);
      assert.ok(reads.length > 0);
      assert.ok(reads.every(read => read.rowsRead <= read.limit));
    } finally { bugs?.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
