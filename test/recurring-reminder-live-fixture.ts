import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { promises as fs } from 'node:fs';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { agentRunFixture, until } from './agent-run-fixture.ts';
import { publicAdapterMain } from './agent-adapters-public-fixture.ts';
import { openStateStore } from '../src/state-store.ts';

export async function recurringLiveScenario(t: TestContext, scenario: 'schedule' | 'refusal') {
  const settings = JSON.parse(await fs.readFile(new URL('../../conf/raf.json', import.meta.url), 'utf8'));
  const timeouts = settings.runnerProtocols.find((row: any) => row.runner === 'codex').timeouts;
  const f = await agentRunFixture(t, 'live', timeouts, 'codex', { productionQa: true, tasks: 2, commands: [
    'main attach', 'reminder recurring add', 'reminder recurring list', 'reminder recurring update', 'reminder recurring remove',
  ] });
  const cfg = JSON.parse(await fs.readFile(join(f.directory, 'fixture.json'), 'utf8'));
  const runnerPath = join(f.directory, 'bin/codex');
  await fs.appendFile(runnerPath, `
let qaModalShown = false;
setInterval(() => {
  try {
    if (!qaModalShown && readFileSync(c.control + '/../refuse-ui', 'utf8') === String(process.pid)) {
      qaModalShown = true;
      process.stdout.write('\\x1b[2J\\x1b[HUnrecognized QA fixture modal');
      writeFileSync(c.control + '/../refused-ui', String(process.pid));
    }
  } catch {}
}, 20);
`);
  const evidence: any = { boundary: 'Real isolated SQLite, service entry/process, production ports and system agent-message transport, real tmux. Recipient is the synthetic native runner from agent-run-fixture, not an authenticated provider or working main.', scenarios: [], receipts: [] };
  const evidencePath = new URL(`../evidence/add-raf-recurring-reminders/qa-4.1/live-${scenario}.json`, import.meta.url);
  let service: ChildProcess | undefined;
  const saveEvidence = async () => {
    await fs.mkdir(new URL('.', evidencePath), { recursive: true });
    await fs.writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  };
  const rows = () => {
    const store = openStateStore(cfg.statePath);
    try { return store.recurringReminders.list(); } finally { store.close(); }
  };
  const result = (response: any) => {
    assert.equal(response.exitCode, 0, JSON.stringify(response));
    assert.equal(response.result.exitCode, 0, JSON.stringify(response));
    return JSON.parse(response.result.stdout);
  };
  const childPath = join(f.directory, 'recurring-service.mjs');
  await fs.writeFile(childPath, `
import { appendFileSync } from 'node:fs';
import { runServiceEntry } from ${JSON.stringify(join(cfg.sourceRoot, 'src/service-entry.ts'))};
import { createServicePorts, createProductionServiceDependencies } from ${JSON.stringify(join(cfg.sourceRoot, 'src/production-service-ports.ts'))};
import { failureContext } from ${JSON.stringify(join(cfg.sourceRoot, 'src/cli.ts'))};
const host = await runServiceEntry({loadPorts: async (_path, context) => {
  const dependencies = await createProductionServiceDependencies(context);
  return createServicePorts(context, {
    onStore: store => dependencies.bindStore(store),
    sharedDelivery: async (request, sender) => {
      const record = value => appendFileSync(${JSON.stringify(join(f.directory, 'receipts.jsonl'))}, JSON.stringify({at:Date.now(),request,sender,...value})+'\\n');
      try {
        const receipt = await dependencies.deliverRecurring({...request, observeDelivery: observation => record({observation})}, sender);
        record({receipt});
        return receipt;
      } catch (error) {
        const failure = failureContext(error);
        record({error:{code:failure?.code,message:error.message,reason:failure?.reason}});
        throw error;
      }
    }
  });
}});
process.on('message', async message => { if(message === 'stop') { await host.close(); process.disconnect(); } });
process.send({ready:true});
await host.closed;
`);
  const start = async () => {
    service = fork(childPath, [], { cwd: cfg.sourceRoot, env: { ...process.env,
      HOME: cfg.home, RAF_QA_HOME: cfg.home, RAF_ORCHESTRATOR_ROOT: cfg.root,
      RAF_HOME_DIRECTORY: cfg.home, RAF_STATE_DIRECTORY: join(cfg.home, '.raf'),
      RAF_SOCKET_PATH: join(cfg.home, '.raf/service.sock'), RAF_MAIN_PATH: cfg.sourceRoot,
      RAF_SERVICE_HOST_MODULE_PATH: join(cfg.sourceRoot, 'src/production-service-ports.ts'),
      RAF_AGENT_RUN_FIXTURE: join(f.directory, 'fixture.json'),
      TMPDIR: f.directory, TMUX_TMPDIR: f.directory, PATH: join(f.directory, 'bin') + ':' + process.env.PATH,
    }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = '';
    service.stderr!.on('data', chunk => { stderr += chunk; });
    await Promise.race([
      once(service, 'message').then(([message]) => assert.equal(message.ready, true)),
      once(service, 'exit').then(([code]) => assert.fail('Service exited before ready: ' + code + ' ' + stderr)),
    ]);
    evidence.servicePids = [...(evidence.servicePids ?? []), service.pid];
  };
  const stop = async () => {
    if (!service || service.exitCode !== null) return;
    const exited = once(service, 'exit');
    service.send('stop');
    const [code, signal] = await exited;
    evidence.serviceStops = [...(evidence.serviceStops ?? []), {exitCode:code,signal}];
    assert.equal(code, 0);
    assert.equal(signal, null);
    service = undefined;
  };
  const receipts = async () => (await fs.readFile(join(f.directory, 'receipts.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  try {
    const main = await publicAdapterMain(f, cfg, timeouts.overallMs);
    const recipient = result(await main.command(f.runArgs('recurring-recipient', 'implement', ['1.1'])));
    const recipientSession = f.inspect().sessions.find(row => row.runId === recipient.runId)!;
    const text = 'Recurring QA literal $HOME `false` 🧪';
    if (scenario === 'schedule') {
      const author = result(await main.command(f.runArgs('recurring-author', 'implement', ['1.2'])));
      await until(() => f.inspect().sessions.filter(row => row.process?.runnerSessionId).length, n => n >= 2, 'both native identities verified');
      const authorSession = f.inspect().sessions.find(row => row.runId === author.runId)!;
      const added = result(await f.as('recurring-author', ['reminder', 'recurring', 'add', '--to', 'recurring-recipient', '--text', text, '--every', '1200', '--at', new Date(Date.now() + 10_000).toISOString()]));
      const listed = result(await main.command(['reminder', 'recurring', 'list']));
      assert.equal(listed.find((row: any) => row.id === added.id)?.text, text);
      process.kill(authorSession.process!.pid, 'SIGKILL');
      await until(() => f.owned(), pids => !pids.includes(authorSession.process!.pid), 'author process finished');
      await start();
      assert.ok(Date.now() < Date.parse(added.nextAt), 'service is ready before the future deadline');
      evidence.nativeBefore = execFileSync(cfg.tmux, ['-L', cfg.tmuxLabel, 'capture-pane', '-p', '-t', recipientSession.process!.evidence.tmuxPane!], {encoding:'utf8',env:{...process.env,TMUX_TMPDIR:f.directory}});
      assert.match(evidence.nativeBefore, /Working/);
      await until(rows, current => current[0]?.nextAt > added.nextAt, 'service accepted delivery without any CLI invocation');
      assert.ok((await f.input(recipientSession.process!.pid)).includes(text));
      evidence.scenarios.push({id:'no-cli-after-author-exit',outcome:'passed',added,stored:rows()[0]});
      await stop();
      const changed = result(await main.command(['reminder', 'recurring', 'update', '--id', added.id, '--text', 'Restart catch-up literal', '--at', new Date(Date.now() - 3600_000).toISOString()]));
      assert.equal(rows()[0].nextAt, changed.nextAt);
      evidence.scenarios.push({id:'stopped-service-crud',outcome:'passed',changed});
      await start();
      await until(rows, current => current[0]?.nextAt > new Date().toISOString(), 'one catch-up advances to future grid');
      const accepted = (await receipts()).filter(row => row.receipt?.accepted && row.request.text === changed.text);
      assert.equal(accepted.length, 1);
      const nextAt = Date.parse(rows()[0].nextAt);
      assert.equal((nextAt - Date.parse(changed.nextAt)) % 1200_000, 0);
      evidence.scenarios.push({id:'restart-one-catch-up',outcome:'passed',stored:rows()[0]});
      await stop();
      return;
    }
    const added = result(await main.command(['reminder', 'recurring', 'add', '--to', 'recurring-recipient', '--text', text, '--every', '1200', '--at', new Date(Date.now() + 3600_000).toISOString()]));
    await fs.writeFile(join(f.directory, 'refuse-ui'), String(recipientSession.process!.pid));
    await until(async () => fs.readFile(join(f.directory, 'refused-ui'), 'utf8').catch(() => ''), value => value === String(recipientSession.process!.pid), 'native modal rendered');
    const refused = result(await main.command(['reminder', 'recurring', 'update', '--id', added.id, '--text', 'Refused while composer unavailable', '--at', new Date(Date.now() - 1000).toISOString()]));
    await start();
    const attempts = await until(receipts, current => current.some(row => row.error && row.request.text === refused.text), 'unavailable native composer completed with an error', timeouts.overallMs);
    assert.ok(attempts.some(row => row.observation?.accepted === false && row.request.text === refused.text));
    assert.equal(rows()[0].nextAt, refused.nextAt);
    evidence.scenarios.push({id:'native-refusal-retains-deadline',outcome:'passed',stored:rows()[0]});
    await stop();
    result(await main.command(['reminder', 'recurring', 'remove', '--id', added.id]));
    assert.deepEqual(result(await main.command(['reminder', 'recurring', 'list'])), []);
    await start();
    assert.deepEqual(rows(), []);
    await stop();
    evidence.scenarios.push({id:'remove-survives-restart',outcome:'passed'});
  } finally {
    if (service && service.exitCode === null) await stop();
    evidence.receipts = await receipts();
    await saveEvidence();
  }
}
