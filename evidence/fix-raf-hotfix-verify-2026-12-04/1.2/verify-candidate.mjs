import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyHotfixCandidate } from '../../../src/hotfix-activation.ts';
import { describeHotfixWorktree } from '../../../src/hotfix-worktree.ts';

const orchestratorRoot = await realpath('/srv/dev/work/orchestrator');
const qaHome = await realpath(process.argv[2]);
const host = { orchestratorRoot, qaHome, environment: process.env, sandboxExecutable: 'codex' };
const workspace = await describeHotfixWorktree(host, `frhv-1.2-${randomUUID()}`);
const candidate = await verifyHotfixCandidate(host, {
  workspace,
  mainAddress: 'main',
  message: 'Hotfix verifier delivery smoke',
  regression: {
    executable: process.execPath,
    args: [join(workspace.cwd, 'bin/raf.ts'), 'test', 'run', '--project', 'raf', '--phase', 'hotfix',
      '--group', 'fix-raf-hotfix-verify-2026-12-04/verify', '--files', 'test/hotfix-verifier-regression.test.ts'],
  },
});
console.log(JSON.stringify({ commit: candidate.commit, evidencePath: candidate.evidencePath }));
