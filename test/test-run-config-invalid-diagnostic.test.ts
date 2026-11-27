import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnosticConfigurationFailure } from '../src/test-run-diagnostics.ts';
import { validateProfileInventories } from '../src/test-run-integration-profiles.ts';
import { testRunFailureResult, type TestRunContext } from '../src/test-runs.ts';

const request = { project: 'raf', phase: 'implement', group: 'fix-raf-config-invalid-diagnostic/unit' };
const context: TestRunContext = {
  cwd: '/workspace', workspace: '/workspace', projectWorkspaces: { raf: ['/workspace'] },
  agentPhases: ['implement'], activeChanges: ['fix-raf-config-invalid-diagnostic'],
  agentId: 'regression', sha: 'fixture', home: '/qa', statePath: '/qa/state',
  tmpPath: '/qa/tmp', operationalHome: '/operational',
};

test('duplicate unit/integration inventory retains configuration field without diagnostic configuration', () => {
  const file = 'test/shared.test.ts';
  const profile = {
    cwd: '.', executable: 'node', argv: ['--test'], exactIds: 'node-test-name',
    resultAdapter: 'node-test-events', environment: { isolatedHome: true, stateOrigin: true }, checks: [],
  };
  const config = { projects: { raf: {
    profiles: {
      integration: { ...profile, testKind: 'integration', integrationFiles: [file] },
      unit: { ...profile, unitFiles: [file] },
    },
    groups: { [request.group]: { profileId: 'unit', files: [file] } },
  } } };
  let rejected: unknown;
  try {
    validateProfileInventories(config, {}, request);
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected instanceof Error);
  assert.equal(diagnosticConfigurationFailure(rejected), null);
  const result = testRunFailureResult(request, context, 'regression', 0, config, rejected);
  assert.equal(result.outcome, 'refused');
  assert.equal(result.errorCode, 'CONFIGURATION_INVALID');
  assert.match(result.diagnostics[0].message, /conf\/test-runs\.json#\/projects\/raf\/profiles\/unit/);
  assert.equal(result.diagnostics[0].message, rejected.message);
  assert.equal(result.diagnosticSummary.retainedEntries, 1);
});

test('unrelated failure still uses generic fallback without diagnostic configuration', () => {
  const error = Object.assign(new Error('private runtime detail'), { code: 'ENVIRONMENT_INVALID' });
  const result = testRunFailureResult(request, context, 'regression', 0, null, error);
  assert.equal(result.diagnostics[0].message, 'Preflight refused (ENVIRONMENT_INVALID); diagnostic configuration unavailable');
});
