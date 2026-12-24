import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { productionStateContext } from '../../src/state-migration-guard.ts';
import { openStateStore } from '../../src/state-store.ts';
import { createTestRunPorts } from '../../src/test-run-runtime.ts';
import { runTestRun } from '../../src/test-runs.ts';
import { testWrapperIdentity } from '../../src/test-run-resource-process.ts';
import { recoverTestRun } from '../../src/test-run-state-recovery.ts';

const [root, workspace, home, group] = process.argv.slice(2);
const file = 'slow.integration.test.mjs';
const request = { project: 'raf', phase: 'integration', group };
const config = JSON.parse(readFileSync(join(root, 'conf/test-runs.json'), 'utf8'));
const profile = config.projects.raf.profiles['node-integration'];
profile.integrationFiles = [file];
profile.checks = [file];
profile.argv = [join(process.cwd(), 'scripts/test-run-node.ts')];
config.projects = { raf: { profiles: { integration: profile }, groups: { [group]: { profileId: 'integration', files: [file] } } } };
config.temporaryArtifacts = { root: process.env.TMPDIR, minimumNestedSocketPathBytes: 1 };
const environment = { PATH: process.env.PATH, HOME: home, RAF_QA_HOME: home };
const context = productionStateContext(root, import.meta.filename, home, 'cli', environment);
const store = openStateStore(context.statePath, { context });
const ports = createTestRunPorts(config, context, () => store, environment, undefined, request);
const ownerIdentity = testWrapperIdentity();
const state = ports.state;
ports.state = { transaction: operation => state.transaction(tx => operation({ ...tx, put: group => {
  if (group.inFlight) group.inFlight.ownerIdentity = ownerIdentity;
  tx.put(group);
} })) };
ports.recoverGroup = async key => (await recoverTestRun({ key, authorized: true, nowMs: Date.now() }, {
  state, observe: async () => { throw new Error('Previous run still holds the group'); },
  cleanup: async () => { throw new Error('Unexpected cleanup'); }, release: async () => false,
  returnResult: async () => ({ returned: true }), messageMain: async () => ({ accepted: false, receiptId: null, forwarded: false }),
})).result;
const policy = JSON.parse(readFileSync(join(root, 'conf/flow.json'), 'utf8')).unitTests;
const result = await runTestRun(request, config, policy, {
  workspace, cwd: workspace, projectWorkspaces: { raf: [workspace] }, agentPhases: Object.keys(config.phases),
  activeChanges: [group.split('/')[0]], agentId: 'fixture', sha: '', home, statePath: context.statePath,
  tmpPath: context.tmpRoot, operationalHome: userInfo().homedir, callerPhase: 'implement', integrationTests: { timeoutMs: 1 },
}, ports);
store.close();
process.send!({ outcome: result.outcome, error: result.errorCode, diagnostic: result.diagnostics[0]?.message });
