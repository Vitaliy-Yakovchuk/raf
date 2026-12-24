import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { migrateState } from './state-migration.ts';
import { stateFailure, verifyStateContext, type StateContext } from './state-migration-guard.ts';
import { inspectStateSchema } from './state-schema.ts';
import { STATE_SCHEMA_VERSION } from './state-store.ts';
import type { TestRunGroupKey, TestRunStatePort } from './test-runs.ts';

export function unitTestHome(root: string, key: TestRunGroupKey): string {
  const owner = join(realpathSync('/tmp'), `raf-unit-${process.getuid?.() ?? 'user'}`);
  return join(owner, createHash('sha256').update(JSON.stringify([root, key.project, key.workspace])).digest('hex'));
}

export async function prepareUnitTestState(context: StateContext, key: TestRunGroupKey): Promise<void> {
  verifyStateContext(context);
  const expectedHome = unitTestHome(context.orchestratorRoot, key);
  const owner = dirname(expectedHome);
  if (context.mode !== 'qa' || context.homeDirectory !== expectedHome) {
    throw stateFailure('STATE_CONTEXT_REFUSED', 'Only the owned test-run QA HOME may be prepared automatically');
  }
  for (const path of [owner, expectedHome, dirname(context.statePath)]) {
    if (!existsSync(path)) continue;
    const identity = lstatSync(path);
    if (realpathSync(path) !== path || !identity.isDirectory() || identity.uid !== process.getuid?.() || (identity.mode & 0o077) !== 0 && path !== dirname(context.statePath)) {
      throw stateFailure('STATE_CONTEXT_REFUSED', `Unit state directory is not owned or private: ${path}`);
    }
  }
  for (const path of [context.statePath, context.statePath + '-wal', context.statePath + '-shm']) {
    if (!existsSync(path)) continue;
    const identity = lstatSync(path);
    if (!identity.isFile() || identity.nlink !== 1 || identity.uid !== process.getuid?.()) {
      throw stateFailure('STATE_CONTEXT_REFUSED', `Unit state file is not exclusively owned: ${path}`);
    }
  }
  if (!existsSync(context.statePath)) return;
  const version = inspectStateSchema(context.statePath).version;
  if (version <= 0 || version >= STATE_SCHEMA_VERSION) return;
  await migrateState({ context, statePath: context.statePath, fromVersion: version, toVersion: STATE_SCHEMA_VERSION,
    backupPath: `${context.statePath}.pre-v${version}-${randomUUID()}.sqlite` });
}

export async function cleanupUnitTestArtifacts(context: StateContext, key: TestRunGroupKey, state: TestRunStatePort): Promise<void> {
  const home = unitTestHome(context.orchestratorRoot, key);
  const owner = dirname(home);
  if (context.mode !== 'qa' || context.homeDirectory !== home || context.tmpRoot !== join(home, '.raf', 'tmp')) return;
  await state.transaction(tx => {
    if (tx.list(key.project, key.workspace).some(group => group.inFlight)) return;
    for (const path of [owner, home, join(home, '.raf')]) {
      if (!existsSync(path)) return;
      const identity = lstatSync(path);
      if (!identity.isDirectory() || identity.isSymbolicLink() || realpathSync(path) !== path || identity.uid !== process.getuid?.()) return;
    }
    for (const path of [context.tmpRoot, join(home, '.npm')]) {
      if (!existsSync(path)) continue;
      const identity = lstatSync(path);
      if (identity.isDirectory() && !identity.isSymbolicLink() && identity.uid === process.getuid?.()) rmSync(path, { recursive: true });
    }
  });
}
