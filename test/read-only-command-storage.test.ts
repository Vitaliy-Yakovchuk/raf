import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgentControlService } from '../src/agent-control.ts';
import { openBugStore } from '../src/bug-store.ts';
import { compileCatalog } from '../src/catalog.ts';
import type { SessionRecord } from '../src/session-state.ts';
import { openStateStore } from '../src/state-store.ts';
import { prepareProductionQaFixture } from './production-qa-fixture.ts';

function makeReadOnly(path: string) {
  const writable = new DatabaseSync(path);
  try { writable.exec('PRAGMA journal_mode = DELETE'); }
  finally { writable.close(); }
  chmodSync(path, 0o400);
  const reader = new DatabaseSync(path);
  try {
    assert.throws(() => reader.exec('PRAGMA user_version = 0'), { code: 'ERR_SQLITE_ERROR', errcode: 8 });
  } finally { reader.close(); }
}

test('production read commands return SQLite data from read-only files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'raf-read-only-commands-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'isolated-home');
  mkdirSync(join(home, '.raf'), { recursive: true });
  mkdirSync(join(root, 'conf'));
  const conf = (name: string) => {
    const source = readFileSync(new URL(`../../conf/${name}.json`, import.meta.url), 'utf8');
    writeFileSync(join(root, 'conf', `${name}.json`), source);
    return JSON.parse(source);
  };
  const settings = conf('raf');
  const constants = conf('raf-constants');
  const models = conf('models');
  const projects = conf('projects');
  const catalog = compileCatalog(constants, models, constants.commands.map((command: { path: string[] }) => command.path.join(' ')), projects);
  const artifactPath = join(root, 'catalog.json');
  writeFileSync(artifactPath, JSON.stringify(catalog));
  const run = await prepareProductionQaFixture(t, { root, home });
  const options = { orchestratorRoot: root, homeDirectory: home, artifactPath };
  const bugsPath = join(home, '.raf', settings.bugs.fileName);
  const statePath = join(home, '.raf', settings.state.fileName);
  const bug = 'projects/raf/bug#1';
  const at = '2026-12-18T12:00:00Z';
  const bugs = openBugStore(bugsPath);
  try {
    bugs.upsertSection({ sectionId: 'raf', project: 'raf', env: 'prod', stand: 'prod', canonicalProject: 'projects/raf', origin: 'https://example.test', actor: 'raf', claimsFingerprint: 'fixture' });
    bugs.applyPullBatch({ sectionId: 'raf', at, details: [{
      key: { project: 'raf', env: 'prod', source: 'dash', owner: 'owner', rawId: '1' },
      problemId: '1', revision: 1, status: 'open', state: 'open', createdAt: at, claimedBy: null,
      payload: {}, comments: [], attachments: [], complete: true, errorCode: null,
    }] });
  } finally { bugs.close(); }
  openStateStore(statePath).close();
  makeReadOnly(bugsPath);

  await t.test('bug show returns the stored bug', async () => {
    const result = await run(['bug', 'show', '--bug', bug], options);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).bug.key, bug);
  });
  await t.test('bug list returns the stored bug', async () => {
    const result = await run(['bug', 'list'], options);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).bugs.map(({ key }: { key: string }) => key), [bug]);
  });
  makeReadOnly(statePath);
  await t.test('agent ps lists sessions with missing runner settings', async () => {
    const result = await run(['agent', 'ps'], options);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), []);
  });
});

test('agent ps uses fresh process observations when SQLite rejects reconciliation writes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'raf-read-only-reconciliation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite');
  const at = '2026-12-18T12:00:00Z';
  const runningSession = (addressId: string, pid: number): SessionRecord => ({
    runId: addressId, addressId, revision: 1, state: 'running',
    process: { pid, startedAt: at, runner: 'codex', runnerSessionId: addressId, tmuxSession: addressId, evidence: { token: addressId } },
  });
  const live = runningSession('live', 101);
  const gone = runningSession('gone', 102);
  const writer = openStateStore(path);
  try {
    writer.sessionRepository.transaction(tx => {
      tx.putSession(live);
      tx.putSession(gone);
    });
  } finally { writer.close(); }
  makeReadOnly(path);

  const store = openStateStore(path, { allowReadOnly: true });
  t.after(() => store.close());
  const unexpected = () => { throw new Error('Unexpected agent action'); };
  const service = new AgentControlService({
    repository: store.sessionRepository,
    coordinator: {
      observe: async (session, observation) => {
        const updated = { ...session, observation };
        store.sessionRepository.transaction(tx => tx.putSession(updated));
        return updated;
      },
      prepareClose: unexpected, updateActivity: unexpected, finalize: unexpected, publish: unexpected, acceptPendingReport: unexpected,
    },
    scanner: { inspect: async identity => identity.pid === live.process!.pid
      ? { state: 'alive', observedAt: at, identity }
      : { state: 'exited', observedAt: at, exitCode: 0, evidence: 'process gone' } },
    authority: { resolve: unexpected },
    transport: { deliver: unexpected, close: unexpected, interrupt: unexpected },
    reminders: { sessionEnded: unexpected },
    projects: ['raf'], agentTypes: ['implement'],
  });
  const warning = t.mock.method(process, 'emitWarning', () => {});
  const sessions = await service.ps();
  assert.deepEqual(sessions.map(session => [session.addressId, session.observation?.state]), [['live', 'alive']]);
  assert.equal(warning.mock.calls.filter(({ arguments: [message] }) => String(message).includes('Agent list reconciliation unavailable')).length, 2);
});
