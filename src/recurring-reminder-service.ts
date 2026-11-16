import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { processStart, ownerAlive, send } from './reminder-delivery.ts';
import { ReminderError } from './reminders.ts';
import { recurringPeriod, recurringTime, type RecurringReminder as StoredReminder } from './recurring-reminders.ts';
import type { StateStore } from './state-store.ts';
import type { DeliveryReceipt, MessageRequest, VerifiedSender } from './agent-control.ts';

export type RecurringInput = { to: string; text: string; every: number; at: string };
export type RecurringReminder = Pick<StoredReminder, 'id' | 'text' | 'target' | 'periodSeconds' | 'nextAt'>;
export type RecurringOptions = {
  store: StateStore;
  now: () => number;
  nextId: () => string;
  deliver: (request: MessageRequest, sender: VerifiedSender) => Promise<DeliveryReceipt>;
  schedule: (at: number, wake: () => Promise<void>) => () => void;
};

function publicRecord(record: StoredReminder): RecurringReminder {
  const { id, text, target, periodSeconds, nextAt } = record;
  return { id, text, target, periodSeconds, nextAt };
}

export function resolveRecurringTarget(store: StateStore, target: string) {
  if (target === 'main') return { target, targetRunId: null };
  const session = store.sessionRepository.transaction(tx => tx.findRunningSession?.(target)
    ?? tx.listSessions().find(row => row.addressId === target && row.state === 'running'), 'read');
  if (!session || session.state !== 'running') throw new ReminderError('SESSION_NOT_ACTIVE', `Recipient ${target} is not active`);
  return { target, targetRunId: session.runId };
}

export class RecurringReminderRecords {
  private store: StateStore;
  private nextId: () => string;
  constructor(store: StateStore, nextId: () => string) { this.store = store; this.nextId = nextId; }
  add(input: RecurringInput): RecurringReminder {
    return publicRecord(this.store.recurringReminders.add(this.nextId(), {
      ...resolveRecurringTarget(this.store, input.to), text: input.text,
      periodSeconds: recurringPeriod(input.every), nextAt: recurringTime(input.at),
    }));
  }
  list(): RecurringReminder[] { return this.store.recurringReminders.list().map(publicRecord); }
  update(id: string, patch: Partial<RecurringInput>): RecurringReminder {
    return publicRecord(this.store.recurringReminders.update(id, {
      ...(patch.to !== undefined ? resolveRecurringTarget(this.store, patch.to) : {}),
      ...(patch.text !== undefined ? { text: patch.text } : {}),
      ...(patch.every !== undefined ? { periodSeconds: recurringPeriod(patch.every) } : {}),
      ...(patch.at !== undefined ? { nextAt: recurringTime(patch.at) } : {}),
    }));
  }
  remove(id: string): { id: string } { return this.store.recurringReminders.remove(id); }
}

export function nextRecurringWake(store: StateStore, now: number, cadence: number): number {
  const nextAt = store.recurringReminders.nextAfter(new Date(now).toISOString());
  return Math.min(now + cadence, nextAt ? Date.parse(nextAt) : Infinity);
}

export class RecurringReminderService extends RecurringReminderRecords {
  private cancelWake?: () => void;
  private stopped = true;
  private tail: Promise<void> = Promise.resolve();
  private cadence: number;
  private options: RecurringOptions;
  constructor(options: RecurringOptions) {
    super(options.store, options.nextId);
    this.options = options;
    this.cadence = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8')).service.hostTickIntervalMs;
  }
  recover(): Promise<void> {
    this.stopped = false;
    const pending = this.tail.then(async () => {
      if (this.stopped) return;
      this.cancelWake?.();
      try { await settleRecurringReminders(this.options); }
      finally { this.arm(); }
    });
    this.tail = pending.catch(() => {});
    return pending;
  }
  private arm(): void {
    if (this.stopped) return;
    const at = nextRecurringWake(this.options.store, this.options.now(), this.cadence);
    this.cancelWake = this.options.schedule(at, () => this.recover());
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelWake?.();
    this.cancelWake = undefined;
    await this.tail;
  }
}

export async function settleRecurringReminders(ports: Pick<RecurringOptions, 'store' | 'now' | 'deliver'>): Promise<void> {
  const repository = ports.store.recurringReminders;
  const now = () => new Date(ports.now()).toISOString();
  for (const due of repository.due(now())) {
    const owner = { token: randomUUID(), pid: process.pid, processStart: processStart(process.pid) };
    const record = repository.claim(due.id, owner, now(), ownerAlive);
    if (!record) continue;
    try {
      if (record.targetRunId && !ports.store.sessionRepository.transaction(tx => {
        const session = tx.getSession(record.targetRunId!);
        return session?.state === 'running' && session.addressId === record.target;
      }, 'read')) continue;
      const receipt = await send(ports, { to: record.target, ...(record.targetRunId ? { runId: record.targetRunId } : {}), text: record.text });
      if (receipt.accepted) repository.confirm(record, owner.token, now());
    } finally { repository.release(record.id, owner.token); }
  }
}
