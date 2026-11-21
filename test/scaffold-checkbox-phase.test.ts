import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { assignmentCompletionForPhase, type AssignmentSnapshot } from '../src/assignment.ts';
import { prepareReportedTaskCheckboxes } from '../src/task-checkbox-report.ts';

const items = [
  { id: '1.1', description: '[implement] Product implementation' },
  { id: '1.2', description: '[test-scaffold → implement] Product pipeline' },
  { id: '1.3', description: '[test-scaffold] Scaffold only' },
  { id: '1.4', description: 'Legacy task' },
];
const snapshot: AssignmentSnapshot = { root: '/fixture', baselineArchives: [], changes: [{ id: 'sample', items }] };

for (const [phase, expected] of [
  ['test-scaffold', ['1.3', '1.4']],
  ['design', ['1.4']],
  ['implement', ['1.1', '1.2', '1.4']],
  [undefined, ['1.4']],
] as const) {
  test('completion selects only closing phase: ' + phase, () => {
    const result = assignmentCompletionForPhase(snapshot, phase);
    assert.deepEqual(result.changes[0].items.map(item => item.id), expected);
    assert.equal(snapshot.changes[0].items.length, 4);
  });
}

test('successful scaffold leaves implement checkbox open; implement commits it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scaffold-checkbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(root, 'empty-hooks'));
  const path = join(root, 'openspec/changes/sample/tasks.md');
  await mkdir(dirname(path), { recursive: true });
  const original = '- [ ] 1.1 [implement] Product implementation\n';
  await writeFile(path, original);
  git('add', '--', path);
  git('commit', '-qm', 'fixture');
  const baseline = git('rev-parse', 'HEAD');
  const assignment = { ...snapshot, root, changes: [{ id: 'sample', items: [items[0]] }] };
  const report = { status: 'succeeded' as const, answer: 'Done', changes: [{ id: 'sample', items: [{ id: '1.1', status: 'succeeded' as const }] }], commits: [] };
  for (const phase of ['test-scaffold', 'implement']) {
    const result = await prepareReportedTaskCheckboxes({ tmpRoot: join(root, 'tmp'), runId: phase, address: 'author', assignment, phase }, report, {
      operations: { read: async () => [], write: async () => {} },
      verifyAssignmentCompletion: async received => {
        assert.deepEqual(received.changes, phase === 'implement' ? assignment.changes : []);
        return { ok: true, issues: [] };
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result.issues));
    assert.equal(result.commits.length, phase === 'implement' ? 1 : 0);
    assert.equal(await readFile(path, 'utf8'), phase === 'implement' ? original.replace('[ ]', '[x]') : original);
    if (phase === 'test-scaffold') assert.equal(git('rev-parse', 'HEAD'), baseline);
  }
});

