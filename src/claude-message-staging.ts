import type { AdapterCommandExecutor } from './agent-adapters.ts';

const shellWord = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

export function claudeMessageStaging(execute: AdapterCommandExecutor, target: {
  socket: string; pane: string; panePid: number; key: string; pollMs: number;
}) {
  const { socket, pane, panePid, key, pollMs } = target;
  const buffer = `raf-message-${key}`;
  const draft = `${buffer}-draft`;
  const gate = `${buffer}-paste`;
  const tmux = (args: string[], stdin?: string) => execute({ executable: 'tmux', args, stdin });
  const checked = async (args: string[], stdin?: string) => {
    const result = await tmux(args, stdin);
    if (result.exitCode !== 0) throw new Error(`Claude message staging failed during ${args[0]}`);
    return result.stdout;
  };
  const shellTmux = (...args: string[]) => ['tmux', '-u', '-S', socket, ...args].map(shellWord).join(' ');
  const waitForPaste = () => checked(['wait-for', '-L', gate, ';', 'wait-for', '-U', gate]);
  const read = async () => {
    const result = await tmux(['show-buffer', '-b', draft]);
    if (result.exitCode === 0) return result.stdout;
    if (result.stderr.trim() === `no buffer ${draft}`) return null;
    throw new Error('Claude message staging could not read the recorded draft');
  };
  const readAfterPaste = async () => {
    await waitForPaste();
    return read();
  };

  return {
    read,
    waitForPaste,
    async paste(message: string, beforeEnter?: () => Promise<void>) {
      if (await read() !== null) await checked(['delete-buffer', '-b', draft]);
      await checked(['load-buffer', '-b', buffer, '-'], message);
      const capture = shellTmux('capture-pane', '-b', draft, '-t', pane);
      const paste = shellTmux('paste-buffer', '-d', '-p', '-b', buffer, '-t', pane);
      const verify = shellTmux('display-message', '-p', '-t', pane, '##{pane_pid}');
      const unlock = shellTmux('wait-for', '-U', gate);
      const stage = `trap ${shellWord(unlock)} EXIT; `
        + `if [ "$(${verify})" = ${shellWord(String(panePid))} ] && ${paste}; `
        + `then sleep ${pollMs / 1000}; ${capture}; fi >/dev/null 2>&1; exit 0`;
      await checked(['wait-for', '-L', gate, ';', 'run-shell', '-b', stage]);
      if (await readAfterPaste() === null) throw new Error('Claude message staging did not capture the pasted draft');
      await beforeEnter?.();
      await checked(['send-keys', '-t', pane, 'Enter']);
    },
  };
}
