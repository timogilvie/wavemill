/**
 * Automatic plan approval for low-risk tasks (HOK-3471).
 *
 * With `mill.planningMode: auto-low-risk` the monitor asks this module, after
 * the inputs-before-approval gate (HOK-3253) passed, whether the mill may
 * approve a plan itself. {@link decidePlanAutoApproval} is pure and fail
 * closed: anything it cannot positively establish declines, and a declined
 * plan waits for a person exactly as in `interactive` mode.
 *
 * A plan is approved under rule `low-risk-v1` only when all hold:
 *   - the plan and packet bytes on disk are the ones the preparation binding
 *     (`.plan-packet-hash`, source `preparation`) recorded;
 *   - the packet selects `Risk: Low` (`extractRiskLevel`);
 *   - the HOK-3469 size estimate has an added-lines figure and is within the
 *     configured `taskSize` limits (`evaluateTaskSize`, enforced even when the
 *     picker hold is disabled);
 *   - the packet predicts at least one file, every predicted path is a safe
 *     repo-relative path, and none of them — globs expanded conservatively —
 *     can match a configured core path.
 *
 * Risk is about the task, never the model: nothing here reads a route.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPlanAutoApprovalConfig, getTaskSizeConfig, type PlanningMode } from './config.ts';
import { extractPredictedFiles, extractRiskLevel, type RiskLevel } from './task-packet-utils.ts';
import {
  estimateTaskSize,
  evaluateTaskSize,
  parseSizeSection,
  type TaskSizeEstimate,
  type TaskSizeLimits,
} from './task-size.ts';

export const PLAN_AUTO_APPROVAL_RULE_ID = 'low-risk-v1';

export type PlanAutoApprovalDecline =
  | 'mode_off'
  | 'inputs_not_ready'
  | 'binding_missing'
  | 'packet_digest_mismatch'
  | 'plan_digest_mismatch'
  | 'risk_missing'
  | 'risk_not_low'
  | 'size_unknown'
  | 'size_over_limit'
  | 'predicted_files_empty'
  | `predicted_file_unsafe:${string}`
  | `core_path_touched:${string}`;

export interface PlanAutoApprovalRuleInputs {
  risk: RiskLevel;
  addedLines: number;
  maxAddedLines: number;
  fileCount: number;
  maxFiles: number;
  predictedFiles: string[];
  corePaths: string[];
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
  corePaths: readonly string[];
  sizeLimits: TaskSizeLimits;
  /** HOK-3469 estimate of the packet; null when it could not be computed. */
  sizeEstimate: TaskSizeEstimate | null;
}

const GLOB_CHARS = /[*?[\]{}]/;

function normalizeForMatch(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

/** A predicted path the decision cannot reason about safely. */
function isUnsafePath(raw: string): boolean {
  const path = raw.trim().replace(/\\/g, '/');
  if (!path || path.startsWith('/') || path.startsWith('~') || path.includes('://') || /^[a-z]:/i.test(path)) return true;
  return path.split('/').some((segment) => segment === '..');
}

/** Regex for one glob segment; `**` and brace sets match anything (conservative). */
function globSegmentRegex(segment: string): RegExp {
  if (segment === '**' || /[{}]/.test(segment)) return /^.*$/;
  let source = '';
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else if (ch === '[') {
      const close = segment.indexOf(']', i + 1);
      if (close === -1) return /^.*$/;
      source += `[${segment.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = close;
    } else source += ch.replace(/[.+^$()|\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/**
 * Whether a predicted path (or glob) can touch a core path. Matching is by
 * whole trailing path segments and case-insensitive: `wavemill-monitor.sh`
 * matches `shared/lib/wavemill-monitor.sh` but not `not-wavemill-monitor.sh`.
 * A glob blocks when its final segment can match the core path's basename.
 */
export function predictedPathTouchesCore(predicted: string, core: string): boolean {
  const path = normalizeForMatch(predicted);
  const corePath = normalizeForMatch(core);
  if (!path || !corePath) return false;
  const coreSegments = corePath.split('/');
  const pathSegments = path.split('/');
  if (GLOB_CHARS.test(path)) {
    const last = pathSegments[pathSegments.length - 1];
    // A trailing `**` (or a directory glob) can reach any file below it.
    if (last === '**') return true;
    return globSegmentRegex(last).test(coreSegments[coreSegments.length - 1]);
  }
  if (coreSegments.length > pathSegments.length) return false;
  const tail = pathSegments.slice(pathSegments.length - coreSegments.length);
  return tail.every((segment, index) => segment === coreSegments[index]);
}

/** Decide whether the mill may approve this plan itself. Pure; fails closed. */
export function decidePlanAutoApproval(input: PlanAutoApprovalInput): PlanAutoApprovalDecision {
  if (input.mode !== 'auto-low-risk') return { approve: false, reason: 'mode_off' };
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

  const risk = extractRiskLevel(input.packetText);
  if (!risk) return { approve: false, reason: 'risk_missing' };
  if (risk !== 'Low') return { approve: false, reason: 'risk_not_low' };

  const predicted = [
    ...new Set([...extractPredictedFiles(input.packetText), ...(parseSizeSection(input.packetText)?.files ?? [])]),
  ];
  if (predicted.length === 0) return { approve: false, reason: 'predicted_files_empty' };
  const unsafe = predicted.find(isUnsafePath);
  if (unsafe) return { approve: false, reason: `predicted_file_unsafe:${unsafe}` };
  for (const path of predicted) {
    if (input.corePaths.some((core) => predictedPathTouchesCore(path, core))) {
      return { approve: false, reason: `core_path_touched:${path}` };
    }
  }

  const estimate = input.sizeEstimate;
  if (!estimate || estimate.addedLines === null) return { approve: false, reason: 'size_unknown' };
  const limits: TaskSizeLimits = { ...input.sizeLimits, enabled: true };
  if (evaluateTaskSize(estimate, limits).oversized) return { approve: false, reason: 'size_over_limit' };

  return {
    approve: true,
    packetDigest: input.packetDigest,
    planDigest: input.planDigest,
    rule: {
      id: PLAN_AUTO_APPROVAL_RULE_ID,
      inputs: {
        risk,
        addedLines: estimate.addedLines,
        maxAddedLines: limits.maxAddedLines,
        fileCount: estimate.files.length,
        maxFiles: limits.maxFiles,
        predictedFiles: predicted,
        corePaths: [...input.corePaths],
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
  const { mode, corePaths } = getPlanAutoApprovalConfig(options.repoDir);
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
    corePaths,
    sizeLimits,
    sizeEstimate,
  };
}
