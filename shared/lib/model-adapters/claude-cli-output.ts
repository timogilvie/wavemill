/**
 * One interpreter of Claude CLI stdout (HOK-3448).
 *
 * Handles:
 * - the object envelope from `-p --output-format json`;
 * - the verbose JSON array from `-p --output-format json --verbose`;
 * - `is_error`, usage/cost/model/session extraction;
 * - extraction and validation of the built-in `ReportFindings` tool report.
 *
 * No other module is allowed to parse Claude CLI stdout or a tool report.
 */

import { fromAnthropicUsage } from '@hokusai/costs';
import { taskCostUsageToAdapterUsage } from './transport-adapter.ts';
import type { ReportedReviewFinding, ReviewToolReport } from './transport-adapter.ts';

/** Canonical source value for a ReportFindings report (HOK-3448). */
export type ReportFindingsSource = 'claude-cli:ReportFindings';
export const REPORT_FINDINGS_SOURCE: ReportFindingsSource = 'claude-cli:ReportFindings';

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
  /** Validated `ReportFindings` report (verbose array only). */
  toolReport?: ReviewToolReport;
  /** A report was present but rejected; consumers must fail closed. */
  toolReportError?: string;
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

interface VerboseElement {
  type?: string;
  session_id?: string;
  role?: string;
  content?: unknown;
  /** Real CLI stream messages nest content under `message` (Anthropic message shape). */
  message?: { role?: string; content?: unknown };
  /** Real CLI stream messages carry the subagent link on the element. */
  parent_tool_use_id?: string | null;
}

function elementRole(element: VerboseElement): string | undefined {
  return element.type ?? element.role ?? element.message?.role;
}

function elementBlocks(element: VerboseElement): unknown[] {
  return element.content !== undefined ? contentBlocks(element.content) : contentBlocks(element.message?.content);
}

/**
 * Bind one verbose element to the session the invocation owns (HOK-3448).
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

interface ToolUseBlock {
  type: 'tool_use';
  name?: string;
  id?: string;
  input?: unknown;
  parent_tool_use_id?: string | null;
}

interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id?: string;
  is_error?: boolean;
}

function isToolUseBlock(block: unknown): block is ToolUseBlock {
  return (
    block !== null &&
    typeof block === 'object' &&
    (block as { type?: string }).type === 'tool_use'
  );
}

function isToolResultBlock(block: unknown): block is ToolResultBlock {
  return (
    block !== null &&
    typeof block === 'object' &&
    (block as { type?: string }).type === 'tool_result'
  );
}

function contentBlocks(content: unknown): unknown[] {
  if (Array.isArray(content)) return content;
  if (content !== null && typeof content === 'object' && Array.isArray((content as { content?: unknown[] }).content)) {
    return (content as { content: unknown[] }).content;
  }
  return [];
}

const ALLOWED_TOP_KEYS = new Set(['findings', 'level', 'blockerAccounts']);
const ALLOWED_FINDING_KEYS = new Set([
  'file',
  'line',
  'severity',
  'category',
  'short_summary',
  'summary',
  'failure_scenario',
  'requirementAnchor',
  'observedBehavior',
  'verdict',
  'outcome',
  // The review prompts (tools/prompts/review-*.md) define these dismissal
  // fields; rejecting them threw away whole reports from reviewers that
  // followed their instructions.
  'dismissed',
  'dismissalJustification',
  'dismissalEvidence',
]);
const SEVERITIES = new Set(['blocker', 'warning']);
const VERDICTS = new Set(['CONFIRMED', 'PLAUSIBLE']);

function validateFindings(input: unknown): { findings: ReportedReviewFinding[]; error?: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { findings: [], error: 'findings not an array' };
  }
  const obj = input as Record<string, unknown>;
  const unknownTop = Object.keys(obj).filter((k) => !ALLOWED_TOP_KEYS.has(k));
  if (unknownTop.length > 0) {
    return { findings: [], error: `unknown top-level key: ${unknownTop[0]}` };
  }
  if (!Array.isArray(obj.findings)) {
    return { findings: [], error: 'findings not an array' };
  }
  const findings: ReportedReviewFinding[] = [];
  for (const item of obj.findings) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { findings: [], error: 'finding is not an object' };
    }
    const f = item as Record<string, unknown>;
    const unknownKey = Object.keys(f).find((k) => !ALLOWED_FINDING_KEYS.has(k));
    if (unknownKey) {
      return { findings: [], error: `unknown finding key: ${unknownKey}` };
    }
    if (typeof f.file !== 'string' || f.file.trim() === '') {
      return { findings: [], error: 'missing or empty file' };
    }
    if (typeof f.summary !== 'string' || f.summary.trim() === '') {
      return { findings: [], error: 'missing or empty summary' };
    }
    if (typeof f.failure_scenario !== 'string' || f.failure_scenario.trim() === '') {
      return { findings: [], error: 'missing or empty failure_scenario' };
    }
    if (typeof f.category !== 'string' || f.category.trim() === '') {
      return { findings: [], error: 'missing or empty category' };
    }
    if (typeof f.severity !== 'string' || !SEVERITIES.has(f.severity)) {
      return { findings: [], error: `severity must be blocker or warning: ${String(f.severity)}` };
    }
    if (f.line !== undefined) {
      if (!Number.isInteger(f.line)) {
        return { findings: [], error: 'line must be an integer' };
      }
    }
    if (f.verdict !== undefined) {
      if (typeof f.verdict !== 'string' || !VERDICTS.has(f.verdict)) {
        return { findings: [], error: `verdict must be CONFIRMED or PLAUSIBLE: ${String(f.verdict)}` };
      }
    }
    if ('outcome' in f) {
      return { findings: [], error: 'outcome is not allowed in a review report' };
    }
    if (f.dismissed !== undefined && typeof f.dismissed !== 'boolean') {
      return { findings: [], error: 'dismissed must be a boolean' };
    }
    for (const key of ['dismissalJustification', 'dismissalEvidence', 'requirementAnchor', 'observedBehavior'] as const) {
      if (f[key] !== undefined && typeof f[key] !== 'string') {
        return { findings: [], error: `${key} must be a string` };
      }
    }
    const finding: ReportedReviewFinding = {
      file: f.file,
      severity: f.severity as 'blocker' | 'warning',
      category: f.category,
      summary: f.summary,
      failure_scenario: f.failure_scenario,
    };
    if (typeof f.requirementAnchor === 'string') finding.requirementAnchor = f.requirementAnchor;
    if (typeof f.observedBehavior === 'string') finding.observedBehavior = f.observedBehavior;
    if (f.line !== undefined) finding.line = f.line as number;
    if (typeof f.short_summary === 'string' && f.short_summary.trim() !== '') {
      finding.short_summary = f.short_summary;
    }
    if (f.verdict !== undefined) finding.verdict = f.verdict as 'CONFIRMED' | 'PLAUSIBLE';
    if (f.dismissed !== undefined) finding.dismissed = f.dismissed as boolean;
    if (typeof f.dismissalJustification === 'string') finding.dismissalJustification = f.dismissalJustification;
    if (typeof f.dismissalEvidence === 'string') finding.dismissalEvidence = f.dismissalEvidence;
    findings.push(finding);
  }
  return { findings };
}

function extractToolReport(
  arr: unknown[],
  expectedSessionId: string | undefined,
): { toolReport?: ReviewToolReport; toolReportError?: string } {
  const resultEnvelope = resultEnvelopeFromArray(arr);
  const sessionId = expectedSessionId ?? resultEnvelope?.session_id;

  const calls: Array<{ id: string; input: unknown; elementSessionId?: string; parentId: string | null }> = [];
  for (const el of arr) {
    if (el === null || typeof el !== 'object') continue;
    const element = el as VerboseElement;
    if (elementRole(element) !== 'assistant') continue;
    for (const block of elementBlocks(element)) {
      if (!isToolUseBlock(block)) continue;
      if (block.name !== 'ReportFindings') continue;
      const id = block.id;
      if (typeof id !== 'string' || id === '') continue;
      calls.push({
        id,
        input: block.input,
        elementSessionId: element.session_id,
        parentId: block.parent_tool_use_id ?? element.parent_tool_use_id ?? null,
      });
    }
  }

  if (calls.length === 0) return {};
  if (calls.length > 1) {
    return { toolReportError: `ambiguous: ${calls.length} ReportFindings calls` };
  }

  const call = calls[0];
  if (call.parentId !== null) {
    return { toolReportError: 'subagent-report' };
  }
  // An owned invocation must never accept an unbound tool call. The result
  // envelope is transport metadata, not a substitute for the tool call's
  // own session binding.
  if (expectedSessionId !== undefined && call.elementSessionId === undefined) {
    return { toolReportError: 'missing-session' };
  }
  if (sessionId !== undefined && call.elementSessionId !== undefined && call.elementSessionId !== sessionId) {
    return { toolReportError: 'foreign-session' };
  }

  // The result element and the matching tool_result are bound to the owned
  // session too: the result element supplies execution identity and cost, so
  // a foreign one must never ride along with an owned tool call.
  const resultBinding = sessionBindingError(resultEnvelope?.session_id, expectedSessionId);
  if (resultBinding) {
    return { toolReportError: `result-${resultBinding}` };
  }

  let toolResultFound = false;
  let toolResultErrored = false;
  let toolResultBinding: 'missing-session' | 'foreign-session' | undefined;
  for (const el of arr) {
    if (el === null || typeof el !== 'object') continue;
    const element = el as VerboseElement;
    if (elementRole(element) !== 'user') continue;
    for (const block of elementBlocks(element)) {
      if (!isToolResultBlock(block)) continue;
      if (block.tool_use_id !== call.id) continue;
      toolResultFound = true;
      if (block.is_error === true) toolResultErrored = true;
      // Same rule as the tool call: missing fails only for an owned session;
      // a session id that differs from the bound one always fails.
      toolResultBinding ??=
        sessionBindingError(element.session_id, expectedSessionId) ??
        (sessionId !== undefined && element.session_id !== undefined && element.session_id !== sessionId
          ? 'foreign-session'
          : undefined);
    }
  }

  if (!toolResultFound) {
    return { toolReportError: 'missing tool_result' };
  }
  if (toolResultBinding) {
    return { toolReportError: `tool_result-${toolResultBinding}` };
  }
  if (toolResultErrored) {
    return { toolReportError: 'tool_result.is_error' };
  }

  const validated = validateFindings(call.input);
  if (validated.error) {
    return { toolReportError: validated.error };
  }

  return {
    toolReport: {
      source: REPORT_FINDINGS_SOURCE,
      sessionId: call.elementSessionId ?? resultEnvelope?.session_id,
      toolUseId: call.id,
      findings: validated.findings,
      ...((call.input as Record<string, unknown>).blockerAccounts !== undefined
        ? { blockerAccounts: (call.input as Record<string, unknown>).blockerAccounts } : {}),
    },
  };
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
 * When `expectedSessionId` is provided, any `ReportFindings` tool call must be
 * bound to that session and to the main thread (`parent_tool_use_id == null`).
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
  // missing one fails closed for the verbose array, where a tool report rides
  // on the same output (the plain object envelope carries no tool report).
  const resultBinding = sessionBindingError(
    typeof envelope.session_id === 'string' && envelope.session_id ? envelope.session_id : undefined,
    opts?.expectedSessionId,
  );
  if (resultBinding === 'foreign-session' || (resultBinding === 'missing-session' && isArray)) {
    return {
      text,
      error: `claude CLI result element ${resultBinding === 'missing-session' ? 'has no session_id' : 'belongs to a foreign session'} (expected ${opts?.expectedSessionId})`,
      toolReportError: `result-${resultBinding}`,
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

  if (isArray) {
    const report = extractToolReport(parsed as unknown[], opts?.expectedSessionId ?? out.sessionId);
    if (report.toolReport) out.toolReport = report.toolReport;
    if (report.toolReportError) out.toolReportError = report.toolReportError;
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
