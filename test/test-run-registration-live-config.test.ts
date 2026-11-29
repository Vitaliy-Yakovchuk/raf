import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runTestRunCli } from '../src/test-run-cli.ts';
import { RunHarness, files } from './helpers/test-run-fixture.ts';

const group = 'add-raf-test-run/registered-later';
const selectedFiles = files.slice(0, 2);
const registrar = fileURLToPath(new URL('../scripts/register-test-runs.py', import.meta.url));

for (const timing of ['before-command', 'during-context', 'invalid-during-context']) {
  test(`group selection reads the validated registry: ${timing}`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'raf-registration-live-')));
    const conf = join(root, 'conf');
    const workspace = join(root, 'workspace');
    mkdirSync(conf);
    mkdirSync(workspace);
    const harness = new RunHarness();
    harness.config.projects.raf.groups = {};
    harness.config.projects.raf.profiles.node.unitFiles = files.slice(2);
    harness.environment.canonicalWorkspace = harness.environment.canonicalCwd = workspace;
    for (const [file, fact] of Object.entries(harness.environment.files)) fact.realpath = join(workspace, file);
    const configPath = join(conf, 'test-runs.json');
    const entriesPath = join(root, 'entries.json');
    writeFileSync(configPath, JSON.stringify(harness.config));
    writeFileSync(entriesPath, JSON.stringify({ profiles: { node: { unitFiles: selectedFiles } }, groups: { [group]: { profileId: 'node', files: selectedFiles } } }));
    writeFileSync(join(conf, 'projects.json'), JSON.stringify({ projects: { raf: { path: workspace } } }));
    writeFileSync(join(conf, 'raf.json'), '{}');
    for (const name of ['raf-constants.json', 'flow.json']) writeFileSync(join(conf, name), readFileSync(new URL(`../../conf/${name}`, import.meta.url)));
    const register = () => {
      const child = spawnSync('python3', [registrar, '--config', configPath, '--project', 'raf', '--entries', entriesPath], { encoding: 'utf8' });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      if (timing === 'invalid-during-context') {
        const current = JSON.parse(readFileSync(configPath, 'utf8'));
        current.hints[Object.keys(current.hints)[0]] = '';
        writeFileSync(configPath, JSON.stringify(current));
      }
    };
    if (timing === 'before-command') register();
    const homes: string[] = [];
    const globalKey = `registration:${root}`;
    const globals = globalThis as Record<string, unknown>;
    globals[globalKey] = {
      stateContext: (_root: string, _module: string, home: string) => {
        if (home !== root) homes.push(home);
        return { mode: 'qa', homeDirectory: home, statePath: join(home, '.raf/state.sqlite'), tmpRoot: join(home, '.raf/tmp') };
      },
      prepare: async () => { if (timing !== 'before-command') register(); },
      broker: async (_request: unknown, ports: any) => {
        const unit = await ports.unitContext({ project: 'raf', workspace, group }, { agentId: 'fixture', phase: 'red', runId: 'fixture' });
        let stdout = '', stderr = '';
        const code = await runTestRunCli(['--project', 'raf', '--phase', 'red', '--group', group], {
          ...unit, runtime: harness.ports, stdout: value => { stdout += value; }, stderr: value => { stderr += value; },
        });
        return { code, stdout, stderr };
      },
    };
    const runtimeUrl = new URL(`../src/test-run-runtime.ts?registration=${encodeURIComponent(root)}`, import.meta.url).href;
    const bridge = `const fixture = globalThis[${JSON.stringify(globalKey)}];`;
    const doubles: Record<string, string> = {
      './production-runtime.ts': `export const sandboxTestControlSnapshot = async () => ({ ancestors: [{ pid: ${process.pid} }], activeChanges: ['add-raf-test-run'] });`,
      './state-migration-guard.ts': `${bridge} export const productionStateContext = fixture.stateContext; export const stateContextEnvironment = (_context, env) => env; export const canonicalStatePath = path => path;`,
      './state-store.ts': 'export const openStateStore = () => ({ close() {}, sessionRepository: { transaction: () => null } });',
      './test-run-unit-state.ts': `${bridge} export const prepareUnitTestState = fixture.prepare; export const cleanupUnitTestArtifacts = () => {};`,
      './sandbox-test-run.ts': `${bridge} export const runSandboxTestCommand = fixture.broker;`,
      './test-run-resource-runtime.ts': 'export const createTestRunResourcePort = () => ({});',
      './test-run-queue-runtime.ts': 'export const createTestRunQueuePort = () => ({});',
      './test-run-reservations.ts': 'export const reconcileTestRunResources = async () => {};',
      './git.ts': `export const readGitHead = () => ({ commit: '${'a'.repeat(40)}' });`,
    };
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === runtimeUrl && Object.hasOwn(doubles, specifier)) return { url: `data:text/javascript,${encodeURIComponent(doubles[specifier])}`, shortCircuit: true };
        return next(specifier, context);
      },
    });
    t.after(() => {
      hooks.deregister();
      delete globals[globalKey];
      for (const home of homes) rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    });
    const { runConfiguredTestRun } = await import(runtimeUrl);
    const result = await runConfiguredTestRun(['--project', 'raf', '--phase', 'red', '--group', group], { orchestratorRoot: root, homeDirectory: root, commandTimingOwner: 'production' });
    const output = JSON.parse(result.stdout);
    if (timing === 'invalid-during-context') {
      assert.equal(output.errorCode, 'CONFIGURATION_INVALID', result.stdout);
      assert.equal(harness.spawns.length, 0);
    } else {
      assert.equal(output.outcome, 'passed', result.stdout);
      assert.equal(result.exitCode, 0);
      assert.deepEqual(output.selection.files, selectedFiles);
      assert.equal(harness.spawns.length, 1);
    }
  });
}
