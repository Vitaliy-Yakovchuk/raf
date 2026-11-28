import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import type { RuntimeContext } from './app-runtime.ts';
import type { AdapterCommandExecutor } from './agent-adapters.ts';
import { loadCompiledCatalog } from './compiled-catalog.ts';
import { openStateStore } from './state-store.ts';
import { productionStateContext, stateFailure } from './state-migration-guard.ts';
import { RafCostRuntime, rafCostBoundary } from './raf-cost-runtime.ts';
import { retainHotfixGeneration } from './hotfix-activation.ts';

export async function reconcileReportWithWorker(context: RuntimeContext, runId: string, execute: AdapterCommandExecutor): Promise<void> {
  const result = await execute({
    executable: process.execPath,
    args: ['--input-type=module', '-e',
      `const m = await import(${JSON.stringify(import.meta.url)}); await m.runReportRecoveryWorker(JSON.parse(process.argv[1]), process.argv[2]);`,
      JSON.stringify(context), runId],
  });
  if (result.exitCode !== 0) throw new Error(`Report recovery worker failed for ${runId}: ${result.stderr}`);
}

export async function runReportRecoveryWorker(input: Omit<RuntimeContext, 'resolveCaller'>, runId: string): Promise<void> {
  const started = rafCostBoundary();
  const stateContext = productionStateContext(input.orchestratorRoot, fileURLToPath(import.meta.url), homedir(), 'worker');
  if (input.statePath !== stateContext.statePath || input.tmpRoot !== stateContext.tmpRoot) {
    throw stateFailure('STATE_CONTEXT_REFUSED', 'Report recovery state/tmp paths differ from selected HOME');
  }
  const lease = await retainHotfixGeneration({ orchestratorRoot: input.orchestratorRoot, qaHome: homedir(), environment: {}, sandboxExecutable: 'codex' }, fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, ''));
  try {
    const sqliteStarted = rafCostBoundary();
    const store = openStateStore(stateContext.statePath, { context: stateContext });
    const costs = new RafCostRuntime(store, { scope: 'worker', command: null }, input.orchestratorRoot, 'reconciliation', started, sqliteStarted);
    try {
      costs.install();
      const { reconcileProductionReports } = await import('./production-runtime.ts');
      await reconcileProductionReports(store, { ...input, stateContext, resolveCaller: async () => undefined }, loadCompiledCatalog(input.artifactPath), runId);
    } finally {
      costs.finish();
      store.close();
    }
  } finally {
    await lease?.release();
  }
}
