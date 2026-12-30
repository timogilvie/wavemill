/**
 * CLI wrapper for review-gate remediation disposition (HOK-2890).
 * Called from shell monitor paths to decide how to handle review refusals.
 *
 * Usage: npx tsx tools/review-gate-remediation-cli.ts decide --state-dir /path/to/state [--review-model MODEL]
 *        npx tsx tools/review-gate-remediation-cli.ts record-obligations --state-dir /path/to/state
 *        npx tsx tools/review-gate-remediation-cli.ts scope-findings --result-file /path/to/.review-result.json
 *
 * `decide` prints the gate disposition on stdout, including an operator decision for an upheld dispute.
 * `record-obligations` records the blockers the refused review leaves open
 * (HOK-3547, shared/lib/review-blocker-obligations.ts) and prints them as JSON.
 * `scope-findings` prints the scope-guard findings the review result recorded
 * at its reviewed head as a JSON array (HOK-3694, `reviewResultScopeFindings`).
 *
 * When `.review-result.json` carries typed `findings[]` (top level or in the
 * review artifacts, HOK-3545), disposition is the categorical switch in
 * decideReviewGateRemediation.
 *
 * Otherwise, disposition comes from the artifact signals: an infra
 * failure or a malformed blocker account maps to `retryable`. New blockers
 * and prior blockers the tool leaves open map to `code-failure`, except when
 * the tool upheld a coder dispute and an operator decision is required.
 * Other refusals retain the disposition of their typed findings.
 */

import { execFileSync } from 'node:child_process';
import { classifyFailure } from '../shared/lib/failure-policy.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import {
  decideReviewGateRemediation,
  dispositionFromReviewArtifactSignals,
  reviewHasActionableBlockers,
  reviewResultFindings,
  reviewResultScopeFindings,
  unwrapArtifactField,
  type ReviewArtifactSignals,
  type ReviewGateEvidence,
  type ReviewGateFinding,
} from '../shared/lib/review-gate-remediation.ts';
import { readReviewBlockerObligations, recordReviewBlockerObligations, formatReviewBlockerObligations } from '../shared/lib/review-blocker-obligations.ts';
import { extractReviewOutcome, isInfrastructureReviewFailure, latestToolIterationAtHead, readStageResult, reviewOutcomePassesReadyGate, decideReviewFinished, type ReviewBlockerObligation, type StageResult } from '../shared/lib/stage-result.ts';
import { taskWorktreePathStatus } from '../shared/lib/task-worktree-resolver.ts';

interface CliOptions {
  stateDir?: string;
  reviewModel?: string;
  headSha?: string;
  batch?: string;
  repoDir?: string;
  resultFile?: string;
  settled?: boolean;
  artifacts?: string;
  scopeStop?: string;
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const options: CliOptions = {};

  let i = 0;
  while (i < args.length) {
    switch (args[i]) {
      case '--state-dir':
        options.stateDir = args[++i];
        break;
      case '--review-model':
        options.reviewModel = args[++i];
        break;
      case '--head-sha':
        options.headSha = args[++i];
        break;
      case '--batch':
        options.batch = args[++i];
        break;
      case '--repo-dir':
        options.repoDir = args[++i];
        break;
      case '--result-file':
        options.resultFile = args[++i];
        break;
      case '--settled':
        options.settled = true;
        break;
      case '--artifacts':
        options.artifacts = args[++i];
        break;
      case '--scope-stop':
        options.scopeStop = args[++i];
        break;
      default:
        break;
    }
    i++;
  }

  return options;
}

interface ReviewResult extends ReviewArtifactSignals {
  reviewerModel?: string;
  exitCode?: number;
  artifact?: { kind?: string; identity?: string };
}

function reviewResultAtHead(result: ReviewResult, headSha: string | undefined, current: readonly ReviewBlockerObligation[]): ReviewResult {
  const stageResult = result as StageResult;
  const iteration = headSha
    ? latestToolIterationAtHead(stageResult.artifacts, headSha, stageResult.attemptRef)
    : null;
  if (!iteration) {
    if (!headSha) return result;
    const missingCurrentHeadEvidence = {
      category: 'review-infra' as const,
      message: 'No review tool iteration matches the current task head',
    };
    return {
      reviewerModel: result.reviewerModel,
      findings: [missingCurrentHeadEvidence],
      artifacts: { findings: [missingCurrentHeadEvidence] },
    };
  }

  const findingsForIteration = Array.isArray(iteration.findings) ? iteration.findings : [];
  const blockers = findingsForIteration.filter((finding) => finding.severity === 'blocker');
  const openBlockers = blockers.filter((finding) => finding.disposition !== 'dismissed');
  const dismissedBlockers = blockers.filter((finding) => finding.disposition === 'dismissed').map((finding) => ({
    location: finding.location,
    category: finding.category,
    description: finding.description,
    justification: finding.dismissalJustification ?? '',
    evidence: finding.dismissalEvidence,
  }));
  const outcome = extractReviewOutcome(stageResult, headSha, current);
  const findings = openBlockers.map((finding) => ({
    category: 'review-blocking' as const,
    ...(finding.location ? { offendingPath: finding.location } : {}),
    message: finding.description,
  }));
  const authoritative = {
    verdict: outcome?.verdict,
    openPriorBlockers: outcome?.invalidBlockerAccounts ? undefined : outcome?.openPriorBlockers,
    // Preserve the raw blocker count; reviewOutcomePassesReadyGate applies
    // the validated dismissal count when deriving the effective count.
    blockerCount: blockers.length,
    dismissedBlockers,
    findings,
    failureCategory: outcome?.failureCategory,
    reviewToolError: outcome?.reviewToolError,
  };
  return {
    ...result,
    ...authoritative,
    artifacts: { ...(result.artifacts ?? {}), ...authoritative },
  };
}

function currentWorktreeHead(stateDir: string, repoDir: string): string | undefined {
  const worktreePath = join(stateDir, '..', '..');
  if (taskWorktreePathStatus(repoDir, worktreePath).status !== 'registered') return undefined;
  return execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function nativeExecutionDisposition(outcome: ReturnType<typeof extractReviewOutcome>, result: StageResult | null) {
  if (!outcome?.failureCategory?.startsWith('native-')) return undefined;
  const evidence = result?.executionEvidence;
  const verifiedModel = evidence?.status === 'direct' && evidence.identityVerdict !== 'mismatch'
    ? evidence.providerReportedModel : undefined;
  return classifyFailure({
    stage: 'review',
    failureKind: outcome.failureCategory,
    detail: outcome.reviewToolError,
    executionEvidence: verifiedModel ? { source: 'provider-response', model: verifiedModel } : undefined,
    budgetExhausted: outcome.diagnostics?.budgetExhausted as { kind?: string } | undefined,
  });
}

function decideReady(stageResult: StageResult | null, headSha: string | undefined, current: readonly ReviewBlockerObligation[]) {
  const normalized = reviewResultAtHead((stageResult ?? {}) as ReviewResult, headSha, current);
  const effective = stageResult && normalized.artifacts
    ? { ...stageResult, artifacts: normalized.artifacts as StageResult['artifacts'] }
    : stageResult;
  const artifacts = effective?.artifacts as { reviewHeadSha?: string } | undefined;
  const selectedHead = headSha || artifacts?.reviewHeadSha;
  const hasToolIteration = Boolean(selectedHead && latestToolIterationAtHead(effective?.artifacts, selectedHead, effective?.attemptRef));
  const outcome = extractReviewOutcome(effective, selectedHead, current);
  const executionFailure = nativeExecutionDisposition(outcome, stageResult);
  const hasFinalEvidence = Boolean((effective?.status !== 'running' || hasToolIteration) && outcome && typeof outcome.exitCode === 'number'
    && typeof outcome.verdict === 'string' && typeof outcome.iterations === 'number' && typeof outcome.blockerCount === 'number');
  return {
    passes: effective?.status === 'completed' && reviewOutcomePassesReadyGate(outcome),
    hasFinalEvidence,
    infraFailure: executionFailure
      ? executionFailure.class === 'retryable'
      : isInfrastructureReviewFailure(outcome) || !hasFinalEvidence || outcome?.invalidBlockerAccounts === true,
    fixableBlockers: !executionFailure && !outcome?.failureCategory && reviewHasActionableBlockers(normalized),
    verdict: outcome?.verdict ?? null,
    failureCategory: outcome?.failureCategory ?? null,
    ...(executionFailure ? { executionFailure } : {}),
    summary: [
      `status=${effective?.status ?? 'missing'}`,
      `verdict=${outcome?.verdict ?? 'missing'}`,
      `iterations=${outcome?.iterations ?? 'missing'}`,
      `blockers=${outcome?.blockerCount ?? 'missing'}`,
      ...(outcome?.failureCategory ? [`failureCategory=${outcome.failureCategory}`] : []),
      ...(outcome?.reviewToolError ? [`error=${outcome.reviewToolError}`] : []),
    ].join(', '),
  };
}

async function main() {
  const command = process.argv[2];

  if (command !== 'decide' && command !== 'record-obligations' && command !== 'decide-ready' && command !== 'scope-findings' && command !== 'decide-finished' && command !== 'render-coder-assignment') {
    console.error(`Unknown command: ${command}`);
    process.exit(1);
  }

  const options = parseArgs();

  if (command === 'render-coder-assignment') {
    if (!options.artifacts) {
      console.error('review-gate-remediation-cli: cannot read artifacts: --artifacts is required');
      process.exit(2);
    }

    try {
      const artifactContent = readFileSync(options.artifacts, 'utf-8');
      const artifactData = JSON.parse(artifactContent) as { artifacts?: { openBlockers?: ReviewBlockerObligation[] } };
      const obligations = artifactData.artifacts?.openBlockers ?? [];

      let scopeSection: string | undefined;
      if (options.scopeStop) {
        try {
          const scopeContent = readFileSync(options.scopeStop, 'utf-8');
          const scopeData = JSON.parse(scopeContent) as { detail?: { offendingPaths?: string[]; reason?: string }; reason?: string };
          const paths = scopeData.detail?.offendingPaths ?? [];
          const reason = scopeData.detail?.reason ?? scopeData.reason;
          if (paths.length > 0 || reason) {
            const pathsText = paths.length > 0 ? 'The following paths are out of scope:\n' + paths.map((p) => `- ${p}`).join('\n') : '';
            const reasonText = reason ? (pathsText ? '\nReason: ' + reason : 'Out of scope: ' + reason) : '';
            scopeSection = pathsText + reasonText;
          }
        } catch {
          // Scope stop may not exist or be unreadable; treat as none
        }
      }

      const formatted = formatReviewBlockerObligations(obligations, 'coder', scopeSection);
      if (formatted) console.log(formatted);
      process.exit(0);
    } catch (error) {
      console.error(`review-gate-remediation-cli: cannot read artifacts: ${options.artifacts}`);
      process.exit(2);
    }
  }

  if (command === 'scope-findings') {
    if (!options.resultFile) {
      console.error('--result-file is required');
      process.exit(1);
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(readFileSync(options.resultFile, 'utf-8'));
    } catch {
      // A missing or unreadable result records no scope findings.
    }
    console.log(JSON.stringify(reviewResultScopeFindings(parsed)));
    process.exit(0);
  }

  // HOK-3690: one review-finished decision. Reads the stage result and calls
  // decideReviewFinished with the settlement state passed as a flag.
  if (command === 'decide-finished') {
    if (!options.stateDir) {
      console.error('--state-dir is required');
      process.exit(1);
    }
    if (!options.headSha) {
      console.log(JSON.stringify({ kind: 'in-flight', reason: 'no-head' }));
      process.exit(0);
    }
    const stageResult = await readStageResult(options.stateDir, 'review').catch(() => null);
    const decision = decideReviewFinished(stageResult, options.headSha, { settled: options.settled === true }, readReviewBlockerObligations(options.stateDir));
    console.log(JSON.stringify(decision));
    process.exit(0);
  }

  if (command === 'decide-ready' && options.batch) {
    try {
      const manifest = JSON.parse(readFileSync(options.batch, 'utf-8')) as unknown;
      if (!Array.isArray(manifest)) throw new Error('Batch manifest must be an array');
      const decisions = await Promise.all(manifest.map(async (entry) => {
        if (!entry || typeof entry !== 'object') throw new Error('Batch entry must be an object');
        const item = entry as { taskId?: unknown; stateDir?: unknown; headSha?: unknown; artifactSha?: unknown };
        if (typeof item.taskId !== 'string' || !item.taskId || typeof item.stateDir !== 'string' || !item.stateDir
          || typeof item.headSha !== 'string' || !item.headSha) {
          throw new Error('Batch entry requires taskId, stateDir, and headSha');
        }
        const result = await readStageResult(item.stateDir, 'review').catch(() => null);
        return {
          taskId: item.taskId,
          ...(typeof item.artifactSha === 'string' ? { headSha: item.headSha, artifactSha: item.artifactSha } : {}),
          ...decideReady(result, item.headSha, readReviewBlockerObligations(item.stateDir)),
        };
      }));
      console.log(JSON.stringify(decisions));
      process.exit(0);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  }

  if (!options.stateDir) {
    console.error('--state-dir is required');
    process.exit(1);
  }

  if (command === 'record-obligations') {
    const repoDir = options.repoDir ?? process.env.WAVEMILL_MILLED_REPO_DIR ?? process.env.REPO_DIR ?? process.cwd();
    const currentHeadSha = options.headSha ?? currentWorktreeHead(options.stateDir, repoDir);
    console.log(JSON.stringify(await recordReviewBlockerObligations(options.stateDir, currentHeadSha)));
    process.exit(0);
  }

  try {
    let reviewResult: ReviewResult = {};
    const stageResult = await readStageResult(options.stateDir, 'review').catch(() => null);
    const haveReviewResult = stageResult !== null;
    if (stageResult) reviewResult = stageResult as ReviewResult;
    // A review artifact can only identify the head it reviewed. It cannot
    // establish which head is current when the monitor asks for a decision.
    const repoDir = options.repoDir ?? process.env.WAVEMILL_MILLED_REPO_DIR ?? process.env.REPO_DIR ?? process.cwd();
    const headSha = options.headSha || currentWorktreeHead(options.stateDir, repoDir);
    const current = readReviewBlockerObligations(options.stateDir);
    reviewResult = reviewResultAtHead(reviewResult, headSha, current);

    if (command === 'decide-ready') {
      console.log(JSON.stringify(decideReady(stageResult, headSha, current)));
      process.exit(0);
    }

    // This command classifies refusals. A current, passing tool verdict can
    // reach it when the monitor's batch snapshot went stale mid-pass; keep
    // that race from turning a valid verdict into a terminal refusal.
    if (stageResult?.status === 'completed'
      && reviewOutcomePassesReadyGate(extractReviewOutcome(stageResult, headSha, current))) {
      console.log('passed');
      process.exit(0);
    }

    const outcome = extractReviewOutcome(stageResult, headSha, current);
    const executionFailure = nativeExecutionDisposition(outcome, stageResult);
    if (executionFailure) {
      console.log(executionFailure.class);
      return;
    }
    if (outcome?.invalidBlockerAccounts || isInfrastructureReviewFailure(outcome)) {
      console.log('retryable');
      return;
    }
    if (outcome?.disputedBlockers?.length) {
      console.log('operator-decision');
      return;
    }

    const scopeStopPath = join(options.stateDir, '.review-scope-stop.json');
    let scopeStop: { findings?: ReviewGateFinding[] } = {};
    let haveScopeStop = false;
    try {
      const content = readFileSync(scopeStopPath, 'utf-8');
      scopeStop = JSON.parse(content);
      haveScopeStop = true;
    } catch {
      // Scope stop may not exist (D7a producer not yet landed).
    }

    const typedFindings: ReviewGateFinding[] = [
      ...reviewResultFindings(reviewResult),
      ...(scopeStop.findings || []),
    ].filter((f) => f && f.category && f.message);

    if (typedFindings.length > 0) {
      const verdict = unwrapArtifactField(reviewResult, 'verdict');
      const failureCategory = unwrapArtifactField(reviewResult, 'failureCategory');
      const evidence: ReviewGateEvidence = {
        stage: 'review',
        stateDir: options.stateDir,
        headSha: headSha || 'unknown',
        reviewerModel: options.reviewModel || reviewResult.reviewerModel,
        verdict,
        findings: typedFindings,
        artifact: {
          kind: 'review-result',
          identity:
            reviewResult.artifact?.identity ||
            `${failureCategory || verdict || 'review'}-${headSha || 'unknown'}`,
        },
      };

      const decision = decideReviewGateRemediation(evidence);
      const parkedOverFixableBlockers = decision.disposition === 'terminal'
        && !typedFindings.some((f) => f.category === 'config-error')
        && failureCategory === ''
        && reviewHasActionableBlockers(reviewResult);
      console.log(parkedOverFixableBlockers ? 'code-failure' : decision.disposition);
      process.exit(0);
    }

    // No typed findings: fall back to the pre-HOK-2890 artifact-signal split.
    // Only possible when at least the review artifact exists; without any
    // artifact we have no evidence to classify from, which is the "no
    // refusal" case the caller should not have invoked us for.
    if (!haveReviewResult && !haveScopeStop) {
      console.error('No review-result.json or review-scope-stop.json to classify');
      process.exit(1);
    }

    console.log(dispositionFromReviewArtifactSignals(reviewResult));
    process.exit(0);
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

main();
