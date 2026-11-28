import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareCodexSandbox } from '../src/codex-sandbox.ts';
import { createAgentReportWatcher } from '../src/agent-report.ts';
import { agentRunFixture, alive, exists, until, type AgentRunFixture } from './agent-run-fixture.ts';

const timeouts = { startupMs: 20000, transitionMs: 5000, overallMs: 30000 };

async function stopWatcher(f: AgentRunFixture, id: string) {
  const launched = await f.run(id);
  assert.equal(launched.exitCode, 0, JSON.stringify(launched));
  const runId: string = JSON.parse(launched.result.stdout).runId;
  await until(() => exists(join(f.control, `${id}.brief`)), Boolean, 'runner received brief');
  const session = f.inspect().sessions.find(row => row.runId === runId)!;
  const worker = session.launchContext?.wrapper ?? session.worker;
  assert.ok(worker && session.process && worker.pid !== session.process.pid);
  process.kill(worker.pid, 'SIGKILL');
  await until(() => alive(worker.pid), value => !value, 'watcher exited');
  assert.ok(alive(session.process.pid));
  return session;
}

test('ps diagnoses an exited watcher and a new command accepts a later atomic 0600 report', async t => {
  const f = await agentRunFixture(t, 'report-watcher-ps', timeouts, 'codex', { productionQa: true, tasks: 2, commands: ['agent ps'] });
  const session = await stopWatcher(f, 'late-report');
  const first = await f.command(['agent', 'ps']);
  assert.equal(first.exitCode, 0, JSON.stringify(first));
  const row = JSON.parse(first.result.stdout).find((row: any) => row.runId === session.runId);
  assert.equal(row.observation.state, 'alive');
  assert.equal(row.reconciliation?.code, 'REPORT_WATCHER_EXITED');
  const path = session.launchContext!.reportPath;
  const report = { status: 'succeeded', answer: 'Late report', commits: [], changes: [{ id: 'launch-failure-fixture', items: [{ id: '1.1', status: 'succeeded' }] }] };
  await writeFile(`${path}.tmp`, JSON.stringify(report), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  const recovered = await f.command(['agent', 'ps']);
  assert.equal(recovered.exitCode, 0, JSON.stringify(recovered));
  const accepted = JSON.parse(recovered.result.stdout).find((row: any) => row.runId === session.runId);
  assert.equal(accepted.result?.status, 'succeeded');
  assert.equal(accepted.reconciliation, undefined);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), report, 'acceptance does not consume the report');
});

test('close exposes the exited watcher when a live runner has no report', async t => {
  const f = await agentRunFixture(t, 'report-watcher-close', timeouts, 'codex', { productionQa: true, tasks: 2 });
  await stopWatcher(f, 'missing-report');
  const prefix = join(f.control, 'missing-report.close');
  await writeFile(prefix, '[]');
  await until(() => exists(`${prefix}.code`), Boolean, 'detached close completed');
  const printed = await readFile(`${prefix}.out`, 'utf8');
  assert.equal((await readFile(`${prefix}.code`, 'utf8')).trim(), '0', printed);
  const result = JSON.parse(JSON.parse(printed).stdout);
  assert.equal(result.reconciliation?.code, 'REPORT_WATCHER_EXITED');
  assert.equal(result.closed, true);
  assert.equal(result.result, 'failed');
});

test('codex atomic report survives the shell sandbox and publishes agent.succeeded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'raf-report-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  const runDirectory = join(root, 'runs', 'fixture-run');
  await Promise.all([cwd, runDirectory].map(path => mkdir(path, { recursive: true })));
  const prepared = await prepareCodexSandbox({
    runId: 'fixture-run', cwd, runDirectory,
    invocation: { executable: 'codex', args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'], liveTaskVerified: false },
    writableDirectories: [cwd], environment: process.env,
    scope: { hidden: [], readable: [], tmuxDirectory: runDirectory, excludedCommands: [] },
  });
  t.after(() => prepared.cleanup());
  const report = { status: 'succeeded', answer: 'Fixture completed', changes: [{ id: 'demo', items: [{ id: '1.1', status: 'succeeded' }] }] };
  const path = join(runDirectory, 'fixture-agent.json');
  const script = `import json,os,sys
from pathlib import Path
path=Path(sys.argv[1])
tmp=path.with_suffix('.json.tmp')
with tmp.open('w') as f:
 json.dump(json.loads(sys.argv[2]),f); f.write('\\n'); f.flush(); os.fsync(f.fileno())
os.replace(tmp,path)
print(json.dumps({'reportPath':str(path),'status':'succeeded'}))`;
  const result = await promisify(execFile)(prepared.toolSandbox.executable,
    [...prepared.toolSandbox.args, 'python3', '-c', script, path, JSON.stringify(report)],
    { cwd, env: prepared.environment });
  assert.equal(JSON.parse(result.stdout).reportPath, path);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), report);
  const events: string[] = [];
  const watcher = await createAgentReportWatcher({
    tmpRoot: join(root, 'runs'), runId: 'fixture-run', address: 'fixture-agent',
    assignment: { root: cwd, baselineArchives: [], changes: [{ id: 'demo', items: [{ id: '1.1', description: 'Fixture' }] }] },
  }, {
    fs: { mkdir: async () => {}, readText: path => readFile(path, 'utf8'), removeTree: async () => {} },
    watch: () => () => {}, process: { onExit: () => () => {} },
    now: () => new Date().toISOString(), verifyAssignmentCompletion: async () => ({ ok: true, issues: [] }),
    result: async result => { events.push(result.event); }, diagnostic: async reason => { assert.fail(reason); },
  });
  await watcher.finish({ code: 0, signal: null });
  assert.deepEqual(events, ['agent.succeeded']);
});
