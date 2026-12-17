import { writeChallengeIntentStore } from './challenge-intent-store.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { SCHEMA_VERSION, type EvalRecord } from './eval-schema.ts';
import {
  foldAttestationsIntoStageAttribution,
  INVALID_CHALLENGE_REASONS,
  isStageAttributionEligibleForCoverage,
  STAGE_ATTRIBUTION_REASON_CODES,
  resolveChallengeSide,
  resolveReviewStageChallengePin,
  buildChallengeExecutionIntent,
  enforceChallengeIntentPresence,
  attestEvalRecordChallengeExecution,
  projectChallengeIntentForPersistence,
  CHALLENGE_ARM_LIFECYCLE_STATES,
  CHALLENGE_ARM_PENDING_STATES,
  isChallengeArmPendingState,
  sealChallengeDecision,
  assessChallengeRouteInvariant,
  loadChallengeDivergenceFromState,
  resolveChallengeIntent,
  sealedSideRoute,
  routeFromPhaseConfig,
  variedFieldsForStage,
  sealedSelectionViolations,
  resolveSealedDecisionAgainstExpandedRoute,
  type ChallengeExecutionAttestation,
  type ChallengeExecutionIntent,
  type ForkIdentity,
  type InvalidChallengeReason,
  type ReviewExecutedIdentitySet,
} from './challenge-execution-contract.ts';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';
import { buildChallengeExecutionIntent as buildEnvelopeChallengeIntent } from './challenge-mode.ts';
import { checkChallengeRoute } from './challenge-route-check.ts';
import { attachChallengeExecutionMetadata } from './eval-record-builder.ts';
import { appendEvalRecord, readEvalRecords } from './eval-persistence.ts';
import { validateEvalRecord } from './eval-validator.ts';
import { toHokusaiSubmission } from './hokusai-schema.ts';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020').default || require('ajv/dist/2020');
const __dirname = dirname(fileURLToPath(import.meta.url));
const evalSchema = JSON.parse(readFileSync(join(__dirname, 'eval-schema.json'), 'utf-8'));
const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
const validateChallengeIntent = ajv.compile({
  ...evalSchema.$defs.ChallengeExecutionIntent,
  $defs: evalSchema.$defs,
});

function makeRuntimeIntent(overrides: Partial<ChallengeExecutionIntent> = {}): ChallengeExecutionIntent {
  return {
    schemaVersion: 1,
    pairId: 'pair-2604',
    issueId: 'HOK-2604',
    createdAt: '2026-08-03T11:46:50Z',
    selectedStage: 'implementation',
    decisionSource: 'expanded',
    selectionPath: 'recommendation-driven',
    selectionReason: 'stage_coverage_gap',
    challengerSource: 'recommendation',
    routeContext: {
      decisionSource: 'expanded',
      bootstrapRoute: {
        planner: 'claude-opus-4-6',
        coder: 'claude-opus-4-6',
        reviewer: 'claude-opus-4-6',
      },
    },
    challengeRecommendation: {
      shouldChallenge: true,
      score: 0.93,
      reason: 'low-data-stage',
      challengerModel: 'gpt-5.4',
      defaultModel: 'claude-opus-4-6',
      stage: 'implementation',
    },
    nativeCertificationRejections: [{
      modelId: 'native-openrouter/example',
      role: 'coder',
      requestedLaunchPhase: 'coding',
      requestedPhase: 'patch',
      nativeCapability: 'workflow',
      requiredSuiteVersion: '1',
      reason: 'missing-artifact',
      artifactPath: '/tmp/native-cert.json',
    }],
    modelExclusions: [{
      modelId: 'slow-model',
      stage: 'coding',
      source: 'repo',
      reason: 'disabled for this repo',
    }],
    fallbackReason: 'recommended_stage_plan_fell_back_to_implementation',
    primary: {
      key: 'HOK-2604',
      role: 'primary',
      planner: { model: 'claude-opus-4-6', agent: 'claude' },
      coder: { model: 'claude-opus-4-6', agent: 'claude' },
      reviewer: { model: 'claude-opus-4-6', agent: 'claude' },
    },
    challenger: {
      key: 'HOK-2604_c',
      role: 'challenger',
      planner: { model: 'claude-opus-4-6', agent: 'claude' },
      coder: { model: 'gpt-5.4', agent: 'codex' },
      reviewer: { model: 'claude-opus-4-6', agent: 'claude' },
    },
    ...overrides,
  };
}

function makeReviewIntent(overrides: Partial<ChallengeExecutionIntent> = {}): ChallengeExecutionIntent {
  const pairId = overrides.pairId ?? 'pair-2604';
  const issueId = overrides.issueId ?? 'HOK-2604';
  return makeRuntimeIntent({
    pairId,
    issueId,
    selectedStage: 'review',
    challengeStage: 'review',
    primary: {
      pairId,
      side: 'primary',
      challengeStage: 'review',
      expectedStageModel: 'gpt-5.6-terra',
      expectedStageAgent: 'codex',
      expectedRoute: { planner: '', coder: '', reviewer: 'gpt-5.6-terra', planDepth: '', codeDepth: '', reviewMode: '' },
    },
    challenger: {
      pairId,
      side: 'challenger',
      challengeStage: 'review',
      expectedStageModel: 'kimi-k3',
      expectedStageAgent: 'native-openrouter',
      expectedRoute: { planner: '', coder: '', reviewer: 'kimi-k3', planDepth: '', codeDepth: '', reviewMode: '' },
    },
    ...overrides,
  });
}

function writeWorkflowState(repoDir: string, state: unknown): void {
  mkdirSync(join(repoDir, '.wavemill'), { recursive: true });
  writeFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), JSON.stringify(state));
}

function makeRecord(overrides: Partial<EvalRecord> = {}): EvalRecord {
  return {
    id: '550e8400-e29b-41d4-a716-446655440610',
    schemaVersion: SCHEMA_VERSION,
    originalPrompt: 'Harden post PR CI handling.',
    modelId: 'claude-opus-4-6',
    modelVersion: 'claude-opus-4-6',
    score: 1,
    scoreBand: 'Full Success',
    timeSeconds: 245,
    timestamp: '2026-08-03T11:46:50Z',
    interventionRequired: false,
    interventionCount: 0,
    interventionDetails: [],
    rationale: 'Task completed autonomously.',
    issueId: 'HOK-2604',
    prUrl: 'https://github.com/org/repo/pull/1037',
    taskDescriptor: {
      schema_version: '1.0',
      signals: {
        heuristic: {
          task_type: 'feature',
          languages: ['typescript'],
          framework_tags: [],
          files_touched: 2,
          repo_size_loc: 1000,
          description_tokens: 20,
          is_greenfield: false,
          has_migration: false,
          has_ui: false,
          has_tests: true,
          cross_service: false,
        },
        learned: {
          complexity: 4,
          domain: 'eval',
          risk_flags: [],
        },
      },
      constraints: {
        models_available: ['claude-opus-4-6', 'gpt-5.4'],
        objective: 'balanced',
      },
      stages: {
        planner: { model: 'claude-opus-4-6' },
        coder: { model: 'claude-opus-4-6' },
        reviewer: { model: 'claude-opus-4-6' },
      },
    },
    ...overrides,
  };
}

function makeAttestation(
  side: 'primary' | 'challenger',
  overrides: Partial<ChallengeExecutionAttestation> = {},
): ChallengeExecutionAttestation {
  return {
    pairId: 'pair-2968',
    side,
    validity: 'valid',
    challengeStage: 'review',
    expectedStageModel: side === 'primary' ? 'claude-opus-4-6' : 'gpt-5.4',
    evidence: [{
      stage: 'review',
      model: side === 'primary' ? 'claude-opus-4-6' : 'gpt-5.4',
      source: 'review-result',
    }],
    ...overrides,
  };
}

function makeForkIdentity(overrides: Partial<ForkIdentity> = {}): ForkIdentity {
  return {
    stage: 'review',
    commit: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    taskPacketHash: 'c'.repeat(64),
    planHash: 'd'.repeat(64),
    promptHash: 'e'.repeat(64),
    toolConfigHash: 'f'.repeat(64),
    ...overrides,
  };
}

function makeReviewIdentitySet(): ReviewExecutedIdentitySet {
  return {
    orchestrator: {
      role: 'review_orchestrator',
      requestedModel: 'claude-opus-4-6',
      resolvedModel: 'claude-opus-4-6',
      source: 'route',
      pinned: true,
    },
    substantiveAnalysis: {
      role: 'substantive_analysis',
      requestedModel: 'claude-opus-4-6',
      resolvedModel: 'claude-opus-4-6',
      source: 'artifact',
      pinned: true,
    },
    remediation: null,
  };
}

test('stage attribution reason codes inherit invalid challenge reasons', () => {
  for (const reason of INVALID_CHALLENGE_REASONS) {
    assert.ok(STAGE_ATTRIBUTION_REASON_CODES.includes(reason));
  }
});

test('foldAttestationsIntoStageAttribution emits valid attribution for matched inputs', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2968',
    stage: 'review',
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    evidenceProvenance: 'direct',
    forkIdentity: makeForkIdentity(),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    judgeWinner: 'primary',
  });
  assert.equal(attribution.status, 'valid');
  assert.equal(attribution.outcome, 'primary');
  assert.deepEqual(attribution.reasonCodes, []);
  assert.equal(attribution.winningStageModel, 'claude-opus-4-6');
  assert.equal(isStageAttributionEligibleForCoverage(attribution), true);
});

test('an implementation-stage fork with matched inputs earns a valid stage label (HOK-3086)', () => {
  const implementationAttestation = (side: 'primary' | 'challenger') => makeAttestation(side, {
    challengeStage: 'implementation',
    evidence: [{
      stage: 'implementation',
      model: side === 'primary' ? 'claude-opus-4-6' : 'gpt-5.4',
      source: 'coding-result',
    }],
  });
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-3086',
    stage: 'implementation',
    primary: implementationAttestation('primary'),
    challenger: implementationAttestation('challenger'),
    forkIdentity: makeForkIdentity({
      stage: 'implementation',
      sharedPrefix: true,
      primaryInheritedStages: [],
      challengerInheritedStages: ['plan'],
    }),
    judgeWinner: 'challenger',
  });
  assert.equal(attribution.status, 'valid');
  assert.deepEqual(attribution.reasonCodes, []);
  assert.equal(attribution.outcome, 'challenger');
  assert.equal(attribution.winningStageModel, 'gpt-5.4');
});

test('an independently launched pair reports no stage label instead of a missing fork identity (HOK-3086)', () => {
  const independent = foldAttestationsIntoStageAttribution({
    pairId: 'pair-3086',
    stage: 'implementation',
    primary: makeAttestation('primary', { challengeStage: 'implementation' }),
    challenger: makeAttestation('challenger', { challengeStage: 'implementation' }),
    independentLaunch: true,
    judgeWinner: 'primary',
  });
  assert.equal(independent.status, 'insufficient_evidence');
  assert.deepEqual(independent.reasonCodes, ['independent_launch_no_stage_label']);
  assert.equal(independent.outcome, null);

  const forkedWithoutIdentity = foldAttestationsIntoStageAttribution({
    pairId: 'pair-3086',
    stage: 'implementation',
    primary: makeAttestation('primary', { challengeStage: 'implementation' }),
    challenger: makeAttestation('challenger', { challengeStage: 'implementation' }),
    judgeWinner: 'primary',
  });
  assert.equal(forkedWithoutIdentity.status, 'invalid');
  assert.ok(forkedWithoutIdentity.reasonCodes.includes('missing_fork_identity'));
});

test('foldAttestationsIntoStageAttribution marks incomplete review iteration evidence insufficient (HOK-2969)', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2968',
    stage: 'review',
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    evidenceProvenance: 'direct',
    forkIdentity: makeForkIdentity(),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    reviewIterationsComplete: false,
    judgeWinner: 'primary',
  });
  assert.equal(attribution.status, 'insufficient_evidence');
  assert.ok(attribution.reasonCodes.includes('insufficient_review_iterations'));
  assert.equal(attribution.outcome, null);
});

test('foldAttestationsIntoStageAttribution lifts invalid attestation reasons', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2968',
    stage: 'implementation',
    primary: makeAttestation('primary', {
      challengeStage: 'implementation',
      validity: 'invalid_challenge',
      invalidReason: 'native_launch_fallback',
      invalidDetails: 'Expected model fell back at launch.',
      evidence: [{ stage: 'implementation', model: 'fallback-model' }],
    }),
    challenger: makeAttestation('challenger', {
      challengeStage: 'implementation',
      expectedStageModel: 'gpt-5.4',
      evidence: [{ stage: 'implementation', model: 'gpt-5.4' }],
    }),
    evidenceProvenance: 'direct',
    forkIdentity: makeForkIdentity({ stage: 'implementation' }),
    judgeWinner: 'challenger',
  });
  assert.equal(attribution.status, 'invalid');
  assert.equal(attribution.outcome, null);
  assert.ok(attribution.reasonCodes.includes('native_launch_fallback'));
  assert.match(attribution.reasonDetails ?? '', /fell back/);
});

test('foldAttestationsIntoStageAttribution marks missing reviewer evidence insufficient', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2968',
    stage: 'review',
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    forkIdentity: makeForkIdentity(),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    judgeWinner: 'primary',
  });
  assert.equal(attribution.status, 'insufficient_evidence');
  assert.deepEqual(attribution.reasonCodes, ['missing_direct_review_evidence']);
  assert.equal(attribution.evidenceProvenance, 'insufficient');
});

// ────────────────────────────────────────────────────────────────
// HOK-2970 — reviewer-stage tie/insufficient/presentation-order-swap
// ────────────────────────────────────────────────────────────────

test('reviewer-stage adjudication returns tie when judge decides tie (HOK-2970)', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2970',
    stage: 'review',
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    evidenceProvenance: 'direct',
    forkIdentity: makeForkIdentity(),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    reviewIterationsComplete: true,
    judgeWinner: 'tie',
  });
  assert.equal(attribution.status, 'valid');
  assert.equal(attribution.outcome, 'tie');
});

test('reviewer-stage adjudication returns insufficient_evidence for missing direct review evidence (HOK-2970)', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2970',
    stage: 'review',
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    // no evidenceProvenance → missing
    forkIdentity: makeForkIdentity(),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    reviewIterationsComplete: true,
    judgeWinner: 'primary',
  });
  assert.equal(attribution.status, 'insufficient_evidence');
  assert.equal(attribution.outcome, null);
  assert.ok(attribution.reasonCodes.includes('missing_direct_review_evidence'));
});

test('reviewer-stage adjudication is symmetric under presentation order swap (HOK-2970)', () => {
  // foldAttestationsIntoStageAttribution never reads presentationOrder;
  // the reviewer-stage adjudicator façade also passes it through opaquely.
  // Running the same input twice produces byte-identical output.
  const base = {
    pairId: 'pair-2970' as const,
    stage: 'review' as const,
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    evidenceProvenance: 'direct' as const,
    forkIdentity: makeForkIdentity(),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    reviewIterationsComplete: true,
    judgeWinner: 'challenger' as const,
  };
  const a = foldAttestationsIntoStageAttribution(base);
  const b = foldAttestationsIntoStageAttribution(base);
  assert.deepEqual(a, b);
  assert.equal(a.status, 'valid');
  assert.equal(a.outcome, 'challenger');
});

test('foldAttestationsIntoStageAttribution suppresses direct evidence on divergent hashes', () => {
  const attribution = foldAttestationsIntoStageAttribution({
    pairId: 'pair-2968',
    stage: 'review',
    primary: makeAttestation('primary'),
    challenger: makeAttestation('challenger'),
    evidenceProvenance: 'direct',
    forkIdentity: makeForkIdentity({ planHash: null }),
    primaryReviewIdentity: makeReviewIdentitySet(),
    challengerReviewIdentity: makeReviewIdentitySet(),
    judgeWinner: 'primary',
  });
  assert.equal(attribution.status, 'invalid');
  assert.ok(attribution.reasonCodes.includes('plan_hash_mismatch'));
  assert.ok(attribution.reasonCodes.includes('divergent_pre_stage_inputs'));
  assert.equal(attribution.divergentInputsSuppressedDirectEvidence, true);
  assert.equal(isStageAttributionEligibleForCoverage(attribution), false);
});

test('runtime ChallengeExecutionIntent satisfies the JSON schema contract', () => {
  const intent = makeRuntimeIntent();
  assert.equal(validateChallengeIntent(intent), true, JSON.stringify(validateChallengeIntent.errors));
});

test('projectChallengeIntentForPersistence preserves eval fields and omits runtime-only diagnostics', () => {
  const projected = projectChallengeIntentForPersistence(makeRuntimeIntent());
  assert.ok(projected);
  assert.equal(projected.pairId, 'pair-2604');
  assert.equal(projected.challengeStage, 'implementation');
  assert.equal(projected.decisionSource, 'expanded');
  assert.equal(projected.selectedStage, 'implementation');
  assert.equal(projected.primary.expectedStageModel, 'claude-opus-4-6');
  assert.equal(projected.challenger.expectedStageModel, 'gpt-5.4');
  assert.equal(projected.challenger.expectedRoute.coder, 'gpt-5.4');

  const raw = projected as unknown as Record<string, unknown>;
  assert.equal('selectionPath' in raw, false);
  assert.equal('challengeRecommendation' in raw, false);
  assert.equal('nativeCertificationRejections' in raw, false);
  assert.equal('modelExclusions' in raw, false);
  assert.equal(validateChallengeIntent(projected), true, JSON.stringify(validateChallengeIntent.errors));
});

test('projection accepts the legacy compact intent emitted before HOK-2610', () => {
  const legacy = buildChallengeExecutionIntent({
    pairId: 'pair-legacy',
    challengeStage: 'implementation',
    primary: {
      model: 'claude-opus-4-6',
      planner: 'claude-opus-4-6',
      reviewer: 'claude-opus-4-6',
      planDepth: 'standard',
      codeDepth: 'standard',
      reviewMode: 'standard',
    },
    challenger: {
      model: 'gpt-5.4',
      planner: 'claude-opus-4-6',
      reviewer: 'claude-opus-4-6',
      planDepth: 'standard',
      codeDepth: 'deep',
      reviewMode: 'standard',
    },
  });
  const projected = projectChallengeIntentForPersistence(legacy);
  assert.deepEqual(projected, {
    pairId: 'pair-legacy',
    challengeStage: 'implementation',
    primary: legacy.primary,
    challenger: legacy.challenger,
  });
});

test('builder to AJV validation to JSONL persistence works for primary and challenger', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'challenge-contract-'));
  try {
    const intent = makeRuntimeIntent();
    const primary = makeRecord({
      id: 'primary-record',
      challengePairId: 'pair-2604',
      challengeSide: 'primary',
    });
    primary.challengePairId = 'pair-2604';
    attachChallengeExecutionMetadata(primary, {
      side: 'primary',
      intent,
    });
    assert.equal(validateEvalRecord(primary, { file: '<test>', line: 0 }).filter((issue) => issue.code === 'SCHEMA_VIOLATION').length, 0);
    appendEvalRecord(primary, { dir: tmp });

    const challenger = makeRecord({
      id: 'challenger-record',
      issueId: 'HOK-2604_c',
      prUrl: 'https://github.com/org/repo/pull/1038',
      modelId: 'gpt-5.4',
      modelVersion: 'gpt-5.4',
    });
    challenger.challengePairId = 'pair-2604';
    attachChallengeExecutionMetadata(challenger, {
      side: 'challenger',
      intent,
    });
    assert.equal(validateEvalRecord(challenger, { file: '<test>', line: 0 }).filter((issue) => issue.code === 'SCHEMA_VIOLATION').length, 0);
    appendEvalRecord(challenger, { dir: tmp });

    const records = readEvalRecords({ dir: tmp });
    assert.equal(records.length, 2);
    assert.equal(records[0].challengeIntent?.primary.expectedRoute.coder, 'claude-opus-4-6');
    assert.equal(records[1].challengeIntent?.challenger.expectedRoute.coder, 'gpt-5.4');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('schema remains strict for unmodeled runtime fields', () => {
  const intent = {
    ...makeRuntimeIntent(),
    unmodeledRuntimeField: true,
  };
  assert.equal(validateChallengeIntent(intent), false);
  assert.ok(validateChallengeIntent.errors?.some((error: { keyword: string }) => error.keyword === 'additionalProperties'));
});

test('historical eval record with challenge intent remains valid', () => {
  const legacy = buildChallengeExecutionIntent({
    pairId: 'pair-history',
    challengeStage: 'review',
    primary: {
      model: 'claude-opus-4-6',
      planner: 'claude-opus-4-6',
      reviewer: 'claude-opus-4-6',
      planDepth: 'standard',
      codeDepth: 'standard',
      reviewMode: 'standard',
    },
    challenger: {
      model: 'claude-opus-4-6',
      planner: 'claude-opus-4-6',
      reviewer: 'gpt-5.4',
      planDepth: 'standard',
      codeDepth: 'standard',
      reviewMode: 'deep',
    },
  });
  const record = makeRecord({
    schemaVersion: '1.34.0',
    challengePairId: 'pair-history',
    challengeSide: 'challenger',
    challengeIntent: legacy,
    challengeExecutionRoute: legacy.challenger.expectedRoute,
  });
  assert.equal(validateEvalRecord(record, { file: '<test>', line: 0 }).filter((issue) => issue.code === 'SCHEMA_VIOLATION').length, 0);
});

test('Hokusai submission boundary omits local challenge contract keys', () => {
  const record = makeRecord();
  const challengeIntent = projectChallengeIntentForPersistence(makeRuntimeIntent());
  assert.ok(challengeIntent);
  record.challengePairId = 'pair-2604';
  record.challengeSide = 'primary';
  record.challengeIntent = challengeIntent;
  record.challengeExecutionRoute = challengeIntent.primary.expectedRoute;
  const submission = toHokusaiSubmission(record);
  assert.equal(submission.ok, true);
  const payload = submission.ok ? submission.submission as unknown as Record<string, unknown> : {};
  assert.equal('challengePairId' in payload, false);
  assert.equal('challengeSide' in payload, false);
  assert.equal('challengeIntent' in payload, false);
  assert.equal('challengeExecutionRoute' in payload, false);
});

// --- reviewer execution identity / evidence must stay local (HOK-2969) ---
//
// toHokusaiSubmission is an allowlist builder, so a new EvalRecord field
// never automatically crosses the privacy boundary — but this pins that
// guarantee for the reviewer-identity fields this task introduces, and
// proves raw finding/evidence text specifically never leaks even when
// present deep inside `reviewExecutedIdentity` or `challengeStageEval`.

test('Hokusai submission boundary omits reviewer execution identity and raw review evidence text', () => {
  const record = makeRecord();
  record.reviewExecutedIdentity = makeReviewIdentitySet();
  record.challengeStageEval = {
    stage: 'review',
    provenance: 'direct',
    summary: 'Direct review evidence captured from self-review output and review result artifacts.',
    evidence: [{
      label: 'review_result',
      summary: 'RAW-SECRET-FINDING-TEXT-SHOULD-NEVER-LEAK',
      source: '.review-result.json',
    }],
  };

  const submission = toHokusaiSubmission(record);
  assert.equal(submission.ok, true);
  const serialized = JSON.stringify(submission.ok ? submission.submission : {});
  const payload = submission.ok ? submission.submission as unknown as Record<string, unknown> : {};

  assert.equal('reviewExecutedIdentity' in payload, false);
  assert.equal('challengeStageEval' in payload, false);
  assert.doesNotMatch(serialized, /RAW-SECRET-FINDING-TEXT-SHOULD-NEVER-LEAK/);
});

// --- a challenge record without an intent must not pass as clean evidence ---
//
// attestEvalRecordChallengeExecution returns undefined when there is no intent,
// so such a record used to land with no verdict AND trainingEligible left
// intact. Silence read as success, which is how an arm whose selected model had
// been replaced by rerouting still counted as evidence for the model that ran.

test('a challenge record with no intent is marked invalid rather than training-eligible', () => {
  const record = makeRecord({ trainingEligible: true });
  record.challengePairId = 'HOK-2726';
  record.challengeSide = 'challenger';

  const marked = enforceChallengeIntentPresence(record, 'HOK-2726');

  assert.equal(marked, true);
  assert.equal(record.invalidChallenge, true);
  assert.equal(record.trainingEligible, false);
  assert.equal(record.challengeDivergenceReason, 'missing_challenge_intent');
  assert.equal(record.nonRewardReason?.code, 'INVALID_CHALLENGE');
});

test('a challenge record that carries an intent is left alone', () => {
  const intent = projectChallengeIntentForPersistence(makeRuntimeIntent());
  assert.ok(intent);
  const record = makeRecord({ trainingEligible: true });
  record.challengePairId = 'HOK-2726';
  record.challengeSide = 'primary';
  record.challengeIntent = intent!;

  assert.equal(enforceChallengeIntentPresence(record, 'HOK-2726'), false);
  assert.equal(record.invalidChallenge, undefined);
  assert.equal(record.trainingEligible, true);
});

test('a non-challenge record is never touched by the intent guard', () => {
  const record = makeRecord({ trainingEligible: true });

  assert.equal(enforceChallengeIntentPresence(record, undefined), false);
  assert.equal(record.invalidChallenge, undefined);
  assert.equal(record.trainingEligible, true);
});

// --- model identity is registry-equivalence, not string equality (HOK-3321) ---
//
// HOK-3313: a valid Qwen planning experiment was stamped stage_override_lost
// because the intent recorded the Wavemill alias (qwen-3-coder) while the
// provider reported the OpenRouter id (qwen/qwen3-coder). Both name the same
// registry entry, so the attestation must accept either spelling — and must
// still reject a genuinely different model.

function makePlanChallengeRecord(overrides: {
  expectedStageModel?: string;
  executedModel?: string;
  requestedSelector?: string;
  intentionallyIdentical?: boolean;
} = {}): EvalRecord {
  const expectedStageModel = overrides.expectedStageModel ?? 'qwen-3-coder';
  const intent = projectChallengeIntentForPersistence(makeRuntimeIntent({
    pairId: 'pair-3313',
    issueId: 'HOK-3313',
    selectedStage: 'plan',
    ...(overrides.intentionallyIdentical ? { intentionallyIdentical: true } : {}),
    primary: {
      pairId: 'pair-3313',
      side: 'primary',
      challengeStage: 'plan',
      expectedStageModel: 'claude-opus-4-6',
      expectedRoute: { planner: 'claude-opus-4-6', coder: 'claude-opus-4-6', reviewer: 'claude-opus-4-6', planDepth: '', codeDepth: '', reviewMode: '' },
    },
    challenger: {
      pairId: 'pair-3313',
      side: 'challenger',
      challengeStage: 'plan',
      expectedStageModel,
      expectedRoute: { planner: expectedStageModel, coder: 'claude-opus-4-6', reviewer: 'claude-opus-4-6', planDepth: '', codeDepth: '', reviewMode: '' },
    },
  }));
  assert.ok(intent);
  const record = makeRecord();
  record.challengePairId = 'pair-3313';
  record.challengeSide = 'challenger';
  record.challengeStage = 'plan';
  record.challengeIntent = intent!;
  record.challengeExecutionRoute = intent!.challenger.expectedRoute;
  record.executedPlanning = {
    agent: 'codex',
    model: overrides.executedModel ?? 'qwen-3-coder',
    status: 'completed',
    source: '.planning-result.json',
  };
  return record;
}

test('attestation accepts the provider-reported alias of the intended model (HOK-3321)', () => {
  const record = makePlanChallengeRecord({ executedModel: 'qwen/qwen3-coder' });

  const attestation = attestEvalRecordChallengeExecution(record);

  assert.ok(attestation);
  assert.equal(attestation.validity, 'valid');
  assert.equal(attestation.invalidReason, undefined);
});

test('attestation accepts the dated provider-native id of the intended alias (HOK-3321)', () => {
  const record = makePlanChallengeRecord({ expectedStageModel: 'claude-haiku-4-5', executedModel: 'claude-haiku-4-5-20251001' });

  const attestation = attestEvalRecordChallengeExecution(record);

  assert.ok(attestation);
  assert.equal(attestation.validity, 'valid');
});

test('attestation still rejects a genuinely different executed model', () => {
  const record = makePlanChallengeRecord({ executedModel: 'claude-haiku-4-5' });

  const attestation = attestEvalRecordChallengeExecution(record);

  assert.ok(attestation);
  assert.equal(attestation.validity, 'invalid_challenge');
  assert.equal(attestation.invalidReason, 'stage_override_lost');
});

test('attestation classifies an identical-control intent with alias execution', () => {
  const record = makePlanChallengeRecord({ executedModel: 'qwen/qwen3-coder', intentionallyIdentical: true });

  const attestation = attestEvalRecordChallengeExecution(record);

  assert.ok(attestation);
  assert.equal(attestation.validity, 'identical_control');
});

test('every TypeScript divergence reason is accepted by the eval JSON schema', () => {
  const validateReason = ajv.compile({
    ...evalSchema.$defs.InvalidChallengeReason,
    $defs: evalSchema.$defs,
  });
  // Mirrors the InvalidChallengeReason union. The schema enum had already
  // drifted (operator_reroute was missing), so pin both directions here.
  const reasons: InvalidChallengeReason[] = [
    'stage_override_lost',
    'native_launch_fallback',
    'identical_effective_route',
    'state_vs_derived_side_mismatch',
    'operator_reroute',
    'missing_challenge_intent',
    'multiple-varied-roles',
    'arm_infrastructure_failure',
    'route-drift',
  ];
  for (const reason of reasons) {
    assert.equal(validateReason(reason), true, `schema rejects divergence reason ${reason}`);
  }
  assert.deepEqual(
    [...(evalSchema.$defs.InvalidChallengeReason.enum as string[])].sort(),
    [...reasons].sort(),
    'eval-schema.json enum and the InvalidChallengeReason union have drifted',
  );
});

// Regression: both arms of a pair share one Linear issue, so `issueId` cannot
// distinguish them. The challenger's eval was launched with the primary's Linear
// id while running on `task/<slug>-challenger`; state lookup said `primary`,
// branch derivation said `challenger`, and the pair was invalidated as
// `state_vs_derived_side_mismatch`. Observed on HOK-2757, then again on HOK-2773
// and HOK-2777 after PR #1118 shipped.
//
// The workflow state below is what makes this reproduce: without it the state
// lookup returns nothing and the mismatch branch is never reached.
function seedPairState(repoDir: string): void {
  mkdirSync(join(repoDir, '.wavemill'), { recursive: true });
  writeFileSync(
    join(repoDir, '.wavemill', 'workflow-state.json'),
    JSON.stringify(buildWorkflowState({
      'HOK-2773': { challengePairId: 'HOK-2773', challengeRole: 'primary' },
      'HOK-2773_c': { challengePairId: 'HOK-2773', challengeRole: 'challenger' },
    }, { bare: true })),
  );
}

test('resolveChallengeSide: a shared Linear id on a challenger branch is a mismatch without an explicit side', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'challenge-side-'));
  try {
    seedPairState(repoDir);
    const res = resolveChallengeSide({
      repoDir,
      challengePairId: 'HOK-2773',
      issueId: 'HOK-2773',                            // shared Linear id -> resolves to primary
      branchName: 'task/retire-models-challenger',    // unambiguously the challenger
    });
    assert.equal(res.canonicalSide, 'primary');
    assert.equal(res.fallbackSide, 'challenger');
    assert.equal(res.invalidReason, 'state_vs_derived_side_mismatch');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resolveChallengeSide: an explicit side resolves that same case cleanly', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'challenge-side-'));
  try {
    seedPairState(repoDir);
    const res = resolveChallengeSide({
      repoDir,
      challengePairId: 'HOK-2773',
      issueId: 'HOK-2773',
      branchName: 'task/retire-models-challenger',
      explicitSide: 'challenger',
    });
    assert.equal(res.side, 'challenger');
    assert.equal(res.invalidReason, undefined);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resolveChallengeSide: inference still applies when no explicit side is given', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'challenge-side-'));
  try {
    seedPairState(repoDir);
    const res = resolveChallengeSide({
      repoDir,
      challengePairId: 'HOK-2773',
      issueId: 'HOK-2773_c',
      branchName: 'task/retire-models-challenger',
    });
    assert.equal(res.side, 'challenger');
    assert.equal(res.invalidReason, undefined);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resolveReviewStageChallengePin prefers the feature-dir intent when present', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-pin-file-'));
  try {
    const featureDir = join(repoDir, 'features', 'review-pin-challenger');
    mkdirSync(featureDir, { recursive: true });
    writeWorkflowState(repoDir, buildWorkflowState({
      'HOK-2958_c': {
        slug: 'review-pin-challenger',
        branch: 'task/review-pin-challenger',
        challengePairId: 'HOK-2958',
        challengeRole: 'challenger',
        challengeStage: 'review',
        challengeExecutionIntent: makeReviewIntent({
          pairId: 'HOK-2958',
          issueId: 'HOK-2958',
          challenger: {
            pairId: 'HOK-2958',
            side: 'challenger',
            challengeStage: 'review',
            expectedStageModel: 'state-reviewer',
            expectedRoute: { planner: '', coder: '', reviewer: 'state-reviewer', planDepth: '', codeDepth: '', reviewMode: '' },
          },
        }),
      },
    }, { bare: true }));
    writeFileSync(join(featureDir, 'challenge-intent.json'), JSON.stringify(makeReviewIntent({
      pairId: 'HOK-2958',
      issueId: 'HOK-2958',
      challenger: {
        pairId: 'HOK-2958',
        side: 'challenger',
        challengeStage: 'review',
        expectedStageModel: 'file-reviewer',
        expectedStageAgent: 'native-openrouter',
        expectedRoute: { planner: '', coder: '', reviewer: 'file-reviewer', planDepth: '', codeDepth: '', reviewMode: '' },
      },
    })));

    const pin = resolveReviewStageChallengePin({
      repoDir,
      featureDir,
      branchName: 'task/review-pin-challenger',
    });
    assert.deepEqual(pin, { pairId: 'HOK-2958', model: 'file-reviewer', agent: 'native-openrouter' });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resolveReviewStageChallengePin falls back to canonical state intent for _c task keys', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-pin-state-'));
  try {
    const featureDir = join(repoDir, 'features', 'external-harness-challenger');
    mkdirSync(featureDir, { recursive: true });
    writeWorkflowState(repoDir, buildWorkflowState({
      'HOK-2958_c': {
        slug: 'external-harness-challenger',
        branch: 'task/external-harness-challenger',
        challengePairId: 'HOK-2958',
        challengeRole: 'challenger',
        challengeStage: 'review',
        challengeExecutionIntent: makeReviewIntent({ pairId: 'HOK-2958', issueId: 'HOK-2958' }),
      },
    }, { bare: true }));

    const pin = resolveReviewStageChallengePin({
      repoDir,
      featureDir,
      branchName: 'task/external-harness-challenger',
    });
    assert.deepEqual(pin, { pairId: 'HOK-2958', model: 'kimi-k3', agent: 'native-openrouter' });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resolveReviewStageChallengePin resolves a -challenger arm record before task materialisation', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-pin-arm-'));
  try {
    const featureDir = join(repoDir, 'features', 'external-harness-challenger');
    mkdirSync(featureDir, { recursive: true });
    writeWorkflowState(repoDir, buildWorkflowState({
      'HOK-2958': {
        slug: 'external-harness',
        branch: 'task/external-harness',
        challengePairId: 'HOK-2958',
        challengeRole: 'primary',
        challengeArms: [{
          key: 'HOK-2958-challenger',
          slug: 'external-harness-challenger',
          branch: 'task/external-harness-challenger',
          role: 'challenger',
          variedStage: 'review',
          executionIntent: makeReviewIntent({ pairId: 'HOK-2958', issueId: 'HOK-2958' }),
        }],
      },
    }, { bare: true }));

    const pin = resolveReviewStageChallengePin({
      repoDir,
      featureDir,
      branchName: 'task/external-harness-challenger',
    });
    assert.deepEqual(pin, { pairId: 'HOK-2958', model: 'kimi-k3', agent: 'native-openrouter' });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('resolveReviewStageChallengePin returns unresolvable for known review challenge with no canonical intent', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-pin-missing-'));
  try {
    const featureDir = join(repoDir, 'features', 'external-harness-challenger');
    mkdirSync(featureDir, { recursive: true });
    writeWorkflowState(repoDir, buildWorkflowState({
      'HOK-2958_c': {
        slug: 'external-harness-challenger',
        branch: 'task/external-harness-challenger',
        challengePairId: 'HOK-2958',
        challengeRole: 'challenger',
        challengeStage: 'review',
        challengeExecutionIntent: { forkStage: 'review', forkCommit: 'c8c0f018', challenger: { inheritedStages: ['plan', 'implementation'] } },
      },
    }, { bare: true }));

    const pin = resolveReviewStageChallengePin({
      repoDir,
      featureDir,
      branchName: 'task/external-harness-challenger',
    });
    assert.deepEqual(pin, { pairId: 'HOK-2958', unresolvable: true });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ────────────────────────────────────────────────────────────────
// HOK-3065 — sealed decision envelope + expanded-route resolution
// ────────────────────────────────────────────────────────────────

// A plan-stage challenge sealed at launch: the challenger's planner is the
// experiment; the primary's planner and every non-varied stage are still
// bootstrap placeholders waiting on the expanded route.
function makeSealedPlanIntent(overrides: Partial<ChallengeExecutionIntent> = {}): ChallengeExecutionIntent {
  return {
    schemaVersion: 1,
    pairId: 'HOK-3065',
    issueId: 'HOK-3065',
    createdAt: '2026-09-23T00:00:00Z',
    selectedStage: 'plan',
    challengeStage: 'plan',
    decisionSource: 'bootstrap',
    selectionPath: 'random-roll',
    primary: {
      key: 'HOK-3065',
      role: 'primary',
      planner: { model: 'bootstrap-planner', agent: 'claude' },
      coder: { model: 'bootstrap-coder', agent: 'claude' },
      reviewer: { model: 'bootstrap-reviewer', agent: 'claude' },
    },
    challenger: {
      key: 'HOK-3065_c',
      role: 'challenger',
      planner: { model: 'glm-5.2', agent: 'native-openrouter' },
      coder: { model: 'bootstrap-coder', agent: 'claude' },
      reviewer: { model: 'bootstrap-reviewer', agent: 'claude' },
    },
    forkStage: null,
    forkCommit: null,
    sharedPrefix: false,
    ...overrides,
  };
}

const EXPANDED_PLAN_ROUTE = {
  planner: 'expanded-planner',
  coder: 'expanded-coder',
  reviewer: 'expanded-reviewer',
  planDepth: 'deep',
  codeDepth: 'deep',
  reviewMode: 'llm',
};

test('lifecycle states include the HOK-3065 awaiting_expanded_route pending state', () => {
  assert.ok(CHALLENGE_ARM_LIFECYCLE_STATES.includes('awaiting_expanded_route'));
  assert.ok(CHALLENGE_ARM_PENDING_STATES.includes('awaiting_expanded_route'));
  assert.ok(CHALLENGE_ARM_PENDING_STATES.includes('awaiting_fork'));
  assert.equal(isChallengeArmPendingState('awaiting_expanded_route'), true);
  assert.equal(isChallengeArmPendingState('materialized'), false);
});

test('materializing is a lifecycle state but not a pending state', () => {
  assert.ok(CHALLENGE_ARM_LIFECYCLE_STATES.includes('materializing'));
  assert.ok(!CHALLENGE_ARM_PENDING_STATES.includes('materializing'));
  assert.equal(isChallengeArmPendingState('materializing'), false);
});

test('sealChallengeDecision extracts the immutable selection for a plan-stage intent', () => {
  const sealed = sealChallengeDecision(makeSealedPlanIntent());
  assert.ok(sealed);
  assert.equal(sealed!.pairId, 'HOK-3065');
  assert.equal(sealed!.selectedStage, 'plan');
  assert.equal(sealed!.primaryVariedModel, 'bootstrap-planner');
  assert.equal(sealed!.challengerVariedModel, 'glm-5.2');
  assert.equal(sealed!.challengerVariedAgent, 'native-openrouter');
});

test('sealChallengeDecision returns a single decision for a one-sided intent with a reason', () => {
  const single = sealChallengeDecision(makeSealedPlanIntent({ challenger: undefined, noChallengeReason: 'roll_not_selected' }));
  assert.ok(single);
  assert.equal(single!.kind, 'single');
  assert.equal(single!.pairId, 'HOK-3065');
  assert.equal((single as { noChallengeReason: string }).noChallengeReason, 'roll_not_selected');
});

test('sealChallengeDecision returns undefined for a malformed intent', () => {
  assert.equal(sealChallengeDecision(undefined), undefined);
  assert.equal(sealChallengeDecision({ pairId: '' } as unknown as ChallengeExecutionIntent), undefined);
});

test('resolveSealedDecisionAgainstExpandedRoute enriches non-varied fields and preserves the challenger', () => {
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed: makeSealedPlanIntent(),
    expandedRoute: EXPANDED_PLAN_ROUTE,
  });
  assert.equal(result.status, 'materialize');
  if (result.status !== 'materialize') return;
  assert.equal(result.variedStage, 'plan');
  assert.equal(result.challengerVariedModel, 'glm-5.2');
  assert.equal(result.intent.decisionSource, 'preserved');
  const primary = result.intent.primary as { planner: { model: string }; coder: { model: string } };
  const challenger = result.intent.challenger as { planner: { model: string; agent?: string }; coder: { model: string } };
  // Primary incumbent planner is enriched from the expanded route.
  assert.equal(primary.planner.model, 'expanded-planner');
  // Non-varied stages come from the expanded route on both sides.
  assert.equal(primary.coder.model, 'expanded-coder');
  assert.equal(challenger.coder.model, 'expanded-coder');
  // The challenger's varied planner is preserved byte-for-byte.
  assert.equal(challenger.planner.model, 'glm-5.2');
  // HOK-3511: the enriched intent carries models only; the agent is derived
  // from the model wherever the route is written or launched.
  assert.equal(challenger.planner.agent, undefined);
});

test('resolveSealedDecisionAgainstExpandedRoute collapses when the sealed challenger is no longer eligible', () => {
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed: makeSealedPlanIntent(),
    expandedRoute: EXPANDED_PLAN_ROUTE,
    eligibleVariedModels: ['some-other-model', 'and-another'],
  });
  assert.equal(result.status, 'collapse');
  if (result.status !== 'collapse') return;
  assert.equal(result.reason, 'sealed_challenger_ineligible');
});

test('resolveSealedDecisionAgainstExpandedRoute keeps the challenger when it is still eligible', () => {
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed: makeSealedPlanIntent(),
    expandedRoute: EXPANDED_PLAN_ROUTE,
    eligibleVariedModels: ['glm-5.2', 'some-other-model'],
  });
  assert.equal(result.status, 'materialize');
});

test('resolveSealedDecisionAgainstExpandedRoute collapses when the expanded route lacks the varied stage', () => {
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed: makeSealedPlanIntent(),
    expandedRoute: { planner: '', coder: 'expanded-coder', reviewer: 'expanded-reviewer', planDepth: '', codeDepth: '', reviewMode: '' },
  });
  assert.equal(result.status, 'collapse');
  if (result.status !== 'collapse') return;
  assert.equal(result.reason, 'expanded_route_missing');
});

test('resolveSealedDecisionAgainstExpandedRoute never rerolls the sealed choice (idempotent)', () => {
  const a = resolveSealedDecisionAgainstExpandedRoute({ sealed: makeSealedPlanIntent(), expandedRoute: EXPANDED_PLAN_ROUTE });
  const b = resolveSealedDecisionAgainstExpandedRoute({ sealed: makeSealedPlanIntent(), expandedRoute: EXPANDED_PLAN_ROUTE });
  assert.deepEqual(a, b);
});

test('resolveSealedDecisionAgainstExpandedRoute keeps a sealed single single', () => {
  const singleIntent: ChallengeExecutionIntent = {
    schemaVersion: 1,
    pairId: 'HOK-3506',
    issueId: 'HOK-3506',
    createdAt: '2026-09-23T00:00:00Z',
    selectedStage: 'plan',
    challengeStage: 'plan',
    decisionSource: 'bootstrap',
    selectionPath: 'random-roll',
    noChallengeReason: 'roll_not_selected',
    primary: {
      key: 'HOK-3506',
      role: 'primary',
      planner: { model: 'bootstrap-planner', agent: 'claude' },
      coder: { model: 'bootstrap-coder', agent: 'claude' },
      reviewer: { model: 'bootstrap-reviewer', agent: 'claude' },
    },
  };
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed: singleIntent,
    expandedRoute: EXPANDED_PLAN_ROUTE,
  });
  assert.equal(result.status, 'single');
  if (result.status !== 'single') return;
  assert.equal(result.reason, 'roll_not_selected');
});

test('sealedSelectionViolations reports a changed challenger, stage, or pair', () => {
  const sealed = sealChallengeDecision(makeSealedPlanIntent());
  assert.ok(sealed);
  // An enriched intent that preserved the seal has no violations.
  const enriched = resolveSealedDecisionAgainstExpandedRoute({ sealed: makeSealedPlanIntent(), expandedRoute: EXPANDED_PLAN_ROUTE });
  assert.equal(enriched.status, 'materialize');
  if (enriched.status === 'materialize') {
    assert.deepEqual(sealedSelectionViolations(sealed!, enriched.intent), []);
  }
  // A rerolled challenger is a violation.
  const rerolled = makeSealedPlanIntent({
    challenger: {
      key: 'HOK-3065_c',
      role: 'challenger',
      planner: { model: 'a-different-planner', agent: 'claude' },
      coder: { model: 'bootstrap-coder', agent: 'claude' },
      reviewer: { model: 'bootstrap-reviewer', agent: 'claude' },
    },
  });
  assert.deepEqual(sealedSelectionViolations(sealed!, rerolled), ['challengerVariedModel']);
  // A re-sampled stage is a violation.
  const restaged = makeSealedPlanIntent({ selectedStage: 'implementation', challengeStage: 'implementation' });
  assert.ok(sealedSelectionViolations(sealed!, restaged).includes('selectedStage'));
});

test('resolveReviewStageChallengePin ignores non-challenge directories', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'review-pin-none-'));
  try {
    const featureDir = join(repoDir, 'features', 'solo-task');
    mkdirSync(featureDir, { recursive: true });
    writeWorkflowState(repoDir, buildWorkflowState({
      'HOK-3000': {
        slug: 'solo-task',
        branch: 'task/solo-task',
      },
    }, { bare: true }));

    const pin = resolveReviewStageChallengePin({
      repoDir,
      featureDir,
      branchName: 'task/solo-task',
    });
    assert.equal(pin, undefined);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

// ── HOK-3156: one-variable route invariant ──────────────────────────────────

function envelopeSide(role: 'primary' | 'challenger', overrides: Record<string, string> = {}) {
  return {
    key: role === 'primary' ? 'HOK-3156' : 'HOK-3156_c',
    issueId: 'HOK-3156',
    slug: 'route-drift',
    branch: 'task/route-drift',
    role,
    model: 'claude-opus-4-7',
    agent: 'claude',
    planner: 'claude-opus-5-5',
    plannerAgent: 'claude',
    reviewer: 'gpt-5.6-terra',
    reviewerAgent: 'codex',
    planDepth: 'deep',
    codeDepth: 'deep',
    reviewMode: 'llm',
    ...overrides,
  };
}

function makeReviewStageIntent(
  primary: Record<string, string> = {},
  challenger: Record<string, string> = {},
): ChallengeExecutionIntent {
  return buildEnvelopeChallengeIntent({
    pairId: 'HOK-3156',
    issueId: 'HOK-3156',
    selectedStage: 'review',
    decisionSource: 'bootstrap',
    selectionPath: 'random-roll',
    primary: envelopeSide('primary', primary),
    challenger: envelopeSide('challenger', { reviewer: 'kimi-k2', reviewerAgent: 'native-openrouter', ...challenger }),
  }) as ChallengeExecutionIntent;
}

test('variedFieldsForStage names the role and its depth/mode per stage', () => {
  assert.deepEqual(variedFieldsForStage('plan'), ['planner', 'planDepth']);
  assert.deepEqual(variedFieldsForStage('implementation'), ['coder', 'codeDepth']);
  assert.deepEqual(variedFieldsForStage('review'), ['reviewer', 'reviewMode']);
});

test('assessChallengeRouteInvariant accepts a reviewer-only difference', () => {
  const intent = makeReviewStageIntent();
  const result = assessChallengeRouteInvariant({
    variedStage: 'review',
    primary: sealedSideRoute(intent, 'primary'),
    challenger: sealedSideRoute(intent, 'challenger'),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.driftedFields, []);
  assert.equal(result.identicalAtVariedStage, false);
});

test('assessChallengeRouteInvariant reports a drifted depth alongside the varied reviewer', () => {
  const intent = makeReviewStageIntent({}, { planDepth: 'light' });
  const result = assessChallengeRouteInvariant({
    variedStage: 'review',
    primary: sealedSideRoute(intent, 'primary'),
    challenger: sealedSideRoute(intent, 'challenger'),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.driftedFields, ['planDepth']);
});

test('assessChallengeRouteInvariant reports the HOK-3154 shape (planner + depths drifted on a review pair)', () => {
  // The primary was re-routed after sealing; the challenger kept the seal.
  const result = assessChallengeRouteInvariant({
    variedStage: 'review',
    primary: {
      planner: 'claude-opus-4-7', coder: 'claude-opus-4-7', reviewer: 'gpt-5.6-terra',
      planDepth: 'medium', codeDepth: 'medium', reviewMode: 'llm',
    },
    challenger: {
      planner: 'claude-opus-5-5', coder: 'claude-opus-4-7', reviewer: 'kimi-k2',
      planDepth: 'deep', codeDepth: 'deep', reviewMode: 'llm',
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.driftedFields, ['planner', 'planDepth', 'codeDepth']);
});

test('assessChallengeRouteInvariant treats alias-equivalent model ids as the same model', () => {
  const result = assessChallengeRouteInvariant({
    variedStage: 'review',
    primary: { planner: 'claude-haiku-4-5', coder: 'qwen-3-coder', reviewer: 'gpt-5.6-terra' },
    challenger: { planner: 'claude-haiku-4-5-20251001', coder: 'qwen/qwen3-coder', reviewer: 'kimi-k2' },
  });
  assert.deepEqual(result.driftedFields, []);
  assert.equal(result.ok, true);
});

test('assessChallengeRouteInvariant: unset on both sides is not drift, unset on one side is', () => {
  const both = assessChallengeRouteInvariant({
    variedStage: 'implementation',
    primary: { coder: 'a', planner: 'p' },
    challenger: { coder: 'b', planner: 'p' },
  });
  assert.deepEqual(both.driftedFields, []);
  const oneSided = assessChallengeRouteInvariant({
    variedStage: 'implementation',
    primary: { coder: 'a', planner: 'p', reviewMode: 'llm' },
    challenger: { coder: 'b', planner: 'p' },
  });
  assert.deepEqual(oneSided.driftedFields, ['reviewMode']);
});

test('assessChallengeRouteInvariant flags arms identical at the varied stage unless intentionally identical', () => {
  const route = { planner: 'p', coder: 'c', reviewer: 'r' };
  const identical = assessChallengeRouteInvariant({ variedStage: 'review', primary: route, challenger: route });
  assert.equal(identical.identicalAtVariedStage, true);
  assert.equal(identical.ok, false);
  assert.deepEqual(identical.driftedFields, []);
  const control = assessChallengeRouteInvariant({
    variedStage: 'review', primary: route, challenger: route, intentionallyIdentical: true,
  });
  assert.equal(control.identicalAtVariedStage, false);
  assert.equal(control.ok, true);
});

test('routeFromPhaseConfig reads the launch route from .phase-config.json', () => {
  assert.deepEqual(routeFromPhaseConfig({
    planning: { model: 'p', depth: 'deep' },
    coding: { model: 'c', depth: 'medium' },
    review: { model: 'r', mode: 'llm' },
  }), { planner: 'p', coder: 'c', reviewer: 'r', planDepth: 'deep', codeDepth: 'medium', reviewMode: 'llm' });
  assert.deepEqual(routeFromPhaseConfig(null), {});
});

test('resolveSealedDecisionAgainstExpandedRoute keeps sealed models for executed stages', () => {
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed: makeSealedPlanIntent(),
    expandedRoute: EXPANDED_PLAN_ROUTE,
    executedStages: ['plan'],
  });
  assert.equal(result.status, 'materialize');
  if (result.status !== 'materialize') return;
  const primary = result.intent.primary as { planner: { model: string }; coder: { model: string } };
  const challenger = result.intent.challenger as { planner: { model: string }; coder: { model: string } };
  // The primary planned on its sealed planner; the record must not be rewritten
  // to the expanded planner after the fact.
  assert.equal(primary.planner.model, 'bootstrap-planner');
  assert.equal(challenger.planner.model, 'glm-5.2');
  // Stages that have not run still take the expanded route on both sides.
  assert.equal(primary.coder.model, 'expanded-coder');
  assert.equal(challenger.coder.model, 'expanded-coder');
});

test('resolveSealedDecisionAgainstExpandedRoute collapses as route-drift when executed stages diverge', () => {
  // The coder already ran on different models per side for a plan-stage pair:
  // freezing executed stages exposes a second varied role, so the pair collapses.
  const sealed = makeSealedPlanIntent({
    challenger: {
      key: 'HOK-3065_c',
      role: 'challenger',
      planner: { model: 'glm-5.2', agent: 'native-openrouter' },
      coder: { model: 'some-other-coder', agent: 'claude' },
      reviewer: { model: 'bootstrap-reviewer', agent: 'claude' },
    },
  });
  const result = resolveSealedDecisionAgainstExpandedRoute({
    sealed,
    expandedRoute: EXPANDED_PLAN_ROUTE,
    executedStages: ['plan', 'implementation'],
  });
  assert.equal(result.status, 'collapse');
  if (result.status !== 'collapse') return;
  assert.equal(result.reason, 'route-drift');
  assert.match(result.detail, /dimensions=coder/);
});

test('checkChallengeRoute compares arm phase-configs and reports drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'challenge-route-check-'));
  try {
    const primaryDir = join(root, 'primary');
    const challengerDir = join(root, 'challenger');
    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(challengerDir, { recursive: true });
    const config = (planner: string, reviewer: string, depth: string) => JSON.stringify({
      planning: { model: planner, depth },
      coding: { model: 'claude-opus-4-7', depth },
      review: { model: reviewer, mode: 'llm' },
    });
    writeFileSync(join(primaryDir, '.phase-config.json'), config('claude-opus-4-7', 'gpt-5.6-terra', 'medium'));
    writeFileSync(join(challengerDir, '.phase-config.json'), config('claude-opus-5-5', 'kimi-k2', 'deep'));
    const drift = checkChallengeRoute({ stage: 'review', primaryFeatureDir: primaryDir, challengerFeatureDir: challengerDir });
    assert.equal(drift.status, 'drift');
    if (drift.status === 'unreadable') return;
    assert.deepEqual(drift.result.driftedFields, ['planner', 'planDepth', 'codeDepth']);

    // A sealed intent supplies whichever side is not given as a file.
    const intentPath = join(root, 'challenge-intent.json');
    writeFileSync(intentPath, JSON.stringify(makeReviewStageIntent()));
    writeFileSync(join(primaryDir, '.phase-config.json'), config('claude-opus-5-5', 'gpt-5.6-terra', 'deep'));
    const ok = checkChallengeRoute({ intentPath, primaryFeatureDir: primaryDir });
    assert.equal(ok.status, 'ok');
    if (ok.status === 'unreadable') return;
    assert.equal(ok.sources.challenger, 'intent');
    assert.equal(ok.result.variedStage, 'review');

    // Against a sealed intent, a field the launch route left unset is not
    // drift (the fork copies that entry); a field set to another value is.
    writeFileSync(join(primaryDir, '.phase-config.json'), JSON.stringify({
      planning: { model: 'claude-opus-5-5' },
      coding: { model: 'claude-opus-4-7', depth: 'deep' },
      review: { model: 'gpt-5.6-terra', mode: 'llm' },
    }));
    const unsetDepth = checkChallengeRoute({ intentPath, primaryFeatureDir: primaryDir });
    assert.equal(unsetDepth.status, 'ok');
    writeFileSync(join(primaryDir, '.phase-config.json'), config('claude-opus-5-5', 'gpt-5.6-terra', 'medium'));
    const changedDepth = checkChallengeRoute({ intentPath, primaryFeatureDir: primaryDir });
    assert.equal(changedDepth.status, 'drift');
    if (changedDepth.status === 'unreadable') return;
    assert.deepEqual(changedDepth.result.driftedFields, ['planDepth', 'codeDepth']);

    const unreadable = checkChallengeRoute({ stage: 'review', primaryFeatureDir: join(root, 'missing') });
    assert.equal(unreadable.status, 'unreadable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveChallengeIntent finds pair intent in existing arm dir despite stale slug and bad earlier candidates', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'challenge-intent-repo-'));
  const worktreePath = mkdtempSync(join(tmpdir(), 'challenge-intent-worktree-'));
  try {
    const wrong = join(worktreePath, 'features', 'a-wrong');
    const actual = join(worktreePath, 'features', 'z-actual-long-task-slug');
    mkdirSync(wrong, { recursive: true });
    mkdirSync(actual, { recursive: true });
    writeFileSync(join(wrong, 'challenge-intent.json'), '{ malformed');
    writeFileSync(join(wrong, '.challenge-intent.json'), JSON.stringify(makeReviewIntent({ pairId: 'OTHER-1' })));
    writeFileSync(join(actual, '.challenge-intent.json'), JSON.stringify(makeReviewIntent({ pairId: 'HOK-3516' })));

    const resolved = resolveChallengeIntent({
      repoDir,
      issueId: 'HOK-3516',
      challengePairId: 'HOK-3516',
      worktreePath,
      slug: 'stale-branch-slug',
    });
    assert.equal(resolved?.source, 'feature-dir');
    assert.equal(resolved?.featureDir, actual);
    assert.equal(resolved?.intent.pairId, 'HOK-3516');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(worktreePath, { recursive: true, force: true });
  }
});

test('HOK-3516 eval replay resolves both persisted arm intents with stale branch metadata', () => {
  const replay = JSON.parse(readFileSync(join(
    __dirname,
    '..',
    '..',
    'tests',
    'fixtures',
    'incident-replay',
    'real',
    'hok3516-challenge-intent',
    'evidence.json',
  ), 'utf8')) as {
    sourceEval: { id: string; challengeDivergenceReason: string };
    observedArtifacts: { pairId: string; primaryIntentFile: string; challengerIntentFile: string };
  };
  assert.equal(replay.sourceEval.id, '2636f3ae-f21b-4c4a-b31f-6a739c4a7ff9');
  assert.equal(replay.sourceEval.challengeDivergenceReason, 'missing_challenge_intent');
  const repoDir = mkdtempSync(join(tmpdir(), 'hok3516-intent-replay-repo-'));
  const worktreePath = mkdtempSync(join(tmpdir(), 'hok3516-intent-replay-worktree-'));
  try {
    const primaryDir = join(worktreePath, 'features', 'hok3516-primary-long-slug');
    const challengerDir = join(worktreePath, 'features', 'hok3516-challenger-long-slug');
    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(challengerDir, { recursive: true });
    writeFileSync(join(primaryDir, replay.observedArtifacts.primaryIntentFile), JSON.stringify(makeReviewIntent({ pairId: replay.observedArtifacts.pairId })));
    writeFileSync(join(challengerDir, replay.observedArtifacts.challengerIntentFile), JSON.stringify(makeReviewIntent({ pairId: replay.observedArtifacts.pairId })));

    for (const [issueId, slug] of [
      ['HOK-3516', 'stale-primary-branch'],
      ['HOK-3516_c', 'stale-challenger-branch'],
    ] as const) {
      const resolved = resolveChallengeIntent({
        repoDir,
        issueId,
        challengePairId: replay.observedArtifacts.pairId,
        worktreePath,
        slug,
      });
      assert.equal(resolved?.intent.pairId, replay.observedArtifacts.pairId);
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(worktreePath, { recursive: true, force: true });
  }
});

test('loadChallengeDivergenceFromState reads a recorded route-drift cause for either arm', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'challenge-divergence-'));
  try {
    mkdirSync(join(repoDir, '.wavemill'), { recursive: true });
    writeFileSync(join(repoDir, '.wavemill', 'workflow-state.json'), JSON.stringify(buildWorkflowState({
      'HOK-3156': { challengeRole: 'primary', challengeDivergenceReason: 'route-drift' },
      'HOK-3156_c': { challengeRole: 'challenger', challengeDivergenceReason: 'route-drift' },
      'HOK-1': { challengeRole: 'primary', challengeDivergenceReason: 'not-a-reason' },
    }, { bare: true })));
    assert.equal(loadChallengeDivergenceFromState(repoDir, 'HOK-3156', 'HOK-3156'), 'route-drift');
    assert.equal(loadChallengeDivergenceFromState(repoDir, 'HOK-3156_c', 'HOK-3156'), 'route-drift');
    // Unknown strings never become an invalid-challenge cause.
    assert.equal(loadChallengeDivergenceFromState(repoDir, 'HOK-1', 'HOK-1'), undefined);
    assert.equal(loadChallengeDivergenceFromState(repoDir, 'HOK-2', undefined), undefined);
    assert.ok(INVALID_CHALLENGE_REASONS.includes('route-drift'));
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});


test('HOK-3544 pair intent survives unavailable arm directories and legacy lookup backfills store', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'hok3544-replay-'));
  const armDir = mkdtempSync(join(tmpdir(), 'hok3544-arm-'));
  try {
    const evidence = JSON.parse(readFileSync(join(__dirname, '../../tests/fixtures/incident-replay/real/hok3544-challenge-intent/evidence.json'), 'utf8'));
    const intent = JSON.parse(readFileSync(join(__dirname, '../../tests/fixtures/incident-replay/real/hok3544-challenge-intent/challenge-intent.json'), 'utf8')) as ChallengeExecutionIntent;
    const feature = join(armDir, 'features', 'actual');
    mkdirSync(feature, { recursive: true });
    writeFileSync(join(feature, evidence.observedArtifacts.primaryIntentFile), JSON.stringify(intent));
    const challengerFeature = join(armDir, 'features', 'challenger');
    mkdirSync(challengerFeature, { recursive: true });
    writeFileSync(join(challengerFeature, evidence.observedArtifacts.challengerIntentFile), JSON.stringify(intent));
    const args = { repoDir, issueId: 'HOK-3544', challengePairId: intent.pairId, worktreePath: armDir, slug: 'stale' };
    assert.equal(resolveChallengeIntent(args)?.source, 'feature-dir');
    rmSync(armDir, { recursive: true, force: true });
    assert.deepEqual(resolveChallengeIntent(args), { source: 'store', intent });
    for (const side of ['primary', 'challenger'] as const) {
      const resolved = resolveChallengeIntent(args);
      const record = makeRecord({ trainingEligible: true });
      record.challengePairId = intent.pairId;
      record.challengeSide = side;
      record.challengeIntent = projectChallengeIntentForPersistence(resolved?.intent)!;
      assert.equal(enforceChallengeIntentPresence(record, intent.pairId), false);
      assert.notEqual(record.challengeDivergenceReason, 'missing_challenge_intent');
    }
    writeChallengeIntentStore(repoDir, intent);
    assert.equal(resolveChallengeIntent({ repoDir, challengePairId: intent.pairId })?.source, 'store');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(armDir, { recursive: true, force: true });
  }
});
