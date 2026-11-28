import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateProfileInventories } from '../src/test-run-integration-profiles.ts';
import { planTestRun } from '../src/test-runs.ts';

const group = 'reduce-stitchly-message-r2-writes-2026-11-28/browser';
const file = 'tools/browser/rsmrw-browser.integration.test.mjs';
const profileId = 'node-rsmrw-browser';
const request = { project: 'stitchly', phase: 'integration', group };
const workspace = '/workspace/stitchly';
const profile = {
  testKind: 'integration', cwd: '.', executable: 'node', argv: ['runner.ts'],
  integrationFiles: [file], exactIds: 'node-test-name', resultAdapter: 'node-test-events',
  environment: { isolatedHome: true, stateOrigin: true }, checks: [],
};
const context = {
  cwd: workspace, workspace, projectWorkspaces: { stitchly: [workspace] },
  home: '/qa', operationalHome: '/operational', statePath: '/qa/state', tmpPath: '/qa/tmp',
  integrationTests: { timeoutMs: 1000 },
};
const environment = {
  canonicalWorkspace: workspace, canonicalCwd: workspace, runtimeAvailable: true,
  localRunnerAvailable: true, dependenciesAvailable: true, resultAdapterAvailable: true,
  artifactsWritable: true, treeControlSupported: true, isolatedHome: true, stateOriginAllowed: true,
  files: { [file]: { kind: 'file', realpath: join(workspace, file), unit: false, testKind: 'integration' } },
};
function configuration() {
  return { projects: { stitchly: { profiles: { [profileId]: structuredClone(profile) }, groups: { [group]: { profileId, files: [file] } } } } };
}
function plan(configuration: unknown) {
  const validated = validateProfileInventories(configuration as any, {}, request);
  return planTestRun(request, validated as any, context as any, environment as any);
}

test('a group registered after startup is read from the current configuration', t => {
  const directory = mkdtempSync(join(tmpdir(), 'raf-group-refresh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'test-runs.json');
  writeFileSync(path, JSON.stringify({ projects: { stitchly: { profiles: {}, groups: {} } } }));
  const readPlan = () => plan(JSON.parse(readFileSync(path, 'utf8')));
  assert.throws(readPlan, { code: 'EMPTY_SELECTION', message: /group not found.*reduce-stitchly/ });
  writeFileSync(path, JSON.stringify(configuration()));
  const result = readPlan();
  assert.equal(result.profileId, profileId);
  assert.equal(result.testKind, 'integration');
  assert.deepEqual(result.selection.files, [file]);
});

test('selected integration profile missing checks reports the profile field instead of disappearing', () => {
  const config = configuration();
  delete (config.projects.stitchly.profiles[profileId] as any).checks;
  assert.throws(() => plan(config), { code: 'CONFIGURATION_INVALID', message: /profiles\/node-rsmrw-browser\/checks/ });
});

test('empty configured group is distinguished from a missing group', () => {
  const config = configuration();
  config.projects.stitchly.groups[group].files = [];
  assert.throws(() => plan(config), { code: 'EMPTY_SELECTION', message: /group is empty.*reduce-stitchly/ });
});

test('a selected group referencing a missing profile names that reference', () => {
  const config = configuration();
  config.projects.stitchly.groups[group].profileId = 'missing';
  assert.throws(() => plan(config), { code: 'CONFIGURATION_INVALID', message: /groups\/reduce-stitchly-message-r2-writes-2026-11-28~1browser\/profileId/ });
});

test('invalid independent profiles do not block the selected group', () => {
  const config = configuration();
  (config.projects.stitchly.profiles as any).unrelated = { ...profile, integrationFiles: ['other.test.mjs'], checks: null };
  assert.equal(plan(config).profileId, profileId);
});
