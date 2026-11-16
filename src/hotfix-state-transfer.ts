import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { migrateState, type StateMigrationPorts, type StateMigrationResult } from './state-migration.ts';
import { productionStateContext, stateContextEnvironment, stateFailure, type StateContext } from './state-migration-guard.ts';
import { inspectStateSchema } from './state-schema.ts';
import { STATE_SCHEMA_VERSION } from './state-store.ts';

export interface HotfixServiceTransfer {
  stop(root: string): Promise<void>;
  migrate(root: string): Promise<unknown>;
  start(root: string): Promise<void>;
  ready(root: string): Promise<void>;
}

export async function migrateHotfixState(context: StateContext, ports?: StateMigrationPorts): Promise<StateMigrationResult | undefined> {
  if (!existsSync(context.statePath)) return;
  const schema = inspectStateSchema(context.statePath);
  if (schema.version > STATE_SCHEMA_VERSION || schema.version === 0 && schema.objects) {
    throw stateFailure('STATE_SCHEMA_UNSUPPORTED', 'Hotfix cannot transfer an unknown or newer state schema');
  }
  if (schema.version === 0 || schema.version === STATE_SCHEMA_VERSION) return;
  const directory = join(dirname(context.statePath), 'backups');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return migrateState({ context, statePath: context.statePath, fromVersion: schema.version,
    toVersion: STATE_SCHEMA_VERSION, backupPath: join(directory, `before-hotfix-v${schema.version}-${randomUUID()}.sqlite`) }, ports);
}

export function createHotfixServiceTransfer(orchestratorRoot: string, homeDirectory: string, inherited: NodeJS.ProcessEnv): HotfixServiceTransfer {
  const execute = promisify(execFile);
  const contextFor = (root: string) => productionStateContext(orchestratorRoot, join(root, 'src/production-entry.ts'),
    homeDirectory, 'cli', { ...inherited, RAF_QA_HOME: undefined });
  const runService = async (root: string, action: string) => {
    const environment = stateContextEnvironment(contextFor(root), inherited);
    delete environment.RAF_MAIN_PATH;
    delete environment.RAF_SEALED_CONFIGURATION_ROOT;
    environment.RAF_ORCHESTRATOR_ROOT = orchestratorRoot;
    const result = await execute(process.execPath, [join(root, 'bin/raf.ts'), 'service', action], {
      cwd: root, env: environment, maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(result.stdout);
  };
  return {
    stop: async root => { await runService(root, 'stop'); },
    migrate: root => migrateHotfixState(contextFor(root)),
    start: async root => { await runService(root, 'start'); },
    ready: async root => {
      if ((await runService(root, 'status')).state !== 'ready') throw new Error('Activated service is not ready');
    },
  };
}
