import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RuntimeRunParameters } from '../src/app-runtime.ts';
import { deriveTaskContext, loadTaskContextConfiguration } from '../src/task-context.ts';

const projects = {
  profiles: { fixture: { development: 'develop', production: 'main' } },
  projects: Object.fromEntries(['stopped', 'active'].map(id => [id, { profile: 'fixture', branchPaths: { develop: `${id}-develop` } }])),
};

async function launch(t: TestContext, project: string, priorities?: unknown, text?: string) {
  const root = await mkdtemp(join(tmpdir(), 'raf-paused-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'conf'));
  await mkdir(join(root, 'openspec/changes/change-a'), { recursive: true });
  await writeFile(join(root, 'openspec/changes/change-a/tasks.md'), '- [ ] 1.1 Робота\n');
  await writeFile(join(root, 'conf/projects.json'), JSON.stringify(projects));
  await writeFile(join(root, 'conf/flow.json'), await readFile(new URL('../../conf/flow.json', import.meta.url)));
  if (priorities !== undefined || text !== undefined) await writeFile(join(root, 'conf/project-priorities.json'), text ?? JSON.stringify(priorities));
  const parameters: RuntimeRunParameters = { id: 'worker', type: 'implement', project, features: [], phase: 'implement', complexity: 'ordinary', tasks: ['change-a:1.1'] };
  return deriveTaskContext({ root, parameters, configuration: await loadTaskContextConfiguration(join(root, 'conf')),
    assignment: { root, changes: [{ id: 'change-a', items: [{ id: '1.1', description: 'Робота' }] }], baselineArchives: [] } });
}

test('[task-context] a project from pausedProjects is refused with PROJECT_PAUSED', async t => {
  await assert.rejects(launch(t, 'stopped', { pausedProjects: ['stopped'] }), (error: any) => {
    assert.equal(error.code, 'PROJECT_PAUSED');
    assert.match(error.message, /stopped.*conf\/project-priorities\.json#\/pausedProjects/su);
    return true;
  });
});

test('[task-context] other projects launch while one is paused', async t => {
  assert.equal((await launch(t, 'active', { pausedProjects: ['stopped'] })).branch, 'develop');
});

test('[task-context] a project launches again once it leaves pausedProjects', async t => {
  assert.equal((await launch(t, 'stopped', { pausedProjects: [] })).branch, 'develop');
  assert.equal((await launch(t, 'stopped', {})).branch, 'develop');
  assert.equal((await launch(t, 'stopped')).branch, 'develop');
});

test('[task-context] an unreadable pause list does not silently lift the pause', async t => {
  await assert.rejects(launch(t, 'stopped', undefined, '{'), { code: 'CONFIGURATION_INVALID' });
  await assert.rejects(launch(t, 'stopped', { pausedProjects: 'stopped' }), { code: 'CONFIGURATION_INVALID' });
});
