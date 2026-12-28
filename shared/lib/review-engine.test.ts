import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadPromptResourceSync } from './resource-retrieval.ts';
import { classifyFailure } from './failure-policy.ts';
import { tmpdir } from 'node:os';
import { HIGH_BLAST_RADIUS_GUIDANCE, isBlockingFinding, isDismissedFinding, parseNativeReviewResponse, reviewContractFromToolReport, reviewEngineTestUtils, validateReviewContract, type ReviewResult } from './review-engine.ts';
import type { ReviewContext } from './review-context-gatherer.ts';
import type { callLLM } from './llm-cli.ts';
import type { ReviewToolReport } from './model-adapters/transport-adapter.ts';

const HOK3325_FIXTURE = join(process.cwd(), 'tests/fixtures/claude-cli/hok3325-report-findings.verbose.json');

// Review tests pass explicit repository paths; the mill exports REPO_DIR, so
// keep that ambient overlay owner from leaking into unrelated fixtures.
delete process.env.WAVEMILL_MILLED_REPO_DIR;
delete process.env.REPO_DIR;

describe('review-engine scoped mode', () => {
  afterEach(() => {
    reviewEngineTestUtils.resetDeps();
  });

  it('uses the scoped general prompt in degraded modes', () => {
    const normalPath = reviewEngineTestUtils.getPersonaPromptPath('general', 'normal');
    const survivalPath = reviewEngineTestUtils.getPersonaPromptPath('general', 'survival');

    assert.match(normalPath, /review-general\.md$/);
    assert.match(survivalPath, /review-general-scoped\.md$/);

    const normalPrompt = reviewEngineTestUtils.loadPersonaPromptTemplate('general', 'normal');
    const survivalPrompt = reviewEngineTestUtils.loadPersonaPromptTemplate('general', 'survival');

    assert.notEqual(normalPrompt, survivalPrompt);
    assert.match(survivalPrompt, /needs_stronger_reviewer/);
  });

  it('documents the scoped four-bucket checklist and stronger reviewer flag', () => {
    const promptPath = reviewEngineTestUtils.getPersonaPromptPath('general', 'constrained');
    const prompt = readFileSync(promptPath, 'utf-8');

    assert.match(prompt, /Syntax \/ compilation/);
    assert.match(prompt, /Contract violations/);
    assert.match(prompt, /Obvious regressions/);
    assert.match(prompt, /Test-coverage gaps/);
    assert.match(prompt, /needs_stronger_reviewer/);
    assert.match(prompt, /stronger_reviewer_reason/);
    assert.match(prompt, /Reverts #N/);
    assert.match(prompt, /auto\/integration/);
  });

  it('documents cross-PR revert protection in the normal general prompt', () => {
    const prompt = reviewEngineTestUtils.loadPersonaPromptTemplate('general', 'normal');

    assert.match(prompt, /Intentionally reverts #N/);
    assert.match(prompt, /auto\/integration/);
    assert.match(prompt, /merge base/);
  });

  it('enables native review only when enabled and review phase are both configured', () => {
    const cases = [
      { config: { nativeAgent: { enabled: true, allowedPhases: ['review'] } }, expected: true },
      { config: { nativeAgent: { enabled: true } }, expected: false },
      { config: { nativeAgent: { enabled: true, allowedPhases: ['planning'] } }, expected: false },
      { config: { nativeAgent: { allowedPhases: ['review'] } }, expected: false },
      { config: {}, expected: false },
    ];

    for (const [index, testCase] of cases.entries()) {
      const repoDir = mkdtempSync(join(tmpdir(), `review-engine-native-${index}-`));
      try {
        writeFileSync(
          join(repoDir, '.wavemill-config.json'),
          JSON.stringify(testCase.config),
          'utf-8',
        );
        assert.equal(reviewEngineTestUtils.isNativeReviewOptedIn(repoDir), testCase.expected);
      } finally {
        rmSync(repoDir, { recursive: true, force: true });
      }
    }
  });

  it('dispatches to the native review loader when review phase is opted in', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-native-dispatch-'));
    const context = makeReviewContext();

    writeFileSync(
      join(repoDir, '.wavemill-config.json'),
      JSON.stringify({ nativeAgent: { enabled: true, allowedPhases: ['review'] } }),
      'utf-8',
    );

    let loaderCalls = 0;
    reviewEngineTestUtils.setLoadNativeReviewModule(async () => {
      loaderCalls += 1;
      return {
        async runNativeReview() {
          return {
            verdict: 'ready',
            codeReviewFindings: [],
            metadata: {
              branch: context.metadata.branch,
              files: context.metadata.files,
              hasUiChanges: false,
              designContextAvailable: false,
              uiVerificationRun: false,
            },
          };
        },
      };
    });

    try {
      const result = await import('./review-engine.ts').then((module) => module.runReview(context, repoDir, {}));
      assert.equal(loaderCalls, 1);
      assert.equal(result.verdict, 'ready');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('does not invoke the native review loader when review phase is disabled', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-native-disabled-'));
    const context = makeReviewContext();

    writeFileSync(
      join(repoDir, '.wavemill-config.json'),
      JSON.stringify({ nativeAgent: { enabled: false, allowedPhases: ['review'] } }),
      'utf-8',
    );

    let loaderCalls = 0;
    let personaCalls = 0;
    reviewEngineTestUtils.setLoadNativeReviewModule(async () => {
      loaderCalls += 1;
      throw new Error('native loader should not be called');
    });
    reviewEngineTestUtils.setRunPersonaReview(async () => {
      personaCalls += 1;
      return {
        verdict: 'ready',
        codeReviewFindings: [],
        metadata: {
          branch: context.metadata.branch,
          files: context.metadata.files,
          hasUiChanges: false,
          designContextAvailable: false,
          uiVerificationRun: false,
        },
      };
    });

    try {
      const result = await import('./review-engine.ts').then((module) => module.runReview(context, repoDir, {}));
      assert.equal(loaderCalls, 0);
      assert.equal(personaCalls, 1);
      assert.equal(result.verdict, 'ready');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('does not invoke the native review loader when allowedPhases excludes review', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-native-phase-removed-'));
    const context = makeReviewContext();

    writeFileSync(
      join(repoDir, '.wavemill-config.json'),
      JSON.stringify({ nativeAgent: { enabled: true, allowedPhases: ['planning'] } }),
      'utf-8',
    );

    let loaderCalls = 0;
    let personaCalls = 0;
    reviewEngineTestUtils.setLoadNativeReviewModule(async () => {
      loaderCalls += 1;
      throw new Error('native loader should not be called');
    });
    reviewEngineTestUtils.setRunPersonaReview(async () => {
      personaCalls += 1;
      return {
        verdict: 'ready',
        codeReviewFindings: [],
        metadata: {
          branch: context.metadata.branch,
          files: context.metadata.files,
          hasUiChanges: false,
          designContextAvailable: false,
          uiVerificationRun: false,
        },
      };
    });

    try {
      const result = await import('./review-engine.ts').then((module) => module.runReview(context, repoDir, {}));
      assert.equal(loaderCalls, 0);
      assert.equal(personaCalls, 1);
      assert.equal(result.verdict, 'ready');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

function makeReviewContext(): ReviewContext {
  return {
    diff: 'diff --git a/file.ts b/file.ts',
    plan: 'Plan',
    taskPacket: 'Task packet',
    designContext: null,
    metadata: {
      branch: 'feature/native-review',
      files: ['file.ts'],
      hasUiChanges: false,
    },
  };
}

describe('review-engine dismissal parsing (HOK-2932)', () => {
  it('keeps a justified dismissal and rejects an unjustified one', () => {
    const response = JSON.stringify({
      verdict: 'ready',
      codeReviewFindings: [
        {
          severity: 'blocker',
          location: 'scope-guard',
          category: 'plan_compliance',
          description: 'Diff includes out-of-scope files.',
          dismissed: true,
          dismissalJustification: 'False positive: stale diff base; PR diff is in scope.',
          dismissalEvidence: 'git log auto/integration..HEAD',
        },
        {
          severity: 'blocker',
          location: 'src/app.ts:10',
          category: 'logic',
          description: 'Off-by-one in loop bound.',
          dismissed: true,
          dismissalJustification: '   ',
        },
      ],
    });

    const result = reviewEngineTestUtils.parseNativeReviewResponse(response, makeReviewContext());

    const [justified, unjustified] = result.codeReviewFindings;
    assert.equal(isDismissedFinding(justified), true);
    assert.equal(isBlockingFinding(justified), false);
    // A blank justification rejects the dismissal: the finding stays blocking.
    assert.equal(unjustified.dismissed, undefined);
    assert.equal(isDismissedFinding(unjustified), false);
    assert.equal(isBlockingFinding(unjustified), true);
  });
});

describe('review-engine artifact citations (HOK-3058)', () => {
  it('keeps protected refs and drops invalid citations without failing the review parse', () => {
    const validRef = `artifact://${'a'.repeat(64)}`;
    const result = reviewEngineTestUtils.parseNativeReviewResponse(JSON.stringify({
      verdict: 'ready',
      codeReviewFindings: [{
        severity: 'warning', location: 'src/app.ts:1', category: 'logic', description: 'Visual difference',
        artifactRefs: [validRef, '/tmp/screenshot.png', `artifact://${'A'.repeat(64)}`, 42],
      }, {
        severity: 'warning', location: 'src/app.ts:2', category: 'logic', description: 'Malformed citations',
        artifactRefs: 'artifact://not-an-array',
      }],
      uiFindings: [{
        severity: 'warning', location: 'page', category: 'ui', description: 'Changed layout',
        artifactRefs: [validRef, 'artifact://short'],
      }],
    }), makeReviewContext());

    assert.deepEqual(result.codeReviewFindings[0].artifactRefs, [validRef]);
    assert.equal(result.codeReviewFindings[1].artifactRefs, undefined);
    assert.deepEqual(result.uiFindings?.[0].artifactRefs, [validRef]);
  });
});

describe('review-engine per-model dispatch (HOK-3247)', () => {
  afterEach(() => {
    reviewEngineTestUtils.resetDeps();
  });

  type CallLLM = typeof callLLM;
  type CallOptions = Parameters<CallLLM>[1];

  const READY_JSON = JSON.stringify({ verdict: 'ready', codeReviewFindings: [] });

  function setup(input: {
    agents?: Record<string, string>;
    nativeOptedIn?: boolean;
    reportedModel?: (options: CallOptions) => string | undefined;
    nativeResult?: ReviewResult;
  }) {
    const calls: CallOptions[] = [];
    const nativeCalls: Array<string | undefined> = [];
    reviewEngineTestUtils.setResolveReviewAgent((model) => {
      const agent = input.agents?.[model];
      return agent
        ? { ok: true, agent: agent as never }
        : { ok: false, reason: 'uncertified', diagnostic: `[agent-resolution] model=${model} phase=review reason=uncertified` };
    });
    reviewEngineTestUtils.setIsNativeReviewOptedIn(() => input.nativeOptedIn === true);
    const mockCallLLM: CallLLM = async (_prompt, options) => {
      calls.push(options);
      const reportedModel = input.reportedModel?.(options);
      return {
        text: READY_JSON,
        rawOutput: READY_JSON,
        provider: options?.provider ?? 'claude',
        model: options?.model ?? '(default)',
        ...(reportedModel ? { reportedModel } : {}),
      };
    };
    reviewEngineTestUtils.setBuildCliReviewAdapter((provider, model, _repoDir, failClosed) => ({
      kind: provider === 'codex' ? 'codex-cli' : 'claude-cli',
      model,
      limits: {},
      countTokens: () => 0,
      preflight: () => undefined,
      // Mirror the real adapter: invoke() delegates to callLLM with the ladder
      // determined by failClosed (HOK-3248).
      invoke: async (prompt, opts) => {
        const result = await mockCallLLM(prompt, {
          provider,
          mode: 'stream',
          model,
          timeout: opts?.timeout,
          maxRetries: opts?.maxRetries,
          signal: opts?.signal,
          ...(failClosed ? { fallbackModels: [] } : { taskType: 'review' as const }),
        });
        return {
          text: result.text,
          reportedModel: result.reportedModel ?? 'unverified',
        };
      },
      parseResult: () => ({ text: '', reportedModel: 'unverified' }),
    }));
    reviewEngineTestUtils.setLoadNativeReviewModule(async () => ({
      async runNativeReview(context, _repoDir, options) {
        nativeCalls.push(options?.model);
        if (input.nativeResult) return input.nativeResult;
        return {
          verdict: 'ready',
          codeReviewFindings: [],
          metadata: {
            branch: context.metadata.branch,
            files: context.metadata.files,
            hasUiChanges: false,
            designContextAvailable: false,
            uiVerificationRun: false,
          },
        };
      },
    }));
    return { calls, nativeCalls };
  }

  async function review(model?: string, wavemillConfig?: Record<string, unknown>, managed = false) {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-dispatch-'));
    if (wavemillConfig) {
      writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify(wavemillConfig));
    }
    try {
      const { runReview } = await import('./review-engine.ts');
      return await runReview(makeReviewContext(), repoDir, {
        ...(managed ? { priorBlockers: [] } : {}),
        ...(model ? { model } : {}),
      });
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  }

  it('runs an Anthropic reviewer on the claude CLI, pinned, with no fallback ladder', async () => {
    const { calls, nativeCalls } = setup({
      agents: { 'claude-opus-5-5': 'claude' },
      nativeOptedIn: true,
      reportedModel: (options) => options?.model,
    });
    const result = await review('claude-opus-5-5');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.provider, 'claude');
    assert.equal(calls[0]?.model, 'claude-opus-5-5');
    assert.equal(calls[0]?.taskType, undefined);
    assert.deepEqual(calls[0]?.fallbackModels, []);
    // Native review is opted in, yet an Anthropic model never reaches it.
    assert.deepEqual(nativeCalls, []);
    assert.equal(result.verdict, 'ready');
    assert.equal(result.substantiveAnalysisIdentity?.resolvedModel, 'claude-opus-5-5');
    assert.equal(result.substantiveAnalysisIdentity?.agent, 'claude-cli');
    assert.equal(result.substantiveAnalysisIdentity?.source, 'artifact');
    assert.equal(result.substantiveAnalysisIdentity?.pinned, true);
  });

  it('caps each CLI review call at the 300s default when review.cliTimeoutMs is unset', async () => {
    const { calls } = setup({ agents: { 'claude-opus-5-5': 'claude' } });
    await review('claude-opus-5-5');
    assert.equal(calls[0]?.timeout, 300_000);
  });

  it('loads review.cliTimeoutMs from the milled root when reviewing a worktree', async () => {
    const { calls } = setup({ agents: { 'claude-opus-5-5': 'claude' } });
    const milledRoot = mkdtempSync(join(tmpdir(), 'review-milled-root-'));
    const worktree = mkdtempSync(join(tmpdir(), 'review-worktree-'));
    const previous = process.env.WAVEMILL_MILLED_REPO_DIR;
    try {
      writeFileSync(join(milledRoot, '.wavemill-config.local.json'), JSON.stringify({ review: { cliTimeoutMs: 1_200_000 } }));
      process.env.WAVEMILL_MILLED_REPO_DIR = milledRoot;
      const { runReview } = await import('./review-engine.ts');
      await runReview(makeReviewContext(), worktree, { model: 'claude-opus-5-5' });
      assert.equal(calls[0]?.timeout, 1_200_000);
    } finally {
      if (previous === undefined) delete process.env.WAVEMILL_MILLED_REPO_DIR;
      else process.env.WAVEMILL_MILLED_REPO_DIR = previous;
      rmSync(milledRoot, { recursive: true, force: true });
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it('uses review.cliTimeoutMs as the per-call cap for CLI review calls', async () => {
    const { calls } = setup({ agents: { 'claude-opus-5-5': 'claude' } });
    await review('claude-opus-5-5', { review: { cliTimeoutMs: 1_200_000 } });
    assert.equal(calls[0]?.timeout, 1_200_000);
  });

  it('runs an OpenAI reviewer on the codex CLI and records it unverified (codex reports no model)', async () => {
    const { calls, nativeCalls } = setup({ agents: { 'gpt-5.6-terra': 'codex' }, nativeOptedIn: true });
    const result = await review('gpt-5.6-terra');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.provider, 'codex');
    assert.equal(calls[0]?.model, 'gpt-5.6-terra');
    assert.equal(calls[0]?.taskType, undefined);
    assert.deepEqual(calls[0]?.fallbackModels, []);
    assert.deepEqual(nativeCalls, []);
    assert.equal(result.substantiveAnalysisIdentity?.agent, 'codex-cli');
    assert.equal(result.substantiveAnalysisIdentity?.requestedModel, 'gpt-5.6-terra');
    assert.equal(result.substantiveAnalysisIdentity?.source, 'derived');
    assert.equal(result.substantiveAnalysisIdentity?.pinned, false);
  });

  it('runs a certified native reviewer through runNativeReview with the exact pin', async () => {
    const { calls, nativeCalls } = setup({ agents: { 'kimi-k2': 'native-openrouter' }, nativeOptedIn: true });
    const result = await review('kimi-k2');
    assert.deepEqual(nativeCalls, ['kimi-k2']);
    assert.equal(calls.length, 0);
    assert.equal(result.verdict, 'ready');
  });

  for (const [category, expected] of [
    ['native-context-window-exceeded', 'terminal'],
    ['native-provider-identity-mismatch', 'retryable'],
  ] as const) {
    it(`preserves ${category} through managed review dispatch and failure policy`, async () => {
      const native = {
        verdict: 'not_ready' as const,
        codeReviewFindings: [{
          severity: 'blocker' as const, category, location: 'native-runtime', description: 'Executor diagnostic',
        }],
        failureCategory: category,
        reviewToolError: 'Executor diagnostic',
        metadata: { ...makeReviewContext().metadata, designContextAvailable: false, uiVerificationRun: false },
      };
      setup({ agents: { 'kimi-k2': 'native-openrouter' }, nativeOptedIn: true, nativeResult: native });
      const result = await review('kimi-k2', undefined, true);
      assert.equal(result, native);
      assert.equal(classifyFailure({ stage: 'review', failureKind: result.failureCategory }).class, expected);
    });
  }

  it('still rejects malformed substantive native review output', async () => {
    setup({ agents: { 'kimi-k2': 'native-openrouter' }, nativeOptedIn: true, nativeResult: {
      verdict: 'not_ready',
      codeReviewFindings: [{ severity: 'blocker', category: 'logic', location: 'app.ts:1', description: 'Missing proof' }],
    } });
    assert.equal((await review('kimi-k2', undefined, true)).failureCategory, 'review-malformed-response');
  });

  it('fails closed with review-model-unlaunchable for an unresolvable requested model', async () => {
    const { calls, nativeCalls } = setup({ agents: {}, nativeOptedIn: true });
    const result = await review('glm-5.3');
    assert.equal(calls.length, 0);
    assert.deepEqual(nativeCalls, []);
    assert.equal(result.verdict, 'error');
    assert.equal(result.failureCategory, 'review-model-unlaunchable');
    assert.match(result.reviewToolError ?? '', /model=glm-5\.3 reason=uncertified/);
    assert.equal(result.substantiveAnalysisIdentity?.pinned, false);
  });

  it('fails closed when a native-resolving model is requested but native review is not opted in', async () => {
    const { calls, nativeCalls } = setup({ agents: { 'kimi-k2': 'native-openrouter' }, nativeOptedIn: false });
    const result = await review('kimi-k2');
    assert.equal(calls.length, 0);
    assert.deepEqual(nativeCalls, []);
    assert.equal(result.failureCategory, 'review-model-unlaunchable');
    assert.match(result.reviewToolError ?? '', /agent=native-openrouter reason=native-review-not-opted-in/);
  });

  it('keeps the legacy unpinned executors when no model is requested', async () => {
    const native = setup({ nativeOptedIn: true });
    await review();
    assert.deepEqual(native.nativeCalls, [undefined]);
    assert.equal(native.calls.length, 0);
    reviewEngineTestUtils.resetDeps();

    // Native off: eval.judge.model (default claude-sonnet-5) on its resolved
    // CLI, with the quota fallback ladder as before.
    const cli = setup({ agents: { 'claude-sonnet-5': 'claude' }, nativeOptedIn: false });
    await review();
    assert.equal(cli.calls.length, 1);
    assert.equal(cli.calls[0]?.provider, 'claude');
    assert.equal(cli.calls[0]?.model, 'claude-sonnet-5');
    assert.equal(cli.calls[0]?.taskType, 'review');
    assert.deepEqual(cli.nativeCalls, []);
  });

  it('routes a legacy judge model to codex when the resolver places it there', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-judge-codex-'));
    writeFileSync(join(repoDir, '.wavemill-config.json'), JSON.stringify({ eval: { judge: { model: 'gpt-5.5' } } }), 'utf-8');
    const { calls } = setup({ agents: { 'gpt-5.5': 'codex' } });
    try {
      const { runReview } = await import('./review-engine.ts');
      await runReview(makeReviewContext(), repoDir, {});
      assert.equal(calls[0]?.provider, 'codex');
      assert.equal(calls[0]?.model, 'gpt-5.5');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('never pins the requested id when the CLI reports a different executed model', async () => {
    setup({ agents: { 'claude-opus-5-5': 'claude' }, reportedModel: () => 'claude-sonnet-5' });
    const result = await review('claude-opus-5-5');
    assert.equal(result.substantiveAnalysisIdentity?.requestedModel, 'claude-opus-5-5');
    assert.equal(result.substantiveAnalysisIdentity?.resolvedModel, 'claude-sonnet-5');
    assert.equal(result.substantiveAnalysisIdentity?.pinned, false);
    assert.equal(result.substantiveAnalysisIdentity?.fallbackReason, 'requested_model_unavailable');
  });

  it('budgets the diff to the adapter and summarises fixtures before invoking (HOK-3249)', async () => {
    let invokedPrompt = '';
    setup({ agents: { 'claude-opus-5-5': 'claude' } });
    reviewEngineTestUtils.setBuildCliReviewAdapter((provider, model) => ({
      kind: provider === 'codex' ? 'codex-cli' : 'claude-cli',
      model,
      limits: { contextWindowTokens: 200_000, maxOutputTokens: 8_000, cliHarnessOverheadTokens: 30_000 },
      countTokens: (text) => Math.ceil(Buffer.byteLength(text) / 2.4),
      preflight: () => undefined,
      invoke: async (prompt) => {
        invokedPrompt = prompt;
        return { text: READY_JSON, reportedModel: model };
      },
      parseResult: () => ({ text: '', reportedModel: 'unverified' }),
    }));
    const fixture = `${JSON.stringify({ rows: Array.from({ length: 8_000 }, (_, i) => ({ i })) })}\n`;
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n',
      `diff --git a/tests/fixtures/big.json b/tests/fixtures/big.json\nnew file mode 100644\n--- /dev/null\n+++ b/tests/fixtures/big.json\n@@ -0,0 +1 @@\n+${fixture}`,
    ].join('');
    const { runReview } = await import('./review-engine.ts');
    const result = await runReview({ ...makeReviewContext(), diff }, process.cwd(), {
      model: 'claude-opus-5-5',
    });
    assert.equal(result.verdict, 'ready');
    assert.ok(invokedPrompt.includes('+export const a = 1;'), 'source stays verbatim');
    assert.ok(!invokedPrompt.includes(fixture.slice(0, 200)), 'fixture body is not sent');
    assert.match(invokedPrompt, /summarised data\/fixture\/generated file: tests\/fixtures\/big\.json/);
  });

  it('returns a terminal context-window failure when even the budgeted input cannot fit', async () => {
    const { calls } = setup({ agents: { 'claude-opus-5-5': 'claude' } });
    reviewEngineTestUtils.setBuildCliReviewAdapter((provider, model) => ({
      kind: provider === 'codex' ? 'codex-cli' : 'claude-cli',
      model,
      limits: {},
      countTokens: () => 0,
      preflight: () => ({
        kind: 'context-exceeded',
        message: 'Native review pre-flight rejected the launch: prompt exceeds the context window',
        policyKind: 'context-window-exceeded',
      }),
      invoke: async () => ({ text: '', reportedModel: 'unverified' }),
      parseResult: () => ({ text: '', reportedModel: 'unverified' }),
    }));
    const result = await review('claude-opus-5-5');
    assert.equal(calls.length, 0);
    assert.equal(result.verdict, 'error');
    assert.equal(result.failureCategory, 'native-context-window-exceeded');
    assert.match(result.reviewToolError ?? '', /context window/);
  });
});

describe('review-engine CLI helpers (HOK-3247, HOK-3248)', () => {
  it('matches CLI-reported ids across variant and snapshot suffixes only', async () => {
    const { claudeCliReportedModelMatches } = await import('./model-adapters/claude-cli-adapter.ts');
    assert.equal(claudeCliReportedModelMatches('claude-opus-4-6', 'claude-opus-4-6[1m]'), true);
    assert.equal(claudeCliReportedModelMatches('claude-haiku-4-5-20251001', 'claude-haiku-4-5'), true);
    assert.equal(claudeCliReportedModelMatches('claude-sonnet-5', 'claude-opus-5-5'), false);
  });

  it('pre-checks the CLI prompt against the registry context window via the adapter', async () => {
    const { ClaudeCliAdapter } = await import('./model-adapters/claude-cli-adapter.ts');
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-cw-'));
    try {
      const smallAdapter = new ClaudeCliAdapter({ model: 'claude-haiku-4-5', repoDir });
      assert.equal(smallAdapter.preflight('small diff'), undefined);

      const refusal = smallAdapter.preflight('x'.repeat(4 * 1024 * 1024));
      assert.ok(refusal);
      assert.equal(refusal!.kind, 'context-exceeded');
      assert.match(refusal!.message, /context/i);

      // Models without a registry limit are not pre-checked.
      const unknown = new ClaudeCliAdapter({ model: 'not-a-registered-model', repoDir });
      assert.equal(unknown.preflight('x'.repeat(4 * 1024 * 1024)), undefined);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('review-engine blast-radius guidance (HOK-3238)', () => {
  it('substitutes the HIGH blast-radius block when context.blastRadius is high', () => {
    const template = 'Preamble\n{{HIGH_BLAST_RADIUS_GUIDANCE}}\nAfter\n{{DIFF}}\n{{TASK_REQUIREMENTS}}\n{{ADDITIONAL_REVIEW_CONTEXT}}\n{{DESIGN_CONTEXT}}';
    const context: ReviewContext = {
      diff: 'd', plan: 'p', taskPacket: 't', designContext: null,
      metadata: { branch: 'b', files: ['shared/lib/tend-loop.ts'], hasUiChanges: false },
      blastRadius: 'high',
    };
    const out = reviewEngineTestUtils.fillReviewPromptTemplate(template, context, false);
    assert.ok(out.includes('HIGH BLAST RADIUS'), 'should include guidance header');
    assert.ok(out.includes('tests/journeys/run-journeys.sh happy-path'), 'should include journey command');
    assert.ok(out.includes('Fixture provenance'), 'should include fixture provenance rule');
  });

  it('leaves the HIGH slot empty when context.blastRadius is normal', () => {
    const template = 'Preamble\n{{HIGH_BLAST_RADIUS_GUIDANCE}}\nAfter\n{{DIFF}}\n{{TASK_REQUIREMENTS}}\n{{ADDITIONAL_REVIEW_CONTEXT}}\n{{DESIGN_CONTEXT}}';
    const context: ReviewContext = {
      diff: 'd', plan: 'p', taskPacket: 't', designContext: null,
      metadata: { branch: 'b', files: ['src/components/Button.tsx'], hasUiChanges: false },
      blastRadius: 'normal',
    };
    const out = reviewEngineTestUtils.fillReviewPromptTemplate(template, context, false);
    assert.ok(!out.includes('HIGH BLAST RADIUS'));
    assert.ok(!out.includes('tests/journeys/run-journeys.sh happy-path'));
  });

  it('treats missing blastRadius as normal', () => {
    const template = 'Preamble\n{{HIGH_BLAST_RADIUS_GUIDANCE}}\nAfter\n{{DIFF}}\n{{TASK_REQUIREMENTS}}\n{{ADDITIONAL_REVIEW_CONTEXT}}\n{{DESIGN_CONTEXT}}';
    const context: ReviewContext = {
      diff: 'd', plan: 'p', taskPacket: 't', designContext: null,
      metadata: { branch: 'b', files: ['docs/foo.md'], hasUiChanges: false },
    };
    const out = reviewEngineTestUtils.fillReviewPromptTemplate(template, context, false);
    assert.ok(!out.includes('HIGH BLAST RADIUS'));
  });

  it('both prompt templates still render for a normal review', () => {
    const normalTemplate = reviewEngineTestUtils.loadPersonaPromptTemplate('general', 'normal');
    const scopedTemplate = reviewEngineTestUtils.loadPersonaPromptTemplate('general', 'survival');
    const context: ReviewContext = {
      diff: 'd', plan: 'p', taskPacket: 't', designContext: null,
      metadata: { branch: 'b', files: ['docs/foo.md'], hasUiChanges: false },
      blastRadius: 'normal',
    };
    const normalOut = reviewEngineTestUtils.fillReviewPromptTemplate(normalTemplate, context, true);
    const scopedOut = reviewEngineTestUtils.fillReviewPromptTemplate(scopedTemplate, context, true);
    // Sanity: slots were filled (no literal placeholders remain for defined slots).
    assert.ok(!normalOut.includes('{{HIGH_BLAST_RADIUS_GUIDANCE}}'));
    assert.ok(!scopedOut.includes('{{HIGH_BLAST_RADIUS_GUIDANCE}}'));
    assert.ok(!normalOut.includes('HIGH BLAST RADIUS'));
    assert.ok(!scopedOut.includes('HIGH BLAST RADIUS'));
  });

  it('guidance constant mentions all three HOK-3212 incident bullets', () => {
    assert.match(HIGH_BLAST_RADIUS_GUIDANCE, /Fixture provenance/);
    assert.match(HIGH_BLAST_RADIUS_GUIDANCE, /Journey check/);
    assert.match(HIGH_BLAST_RADIUS_GUIDANCE, /Latch check/);
  });
});

// HOK-3448: the review engine accepts a validated ReportFindings tool report
// and rejects text-only completion decisions.
describe('review-engine tool-report contract (HOK-3448)', () => {
  afterEach(() => {
    reviewEngineTestUtils.resetDeps();
  });

  function makeReport(overrides: Partial<ReviewToolReport> = {}): ReviewToolReport {
    return {
      source: 'claude-cli:ReportFindings',
      sessionId: 's1',
      toolUseId: 't1',
      findings: [
        {
          file: 'src/app.ts',
          line: 10,
          severity: 'warning',
          category: 'logic',
          short_summary: 'short',
          summary: 'summary',
          failure_scenario: 'fs',
          verdict: 'CONFIRMED',
        },
      ],
      ...overrides,
    };
  }

  function runWithReports(reports: Array<{ text: string; report?: ReviewToolReport; error?: string }>) {
    let index = 0;
    reviewEngineTestUtils.setBuildCliReviewAdapter((provider, model) => ({
      kind: provider === 'codex' ? 'codex-cli' : 'claude-cli',
      model,
      limits: {},
      countTokens: () => 0,
      preflight: () => undefined,
      invoke: async () => {
        const r = reports[index++] ?? { text: '{"verdict":"ready","codeReviewFindings":[]}' };
        return {
          text: r.text,
          reportedModel: 'claude-sonnet-5',
          ...(r.report ? { structuredReport: r.report } : {}),
          ...(r.error ? { structuredReportError: r.error } : {}),
        };
      },
      parseResult: () => ({ text: '', reportedModel: 'unverified' }),
    }));
    return { calls: () => index };
  }

  async function runReviewWithToolReport(report: ReviewToolReport, text = 'verdict is ready') {
    const { calls } = runWithReports([{ text, report }]);
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-tool-report-'));
    try {
      const { runReview } = await import('./review-engine.ts');
      const result = await runReview(makeReviewContext(), repoDir, {
        model: 'claude-sonnet-5',
      });
      return { result, calls: calls() };
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  }

  // protects: REQ-F1 — a ready tool report yields one invocation, the same
  // finding, and source evidence in metadata.
  it('accepts a ready tool report as the review contract', async () => {
    const { result, calls } = await runReviewWithToolReport(makeReport());
    assert.equal(calls, 1);
    assert.equal(result.verdict, 'ready');
    assert.equal(result.codeReviewFindings.length, 1);
    const f = result.codeReviewFindings[0];
    assert.equal(f.severity, 'warning');
    assert.equal(f.location, 'src/app.ts:10');
    assert.equal(f.category, 'logic');
    assert.equal(f.description, 'short\n\nsummary\n\nfs');
    assert.equal(f.evidence, 'verification: CONFIRMED');
    assert.equal(result.substantiveAnalysisIdentity?.pinned, true);
    assert.equal(result.substantiveAnalysisIdentity?.resolvedModel, 'claude-sonnet-5');
    assert.equal(result.metadata?.reportSource?.source, 'claude-cli:ReportFindings');
    assert.equal(result.metadata?.reportSource?.toolUseId, 't1');
  });

  // protects: REQ-F1 — the real ClaudeCliAdapter accepts the HOK-3325 verbose
  // fixture from a fake claude on PATH, with exactly one CLI invocation.
  it('replays the HOK-3325 fixture through the real adapter and fake claude', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-real-adapter-'));
    const fakeBin = join(repoDir, 'bin');
    const fakeLog = join(repoDir, 'fake-claude.log');
    mkdirSync(fakeBin, { recursive: true });

    const fakeScript = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$(date -u +%FT%TZ) $*" >> "\${FAKE_CLAUDE_LOG}"
# Read and discard the prompt that callLLM sends on stdin.
cat >/dev/null
sid=""
while (( $# > 0 )); do
  case "$1" in
    --session-id) sid="$2"; shift 2 ;;
    *) shift ;;
  esac
done
fixture="\${FAKE_CLAUDE_FIXTURE}"
if [[ -n "$sid" ]]; then
  sed "s/01367a57-7b0a-439d-83a9-bc35579a7a33/$sid/g" "$fixture"
else
  cat "$fixture"
fi
exit 0
`;
    writeFileSync(join(fakeBin, 'claude'), fakeScript, { mode: 0o755 });

    const originalPath = process.env.PATH;
    reviewEngineTestUtils.resetDeps();
    reviewEngineTestUtils.setResolveReviewAgent(() => ({ ok: true, agent: 'claude' }));

    try {
      process.env.PATH = `${fakeBin}:${originalPath}`;
      process.env.FAKE_CLAUDE_FIXTURE = HOK3325_FIXTURE;
      process.env.FAKE_CLAUDE_LOG = fakeLog;

      const { runReview } = await import('./review-engine.ts');
      const result = await runReview(makeReviewContext(), repoDir, {
        model: 'claude-sonnet-5',
      });

      assert.equal(result.verdict, 'ready');
      assert.equal(result.codeReviewFindings.length, 3);
      assert.equal(result.codeReviewFindings.filter((f) => f.severity === 'warning').length, 3);
      assert.equal(result.codeReviewFindings.filter((f) => f.severity === 'blocker').length, 0);
      assert.equal(result.substantiveAnalysisIdentity?.pinned, true);
      assert.equal(result.substantiveAnalysisIdentity?.resolvedModel, 'claude-sonnet-5');
      assert.equal(result.metadata?.reportSource?.source, 'claude-cli:ReportFindings');
      assert.equal(result.metadata?.reportSource?.toolUseId, 'toolu_01HOK3325');

      const logLines = readFileSync(fakeLog, 'utf8').trim().split('\n');
      assert.equal(logLines.length, 1, 'expected exactly one claude CLI invocation');
    } finally {
      process.env.PATH = originalPath;
      delete process.env.FAKE_CLAUDE_FIXTURE;
      delete process.env.FAKE_CLAUDE_LOG;
      reviewEngineTestUtils.resetDeps();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // protects: HOK-3769 replay — the review tool's env has no
  // CLAUDE_CODE_OAUTH_TOKEN and the host no stored login. There is no
  // preflight round trip: the one real call fails, its own text is kept, and
  // the typed category is terminal for the failure policy.
  it('types a not-logged-in Claude CLI as review-cli-auth-failure from one call', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-not-logged-in-'));
    const fakeBin = join(repoDir, 'bin');
    const fakeLog = join(repoDir, 'fake-claude.log');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'claude'), `#!/usr/bin/env bash
cat >/dev/null
printf '%s\\n' "token=\${CLAUDE_CODE_OAUTH_TOKEN:-absent} $*" >> "\${FAKE_CLAUDE_LOG}"
printf '%s\\n' '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}'
exit 1
`, { mode: 0o755 });

    const originalPath = process.env.PATH;
    const originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    reviewEngineTestUtils.resetDeps();
    reviewEngineTestUtils.setResolveReviewAgent(() => ({ ok: true, agent: 'claude' }));
    try {
      process.env.PATH = `${fakeBin}:${originalPath}`;
      process.env.FAKE_CLAUDE_LOG = fakeLog;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

      const { runReview } = await import('./review-engine.ts');
      const result = await runReview(makeReviewContext(), repoDir, { model: 'claude-sonnet-5' });

      assert.equal(result.verdict, 'error');
      assert.equal(result.failureCategory, 'review-cli-auth-failure');
      assert.match(result.reviewToolError ?? '', /Not logged in · Please run \/login/);
      const decision = classifyFailure({ stage: 'review', failureKind: result.failureCategory, detail: result.reviewToolError });
      assert.equal(decision.class, 'terminal');
      const calls = readFileSync(fakeLog, 'utf8').trim().split('\n');
      assert.equal(calls.length, 1, 'expected the real call only, no preflight round trip');
      assert.match(calls[0], /^token=absent /);
    } finally {
      process.env.PATH = originalPath;
      if (originalToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = originalToken;
      delete process.env.FAKE_CLAUDE_LOG;
      reviewEngineTestUtils.resetDeps();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // protects: a blocker in the tool report stays a blocker.
  it('derives not_ready from a blocker finding', async () => {
    const report = makeReport({
      findings: [{ file: 'x.ts', line: 1, severity: 'blocker', category: 'crash', summary: 'crash', failure_scenario: 'fs' }],
    });
    const { result } = await runReviewWithToolReport(report);
    assert.equal(result.verdict, 'not_ready');
    assert.equal(result.codeReviewFindings[0]?.severity, 'blocker');
  });

  // protects: a structuredReportError is fail-closed and takes one retry.
  it('retries once on a structured report error and then fails', async () => {
    const { calls } = runWithReports([
      { text: 'verdict is ready', error: 'missing severity' },
      { text: 'still no json' },
    ]);
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-tool-report-'));
    try {
      const { runReview } = await import('./review-engine.ts');
      await assert.rejects(
        runReview(makeReviewContext(), repoDir, { model: 'claude-sonnet-5' }),
        /Failed to parse JSON/,
      );
      assert.equal(calls(), 2);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // protects: a verdict mismatch between tool report and text contract is
  // fail-closed and retried.
  it('retries when the text contract disagrees with the tool report', async () => {
    const { calls } = runWithReports([
      {
        text: '{"verdict":"not_ready","codeReviewFindings":[{"severity":"blocker","location":"x.ts:1","category":"crash","description":"d"}]}',
        report: makeReport(),
      },
      { text: 'still no json' },
    ]);
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-tool-report-'));
    try {
      const { runReview } = await import('./review-engine.ts');
      await assert.rejects(
        runReview(makeReviewContext(), repoDir, { model: 'claude-sonnet-5' }),
        /Failed to parse JSON/,
      );
      assert.equal(calls(), 2);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // protects: when tool report and text contract agree, the richer text
  // contract is used.
  it('uses the text contract when it matches the tool report verdict', async () => {
    const { calls } = runWithReports([
      {
        text: '{"verdict":"ready","codeReviewFindings":[{"severity":"warning","location":"src/app.ts:10","category":"logic","description":"short\\n\\nsummary\\n\\nfs","evidence":"verification: CONFIRMED"}]}',
        report: makeReport(),
      },
    ]);
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-tool-report-'));
    try {
      const { runReview } = await import('./review-engine.ts');
      const result = await runReview(makeReviewContext(), repoDir, { model: 'claude-sonnet-5' });
      assert.equal(calls(), 1);
      assert.equal(result.verdict, 'ready');
      assert.equal(result.codeReviewFindings[0]?.evidence, 'verification: CONFIRMED');
      assert.equal(result.metadata?.reportSource?.source, 'claude-cli:ReportFindings');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // protects: ordinary JSON-text reviews keep working without a tool report.
  it('parses ordinary JSON text when no tool report is present', async () => {
    const { calls } = runWithReports([{ text: '{"verdict":"ready","codeReviewFindings":[]}' }]);
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-tool-report-'));
    try {
      const { runReview } = await import('./review-engine.ts');
      const result = await runReview(makeReviewContext(), repoDir, { model: 'claude-sonnet-5' });
      assert.equal(calls(), 1);
      assert.equal(result.verdict, 'ready');
      assert.equal(result.metadata?.reportSource, undefined);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  // protects: prose-only output gets the existing single retry and then fails.
  it('retries once on prose-only output and then fails', async () => {
    const { calls } = runWithReports([
      { text: 'Here is my review verdict: ready' },
      { text: 'Here is my review verdict: ready' },
    ]);
    const repoDir = mkdtempSync(join(tmpdir(), 'review-engine-tool-report-'));
    try {
      const { runReview } = await import('./review-engine.ts');
      await assert.rejects(
        runReview(makeReviewContext(), repoDir, { model: 'claude-sonnet-5' }),
      );
      assert.equal(calls(), 2);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('reviewContractFromToolReport dismissals', () => {
  const blocker = {
    file: 'a.ts', line: 3, severity: 'blocker' as const, category: 'logic',
    summary: 'possible regression', failure_scenario: 'x breaks y',
  };

  it('a justified dismissal stops a blocker counting toward the verdict', () => {
    const contract = reviewContractFromToolReport({
      findings: [{ ...blocker, dismissed: true, dismissalJustification: 'disproved by the test run' }],
    } as Parameters<typeof reviewContractFromToolReport>[0]);
    assert.equal(contract.verdict, 'ready');
    assert.equal(contract.codeReviewFindings[0].dismissed, true);
  });

  it('a dismissal without a justification still blocks', () => {
    const contract = reviewContractFromToolReport({
      findings: [{ ...blocker, dismissed: true }],
    } as Parameters<typeof reviewContractFromToolReport>[0]);
    assert.equal(contract.verdict, 'not_ready');
  });
});


describe('worked review prompt examples', () => {
  for (const persona of ['general', 'general-scoped', 'correctness', 'security', 'performance', 'design']) {
    it(`validates every complete ${persona} response against its declared input`, () => {
      const mode = persona === 'general-scoped' ? 'survival' : 'normal';
      const template = loadPromptResourceSync({
        kind: 'prompt', role: 'reviewer', persona: persona === 'general-scoped' ? 'general' : persona,
        operatingMode: mode,
      }).content;
      assert.ok(template);
      const context = { metadata: { branch: 'task', files: [], hasUiChanges: true }, designContext: null } as unknown as ReviewContext;
      const statuses = new Set<string>();
      let checked = 0;
      for (const match of template.matchAll(/(?:<!-- review-example: ([^\n]+) -->\s*)?```json\n([\s\S]*?)\n```/g)) {
        if (!match[2].includes('"codeReviewFindings"')) continue;
        assert.ok(match[1], 'every full response declares its prior blocker IDs');
        const prior = match[1] === 'first-review' ? [] : match[1].split(',').map(id => ({ id, description: id }));
        const parsed = parseNativeReviewResponse(match[2], context, mode);
        assert.ok(Array.isArray(parsed.blockerAccounts));
        const shouldBlock = [...parsed.codeReviewFindings, ...parsed.uiFindings ?? []].some(isBlockingFinding)
          || parsed.blockerAccounts.some(account => account.status === 'open');
        assert.equal(parsed.verdict, shouldBlock ? 'not_ready' : 'ready');
        parsed.blockerAccounts.forEach(account => statuses.add(account.status));
        const validated = validateReviewContract(parsed, prior);
        assert.equal(validated.verdict, parsed.verdict, validated.reviewToolError);
        assert.equal(validated.failureCategory, undefined, validated.reviewToolError);
        checked += 1;
      }
      if (persona === 'general') {
        assert.ok(checked >= 8);
        assert.deepEqual([...statuses].sort(), ['fixed', 'open', 'withdrawn']);
      } else {
        assert.ok(checked >= (persona === 'general-scoped' ? 1 : 3));
      }
    });
  }
});
