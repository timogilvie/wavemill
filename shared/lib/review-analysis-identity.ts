/**
 * Review analysis identity hand-off (HOK-3247).
 *
 * The review pane's agent runs `tools/review-changes.ts`, which knows which
 * model performed the review's substantive analysis, but the pane agent — not
 * `review-changes` — writes `.review-result.json` (via `stage-result-cli.ts`),
 * and only the fields the prompt tells it to copy. Prompt prose is not a
 * reliable carrier for execution evidence, so `review-changes` records the
 * identity in a side file keyed to the head it reviewed, and the single
 * stage-result writer (`stage-result-cli.ts`, also used by the monitor's
 * `write_stage_result`) merges it into `artifacts.reviewExecutedIdentity`.
 *
 * The record also carries the native analysis loop's usage (HOK-3260), merged
 * into `artifacts.usage` so the stage result has the prompt-cache numbers.
 *
 * Staleness: the record carries the reviewed head SHA. It is merged only
 * while the worktree is still at that head; a record from an earlier head is
 * ignored, and an identity previously merged from it is stripped, so an old
 * review's identity can never be attributed to a later head.
 *
 * @module review-analysis-identity
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isEvidenceFresh } from './change-identity.ts';
import { getIntegrationConfig } from './config.ts';
import { isDismissedFinding, type ReviewResult } from './review-engine.ts';
import {
  buildExecutedIdentity,
  type ExecutedIdentity,
  type ReviewExecutedIdentitySet,
} from './challenge-execution-contract.ts';
import {
  appendReviewIteration,
  existingReviewIterations,
  nextReviewIterationNumber,
  readStageResult,
  writeStageResult,
  type ReviewArtifacts,
  type ReviewFindingRecord,
  type ReviewOutcomeVerdict,
  type StageExecutionUsage,
  type StageResult,
} from './stage-result.ts';

export const REVIEW_ANALYSIS_IDENTITY_FILE = '.review-analysis-identity.json';
export const REVIEW_ANALYSIS_IDENTITY_SCHEMA_VERSION = 1;

export interface ReviewAnalysisIdentityRecord {
  schemaVersion: number;
  /** Head SHA the review analysed. The record is only valid at this head. */
  headSha: string;
  recordedAt: string;
  substantiveAnalysis: ExecutedIdentity;
  /** Native substantive-analysis loop usage (HOK-3260); absent for non-native reviewers. */
  usage?: StageExecutionUsage;
}

export function reviewAnalysisIdentityPath(featureDir: string): string {
  return join(featureDir, REVIEW_ANALYSIS_IDENTITY_FILE);
}

/** Remove any record from a previous run (called before each review run). */
export function clearReviewAnalysisIdentity(featureDir: string): void {
  rmSync(reviewAnalysisIdentityPath(featureDir), { force: true });
}

export function writeReviewAnalysisIdentity(
  featureDir: string,
  input: { headSha: string; substantiveAnalysis: ExecutedIdentity; usage?: StageExecutionUsage; now?: Date },
): ReviewAnalysisIdentityRecord {
  const record: ReviewAnalysisIdentityRecord = {
    schemaVersion: REVIEW_ANALYSIS_IDENTITY_SCHEMA_VERSION,
    headSha: input.headSha,
    recordedAt: (input.now ?? new Date()).toISOString(),
    substantiveAnalysis: input.substantiveAnalysis,
    ...(input.usage ? { usage: input.usage } : {}),
  };
  const path = reviewAnalysisIdentityPath(featureDir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
  renameSync(tmp, path);
  return record;
}

function isExecutedIdentity(value: unknown): value is ExecutedIdentity {
  const record = value as Record<string, unknown> | null;
  return Boolean(record)
    && typeof record === 'object'
    && typeof record!.role === 'string'
    && typeof record!.requestedModel === 'string'
    && typeof record!.resolvedModel === 'string'
    && typeof record!.source === 'string'
    && typeof record!.pinned === 'boolean';
}

/** Read the record, or null when missing or malformed (never throws). */
export function readReviewAnalysisIdentity(featureDir: string): ReviewAnalysisIdentityRecord | null {
  const path = reviewAnalysisIdentityPath(featureDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ReviewAnalysisIdentityRecord>;
    if (
      parsed?.schemaVersion !== REVIEW_ANALYSIS_IDENTITY_SCHEMA_VERSION
      || typeof parsed.headSha !== 'string'
      || !parsed.headSha.trim()
      || !isExecutedIdentity(parsed.substantiveAnalysis)
    ) {
      return null;
    }
    return parsed as ReviewAnalysisIdentityRecord;
  } catch {
    return null;
  }
}

/**
 * The pane agent that ran the review (the orchestrator), from the stage
 * result's own execution-truth fields: pinned only when the monitor resolved
 * an executed model from the agent's session evidence and it matches the
 * intended model.
 */
function paneOrchestratorIdentity(result: StageResult): ExecutedIdentity {
  const intended = (result.intendedModel ?? result.model ?? '').trim();
  const executed = (result.executedModel ?? '').trim();
  const evidenceDirect = result.executionEvidence?.status === 'direct';
  if (executed && evidenceDirect) {
    return buildExecutedIdentity({
      role: 'review_orchestrator',
      requestedModel: intended || undefined,
      resolvedModel: executed,
      ...(result.agent ? { agent: result.agent } : {}),
      source: 'artifact',
    });
  }
  return buildExecutedIdentity({
    role: 'review_orchestrator',
    requestedModel: intended || undefined,
    resolvedModel: executed || intended || 'unknown',
    ...(result.agent ? { agent: result.agent } : {}),
    source: 'derived',
    verified: false,
  });
}

function reviewArtifactsOf(result: StageResult): ReviewArtifacts | null {
  const artifacts = result.artifacts as ReviewArtifacts | undefined;
  return artifacts && typeof artifacts === 'object' && artifacts.type === 'review' ? artifacts : null;
}

/**
 * Pure merge: fold a fresh record into a review stage result, or strip an
 * identity merged from a record that is now stale. Returns the input object
 * unchanged when there is nothing to do.
 */
export function mergeReviewAnalysisIdentity(
  result: StageResult,
  record: ReviewAnalysisIdentityRecord | null,
  currentHeadSha: string | null,
  /**
   * HOK-3370: judge a differing head by change identity instead of raw SHA
   * equality, so a base merge between the review and this merge does not
   * strip a valid identity. Absent → raw equality (pre-HOK-3370 behaviour).
   */
  evidenceFresh?: (evidenceHeadSha: string, currentHeadSha: string) => boolean,
): StageResult {
  // A launch-time `running` write must not pick up the previous run's record.
  if (result.stage !== 'review' || !record || result.status === 'running') return result;
  const artifacts = reviewArtifactsOf(result);
  if (!artifacts) return result;

  const fresh = Boolean(currentHeadSha)
    && (record.headSha === currentHeadSha
      || (evidenceFresh ? evidenceFresh(record.headSha, currentHeadSha as string) : false));
  if (!fresh) {
    // Only an identity this hand-off merged (tagged by reviewHeadSha = the
    // record's head) is stripped; a native review's own identity is untouched.
    if (artifacts.reviewExecutedIdentity && artifacts.reviewHeadSha === record.headSha) {
      const { reviewExecutedIdentity: _stale, usage: _staleUsage, ...rest } = artifacts;
      return { ...result, artifacts: rest as ReviewArtifacts };
    }
    return result;
  }

  const identity: ReviewExecutedIdentitySet = {
    orchestrator: paneOrchestratorIdentity(result),
    substantiveAnalysis: record.substantiveAnalysis,
    remediation: null,
  };
  return {
    ...result,
    artifacts: {
      ...artifacts,
      reviewHeadSha: record.headSha,
      reviewExecutedIdentity: identity,
      ...(record.usage ? { usage: record.usage } : {}),
    },
  };
}

function gitHeadSha(dir: string): string | null {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

export const reviewAnalysisIdentityDeps = {
  gitHeadSha,
};

/**
 * Merge the side-file identity into `<featureDir>/.review-result.json` when it
 * applies. Best-effort: any failure leaves the stage result as it was (the
 * identity then stays absent, which downstream readers treat as unpinned).
 */
export async function applyReviewAnalysisIdentity(featureDir: string): Promise<boolean> {
  const record = readReviewAnalysisIdentity(featureDir);
  if (!record) return false;
  const result = await readStageResult({ featureDir, stage: 'review' });
  if (!result) return false;
  const merged = mergeReviewAnalysisIdentity(
    result,
    record,
    reviewAnalysisIdentityDeps.gitHeadSha(featureDir),
    evidenceFreshFor(featureDir),
  );
  if (merged === result) return false;
  await writeStageResult(featureDir, merged);
  return true;
}

/** HOK-3370: the one freshness primitive — a base merge keeps the record. */
function evidenceFreshFor(featureDir: string): (evidenceHeadSha: string, currentHeadSha: string) => boolean {
  return (evidenceHeadSha, currentHeadSha) => {
    try {
      const base = getIntegrationConfig(dirname(dirname(featureDir))).integrationBranch;
      if (!base) return false;
      return isEvidenceFresh({
        gitDir: featureDir,
        evidenceHeadSha,
        currentHeadSha,
        baseRef: `origin/${base}`,
      }).fresh;
    } catch {
      return false;
    }
  };
}

// ────────────────────────────────────────────────────────────────
// Review findings hand-off (HOK-3547)
// ────────────────────────────────────────────────────────────────

/**
 * The structured findings of `review-changes`' last run, recorded by the tool
 * so the review result's blocker evidence never depends on the pane agent
 * copying findings into its stage-result update. Same head-keyed staleness
 * rule as the identity record.
 */
export const REVIEW_ANALYSIS_FINDINGS_FILE = '.review-analysis-findings.json';
export const REVIEW_ANALYSIS_FINDINGS_SCHEMA_VERSION = 1;

export interface ReviewAnalysisFindingsRecord {
  schemaVersion: number;
  headSha: string;
  recordedAt: string;
  verdict?: ReviewOutcomeVerdict;
  findings: ReviewFindingRecord[];
}

export function reviewAnalysisFindingsPath(featureDir: string): string {
  return join(featureDir, REVIEW_ANALYSIS_FINDINGS_FILE);
}

export function clearReviewAnalysisFindings(featureDir: string): void {
  rmSync(reviewAnalysisFindingsPath(featureDir), { force: true });
}

/** Code and UI findings of one review run as local iteration records. */
export function reviewFindingRecords(review: Pick<ReviewResult, 'codeReviewFindings' | 'uiFindings'>): ReviewFindingRecord[] {
  return [...(review.codeReviewFindings ?? []), ...(review.uiFindings ?? [])].map((finding) => ({
    location: finding.location,
    category: finding.category,
    severity: finding.severity,
    description: finding.description,
    ...(finding.evidence ? { evidence: finding.evidence } : {}),
    ...(finding.proposedFix ? { proposedFix: finding.proposedFix } : {}),
    ...(isDismissedFinding(finding)
      ? {
        disposition: 'dismissed' as const,
        dismissalJustification: finding.dismissalJustification,
        ...(finding.dismissalEvidence ? { dismissalEvidence: finding.dismissalEvidence } : {}),
      }
      : { disposition: 'open' as const }),
  }));
}

export function writeReviewAnalysisFindings(
  featureDir: string,
  input: { headSha: string; verdict?: ReviewOutcomeVerdict; findings: ReviewFindingRecord[]; now?: Date },
): ReviewAnalysisFindingsRecord {
  const record: ReviewAnalysisFindingsRecord = {
    schemaVersion: REVIEW_ANALYSIS_FINDINGS_SCHEMA_VERSION,
    headSha: input.headSha,
    recordedAt: (input.now ?? new Date()).toISOString(),
    ...(input.verdict ? { verdict: input.verdict } : {}),
    findings: input.findings,
  };
  const path = reviewAnalysisFindingsPath(featureDir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
  renameSync(tmp, path);
  return record;
}

export function readReviewAnalysisFindings(featureDir: string): ReviewAnalysisFindingsRecord | null {
  const path = reviewAnalysisFindingsPath(featureDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ReviewAnalysisFindingsRecord>;
    if (
      parsed?.schemaVersion !== REVIEW_ANALYSIS_FINDINGS_SCHEMA_VERSION
      || typeof parsed.headSha !== 'string'
      || !parsed.headSha.trim()
      || typeof parsed.recordedAt !== 'string'
      || !Array.isArray(parsed.findings)
    ) {
      return null;
    }
    return parsed as ReviewAnalysisFindingsRecord;
  } catch {
    return null;
  }
}

/**
 * Pure merge: append the tool's last-run findings as a review iteration once
 * (keyed by `recordedAt`), while the worktree is still at the reviewed head.
 * A launch-time `running` write and a stale record are left alone.
 */
export function mergeReviewAnalysisFindings(
  result: StageResult,
  record: ReviewAnalysisFindingsRecord | null,
  currentHeadSha: string | null,
  evidenceFresh?: (evidenceHeadSha: string, currentHeadSha: string) => boolean,
): StageResult {
  if (result.stage !== 'review' || !record || result.status === 'running') return result;
  const artifacts = reviewArtifactsOf(result);
  if (!artifacts) return result;
  const fresh = Boolean(currentHeadSha)
    && (record.headSha === currentHeadSha
      || (evidenceFresh ? evidenceFresh(record.headSha, currentHeadSha as string) : false));
  if (!fresh) return result;
  if (existingReviewIterations(artifacts).some((entry) => entry.recordedAt === record.recordedAt)) return result;
  const reviewIterations = appendReviewIteration(artifacts, {
    iteration: nextReviewIterationNumber(artifacts),
    recordedAt: record.recordedAt,
    ...(record.verdict ? { verdict: record.verdict } : {}),
    headSha: record.headSha,
    findings: record.findings,
  });
  return { ...result, artifacts: { ...artifacts, reviewIterations } };
}

/** Merge the side-file findings into `<featureDir>/.review-result.json`. Best-effort. */
export async function applyReviewAnalysisFindings(featureDir: string): Promise<boolean> {
  const record = readReviewAnalysisFindings(featureDir);
  if (!record) return false;
  const result = await readStageResult({ featureDir, stage: 'review' });
  if (!result) return false;
  const merged = mergeReviewAnalysisFindings(
    result,
    record,
    reviewAnalysisIdentityDeps.gitHeadSha(featureDir),
    evidenceFreshFor(featureDir),
  );
  if (merged === result) return false;
  await writeStageResult(featureDir, merged);
  return true;
}
