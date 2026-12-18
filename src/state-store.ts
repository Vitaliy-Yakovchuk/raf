import { createRecurringReminderRepository, type RecurringReminderRepository } from './recurring-reminders.ts';
import { readDatabaseTable } from './database-table.ts';
import { recordReminderDeliveryAttempt, type ReminderDeliveryAttempt } from './reminder-delivery-diagnostics.ts';
import { initializeHealthSummary, readHealthSummary, saveHealthSummary, readHealthSources, recordHealthEvent, recordHealthRefusal } from './health-summary-storage.ts';
import type { HealthSummaryTransaction, HealthSummaryEvent, HealthSummaryDeliveryIssue } from './health-summary.ts';
import { initializeHealthCpu, readHealthCpu, saveHealthCpu, recordHealthCpuCoverage, recordHealthCpuCoverageBatch, healthCpuReading, resetHealthCpuWindow } from './health-cpu-storage.ts';
import type { RafHealthCpuProfileReading, RafHealthCpuTransaction } from './health-cpu.ts';
import { aggregateRafCostSample, mergeRafCostRows, type RafCostProfileRepository, type RafCostSample, type RafCostProfileSnapshot, type RafCostRow } from './raf-cost-profile.ts';
import { initializeForcedCloseMetricsInTransaction, recordForcedCloseFinalizationInTransaction, recordForcedCloseRefusalInTransaction, readForcedCloseMetrics, type ForcedCloseMetricsSnapshot } from './forced-close-metrics.ts';
import { readRafCostPolicy } from './raf-cost-runtime.ts';
import { initializeResourceUsage } from './resource-usage.ts';
import { accountSessionUsage } from './resource-usage-runtime.ts';
import type { LaunchQueueTransaction, LaunchQueueState } from './launch-queue-events.ts';
import type { ResourceWaitLastGrant } from './resource-wait-protocol.ts';
import type { ReportRejectionSnapshot } from './report-rejection.ts';
import type { TaskReservationSet } from "./task-reservations.ts";
import type { PendingEvent } from "./event-registry.ts";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { admitStateStore, stateFailure } from "./state-migration-guard.ts";
import { inspectStateSchema } from './state-schema.ts';
import { ReminderService, type Reminder, type ReminderRepository, type ReminderTransaction } from "./reminders.ts";
import type { ReminderSessionEffect } from "./reminder-repository.ts";
import type { SessionRepository, SessionTransaction, SessionRecord, PendingIntent, AdmissionReservation } from "./session-state.ts";
import { createResultNotice, createReportRejectionNotice, type ResultNotice } from './launcher-notice.ts';
import { settleStartupContextReview } from './startup-context.ts';

export type RunnerInitialState = { id: string; initialEnabled: boolean };

export type QuotaState = {
  snapshot: unknown;
  observedAt: string | null;
  lastAttemptAt: string;
  error: string | null;
};

export type CommandTiming = { averageMs: number; updatedAt: string };

type TaskReservationTransaction = SessionTransaction & {
  listTaskReservations(): TaskReservationSet[];
  putTaskReservation(reservation: TaskReservationSet): void;
  deleteTaskReservation(runId: string): void;
};

export type ReminderDeliveryMark = { reminderId: string; key: string; receiptId: string; deliveredAt: string };

export type DeliveryClaimOwner = { token: string; pid: number; processStart: string | null };

export type DeliveryOwnerProbe = (owner: DeliveryClaimOwner) => boolean;

export function reminderDeliveryKey(reminder: Pick<Reminder, 'assignedTo' | 'text' | 'at'>): string {
  return JSON.stringify([reminder.assignedTo, reminder.text, reminder.at]);
}

export interface StateStore {
  readonly startupContextDatabase: DatabaseSync;
  resultNotices: {
    stageReportDiagnostic(runId: string, reason: string): void;
    stageReportRejection(runId: string, snapshot: ReportRejectionSnapshot): void;
    list(): ResultNotice[];
    delete(ids: readonly string[]): void;
    claim(id: string, owner: DeliveryClaimOwner, claimedAt: string, isOwnerAlive: DeliveryOwnerProbe): ResultNotice | undefined;
    complete(id: string, token: string, error: string | null): void;
  };
  reminderDeliveries: {
    recordAttempt(value: ReminderDeliveryAttempt): void;
    get(reminderId: string): ReminderDeliveryMark | undefined;
    mark(value: ReminderDeliveryMark): boolean;
    claim(reminderId: string, owner: DeliveryClaimOwner, claimedAt: string, isOwnerAlive: DeliveryOwnerProbe): { reminder: Reminder; key: string } | undefined;
    confirm(value: ReminderDeliveryMark, token: string): boolean;
    release(reminderId: string, token: string): void;
  };
  eventRepository: { transaction<T>(action: (tx: LaunchQueueTransaction) => T, mode?: 'read'): T };
  claimResourceWaitEpoch(epoch: string): void;
  readResourceWaitGrant(): ResourceWaitLastGrant | null;
  commitResourceWaitGrant(change: { expectedEpoch: string; previous: ResourceWaitLastGrant | null; next: ResourceWaitLastGrant }): 'committed' | 'not-committed';
  getResourceWaitLastGrant(): number | null;
  saveResourceWaitLastGrant(at: number): void;
  taskReservationRepository: { transaction<T>(action: (tx: TaskReservationTransaction) => T, mode?: 'read'): T };
  sessionRepository: SessionRepository;
  reminderRepository: ReminderRepository;
  recurringReminders: RecurringReminderRepository;
  close(): void;
  getRunnerEnabled(id: string): boolean | undefined;
  initializeRunners(entries: RunnerInitialState[]): void;
  setRunnerEnabled(id: string, enabled: boolean): void;
  setQuotaSnapshot(runner: string, value: unknown, observedAt: string, attempt?: { attemptedAt: string; error: string | null }): void;
  recordQuotaError(runner: string, message: string, attemptedAt: string): void;
  getQuota(runner: string): QuotaState | undefined;
  acquireQuotaLease(key: string, token: string, pid: number, expiresAt: string, isStale: (holder: { pid: number; expiresAt: string }) => boolean): boolean;
  releaseQuotaLease(key: string, token: string): void;
  recordCommandDuration(command: string, durationMs: number, alpha: number): void;
  getCommandTiming(command: string): CommandTiming | undefined;
  costProfileRepository: RafCostProfileRepository;
  recordCostSample(sample: RafCostSample): void;
  mergeCostContribution(row: RafCostRow): void;
  mergeCostContributions?(rows: readonly RafCostRow[]): void;
  readCostProfile(): RafCostProfileSnapshot;
  healthCpu: {
    domain(): { rafInstanceId: string; since: string };
    readProfile(): RafHealthCpuProfileReading;
    transaction<T>(action: (tx: RafHealthCpuTransaction) => T): T;
    interval(token: string, startedAt: string | null): void;
    coverage(startedAt: string | null): void;
  };
  healthSummary: {
    readState(): import('./health-summary.ts').HealthSummaryState;
    transaction<T>(action: (tx: HealthSummaryTransaction) => T): T;
    claim(key: string, owner: DeliveryClaimOwner, at: string, alive: DeliveryOwnerProbe): { event: HealthSummaryEvent; recipientRunId: string } | undefined;
    complete(key: string, token: string, accepted: boolean): void;
    uncertainDeliveries(): HealthSummaryDeliveryIssue[];
  };
  recordHealthRefusal(code: string, stage: string, details?: Partial<Pick<import('./health-summary.ts').HealthRefusalDiagnostic, 'command' | 'source' | 'sourceCode' | 'reason'>>): void;
  readForcedCloseMetrics(readAt?: string): ForcedCloseMetricsSnapshot;
  recordForcedCloseRefusal(code: string, observedAt: string): void;
}

export const STATE_SCHEMA_VERSION = 20;
export const STATE_SCHEMA_SUPPORTED_VERSIONS = [17, 18, 19, 20] as const;

export async function retryStateOperation<T>(action: () => T, budget: { transitionMs: number; pollMs: number }): Promise<T> {
  if (![budget.transitionMs, budget.pollMs].every(value => Number.isFinite(value) && value > 0)) throw new Error('SQLite retry requires a positive transition and polling budget');
  const deadline = Date.now() + budget.transitionMs;
  let warned = false;
  for (;;) {
    try { return action(); }
    catch (error) {
      const source = error as { code?: string; errcode?: number };
      if (!source?.code?.startsWith('ERR_SQLITE') || ![5, 6].includes((source.errcode ?? 0) & 255)) throw error;
      if (!warned && Date.now() >= deadline) { warned = true; process.stderr.write(`Warning: SQLite operation still busy after ${budget.transitionMs} ms; retrying\n`); }
      await new Promise(resolve => setTimeout(resolve, budget.pollMs));
    }
  }
}

export function isReadOnlySqliteError(error: unknown): boolean {
  const sqliteError = error as { code?: string; errcode?: number } | null;
  const primaryCode = (sqliteError?.errcode ?? 0) & 255;
  return sqliteError?.code === 'ERR_SQLITE_ERROR' && primaryCode === 8; // SQLITE_READONLY
}

export function warnReadOnlySqliteError(error: unknown, operation: string): void {
  if (!isReadOnlySqliteError(error)) throw error;
  process.emitWarning(`${operation}: ${(error as Error).message}`);
}

export function openStateStore(path: string, options?: import('./state-migration-guard.ts').StateStoreOpenOptions): StateStore {
  if (typeof path !== "string" || path.trim() === "") {
    throw new Error("An explicit database path is required");
  }

  const checkPaths = options?.context ? admitStateStore(options.context) : undefined;
  const checkContext = () => checkPaths?.();
  checkContext();
  const permit = options?.transfer;
  if (permit && (permit.toVersion !== STATE_SCHEMA_VERSION || !Number.isSafeInteger(permit.fromVersion) ||
      permit.fromVersion < 1 || permit.fromVersion >= permit.toVersion)) {
    throw stateFailure('STATE_SCHEMA_UNSUPPORTED', 'Unsupported transfer versions or downgrade');
  }
  if (permit && (path === ':memory:' || permit.statePath !== path || !requireAbsolute(path))) {
    throw stateFailure('STATE_MIGRATION_CONFLICT', 'Transfer permit must name this exact absolute state path');
  }
  function requireAbsolute(value: string) { return resolve(value) === value; }
  const checkVersion = ({ version, objects }: { version: number; objects: unknown }) => {
    if (!Number.isSafeInteger(version) || version < 0 || version > STATE_SCHEMA_VERSION || version === 0 && objects) {
      throw stateFailure('STATE_SCHEMA_UNSUPPORTED', `Unsupported state schema at ${path}: version ${version}; target ${STATE_SCHEMA_VERSION}`);
    }
    if (permit && version !== permit.fromVersion && version !== permit.toVersion) {
      throw stateFailure('STATE_MIGRATION_CONFLICT', `State ${path} is at ${version}; expected ${permit.fromVersion} or ${permit.toVersion}`);
    }
    if (!permit && version > 0 && !STATE_SCHEMA_SUPPORTED_VERSIONS.some(supported => supported === version)) {
      throw stateFailure('STATE_MIGRATION_REQUIRED', `State ${path} is at version ${version}; explicit migration to ${STATE_SCHEMA_VERSION} required`);
    }
    return version;
  };
  const checkSchema = (database: DatabaseSync) => checkVersion({
    version: Number(database.prepare('PRAGMA user_version').get()?.user_version),
    objects: database.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get(),
  });
  if (path !== ':memory:' && existsSync(path)) {
    checkContext();
    checkVersion(inspectStateSchema(path));
  }


  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  checkContext();
  let contention: { busyTimeoutMs: number; timeoutMs: number; retryDelayMs: number };
  try {
    contention = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8')).state?.contention;
    if (!contention || !['busyTimeoutMs', 'timeoutMs', 'retryDelayMs'].every(key => Number.isSafeInteger(contention[key]) && contention[key] > 0) ||
        contention.busyTimeoutMs > contention.timeoutMs || contention.retryDelayMs > contention.timeoutMs) throw new Error('Invalid contention policy');
  } catch (error) {
    throw stateFailure('CONFIGURATION_INVALID', `Invalid conf/raf.json#/state/contention: ${(error as Error).message}`);
  }
  let transactionDepth = 0;
  let lockWait: { started: number; warned: boolean } | undefined;
  const lockSleeper = new Int32Array(new SharedArrayBuffer(4));
  const lockContention = (error: unknown): error is { code?: string; errcode?: number; message?: string } => {
    const source = error as { code?: string; errcode?: number };
    return !!source?.code?.startsWith('ERR_SQLITE') && [5, 6].includes((source.errcode ?? 0) & 255);
  };
  function operation<T>(name: string, action: () => T): T {
    const owner = lockWait === undefined;
    if (owner) lockWait = { started: performance.now(), warned: false };
    const wait = lockWait;
    try {
      for (;;) {
        try {
          return action();
        } catch (error) {
          const source = error as { code?: string; errcode?: number; message?: string };
          if (lockContention(error)) {
            if (transactionDepth > 0) throw error;
            if (!wait.warned && performance.now() - wait.started >= contention.timeoutMs) {
              wait.warned = true;
              process.stderr.write(`Warning: state store phase=lock operation=${name} sqlite=${source.errcode ?? source.code} still waiting after ${contention.timeoutMs} ms\n`);
            }
            Atomics.wait(lockSleeper, 0, 0, contention.retryDelayMs);
            continue;
          }
          if (source?.code?.startsWith("ERR_SQLITE")) {
            throw Object.assign(new Error(`State store ${name} failed (SQLite ${source.errcode ?? source.code}): ${source.message ?? String(error)}`, { cause: error }), {
              code: source.code,
              errcode: source.errcode,
              operation: name,
            });
          }
          throw error;
        }
      }
    } finally {
      if (owner) lockWait = undefined;
    }
  }
  const db = operation("open", () => new DatabaseSync(path, { timeout: contention.timeoutMs }));
  try {
    checkContext();
    checkSchema(db);
  } catch (error) { db.close(); throw error; }
  function transaction<T>(action: () => T, immediate = true): T {
    const savepoint = transactionDepth ? `raf_nested_${transactionDepth}` : null;
    db.exec(savepoint ? `SAVEPOINT ${savepoint}` : immediate ? "BEGIN IMMEDIATE" : "BEGIN");
    transactionDepth++;
    try {
      const result = action();
      if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("State transactions must be synchronous");
      db.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec(savepoint ? `ROLLBACK TO ${savepoint}` : "ROLLBACK");
        if (savepoint) db.exec(`RELEASE ${savepoint}`);
      } catch {                                      }
      throw error;
    } finally { transactionDepth--; }
  }

  try {
    operation("initialize", () => {


      const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
      checkSchema(db);
      if (version() === 0 || permit && version() < STATE_SCHEMA_VERSION) {
        transaction(() => {

          checkContext();
          const current = checkSchema(db);
          if (current === STATE_SCHEMA_VERSION) return;
          if (current === 0) {
          db.exec(`
            CREATE TABLE runners (
              id TEXT PRIMARY KEY NOT NULL,
              enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
            ) STRICT;
            CREATE TABLE quotas (
              runner TEXT PRIMARY KEY NOT NULL,
              snapshot TEXT,
              observed_at TEXT,
              last_attempt_at TEXT NOT NULL,
              error TEXT
            ) STRICT;
            CREATE TABLE command_timings (
              command TEXT PRIMARY KEY NOT NULL,
              average_ms REAL NOT NULL CHECK(average_ms >= 0),
              updated_at TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 1;
          `);
          options?.afterMigrationStep?.(1);
          }
          if (current < 2) { db.exec(`
            CREATE TABLE sessions (
              run_id TEXT PRIMARY KEY NOT NULL,
              address_id TEXT NOT NULL,
              state TEXT NOT NULL CHECK(state IN ('reserved', 'running', 'exited', 'finished')),
              finished_at TEXT,
              payload TEXT NOT NULL
            ) STRICT;
            CREATE UNIQUE INDEX sessions_active_address ON sessions(address_id) WHERE state != 'finished';
            CREATE INDEX sessions_retention ON sessions(state, finished_at);
            CREATE TABLE admission_reservations (
              run_id TEXT PRIMARY KEY NOT NULL,
              payload TEXT NOT NULL
            ) STRICT;
            CREATE TABLE pending_intents (
              id TEXT PRIMARY KEY NOT NULL,
              payload TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 2;
          `); options?.afterMigrationStep?.(2); }
          if (current < 3) { db.exec(`
            CREATE TABLE reminders (
              id TEXT PRIMARY KEY NOT NULL,
              created_for TEXT NOT NULL,
              assigned_to TEXT NOT NULL,
              at TEXT NOT NULL,
              state TEXT NOT NULL CHECK(state IN ('pending', 'active', 'closed')),
              closed_at TEXT,
              payload TEXT NOT NULL
            ) STRICT;
            CREATE INDEX reminders_due ON reminders(state, at);
            CREATE INDEX reminders_retention ON reminders(state, closed_at);
            PRAGMA user_version = 3;
          `); options?.afterMigrationStep?.(3); }
          if (current < 4) { db.exec(`
            ALTER TABLE pending_intents ADD COLUMN run_id TEXT;
            UPDATE pending_intents SET run_id = json_extract(payload, '$.runId');
            PRAGMA user_version = 4;
          `); options?.afterMigrationStep?.(4); }
          if (current < 5) { db.exec(`
            CREATE TABLE task_reservation_runs (
              run_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(run_id) ON DELETE CASCADE,
              address_id TEXT NOT NULL,
              fence TEXT UNIQUE NOT NULL,
              revision INTEGER NOT NULL CHECK(revision >= 0),
              machine_id TEXT NOT NULL,
              boot_id TEXT NOT NULL,
              stage TEXT NOT NULL CHECK(stage IN ('starting', 'handoff', 'running')),
              starter TEXT NOT NULL,
              wrapper TEXT,
              agent TEXT
            ) STRICT;
            CREATE TABLE task_reservations (
              project TEXT NOT NULL,
              change_instance TEXT NOT NULL,
              task_id TEXT NOT NULL,
              change_id TEXT NOT NULL,
              fingerprint TEXT NOT NULL,
              run_id TEXT NOT NULL REFERENCES task_reservation_runs(run_id) ON DELETE CASCADE,
              PRIMARY KEY(project, change_instance, task_id)
            ) STRICT;
            CREATE INDEX task_reservations_run ON task_reservations(run_id);
            CREATE TRIGGER task_reservations_session_finished AFTER UPDATE OF state ON sessions
              WHEN NEW.state = 'finished' BEGIN
                DELETE FROM task_reservation_runs WHERE run_id = NEW.run_id;
              END;
            PRAGMA user_version = 5;
          `); options?.afterMigrationStep?.(5); }
          if (current < 6) { db.exec(`
            CREATE TABLE resource_wait_state (
              singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
              last_grant REAL NOT NULL
            ) STRICT;
            PRAGMA user_version = 6;
          `); options?.afterMigrationStep?.(6); }
          if (current < 7) { db.exec(`
            CREATE TABLE quota_leases (
              key TEXT PRIMARY KEY NOT NULL,
              token TEXT NOT NULL,
              pid INTEGER NOT NULL,
              expires_at TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 7;
          `); options?.afterMigrationStep?.(7); }
          if (current < 8) { db.exec(`
            CREATE TABLE reminder_deliveries (
              reminder_id TEXT PRIMARY KEY NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
              delivery_key TEXT NOT NULL,
              receipt_id TEXT NOT NULL,
              delivered_at TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 8;
          `); options?.afterMigrationStep?.(8); }
          if (current < 9) { db.exec(`
            CREATE TABLE delivery_claims (
              target TEXT PRIMARY KEY NOT NULL,
              delivery_key TEXT NOT NULL,
              token TEXT NOT NULL,
              pid INTEGER NOT NULL,
              process_start TEXT,
              claimed_at TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 9;
          `); options?.afterMigrationStep?.(9); }
          if (current < 10) { db.exec(`
            CREATE TABLE result_notices (
              id TEXT PRIMARY KEY NOT NULL,
              run_id TEXT NOT NULL,
              payload TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 10;
          `);
          options?.afterMigrationStep?.(10); }
          if (current < 11) { db.exec(`
            CREATE TABLE test_run_groups (
              project TEXT NOT NULL,
              workspace TEXT NOT NULL,
              group_id TEXT NOT NULL,
              payload TEXT NOT NULL,
              PRIMARY KEY (project, workspace, group_id)
            ) STRICT;
            PRAGMA user_version = 11;
          `);
          options?.afterMigrationStep?.(11); }
          if (current < 12) { db.exec(`
            CREATE TABLE resource_wait_protocol_state (
              singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
              epoch TEXT NOT NULL,
              grant_json TEXT
            ) STRICT;
            INSERT INTO resource_wait_protocol_state(singleton, epoch, grant_json)
              SELECT 1, '', json_object('requestId','legacy','serviceEpoch','legacy','grantedAt',last_grant,'bootIdentity','legacy','monotonicAt',0) FROM resource_wait_state WHERE singleton=1;
            PRAGMA user_version = 12;
          `);
          options?.afterMigrationStep?.(12); }
          if (current < 13) { db.exec(`
            CREATE TABLE agent_launch_queues (
              state_domain TEXT NOT NULL,
              machine_id TEXT NOT NULL,
              queue_id TEXT NOT NULL UNIQUE,
              PRIMARY KEY (state_domain, machine_id)
            ) STRICT;
            CREATE TABLE agent_launch_queue_entries (
              request_id TEXT PRIMARY KEY NOT NULL,
              run_id TEXT NOT NULL UNIQUE,
              agent_id TEXT NOT NULL UNIQUE,
              payload TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = 13;
          `);
          options?.afterMigrationStep?.(13); }
          if (current < 14) { db.exec(`
            ALTER TABLE agent_launch_queues ADD COLUMN payload TEXT;
            PRAGMA user_version = 14;
          `);
          options?.afterMigrationStep?.(14); }
          if (current < 15) {
            initializeResourceUsage(db);
            db.exec("PRAGMA user_version = 15");
            options?.afterMigrationStep?.(15);
          }
          if (current < 16) {
            db.exec(`
              CREATE TABLE task_reservations_v16 (
                project TEXT NOT NULL,
                change_instance TEXT NOT NULL,
                task_id TEXT NOT NULL,
                change_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                run_id TEXT NOT NULL REFERENCES task_reservation_runs(run_id) ON DELETE CASCADE,
                PRIMARY KEY(project, change_id, change_instance, task_id)
              ) STRICT;
            `);
            const insertReservation = db.prepare('INSERT INTO task_reservations_v16 VALUES (?, ?, ?, ?, ?, ?)');
            try {
              for (const row of readDatabaseTable(db, 'task_reservations')) {
                insertReservation.run(row.project, row.change_instance, row.task_id, row.change_id, row.fingerprint, row.run_id);
              }
            } finally { insertReservation.close(); }
            db.exec('DROP TABLE task_reservations');
            db.exec('ALTER TABLE task_reservations_v16 RENAME TO task_reservations');
            db.exec('CREATE INDEX task_reservations_run ON task_reservations(run_id); PRAGMA user_version = 16;');
            options?.afterMigrationStep?.(16);
          }
          if (current < 17) {
            db.exec(`
              CREATE TABLE raf_cost_profile (
                scope TEXT NOT NULL,
                command TEXT NOT NULL,
                stage TEXT NOT NULL,
                executor TEXT NOT NULL,
                payload TEXT NOT NULL,
                PRIMARY KEY (scope, command, stage, executor)
              ) STRICT;
              PRAGMA user_version = 17;
            `);
            options?.afterMigrationStep?.(17);
          }
          if (current < 18) {
            initializeForcedCloseMetricsInTransaction(db, new Date().toISOString());
            db.exec('PRAGMA user_version = 18');
            options?.afterMigrationStep?.(18);
          }
          if (current < 19) {
            db.exec('CREATE INDEX IF NOT EXISTS result_notices_run_id ON result_notices(run_id); PRAGMA user_version = 19;');
            options?.afterMigrationStep?.(19);
          }
          if (current < 20) {
            db.exec('CREATE INDEX IF NOT EXISTS sessions_address_state ON sessions(address_id, state); PRAGMA user_version = 20;');
            options?.afterMigrationStep?.(20);
          }


        });
      }
      if (version() >= 18) {
        try { transaction(() => { initializeHealthCpu(db); initializeHealthSummary(db); }); } catch (error) { process.emitWarning(String(error)); }
      }
      for (;;) {
        try {
          const journal = db.prepare("PRAGMA journal_mode").get();
          if (journal?.journal_mode !== "wal") db.exec("PRAGMA journal_mode = WAL");
          break;
        } catch (error) {
          if (options?.allowReadOnly && isReadOnlySqliteError(error)) {
            warnReadOnlySqliteError(error, 'State journal configuration unavailable');
            break;
          }
          const code = (error as { errcode?: number }).errcode;
          if (code !== 5 && code !== 6) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      db.exec("PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 1000; PRAGMA journal_size_limit = 4194304");

    });
  } catch (error) {
    try { db.close(); } catch {                                        }
    throw error;
  }

  let costPolicy: ReturnType<typeof readRafCostPolicy> | undefined;
  const profilePolicy = () => costPolicy ??= readRafCostPolicy(options?.context?.orchestratorRoot);
  function updateCostRow(key: RafCostSample | RafCostRow | import('./raf-cost-profile.ts').RafCostKey, change: (previous: RafCostRow | undefined) => RafCostRow): RafCostRow {
    const previous = db.prepare('SELECT payload FROM raf_cost_profile WHERE scope=? AND command=? AND stage=? AND executor=?').get(key.scope, key.command ?? '', key.stage, key.executor);
    const next = change(previous ? JSON.parse(String(previous.payload)) : undefined);
    db.prepare(`INSERT INTO raf_cost_profile(scope, command, stage, executor, payload) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(scope, command, stage, executor) DO UPDATE SET payload=excluded.payload`).run(key.scope, key.command ?? '', key.stage, key.executor, JSON.stringify(next));
    return next;
  }
  const recordCoverage = (startedAt: string | null, row?: RafCostRow, samples = 0) => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 18) return;
    try { transaction(() => recordHealthCpuCoverage(db, startedAt, row, samples)); } catch (error) { process.emitWarning(String(error)); }
  };
  const costProfileRepository: RafCostProfileRepository = {
    recordSample(sample) {
      operation('costProfile.sample', () => transaction(() => {
        const next = updateCostRow(sample, previous => aggregateRafCostSample(previous, sample));
        recordCoverage(sample.startedAt, next, 1);
      }));
    },
    update(key, change) {
      operation('costProfile.update', () => transaction(() => {
        updateCostRow(key, change);
        recordCoverage(null);
      }));
    },
    readRows() {
      return operation('costProfile.read', () => readDatabaseTable(db, 'raf_cost_profile').sort((a, b) => { for (const key of ['scope', 'command', 'stage', 'executor']) { if (a[key] < b[key]) return -1; if (a[key] > b[key]) return 1; } return 0; }).map(row => JSON.parse(String(row.payload)) as RafCostRow));
    },
  };

  function withReminderTransaction<T>(action: (tx: ReminderTransaction) => T): T {
    let active = true;
    const access = <R>(action: () => R): R => {
      if (!active) throw new Error("Reminder transaction is closed");
      return action();
    };
    const tx: ReminderTransaction = {
      get: id => access(() => {
        const row = db.prepare("SELECT payload FROM reminders WHERE id = ?").get(id);
        return row ? JSON.parse(row.payload as string) as Reminder : undefined;
      }),
      list: () => access(() => readDatabaseTable(db, 'reminders').map(row => JSON.parse(row.payload as string) as Reminder)),
      save: reminder => access(() => {
        const existing = tx.get(reminder.id);
        if (existing && existing.createdFor !== reminder.createdFor) throw new Error("Original reminder address is immutable");
        db.prepare(`INSERT INTO reminders(id, created_for, assigned_to, at, state, closed_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET assigned_to = excluded.assigned_to, at = excluded.at,
          state = excluded.state, closed_at = excluded.closed_at, payload = excluded.payload`).run(
            reminder.id, reminder.createdFor, reminder.assignedTo, reminder.at, reminder.state, reminder.closedAt, JSON.stringify(reminder));
      }),
      remove: id => access(() => {
        db.prepare("DELETE FROM reminders WHERE id = ?").run(id);
        db.prepare("DELETE FROM delivery_claims WHERE target = ?").run(`reminder:${id}`);
      }),
      session: address => access(() => {
        const row = db.prepare("SELECT state FROM sessions WHERE address_id = ? AND state != 'finished' LIMIT 1").get(address)
          ?? db.prepare("SELECT state FROM sessions WHERE address_id = ? AND state = 'finished' LIMIT 1").get(address);
        return row ? { active: row.state !== 'finished' } : undefined;
      }),
      emit: event => access(() => {
        const reminder = tx.get(event.id);
        if (!reminder) throw new Error("Unknown reminder event object");
        const session = db.prepare("SELECT run_id FROM sessions WHERE address_id = ? AND state != 'finished'").get(reminder.assignedTo);
        const intent: PendingIntent = { id: `${event.kind}:${event.id}`, runId: session?.run_id as string ?? null,
          event: event.kind, payload: { ...event, address: reminder.assignedTo } };
        db.prepare("INSERT INTO pending_intents(id, run_id, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING").run(intent.id, intent.runId, JSON.stringify(intent));
      }),
    };
    try { return action(tx); } finally { active = false; }
  }

  const reminderRepository: ReminderRepository = {
    transaction: (action, mode) => operation("reminderTransaction", () => transaction(() => withReminderTransaction(action), mode !== 'read')),
  };

  function withSessionTransaction<T>(action: (tx: TaskReservationTransaction) => T): T {
    let active = true;
    const access = <R>(operation: () => R): R => {
      if (!active) throw new Error("Session transaction is closed");
      return operation();
    };
    const tx: TaskReservationTransaction = {
      listTaskReservations: () => access(() => {
        const compare = (a: unknown, b: unknown) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)));
        const tasksByRun = new Map<string, Array<TaskReservationSet['tasks'][number]>>();
        for (const task of readDatabaseTable(db, 'task_reservations').sort((a, b) =>
          compare(a.project, b.project) || compare(a.change_instance, b.change_instance) || compare(a.task_id, b.task_id))) {
          const tasks = tasksByRun.get(task.run_id) ?? [];
          tasks.push({ key: { project: task.project, changeId: task.change_id, taskId: task.task_id },
            changeInstance: task.change_instance, fingerprint: task.fingerprint });
          tasksByRun.set(task.run_id, tasks);
        }
        return readDatabaseTable(db, 'task_reservation_runs').sort((a, b) => compare(a.run_id, b.run_id)).map(row => ({
          lease: { owner: { runId: row.run_id as string, addressId: row.address_id as string, fence: row.fence as string }, revision: row.revision as number },
          boot: { machineId: row.machine_id as string, bootId: row.boot_id as string },
          stage: row.stage as TaskReservationSet["stage"],
          starter: JSON.parse(row.starter as string),
          ...(row.wrapper === null ? {} : { wrapper: JSON.parse(row.wrapper as string) }),
          ...(row.agent === null ? {} : { agent: JSON.parse(row.agent as string) }),
          tasks: tasksByRun.get(row.run_id) ?? [],
        }));
      }),
      putTaskReservation: reservation => access(() => {
        const { owner, revision } = reservation.lease;
        const session = tx.getSession(owner.runId);
        if (!session || session.addressId !== owner.addressId || session.state === "finished") throw new Error("Task reservation requires its active session");
        db.prepare(`INSERT INTO task_reservation_runs(run_id, address_id, fence, revision, machine_id, boot_id, stage, starter, wrapper, agent)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET
          address_id = excluded.address_id, fence = excluded.fence, revision = excluded.revision, machine_id = excluded.machine_id,
          boot_id = excluded.boot_id, stage = excluded.stage, starter = excluded.starter, wrapper = excluded.wrapper, agent = excluded.agent`).run(
            owner.runId, owner.addressId, owner.fence, revision, reservation.boot.machineId, reservation.boot.bootId, reservation.stage,
            JSON.stringify(reservation.starter), reservation.wrapper ? JSON.stringify(reservation.wrapper) : null, reservation.agent ? JSON.stringify(reservation.agent) : null);
        db.prepare("DELETE FROM task_reservations WHERE run_id = ?").run(owner.runId);
        const insert = db.prepare("INSERT INTO task_reservations(project, change_instance, task_id, change_id, fingerprint, run_id) VALUES (?, ?, ?, ?, ?, ?)");
        for (const task of reservation.tasks) insert.run(task.key.project, task.changeInstance, task.key.taskId, task.key.changeId, task.fingerprint, owner.runId);
      }),
      deleteTaskReservation: runId => access(() => { db.prepare("DELETE FROM task_reservation_runs WHERE run_id = ?").run(runId); }),
      getSession: runId => access(() => {
        const row = db.prepare("SELECT payload FROM sessions WHERE run_id = ?").get(runId);
        return row ? JSON.parse(row.payload as string) as SessionRecord : undefined;
      }),
      listSessions: () => access(() => readDatabaseTable(db, 'sessions').map(row => JSON.parse(row.payload as string) as SessionRecord)),
      listActiveSessions: () => access(() => {
        const rows: { rowid: number; address_id: string; payload: string }[] = [];
        let after: string | undefined;
        for (;;) {
          const statement = db.prepare(`SELECT rowid, address_id, payload FROM sessions INDEXED BY sessions_active_address
            WHERE state != 'finished' ${after === undefined ? '' : 'AND address_id > ?'} ORDER BY address_id LIMIT 50`);
          let page;
          try { page = (after === undefined ? statement.all() : statement.all(after)) as typeof rows; }
          finally { statement.close(); }
          rows.push(...page);
          if (page.length < 50) break;
          after = page.at(-1)!.address_id;
        }
        return rows.sort((a, b) => a.rowid - b.rowid).map(row => JSON.parse(row.payload) as SessionRecord);
      }),
      findRunningSession: addressId => access(() => {
        const row = db.prepare("SELECT payload FROM sessions WHERE address_id = ? AND state = 'running' ORDER BY rowid LIMIT 1").get(addressId);
        return row ? JSON.parse(row.payload as string) as SessionRecord : undefined;
      }),
      listModelHandoffCandidates: () => access(() => {
        const sessions: SessionRecord[] = [];
        let after = 0;
        for (;;) {
          const statement = db.prepare(`SELECT rowid, payload FROM sessions WHERE state = 'finished'
            AND json_extract(payload, '$.modelHandoff') IS NOT NULL
            AND COALESCE(json_extract(payload, '$.successorRunId'), '') = '' AND rowid > ? ORDER BY rowid LIMIT 50`);
          let page;
          try { page = statement.all(after); }
          finally { statement.close(); }
          for (const row of page) sessions.push(JSON.parse(row.payload as string) as SessionRecord);
          if (page.length < 50) return sessions;
          after = Number(page.at(-1)!.rowid);
        }
      }),
      listSessionsByRunIds: runIds => access(() => {
        const rows: SessionRecord[] = [];
        const ids = JSON.stringify(runIds);
        let after = 0;
        for (;;) {
          const statement = db.prepare(`SELECT rowid, payload FROM sessions
            WHERE run_id IN (SELECT value FROM json_each(?)) AND rowid > ? ORDER BY rowid LIMIT 50`);
          let page;
          try { page = statement.all(ids, after); }
          finally { statement.close(); }
          for (const row of page) rows.push(JSON.parse(row.payload as string) as SessionRecord);
          if (page.length < 50) return rows;
          after = Number(page.at(-1)!.rowid);
        }
      }),
      nextCompletedSession: after => access(() => {
        const row = after
          ? db.prepare(`SELECT payload FROM sessions WHERE state='finished' AND finished_at IS NOT NULL
              AND (finished_at > ? OR finished_at = ? AND run_id > ?) ORDER BY finished_at, run_id LIMIT 1`).get(after.finishedAt, after.finishedAt, after.runId)
          : db.prepare("SELECT payload FROM sessions WHERE state='finished' AND finished_at IS NOT NULL ORDER BY finished_at, run_id LIMIT 1").get();
        return row ? JSON.parse(row.payload as string) as SessionRecord : undefined;
      }),
      hasUnfinishedSessionEffects: runId => access(() => {
        if (db.prepare('SELECT 1 FROM pending_intents WHERE run_id=? LIMIT 1').get(runId)) return true;
        if (db.prepare('SELECT 1 FROM admission_reservations WHERE run_id=? LIMIT 1').get(runId)) return true;
        const notice = db.prepare(`SELECT 1 FROM result_notices AS notice WHERE notice.run_id=? AND
          (json_extract(notice.payload, '$.state') != 'delivered' OR EXISTS
            (SELECT 1 FROM delivery_claims WHERE target='result:' || notice.id)) LIMIT 1`).get(runId);
        return !!notice;
      }),
      putSession: session => access(() => {
        const previous = tx.getSession(session.runId);
        if (session.state === 'finished' && previous && previous.state !== 'finished' && Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 18) {
          recordForcedCloseFinalizationInTransaction(db, { runId: session.runId, previousState: previous.state, forced: !!previous.result?.forcedClose, finishedAt: session.finishedAt! });
        }
        if (Number(db.prepare("PRAGMA user_version").get()?.user_version) >= 15) accountSessionUsage(db, session, options?.context?.orchestratorRoot);
        if (session.state === 'finished') settleStartupContextReview(db, {
          reviewRunId: session.runId,
          eventId: session.launchContext?.contextReview?.contextReviewId ?? previous?.launchContext?.contextReview?.contextReviewId,
          status: session.result?.status ?? 'failed',
          finishedAt: session.finishedAt!,
        });
        db.prepare(`INSERT INTO sessions(run_id, address_id, state, finished_at, payload) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET address_id = excluded.address_id, state = excluded.state,
          finished_at = excluded.finished_at, payload = excluded.payload`).run(
            session.runId, session.addressId, session.state, session.finishedAt ?? null, JSON.stringify(session));
        const notice = createResultNotice(session);
        if (notice) {
          if (notice.recipientRunId === null) {
            const recipient = db.prepare("SELECT run_id FROM sessions WHERE address_id = ? AND state != 'finished' AND state = 'running' LIMIT 1").get(notice.recipient);
            notice.recipientRunId = recipient?.run_id as string ?? null;
          }
          db.prepare("INSERT INTO result_notices(id, run_id, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING").run(notice.id, notice.runId, JSON.stringify(notice));
        }
        if (session.state === 'finished') db.prepare("UPDATE result_notices SET payload = json_set(payload, '$.source.state', 'finished', '$.source.revision', ?, '$.source.finishedAt', ?) WHERE run_id = ?").run(session.revision, session.finishedAt ?? null, session.runId);
      }),
      deleteSession: runId => access(() => {
        if (Number(db.prepare("PRAGMA user_version").get()?.user_version) >= 15) db.prepare("DELETE FROM resource_usage WHERE kind = 'agent' AND run_id = ?").run(runId);
        db.prepare("DELETE FROM result_notices WHERE run_id=? AND json_extract(payload, '$.state')='delivered'").run(runId);
        db.prepare("DELETE FROM sessions WHERE run_id = ?").run(runId);
      }),
      listReservations: () => access(() => readDatabaseTable(db, 'admission_reservations').map(row => JSON.parse(row.payload as string) as AdmissionReservation)),
      putReservation: reservation => access(() => {
        db.prepare(`INSERT INTO admission_reservations(run_id, payload) VALUES (?, ?)
          ON CONFLICT(run_id) DO UPDATE SET payload = excluded.payload`).run(reservation.runId, JSON.stringify(reservation));
      }),
      deleteReservation: runId => access(() => { db.prepare("DELETE FROM admission_reservations WHERE run_id = ?").run(runId); }),
      putPending: intent => access(() => {
        const inserted = db.prepare(`INSERT INTO pending_intents(id, run_id, payload) VALUES (?, ?, ?)
          ON CONFLICT(id) DO NOTHING`).run(intent.id, intent.runId, JSON.stringify(intent));
        if (Number(inserted.changes)) recordHealthEvent(db, intent.event);
      }),
      deletePending: id => access(() => { db.prepare("DELETE FROM pending_intents WHERE id = ?").run(id); }),
      listPending: () => access(() => readDatabaseTable(db, 'pending_intents').map(row => JSON.parse(row.payload as string) as PendingIntent)),
      applyEffects: effects => access(() => {
        for (const effect of effects) {
          if (effect.domain !== 'reminders') throw new Error("Unknown domain effect");
          const payload = effect.payload as ReminderSessionEffect['payload'];
          if (!payload || payload.operation !== 'session-ended' || !payload.end || !Number.isFinite(Date.parse(payload.at)))
            throw new Error("Invalid reminder session effect");
          const session = tx.getSession(payload.runId);
          if (!session || session.addressId !== payload.end.address) throw new Error("Reminder effect session address mismatch");
          if (payload.end.confirmedSucceeded && session.result?.status !== 'succeeded')
            throw new Error("Confirmed success requires an accepted session result");
          const service = new ReminderService({
            repository: { transaction: withReminderTransaction }, now: () => payload.at,
            nextId: () => { throw new Error("Session effects cannot create reminders"); },
            approvedEventKinds: ['reminder.closed'],
          });
          const result = service.sessionEnded({ ...payload.end, confirmedSucceeded: session.result?.status === 'succeeded' });
          if (!result.allowed) throw new Error("Session has unfinished reminders");
        }
      }),
    };
    try { return action(tx); } finally { active = false; }
  }

  const sessionRepository: SessionRepository = {
    transaction: (action, mode) => operation("sessionTransaction", () => {
      if (mode === 'read') db.exec('PRAGMA query_only = ON');
      try { return transaction(() => withSessionTransaction(action), mode !== 'read'); }
      finally { if (mode === 'read') db.exec('PRAGMA query_only = OFF'); }
    }),
  };
  const taskReservationRepository: StateStore["taskReservationRepository"] = {
    transaction: (action, mode) => operation("taskReservationTransaction", () => transaction(() => withSessionTransaction(action), mode !== 'read')),
  };

  const requireQueueSchema = () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 14) throw stateFailure('STATE_MIGRATION_REQUIRED', 'Launch queue events require explicit state schema migration to 14');
  };
  const eventRepository: StateStore['eventRepository'] = {
    transaction: (action, mode) => operation("eventTransaction", () => transaction(() => {
      let active = true;
      const access = <R>(operation: () => R): R => {
        if (!active) throw new Error("Event transaction is closed");
        return operation();
      };
      const tx: LaunchQueueTransaction = {
        loadQueue: identity => access(() => {
          requireQueueSchema();
          const row = db.prepare('SELECT queue_id, payload FROM agent_launch_queues WHERE state_domain=? AND machine_id=?').get(identity.stateDomain, identity.machineId);
          if (!row) return undefined;
          if (!row.payload && readDatabaseTable(db, 'agent_launch_queue_entries').some(entry =>
            (JSON.parse(entry.payload as string) as { record: { queueId: string } }).record.queueId === row.queue_id)) {
            throw stateFailure('STATE_MIGRATION_REQUIRED', 'Let the previous raf version finish its active launch queue before transferring the queue format');
          }
          return row.payload ? JSON.parse(row.payload as string) as LaunchQueueState : { queueId: row.queue_id as string, generation: 0, entries: [], started: 0, cancelled: 0, failed: 0 };
        }),
        saveQueue: (identity, state) => access(() => {
          requireQueueSchema();
          const result = db.prepare(`INSERT INTO agent_launch_queues(state_domain, machine_id, queue_id, payload) VALUES (?, ?, ?, ?)
            ON CONFLICT(state_domain, machine_id) DO UPDATE SET payload=excluded.payload WHERE queue_id=excluded.queue_id`)
            .run(identity.stateDomain, identity.machineId, state.queueId, JSON.stringify(state));
          if (Number(result.changes) !== 1) throw new Error('Launch queue identity changed');
        }),
        listPending: () => access(() => readDatabaseTable(db, 'pending_intents').flatMap(row => {
          const intent = JSON.parse(row.payload as string) as PendingIntent;
          if (intent.event === 'raf.health-summary' && !(intent.payload as { mainDelivered?: boolean })?.mainDelivered) return [];
          if (intent.event === 'context-review.due' && !(intent.payload as { mainDelivered?: boolean })?.mainDelivered) return [];
          const event = intent.payload as { kind?: unknown; id?: unknown } | null;
          if (!event || typeof event.kind !== 'string' || typeof event.id !== 'string' || intent.event !== event.kind) return [];
          return [{ key: intent.id, event: { kind: event.kind, id: event.id }, ...('data' in event ? { data: event.data } : {}) }];
        })),
        savePending: fact => access(() => {
          if (!fact || typeof fact.key !== 'string' || !fact.key.trim() ||
              typeof fact.event?.kind !== 'string' || !fact.event.kind.trim() || typeof fact.event.id !== 'string' || !fact.event.id.trim()) throw new Error("Invalid pending event");
          const existing = db.prepare("SELECT payload FROM pending_intents WHERE id = ?").get(fact.key);
          if (existing) {
            const intent = JSON.parse(existing.payload as string) as PendingIntent;
            const event = intent.payload as PendingEvent['event'] | null;
            if (intent.event !== fact.event.kind || event?.kind !== fact.event.kind || event?.id !== fact.event.id) throw new Error("Conflicting pending event key");
            return;
          }
          const intent: PendingIntent = { id: fact.key, runId: null, event: fact.event.kind, payload: { ...fact.event, ...(fact.data !== undefined ? { data: fact.data } : {}) } };
          db.prepare("INSERT INTO pending_intents(id, run_id, payload) VALUES (?, ?, ?)").run(intent.id, null, JSON.stringify(intent));
          recordHealthEvent(db, intent.event);
        }),
        deletePending: key => access(() => {
          const row = db.prepare("SELECT payload FROM pending_intents WHERE id = ?").get(key);
          db.prepare("DELETE FROM pending_intents WHERE id = ?").run(key);
        }),
        applyReminderEvent: (event, at) => access(() => {
          const service = new ReminderService({ repository: { transaction: withReminderTransaction },
            now: () => at ?? new Date().toISOString(), nextId: () => { throw new Error("Event dispatch cannot create reminders"); },
            approvedEventKinds: [event.kind, 'reminder.activated', 'reminder.closed'] });
          service.applyEvent(event);
          return 'delivered' as const;
        }),
      };
      try { return action(tx); } finally { active = false; }
    }, mode !== 'read')),
  };

  const claimOwner = (row: Record<string, unknown>): DeliveryClaimOwner => ({ token: row.token as string, pid: row.pid as number, processStart: row.process_start as string | null });
  const takeClaim = (target: string, key: string, owner: DeliveryClaimOwner, claimedAt: string, isOwnerAlive: DeliveryOwnerProbe): boolean => {
    const held = db.prepare("SELECT delivery_key, token, pid, process_start FROM delivery_claims WHERE target = ?").get(target);
    if (held && (held.token === owner.token || (held.delivery_key === key && isOwnerAlive(claimOwner(held))))) return false;
    db.prepare(`INSERT INTO delivery_claims(target, delivery_key, token, pid, process_start, claimed_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(target) DO UPDATE SET delivery_key = excluded.delivery_key, token = excluded.token, pid = excluded.pid,
      process_start = excluded.process_start, claimed_at = excluded.claimed_at`).run(target, key, owner.token, owner.pid, owner.processStart, claimedAt);
    return true;
  };
  const holds = (target: string, token: string, key?: string): boolean => {
    const held = db.prepare("SELECT delivery_key, token FROM delivery_claims WHERE target = ?").get(target);
    return !!held && held.token === token && (key === undefined || held.delivery_key === key);
  };
  const reminderDeliveries: StateStore['reminderDeliveries'] = {
    recordAttempt: value => operation('recordReminderDeliveryAttempt', () => transaction(() => recordReminderDeliveryAttempt(db, value))),
    get: reminderId => operation("getReminderDelivery", () => {
      const row = db.prepare("SELECT delivery_key, receipt_id, delivered_at FROM reminder_deliveries WHERE reminder_id = ?").get(reminderId);
      return row ? { reminderId, key: row.delivery_key as string, receiptId: row.receipt_id as string, deliveredAt: row.delivered_at as string } : undefined;
    }),
    mark: value => operation("markReminderDelivery", () => transaction(() => {
      if (!db.prepare("SELECT 1 FROM reminders WHERE id = ?").get(value.reminderId)) return false;
      db.prepare(`INSERT INTO reminder_deliveries(reminder_id, delivery_key, receipt_id, delivered_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(reminder_id) DO UPDATE SET delivery_key = excluded.delivery_key, receipt_id = excluded.receipt_id, delivered_at = excluded.delivered_at`).run(
          value.reminderId, value.key, value.receiptId, value.deliveredAt);
      return true;
    })),
    claim: (reminderId, owner, claimedAt, isOwnerAlive) => operation("claimReminderDelivery", () => transaction(() => {
      const row = db.prepare("SELECT payload FROM reminders WHERE id = ?").get(reminderId);
      if (!row) return undefined;
      const reminder = JSON.parse(row.payload as string) as Reminder;
      if (reminder.state !== 'active') return undefined;
      const key = reminderDeliveryKey(reminder);
      const mark = db.prepare("SELECT delivery_key FROM reminder_deliveries WHERE reminder_id = ?").get(reminderId);
      if (mark?.delivery_key === key) return undefined;
      return takeClaim(`reminder:${reminderId}`, key, owner, claimedAt, isOwnerAlive) ? { reminder, key } : undefined;
    })),
    confirm: (value, token) => operation("confirmReminderDelivery", () => transaction(() => {
      const target = `reminder:${value.reminderId}`;
      if (!holds(target, token, value.key)) return false;
      db.prepare("DELETE FROM delivery_claims WHERE target = ?").run(target);
      if (!db.prepare("SELECT 1 FROM reminders WHERE id = ?").get(value.reminderId)) return false;
      db.prepare(`INSERT INTO reminder_deliveries(reminder_id, delivery_key, receipt_id, delivered_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(reminder_id) DO UPDATE SET delivery_key = excluded.delivery_key, receipt_id = excluded.receipt_id, delivered_at = excluded.delivered_at`).run(
          value.reminderId, value.key, value.receiptId, value.deliveredAt);
      return true;
    })),
    release: (reminderId, token) => operation("releaseReminderDelivery", () => {
      db.prepare("DELETE FROM delivery_claims WHERE target = ? AND token = ?").run(`reminder:${reminderId}`, token);
    }),
  };
  const readResultNotice = (id: string): ResultNotice | undefined => {
    const row = db.prepare("SELECT payload FROM result_notices WHERE id = ?").get(id);
    return row ? JSON.parse(row.payload as string) as ResultNotice : undefined;
  };
  const resultNotices: StateStore['resultNotices'] = {
    stageReportRejection: (runId, snapshot) => operation("stageReportRejection", () => transaction(() => {
      const row = db.prepare("SELECT payload FROM sessions WHERE run_id = ?").get(runId);
      if (!row) return;
      const session = JSON.parse(row.payload as string) as SessionRecord;
      if (session.result || session.reportAcceptance || !['running', 'exited'].includes(session.state)) return;
      if (session.launchContext && session.launchContext.reportPath !== snapshot.reportPath) return;
      if (db.prepare("SELECT 1 FROM sessions WHERE address_id = ? AND run_id <> ? AND state <> 'finished'").get(session.addressId, runId)) return;
      const notice = createReportRejectionNotice(session, snapshot);
      const recipient = db.prepare("SELECT state FROM sessions WHERE run_id = ? AND address_id = ?").get(notice.recipientRunId, notice.recipient);
      if (!recipient || recipient.state !== 'running') notice.lastError = `Recipient session is not active: ${notice.recipient || 'unknown'} (${notice.recipientRunId ?? 'unresolved run'})`;
      const inserted = db.prepare("INSERT INTO result_notices(id, run_id, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING").run(notice.id, runId, JSON.stringify(notice));
      if (!Number(inserted.changes)) return;
      const intent: PendingIntent = { id: notice.id, runId, event: 'agent.report-rejected', payload: { kind: 'agent.report-rejected', id: session.addressId } };
      db.prepare("INSERT INTO pending_intents(id, run_id, payload) VALUES (?, ?, ?)").run(intent.id, runId, JSON.stringify(intent));
    })),
    stageReportDiagnostic: (runId, reason) => {
      const session = sessionRepository.transaction(tx => tx.getSession(runId), 'read');
      if (session?.launchContext) resultNotices.stageReportRejection(runId, { reportPath: session.launchContext.reportPath, bytes: null, reason });
    },
    list: () => operation("listResultNotices", () => {
      const notices: ResultNotice[] = [];
      const orphaned: string[] = [];
      const session = db.prepare('SELECT 1 FROM sessions WHERE run_id = ?');
      try {
        for (const row of readDatabaseTable(db, 'result_notices')) {
          const notice = JSON.parse(row.payload as string) as ResultNotice;
          if (notice.state === 'delivered' && !session.get(row.run_id)) orphaned.push(String(row.id));
          else notices.push(notice);
        }
        if (orphaned.length) transaction(() => {
          for (const id of orphaned) {
            const notice = readResultNotice(id);
            if (notice?.state === 'delivered' && !session.get(notice.runId)) db.prepare('DELETE FROM result_notices WHERE id = ?').run(id);
          }
        });
        return notices;
      } finally { session.close(); }
    }),
    delete: ids => operation("deleteResultNotices", () => transaction(() => {
      const claim = db.prepare("DELETE FROM delivery_claims WHERE target = ?");
      const notice = db.prepare("DELETE FROM result_notices WHERE id = ?");
      for (const id of ids) {
        claim.run(`result:${id}`);
        notice.run(id);
      }
    })),
    claim: (id, owner, claimedAt, isOwnerAlive) => operation("claimResultNotice", () => transaction(() => {
      const notice = readResultNotice(id);
      if (!notice || notice.state !== 'pending' || !takeClaim(`result:${id}`, id, owner, claimedAt, isOwnerAlive)) return undefined;
      notice.attempts++;
      if (notice.recipientRunId === null && !notice.id.startsWith(`${notice.runId}:report-rejected:`)) {
        const row = db.prepare("SELECT run_id FROM sessions WHERE address_id = ? AND state = 'running'").get(notice.recipient);
        notice.recipientRunId = row?.run_id as string ?? null;
      }
      db.prepare("UPDATE result_notices SET payload = json_set(payload, '$.attempts', ?, '$.recipientRunId', ?) WHERE id = ?").run(notice.attempts, notice.recipientRunId, id);
      return notice;
    })),
    complete: (id, token, error) => operation("completeResultNotice", () => transaction(() => {
      if (!holds(`result:${id}`, token)) return;
      const notice = db.prepare("SELECT json_extract(payload, '$.recipientRunId') AS recipientRunId, json_extract(payload, '$.recipient') AS recipient FROM result_notices WHERE id = ?").get(id);
      if (notice) {
        let state = error === null ? 'delivered' : 'pending';
        if (error !== null && notice.recipientRunId !== null) {
          const recipient = db.prepare("SELECT state FROM sessions WHERE run_id = ? AND address_id = ?").get(notice.recipientRunId, notice.recipient);
          if (!recipient || recipient.state === 'exited' || recipient.state === 'finished') state = 'undelivered';
        }
        db.prepare("UPDATE result_notices SET payload = json_set(payload, '$.state', ?, '$.lastError', ?) WHERE id = ?").run(state, error, id);
      }
      db.prepare("DELETE FROM delivery_claims WHERE target = ? AND token = ?").run(`result:${id}`, token);
    })),
  };

  let recurringAttached = false;
  let recurringInitialized = false;
  const recurringReminders = createRecurringReminderRepository(db, action => operation('recurringReminder', () => {
    checkContext();
    if (!recurringAttached) {
      db.prepare('ATTACH DATABASE ? AS recurring_state').run(path === ':memory:' ? ':memory:' : path + '.recurring');
      recurringAttached = true;
    }
    const result = transaction(() => {
      if (!recurringInitialized) {
        db.exec(`CREATE TABLE IF NOT EXISTS recurring_state.reminders (
          id TEXT PRIMARY KEY NOT NULL, next_at TEXT NOT NULL, payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS recurring_state.reminders_due ON reminders(next_at);
        CREATE TABLE IF NOT EXISTS recurring_state.delivery_claims (
          target TEXT PRIMARY KEY NOT NULL, delivery_key TEXT NOT NULL, token TEXT NOT NULL,
          pid INTEGER NOT NULL, process_start TEXT, claimed_at TEXT NOT NULL
        ) STRICT;`);
      }
      return action();
    });
    recurringInitialized = true;
    return result;
  }));

  return {
    startupContextDatabase: db,
    resultNotices,
    reminderDeliveries,
    eventRepository,
    claimResourceWaitEpoch(epoch) {
      if (!epoch) throw new Error('Missing service epoch');
      operation('claimResourceWaitEpoch', () => db.prepare('INSERT INTO resource_wait_protocol_state(singleton, epoch) VALUES(1, ?) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch').run(epoch));
    },
    readResourceWaitGrant() {
      return operation('readResourceWaitGrant', () => {
        const row = db.prepare('SELECT grant_json FROM resource_wait_protocol_state WHERE singleton=1').get();
        if (row?.grant_json == null) return null;
        const grant = JSON.parse(String(row.grant_json));
        if (!grant || typeof grant !== 'object' || Array.isArray(grant) ||
            !['requestId', 'serviceEpoch', 'bootIdentity'].every(key => typeof grant[key] === 'string' && grant[key].trim()) ||
            !Number.isFinite(grant.grantedAt) || !Number.isFinite(grant.monotonicAt)) throw new Error('Invalid persisted resource wait lastGrant');
        return grant;
      });
    },
    commitResourceWaitGrant(change) {
      return operation('commitResourceWaitGrant', () => transaction(() => {
        const row = db.prepare('SELECT epoch, grant_json FROM resource_wait_protocol_state WHERE singleton=1').get();
        if (row?.epoch !== change.expectedEpoch || JSON.stringify(row.grant_json == null ? null : JSON.parse(String(row.grant_json))) !== JSON.stringify(change.previous) || change.next.serviceEpoch !== change.expectedEpoch) return 'not-committed';
        db.prepare('UPDATE resource_wait_protocol_state SET grant_json=? WHERE singleton=1 AND epoch=?').run(JSON.stringify(change.next), change.expectedEpoch);
        return 'committed';
      }));
    },
    getResourceWaitLastGrant() {
      return operation("getResourceWaitLastGrant", () => {
        const row = db.prepare("SELECT last_grant FROM resource_wait_state WHERE singleton = 1").get();
        if (!row) return null;
        if (typeof row.last_grant !== 'number' || !Number.isFinite(row.last_grant)) throw new Error("Invalid persisted resource grant time");
        return row.last_grant;
      });
    },
    saveResourceWaitLastGrant(at) {
      if (!Number.isFinite(at)) throw new Error("Resource grant time must be finite");
      operation("saveResourceWaitLastGrant", () => {
        db.prepare("INSERT INTO resource_wait_state(singleton, last_grant) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET last_grant = excluded.last_grant").run(at);
      });
    },
    taskReservationRepository,
    sessionRepository,
    reminderRepository,
    recurringReminders,
    close() {
      operation("close", () => db.close());
    },
    getRunnerEnabled(id) {
      return operation("getRunnerEnabled", () => {
        const row = db.prepare("SELECT enabled FROM runners WHERE id = ?").get(id);
        return row ? row.enabled === 1 : undefined;
      });
    },
    initializeRunners(entries) {
      operation("initializeRunners", () => {
        const exists = db.prepare("SELECT 1 FROM runners WHERE id = ?");
        const missing = entries.filter(entry => !exists.get(entry.id));
        if (!missing.length) return;
        transaction(() => {
          const insert = db.prepare("INSERT INTO runners (id, enabled) VALUES (?, ?) ON CONFLICT(id) DO NOTHING");
          for (const entry of missing) insert.run(entry.id, entry.initialEnabled ? 1 : 0);
        });
      });
    },
    setRunnerEnabled(id, enabled) {
      operation("setRunnerEnabled", () => {
        const result = db.prepare("UPDATE runners SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
        if (result.changes === 0) throw new Error("Unknown runner ID");
      });
    },
    setQuotaSnapshot(runner, value, observedAt, attempt) {
      let snapshot: string | undefined;
      try { snapshot = JSON.stringify(value); } catch { throw new Error("Quota snapshot must be JSON serializable"); }
      if (snapshot === undefined) throw new Error("Quota snapshot must be JSON serializable");
      operation("setQuotaSnapshot", () => db.prepare(`
        INSERT INTO quotas (runner, snapshot, observed_at, last_attempt_at, error) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(runner) DO UPDATE SET snapshot = excluded.snapshot,
          observed_at = excluded.observed_at, last_attempt_at = excluded.last_attempt_at, error = excluded.error
      `).run(runner, snapshot, observedAt, attempt?.attemptedAt ?? observedAt, attempt?.error ?? null));
    },
    recordQuotaError(runner, message, attemptedAt) {
      operation("recordQuotaError", () => db.prepare(`
        INSERT INTO quotas (runner, snapshot, observed_at, last_attempt_at, error) VALUES (?, NULL, NULL, ?, ?)
        ON CONFLICT(runner) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, error = excluded.error
      `).run(runner, attemptedAt, message));
    },
    acquireQuotaLease(key, token, pid, expiresAt, isStale) {
      return operation("acquireQuotaLease", () => transaction(() => {
        const row = db.prepare("SELECT pid, expires_at FROM quota_leases WHERE key = ?").get(key);
        if (row && !isStale({ pid: row.pid as number, expiresAt: row.expires_at as string })) return false;
        db.prepare("INSERT INTO quota_leases (key, token, pid, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET token = excluded.token, pid = excluded.pid, expires_at = excluded.expires_at").run(key, token, pid, expiresAt);
        return true;
      }));
    },
    releaseQuotaLease(key, token) {
      operation("releaseQuotaLease", () => db.prepare("DELETE FROM quota_leases WHERE key = ? AND token = ?").run(key, token));
    },
    getQuota(runner) {
      return operation("getQuota", () => {
        const row = db.prepare("SELECT snapshot, observed_at, last_attempt_at, error FROM quotas WHERE runner = ?").get(runner);
        if (!row) return undefined;
        return {
          snapshot: row.snapshot === null ? null : JSON.parse(row.snapshot as string),
          observedAt: row.observed_at as string | null,
          lastAttemptAt: row.last_attempt_at as string,
          error: row.error as string | null,
        };
      });
    },
    healthCpu: {
      domain: () => operation('healthCpu.domain', () => { const state = readHealthCpu(db); return { rafInstanceId: state.rafInstanceId, since: state.since }; }),
      interval: (token, startedAt) => operation('healthCpu.interval', () => transaction(() => {
        const state = readHealthCpu(db);
        if (startedAt === null) delete state.open[token]; else state.open[token] = startedAt;
        saveHealthCpu(db, state);
      })),
      coverage: startedAt => operation('healthCpu.coverage', () => transaction(() => recordHealthCpuCoverage(db, startedAt))),
      readProfile: () => operation('healthCpu.read', () => transaction(() => {
        const profile = { schemaVersion: profilePolicy().schemaVersion, readAt: new Date().toISOString(), rows: costProfileRepository.readRows() };
        return healthCpuReading(readHealthCpu(db), profile, Number(process.hrtime.bigint()) / 1e6);
      }, false)),
      transaction: action => operation('healthCpu.transaction', () => transaction(() => {
        const state = readHealthCpu(db);
        const previous = state.cpu.baseline;
        const result = action({ state: state.cpu, recordEvent: event => eventRepository.transaction(tx => tx.savePending({
          key: JSON.stringify([event.type, event.rafInstanceId, event.startedAt, event.completedAt]),
          event: { kind: event.type, id: event.rafInstanceId }, data: event,
        })) });
        if (state.cpu.baseline !== previous) {
          resetHealthCpuWindow(state, state.cpu.baseline!);
        }
        saveHealthCpu(db, state);
        return result;
      })),
    },
    healthSummary: {
      readState: () => operation('healthSummary.readState', () => readHealthSummary(db)),
      transaction: action => operation('healthSummary.transaction', () => transaction(() => {
        const state = readHealthSummary(db);
        const previous = state.boundary;
        const cpu = readHealthCpu(db);
        const reading = (at: string) => healthCpuReading(cpu,
          { schemaVersion: profilePolicy().schemaVersion, readAt: at, rows: costProfileRepository.readRows() },
          Number(process.hrtime.bigint()) / 1e6 - (Date.now() - Date.parse(at)), cpu.summary);
        if (!cpu.summary) {
          const baseline = reading(new Date().toISOString());
          cpu.summary = { cpu: { baseline, lastAssessment: null }, outside: 0, attributionComplete: true,
            samples: {} };
          resetHealthCpuWindow(cpu.summary, baseline);
          saveHealthCpu(db, cpu);
        }
        const events: HealthSummaryEvent[] = [];
        let current: RafHealthCpuProfileReading | undefined;
        const result = action({ state, readSources: (start, end, configuration) => {
          current = reading(end);
          return readHealthSources(db, start, end, current, configuration);
        }, recordEvent: event => events.push(event) });
        if (previous !== state.boundary) {
          resetHealthCpuWindow(cpu.summary, current ?? reading(state.boundary));
          saveHealthCpu(db, cpu);
        }
        saveHealthSummary(db, state, previous !== state.boundary);
        for (const event of events) eventRepository.transaction(tx => tx.savePending({ key: event.factKey, event: { kind: event.type, id: event.rafInstanceId }, data: event }));
        return result;
      })),
      claim: (key, owner, at, alive) => operation('healthSummary.claim', () => transaction(() => {
        const row = db.prepare('SELECT payload FROM pending_intents WHERE id=?').get(key);
        if (!row) return undefined;
        const intent = JSON.parse(String(row.payload));
        if (intent.event !== 'raf.health-summary' || intent.payload.mainDelivered || intent.payload.mainDelivery) return undefined;
        const main = db.prepare("SELECT run_id FROM sessions WHERE address_id = 'main' AND state != 'finished' AND state = 'running' LIMIT 1").get();
        if (!main) return undefined;
        const previous = db.prepare('SELECT 1 FROM delivery_claims WHERE target=?').get(key);
        if (!previous && !takeClaim(key, key, owner, at, alive)) return undefined;
        intent.payload.mainDelivery = { attemptedAt: at, recipientRunId: main.run_id as string,
          reason: previous ? 'Previous delivery attempt has no durable accepted receipt; automatic resend is blocked'
            : 'Delivery attempt has no durable accepted receipt; automatic resend is blocked' };
        db.prepare('UPDATE pending_intents SET payload=? WHERE id=?').run(JSON.stringify(intent), key);
        const state = readHealthSummary(db);
        if (state.lastSummary?.event.factKey === key) { state.lastSummary.delivery = 'uncertain'; saveHealthSummary(db, state, false); }
        return previous ? undefined : { event: intent.payload.data, recipientRunId: main.run_id as string };
      })),
      complete: (key, token, accepted) => operation('healthSummary.complete', () => transaction(() => {
        if (!holds(key, token)) return;
        if (accepted) {
          const row = db.prepare('SELECT payload FROM pending_intents WHERE id=?').get(key);
          if (row) {
            const intent = JSON.parse(String(row.payload));
            intent.payload.mainDelivered = true;
            delete intent.payload.mainDelivery;
            db.prepare('UPDATE pending_intents SET payload=? WHERE id=?').run(JSON.stringify(intent), key);
          }
          const state = readHealthSummary(db);
          if (state.lastSummary?.event.factKey === key) { state.lastSummary.delivery = 'delivered'; saveHealthSummary(db, state, false); }
        }
        db.prepare('DELETE FROM delivery_claims WHERE target=? AND token=?').run(key, token);
      })),
      uncertainDeliveries: () => operation('healthSummary.uncertainDeliveries', () => transaction(() => {
        const issues: HealthSummaryDeliveryIssue[] = [];
        for (const row of readDatabaseTable(db, 'pending_intents')) {
          const intent = JSON.parse(String(row.payload));
          if (intent.event !== 'raf.health-summary' || intent.payload.mainDelivered || !intent.payload.mainDelivery) continue;
          const { startedAt, completedAt } = intent.payload.data;
          const { attemptedAt, recipientRunId, reason } = intent.payload.mainDelivery;
          issues.push({ factKey: String(row.id), startedAt, completedAt, attemptedAt, recipientRunId, reason });
        }
        return issues;
      }, 'read')),
    },
    recordHealthRefusal: (code, stage, details) => operation('healthSummary.refusal', () => transaction(() => recordHealthRefusal(db, code, stage, details))),
    costProfileRepository,
    mergeCostContribution(row) {
      operation('costProfile.merge', () => transaction(() => {
        const next = updateCostRow(row, previous => mergeRafCostRows(previous, row));
        recordCoverage(row.firstSampleStartedAt, next, row.samples);
      }));
    },
    mergeCostContributions(rows) {
      operation('costProfile.merge', () => transaction(() => {
        const contributions = rows.map(row => {
          const next = updateCostRow(row, previous => mergeRafCostRows(previous, row));
          return { startedAt: row.firstSampleStartedAt, row: next, addedSamples: row.samples };
        });
        if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 18) return;
        try { recordHealthCpuCoverageBatch(db, contributions); }
        catch (error) { process.emitWarning(String(error)); }
      }));
    },
    recordCostSample(sample) {
      const policy = profilePolicy();
      if (!policy.stages.includes(sample.stage) || (sample.scope === 'command' && !policy.commands.includes(sample.command ?? ''))) throw new Error('Unknown cost profile key');
      costProfileRepository.recordSample!(sample);
    },
    readCostProfile() {
      return { schemaVersion: profilePolicy().schemaVersion, readAt: new Date().toISOString(), rows: costProfileRepository.readRows() };
    },
    readForcedCloseMetrics(readAt = new Date().toISOString()) {
      return operation('readForcedCloseMetrics', () => readForcedCloseMetrics(db, readAt));
    },
    recordForcedCloseRefusal(code, observedAt) {
      operation('recordForcedCloseRefusal', () => transaction(() => recordForcedCloseRefusalInTransaction(db, code, observedAt)));
    },
    recordCommandDuration(command, durationMs, alpha) {
      if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error("Duration must be finite and nonnegative");
      if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) throw new Error("Alpha must be in (0, 1]");
      operation("recordCommandDuration", () => db.prepare(`
        INSERT INTO command_timings (command, average_ms, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(command) DO UPDATE SET average_ms = ? * excluded.average_ms + (1 - ?) * command_timings.average_ms,
          updated_at = excluded.updated_at
      `).run(command, durationMs, new Date().toISOString(), alpha, alpha));
    },
    getCommandTiming(command) {
      return operation("getCommandTiming", () => {
        const row = db.prepare("SELECT average_ms, updated_at FROM command_timings WHERE command = ?").get(command);
        return row ? { averageMs: row.average_ms as number, updatedAt: row.updated_at as string } : undefined;
      });
    },
  };
}
