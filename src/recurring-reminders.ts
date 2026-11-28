import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryClaimOwner, DeliveryOwnerProbe } from './state-store.ts';
import { ReminderError } from './reminders.ts';

export interface RecurringReminder {
  id: string;
  text: string;
  target: string;
  targetRunId: string | null;
  periodSeconds: number;
  nextAt: string;
  version: number;
}

export type RecurringReminderInput = Omit<RecurringReminder, 'id' | 'version'>;
export interface RecurringReminderRepository {
  add(id: string, input: RecurringReminderInput): RecurringReminder;
  get(id: string): RecurringReminder | undefined;
  list(): RecurringReminder[];
  due(at: string): RecurringReminder[];
  nextAfter(at: string): string | undefined;
  update(id: string, patch: Partial<RecurringReminderInput>): RecurringReminder;
  remove(id: string): { id: string };
  claim(id: string, owner: DeliveryClaimOwner, at: string, alive: DeliveryOwnerProbe): RecurringReminder | undefined;
  confirm(reminder: RecurringReminder, token: string, at: string): boolean;
  release(id: string, token: string): void;
}

export function recurringTime(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new ReminderError('REMINDER_INVALID_TIME', 'Expected ISO 8601 with Z or an explicit offset');
  }
  return new Date(value).toISOString();
}

export function recurringPeriod(value: unknown): number {
  const period = typeof value === 'number' || typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(period) || period <= 0 || !Number.isFinite(period * 1000) || period * 1000 === 0) {
    throw new ReminderError('REMINDER_INVALID_PERIOD', 'Expected a positive finite period in seconds');
  }
  return period;
}

export function nextRecurringAt(at: string, periodSeconds: number, now: string): string {
  const start = Date.parse(at);
  const period = periodSeconds * 1000;
  return new Date(start + (Math.floor((Date.parse(now) - start) / period) + 1) * period).toISOString();
}

export function createRecurringReminderRepository(db: DatabaseSync, atomic: <T>(action: () => T) => T): RecurringReminderRepository {
  const get = (id: string): RecurringReminder | undefined => {
    const row = db.prepare('SELECT payload FROM recurring_state.reminders WHERE id=?').get(id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  };
  const requireRecord = (id: string) => {
    const record = get(id);
    if (!record) throw new ReminderError('REMINDER_NOT_FOUND', `Recurring reminder ${id} does not exist`);
    return record;
  };
  const save = (record: RecurringReminder) => {
    db.prepare(`INSERT INTO recurring_state.reminders(id,next_at,payload) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET next_at=excluded.next_at,payload=excluded.payload`).run(record.id, record.nextAt, JSON.stringify(record));
    return record;
  };
  const normalize = (input: RecurringReminderInput): RecurringReminderInput => {
    if (typeof input.text !== 'string' || !input.text.trim()) throw new ReminderError('INVALID_VALUE', 'Text must not be blank');
    return { ...input, nextAt: recurringTime(input.nextAt), periodSeconds: recurringPeriod(input.periodSeconds) };
  };
  const release = (id: string, token: string) => {
    db.prepare('DELETE FROM recurring_state.delivery_claims WHERE target=? AND token=?').run(`recurring:${id}`, token);
  };
  return {
    get: id => atomic(() => get(id)),
    list: () => atomic(() => db.prepare('SELECT payload FROM recurring_state.reminders ORDER BY next_at,id').all().map(row => JSON.parse(String(row.payload)))),
    nextAfter: at => atomic(() => db.prepare('SELECT next_at FROM recurring_state.reminders WHERE next_at>? ORDER BY next_at LIMIT 1').get(at)?.next_at as string | undefined),
    due: at => atomic(() => db.prepare('SELECT payload FROM recurring_state.reminders WHERE next_at<=? ORDER BY next_at,id').all(at).map(row => JSON.parse(String(row.payload)))),
    add: (id, input) => atomic(() => {
      if (get(id)) throw new ReminderError('REMINDER_DUPLICATE', `Recurring reminder ${id} already exists`);
      return save({ ...normalize(input), id, version: 1 });
    }),
    update: (id, patch) => atomic(() => {
      const current = requireRecord(id);
      if (!Object.keys(patch).length) throw new ReminderError('REMINDER_UPDATE_EMPTY', 'Update requires --to, --text, --every or --at');
      return save({ ...current, ...normalize({ ...current, ...patch }), version: current.version + 1 });
    }),
    remove: id => atomic(() => {
      requireRecord(id);
      db.prepare('DELETE FROM recurring_state.reminders WHERE id=?').run(id);
      db.prepare('DELETE FROM recurring_state.delivery_claims WHERE target=?').run(`recurring:${id}`);
      return { id };
    }),
    claim: (id, owner, at, alive) => atomic(() => {
      const record = get(id);
      if (!record || record.nextAt > at) return undefined;
      const target = `recurring:${id}`;
      const held = db.prepare('SELECT token,pid,process_start FROM recurring_state.delivery_claims WHERE target=?').get(target);
      if (held && (held.token === owner.token || alive({ token: String(held.token), pid: Number(held.pid), processStart: held.process_start as string | null }))) return undefined;
      const key = JSON.stringify([record.id, record.nextAt, record.version]);
      db.prepare(`INSERT INTO recurring_state.delivery_claims(target,delivery_key,token,pid,process_start,claimed_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(target) DO UPDATE SET delivery_key=excluded.delivery_key,token=excluded.token,pid=excluded.pid,process_start=excluded.process_start,claimed_at=excluded.claimed_at`).run(target, key, owner.token, owner.pid, owner.processStart, at);
      return record;
    }),
    confirm: (record, token, at) => atomic(() => {
      const key = JSON.stringify([record.id, record.nextAt, record.version]);
      const held = db.prepare('SELECT 1 FROM recurring_state.delivery_claims WHERE target=? AND token=? AND delivery_key=?').get(`recurring:${record.id}`, token, key);
      if (!held) return false;
      const current = get(record.id);
      if (current?.version !== record.version || current.nextAt !== record.nextAt) { release(record.id, token); return false; }
      save({ ...current, nextAt: nextRecurringAt(current.nextAt, current.periodSeconds, at), version: current.version + 1 });
      release(record.id, token);
      return true;
    }),
    release: (id, token) => atomic(() => release(id, token)),
  };
}
