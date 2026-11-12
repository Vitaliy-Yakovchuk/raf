import { execFile } from 'node:child_process';
import { promises as fs, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const cwd = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = join(cwd, 'bin/raf.ts');

async function recipient(home: string, ready: string, received: string) {
  const root = process.env.RAF_ORCHESTRATOR_ROOT!;
  const config = JSON.parse(await fs.readFile(join(root, 'conf/raf.json'), 'utf8'));
  const marker = config.runnerProtocols.find((entry: { runner: string }) => entry.runner === 'claude').markers.ready[0];
  let input = '';
  let pending: string | undefined;
  let receipts = 0;
  const show = (text: string) => process.stdout.write('\x1b[2J\x1b[H' + text);
  const showReady = () => show(`Message receipts: ${receipts}\n${marker}\n$ `);
  process.stdout.write('\x1b[?2004h');
  showReady();
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', async data => {
    input += data.toString();
    const start = input.indexOf('\x1b[200~');
    const end = input.indexOf('\x1b[201~');
    if (start >= 0 && end > start) {
      pending = input.slice(start + 6, end);
      input = input.slice(end + 6);
      show(`$ [Pasted text #${receipts + 1} +${pending.split('\n').length - 1} lines]\n${marker}`);
    }
    if (pending !== undefined && /[\r\n]/u.test(input)) {
      await fs.writeFile(received, pending);
      pending = undefined;
      input = '';
      receipts++;
      showReady();
    }
  });
  process.stdin.resume();
  try {
    await execute(process.execPath, [cli, 'main', 'attach'], { cwd, env: { ...process.env, HOME: home, RAF_QA_HOME: home } });
    await fs.writeFile(ready, JSON.stringify({ ready: true }));
  } catch (error) {
    await fs.writeFile(ready, JSON.stringify({ error: String(error) }));
  }
}

async function smoke(message: string) {
  const home = await fs.mkdtemp(join(tmpdir(), 'raf-message-smoke-'));
  const socket = join(home, 'tmux.sock');
  const ready = join(home, 'ready.json');
  const received = join(home, 'received.txt');
  const env = { ...process.env, HOME: home, RAF_QA_HOME: home };
  const changes = watch(home);
  try {
    const readiness = new Promise<void>((accept, reject) => {
      changes.on('change', async () => {
        try {
          const state = JSON.parse(await fs.readFile(ready, 'utf8'));
          if (state.error) reject(new Error(state.error));
          else accept();
        } catch (error: any) {
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) reject(error);
        }
      });
    });
    await execute('tmux', ['-S', socket, 'new-session', '-d', '-s', 'qa-message', '-x', '200', '-y', '60', process.execPath, script, '--pane', home, ready, received], { cwd, env });
    await readiness;
    const { withProductionRuntime } = await import('../src/production-entry.ts');
    const { rafSystemCaller } = await import('../src/production-runtime.ts');
    const { runCli } = await import('../src/bootstrap.ts');
    const artifactPath = join(cwd, 'dist/catalog.json');
    const result = await withProductionRuntime({ orchestratorRoot: process.env.RAF_ORCHESTRATOR_ROOT!, homeDirectory: home, artifactPath }, async () => rafSystemCaller,
      runtime => runCli(['agent', 'message', '--to', 'main', '--text', message], artifactPath, runtime.handlers));
    if (result.exitCode !== 0) throw new Error(result.stderr);
    const receipt = JSON.parse(result.stdout);
    if (!receipt.accepted || !receipt.receiptId || await fs.readFile(received, 'utf8') !== `[raf] ${message}`) throw new Error('QA recipient did not acknowledge the smoke message');
    return receipt;
  } finally {
    changes.close();
    await execute('tmux', ['-S', socket, 'kill-server'], { env });
    await fs.rm(home, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--pane') {
  try {
    await recipient(process.argv[3], process.argv[4], process.argv[5]);
  } catch (error) {
    await fs.writeFile(process.argv[4], JSON.stringify({ error: String(error) }));
  }
} else {
  try {
    console.log(JSON.stringify(await smoke(process.argv[3])));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
