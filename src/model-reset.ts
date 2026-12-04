import type { ProbeHandle, QuotaDependencies } from './quota-collection.ts';
import { fableResetInventory, latestQuotaBlock, nextQuotaProbeAction, type ModelResets, type QuotaProtocol } from './quota-screens.ts';

type ResetProbe = Pick<QuotaDependencies, 'transport' | 'now' | 'wait'>;
const command = '/limit-reset fable';

export function supportsFableReset(settings: QuotaProtocol, model: string) {
  return settings.runner === 'claude' && settings.modelPools[model] === 'fable';
}

function resetResponse(text: string) {
  const lines = text.split('\n').map(line => line.replace(/^[\s│┃⎿]+|[\s│┃]+$/gu, '').trim());
  const title = lines.findLast(line => /^Use (?:a|an) .+ reset\?$/i.test(line));
  const selected = lines.findLast(line => /^[❯›>]\s*/u.test(line));
  const confirmsFable = title === 'Use a Fable reset?' && /^[❯›>]\s*(?:\d+[.)]\s*)?Yes, use my Fable reset$/iu.test(selected ?? '');
  const applied = lines.findLast(line => /^Fable reset used(?:\s*·|$)/i.test(line));
  const refusal = lines.findLast(line => /(?:not available|isn['’]t available|couldn['’]t|unknown (?:slash )?command|no .+ reset.*to use|reset kept)/i.test(line));
  return { confirmsFable, applied, refusal, title, selected };
}

async function submitResetCommand(protocol: QuotaProtocol, handle: ProbeHandle, start: number, probe: ResetProbe) {
  let typedAtMs: number | null = null;
  let trustAnsweredAtMs: number | null = null;
  for (let elapsedMs = Date.parse(probe.now()) - start; elapsedMs < protocol.timeouts.overallMs; elapsedMs += protocol.timeouts.pollMs) {
    const capture = await probe.transport.captureOwned(handle);
    if (capture.exited) throw new Error('Claude exited before receiving the Fable reset command');
    elapsedMs = Math.max(elapsedMs, Date.parse(probe.now()) - start);
    const action = nextQuotaProbeAction(protocol, { text: capture.text, typed: typedAtMs === null ? null : command, typedAtMs,
      trustWorkspace: handle.trustWorkspace, trustAnsweredAtMs, submitted: false, elapsedMs, reissuedAtMs: null });
    if (action.kind === 'stop') throw new Error(`Claude reset dialog: ${action.reason}`);
    if (action.kind === 'submit') {
      await probe.transport.sendKeysOwned(handle, ['Enter']);
      return;
    }
    if (action.kind === 'trust') {
      await probe.transport.sendKeysOwned(handle, action.keys);
      trustAnsweredAtMs = elapsedMs;
    }
    if (action.kind === 'type') {
      await probe.transport.sendTextOwned(handle, command);
      typedAtMs = elapsedMs;
    }
    await probe.wait(protocol.timeouts.pollMs);
  }
  throw new Error('Claude did not accept the Fable reset command before the probe deadline');
}

export async function fableResetDialog(settings: QuotaProtocol, handle: ProbeHandle, start: number, probe: ResetProbe, mode: 'inspect' | 'apply'): Promise<ModelResets> {
  const protocol = { ...settings, quotaCommand: command, quota: { ...settings.quota, submitWhen: '^(?:\\$|❯|>)\\s+/limit-reset fable$', panel: ['Use a Fable reset?'] } };
  await submitResetCommand(protocol, handle, start, probe);
  let confirmed = false;
  for (let elapsedMs = Date.parse(probe.now()) - start; elapsedMs < settings.timeouts.overallMs; elapsedMs += settings.timeouts.pollMs) {
    const capture = await probe.transport.captureOwned(handle);
    if (capture.exited) throw new Error('Claude exited before reporting the Fable reset result');
    elapsedMs = Math.max(elapsedMs, Date.parse(probe.now()) - start);
    const block = latestQuotaBlock(protocol, capture.text) ?? '';
    const response = resetResponse(block);
    const inventory = (text: string) => fableResetInventory(text, command, capture.observedAt, settings.quota.env.TZ);
    if (mode === 'inspect') {
      const observed = inventory(block);
      if (response.refusal || observed.available !== 'unknown') return observed;
      if (response.title && response.title !== 'Use a Fable reset?') return observed;
    } else {
      if (response.refusal) throw new Error(response.refusal);
      if (response.applied) {
        if (!confirmed) throw new Error('Claude reported a used reset before this request confirmed one');
        return inventory(block.slice(block.lastIndexOf(response.applied)));
      }
      if (response.title && response.title !== 'Use a Fable reset?') throw new Error(response.title);
      if (response.title && response.selected && !response.confirmsFable) throw new Error(`Claude selected ${response.selected}`);
      if (!confirmed && response.confirmsFable) {
        confirmed = true;
        await probe.transport.sendKeysOwned(handle, ['Enter']);
      }
    }
    await probe.wait(settings.timeouts.pollMs);
  }
  throw new Error('Claude did not report the requested Fable reset result before the configured probe deadline');
}

export async function applyModelReset(settings: QuotaProtocol, model: string, probe: ResetProbe) {
  if (!supportsFableReset(settings, model)) throw new Error(`No supported reset dialog for ${model} on ${settings.runner}`);
  const start = Date.parse(probe.now());
  const handle = await probe.transport.openOwned(settings, new Date(start + settings.timeouts.overallMs).toISOString());
  try {
    const resets = await fableResetDialog(settings, handle, start, probe, 'apply');
    return { model, applied: true, resets };
  } finally {
    await probe.transport.cleanupOwned(handle);
  }
}
