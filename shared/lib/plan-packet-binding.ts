import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface PlanPacketBindingView {
  packetHash?: string;
  planHash?: string;
  source?: string;
  approvedAt?: string;
  approver?: string;
}

/** Read bytes once so a consumer can check the same contents it uses. */
export function readPlanInput(featureDir: string, name: string): Buffer | null {
  try {
    return readFileSync(join(featureDir, name));
  } catch {
    return null;
  }
}

/** Same concatenation as plan_packet_current_hash in plan-packet-binding.sh. */
export function planPacketBytes(read: (name: string) => Buffer | null): Buffer | null {
  const header = read('task-packet-header.md');
  const details = read('task-packet-details.md');
  const single = read('task-packet.md');
  const parts = header && details ? [header, details] : [];
  if (single) parts.push(single);
  return parts.length ? Buffer.concat(parts) : null;
}

export function planInputDigest(bytes: Buffer | null): string | null {
  return bytes && createHash('sha256').update(bytes).digest('hex');
}

export function parsePlanPacketBinding(bytes: Buffer | null): PlanPacketBindingView | null {
  try {
    const value: unknown = bytes && JSON.parse(bytes.toString('utf-8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as PlanPacketBindingView : null;
  } catch {
    return null;
  }
}

export function checkPlanPacketBinding(
  binding: PlanPacketBindingView,
  packetDigest: string | null,
  planDigest: string | null,
): { ok: true; packetDigest: string; planDigest: string }
  | { ok: false; reason: 'packet_digest_mismatch' | 'plan_digest_mismatch' } {
  if (!packetDigest || binding.packetHash !== packetDigest) return { ok: false, reason: 'packet_digest_mismatch' };
  if (!planDigest || binding.planHash !== planDigest) return { ok: false, reason: 'plan_digest_mismatch' };
  return { ok: true, packetDigest, planDigest };
}

export function currentPacketHash(featureDir: string): string | null {
  return planInputDigest(planPacketBytes((name) => readPlanInput(featureDir, name)));
}
