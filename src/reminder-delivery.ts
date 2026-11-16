import { readFileSync } from 'node:fs';
import type { DeliveryClaimOwner } from './state-store.ts';
import type { DeliveryReceipt, MessageRequest, VerifiedSender } from './agent-control.ts';

export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

export function ownerAlive(owner: DeliveryClaimOwner): boolean {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  if (owner.processStart === null) return true;
  const current = processStart(owner.pid);
  return current === null || current === owner.processStart;
}

export async function send(ports: { deliver: (request: MessageRequest, sender: VerifiedSender) => Promise<DeliveryReceipt> }, request: MessageRequest): Promise<DeliveryReceipt> {
  try {
    const receipt = await ports.deliver(request, { kind: 'system' });
    if (receipt && receipt.accepted === true && typeof receipt.receiptId === 'string' && receipt.receiptId) return receipt;
    return { accepted: false, reason: receipt && receipt.accepted === false && typeof receipt.reason === 'string' ? receipt.reason : 'Delivery receipt was not accepted' };
  } catch (error) {
    return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

