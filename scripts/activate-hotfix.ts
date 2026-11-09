import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { activateHotfix, recoverHotfixActivation } from '../src/hotfix-activation.ts';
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
    const proof = JSON.parse(await fs.readFile(resolve(candidate), 'utf8'));
    for (;;) {
      try {
        result = await activateHotfix(host, proof);
        break;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'MAIN_SLOT_BUSY') throw error;
        const config = JSON.parse(await fs.readFile(join(host.orchestratorRoot, 'conf/raf.json'), 'utf8'));
        await setTimeout(config.service.hostTickIntervalMs);
      }
    }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + '\n');
  process.exitCode = 1;
}
