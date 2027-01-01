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
import { parsePlanPacketBinding, planInputDigest, checkPlanPacketBinding, planPacketBytes, readPlanInput, type PlanPacketBindingView } from './plan-packet-binding.ts';
export type { PlanPacketBindingView } from './plan-packet-binding.ts';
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
  const current = checkPlanPacketBinding(binding, input.packetDigest, input.planDigest);
  if (current.ok === false) return { approve: false, reason: current.reason };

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
    packetDigest: current.packetDigest,
    planDigest: current.planDigest,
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

/** Read a feature dir and config into a decision input. Unreadable parts stay null. */
export function readPlanAutoApprovalInput(
  featureDir: string,
  options: { repoDir: string; inputsReady: boolean },
): PlanAutoApprovalInput {
  const { mode } = getPlanAutoApprovalConfig(options.repoDir);
  const sizeLimits = getTaskSizeConfig(options.repoDir);
  const read = (name: string) => readPlanInput(featureDir, name);
  const packetBytes = planPacketBytes(read);
  const packetText = packetBytes?.toString('utf-8') ?? '';
  let sizeEstimate: TaskSizeEstimate | null = null;
  if (packetBytes) {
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
    packetDigest: planInputDigest(packetBytes),
    planDigest: planInputDigest(read('plan.md')),
    binding: parsePlanPacketBinding(read('.plan-packet-hash')),
    sizeLimits,
    sizeEstimate,
  };
}
