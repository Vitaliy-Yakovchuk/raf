import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentReportWatcher, readPendingAgentReport, type AgentReportPorts, type AgentReportResult, type AgentReportRequest, type PendingAgentReportPorts } from '../src/agent-report.ts';
import { prepareReportedTaskCheckboxes, type TaskCheckboxOperation } from '../src/task-checkbox-report.ts';

for (const retry of [false, true]) {
  for (const arrival of ['running', 'exited'] as const) {
    test(`accept checkbox HEAD/index conflict while ${arrival}, retry=${retry}`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'raf-report-conflict-'));
      const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
      try {
        const change = 'product-pass-linux-2026-11-28q';
        const relativePath = `openspec/changes/${change}/tasks.md`;
        await mkdir(join(root, 'openspec/changes', change), { recursive: true });
        await mkdir(join(root, 'openspec/changes/archive'));
        const original = '- [ ] 1.3 Deliver QA evidence\n';
        const staged = '- [ ] 1.3 Deliver QA evidence updated by main\n';
        await writeFile(join(root, relativePath), original);
        git('init', '-q');
        git('add', '--', relativePath);
        git('commit', '-qm', 'fixture');
        const head = git('rev-parse', 'HEAD');
        await writeFile(join(root, relativePath), staged);
        git('add', '--', relativePath);
        const request: AgentReportRequest = {
          tmpRoot: root, runId: '5e828a10-5076-45b0-9a41-01c27a8c13d6', address: 'pp28q-1.3', phase: 'qa',
          assignment: { root, baselineArchives: [], changes: [{ id: change, items: [{ id: '1.3', description: 'Deliver QA evidence' }] }] },
        };
        const report = { status: 'succeeded' as const, answer: 'QA evidence recorded', commits: [], changes: [{ id: change, items: [{ id: '1.3', status: 'succeeded' as const }] }] };
        let content: string | null = null;
        let changed: Parameters<AgentReportPorts['watch']>[1];
        const results: AgentReportResult[] = [];
        const diagnostics: string[] = [];
        let operations: readonly TaskCheckboxOperation[] = [];
        let verificationCalls = 0;
        const verifyAssignmentCompletion = async () => { verificationCalls++; return { ok: true, issues: [] }; };
        const watcher = await createAgentReportWatcher(request, {
          fs: { mkdir: async () => {}, readText: async () => content, removeTree: async () => {} },
          watch: (_directory, listener) => { changed = listener; return () => {}; },
          process: { onExit: () => () => {} }, now: () => '2026-11-28T16:02:00.000Z',
          verifyAssignmentCompletion,
          confirmTaskCheckboxes: (request, report, budget, beforeWrite) => prepareReportedTaskCheckboxes(request, report, {
            operations: { read: async () => operations, write: async (_runId, value) => { operations = value; } },
            verifyAssignmentCompletion, budget, beforeWrite,
          }),
          ...(retry ? { confirmationRetry: { runner: 'codex', protocol: async () => ({ timeouts: { transitionMs: 1000, pollMs: 1 } }) } } : {}),
          result: async result => { results.push(result); }, diagnostic: async reason => { diagnostics.push(reason); },
        });
        content = JSON.stringify(report);
        if (arrival === 'running') {
          await changed!('rename', `${request.address}.json`);
          assert.equal(results.length, 1, 'report accepted before runner exit');
          await changed!('modify', `${request.address}.json`);
        }
        await watcher.finish({ code: 0, signal: null });
        assert.equal(results.length, 1, 'only one result even after exit');
        assert.equal(results[0].status, 'succeeded');
        assert.match(results[0].assignmentWarnings?.[0]?.reason ?? '', /Task row conflict between HEAD and index/);
        assert.deepEqual(results[0].checkboxCommits, []);
        assert.deepEqual(diagnostics, []);
        assert.equal(verificationCalls, 0, 'no separate OpenSpec completion gate');
        assert.equal(git('rev-parse', 'HEAD'), head);
        assert.equal(git('show', `:${relativePath}`), staged);
        assert.equal(await readFile(join(root, relativePath), 'utf8'), staged);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

for (const retry of [false, true]) {
  test(`checkbox warnings preserve partial commits and skip completion checks, retry=${retry}`, async () => {
    const request: AgentReportRequest = { tmpRoot: tmpdir(), runId: 'warning-fixture', address: 'fixture', assignment: { root: tmpdir(), baselineArchives: [], changes: [{ id: 'sample', items: [{ id: '1.1', description: 'First' }, { id: '1.2', description: 'Second' }] }] } };
    const report = { status: 'succeeded', answer: 'Done', changes: [{ id: 'sample', items: [{ id: '1.1', status: 'succeeded' }, { id: '1.2', status: 'succeeded' }] }] };
    const commit = { change: 'sample', item: '1.1', sha: 'a'.repeat(40) };
    const conflict = { change: 'sample', requestedItems: ['1.2'], reason: 'Git commit failed', foundItems: [], archives: [], remedy: 'Resolve separately' };
    const diagnostics: string[] = [];
    const ports: PendingAgentReportPorts = {
      fs: { readText: async () => JSON.stringify(report) }, now: () => '2026-11-28T16:02:00.000Z',
      verifyAssignmentCompletion: async () => { throw new Error('Must not gate report acceptance'); },
      confirmTaskCheckboxes: async () => ({ ok: false, issues: [conflict], commits: [commit] }),
      diagnostic: async reason => { diagnostics.push(reason); },
      ...(retry ? { confirmationRetry: { runner: 'codex', protocol: async () => ({ timeouts: { transitionMs: 1000, pollMs: 1 } }) } } : {}),
    };
    const result = await readPendingAgentReport(request, ports);
    assert.equal(result?.status, 'succeeded');
    assert.deepEqual(result?.checkboxCommits, [commit]);
    assert.deepEqual(result?.assignmentWarnings, [conflict]);
    ports.confirmTaskCheckboxes = async () => { throw new Error('Git access denied'); };
    const thrown = await readPendingAgentReport(request, ports);
    assert.equal(thrown?.status, 'succeeded');
    assert.match(thrown?.assignmentWarnings?.[0]?.reason ?? '', /Git access denied/);
    assert.deepEqual(diagnostics, []);
  });

  test(`invalid reports remain rejected and failed reports skip checkboxes, retry=${retry}`, async () => {
    const request: AgentReportRequest = { tmpRoot: tmpdir(), runId: 'validation-fixture', address: 'fixture', assignment: { root: tmpdir(), baselineArchives: [], changes: [{ id: 'sample', items: [{ id: '1.1', description: 'First' }] }] } };
    const report = { status: 'succeeded', answer: 'Done', changes: [{ id: 'sample', items: [{ id: '1.1', status: 'succeeded' }] }] };
    let content = '{';
    let attempts = 0;
    const ports: PendingAgentReportPorts = {
      fs: { readText: async () => content }, now: () => '2026-11-28T16:02:00.000Z',
      verifyAssignmentCompletion: async () => { throw new Error('Must not gate acceptance'); },
      confirmTaskCheckboxes: async () => { attempts++; return { ok: true, issues: [], commits: [] }; },
      diagnostic: async () => {},
      ...(retry ? { confirmationRetry: { runner: 'codex', protocol: async () => ({ timeouts: { transitionMs: 1000, pollMs: 1 } }) } } : {}),
    };
    assert.equal(await readPendingAgentReport(request, ports), null);
    content = JSON.stringify({ ...report, changes: [] });
    assert.equal(await readPendingAgentReport(request, ports), null);
    content = JSON.stringify({ ...report, status: 'failed' });
    assert.equal((await readPendingAgentReport(request, ports))?.status, 'failed');
    assert.equal(attempts, 0);
    if (retry) {
      content = JSON.stringify(report);
      ports.confirmTaskCheckboxes = async () => {
        attempts++;
        return attempts === 1 ? { ok: false, issues: [], commits: [], transient: 'index-busy' } : { ok: true, issues: [], commits: [] };
      };
      assert.equal((await readPendingAgentReport(request, ports))?.status, 'succeeded');
      assert.equal(attempts, 2, 'retry index contention before accepting');
    }
  });
}
