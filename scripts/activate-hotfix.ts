import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { userInfo } from 'node:os';
import { createHotfixServiceTransfer } from '../src/hotfix-state-transfer.ts';
import { activateHotfix, HotfixSnapshotChangedError, recoverHotfixActivation, verifyHotfixCandidate } from '../src/hotfix-activation.ts';
import type { HotfixHost } from '../src/hotfix-worktree.ts';

const [root, qaHome, candidate] = process.argv.slice(2);
try {
  if (!root || !qaHome || !candidate) throw new Error('Usage: node scripts/activate-hotfix.ts <orchestrator-root> <qa-home> <verified.json|--recover>');
  const host: HotfixHost = {
    orchestratorRoot: await fs.realpath(resolve(root)), qaHome: await fs.realpath(resolve(qaHome)),
    environment: { ...process.env }, sandboxExecutable: 'codex',
  };
  let result;
  if (candidate === '--recover') {
    result = await recoverHotfixActivation(host);
  } else {
    let proof = JSON.parse(await fs.readFile(resolve(candidate), 'utf8'));
    for (;;) {
      try {
        result = await activateHotfix(host, proof, {
          serviceTransfer: createHotfixServiceTransfer(host.orchestratorRoot, userInfo().homedir, process.env),
        });
        break;
      } catch (error) {
        if (error instanceof HotfixSnapshotChangedError && proof.verificationRequest && proof.verificationAttempts < 3) {
          proof = await verifyHotfixCandidate(host, proof.verificationRequest, proof.verificationAttempts);
          continue;
        }
        throw error;
      }
    }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + '\n');
  process.exitCode = 1;
}
