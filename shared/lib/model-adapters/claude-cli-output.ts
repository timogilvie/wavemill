/**
 * One interpreter of Claude CLI stdout (HOK-3448).
 *
 * Handles:
 * - the object envelope from `-p --output-format json`;
 * - the verbose JSON array from `-p --output-format json --verbose`;
 * - `is_error`, usage/cost/model/session extraction.
 *
 * It reads only the result envelope. A review report is the contract JSON in
 * the final message, parsed by `parseNativeReviewResponse` (HOK-3800); no
 * tool call is ever read as a report.
 *
 * No other module is allowed to parse Claude CLI stdout.
 */

import { fromAnthropicUsage } from '@hokusai/costs';
import { taskCostUsageToAdapterUsage } from './transport-adapter.ts';

/**
 * The claude CLI's built-in review-reporting tool. Its schema belongs to the
 * CLI vendor, so a review never uses it: the contract JSON in the final
 * message is the only report (HOK-3800).
 */
export const CLAUDE_CLI_REPORT_TOOL = 'ReportFindings';

/** `cliFlags` every Claude review call passes: deny the reporting tool (HOK-3800). */
export const CLAUDE_REVIEW_CLI_FLAGS: readonly string[] = ['--disallowedTools', CLAUDE_CLI_REPORT_TOOL];

export interface ClaudeCliOutput {
  /** Result element's `result` (trimmed); raw stdout if not JSON. */
  text: string;
  /**
   * Token usage from the envelope, normalized by `fromAnthropicUsage`
   * (HOK-3409): `inputTokens` excludes the cache buckets, which ride along as
   * optional fields when the envelope reported them.
   */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  costUsd?: number;
  /** Model id reported by the CLI in the result element's `modelUsage`. */
  reportedModel?: string;
  /** Result element's `session_id`. */
  sessionId?: string;
  /** `is_error` message from the result element. */
  error?: string;
}

interface ResultEnvelope {
  type?: string;
  result?: string;
  /** Raw Anthropic usage block; `fromAnthropicUsage` normalizes it. */
  usage?: unknown;
  total_cost_usd?: number;
  modelUsage?: Record<string, { outputTokens?: number; canonicalModel?: string } | undefined>;
  session_id?: string;
  is_error?: boolean;
  error?: string;
}

/** Pick the dominant model from the claude CLI's `modelUsage` map (HOK-3247). */
export function reportedModelFromEnvelope(modelUsage: unknown): string | undefined {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) {
    return undefined;
  }
  let best: { model: string; outputTokens: number } | undefined;
  for (const [key, usage] of Object.entries(modelUsage as NonNullable<ResultEnvelope['modelUsage']>)) {
    const canonical = typeof usage?.canonicalModel === 'string' && usage.canonicalModel.trim()
      ? usage.canonicalModel.trim()
      : key.trim();
    if (!canonical) continue;
    const outputTokens = typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
      ? usage.outputTokens
      : 0;
    if (!best || outputTokens > best.outputTokens) {
      best = { model: canonical, outputTokens };
    }
  }
  return best?.model;
}

function resultEnvelopeFromArray(arr: unknown[]): ResultEnvelope | undefined {
  for (let i = arr.length - 1; i >= 0; i--) {
    const el = arr[i];
    if (el && typeof el === 'object' && (el as { type?: string }).type === 'result') {
      return el as ResultEnvelope;
    }
  }
  return undefined;
}

/**
 * Bind the result element to the session the invocation owns (HOK-3448).
 * With an owned session, a missing or different `session_id` fails closed.
 */
function sessionBindingError(
  elementSessionId: string | undefined,
  expectedSessionId: string | undefined,
): 'missing-session' | 'foreign-session' | undefined {
  if (expectedSessionId === undefined) return undefined;
  if (elementSessionId === undefined) return 'missing-session';
  if (elementSessionId !== expectedSessionId) return 'foreign-session';
  return undefined;
}

/**
 * Parse claude CLI stdout into a normalized output object.
 *
 * Accepts:
 * - non-JSON text (fallback);
 * - a single object envelope (`--output-format json`);
 * - a verbose JSON array (`--output-format json --verbose`), using the last
 *   `type: "result"` element as the envelope.
 *
 * When `expectedSessionId` is provided, the result element must belong to
 * that session.
 */
export function parseClaudeCliOutput(
  stdout: string,
  opts?: { expectedSessionId?: string },
): ClaudeCliOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { text: stdout.trim() };
  }

  if (parsed === null || typeof parsed !== 'object') {
    return { text: stdout.trim() };
  }

  let envelope: ResultEnvelope | undefined;
  let isArray = false;
  if (Array.isArray(parsed)) {
    isArray = true;
    envelope = resultEnvelopeFromArray(parsed);
    if (!envelope) {
      return { text: stdout.trim(), error: 'claude CLI verbose output had no result element' };
    }
  } else {
    envelope = parsed as ResultEnvelope;
  }

  if (envelope.is_error === true) {
    return { text: stdout.trim(), error: envelopeErrorMessage(envelope) ?? 'claude CLI returned is_error with no message' };
  }

  const text = (envelope.result ?? stdout).trim();
  // HOK-3448: with an owned session, the result element's model/usage/cost
  // are execution identity. A foreign result session always fails closed
  // rather than attributing another session's data to this invocation; a
  // missing one fails closed for the verbose array, whose elements always
  // carry a session id.
  const resultBinding = sessionBindingError(
    typeof envelope.session_id === 'string' && envelope.session_id ? envelope.session_id : undefined,
    opts?.expectedSessionId,
  );
  if (resultBinding === 'foreign-session' || (resultBinding === 'missing-session' && isArray)) {
    return {
      text,
      error: `claude CLI result element ${resultBinding === 'missing-session' ? 'has no session_id' : 'belongs to a foreign session'} (expected ${opts?.expectedSessionId})`,
    };
  }
  const out: ClaudeCliOutput = { text };
  // The SDK owns the raw Anthropic usage shape (HOK-3409): `input_tokens`
  // already excludes cache reads/writes, so the buckets map one-to-one. A
  // `null` usage block means "not reported", exactly like an absent one.
  const usage = envelope.usage != null
    ? taskCostUsageToAdapterUsage(fromAnthropicUsage(envelope.usage))
    : undefined;
  if (usage) out.usage = usage;
  if (envelope.total_cost_usd !== undefined) out.costUsd = envelope.total_cost_usd;
  const reportedModel = reportedModelFromEnvelope(envelope.modelUsage);
  if (reportedModel) out.reportedModel = reportedModel;
  if (typeof envelope.session_id === 'string' && envelope.session_id) {
    out.sessionId = envelope.session_id;
  }

  return out;
}

/**
 * Extract the real error text from claude CLI stdout on a non-zero exit.
 *
 * Handles both the object envelope and the verbose array form, so the CLI's
 * own error message is never lost (HOK-3248).
 */
export function claudeCliErrorFromStdout(stdout: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;

  let envelope: ResultEnvelope | undefined;
  if (Array.isArray(parsed)) {
    envelope = resultEnvelopeFromArray(parsed as unknown[]);
  } else {
    envelope = parsed as ResultEnvelope;
  }

  return envelope?.is_error === true ? envelopeErrorMessage(envelope) : undefined;
}

/**
 * The CLI's own text for an `is_error` envelope: `error`, else `result` — a
 * not-logged-in run reports "Not logged in · Please run /login" only in
 * `result` (HOK-3769).
 */
function envelopeErrorMessage(envelope: ResultEnvelope): string | undefined {
  for (const message of [envelope.error, envelope.result]) {
    if (typeof message === 'string' && message.trim().length > 0) return message;
  }
  return undefined;
}
