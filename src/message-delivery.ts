import { readNativeComposer, matchPendingBrief, observeRunnerScreen, isNativeWorking, isNativeFinished, nativeDeliveryContext, type ProtocolSettings } from './runner-protocols.ts';
import { runnerLimitDismissKeys } from './quota-screens.ts';
import { createHash } from 'node:crypto';
import type { MessageDeliveryObservation } from './reminder-delivery-diagnostics.ts';

export const busyComposerReason = 'Another delivery owns the recipient composer';
export const unrecognizedComposerReason = 'Recipient has no recognized empty agent composer';
export const unsentComposerReason = 'Recipient composer contains unsent text; submit or clear it in the recipient pane, then run agent ps to retry pending delivery';

export type MessageDeliveryPorts = {
  settings: ProtocolSettings;
  observeDelivery?: (value: MessageDeliveryObservation) => void;
  senderActive?(): Promise<boolean>;
  pasteInProgress?(): Promise<boolean>;
  clearUnacceptedDraft?(): Promise<void>;
  recordedDraft?(): Promise<string | null>;
  skipBusyComposer?: boolean;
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

function pasteMarker(settings: ProtocolSettings, input: string | undefined): string | undefined {
  if (input && settings.native && new RegExp(settings.native.pendingPaste.pattern, 'u').test(input)) return input;
}

export function matchesRecordedDraft(settings: ProtocolSettings, recorded: string | null, screen: string): boolean {
  if (!recorded || !settings.native || settings.runner !== 'claude') return false;
  const draft = readNativeComposer(settings, recorded);
  const composer = readNativeComposer(settings, screen);
  if (!draft?.input || draft.input !== composer?.input || draft.input === 'Press up to edit queued messages'
    || settings.markers.ready?.includes(draft.input)) return false;
  if (pasteMarker(settings, draft.input)) {
    return pendingWrappedMessage(settings, recorded, screen, draft.input);
  }
  return nativeDeliveryContext(settings, recorded.split('\n'), draft.line).footer
    === nativeDeliveryContext(settings, screen.split('\n'), composer.line).footer;
}

function matchesPasteMarker(settings: ProtocolSettings, before: string, screen: string, marker: string): boolean {
  return readNativeComposer(settings, screen)?.input === marker
    && pendingWrappedMessage(settings, before, screen, marker);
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
  const verify = () => verifyDelivery(ports, 'Recipient identity changed while waiting for delivery');
  let leaseWarned = false;
  for (;;) {
    const reason = await verify();
    if (reason) return { accepted: false, reason };
    const lease = await ports.acquire();
    if (lease) {
      try { return await deliverInComposer(ports, message); }
      finally { await lease.release(); }
    }
    if (ports.skipBusyComposer) return { accepted: false, reason: busyComposerReason };
    if (!leaseWarned) {
      leaseWarned = true;
      process.stderr.write('Warning: another delivery owns the recipient composer; waiting\n');
    }
    await ports.delay(ports.settings.timeouts.transitionMs);
  }
}

async function verifyDelivery(ports: MessageDeliveryPorts, recipientFailure: string): Promise<string | null> {
  if (ports.senderActive && !await ports.senderActive()) return 'Sender run is no longer active';
  return await ports.verify() ? null : recipientFailure;
}

async function deliverInComposer(
  ports: MessageDeliveryPorts,
  message: string,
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
    const reason = await verifyDelivery(ports, 'Recipient identity changed before limit modal dismissal');
    if (reason) return reason;
    await ports.keys(keys);
    await ports.delay(settings.timeouts.pollMs);
    return null;
  };
  const unavailable = await verifyDelivery(ports, 'Recipient identity is no longer verified');
  if (unavailable) return refuse(unavailable);
  if (await ports.pasteInProgress?.()) return refuse('A previous message is still being pasted into the recipient composer');
  let before = await ports.capture();
  const keys = runnerLimitDismissKeys(settings, before);
  if (keys) {
    const reason = await dismissLimit(keys);
    if (reason) return refuse(reason);
    before = await ports.capture();
  }
  let composer = readNativeComposer(settings, before);
  if (!recognized(before) || !composer) return refuse(unrecognizedComposerReason);
  if (!empty(composer.input) && ports.recordedDraft && matchesRecordedDraft(settings, await ports.recordedDraft(), before)) {
    const reason = await verifyDelivery(ports, 'Recipient identity changed before draft cleanup');
    if (reason) return refuse(reason);
    if (await clearVerifiedDraft(ports, before, pasteMarker(settings, composer.input))) {
      before = await ports.capture();
      composer = readNativeComposer(settings, before);
    }
  }
  if (!recognized(before) || !composer || queued(composer.input)) return refuse(unrecognizedComposerReason);
  if (!empty(composer.input)) return refuse(unsentComposerReason);
  const changedBeforePaste = await verifyDelivery(ports, 'Recipient identity changed before insertion');
  if (changedBeforePaste) return refuse(changedBeforePaste);
  let pastedMarker: string | undefined;
  let stoppedBeforeEnter: string | null = null;
  try {
    await ports.paste(message, async () => {
      if (ports.clearUnacceptedDraft && settings.runner === 'claude') {
        if (!ports.recordedDraft) await ports.delay(settings.timeouts.pollMs);
        const screen = await ports.recordedDraft?.() ?? await ports.capture();
        pastedMarker = pasteMarker(settings, readNativeComposer(settings, screen)?.input);
      }
      stoppedBeforeEnter = await verifyDelivery(ports, 'Recipient identity changed before submission');
      if (!stoppedBeforeEnter && pastedMarker && ports.recordedDraft
        && !matchesPasteMarker(settings, before, await ports.capture(), pastedMarker)) {
        stoppedBeforeEnter = 'Recipient composer changed before submission';
      }
      if (stoppedBeforeEnter) throw new Error(stoppedBeforeEnter);
    });
  } catch (error) {
    if (stoppedBeforeEnter) return refuse(`${stoppedBeforeEnter}; Enter was not sent`);
    throw error;
  }
  const deadline = ports.now() + settings.timeouts.transitionMs;
  let retried = false;
  let previousFrame: string | undefined;
  let previousPending = false;
  let confirmEnter = false;
  for (;;) {
    const reason = await verifyDelivery(ports, 'Recipient identity changed during delivery');
    if (reason) return refuse(`${reason}; agent acceptance is unconfirmed`);
    const screen = await ports.capture();
    const keys = runnerLimitDismissKeys(settings, screen);
    if (keys) {
      if (ports.now() >= deadline) return refuse('Agent acceptance is unconfirmed after bounded delivery verification');
      const reason = await dismissLimit(keys);
      if (reason) return refuse(reason);
      previousPending = false;
      confirmEnter = false;
      continue;
    }
    const composer = readNativeComposer(settings, screen);
    if (!composer) return refuse('Recipient screen cannot confirm agent acceptance');
    const inQueue = queued(composer.input);
    const ownPasteMarker = pastedMarker !== undefined && matchesPasteMarker(settings, before, screen, pastedMarker);
    const pendingText = pastedMarker === undefined && (matchPendingBrief(settings, composer.input, message) === 'pending'
      || pendingWrappedMessage(settings, before, screen, message));
    const pending = inQueue || ownPasteMarker || pendingText;
    const observation = observeRunnerScreen(settings, { text: screen, version: settings.version, requestedCommand: null });
    const pendingHint = observation.state === 'unknown_screen' && pending && settings.native.modeHints?.some(hint => screen.split('\n').some(line => line.trim() === hint));
    if (!recognized(screen) && !pendingHint) return refuse('Recipient screen cannot confirm agent acceptance');
    if ((empty(composer.input) || inQueue) && screen !== before) return await ports.verify() ? { accepted: true } : refuse('Recipient identity changed before receipt');
    if (ports.now() >= deadline) {
      const knownDraft = ownPasteMarker || pendingText && screen === previousFrame && composer.input === message
        && pendingWrappedMessage(settings, before, screen, message);
      const cleared = knownDraft && await clearVerifiedDraft(ports, screen, pastedMarker);
      return refuse(cleared ? 'Unaccepted agent message cleared from composer' : 'Agent acceptance is unconfirmed after bounded delivery verification');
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
  verifiedMarker?: string,
): Promise<boolean> {
  if (!ports.clearUnacceptedDraft || ports.settings.runner !== 'claude') return false;
  const settings = ports.settings;
  if (!recognizedMessageScreen(settings, screen)) return false;
  if (!verifiedMarker && isNativeWorking(settings, screen)) return false;
  if (!await ports.verify()) return false;
  const current = await ports.capture();
  if (current !== screen) {
    if (!verifiedMarker || !recognizedMessageScreen(settings, current)) return false;
    if (!matchesPasteMarker(settings, screen, current, verifiedMarker)) return false;
  }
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
  if (settings.runner === 'claude' && composer.input === message && pasteMarker(settings, message)) {
    const onlyHint = (lines: string[]) => lines.length === 1 && mode(lines[0]) === '\u0000mode';
    if (footer.length === 0 && onlyHint(following)) return true;
    if (following.length === 0 && onlyHint(footer)) return true;
  }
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
