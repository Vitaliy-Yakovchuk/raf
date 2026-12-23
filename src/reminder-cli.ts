import { readFileSync } from 'node:fs';
import { RecurringReminderRecords } from './recurring-reminder-service.ts';
import { processStart, ownerAlive, send } from './reminder-delivery.ts';
import { runtimeHealthSummary } from './health-summary-runtime.ts';
import { busyComposerReason, unrecognizedComposerReason, unsentComposerReason } from './message-delivery.ts';
import { settleArchiveEvents } from './archive-events-runtime.ts';
import { gitAllowed } from './git.ts';
import { pruneArchivedTestGroups } from './prune-archived-test-groups.ts';
import { randomUUID } from 'node:crypto';
import type { ReminderDeliveryAttempt } from './reminder-delivery-diagnostics.ts';
import type { Handler } from './cli.ts';
import type { StateStore, DeliveryClaimOwner } from './state-store.ts';
import { reminderDeliveryKey, retryStateOperation } from './state-store.ts';
import type { EventCatalog } from './event-registry.ts';
import type { DeliveryReceipt, MessageRequest, VerifiedSender } from './agent-control.ts';
import { ReminderError, ReminderService, type Reminder, type ReminderBinding, type UpdateReminder } from './reminders.ts';
import { validateEventId } from './event-catalog.ts';
import { commandFailure } from './cli-contract.ts';
import type { SessionRecord } from './session-state.ts';
import type { PsSessionView, ResultNotice } from './launcher-notice.ts';

export type ReminderCommand =
  | 'reminder recurring add'
  | 'reminder recurring list'
  | 'reminder recurring update'
  | 'reminder recurring remove'
  | 'reminder add'
  | 'reminder list'
  | 'reminder update'
  | 'reminder activate'
  | 'reminder close'
  | 'reminder reassign'
  | 'reminder close-all';

export interface CommandStatePorts {
  orchestratorRoot?: string;
  homeDirectory?: string;
  store: StateStore;
  now: () => number;
  nextReminderId: () => string;
  catalog: EventCatalog;
  validateResourceQueueId?: (id: string) => Promise<boolean>;
  deliver: (request: MessageRequest, sender: VerifiedSender) => Promise<DeliveryReceipt>;
  deliveryReady?: (request: MessageRequest) => Promise<boolean>;
}

export interface CommandSettleReport {
  activated: string[];
  delivered: string[];
  undelivered: { id: string; reason: string }[];
  notices: string[];
  pruned: string[];
}

const remediation: Record<string, string> = {
  MISSING_REQUIRED: 'Передайте всі обов’язкові параметри команди.',
  INVALID_VALUE: 'Передайте значення з дозволеного переліку conf/raf-constants.json.',
  REMINDER_INVALID_PERIOD: 'Передайте додатне скінченне число секунд у --every.',
  REMINDER_INVALID_TIME: 'Передайте час ISO 8601 з явним зсувом або Z, наприклад 2026-10-22T18:00:00+03:00.',
  REMINDER_BINDING_INCOMPLETE: 'Задайте --event, --event-id та --event-action разом або не задавайте жодного.',
  REMINDER_UPDATE_EMPTY: 'Передайте хоча б одне з --at, --text або повну трійку прив’язки події.',
  EVENT_ID_INVALID: 'Передайте ID об’єкта, сумісний з idKind обраної події.',
  SESSION_NOT_ACTIVE: 'Оберіть адресата з активних сесій raf agent ps, включно з main.',
  REMINDER_NOT_FOUND: 'Перевірте ID за raf reminder list.',
  REMINDER_CLOSED: 'Закрите нагадування не змінюється; створіть нове через raf reminder add.',
  REMINDER_ACTIVE: 'Закрийте спрацьоване нагадування через raf reminder close --id <ID> --reason <причина>, потім створіть нове через raf reminder add --to <поточний адресний ID> --at <новий час> --text <текст>; за потреби додайте повну трійку прив’язки події.',
  REMINDER_DUPLICATE: 'Повторіть команду: ID нагадування згенеровано повторно.',
};

function reminderFailure(code: string, message: string, received: unknown = null): Error {
  let step = remediation[code] ?? 'Виправте причину та повторіть команду.';
  if (code === 'REMINDER_ACTIVE' && received && typeof received === 'object' && 'id' in received && 'assignedTo' in received
      && typeof received.id === 'string' && typeof received.assignedTo === 'string') {
    const argument = (value: string) => /^[\w.:/@-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
    const { id, assignedTo } = received;
    step = step.replace('<ID>', () => argument(id)).replace('<поточний адресний ID>', () => argument(assignedTo));
  }
  return Object.assign(commandFailure({ code, message, stage: 'reminder', source: 'reminder-cli', sourceCode: code, reason: message,
    received, expected: null, found: null, completed: [], pending: [], retrySafe: true,
    remediation: [step] }), { code });
}

function translated<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof ReminderError) throw reminderFailure(error.code, error.message, error.details);
    throw error;
  }
}

function isoClock(ports: Pick<CommandStatePorts, 'now'>): () => string {
  return () => {
    const value = ports.now();
    if (!Number.isFinite(value)) throw new Error('Command clock is unavailable');
    return new Date(value).toISOString();
  };
}

function reminderService(ports: CommandStatePorts): ReminderService {
  return new ReminderService({ repository: ports.store.reminderRepository, now: isoClock(ports), nextId: ports.nextReminderId,
    approvedEventKinds: ports.catalog.events.map(event => event.id) });
}

function parameter(params: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) if (params[name] !== undefined && params[name] !== null) return params[name];
  return undefined;
}

function requiredText(params: Record<string, unknown>, option: string, ...names: string[]): string {
  const value = parameter(params, ...names);
  if (value === undefined) throw reminderFailure('MISSING_REQUIRED', `${option} is required`);
  if (typeof value !== 'string') throw reminderFailure('INVALID_VALUE', `${option} must be a string`, value);
  return value;
}

function optionalText(params: Record<string, unknown>, option: string, ...names: string[]): string | undefined {
  const value = parameter(params, ...names);
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw reminderFailure('INVALID_VALUE', `${option} must be a string`, value);
  return value;
}

async function bindingFrom(params: Record<string, unknown>, ports: CommandStatePorts): Promise<ReminderBinding | undefined> {
  const catalog = ports.catalog;
  const kind = optionalText(params, '--event', 'event');
  const id = optionalText(params, '--event-id', 'event-id', 'eventId');
  const action = optionalText(params, '--event-action', 'event-action', 'eventAction');
  const given = [kind, id, action].filter(value => value !== undefined).length;
  if (given === 0) return undefined;
  if (given !== 3) throw reminderFailure('REMINDER_BINDING_INCOMPLETE', 'Event binding requires --event, --event-id and --event-action together', { event: kind ?? null, eventId: id ?? null, eventAction: action ?? null });
  if (!catalog.events.some(event => event.id === kind)) throw reminderFailure('INVALID_VALUE', `Unknown event kind: ${kind}`, kind);
  if (action !== 'activate' && action !== 'close') throw reminderFailure('INVALID_VALUE', `Invalid binding action: ${action}`, action);
  if (!validateEventId(catalog, kind!, id!)) throw reminderFailure('EVENT_ID_INVALID', `Invalid ${catalog.events.find(event => event.id === kind)!.idKind} event ID: ${id}`, id);
  if (catalog.events.find(event => event.id === kind)!.idKind === 'resourceQueueId' &&
      (!ports.validateResourceQueueId || !await ports.validateResourceQueueId(id!))) throw reminderFailure('EVENT_ID_INVALID', `Unknown resourceQueueId: ${id}`, id);
  return { kind: kind!, id: id!, action };
}

export function createReminderHandlers(ports: CommandStatePorts): Record<ReminderCommand, Handler> {
  const service = () => reminderService(ports);
  return {
    ...createRecurringReminderHandlers(ports),
    'reminder add': async params => {
      const to = requiredText(params, '--to', 'to');
      const at = requiredText(params, '--at', 'at');
      const text = requiredText(params, '--text', 'text');
      const binding = await bindingFrom(params, ports);
      return translated(() => service().add({ to, at, text, ...(binding ? { binding } : {}) }));
    },
    'reminder list': async params => {
      const to = optionalText(params, '--to', 'to');
      const reminders = service();
      return translated(() => { reminders.activateDue(); return reminders.list(to); });
    },
    'reminder update': async params => {
      const id = requiredText(params, '--id', 'id');
      const at = optionalText(params, '--at', 'at');
      const text = optionalText(params, '--text', 'text');
      const binding = await bindingFrom(params, ports);
      const patch: UpdateReminder = { ...(at !== undefined ? { at } : {}), ...(text !== undefined ? { text } : {}), ...(binding ? { binding } : {}) };
      if (!Object.keys(patch).length) throw reminderFailure('REMINDER_UPDATE_EMPTY', 'Update requires --at, --text or a complete event binding');
      return translated(() => service().update(id, patch));
    },
    'reminder activate': async params => {
      const id = requiredText(params, '--id', 'id');
      return translated(() => service().activate(id));
    },
    'reminder close': async params => {
      const id = requiredText(params, '--id', 'id');
      const reason = requiredText(params, '--reason', 'reason');
      if (!reason.trim()) throw reminderFailure('INVALID_VALUE', '--reason must not be blank');
      return translated(() => service().close(id, reason));
    },
    'reminder reassign': async params => {
      const id = requiredText(params, '--id', 'id');
      const to = requiredText(params, '--to', 'to');
      return translated(() => service().reassign(id, to));
    },
    'reminder close-all': async params => {
      const createdFor = requiredText(params, '--created-for', 'created-for', 'createdFor');
      const reason = requiredText(params, '--reason', 'reason');
      if (!createdFor.trim()) throw reminderFailure('INVALID_VALUE', '--created-for must not be blank');
      if (!reason.trim()) throw reminderFailure('INVALID_VALUE', '--reason must not be blank');
      return translated(() => service().closeAll(createdFor, reason));
    },
  };
}

export function reminderDeliveryText(reminder: Pick<Reminder, 'id' | 'text' | 'createdFor' | 'assignedTo'>): string {
  return reminder.createdFor === reminder.assignedTo
    ? `Reminder ${reminder.id}: ${reminder.text}`
    : `Reminder ${reminder.id} (created for ${reminder.createdFor}, assigned to ${reminder.assignedTo}): ${reminder.text}`;
}

function applyPendingFacts(ports: CommandStatePorts, at: string): void {
  const kinds = new Set(ports.catalog.events.map(event => event.id));
  const applicable = (fact: { event: { kind: string; id: string } }) => kinds.has(fact.event.kind) && validateEventId(ports.catalog, fact.event.kind, fact.event.id);
  for (let pass = 0; pass < 32; pass++) {
    const keys = ports.store.eventRepository.transaction(tx => tx.listPending().filter(applicable).map(fact => fact.key), 'read');
    let applied = 0;
    for (const key of keys) {
      const done = ports.store.eventRepository.transaction(tx => {
        const fact = tx.listPending().find(item => item.key === key);
        if (!fact || !applicable(fact)) return false;
        if (tx.applyReminderEvent(fact.event, at) !== 'delivered') return false;
        tx.deletePending(fact.key);
        return true;
      });
      if (done) applied++;
    }
    if (!applied) return;
  }
}

async function deliverClaimedReminder(
  ports: CommandStatePorts,
  claimed: { reminder: Reminder; key: string },
  token: string,
  clock: () => string,
): Promise<DeliveryReceipt> {
  const attempt: ReminderDeliveryAttempt = {
    id: randomUUID(), reminderId: claimed.reminder.id, pid: process.pid, startedAt: clock(),
    completedAt: null, accepted: null, reason: null, receiptId: null, markWritten: false, transport: null,
  };
  const persistDiagnosticIfAvailable = () => {
    try { ports.store.reminderDeliveries.recordAttempt(attempt); } catch { return; }
  };
  persistDiagnosticIfAvailable();
  try {
    const receipt = await send(ports, {
      to: claimed.reminder.assignedTo, text: reminderDeliveryText(claimed.reminder),
      observeDelivery: observation => { attempt.transport = observation; persistDiagnosticIfAvailable(); },
    });
    attempt.accepted = receipt.accepted;
    if (receipt.accepted) {
      attempt.receiptId = receipt.receiptId;
      attempt.markWritten = ports.store.reminderDeliveries.confirm({
        reminderId: claimed.reminder.id, key: claimed.key, receiptId: receipt.receiptId, deliveredAt: clock(),
      }, token);
    } else {
      attempt.reason = receipt.reason;
      ports.store.reminderDeliveries.release(claimed.reminder.id, token);
    }
    return receipt;
  } catch (error) {
    attempt.reason = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    attempt.completedAt = clock();
    persistDiagnosticIfAvailable();
  }
}

export async function settleCommandState(ports: CommandStatePorts): Promise<CommandSettleReport> {
  const report: CommandSettleReport = { activated: [], delivered: [], undelivered: [], notices: [], pruned: [] };
  const clock = isoClock(ports);
  if (ports.orchestratorRoot) {
    try { await settleArchiveEvents(ports.store, ports.orchestratorRoot, ports.catalog); }
    catch (error) { process.emitWarning(String(error)); }
    try { await runtimeHealthSummary(ports.store, ports.orchestratorRoot, () => deliverHealthSummaries(ports)).settle(); }
    catch (error) { process.emitWarning(String(error)); }
  }
  const readiness = new Map<string, Promise<boolean>>();
  const ready = (request: MessageRequest) => {
    const key = JSON.stringify([request.to, request.runId ?? null]);
    if (!readiness.has(key)) readiness.set(key, ports.deliveryReady?.(request) ?? Promise.resolve(true));
    return readiness.get(key)!;
  };
  await settleResultNotices({ ...ports, deliveryReady: ready }, 'sweep');
  const reminders = reminderService(ports);
  report.activated.push(...reminders.activateDue().map(reminder => reminder.id));
  applyPendingFacts(ports, clock());
  report.pruned.push(...reminders.pruneClosed());
  let owner: DeliveryClaimOwner | undefined;
  const claimOwner = () => owner ??= { token: randomUUID(), pid: process.pid, processStart: processStart(process.pid) };
  const active = (address: string) => ports.store.reminderRepository.transaction(tx => tx.session(address)?.active === true, 'read');
  for (const reminder of reminders.list().filter(item => item.state === 'active')) {
    const key = reminderDeliveryKey(reminder);
    if (ports.store.reminderDeliveries.get(reminder.id)?.key === key) continue;
    if (!active(reminder.assignedTo)) {
      report.undelivered.push({ id: reminder.id, reason: `Recipient session is not active: ${reminder.assignedTo}` });
      continue;
    }
    if (!await ready({ to: reminder.assignedTo, text: reminderDeliveryText(reminder) })) {
      report.undelivered.push({ id: reminder.id, reason: 'Message delivery failed: Recipient has no recognized empty agent composer' });
      continue;
    }
    const claimed = ports.store.reminderDeliveries.claim(reminder.id, claimOwner(), clock(), ownerAlive);
    if (!claimed) continue;
    const receipt = await deliverClaimedReminder(ports, claimed, owner!.token, clock);
    if (receipt.accepted) {
      report.delivered.push(reminder.id);
    } else {
      report.undelivered.push({ id: reminder.id, reason: receipt.reason });
    }
  }
  return report;
}

export async function closeArchivedBugsAfterWorkerSession(root: string, homeDirectory: string | undefined): Promise<void> {
  if (!homeDirectory || homeDirectory === process.env.RAF_QA_HOME) return;
  try {
    const bugs = await import('./close-archived-change-bugs-production.ts');
    await bugs.closeArchivedBugsForHome(root, homeDirectory);
  } catch (error) {
    process.emitWarning(error instanceof Error ? error.message : String(error));
  }
}

export async function pruneArchivedGroupsAfterWorkerSession(root: string): Promise<void> {
  if (!gitAllowed()) return;
  try {
    await pruneArchivedTestGroups(root);
  } catch (error) {
    process.emitWarning(String(error));
  }
}

const resultAlreadyPasted = [
  'Recipient identity changed during delivery',
  'Recipient screen cannot confirm agent acceptance',
  'Recipient composer contains unrelated input',
  'Recipient identity changed before Enter retry',
  'Recipient composer changed before Enter retry',
  'Agent acceptance is unconfirmed after bounded delivery verification',
  'Recipient identity changed before receipt',
];

function resultNoticeAlreadyPasted(notice: Pick<ResultNotice, 'lastError'>): boolean {
  const error = notice.lastError ?? '';
  return resultAlreadyPasted.some(reason => error.includes(reason));
}

function finishedNotice(store: StateStore, notice: ResultNotice): boolean {
  const session = store.sessionRepository.transaction(tx => tx.getSession(notice.runId), 'read');
  return (session?.state ?? notice.source.state) === 'finished';
}

function composerBlocked(error: string | null): boolean {
  return !!error && (error.endsWith(unrecognizedComposerReason) || error.endsWith(unsentComposerReason));
}

export async function settleResultNotices(ports: Pick<CommandStatePorts, 'store' | 'now' | 'deliver' | 'deliveryReady'>, mode: 'notify' | 'sweep' = 'notify'): Promise<void> {
  let owner: DeliveryClaimOwner | undefined;
  const readiness = new Map<string, Promise<boolean>>();
  const blockedRecipients = new Set<string>();
  const claimOwner = () => owner ??= { token: randomUUID(), pid: process.pid, processStart: processStart(process.pid) };
  for (const notice of ports.store.resultNotices.list().filter(row => row.state === 'pending')) {
    if (blockedRecipients.has(notice.recipient)) continue;
    const inactive = `Recipient session is not active: ${notice.recipient} (${notice.recipientRunId ?? 'unresolved run'})`;
    if (notice.lastError === inactive) {
      const eligible = ports.store.sessionRepository.transaction(tx => {
        let recipient: SessionRecord | undefined;
        if (notice.recipientRunId !== null) recipient = tx.getSession(notice.recipientRunId);
        else if (!notice.id.startsWith(`${notice.runId}:report-rejected:`)) {
          recipient = tx.findRunningSession ? tx.findRunningSession(notice.recipient)
            : (tx.listActiveSessions?.() ?? tx.listSessions()).find(row => row.addressId === notice.recipient && row.state === 'running');
        }
        return recipient?.addressId === notice.recipient && recipient.state;
      }, 'read');
      if ((!eligible && notice.recipientRunId === null) || eligible === 'reserved') continue;
    }
    if (resultNoticeAlreadyPasted(notice) && finishedNotice(ports.store, notice)) {
      const recipient = ports.store.sessionRepository.transaction(tx => tx.getSession(notice.recipientRunId ?? ''), 'read');
      if (notice.recipientRunId === null || recipient?.addressId === notice.recipient && (recipient.state === 'running' || recipient.state === 'reserved')) continue;
    }
    if (ports.deliveryReady && (mode === 'sweep' || composerBlocked(notice.lastError))) {
      const key = JSON.stringify([notice.recipient, notice.recipientRunId]);
      if (!readiness.has(key)) readiness.set(key, ports.deliveryReady({ to: notice.recipient, ...(notice.recipientRunId ? { runId: notice.recipientRunId } : {}), text: notice.text }));
      if (!await readiness.get(key)) continue;
    }
    const pending = ports.store.sessionRepository.transaction(() => {
      const claimed = ports.store.resultNotices.claim(notice.id, claimOwner(), new Date(ports.now()).toISOString(), ownerAlive);
      if (!claimed) return undefined;
      try {
        const target = ports.store.sessionRepository.transaction(tx => {
          const row = claimed.recipientRunId === null ? undefined : tx.getSession(claimed.recipientRunId);
          return row?.runId === claimed.recipientRunId && row.addressId === claimed.recipient && row.state === 'running' ? row : undefined;
        }, 'read');
        if (!target) throw new Error(`Recipient session is not active: ${claimed.recipient} (${claimed.recipientRunId ?? 'unresolved run'})`);
        return { claimed, target };
      } catch (failure) {
        ports.store.resultNotices.complete(notice.id, owner!.token, failure instanceof Error ? failure.message : String(failure));
        return undefined;
      }
    });
    if (!pending) continue;
    const receipt = await send(ports, {
      to: pending.claimed.recipient, runId: pending.target.runId, text: pending.claimed.text,
      ...(mode === 'sweep' ? { skipBusyComposer: true } : {}),
    });
    const error = receipt.accepted ? null : receipt.reason;
    ports.store.resultNotices.complete(notice.id, owner!.token, error);
    if (mode === 'sweep' && (composerBlocked(error) || error?.endsWith(busyComposerReason))) {
      blockedRecipients.add(notice.recipient);
    }
  }
}

export function inactiveRecipientNotice(notice: Pick<ResultNotice, 'state' | 'lastError'>): boolean {
  if (notice.state === 'undelivered') return true;
  const error = notice.lastError ?? '';
  return notice.state === 'pending' && error.startsWith('Recipient session is not active:');
}

export function retainedFinishedSession(store: StateStore, id: string): SessionRecord | undefined {
  const storedRunIds = store.sessionRepository.transaction(tx => tx.listSessions().map(row => row.runId), 'read');
  const stored = new Set(storedRunIds);
  const blocking = store.resultNotices.list().filter(notice => inactiveRecipientNotice(notice) && !stored.has(notice.runId));
  const sameRun = blocking.filter(notice => notice.runId === id || notice.source.runId === id);
  const sameAddress = blocking.filter(notice => notice.source.addressId === id);
  const matches = sameRun.length > 0 ? sameRun : sameAddress;
  const newest = matches.sort((left, right) => {
    const byTime = (right.source.finishedAt ?? '').localeCompare(left.source.finishedAt ?? '');
    if (byTime !== 0) return byTime;
    return right.runId.localeCompare(left.runId);
  })[0];
  if (!newest) return undefined;
  return { ...newest.source, state: 'finished' };
}

export function dismissInactiveRecipientNotices(store: StateStore, runId: string, closedBy?: string): void {
  const ids = store.resultNotices.list()
    .filter(notice => {
      if (notice.runId !== runId) return false;
      if (inactiveRecipientNotice(notice)) return true;
      if (closedBy !== 'main' || notice.recipient !== closedBy) return false;
      if (notice.state !== 'pending' || resultNoticeAlreadyPasted(notice)) return false;
      return notice.id === `${runId}:result-notice`;
    })
    .map(notice => notice.id);
  if (ids.length === 0) return;
  store.resultNotices.delete(ids);
}

export function resultNoticeViews(store: StateStore, sessions: readonly SessionRecord[]): PsSessionView[] {
  const notices = store.resultNotices.list();
  const noticeRunIds = [...new Set(notices.filter(notice => notice.state !== 'delivered').map(notice => notice.runId))];
  const stored = noticeRunIds.length === 0 ? [] : store.sessionRepository.transaction(tx =>
    tx.listSessionsByRunIds?.(noticeRunIds) ?? tx.listSessions().filter(row => noticeRunIds.includes(row.runId)), 'read');
  const hidden = new Set(notices.filter(notice => notice.state === 'pending' && resultNoticeAlreadyPasted(notice) && (stored.find(row => row.runId === notice.runId)?.state ?? notice.source.state) === 'finished').map(notice => notice.runId));
  const rows = [...sessions];
  const pending = new Set(notices.filter(notice => notice.state !== 'delivered' && !hidden.has(notice.runId)).map(notice => notice.runId));
  for (const session of stored) {
    if (pending.has(session.runId) && !rows.some(row => row.runId === session.runId)) rows.push(session);
  }
  for (const notice of notices) {
    if (notice.state !== 'delivered' && !hidden.has(notice.runId) && !rows.some(row => row.runId === notice.runId)) rows.push(notice.source);
  }
  return rows.map(session => {
    const notice = notices.find(row => row.id === `${session.runId}:result-notice`)
      ?? notices.findLast(row => row.runId === session.runId && row.state === 'pending')
      ?? notices.findLast(row => row.runId === session.runId);
    if (!notice) return session;
    const { id, recipient, state, attempts, lastError } = notice;
    return { ...session, resultNotice: { id, recipient, state, attempts, lastError } };
  });
}

async function deliverHealthSummaries(ports: CommandStatePorts): Promise<void> {
  const { state: { contention } } = JSON.parse(readFileSync(`${ports.orchestratorRoot}/conf/raf.json`, 'utf8'));
  const budget = { transitionMs: contention.timeoutMs, pollMs: contention.retryDelayMs };
  if (![budget.transitionMs, budget.pollMs].every(value => Number.isFinite(value) && value > 0)) throw new Error('Invalid conf/raf.json#/state/contention');
  let owner: DeliveryClaimOwner | undefined;
  const claimOwner = () => owner ??= { token: randomUUID(), pid: process.pid, processStart: processStart(process.pid) };
  const facts = ports.store.sessionRepository.transaction(tx => tx.listPending().filter(intent => intent.event === 'raf.health-summary'
    && !(intent.payload as { mainDelivered?: boolean; mainDelivery?: unknown })?.mainDelivered
    && !(intent.payload as { mainDelivery?: unknown })?.mainDelivery), 'read');
  for (const fact of facts) {
    const claimed = ports.store.healthSummary.claim(fact.id, claimOwner(), new Date(ports.now()).toISOString(), ownerAlive);
    if (!claimed) continue;
    const receipt = await send(ports, { to: 'main', runId: claimed.recipientRunId, text: JSON.stringify(claimed.event) });
    await retryStateOperation(() => ports.store.healthSummary.complete(fact.id, owner!.token, receipt.accepted), budget);
  }
}

function createRecurringReminderHandlers(ports: CommandStatePorts): Record<Extract<ReminderCommand, `reminder recurring ${string}`>, Handler> {
  const records = new RecurringReminderRecords(ports.store, ports.nextReminderId);
  return {
    'reminder recurring add': async params => translated(() => records.add({
      to: requiredText(params, '--to', 'to'), text: requiredText(params, '--text', 'text'),
      every: Number(parameter(params, 'every')), at: requiredText(params, '--at', 'at'),
    })),
    'reminder recurring list': async () => records.list(),
    'reminder recurring update': async params => translated(() => {
      const id = requiredText(params, '--id', 'id');
      const to = optionalText(params, '--to', 'to');
      const text = optionalText(params, '--text', 'text');
      const at = optionalText(params, '--at', 'at');
      const every = parameter(params, 'every');
      return records.update(id, {
        ...(to !== undefined ? { to } : {}), ...(text !== undefined ? { text } : {}),
        ...(at !== undefined ? { at } : {}), ...(every !== undefined ? { every: Number(every) } : {}),
      });
    }),
    'reminder recurring remove': async params => translated(() => records.remove(requiredText(params, '--id', 'id'))),
  };
}
