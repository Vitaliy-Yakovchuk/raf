import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { claudeMessageStaging } from '../src/claude-message-staging.ts';
import type { AdapterCommandExecutor } from '../src/agent-adapters.ts';

test('tmux records the pending Claude paste after the delivery client is killed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'raf-claude-paste-'));
  const socket = join(directory, 'tmux');
  const tmux = (args: readonly string[], stdin?: string) => new Promise<{
    exitCode: number; stdout: string; stderr: string;
  }>(resolve => {
    const child = execFile('tmux', ['-S', socket, ...args], (error, stdout, stderr) => {
      resolve({ exitCode: error ? Number(error.code) || 1 : 0, stdout, stderr });
    });
    if (stdin !== undefined) child.stdin!.end(stdin);
  });
  const execute: AdapterCommandExecutor = ({ args, stdin }) => tmux(args, stdin);
  try {
    const session = await tmux(['-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id} #{pane_pid}', 'cat']);
    assert.equal(session.exitCode, 0, session.stderr);
    const [pane, pid] = session.stdout.trim().split(' ');
    const target = { socket, pane, panePid: Number(pid), key: 'interruption', pollMs: 2 };
    const staging = claudeMessageStaging(execute, target);
    const worker = join(directory, 'client.mjs');
    await writeFile(worker, `
      import { execFile } from 'node:child_process';
      import { claudeMessageStaging } from ${JSON.stringify(new URL('../src/claude-message-staging.ts', import.meta.url).href)};
      const target = ${JSON.stringify(target)};
      await claudeMessageStaging(({ args, stdin }) => new Promise((resolve) => {
        if (args.includes('run-shell')) {
          args = [...args];
          const tmux = 'tmux -S ' + JSON.stringify(target.socket);
          const pause = tmux + ' wait-for -S capture-paused; ' + tmux + ' wait-for allow-capture';
          args[args.length - 1] = args.at(-1).replace('then sleep', 'then ' + pause + '; sleep');
        }
        const child = execFile('tmux', ['-S', target.socket, ...args], (error, stdout, stderr) => {
          resolve({ exitCode: error ? 1 : 0, stdout, stderr });
        });
        if (args.includes('run-shell')) process.send(child.pid);
        if (stdin !== undefined) child.stdin.end(stdin);
      }), target).paste('raf paste awaiting Enter');
    `);
    const client = fork(worker, { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(client, 'exit');
    try {
      const paused = Promise.all([tmux(['wait-for', 'capture-paused']), once(client, 'message')]);
      const stage = await Promise.race([paused, exited.then(() => null)]);
      assert.ok(stage);
      const [capture, [tmuxClientPid]] = stage;
      assert.equal(capture.exitCode, 0, capture.stderr);
      assert.equal(await staging.isPasting(), true);
      assert.equal(await staging.read(), null);
      process.kill(tmuxClientPid, 'SIGKILL');
    } finally {
      client.kill('SIGKILL');
      await exited;
      await tmux(['wait-for', '-S', 'allow-capture']);
    }
    while (await staging.isPasting()) await delay(target.pollMs);
    assert.match(await staging.read() ?? '', /raf paste awaiting Enter/u);
  } finally {
    await tmux(['kill-server']);
    await rm(directory, { recursive: true, force: true });
  }
});
