import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyHotfixCandidate } from '../../../src/hotfix-activation.ts';
import { describeHotfixWorktree } from '../../../src/hotfix-worktree.ts';

const orchestratorRoot = await realpath('/srv/dev/work/orchestrator');
const qaHome = await realpath(process.argv[2]);
const host = { orchestratorRoot, qaHome, environment: process.env, sandboxExecutable: 'codex' };
const workspace = await describeHotfixWorktree(host, `frcrh-1.2-${randomUUID()}`);
const candidate = await verifyHotfixCandidate(host, {
  workspace,
  mainAddress: 'main',
  message: 'Claude readiness hotfix delivery smoke',
  regression: {
    executable: process.execPath,
    args: [
      join(workspace.cwd, 'bin/raf.ts'), 'test', 'run', '--project', 'raf', '--phase', 'hotfix',
      '--group', 'fix-raf-claude-readiness-hang-2026-12-05/readiness',
      '--files', 'test/claude-status-readiness.test.ts', 'test/grok-usage-dialog-readiness.test.ts',
    ],
  },
});
console.log(JSON.stringify({ commit: candidate.commit, evidencePath: candidate.evidencePath }));
