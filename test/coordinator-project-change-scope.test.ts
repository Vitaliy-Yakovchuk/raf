import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deriveTaskContext, type TaskContextConfiguration } from '../src/task-context.ts';
import { composeAssignmentBrief, type AssignmentSnapshot } from '../src/assignment.ts';
import type { RuntimeRunParameters } from '../src/app-runtime.ts';

async function fixture(t: TestContext, project = 'raf') {
  const root = await mkdtemp(join(tmpdir(), 'raf-coordinator-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const change = `${project}-selected`;
  for (const id of [change, `${project}-other`, 'foreign-change', 'archive/old-change']) {
    await mkdir(join(root, 'openspec', 'changes', id), { recursive: true });
    await writeFile(join(root, 'openspec', 'changes', id, 'tasks.md'), '- [ ] 1.1 Work\n- [ ] 1.2 Later\n');
  }
  const assignment: AssignmentSnapshot = {
    root, changes: [{ id: change, items: [{ id: '1.1', description: 'Work' }] }], baselineArchives: [],
  };
  const configuration: TaskContextConfiguration = {
    projects: {
      profiles: { product: { development: 'develop' } },
      projects: { [project]: { path: `${project}-main`, profile: 'product', branchPaths: { develop: `${project}-develop`, main: `${project}-main`, hotfix: `${project}-hotfix` } } },
    },
    reportStatuses: [{ id: 'succeeded' }, { id: 'failed' }], resources: {},
  };
  const derive = (type: string) => deriveTaskContext({
    root, assignment, configuration,
    parameters: { id: 'scope-test', type, phase: type, project, features: [], complexity: 'low', tasks: [`${change}:1.1`] } as RuntimeRunParameters,
  }, { deriveSources: async () => [] });
  return { root, change, assignment, derive };
}

function covers(boundaries: readonly string[], target: string): boolean {
  return boundaries.some(boundary => {
    const suffix = relative(boundary, target);
    return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`);
  });
}

for (const project of ['raf', 'ramus-enterprise', 'trumpet']) {
  test(`coordinator scope covers active and new ${project} changes without adding reservations`, async t => {
    const f = await fixture(t, project);
    const before = structuredClone(f.assignment);
    const context = await f.derive('coordinator');
    assert.ok(covers(context.writeBoundaries, join(f.root, 'openspec', 'changes', `${project}-other`, 'tasks.md')));
    assert.ok(covers(context.writeBoundaries, join(f.root, 'openspec', 'changes', `${project}-new`, 'proposal.md')));
    assert.equal(covers(context.writeBoundaries, join(f.root, 'openspec', 'specs', 'projects', project)), false);
    assert.deepEqual(f.assignment, before);
    assert.equal(f.assignment.changes.length, 1);
    assert.equal(f.assignment.changes[0].items.length, 1);
  });
}

for (const type of ['implement', 'test-scaffold', 'qa', 'hotfix', 'design', 'main']) {
  test(`${type} scope stays within its selected change`, async t => {
    const f = await fixture(t);
    const context = await f.derive(type);
    assert.ok(covers(context.writeBoundaries, join(f.root, 'openspec', 'changes', f.change, 'tasks.md')));
    assert.equal(covers(context.writeBoundaries, join(f.root, 'openspec', 'changes', 'raf-other', 'tasks.md')), false);
    assert.equal(covers(context.writeBoundaries, join(f.root, 'openspec', 'changes', 'raf-new', 'proposal.md')), false);
  });
}

test('coordinator brief limits parent scope to its project and requires no document reservations', async t => {
  const f = await fixture(t, 'trumpet');
  const output = await composeAssignmentBrief(f.assignment, {
    cwd: f.root, briefsRoot: join(f.root, 'conf', 'briefs'), runner: 'claude', stage: 'coordinator', phase: 'coordinator',
    project: 'trumpet', agentId: 'scope-test', sessionName: 'scope-test', features: [], outcome: 'Coordinate changes',
    writeBoundaries: [join(f.root, 'openspec', 'changes') + sep], sources: [],
    reportPath: join(f.root, 'scope-test.json'), reportSchema: {}, rafCommand: 'node /work/raf/bin/raf.ts',
  }, { readText: async () => 'Fixture instructions' });
  assert.match(output, /лише проєкту trumpet/);
  assert.match(output, /conf\/projects\.json/);
  assert.match(output, /не потрібно резервувати/);
  assert.match(output, /не дозволяє змінювати зміни інших проєктів/);
});
