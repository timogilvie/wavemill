/**
 * Table-driven acceptance test for HOK-3176: every failure string the mill
 * actually hit in the month before the change, and the class the policy
 * must assign it.
 *
 * Sources: `.wavemill/incidents/*.evidence.jsonl` and the mill/tend logs
 * (2026-09-09 → 2026-10-09), stage-result notes / `challengeAborted`
 * reasons from that window, the incident-replay fixtures, and the strings
 * quoted in HOK-3129, HOK-3155, HOK-3163, HOK-3169, HOK-3170 and #1601. A
 * new string belongs here before (or instead of) a new classifier branch.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseAbortFailureKind } from './arm-failure-taxonomy.ts';
import { classifyFailure, type FailureClass, type FailureEvidence, type FailureStage } from './failure-policy.ts';

interface Fixture {
  name: string;
  evidence: FailureEvidence;
  expectedClass: FailureClass;
  expectedKind?: string;
}

const HISTORICAL_FIXTURES: Fixture[] = [
  {
    name: 'HOK-3517: Codex retirement chooser is a retryable harness failure',
    evidence: { stage: 'review', failureKind: 'codex-model-retirement', detail: 'Interrupted: review agent settled without a result (codex-model-retirement)' },
    expectedClass: 'retryable',
    expectedKind: 'codex-model-retirement',
  },
  {
    name: 'HOK-3548: Claude Code environment key prompt',
    evidence: { stage: 'coding', detail: 'Detected a custom API key in your environment. Do you want to use this API key?' },
    expectedClass: 'terminal',
    expectedKind: 'claude-auth-environment-error',
  },
  {
    name: 'HOK-3548: Claude Code empty API balance',
    evidence: { stage: 'coding', detail: 'Credit balance too low' },
    expectedClass: 'terminal',
    expectedKind: 'claude-auth-environment-error',
  },
  // ── Native stage hook details (monitor `Native <stage> failed (...)`) ──
  {
    name: 'provider context overflow (400 maximum context length)',
    evidence: { stage: 'coding', detail: "Native coding failed: 400 This endpoint's maximum context length is 131072 tokens. However, you requested about 131182 tokens", challengeArm: true },
    expectedClass: 'terminal',
    expectedKind: 'context-window-exceeded',
  },
  {
    name: 'pre-flight context overflow',
    evidence: { stage: 'coding', detail: 'Native coding pre-flight rejected the launch: estimated prompt is ~98414 input tokens plus 32768 reserved output tokens = 131182, which exceeds the 131072-token context window of moonshotai/kimi-k2 (openrouter, limit from registry). The provider would reject this request (context_length_exceeded).' },
    expectedClass: 'terminal',
    expectedKind: 'context-window-exceeded',
  },
  {
    name: 'HOK-3249: review input still over the reviewer context window after budgeting',
    evidence: { stage: 'review', failureKind: 'native-context-window-exceeded', detail: 'Prompt exceeds codex 1048576-char input cap (actual_chars=1160000)' },
    expectedClass: 'terminal',
    expectedKind: 'native-context-window-exceeded',
  },
  {
    name: 'invalid model id',
    evidence: { stage: 'coding', detail: 'Native coding failed: 400 qwen-2.5-coder-32b is not a valid model ID' },
    expectedClass: 'terminal',
    expectedKind: 'provider-config-error',
  },
  {
    name: 'no tool-use endpoint',
    evidence: { stage: 'coding', detail: 'Native coding failed: 404 No endpoints found that support tool use' },
    expectedClass: 'terminal',
    expectedKind: 'tool-use-unsupported',
  },
  {
    name: 'HOK-3155: 402 can-only-afford',
    evidence: { stage: 'coding', detail: 'Native coding failed: HTTP 402 Payment Required: This request requires more credits, or fewer max_tokens. You requested up to 32768 tokens, but can only afford 1123.' },
    expectedClass: 'retryable',
    expectedKind: 'provider-credit-exhausted',
  },
  {
    name: 'HOK-3155: 402 exceed-your-available-credits',
    evidence: { stage: 'coding', detail: 'Native coding failed: HTTP 402 This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.' },
    expectedClass: 'retryable',
    expectedKind: 'provider-credit-exhausted',
  },
  {
    name: 'empty model turns',
    evidence: { stage: 'coding', detail: 'Native coding failed: empty-model-turn: model returned reasoning-only or otherwise empty assistant turns after a continuation prompt' },
    expectedClass: 'retryable',
    expectedKind: 'empty-model-turn',
  },
  {
    name: 'context compacted to the floor',
    evidence: { stage: 'coding', detail: 'Native coding failed: context-exhausted: compacted native coding context to the floor and still exceeded the model context window' },
    expectedClass: 'retryable',
    expectedKind: 'context-exhausted',
  },
  {
    name: 'provider finish_reason error',
    evidence: { stage: 'coding', detail: 'Native coding failed: Provider finish_reason: error', challengeArm: true },
    expectedClass: 'retryable',
    expectedKind: 'provider-transient-error',
  },
  {
    name: 'rate limit 429',
    evidence: { stage: 'review', detail: 'Native review failed: 429 Too Many Requests: rate limit exceeded' },
    expectedClass: 'retryable',
    expectedKind: 'provider-transient-error',
  },
  // HOK-3509: GitHub-shaped rate-limit text classifies as github-rate-limited,
  // not as a provider rate limit. The failure stays retryable; attribution is
  // unattributed because the failure is an external dependency.
  {
    name: 'HOK-3509: GitHub GraphQL rate limit',
    evidence: { stage: 'tend', detail: 'gh: GraphQL: API rate limit exceeded for user ID 12345 (createCommit)' },
    expectedClass: 'retryable',
    expectedKind: 'github-rate-limited',
  },
  {
    name: 'HOK-3509: GitHub secondary rate limit via gh',
    evidence: { stage: 'tend', detail: 'gh: HTTP 403: secondary rate limit; x-ratelimit-remaining: 0' },
    expectedClass: 'retryable',
    expectedKind: 'github-rate-limited',
  },
  {
    name: 'HOK-3509: provider 429 is unchanged (not GitHub-shaped)',
    evidence: { stage: 'coding', detail: 'Native coding failed: 429 Too Many Requests from provider' },
    expectedClass: 'retryable',
    expectedKind: 'provider-transient-error',
  },
  {
    name: 'native-provider-error with typed handoff (40× in the mill log)',
    evidence: { stage: 'coding', detail: 'Native coding failed: provider returned an error', handoffReason: 'provider_error', challengeArm: true },
    expectedClass: 'retryable',
    expectedKind: 'native-provider-error',
  },
  {
    name: 'native-unclassified planning arm (4× in the mill log)',
    evidence: { stage: 'planning', detail: 'Native planning failed: stage exited unexpectedly', challengeArm: true },
    expectedClass: 'retryable',
    expectedKind: 'native-unclassified',
  },
  {
    name: 'typed completion-protocol handoff',
    evidence: { stage: 'coding', detail: 'Native coding failed: Provider finish_reason: error', handoffReason: 'no_completion_artifact' },
    expectedClass: 'retryable',
    expectedKind: 'completion-protocol',
  },
  // ── HOK-3129 signatures ──
  {
    name: 'HOK-3129: coding agent exited without a result',
    evidence: { stage: 'coding', detail: 'Interrupted: coding agent exited without recording a result - durable commits preserved at 1a2b3c4', exitEvidence: { ownTurnEnded: false } },
    expectedClass: 'retryable',
    expectedKind: 'coding-exited-without-result',
  },
  {
    name: 'coding interruption whose SHA contains 5xx-looking digits',
    evidence: { stage: 'coding', detail: 'Interrupted: coding agent exited without recording a result - durable commits preserved at 0c564d2', exitEvidence: { ownTurnEnded: false } },
    expectedClass: 'retryable',
    expectedKind: 'coding-exited-without-result',
  },
  {
    name: 'HOK-3386: generalised stage-agent disposition settled-without-result wording classifies the same as the legacy coding_stage_mark_interrupted string',
    evidence: { stage: 'coding', detail: 'Interrupted: coding agent settled without a result (agent-stalled)', exitEvidence: { ownTurnEnded: false } },
    expectedClass: 'retryable',
    expectedKind: 'coding-exited-without-result',
  },
  {
    name: 'HOK-3382: recovery controller settled a hung harness tool',
    evidence: { stage: 'coding', detail: 'Interrupted: coding agent settled without a result (harness-hung)', exitEvidence: { harnessHold: { toolName: 'unknown', toolCallId: 'unknown', startedAt: '2026-01-01T00:00:00Z' } } },
    expectedClass: 'retryable',
    expectedKind: 'coding-exited-without-result',
  },
  // HOK-3531: voluntary-stop wording and its attribution matrix. The stamp
  // emits this detail only when the coding agent ended its own turn alive
  // with no completion marker and no blocked-completion note — a distinct
  // kind (`coding-stopped-incomplete`) that, with executed-model evidence,
  // becomes model-attributed reliability signal.
  {
    name: 'HOK-3531: voluntary stop with executed-model evidence is model-attributed',
    evidence: {
      stage: 'coding',
      detail: 'Interrupted: coding agent agent-idle-after-launch',
      exitEvidence: { ownTurnEnded: true },
      executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
    },
    expectedClass: 'retryable',
    expectedKind: 'coding-stopped-incomplete',
  },
  {
    name: 'HOK-3531: voluntary stop without executed-model evidence stays unattributed',
    evidence: {
      stage: 'coding',
      detail: 'Interrupted: coding agent agent-idle-after-launch',
      exitEvidence: { ownTurnEnded: true },
    },
    expectedClass: 'retryable',
    expectedKind: 'coding-stopped-incomplete',
  },
  {
    name: 'HOK-3129: review produced no findings',
    evidence: { stage: 'review', detail: 'Native review flow failed after 0 findings' },
    expectedClass: 'retryable',
    expectedKind: 'review-no-output',
  },
  {
    name: 'HOK-3129: review no output with typed credit cause',
    evidence: { stage: 'review', detail: 'Native review flow failed after 0 findings [typed envelope cause: provider-credit-exhausted]' },
    expectedClass: 'retryable',
    expectedKind: 'review-no-output',
  },
  {
    // HOK-3362: the pre-HOK-3362 planning notes collapse into the one budget kind.
    name: 'HOK-3129: planning turn limit',
    evidence: { stage: 'planning', detail: 'Native planning rejected before approval: turn_limit' },
    expectedClass: 'retryable',
    expectedKind: 'native-stage-timeout',
  },
  // ── HOK-3362 ──
  {
    name: 'HOK-3362: budget-stop detail is the one budget kind, never a provider timeout',
    evidence: {
      stage: 'coding',
      detail: 'native-stage-timeout: native coding exhausted its wall-clock budget (3600s of 3600s) after 145 turn(s), 230 tool call(s)',
    },
    expectedClass: 'retryable',
    expectedKind: 'native-stage-timeout',
  },
  {
    name: 'HOK-3362: typed budget_exhausted handoff wins over the abort text',
    evidence: { stage: 'coding', detail: 'Request was aborted', handoffReason: 'budget_exhausted' },
    expectedClass: 'retryable',
    expectedKind: 'native-stage-timeout',
  },
  {
    name: 'HOK-3362: genuine upstream 5xx before the budget stays a provider failure',
    evidence: { stage: 'coding', detail: '502 Bad Gateway: upstream server error', handoffReason: 'provider_error' },
    expectedClass: 'retryable',
    expectedKind: 'provider-transient-error',
  },
  {
    name: 'HOK-3129: planning artifact rejected',
    evidence: { stage: 'planning', detail: 'Native planning final artifact rejected: missing_plan_sections' },
    expectedClass: 'retryable',
    expectedKind: 'planning-artifact-invalid:missing_plan_sections',
  },
  // ── HOK-3163 / HOK-3169 ──
  {
    name: 'HOK-3163: content-filtered Responses turn',
    evidence: { stage: 'coding', detail: 'Response incomplete: content_filter' },
    expectedClass: 'retryable',
    expectedKind: 'provider-response-incomplete',
  },
  {
    name: 'HOK-3169: malformed native review (typed category)',
    evidence: { stage: 'review', failureKind: 'native-review-malformed-response', detail: 'Native review returned a malformed final response: Unexpected token < in JSON at position 0' },
    expectedClass: 'retryable',
    expectedKind: 'native-review-malformed-response',
  },
  {
    name: 'HOK-3169: Ready refused on malformed review (non-challenge)',
    evidence: { stage: 'ready', failureKind: 'review-malformed-response', detail: 'Ready launch refused for PR #1601: review verdict does not pass the readiness gate; failureCategory=native-review-malformed-response' },
    expectedClass: 'retryable',
  },
  {
    name: 'HOK-3154: Ready refused on a genuine not_ready verdict (challenge arm)',
    evidence: { stage: 'ready', failureKind: 'review-not-ready', detail: 'Ready launch refused for PR #1544: review verdict does not pass the readiness gate (terminal until the review artifact changes); verdict=not_ready, blockers=7', challengeArm: true },
    expectedClass: 'terminal',
  },
  // ── HOK-3247: requested reviewer cannot run the review analysis ──
  {
    name: 'HOK-3247: routed reviewer unlaunchable (typed category)',
    evidence: { stage: 'review', failureKind: 'review-model-unlaunchable', detail: 'review-model-unlaunchable: model=gpt-5.6-terra agent=codex reason=codex-chatgpt-ineligible: [agent-resolution] model=gpt-5.6-terra phase=review surface=codex-chatgpt reason=codex-chatgpt-ineligible' },
    expectedClass: 'retryable',
    expectedKind: 'review-model-unlaunchable',
  },
  {
    name: 'HOK-3247: review-infra-recovery exhausted on an unlaunchable reviewer (untyped)',
    evidence: { stage: 'review', detail: 'Review infrastructure recovery exhausted after 3 attempt(s) for PR #1700 (category=review-model-unlaunchable); the routed reviewer model cannot run the review analysis (see reviewToolError for the model and resolver reason), so certify or reroute the reviewer, then manual re-review required' },
    expectedClass: 'retryable',
  },
  {
    name: 'HOK-3247: challenge-pinned reviewer unlaunchable retires as identity mismatch',
    evidence: { stage: 'ready', failureKind: 'review-identity-mismatch', detail: 'Ready launch refused for PR #1700: review verdict does not pass the readiness gate; failureCategory=review-model-unlaunchable', challengeArm: true },
    expectedClass: 'terminal',
  },
  // ── HOK-3170: deterministic CI failure ──
  {
    name: 'HOK-3170: preflight seam guard failure in CI',
    evidence: { stage: 'ready', ciCategory: 'deterministic-local', detail: 'not ok 3 - check-install-paths: tools must resolve through install-paths.ts' },
    expectedClass: 'code-failure',
  },
  {
    name: 'HOK-3170: TAP failure without CI category',
    evidence: { stage: 'ready', detail: 'shell (2/3)\nnot ok 3 - check-common-guards\n# 41 passed, 1 failed' },
    expectedClass: 'code-failure',
  },
  // ── #1601 and tend ──
  {
    name: '#1601: dropped connection during tend push',
    evidence: { stage: 'tend', detail: "error: RPC failed; curl 56 Recv failure: Connection reset by peer\nfatal: unable to access 'https://github.com/timogilvie/wavemill.git/': Recv failure: Connection reset by peer" },
    expectedClass: 'retryable',
  },
  {
    name: 'tend rebase conflict',
    evidence: { stage: 'tend', detail: 'Auto-merging shared/lib/x.ts\nCONFLICT (content): Merge conflict in shared/lib/x.ts\nerror: could not apply 1a2b3c4... HOK-1: change\nhint: Resolve all conflicts manually' },
    expectedClass: 'code-failure',
  },
  {
    // CI run 43936781766: the abbreviated SHA's leading "502" matched the
    // HTTP-status transient override, so the conflict retried as transient.
    name: 'tend rebase conflict whose commit SHA starts with 502',
    evidence: { stage: 'tend', detail: 'CONFLICT (content): Merge conflict in generated.txt\nerror: could not apply 502f14d... JRN-4: regenerate generated.txt' },
    expectedClass: 'code-failure',
  },
  {
    name: 'tend rebase conflict whose commit SHA starts with 504',
    evidence: { stage: 'tend', failureKind: 'rebase-conflict', detail: 'error: could not apply 504abcd... HOK-1: change' },
    expectedClass: 'code-failure',
  },
  {
    name: 'tend push hit an HTTP 503',
    evidence: { stage: 'tend', failureKind: 'rebase-conflict', detail: 'error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503' },
    expectedClass: 'retryable',
  },
  {
    name: 'tend force-with-lease rejected (someone pushed)',
    evidence: { stage: 'tend', detail: ' ! [rejected]        HEAD -> task/x (stale info)\nerror: failed to push some refs' },
    expectedClass: 'retryable',
  },
  {
    name: 'ready watchdog auto-update push failed',
    evidence: { stage: 'ready', detail: "Auto-update exhausted after 3 attempts: Command failed: git push origin 'task/self-review-iteration-can-revert-unrelated-merged-work'" },
    expectedClass: 'retryable',
  },
  {
    name: 'PR create failed: no commits between base and head',
    evidence: { stage: 'review', detail: 'pull request create failed: GraphQL: No commits between auto/integration and task/self-review-diffs-against-the-stale-local-base' },
    expectedClass: 'retryable',
  },
  // ── Eval / router / tooling ──
  {
    name: 'eval result JSON parse failure',
    evidence: { stage: 'eval', detail: 'Post-completion eval: failed (workflow unaffected) — Unexpected non-whitespace character after JSON at position 12 (line 1 column 13)' },
    expectedClass: 'retryable',
  },
  {
    name: 'eval not persisted',
    evidence: { stage: 'eval', detail: 'kind=eval status=failed reason=eval_not_persisted resultMissing=false' },
    expectedClass: 'retryable',
  },
  {
    name: 'router LLM fallback deadline',
    evidence: { stage: 'planning', detail: 'reason=inference_unavailable diagnostic=LLM fallback deadline exhausted before claude-fable-5 failureCount=3' },
    expectedClass: 'retryable',
  },
  {
    name: 'module export missing at tool startup',
    evidence: { stage: 'coding', detail: "SyntaxError: The requested module '@hokusai/core' does not provide an export named 'deriveTaskDescriptor'" },
    expectedClass: 'retryable',
  },
  {
    name: 'Hokusai router HTTP 500',
    evidence: { stage: 'planning', detail: '[hokusai-router] Hokusai routing failed (server_error): HTTP 500' },
    expectedClass: 'retryable',
  },
  // ── Typed kinds that keep parking ──
  {
    name: 'policy denial',
    evidence: { stage: 'coding', failureKind: 'policy-denied', detail: 'network policy denied fetch to example.com' },
    expectedClass: 'terminal',
  },
  {
    name: 'operator cancel',
    evidence: { stage: 'coding', failureKind: 'cancelled' },
    expectedClass: 'terminal',
  },
  // ── HOK-3313: exec-level launcher signatures the deleted monitor branches
  //    used to classify by scraping pane text (exit 127, bare `--model`,
  //    native probe failure). After HOK-3313 these are observed through the
  //    stage result + hook pipeline and classified by the single policy, so
  //    they must land as retryable instead of parking the task.
  {
    name: 'HOK-3313: Agent exited (127) in pane tail',
    evidence: { stage: 'coding', detail: 'Native OpenRouter coding launcher\nError: native agent native-openrouter does not support interactive phase coding\nAgent exited (127)' },
    expectedClass: 'retryable',
  },
  {
    name: 'HOK-3313: bare --model shell invocation ("command not found: --model")',
    evidence: { stage: 'planning', detail: 'Native OpenRouter planning launcher\n --model qwen-3-coder\nzsh: command not found: --model\nAgent exited (127)' },
    expectedClass: 'retryable',
  },
  {
    name: 'HOK-3313: native launch probe rejected',
    evidence: { stage: 'coding', detail: 'native launch probe failed: not eligible for coding' },
    expectedClass: 'retryable',
  },
  {
    name: 'HOK-3313: SIGTERM mid-run with OpenRouter in pane tail (incident replay)',
    evidence: { stage: 'coding', detail: 'Agent exited (143) after OpenRouter credits review (SIGTERM)' },
    expectedClass: 'retryable',
  },
  // ── HOK-3370: stage-head publication seam failures ──
  {
    name: 'HOK-3370: publication refused on genuine remote divergence (conflict-shaped)',
    evidence: { stage: 'coding', detail: 'Stage head publication failed: origin/task/x is at 396ecf4e which is neither an ancestor nor a descendant of local head 4ea98a06; refusing to overwrite the remote branch (merge conflict-shaped divergence)' },
    expectedClass: 'code-failure',
  },
  {
    name: 'HOK-3370: publication push transport failure stays retryable',
    evidence: { stage: 'coding', detail: 'Stage head publication failed: push of task/x to origin failed: fatal: unable to access remote (connection reset)' },
    expectedClass: 'retryable',
  },
  // ── HOK-3492: one task spend limit ──
  {
    name: 'HOK-3492: native session crosses the remaining task budget (cost fact) — terminal, not a stage retry',
    evidence: {
      stage: 'coding',
      failureKind: 'native-stage-timeout',
      handoffReason: 'budget_exhausted',
      budgetExhausted: { kind: 'cost' },
      detail: 'native-stage-timeout: native coding exhausted its cost budget ($25.00 of $25.00); 40 turn(s), 120 tool call(s)',
      challengeArm: true,
    },
    expectedClass: 'terminal',
    expectedKind: 'native-stage-timeout',
  },
  {
    name: 'HOK-3492: a model-time budget stop is still a bounded retry, not a task-budget terminal',
    evidence: {
      stage: 'coding',
      failureKind: 'native-stage-timeout',
      handoffReason: 'budget_exhausted',
      budgetExhausted: { kind: 'model_time' },
      detail: 'native-stage-timeout: native coding exhausted its model time budget (3600s of 3600s)',
    },
    expectedClass: 'retryable',
    expectedKind: 'native-stage-timeout',
  },
  // ── HOK-3512: a refused saved route (HOK-3500 incident, 2026-11-17) ──
  {
    name: 'HOK-3512: the saved coding route fails launch validation — terminal, never a wakeless wait',
    evidence: {
      stage: 'coding',
      failureKind: 'recovery_contract_unavailable',
      detail: 'agent_unsupported_for_model: Recovery contract for model kimi-k2.7-code is unavailable: current resolver supports agent native-openrouter, not persisted agent claude.',
    },
    expectedClass: 'terminal',
    expectedKind: 'recovery_contract_unavailable',
  },
];

/** Recorded `challengeAborted` reasons from the window, parsed the way the resolver does. */
const ABORT_REASON_FIXTURES: Array<{ abortReason: string; challengeArm: boolean; expectedClass: FailureClass }> = [
  { abortReason: 'terminal_stage_failure:coding-exited-without-result', challengeArm: true, expectedClass: 'retryable' },
  { abortReason: 'terminal_stage_failure:provider-credit-exhausted', challengeArm: true, expectedClass: 'retryable' },
  { abortReason: 'terminal_launch_failure:native-provider-error', challengeArm: true, expectedClass: 'retryable' },
  { abortReason: 'retry_exhausted:native-review-timeout', challengeArm: true, expectedClass: 'retryable' },
  { abortReason: 'invalid_challenge:review-identity-mismatch', challengeArm: true, expectedClass: 'terminal' },
  { abortReason: 'invalid_challenge:ready-unattributed', challengeArm: true, expectedClass: 'terminal' },
  { abortReason: 'terminal_stage_failure:ready-exhausted', challengeArm: true, expectedClass: 'terminal' },
  { abortReason: 'varied_model_unresolvable', challengeArm: true, expectedClass: 'terminal' },
];

/**
 * Representative error text per incident-replay fault. Every fault used by a
 * checked-in fixture must appear here, so adding a replay fixture forces its
 * failure string into this table.
 */
const REPLAY_FAULT_DETAILS: Record<string, { evidence: FailureEvidence; expectedClass: FailureClass }> = {
  control_no_fault: { evidence: { stage: 'tend', detail: '' }, expectedClass: 'retryable' },
  agent_sigkill_mid_stage: {
    evidence: { stage: 'coding', detail: 'Interrupted: coding agent exited without recording a result - durable commits preserved at 1a2b3c4' },
    expectedClass: 'retryable',
  },
  native_harness_hang: {
    evidence: { stage: 'coding', detail: 'Interrupted: coding agent settled without a result (harness-hung)' },
    expectedClass: 'retryable',
  },
  dropped_connection_push_rebase: {
    evidence: { stage: 'tend', detail: 'fatal: the remote end hung up unexpectedly\nerror: RPC failed; curl 92 HTTP/2 stream 0 was not closed cleanly: ECONNRESET' },
    expectedClass: 'retryable',
  },
  github_head_lag: {
    evidence: { stage: 'tend', detail: 'handoff rebind refused: head does not match pushed commit (observed=1a2b3c4 pushed=5d6e7f8)' },
    expectedClass: 'retryable',
  },
  host_sleep: {
    evidence: { stage: 'coding', detail: 'monitor tick gap of 900s; agent hook stale' },
    expectedClass: 'retryable',
  },
  malformed_model_response: {
    evidence: { stage: 'review', detail: 'Native review returned a non-JSON final response' },
    expectedClass: 'retryable',
  },
  provider_402_or_429: {
    evidence: { stage: 'coding', detail: 'HTTP 402 Payment Required: insufficient credits' },
    expectedClass: 'retryable',
  },
  // HOK-3531: a coding agent that ended its own turn alive with no terminal
  // result is the one voluntary-stop fault class — the fixture mirrors the
  // HOK-3504 / HOK-3529 sessions that first exposed the misclassification.
  // HOK-3603 provenance: hand-authored cases derived from the sanitized
  // HOK-3517 incident descriptions; these are policy-boundary fixtures, not
  // raw production traces. Incidental prose must not override the recorded
  // typed kind, including when it contains merge-conflict wording.
  base_merge_failed: {
    evidence: { stage: 'ready', failureKind: 'base-merge-failed', detail: 'Mill-side base merge failed (dirty-worktree)' },
    expectedClass: 'retryable', expectedKind: 'base-merge-failed',
  },
  base_merge_failed_conflict_detail: {
    evidence: { stage: 'ready', failureKind: 'base-merge-failed', detail: 'CONFLICT (content): merge conflict in src/app.ts' },
    expectedClass: 'retryable', expectedKind: 'base-merge-failed',
  },
  remote_divergence_publication_refusal: {
    evidence: { stage: 'ready', failureKind: 'remote-divergence', detail: 'refusing to overwrite the remote branch: non-fast-forward' },
    expectedClass: 'retryable', expectedKind: 'remote-divergence',
  },
  ready_invalid_output: {
    evidence: { stage: 'ready', failureKind: 'ready-invalid-output', detail: 'Ready output invalid' },
    expectedClass: 'retryable', expectedKind: 'ready-invalid-output',
  },
  reconciliation_capsule_invalid: {
    evidence: { stage: 'ready', failureKind: 'reconciliation-capsule-invalid', detail: 'capsule invalid' },
    expectedClass: 'retryable', expectedKind: 'reconciliation-capsule-invalid',
  },
  coding_stopped_incomplete: {
    evidence: {
      stage: 'coding',
      detail: 'Interrupted: coding agent agent-idle-after-launch',
      exitEvidence: { ownTurnEnded: true },
      executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
    },
    expectedClass: 'retryable',
  },
  // HOK-3746: HOK-3688 14:38 review exit — a Codex reviewer process exited
  // (ownTurnEnded: false). The coding-only regexes used to fall through to
  // `native-unclassified`; typed exitEvidence now derives
  // `coding-exited-without-result` for any stage.
  coding_exited_without_result: {
    evidence: {
      stage: 'review',
      detail: 'Interrupted: review agent settled without a result (agent-exited)',
      exitEvidence: { sessionStarted: true, ownTurnEnded: false },
      executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
    },
    expectedClass: 'retryable', expectedKind: 'coding-exited-without-result',
  },
  // HOK-3746: HOK-3688 14:32 review stop — a Codex reviewer ended its own
  // turn without a verdict (ownTurnEnded: true). Typed exitEvidence derives
  // the review-stage voluntary-stop kind `review-no-output`.
  review_no_output: {
    evidence: {
      stage: 'review',
      detail: 'Interrupted: review agent stopped incomplete (agent-idle-after-launch)',
      exitEvidence: { sessionStarted: true, ownTurnEnded: true },
      executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
    },
    expectedClass: 'retryable', expectedKind: 'review-no-output',
  },
};

for (const fixture of HISTORICAL_FIXTURES) {
  test(`historical: ${fixture.name}`, () => {
    const decision = classifyFailure(fixture.evidence);
    assert.equal(decision.class, fixture.expectedClass, `${fixture.name}: ${decision.rationale}`);
    if (fixture.expectedKind) {
      assert.equal(decision.failureKind, fixture.expectedKind);
    }
  });
}

for (const fixture of ABORT_REASON_FIXTURES) {
  test(`abort reason: ${fixture.abortReason}`, () => {
    const failureKind = parseAbortFailureKind(fixture.abortReason);
    assert.ok(failureKind, `unparseable abort reason ${fixture.abortReason}`);
    const decision = classifyFailure({ stage: 'coding', failureKind, challengeArm: fixture.challengeArm });
    assert.equal(decision.class, fixture.expectedClass);
  });
}

test('incident-replay fixtures: every fault has a classified failure string', () => {
  const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'fixtures', 'incident-replay');
  const faults = new Set<string>();
  for (const file of readdirSync(fixtureDir).filter((name) => name.endsWith('.json'))) {
    const fixture = JSON.parse(readFileSync(join(fixtureDir, file), 'utf8')) as { fault?: string };
    if (fixture.fault) faults.add(fixture.fault);
  }
  assert.ok(faults.size > 0, 'no incident-replay fixtures found');
  for (const fault of faults) {
    const entry = REPLAY_FAULT_DETAILS[fault];
    assert.ok(entry, `incident-replay fault ${fault} has no entry in REPLAY_FAULT_DETAILS`);
    const decision = classifyFailure(entry.evidence);
    assert.equal(decision.class, entry.expectedClass, fault);
    if (entry.expectedKind) assert.equal(decision.failureKind, entry.expectedKind, fault);
  }
});

test('HOK-3382: a hung harness retries under stage-failure-coding and is never model-attributed', () => {
  const decided = classifyFailure({
    stage: 'coding',
    failureKind: 'coding-exited-without-result',
    exitEvidence: { harnessHold: { toolName: 'unknown', toolCallId: 'unknown', startedAt: '2026-01-01T00:00:00Z' } }
  });
  assert.equal(decided.class, 'retryable');
  assert.equal(decided.failureKind, 'coding-exited-without-result');
  assert.equal(decided.retryBucket, 'stage-failure-coding');
  assert.equal(decided.attribution, 'unattributed');
});

// protects: HOK-3442 — attempts 1-2 never started a Codex session
// (`sessionRef` stayed `pending:`). Before this change, `exitEvidence` never
// reached `classifyArmFault`, so a never-started attempt with execution
// evidence would have been read as model-fault like any other
// `coding-exited-without-result`. The committed fixture's
// `exitEvidence.sessionStarted: false` is the backstop: it reclassifies the
// exit as harness-fault / unattributed regardless of execution evidence.
test('HOK-3442: a never-started coding session is never model-attributed, even with execution evidence', () => {
  const fixturePath = join(
    dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'fixtures', 'incident-replay',
    'real', 'hok3442-never-started-coding', 'incident.json',
  );
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    failure: { stage: FailureStage; detail: string; exitEvidence?: { sessionStarted?: boolean | null; ownTurnEnded?: boolean } };
  };
  assert.equal(fixture.failure.exitEvidence?.sessionStarted, false, 'fixture no longer asserts a never-started session');
  const decision = classifyFailure({
    stage: fixture.failure.stage,
    detail: fixture.failure.detail,
    exitEvidence: fixture.failure.exitEvidence,
    executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
  });
  assert.equal(decision.class, 'retryable');
  assert.equal(decision.failureKind, 'coding-exited-without-result');
  assert.equal(decision.attribution, 'unattributed');
});

// protects: HOK-3531 — a coding agent that ends its own turn alive with no
// terminal result is a model-attributed voluntary stop (distinct from the
// coding-exited-without-result kind). The HOK-3504 / HOK-3529 sessions were
// hidden as unattributed harness exits before this change.
test('HOK-3531: voluntary stop with executed-model evidence is model-attributed', () => {
  const decision = classifyFailure({
    stage: 'coding',
    exitEvidence: { ownTurnEnded: true },
    executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
  });
  assert.equal(decision.class, 'retryable');
  assert.equal(decision.failureKind, 'coding-stopped-incomplete');
  assert.equal(decision.retryBucket, 'stage-failure-coding');
  assert.equal(decision.attribution, 'model');
});

test('HOK-3531: voluntary stop without executed-model evidence stays unattributed', () => {
  const decision = classifyFailure({
    stage: 'coding',
    exitEvidence: { ownTurnEnded: true },
  });
  assert.equal(decision.class, 'retryable');
  assert.equal(decision.failureKind, 'coding-stopped-incomplete');
  assert.equal(decision.attribution, 'unattributed');
});

test('HOK-3531: the harness-hung settled-without-result path keeps its wording', () => {
  // A harness-hung settle is `coding-exited-without-result`, never the new
  // voluntary-stop kind, even if `executionEvidence` is somehow present —
  // the taxonomy still rewrites to harness-fault via `exitEvidence.harnessHold`.
  const decision = classifyFailure({
    stage: 'coding',
    failureKind: 'coding-exited-without-result',
    exitEvidence: { harnessHold: { toolName: 'unknown', toolCallId: 'unknown', startedAt: '2026-01-01T00:00:00Z' } },
    executionEvidence: { source: 'provider-response', model: 'openai/gpt-6-luna' },
  });
  assert.equal(decision.failureKind, 'coding-exited-without-result');
});

// protects: HOK-3498 — a retryable model-fault with direct evidence is
// attributed to the model. HOK-3406: glm-5.3-flash's plan failed structural
// validation four times; the policy kept retrying (unchanged) but called the
// failure unattributed, so Hokusai never saw model evidence.
test('HOK-3498: a retryable planning-artifact-invalid with direct evidence is model-attributed', () => {
  const evidence: FailureEvidence = {
    stage: 'planning',
    failureKind: 'planning-artifact-invalid:missing_release_readiness_database_change_risk',
    detail: 'Native planning final artifact rejected: missing_release_readiness_database_change_risk',
    executionEvidence: { source: 'provider-response', model: 'z-ai/glm-5.3-flash' },
  };
  const decided = classifyFailure(evidence);
  assert.equal(decided.class, 'retryable');
  assert.equal(decided.retryBucket, 'stage-failure-planning');
  assert.equal(decided.attribution, 'model');
  // The retry decision itself is unchanged by attribution.
  assert.equal(classifyFailure({ ...evidence, executionEvidence: null }).attribution, 'unattributed');
  // A harness-fault kind stays unattributed even with direct evidence.
  assert.equal(classifyFailure({
    stage: 'coding',
    failureKind: 'provider-credit-exhausted',
    executionEvidence: { source: 'provider-response', model: 'z-ai/glm-5.3-flash' },
  }).attribution, 'unattributed');
});

// protects: a codified terminal cause keeps its classified fault class (the
// attribution rule reads classifyArmFault, not the policy class).
test('HOK-3498: terminal model-fault causes keep model attribution with direct evidence', () => {
  const fault = { stage: 'ready', failureKind: 'ready-exhausted', challengeArm: true } as const;
  assert.equal(classifyFailure({ ...fault, executionEvidence: { source: 'provider-response', model: 'verified-model' } }).attribution, 'model');
  assert.equal(classifyFailure({
    stage: 'coding',
    failureKind: 'completion-protocol',
    executionEvidence: { source: 'provider-response', model: 'verified-model' },
  }).attribution, 'model');
});

// protects: missing eval output and empty attribution never become model losses.
test('eval job evidence remains unattributed and genuine model faults require identity', () => {
  for (const reason of ['no_result_file', 'timed_out', 'eval_not_persisted']) {
    const decision = classifyFailure({ stage: 'eval', job: { reason, exitCode: 1, excerpt: 'module load failed' } });
    assert.equal(decision.class, 'retryable');
    assert.equal(decision.attribution, 'unattributed');
  }
  const fault = { stage: 'ready', failureKind: 'ready-exhausted', challengeArm: true } as const;
  assert.equal(classifyFailure(fault).attribution, 'unattributed');
  assert.equal(classifyFailure({ ...fault, executionEvidence: { source: 'provider-response', model: '' } }).attribution, 'unattributed');
  assert.equal(classifyFailure({ ...fault, executionEvidence: { source: 'provider-response', model: 'verified-model' } }).attribution, 'model');
});

// protects: HOK-3493 — an eval change that cannot fit the judge is a typed,
// terminal refusal; retrying the same oversize prompt cannot change the outcome.
test('HOK-3493: an eval job refused for an oversize change classifies terminal, not retryable', () => {
  const refused = classifyFailure({
    stage: 'eval',
    challengeArm: true,
    job: { reason: 'context-window-exceeded', exitCode: 1, excerpt: 'Model input refused: prompt exceeds window' },
  });
  assert.equal(refused.failureKind, 'context-window-exceeded');
  assert.equal(refused.class, 'terminal');
  // The old generic reason keeps retrying; this fix must not have moved the seam.
  assert.equal(
    classifyFailure({ stage: 'eval', challengeArm: true, job: { reason: 'eval_not_persisted', exitCode: 1, excerpt: '' } }).class,
    'retryable',
  );
});

// --- HOK-3654: incident replay fixture ---
// REPLAY_FAULT_DETAILS: {"stage":"coding","launchRefusal":{"reason":"","certification":"resolver-failed"}}
// A crashed model resolver exits non-zero with empty stderr, leaving reason=""
// and certification="resolver-failed". Before HOK-3654 this produced an
// unknown-model (deterministic) class; after the fix it must produce
// coding-launch-resolver (retryable).
test('HOK-3654: crashed resolver (empty reason, resolver-failed cert) is retryable via coding-launch-resolver', () => {
  const result = classifyFailure({ stage: 'coding', launchRefusal: { reason: '', certification: 'resolver-failed' } });
  assert.equal(result.retryBucket, 'coding-launch-resolver');
  assert.equal(result.class, 'retryable');
  // Deterministic class must NOT fire for a pure resolver crash.
  assert.notEqual(result.failureKind, 'unknown-model');
});
