import { readNativeComposer, matchPendingBrief, observeRunnerScreen, isNativeWorking, isNativeFinished, type ProtocolSettings } from './runner-protocols.ts';
import { runnerLimitDismissKeys } from './quota-screens.ts';
import { createHash } from 'node:crypto';
import type { MessageDeliveryObservation } from './reminder-delivery-diagnostics.ts';

export const unsentComposerReason = 'Recipient composer contains unsent text; submit or clear it in the recipient pane, then run agent ps to retry pending delivery';

export type MessageDeliveryPorts = {
  settings: ProtocolSettings;
  observeDelivery?: (value: MessageDeliveryObservation) => void;
  waitForComposer?: boolean;
  acquire?(): Promise<{ release(): Promise<void> } | null>;
  verify(): Promise<boolean>;
  capture(): Promise<string>;
  paste(message: string): Promise<void>;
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
      paste: async text => { pasted = true; await ports.paste(text); },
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
  if (!settings.native) return refuse('Recipient has no supported native delivery protocol');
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
  await ports.paste(message);
  const pastedAt = ports.now();
  const warningAt = pastedAt + settings.timeouts.transitionMs;
  const deadline = pastedAt + settings.timeouts.overallMs;
  let warned = false;
  let retried = false;
  let sawPending = false;
  let previousFrame: string | undefined;
  for (;;) {
    if (ports.now() >= deadline) return refuse('Recipient did not confirm agent acceptance within the delivery budget');
    if (!warned && ports.now() >= warningAt) { warned = true; process.stderr.write(`Warning: agent acceptance still pending after ${settings.timeouts.transitionMs} ms; waiting\n`); }
    if (!await ports.verify()) return refuse('Recipient identity changed during delivery');
    const screen = await ports.capture();
    const keys = runnerLimitDismissKeys(settings, screen);
    if (keys) {
      const reason = await dismissLimit(keys);
      if (reason) return refuse(reason);
      continue;
    }
    const composer = readNativeComposer(settings, screen);
    if (!composer) return refuse('Recipient screen cannot confirm agent acceptance');
    const inQueue = queued(composer.input);
    const pending = inQueue || matchPendingBrief(settings, composer.input, message) === 'pending' || pendingWrappedMessage(settings, before, screen, message);
    const observation = observeRunnerScreen(settings, { text: screen, version: settings.version, requestedCommand: null });
    const hintOnly = observation.state === 'unknown_screen' && !isNativeWorking(settings, screen) && !isNativeFinished(settings, screen)
      && settings.native.modeHints?.some(hint => screen.split('\n').some(line => line.trim() === hint));
    if (!recognized(screen) || (hintOnly && empty(composer.input) && !sawPending)) return refuse('Recipient screen cannot confirm agent acceptance');
    if ((empty(composer.input) || inQueue) && screen !== before) return await ports.verify() ? { accepted: true } : refuse('Recipient identity changed before receipt');
    if (!empty(composer.input) && !pending && previousFrame === screen) return refuse('Recipient composer contains unrelated input');
    if (pending && !inQueue && !retried && previousFrame === screen) {
      if (!await ports.verify()) return refuse('Recipient identity changed before Enter retry');
      if (await ports.capture() !== screen) return refuse('Recipient composer changed before Enter retry');
      await ports.enter();
      retried = true;
    }
    if (pending) sawPending = true;
    previousFrame = screen;
    await ports.delay(settings.timeouts.pollMs);
  }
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
