/**
 * Review blocker obligations (HOK-3547).
 *
 * When the mill acts on a refused review verdict it records every blocker that
 * verdict left open in `<featureDir>/.review-blocker-obligations.json`. The
 * ledger survives stage-result replacement (`clear_stage_result`, history
 * writes, a fresh `re-review`), and every later review-result write attaches
 * the open obligations as `artifacts.priorBlockers`. The shared readiness gate
 * (`reviewOutcomePassesReadyGate` / `review_result_passes_ready_gate`) then
 * refuses a verdict until each obligation has one `fixed`/`disputed`
 * resolution, so a second reviewer cannot pass a head by not mentioning the
 * first reviewer's blocker. A completed review that passes the gate clears
 * the ledger.
 *
 * Blocker sources, in order: the tool-recorded findings of the reviewer's
 * last self-review run (`artifacts.reviewIterations`), typed gate findings in
 * the artifacts (scope-guard findings excluded from both sources — the scope
 * guard re-checks those itself), then count-only placeholders so a blocker recorded without details
 * is still carried rather than dropped. Finding text is reviewer output:
 * prompts render it as quoted data.
 *
 * @module review-blocker-obligations
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskWorktreePathStatus } from './task-worktree-resolver.ts';
import { isScopeGuardFinding } from './review-scope-guard.ts';
import {
  extractReviewOutcome,
  existingReviewIterations,
  latestToolIterationAtHead,
  readStageResult,
  reconcileReviewBlockers,
  reviewEffectiveBlockerCount,
  reviewResultPassed,
  writeStageResult,
  type ReviewArtifacts,
  type ReviewBlockerObligation,
  type StageResult,
} from './stage-result.ts';

export const REVIEW_BLOCKER_OBLIGATIONS_FILE = '.review-blocker-obligations.json';
export const REVIEW_BLOCKER_OBLIGATIONS_SCHEMA_VERSION = 1;

interface ObligationLedger {
  schemaVersion: number;
  updatedAt: string;
  obligations: ReviewBlockerObligation[];
}

export function reviewBlockerObligationsPath(featureDir: string): string {
  return join(featureDir, REVIEW_BLOCKER_OBLIGATIONS_FILE);
}

/** Stable identity for one blocker: the same finding always maps to the same id. */
export function reviewBlockerId(input: { location?: string; category?: string; description: string }): string {
  const key = JSON.stringify([
    (input.location ?? '').trim(),
    (input.category ?? '').trim().toLowerCase(),
    input.description.trim(),
  ]);
  return `rb-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function obligation(
  fields: { location?: string; category?: string; description: string },
  reviewedHeadSha: string | undefined,
): ReviewBlockerObligation {
  return {
    id: reviewBlockerId(fields),
    ...(fields.location ? { location: fields.location } : {}),
    ...(fields.category ? { category: fields.category } : {}),
    description: fields.description,
    ...(reviewedHeadSha ? { reviewedHeadSha } : {}),
  };
}

function reviewArtifacts(result: StageResult | null | undefined): ReviewArtifacts & Record<string, unknown> | null {
  const artifacts = result?.artifacts as (ReviewArtifacts & Record<string, unknown>) | undefined;
  return artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts) ? artifacts : null;
}

/**
 * Blockers this review result itself leaves open: empty when its effective
 * blocker count is zero (none found, or every one validly dismissed).
 */
export function openReviewBlockers(result: StageResult | null | undefined, currentHeadSha?: string): ReviewBlockerObligation[] {
  const artifacts = reviewArtifacts(result);
  const outcome = extractReviewOutcome(result, currentHeadSha);
  if (!artifacts || !outcome) return [];
  const effective = reviewEffectiveBlockerCount(outcome) ?? 0;
  if (effective <= 0) return [];
  const recordedHead = typeof artifacts.reviewHeadSha === 'string' ? artifacts.reviewHeadSha : undefined;
  const head = currentHeadSha === undefined ? recordedHead : currentHeadSha;

  const found: ReviewBlockerObligation[] = [];
  let scopeFindings = 0;
  const iterations = existingReviewIterations(artifacts);
  const toolIteration = head ? latestToolIterationAtHead(artifacts, head, result?.attemptRef) : null;
  const hasToolHistory = iterations.some((entry) => entry.source === 'tool');
  const last = toolIteration ?? (hasToolHistory ? null : iterations[iterations.length - 1]);
  for (const finding of last?.findings ?? []) {
    if (finding.severity !== 'blocker' || finding.disposition !== 'open') continue;
    if (isScopeGuardFinding(finding)) {
      scopeFindings += 1;
      continue;
    }
    if (typeof finding.description !== 'string' || !finding.description.trim()) continue;
    found.push(obligation(finding, last.headSha ?? head));
  }
  const gateFindings = Array.isArray(artifacts.findings) ? artifacts.findings as unknown[] : [];
  for (const raw of gateFindings) {
    const finding = raw as { category?: unknown; message?: unknown; offendingPath?: unknown } | null;
    if (!finding || typeof finding.message !== 'string' || !finding.message.trim()) continue;
    if (isScopeGuardFinding({ ...finding, severity: 'blocker' })) {
      scopeFindings += 1;
      continue;
    }
    found.push(obligation({
      location: typeof finding.offendingPath === 'string' ? finding.offendingPath : undefined,
      category: typeof finding.category === 'string' ? finding.category : undefined,
      description: finding.message,
    }, head));
  }

  const unique = dedupe(found);
  // A count with no details still names a blocker the next review must face.
  // Scope findings count toward blockerCount but the scope guard owns them.
  const carried = Math.max(0, effective - scopeFindings);
  for (let index = unique.length; index < carried; index += 1) {
    const description = `Review recorded blocker ${index + 1} of ${carried} without details${head ? ` at ${head.slice(0, 12)}` : ''}`;
    unique.push({ ...obligation({ category: 'unrecorded', description }, head), detailsMissing: true });
  }
  return unique;
}

function dedupe(list: readonly ReviewBlockerObligation[]): ReviewBlockerObligation[] {
  const seen = new Set<string>();
  return list.filter((entry) => !seen.has(entry.id) && Boolean(seen.add(entry.id)));
}

function isObligation(value: unknown): value is ReviewBlockerObligation {
  const record = value as Record<string, unknown> | null;
  return Boolean(record) && typeof record === 'object'
    && typeof record!.id === 'string' && record!.id !== ''
    && typeof record!.description === 'string';
}

/** Open obligations, or [] when none are recorded. A malformed ledger fails closed to one placeholder. */
export function readReviewBlockerObligations(featureDir: string): ReviewBlockerObligation[] {
  const path = reviewBlockerObligationsPath(featureDir);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ObligationLedger>;
    if (Array.isArray(parsed?.obligations) && parsed.obligations.every(isObligation)) {
      return parsed.obligations;
    }
  } catch {
    // fall through
  }
  return [{
    id: 'rb-ledger-unreadable',
    category: 'unrecorded',
    description: `The blocker ledger ${REVIEW_BLOCKER_OBLIGATIONS_FILE} is unreadable; account for the previous review's blockers`,
    detailsMissing: true,
  }];
}

export function writeReviewBlockerObligations(featureDir: string, obligations: readonly ReviewBlockerObligation[]): void {
  const path = reviewBlockerObligationsPath(featureDir);
  if (obligations.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  const ledger: ObligationLedger = {
    schemaVersion: REVIEW_BLOCKER_OBLIGATIONS_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    obligations: [...obligations],
  };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf-8');
  renameSync(tmp, path);
}

/** Ids this result validly resolved (one fixed/disputed entry with evidence each). */
function validlyResolvedIds(result: StageResult | null | undefined, ids: readonly ReviewBlockerObligation[]): Set<string> {
  const artifacts = reviewArtifacts(result);
  const resolutions = Array.isArray(artifacts?.blockerResolutions) ? artifacts!.blockerResolutions : [];
  const resolved = new Set<string>();
  for (const entry of ids) {
    const forId = resolutions.filter((resolution) => (resolution as { id?: unknown })?.id === entry.id);
    if (forId.length === 1 && reconcileReviewBlockers([entry], forId).ok) resolved.add(entry.id);
  }
  return resolved;
}

/**
 * Record the blockers a refused verdict leaves open (called by the monitor's
 * single refusal path). Keeps every earlier obligation this verdict did not
 * validly resolve and adds this verdict's own open blockers. Returns the
 * ledger as written.
 */
export async function recordReviewBlockerObligations(featureDir: string, currentHeadSha?: string): Promise<ReviewBlockerObligation[]> {
  const result = await readStageResult({ featureDir, stage: 'review' });
  const ledger = readReviewBlockerObligations(featureDir);
  const resolved = validlyResolvedIds(result, ledger);
  const next = dedupe([
    ...ledger.filter((entry) => !resolved.has(entry.id)),
    ...openReviewBlockers(result, currentHeadSha),
  ]);
  writeReviewBlockerObligations(featureDir, next);
  return next;
}

/**
 * Pure: attach the open obligations to a review result as
 * `artifacts.priorBlockers`, replacing whatever the writer supplied so an
 * agent update can never drop one. Returns the input when nothing changes.
 */
export function attachReviewBlockerObligations(
  result: StageResult,
  obligations: readonly ReviewBlockerObligation[],
): StageResult {
  if (result.stage !== 'review' || obligations.length === 0) return result;
  const artifacts = reviewArtifacts(result) ?? { type: 'review' as const };
  if (JSON.stringify(artifacts.priorBlockers ?? null) === JSON.stringify(obligations)) return result;
  return { ...result, artifacts: { ...artifacts, priorBlockers: [...obligations] } as ReviewArtifacts };
}

/**
 * Fold the ledger into `<featureDir>/.review-result.json` after a write, and
 * clear the ledger once a completed review passes the gate with every
 * obligation accounted for. Returns true when it changed anything.
 */
export async function applyReviewBlockerObligations(
  featureDir: string,
  currentHeadOverride?: string,
  repoDir?: string,
): Promise<boolean> {
  const obligations = readReviewBlockerObligations(featureDir);
  if (obligations.length === 0) return false;
  const result = await readStageResult({ featureDir, stage: 'review' });
  if (!result) return false;
  const attached = attachReviewBlockerObligations(result, obligations);
  if (attached !== result) await writeStageResult(featureDir, attached);
  const worktreePath = join(featureDir, '..', '..');
  let currentHeadSha = currentHeadOverride ?? '';
  if (currentHeadOverride === undefined && repoDir
      && taskWorktreePathStatus(repoDir, worktreePath).status === 'registered') {
    try {
      currentHeadSha = execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      // An unreadable worktree head cannot authorize clearing blocker history.
    }
  }
  if (currentHeadSha && reviewResultPassed(attached, currentHeadSha)) {
    writeReviewBlockerObligations(featureDir, []);
    return true;
  }
  return attached !== result;
}

/**
 * One line per obligation for prompts and remediation messages. Reviewer text
 * is JSON-quoted so it reads as data, never as instructions.
 */
export function formatReviewBlockerObligations(obligations: readonly ReviewBlockerObligation[]): string {
  return obligations.map((entry) => {
    const where = entry.location ? ` at ${JSON.stringify(entry.location)}` : '';
    const category = entry.category ? ` [${entry.category}]` : '';
    return `- ${entry.id}${category}${where}: ${JSON.stringify(entry.description)}`;
  }).join('\n');
}
