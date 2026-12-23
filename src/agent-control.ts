import { sameProcessOwnership } from './process-identity.ts';
import type { MessageDeliveryObservation } from './reminder-delivery-diagnostics.ts';
import { stripVTControlCharacters } from 'node:util';
import { commandFailure, failureContext } from './cli-contract.ts';
import { isReadOnlySqliteError, warnReadOnlySqliteError } from './state-store.ts';
import type { ProcessIdentity, ProcessObservation, SessionActivity, SessionRecord, SessionRepository, WorkResult } from './session-state.ts';
import type { SessionCloseCheck, SessionEnd } from './reminders.ts';

export type ActivityUpdate = Pick<SessionActivity, 'project' | 'features' | 'phase'>;
export type ActivityEvent = {
  kind: 'started' | 'updated' | 'ended';
  session: SessionRecord;
  project: string;
};
export type VerifiedSender = { kind: 'agent'; runId: string } | { kind: 'system' };
export type DeliveryReceipt = { accepted: true; receiptId: string } | { accepted: false; reason: string };
export interface AgentControlCoordinator {
  closeReserved?(session: SessionRecord): Promise<SessionRecord>;
  prepareClose(session: SessionRecord, options: { force?: boolean; reason?: string }): Promise<SessionRecord>;
  observe(session: SessionRecord, observation: ProcessObservation): Promise<SessionRecord>;
  updateActivity(session: SessionRecord, update: ActivityUpdate, events: readonly ActivityEvent[]): Promise<SessionRecord>;
  finalize(session: SessionRecord, events: readonly ActivityEvent[], closedBy?: string): Promise<SessionRecord>;
  publish(events: readonly ActivityEvent[]): Promise<void>;
  acceptPendingReport(session: SessionRecord): Promise<SessionRecord>;
}
export interface AgentControlDependencies {
  repository: SessionRepository;
  coordinator: AgentControlCoordinator;
  scanner: {
    inspect(identity: ProcessIdentity): Promise<ProcessObservation>;
    inspectMany?(identities: readonly ProcessIdentity[]): Promise<ProcessObservation[]>;
  };
  authority: { resolve(caller: unknown): Promise<VerifiedSender> };
  transport: {
    deliver(target: ProcessIdentity, text: string, observeDelivery?: (value: MessageDeliveryObservation) => void, senderActive?: () => Promise<boolean>, skipBusyComposer?: boolean): Promise<DeliveryReceipt>;
    close(target: ProcessIdentity): Promise<void>;
    closeWorker?(session: SessionRecord): Promise<void>;
    interrupt(target: ProcessIdentity): Promise<void>;
  };
  reminders: { sessionEnded(input: SessionEnd): SessionCloseCheck };
  projects: readonly string[];
  agentTypes: readonly string[];
  agentPhases?: readonly string[];
  resultNotices?: {
    retainedFinishedSession(id: string): SessionRecord | undefined;
    dismissInactive(runId: string, closedBy?: string): void;
  };
}
export type MessageRequest = { to: string; text: string; runId?: string; skipBusyComposer?: boolean; observeDelivery?: (value: MessageDeliveryObservation) => void };
export type MainAttachment = {
  id: 'main';
  runId: string;
  tmuxSocket: string;
  tmuxSession: string;
  tmuxPane: string;
  pid: number;
  startedAt: string;
  machineId: string;
  bootId: string;
};
export class MainAttachedElsewhereError extends Error {
  readonly session: SessionRecord;

  constructor(session: SessionRecord) {
    super('Main is already attached from another live pane');
    this.name = 'MainAttachedElsewhereError';
    this.session = session;
  }
}
export type CloseOptions = { force?: boolean; reason?: string };
type ReconciliationDiagnostic = { code: 'WORKER_RESULT_PENDING' | 'REPORT_WATCHER_EXITED'; reason: string };
export type CloseResult = { forcedClose?: { reason: string }; closed: boolean; unfinished: SessionCloseCheck['unfinished']; result?: WorkResult['status']; reconciliation?: ReconciliationDiagnostic };
export type AgentPsSession = SessionRecord & { reconciliation?: ReconciliationDiagnostic };

class ProcessOwnershipChangedError extends Error {
  readonly observation: ProcessObservation;

  constructor(observation: ProcessObservation) {
    super('Session is not confirmed alive: process ownership changed');
    this.observation = observation;
  }
}

export class AgentControlService {
  private dependencies: AgentControlDependencies;
  private closing = new Map<string, Promise<CloseResult>>();

  constructor(dependencies: AgentControlDependencies) {
    this.dependencies = dependencies;
  }

  private sessions(): SessionRecord[] {
    return this.dependencies.repository.transaction(tx => structuredClone(tx.listSessions()), 'read');
  }

  private activeSessions(): SessionRecord[] {
    return this.dependencies.repository.transaction(tx => structuredClone(tx.listActiveSessions?.() ?? tx.listSessions().filter(session => session.state !== 'finished')), 'read');
  }

  private session(runId: string): SessionRecord | undefined {
    return this.dependencies.repository.transaction(tx => structuredClone(tx.getSession(runId)), 'read');
  }

  private sameProcess(expected: ProcessIdentity, actual: ProcessIdentity): boolean {
    return sameProcessOwnership(expected, actual);
  }

  private events(session: SessionRecord, kind: ActivityEvent['kind']): ActivityEvent[] {
    return session.activity ? [{ kind, session: structuredClone(session), project: session.activity.project }] : [];
  }

  private async inspect(identity: ProcessIdentity, requireOwnership = false): Promise<ProcessObservation> {
    let observation: ProcessObservation;
    try {
      observation = await this.dependencies.scanner.inspect(identity);
    } catch (error) {
      observation = { state: 'unknown', observedAt: new Date().toISOString(), error: String(error) };
    }
    return this.checkedObservation(identity, observation, requireOwnership);
  }

  private checkedObservation(identity: ProcessIdentity, observation: ProcessObservation, requireOwnership = false): ProcessObservation {
    if (observation.state === 'alive' && !this.sameProcess(identity, observation.identity)) {
      observation = { state: 'exited', observedAt: observation.observedAt, exitCode: null, evidence: 'Process identity no longer belongs to this run' };
      if (requireOwnership) throw new ProcessOwnershipChangedError(observation);
    }
    return observation;
  }

  private async exitedReportWatcher(session: SessionRecord): Promise<ReconciliationDiagnostic | undefined> {
    const worker = session.launchContext?.wrapper ?? session.worker;
    if (session.result || !worker) return;
    const observation = await this.inspect(worker);
    if (observation.state !== 'exited') return;
    return { code: 'REPORT_WATCHER_EXITED', reason: `Runner is alive, but report watcher ${worker.pid} has exited for run ${session.runId}; no report has been accepted` };
  }

  private async reconcile(session: SessionRecord, observed?: ProcessObservation, closedBy?: string): Promise<SessionRecord> {
    const process = session.process;
    if (!session.result && session.launchContext?.reportPath && (session.state === 'running' || session.state === 'exited')) {
      session = await this.dependencies.coordinator.acceptPendingReport(session);
    }
    if (session.state === 'running' && session.process) {
      let observation = observed && process && this.sameProcess(process, session.process)
        ? this.checkedObservation(session.process, observed)
        : await this.inspect(session.process);
      const current = this.session(session.runId);
      if (current?.state === 'running' && current.process && this.sameProcess(session.process, current.process)) {
        session = current;
        observation = this.checkedObservation(session.process, observation);
        if (observation.state === 'alive') observation = { ...observation, identity: structuredClone(session.process) };
      }
      session = await this.dependencies.coordinator.observe(session, observation);
    }
    if (session.state === 'exited') {
      session = await this.dependencies.coordinator.finalize(session, this.events(session, 'ended'), closedBy);
    }
    return session;
  }

  private async live(id: string): Promise<SessionRecord> {
    const candidates = this.activeSessions().filter(session => session.addressId === id);
    if (candidates.length !== 1) throw new Error(`Unknown or ambiguous session: ${id}`);
    const session = await this.reconcile(candidates[0]);
    if (session.state !== 'running' || !session.process || session.observation?.state !== 'alive') {
      throw new Error(`Session is not confirmed alive: ${id}`);
    }
    return session;
  }

  async ps(): Promise<AgentPsSession[]> {
    const sessions: AgentPsSession[] = [];
    const candidates = this.activeSessions();
    const observations = new Map<string, ProcessObservation>();
    if (this.dependencies.scanner.inspectMany) {
      const running = candidates.filter(session => session.state === 'running' && session.process);
      if (running.length) {
        let batch: ProcessObservation[];
        try {
          batch = await this.dependencies.scanner.inspectMany(running.map(session => session.process!));
          if (batch.length !== running.length) throw new Error('Incomplete process scan');
        } catch (error) {
          const observedAt = new Date().toISOString();
          batch = running.map(() => ({ state: 'unknown', observedAt, error: String(error) }));
        }
        running.forEach((session, index) => observations.set(session.runId, batch[index]));
      }
    }
    for (const candidate of candidates) {
      try {
        const session = await this.reconcile(candidate, observations.get(candidate.runId));
        if (session.state === 'running') {
          const reconciliation = session.observation?.state === 'alive' ? await this.exitedReportWatcher(session) : undefined;
          sessions.push({ ...session, ...(reconciliation ? { reconciliation } : {}) });
        }
      } catch (error) {
        if (isReadOnlySqliteError(error)) {
          warnReadOnlySqliteError(error, `Agent list reconciliation unavailable for ${candidate.runId}`);
          const current = this.session(candidate.runId) ?? candidate;
          if (current.state !== 'running' || !current.process) continue;
          const batchObservation = observations.get(candidate.runId);
          const observation = batchObservation && candidate.process && this.sameProcess(current.process, candidate.process)
            ? this.checkedObservation(current.process, batchObservation)
            : await this.inspect(current.process);
          if (observation.state === 'exited') continue;
          const reconciliation = observation.state === 'alive' ? await this.exitedReportWatcher(current) : undefined;
          sessions.push({ ...current, observation, ...(reconciliation ? { reconciliation } : {}) });
          continue;
        }
        const failure = failureContext(error);
        if (failure?.code !== 'WORKER_RESULT_PENDING') throw error;
        const current = this.session(candidate.runId) ?? candidate;
        sessions.push({ ...current, ...(current.process ? { observation: await this.inspect(current.process) } : {}), reconciliation: { code: 'WORKER_RESULT_PENDING', reason: failure.reason ?? failure.message } });
      }
    }
    return sessions;
  }

  async message(input: MessageRequest, caller: unknown): Promise<DeliveryReceipt> {
    if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('Message text is required');
    const sender = await this.dependencies.authority.resolve(caller);
    let address = 'raf';
    let senderActive: (() => Promise<boolean>) | undefined;
    if (sender.kind === 'agent') {
      const registered = this.session(sender.runId);
      if (!registered || registered.addressId === 'raf') throw new Error('Unverified sender');
      const session = await this.live(registered.addressId);
      if (session.runId !== sender.runId) throw new Error('Sender run is no longer active');
      address = session.addressId;
      senderActive = () => this.isMessageSenderActive(session);
    } else if (sender.kind !== 'system') {
      throw new Error('Unverified sender');
    }
    const target = await this.live(input.to);
    if (input.runId !== undefined && target.runId !== input.runId) throw new Error(`Recipient run is no longer active: ${input.to}`);
    const text = stripVTControlCharacters(input.text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
    if (!text.trim()) throw new Error('Message text is required');
    await this.confirmMessageRecipient(target);
    const receipt = await this.dependencies.transport.deliver(target.process!, `[${address}] ${text}`, input.observeDelivery, senderActive, input.skipBusyComposer);
    if (!receipt.accepted) throw commandFailure({
      code: 'MESSAGE_NOT_ACCEPTED', message: `Message delivery failed: ${receipt.reason}`,
      stage: 'message', source: 'agent-control.transport', sourceCode: 'MESSAGE_NOT_ACCEPTED', reason: receipt.reason,
      received: input.to, expected: 'confirmed agent acceptance', found: null,
      completed: [], pending: ['message-acceptance'], retrySafe: null,
      remediation: ['Перевірте фактичне прийняття повідомлення одержувачем перед повторним викликом.'],
    });
    await this.confirmMessageRecipient(target);
    return receipt;
  }

  private async isMessageSenderActive(sender: SessionRecord): Promise<boolean> {
    const identity = sender.process!;
    const isCurrent = () => {
      const current = this.session(sender.runId);
      return current?.state === 'running' && !!current.process && this.sameProcess(identity, current.process);
    };
    if (!isCurrent()) return false;
    return (await this.inspect(identity)).state === 'alive' && isCurrent();
  }

  private async confirmMessageRecipient(target: SessionRecord): Promise<void> {
    const confirmCurrent = () => {
      const active = this.activeSessions().filter(session => session.addressId === target.addressId);
      const current = active[0];
      if (active.length !== 1 || current.runId !== target.runId || current.state !== 'running' ||
          !target.process || !current.process || !this.sameProcess(target.process, current.process)) {
        throw new Error(`Recipient run is no longer active: ${target.addressId}`);
      }
    };
    confirmCurrent();
    const observation = await this.inspect(target.process!);
    if (observation.state !== 'alive') throw new Error(`Recipient is not confirmed alive: ${target.addressId}`);
    confirmCurrent();
  }

  async update(id: string, update: ActivityUpdate): Promise<SessionRecord> {
    if (!this.dependencies.projects.includes(update.project)) throw new Error('Unknown project');
    if (!Array.isArray(update.features) || !update.features.length || update.features.some(feature => typeof feature !== 'string' || !feature.trim())) {
      throw new Error('Nonempty features are required');
    }
    if (!(this.dependencies.agentPhases ?? this.dependencies.agentTypes).includes(update.phase)) throw new Error('Unknown phase');
    const session = await this.live(id);
    if (!session.activity) throw new Error('Session activity is missing');
    const activity = { project: update.project, features: [...update.features], phase: update.phase };
    const changed = { ...session, activity: { ...session.activity, ...activity } };
    const events = session.activity.project !== update.project
      ? [...this.events(session, 'ended'), ...this.events(changed, 'started')]
      : this.events(changed, 'updated');
    return this.dependencies.coordinator.updateActivity(session, activity, events);
  }

  private sessionForClose(id: string): SessionRecord {
    const rows = this.sessions();
    const byRun = rows.filter(row => row.runId === id);
    if (byRun.length > 1) throw new Error(`Unknown or ambiguous session: ${id}`);
    if (byRun.length === 1) return byRun[0];
    const sameAddress = rows.filter(row => row.addressId === id);
    const active = sameAddress.filter(row => row.state !== 'finished');
    if (active.length > 1) throw new Error(`Unknown or ambiguous session: ${id}`);
    if (active.length === 1) return active[0];
    const finished = sameAddress.filter(row => row.state === 'finished')
      .sort((left, right) => (right.finishedAt ?? '').localeCompare(left.finishedAt ?? ''));
    if (finished.length > 0) return finished[0];
    const retained = this.dependencies.resultNotices?.retainedFinishedSession(id);
    if (retained) return retained;
    throw new Error(`Unknown or ambiguous session: ${id}`);
  }

  async close(id: string, options: CloseOptions = {}, closedBy?: string): Promise<CloseResult> {
    options = { ...(options.force === true ? { force: true } : {}), ...(typeof options.reason === 'string' && options.reason.trim() ? { reason: options.reason.trim() } : {}) };
    const session = this.sessionForClose(id);
    const pending = this.closing.get(session.runId);
    if (pending) return pending;
    const closing = this.closeSelected(session, options, closedBy);
    this.closing.set(session.runId, closing);
    try { return await closing; }
    finally { if (this.closing.get(session.runId) === closing) this.closing.delete(session.runId); }
  }

  private async closeSelected(session: SessionRecord, options: CloseOptions, closedBy?: string): Promise<CloseResult> {
    const id = session.addressId;
    const finishedResult = async (finished: SessionRecord): Promise<CloseResult> => {
      if (this.session(finished.runId)) await this.dependencies.transport.closeWorker?.(finished);
      this.dependencies.resultNotices?.dismissInactive(finished.runId, closedBy);
      return { closed: true, unfinished: [], ...(finished.result ? { result: finished.result.status, ...(finished.result.forcedClose ? { forcedClose: finished.result.forcedClose } : {}) } : {}) };
    };
    if (session.state === 'finished') return finishedResult(session);
    if (session.state === 'reserved' && this.dependencies.coordinator.closeReserved) {
      const finished = await this.dependencies.coordinator.closeReserved(session);
      return { closed: finished.state === 'finished', unfinished: [] };
    }
    const closeExited = async (observation?: ProcessObservation): Promise<CloseResult> => {
      session = this.session(session.runId) ?? session;
      if (session.state === 'finished') return finishedResult(session);
      if (options.force && session.process) session = await this.dependencies.coordinator.prepareClose(session, options);
      await this.dependencies.transport.closeWorker?.(session);
      session = this.session(session.runId) ?? session;
      const final = await this.reconcile(session, observation, closedBy);
      return { closed: final.state === 'finished', unfinished: [], ...(final.result ? { result: final.result.status, ...(final.result.forcedClose ? { forcedClose: final.result.forcedClose } : {}) } : {}) };
    };
    if (session.state === 'exited') {
      if (options.force && session.process) {
        const observation = await this.inspect(session.process, true);
        if (observation.state === 'unknown') throw new Error(`Cannot recover ${session.runId}: process identity is unknown; preserve its worker and retry agent close --id ${id} --force --reason TEXT after process observation is available`);
        if (observation.state === 'alive') {
          session = await this.dependencies.coordinator.prepareClose(session, options);
          const current = this.session(session.runId);
          if (!current || current.state !== 'exited' || current.revision !== session.revision || !current.process || !this.sameProcess(session.process!, current.process)) throw new Error('Session changed before recovery close transport');
          await this.dependencies.transport.close(session.process!);
        }
      }
      return closeExited();
    }
    if (session.state !== 'running' || !session.process) {
      throw new Error(`Session is not confirmed alive: ${id}`);
    }
    let observation: ProcessObservation;
    try { observation = await this.inspect(session.process, true); }
    catch (error) {
      if (error instanceof ProcessOwnershipChangedError) await this.reconcile(session, error.observation);
      throw error;
    }
    if (observation.state !== 'alive') {
      if (observation.state === 'exited') return closeExited(observation);
      throw new Error(`Session is not confirmed alive: ${id}`);
    }
    const selected = session;
    session = this.session(session.runId) ?? session;
    if (!options.force) session = await this.dependencies.coordinator.acceptPendingReport(session);
    if (session.runId !== selected.runId || session.state !== 'running' || !session.process || !this.sameProcess(selected.process!, session.process)) throw new Error('Selected run changed during report acceptance');
    const reconciliation = await this.exitedReportWatcher(session);
    const check = this.dependencies.reminders.sessionEnded({ address: session.addressId, confirmedSucceeded: session.result?.status === 'succeeded', crashed: false });
    if (!check.allowed) {
      const receipt = await this.dependencies.transport.deliver(session.process!, `[raf] Unfinished reminders:\n${check.unfinished.map(reminder => `${reminder.id}: ${reminder.text}`).join('\n')}`);
      if (!receipt.accepted) throw new Error(`Reminder delivery failed: ${receipt.reason}`);
      return { closed: false, unfinished: check.unfinished, ...(reconciliation ? { reconciliation } : {}) };
    }
    session = await this.dependencies.coordinator.prepareClose(session, options);
    const current = this.session(session.runId);
    if (!current || current.state !== 'running' || !current.process || !this.sameProcess(session.process!, current.process) || current.revision !== session.revision) throw new Error('Session changed before close transport');
    await this.dependencies.transport.close(session.process!);
    const closed = await closeExited({ state: 'exited', observedAt: new Date().toISOString(), exitCode: null, evidence: 'Transport confirmed orderly session closure' });
    return { ...closed, ...(reconciliation ? { reconciliation } : {}) };
  }

  async interrupt(id: string): Promise<void> {
    const session = await this.live(id);
    await this.dependencies.transport.interrupt(session.process!);
  }

  async attachMain(identity: ProcessIdentity, register: () => SessionRecord): Promise<SessionRecord> {
    for (const candidate of this.activeSessions()) {
      if (candidate.addressId !== 'main' || candidate.state === 'finished') continue;
      const observation = candidate.state === 'running' && candidate.process ? await this.inspect(candidate.process) : undefined;
      if (observation?.state === 'alive' && this.sameProcess(candidate.process!, identity) && this.sameProcess(identity, candidate.process!)) return candidate;
      if (observation?.state === 'alive' || observation?.state === 'unknown') throw new MainAttachedElsewhereError(candidate);
      const session = await this.reconcile(candidate, observation);
      if (session.state !== 'finished') throw new MainAttachedElsewhereError(session);
    }
    return register();
  }

  async started(runId: string): Promise<void> {
    const registered = this.session(runId);
    if (!registered) throw new Error('Unknown run');
    const session = await this.live(registered.addressId);
    if (session.runId !== runId) throw new Error('Run is no longer active');
    await this.dependencies.coordinator.publish(this.events(session, 'started'));
  }
}
