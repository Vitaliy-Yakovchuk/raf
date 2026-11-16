import assert from 'node:assert/strict';
import * as reminders from '../src/reminders.ts';
import type { StateStore } from '../src/state-store.ts';
import type { MessageRequest, VerifiedSender } from '../src/agent-control.ts';

// Test-scaffold surface. Move the declarations to production during implement;
// this class supplies signatures only and is never used as the tested subject.
export type RecurringReminder = {
  id: string; text: string; target: string; periodSeconds: number; nextAt: string;
};
export type RecurringInput = { to: string; text: string; every: number; at: string };
export type RecurringOptions = {
  store: StateStore;
  now: () => number;
  nextId: () => string;
  deliver: (request: MessageRequest, sender: VerifiedSender) => Promise<
    { accepted: true; receiptId: string } | { accepted: false; reason: string }>;
  schedule: (at: number, wake: () => Promise<void>) => () => void;
};
export class RecurringReminderScaffold {
  constructor(_options: RecurringOptions) { throw new Error('NotImplemented'); }
  add(_input: RecurringInput): RecurringReminder { throw new Error('NotImplemented'); }
  list(): RecurringReminder[] { throw new Error('NotImplemented'); }
  update(_id: string, _patch: Partial<RecurringInput>): RecurringReminder { throw new Error('NotImplemented'); }
  remove(_id: string): void { throw new Error('NotImplemented'); }
  recover(): Promise<void> { throw new Error('NotImplemented'); }
  stop(): Promise<void> { throw new Error('NotImplemented'); }
}

export function recurring(options: RecurringOptions): RecurringReminderScaffold {
  const Constructor = (reminders as unknown as {
    RecurringReminderService?: typeof RecurringReminderScaffold;
  }).RecurringReminderService;
  assert.equal(typeof Constructor, 'function',
    'Recurring reminder type is absent: reminders must expose RecurringReminderService');
  return new Constructor!(options);
}
