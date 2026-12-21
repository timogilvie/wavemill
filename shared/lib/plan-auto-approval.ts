/**
 * Automatic plan approval (HOK-3688).
 *
 * With `mill.planningMode: auto` the monitor asks this module, after the
 * inputs-before-approval gate (HOK-3253) passed, whether the mill may approve
 * a plan itself. {@link decidePlanAutoApproval} is pure and fail-closed:
 * anything it cannot positively establish declines, and a declined plan waits
 * for a person exactly as in `interactive` mode.
 *
 * A plan is approved under rule `oversight-v1` when all hold:
 *   - the plan and packet bytes on disk are the ones the preparation binding
 *     (`.plan-packet-hash`, source `preparation`) recorded;
 *   - the packet does NOT select `Risk: High` (`extractRiskLevel`); a missing
 *     risk label, Medium, Low, or a conflict that excludes High all approve;
 *   - `evaluateTaskSize` does not say the task is oversized (the hold being
 *     disabled in config does not disable the approval limit).
 *
 * Risk is about the task, never the model: nothing here reads a route.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPlanAutoApprovalConfig, getTaskSizeConfig, type PlanningMode } from './config.ts';
import { extractRiskLevel } from './task-packet-utils.ts';
import {
  estimateTaskSize,
  evaluateTaskSize,
  parseSizeSection,
  type TaskSizeEstimate,
  type TaskSizeLimits,
} from './task-size.ts';

export const PLAN_AUTO_APPROVAL_RULE_ID = 'oversight-v1';

export type PlanAutoApprovalDecline =
  | 'mode_off'
  | 'inputs_not_ready'
  | 'binding_missing'
  | 'packet_digest_mismatch'
  | 'plan_digest_mismatch'
  | 'risk_high'
  | 'size_over_limit';

export interface PlanAutoApprovalRuleInputs {
  addedLines: number;
  maxAddedLines: number;
  fileCount: number;
  maxFiles: number;
}

export interface PlanAutoApprovalRule {
  id: typeof PLAN_AUTO_APPROVAL_RULE_ID;
  inputs: PlanAutoApprovalRuleInputs;
}

export type PlanAutoApprovalDecision =
  | { approve: true; rule: PlanAutoApprovalRule; packetDigest: string; planDigest: string }
  | { approve: false; reason: PlanAutoApprovalDecline };

/** The `.plan-packet-hash` fields the decision reads. */
export interface PlanPacketBindingView {
  packetHash?: string;
  planHash?: string;
  source?: string;
  approvedAt?: string;
  approver?: string;
}

export interface PlanAutoApprovalInput {
  mode: PlanningMode;
  /** The inputs-before-approval gate passed this pass. */
  inputsReady: boolean;
  /** Concatenated packet text, in the order the binding hashes it. */
  packetText: string;
  /** sha-256 of the packet bytes on disk now. */
  packetDigest: string | null;
  /** sha-256 of plan.md on disk now. */
  planDigest: string | null;
  binding: PlanPacketBindingView | null;
  sizeLimits: TaskSizeLimits;
  /** HOK-3469 estimate of the packet; null when it could not be computed. */
  sizeEstimate: TaskSizeEstimate | null;
}

/** Decide whether the mill may approve this plan itself. Pure; fails closed. */
export function decidePlanAutoApproval(input: PlanAutoApprovalInput): PlanAutoApprovalDecision {
  if (input.mode !== 'auto') return { approve: false, reason: 'mode_off' };
  if (!input.inputsReady) return { approve: false, reason: 'inputs_not_ready' };

  const binding = input.binding;
  // Only a binding recorded when the approval request was prepared counts: an
  // automatic approval never legitimises a packet the request did not show.
  if (!binding || binding.source !== 'preparation' || !binding.packetHash) {
    return { approve: false, reason: 'binding_missing' };
  }
  if (!input.packetDigest || binding.packetHash !== input.packetDigest) {
    return { approve: false, reason: 'packet_digest_mismatch' };
  }
  if (!input.planDigest || !binding.planHash || binding.planHash !== input.planDigest) {
    return { approve: false, reason: 'plan_digest_mismatch' };
  }

  if (extractRiskLevel(input.packetText) === 'High') {
    return { approve: false, reason: 'risk_high' };
  }

  const estimate = input.sizeEstimate;
  const limits: TaskSizeLimits = { ...input.sizeLimits, enabled: true };
  if (estimate && evaluateTaskSize(estimate, limits).oversized) {
    return { approve: false, reason: 'size_over_limit' };
  }

  return {
    approve: true,
    packetDigest: input.packetDigest,
    planDigest: input.planDigest,
    rule: {
      id: PLAN_AUTO_APPROVAL_RULE_ID,
      inputs: {
        addedLines: estimate?.addedLines ?? 0,
        maxAddedLines: limits.maxAddedLines,
        fileCount: estimate?.files.length ?? 0,
        maxFiles: limits.maxFiles,
      },
    },
  };
}

// ── IO: assemble the input from a feature dir ────────────────────────────────

const PACKET_FILES = ['task-packet-header.md', 'task-packet-details.md', 'task-packet.md'] as const;

/** Packet files in the order `plan_packet_current_hash` concatenates them. */
function packetFiles(featureDir: string): string[] {
  const [header, details, single] = PACKET_FILES.map((name) => join(featureDir, name));
  const files: string[] = [];
  if (existsSync(header) && existsSync(details)) files.push(header, details);
  if (existsSync(single)) files.push(single);
  return files;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readBinding(featureDir: string): PlanPacketBindingView | null {
  try {
    const parsed = JSON.parse(readFileSync(join(featureDir, '.plan-packet-hash'), 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as PlanPacketBindingView) : null;
  } catch {
    return null;
  }
}

/** Read a feature dir and config into a decision input. Unreadable parts stay null. */
export function readPlanAutoApprovalInput(
  featureDir: string,
  options: { repoDir: string; inputsReady: boolean },
): PlanAutoApprovalInput {
  const { mode } = getPlanAutoApprovalConfig(options.repoDir);
  const sizeLimits = getTaskSizeConfig(options.repoDir);
  const files = packetFiles(featureDir);
  const bytes = files.map((file) => readFileSync(file));
  const packetBytes = Buffer.concat(bytes);
  const packetText = packetBytes.toString('utf-8');
  const planPath = join(featureDir, 'plan.md');
  let sizeEstimate: TaskSizeEstimate | null = null;
  if (files.length > 0) {
    sizeEstimate = estimateTaskSize(packetText, { repoDir: options.repoDir, limits: sizeLimits });
    if (sizeEstimate.addedLines === null) {
      const recorded = parseSizeSection(packetText)?.addedLines ?? null;
      if (recorded !== null) sizeEstimate = { ...sizeEstimate, addedLines: recorded, linesSource: 'llm' };
    }
  }
  return {
    mode,
    inputsReady: options.inputsReady,
    packetText,
    packetDigest: files.length > 0 ? sha256(packetBytes) : null,
    planDigest: existsSync(planPath) ? sha256(readFileSync(planPath)) : null,
    binding: readBinding(featureDir),
    sizeLimits,
    sizeEstimate,
  };
}
