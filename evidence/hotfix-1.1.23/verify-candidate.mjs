import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { describeHotfixWorktree } from '../../src/hotfix-worktree.ts';
import { verifyHotfixCandidate } from '../../src/hotfix-activation.ts';

const [qaHome, mainAddress] = process.argv.slice(2);
if (!qaHome || !mainAddress) throw new Error('Usage: node verify-candidate.mjs <prepared-qa-home> <qa-main-address>');
const host = {
  orchestratorRoot: '/srv/dev/work/orchestrator', qaHome: await realpath(qaHome),
  environment: { ...process.env }, sandboxExecutable: 'codex',
};
const workspace = await describeHotfixWorktree(host, `frcl-1.1.23-${randomUUID()}`);
const candidate = await verifyHotfixCandidate(host, {
  workspace, mainAddress, message: 'Hotfix 1.1.23 activation smoke',
  regression: {
    executable: process.execPath,
    args: [workspace.cwd + '/bin/raf.ts', 'test', 'run', '--project', 'raf', '--phase', 'hotfix', '--group', 'fix-raf-cli-live-latency/test-disk-admission'],
  },
});
process.stdout.write(candidate.evidencePath + '\n');
