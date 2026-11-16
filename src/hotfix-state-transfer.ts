import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackgroundRuntime, type ServiceStatus, type ServiceFailure } from './background-runtime.ts';
import { durable, mainRoute, processStart } from './hotfix-host.ts';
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
  const contextFor = (root: string) => productionStateContext(orchestratorRoot, join(root, 'src/production-entry.ts'),
    homeDirectory, 'cli', { ...inherited, RAF_QA_HOME: undefined });
  const runtimeFor = (selectedRoot: string) => {
    const root = realpathSync(selectedRoot);
    const environment = stateContextEnvironment(contextFor(root), inherited);
    delete environment.RAF_SEALED_CONFIGURATION_ROOT;
    environment.RAF_MAIN_PATH = root;
    environment.RAF_SERVICE_STARTER_PID = String(process.pid);
    environment.RAF_SERVICE_HOST_MODULE_PATH = join(root, 'src/production-service-ports.ts');
    const service = JSON.parse(readFileSync(join(orchestratorRoot, 'conf/raf.json'), 'utf8')).service;
    return createBackgroundRuntime({ ...service, stateDirectory: join(homeDirectory, '.raf'),
      socketPath: join(homeDirectory, '.raf/service.sock') }, {
      resolveMainPath: async () => root,
      spawn: (command, _args, settings) => spawn(command, [fileURLToPath(new URL('../scripts/hotfix-service-host.ts', import.meta.url)), root], {
        ...settings, env: environment,
      }),
    });
  };
  const requireSuccess = (result: ServiceStatus | ServiceFailure): ServiceStatus => {
    if (result.exitCode !== 0) throw new Error(`${result.reason}: ${result.details}`);
    return result;
  };
  return {
    stop: async root => { requireSuccess(await runtimeFor(root).stop()); },
    migrate: root => migrateHotfixState(contextFor(root)),
    start: async selectedRoot => {
      const root = realpathSync(selectedRoot);
      const status = requireSuccess(await runtimeFor(root).start());
      if (status.state !== 'ready' || status.mainPath !== root || !status.pid) throw new Error('Activated service did not start from the selected slot');
      const route = await mainRoute({ orchestratorRoot, qaHome: homeDirectory, environment: inherited, sandboxExecutable: 'codex' });
      if (route.cwd !== root) throw new Error('Activated service slot differs from published main');
      await durable(join(route.control, 'readers', randomUUID() + '.json'), {
        root, pid: status.pid, start: await processStart(status.pid),
      });
    },
    ready: async selectedRoot => {
      const root = realpathSync(selectedRoot);
      const status = requireSuccess(await runtimeFor(root).status());
      if (status.state !== 'ready' || status.mainPath !== root) throw new Error('Activated service is not ready in the selected slot');
    },
  };
}
