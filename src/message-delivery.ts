import { readNativeComposer, matchPendingBrief, observeRunnerScreen, isNativeWorking, isNativeFinished, nativeDeliveryContext, type ProtocolSettings } from './runner-protocols.ts';
import { runnerLimitDismissKeys } from './quota-screens.ts';
import { createHash } from 'node:crypto';
import type { MessageDeliveryObservation } from './reminder-delivery-diagnostics.ts';

export const unsentComposerReason = 'Recipient composer contains unsent text; submit or clear it in the recipient pane, then run agent ps to retry pending delivery';

export type MessageDeliveryPorts = {
  settings: ProtocolSettings;
  observeDelivery?: (value: MessageDeliveryObservation) => void;
  waitForComposer?: boolean;
  finishUnconfirmedAtDeadline?: boolean;
  clearUnacceptedDraft?(): Promise<void>;
  recordedDraft?(): Promise<string | null>;
  acquire?(): Promise<{ release(): Promise<void> } | null>;
  verify(): Promise<boolean>;
  capture(): Promise<string>;
  paste(message: string, beforeEnter?: () => Promise<void>): Promise<void>;
  enter(): Promise<void>;
  keys?(keys: readonly string[]): Promise<void>;
  now(): number;
  delay(ms: number): Promise<void>;
};

function recognizedMessageScreen(settings: ProtocolSettings, screen: string): boolean {
  const hints = settings.native?.modeHints ?? [];
  const state = observeRunnerScreen(settings, { text: screen, version: settings.version, requestedCommand: null }).state;
  return state === 'ready' || state === 'unknown_screen' && (isNativeWorking(settings, screen) || isNativeFinished(settings, screen)
    || hints.length > 0 && screen.split('\n').some(line => hints.includes(line.trim())));
}

export function messageComposerReady(settings: ProtocolSettings, screen: string): boolean {
  if (runnerLimitDismissKeys(settings, screen)) return true;
  const composer = readNativeComposer(settings, screen);
  return !!settings.native && recognizedMessageScreen(settings, screen) && !!composer
    && !(settings.runner === 'claude' && composer.input === 'Press up to edit queued messages')
    && (composer.input === '' || (settings.markers.ready ?? []).includes(composer.input));
}

export function matchesRecordedDraft(settings: ProtocolSettings, recorded: string | null, screen: string): boolean {
  if (!recorded || !settings.native || settings.runner !== 'claude') return false;
  const draft = readNativeComposer(settings, recorded);
  const composer = readNativeComposer(settings, screen);
  if (!draft?.input || draft.input !== composer?.input || draft.input === 'Press up to edit queued messages'
    || settings.markers.ready?.includes(draft.input)) return false;
  if (new RegExp(settings.native.pendingPaste.pattern, 'u').test(draft.input)) {
    return pendingWrappedMessage(settings, recorded, screen, draft.input);
  }
  return nativeDeliveryContext(settings, recorded.split('\n'), draft.line).footer
    === nativeDeliveryContext(settings, screen.split('\n'), composer.line).footer;
}

export async function deliverCheckedMessage(ports: MessageDeliveryPorts, message: string): Promise<{ accepted: boolean; reason?: string }> {
  if (!ports.observeDelivery) return deliverWithLease(ports, message);
  let paneBeforeHash: string | null = null;
  let paneAfterHash: string | null = null;
  let pasted = false;
  let result: { accepted: boolean; reason?: string } = { accepted: false };
  try {
    result = await deliverWithLease({
      ...ports,
      capture: async () => {
        const screen = await ports.capture();
        const hash = createHash('sha256').update(screen).digest('hex');
        if (pasted) paneAfterHash = hash;
        else paneBeforeHash = hash;
        return screen;
      },
      paste: async (text, beforeEnter) => { pasted = true; await ports.paste(text, beforeEnter); },
    }, message);
    return result;
  } catch (error) {
    result = { accepted: false, reason: error instanceof Error ? error.message : String(error) };
    throw error;
  } finally {
    ports.observeDelivery({ accepted: result.accepted, reason: result.reason ?? null, paneBeforeHash, paneAfterHash });
  }
}

async function deliverWithLease(ports: MessageDeliveryPorts, message: string): Promise<{ accepted: boolean; reason?: string }> {
  if (!ports.acquire) return deliverInComposer(ports, message);
  if (!await ports.verify()) return { accepted: false, reason: 'Recipient identity is no longer verified' };
  let lease: { release(): Promise<void> } | null = null;
  let leaseWarned = false;
  const acquireLease = async (): Promise<string | null> => {
    lease = await ports.acquire!();
    while (!lease) {
      if (!leaseWarned) { leaseWarned = true; process.stderr.write('Warning: another delivery owns the recipient composer; waiting\n'); }
      if (!await ports.verify()) return 'Recipient identity changed while waiting for delivery';
      await ports.delay(ports.settings.timeouts.transitionMs);
      lease = await ports.acquire!();
    }
    return null;
  };
  const busy = await acquireLease();
  if (busy) return { accepted: false, reason: busy };
  try {
    return await deliverInComposer(ports, message, async () => {
      await lease?.release();
      lease = null;
      await ports.delay(ports.settings.timeouts.transitionMs);
      if (!await ports.verify()) return 'Recipient identity changed while waiting for composer';
      return acquireLease();
    });
  } finally {
    await lease?.release();
  }
}

async function deliverInComposer(
  ports: MessageDeliveryPorts,
  message: string,
  waitWhileOwned?: () => Promise<string | null>,
): Promise<{ accepted: boolean; reason?: string }> {
  const refuse = (reason: string) => ({ accepted: false, reason });
  const settings = ports.settings;
  const native = settings.native;
  if (!native) return refuse('Recipient has no supported native delivery protocol');
  const recognized = (screen: string) => recognizedMessageScreen(settings, screen);
  const queued = (input: string | undefined) => settings.runner === 'claude' && input === 'Press up to edit queued messages';
  const empty = (input: string | undefined) => !queued(input) && (input === '' || input !== undefined && (settings.markers.ready ?? []).includes(input));
  const dismissLimit = async (keys: readonly string[]): Promise<string | null> => {
    if (!ports.keys) return 'Recipient limit modal has no key transport';
    if (!await ports.verify()) return 'Recipient identity changed before limit modal dismissal';
    await ports.keys(keys);
    await ports.delay(settings.timeouts.pollMs);
    return null;
  };
  if (!await ports.verify()) return refuse('Recipient identity is no longer verified');
  let before = await ports.capture();
  let draftWarned = false;
  for (;;) {
    const keys = runnerLimitDismissKeys(settings, before);
    if (keys) {
      const reason = await dismissLimit(keys);
      if (reason) return refuse(reason);
      before = await ports.capture();
      continue;
    }
    const composer = readNativeComposer(settings, before);
    if (!recognized(before) || !composer) return refuse('Recipient has no recognized empty agent composer');
    if (empty(composer.input)) break;
    if (ports.recordedDraft && matchesRecordedDraft(settings, await ports.recordedDraft(), before)
      && await clearVerifiedDraft(ports, before)) {
      before = await ports.capture();
      continue;
    }
    if (!ports.waitForComposer) return refuse(queued(composer.input) ? 'Recipient has no recognized empty agent composer' : unsentComposerReason);
    if (!queued(composer.input) && !draftWarned) {
      process.stderr.write(`Warning: ${unsentComposerReason}; waiting for the owner\n`);
      draftWarned = true;
    }
    if (waitWhileOwned) {
      const reason = await waitWhileOwned();
      if (reason) return refuse(reason);
    } else {
      await ports.delay(settings.timeouts.transitionMs);
      if (!await ports.verify()) return refuse('Recipient identity changed while waiting for composer');
    }
    before = await ports.capture();
  }
  if (!await ports.verify()) return refuse('Recipient identity changed before insertion');
  let pastedMarker: string | undefined;
  const recordPastedMarker = ports.clearUnacceptedDraft && settings.runner === 'claude' ? async () => {
    if (!ports.recordedDraft) await ports.delay(settings.timeouts.pollMs);
    if (!await ports.verify()) throw new Error('Recipient identity changed during delivery');
    const screen = await ports.recordedDraft?.() ?? await ports.capture();
    const input = readNativeComposer(settings, screen)?.input;
    if (input && new RegExp(native.pendingPaste.pattern, 'u').test(input)) pastedMarker = input;
  } : undefined;
  await ports.paste(message, recordPastedMarker);
  const deadline = ports.now() + settings.timeouts.transitionMs;
  let warned = false;
  let retried = false;
  let previousFrame: string | undefined;
  let previousPending = false;
  let confirmEnter = false;
  for (;;) {
    if (!await ports.verify()) return refuse('Recipient identity changed during delivery');
    const screen = await ports.capture();
    const keys = runnerLimitDismissKeys(settings, screen);
    if (keys) {
      const reason = await dismissLimit(keys);
      if (reason) return refuse(reason);
      previousPending = false;
      confirmEnter = false;
      continue;
    }
    const composer = readNativeComposer(settings, screen);
    if (!composer) return refuse('Recipient screen cannot confirm agent acceptance');
    const inQueue = queued(composer.input);
    const ownPasteMarker = pastedMarker !== undefined && composer.input === pastedMarker
      && pendingWrappedMessage(settings, before, screen, pastedMarker);
    const pending = inQueue || ownPasteMarker || matchPendingBrief(settings, composer.input, message) === 'pending'
      || pendingWrappedMessage(settings, before, screen, message);
    const observation = observeRunnerScreen(settings, { text: screen, version: settings.version, requestedCommand: null });
    const pendingHint = observation.state === 'unknown_screen' && pending && settings.native.modeHints?.some(hint => screen.split('\n').some(line => line.trim() === hint));
    if (!recognized(screen) && !pendingHint) return refuse('Recipient screen cannot confirm agent acceptance');
    if ((empty(composer.input) || inQueue) && screen !== before) return await ports.verify() ? { accepted: true } : refuse('Recipient identity changed before receipt');
    if (ports.now() >= deadline) {
      const knownDraft = ownPasteMarker || screen === previousFrame && composer.input === message
        && pendingWrappedMessage(settings, before, screen, message);
      const canClearDraft = knownDraft && ports.clearUnacceptedDraft !== undefined;
      if (canClearDraft || ports.finishUnconfirmedAtDeadline) {
        const cleared = knownDraft && await clearVerifiedDraft(ports, screen);
        return refuse(cleared ? 'Unaccepted agent message cleared from composer' : 'Agent acceptance is unconfirmed after bounded delivery verification');
      }
      if (!warned) process.stderr.write(`Warning: agent acceptance still pending after ${settings.timeouts.transitionMs} ms; waiting\n`);
      warned = true;
    }
    if (!pending && previousFrame === screen) {
      return refuse(empty(composer.input) ? 'Recipient screen cannot confirm agent acceptance' : 'Recipient composer contains unrelated input');
    }
    if (pending && !inQueue && confirmEnter) {
      await ports.enter();
      retried = true;
    }
    confirmEnter = pending && !inQueue && previousPending && !retried;
    previousPending = pending && !inQueue;
    previousFrame = screen;
    if (confirmEnter) continue;
    await ports.delay(settings.timeouts.pollMs);
  }
}

export async function clearVerifiedDraft(
  ports: Pick<MessageDeliveryPorts, 'settings' | 'clearUnacceptedDraft' | 'verify' | 'capture' | 'delay'>,
  screen: string,
): Promise<boolean> {
  if (!ports.clearUnacceptedDraft || ports.settings.runner !== 'claude') return false;
  if (!recognizedMessageScreen(ports.settings, screen) || isNativeWorking(ports.settings, screen)) return false;
  if (!await ports.verify() || await ports.capture() !== screen) return false;
  await ports.clearUnacceptedDraft();
  await ports.delay(ports.settings.timeouts.pollMs);
  return await ports.verify() && readNativeComposer(ports.settings, await ports.capture())?.input === '';
}

function pendingWrappedMessage(settings: ProtocolSettings, before: string, screen: string, message: string): boolean {
  const baseline = readNativeComposer(settings, before)!;
  const composer = readNativeComposer(settings, screen)!;
  const hints = settings.native?.modeHints ?? [];
  const mode = (line: string) => hints.includes(line) || (settings.markers.ready ?? []).some(marker => line.includes(marker)) ? '\u0000mode' : line;
  const footer = before.split('\n').slice(baseline.line + 1).map(line => line.trim()).filter(Boolean);
  const following = screen.split('\n').slice(composer.line + 1).map(line => line.trim()).filter(Boolean);
  const divider = (line: string) => /^─+$/u.test(line);
  let bodyEnd = following.length - footer.length;
  if (footer.length > 0 && divider(footer[0])) {
    bodyEnd = following.findLastIndex(divider);
    if (bodyEnd < 0) return false;
  } else {
    if (bodyEnd < 0 || !footer.every((line, index) => mode(line) === mode(following[bodyEnd + index]))) return false;
  }
  const body = following.slice(0, bodyEnd);
  const compact = (text: string) => text.replace(/\s+/gu, '');
  return compact([composer.input, ...body].join('\n')) === compact(message);
}
