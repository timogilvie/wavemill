/**
 * Session ownership (HOK-3328): the one record of which harness sessions a
 * task launched, under which kind of work, and with which model.
 *
 * Only Wavemill knows its own launches, so every launch path writes one row to
 * `<state_dir>/.session-ownership.jsonl` *before* the child starts:
 *
 * - shell launchers (`agent-adapters.sh`) through the bash twin
 *   `session-ownership.sh`;
 * - native runs (`native-agent/launch-*.ts`) and `llm-cli.ts` helpers through
 *   {@link appendOwnershipRow}.
 *
 * Readers never re-derive ownership. Cost (`sdk-task-cost/meter.ts`) measures
 * exactly the owned session ids with `@hokusai/costs`; stage labels
 * (`execution-economics.ts`) and the executed model
 * (`executed-model-resolver.ts`) read the row that names a session. A session
 * found in the worktree with no row is reported as `operator` / `unowned` and
 * never charged to the task. This module is the only place that turns a row
 * into a `stageRole` (`tools/check-session-ownership.ts` enforces it).
 *
 * `sessionRef` is exact: the Claude Code `--session-id` the launcher minted,
 * the native runtime session id, or a Codex thread id. Codex picks its own
 * thread id, so a Codex launch records `pending:<nonce>` and the nonce is
 * resolved to the thread id once — from the `codex exec --json` stream
 * (helpers) or from the rollout whose first prompt carries the launch nonce
 * (`codex-rollout-resolver.ts`) — by appending a `resolution` line. An
 * unresolved pending row keeps its kind/stage but contributes no cost.
 *
 * The file is archived with the task under the same name
 * (`archive_stage_artifacts` in `wavemill-common.sh`), so post-reap evals read
 * it through {@link locateOwnershipRows} exactly like live ones.
 *
 * @module session-ownership
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mintStageAttemptId, projectTaskAttemptRef } from './attempt-identity.ts';
import { codexSessionsRoot, resolveCodexLaunchNonces } from './codex-rollout-resolver.ts';
import { errorMessage } from './error-utils.ts';
import { validateTaskAttemptRef, type TaskAttemptRef } from './sdk-task-cost/contract.ts';
import { readWorkflowState } from './workflow-state.ts';
import type { ExecutionEconomicsStageRole } from './eval-schema.ts';

/** File name, identical live and in the archive. */
export const SESSION_OWNERSHIP_FILE = '.session-ownership.jsonl';

/** Row schema version; bump only for incompatible changes. */
export const SESSION_OWNERSHIP_SCHEMA_VERSION = 1;

export type SessionHarness = 'claude-code' | 'codex' | 'native';
export type ClaudeAuthSource = 'subscription' | 'explicit-key';
export const SESSION_HARNESSES: readonly SessionHarness[] = ['claude-code', 'codex', 'native'];

export type OwnershipStage = 'planning' | 'coding' | 'review';
export const OWNERSHIP_STAGES: readonly OwnershipStage[] = ['planning', 'coding', 'review'];

/** Kinds of work a launch can own. Helper kinds carry their purpose. */
export const OWNERSHIP_KINDS = [
  'planning',
  'coding',
  'review',
  'ready-remediation',
  'conflict-resolution',
  'ci-fix',
  'native-arm',
] as const;
export type OwnershipKind = (typeof OWNERSHIP_KINDS)[number] | `helper:${string}`;

/** Label for a worktree session no launch row names. */
export const UNOWNED_SESSION_KIND = 'operator';

/** Prefix of a Codex sessionRef awaiting its thread id. */
const PENDING_PREFIX = 'pending:';

/** Marker line prepended to a Codex prompt so its rollout can be matched. */
const LAUNCH_NONCE_MARKER = 'wavemill-launch-nonce';

const HELPER_KIND_RE = /^helper:[a-z0-9][a-z0-9._-]{0,63}$/;

export interface SessionOwnershipRow {
  /** Exact session id, or `pending:<nonce>` until a Codex thread id resolves. */
  attemptRef?: TaskAttemptRef;
  sessionRef: string;
  harness: SessionHarness;
  /** Selected at the Claude CLI launch boundary; no credential material. */
  authSource?: ClaudeAuthSource;
  kind: OwnershipKind;
  /** Present when the kind is a canonical stage (or a native arm's stage). */
  stage?: OwnershipStage;
  /** Model the launch asked for (registry id); the executed model comes from telemetry. */
  model: string;
  /** ISO-8601, written before the child starts. */
  launchedAt: string;
  /** `<kind>@<head7>#<epoch-seconds>`; see {@link buildAttemptId}. */
  attemptId: string;
  /** Working directory of the launch (Codex rollouts are matched on it). */
  cwd?: string;
}

interface LaunchLine extends SessionOwnershipRow {
  schemaVersion: number;
  type: 'launch';
}

interface ResolutionLine {
  schemaVersion: number;
  type: 'resolution';
  pendingRef: string;
  sessionRef: string;
  resolvedAt: string;
}

export interface AppendOwnershipRowInput {
  attemptRef?: TaskAttemptRef;
  sessionRef: string;
  harness: SessionHarness;
  authSource?: ClaudeAuthSource;
  kind: OwnershipKind;
  /** Required for `native-arm`; derived from the kind otherwise. */
  stage?: OwnershipStage;
  model: string;
  attemptId?: string;
  launchedAt?: string | Date;
  cwd?: string;
  taskIdentity?: { taskId: string; sdkRunId?: string | null };
  /** Worktree HEAD used for the default attempt id. */
  head?: string | null;
}

// ────────────────────────────────────────────────────────────────
// Kinds, refs, attempts
// ────────────────────────────────────────────────────────────────

export function isOwnershipKind(value: unknown): value is OwnershipKind {
  return typeof value === 'string'
    && ((OWNERSHIP_KINDS as readonly string[]).includes(value) || HELPER_KIND_RE.test(value));
}

/** `helper:<purpose>`, with the purpose slugged to the allowed alphabet. */
export function helperKind(purpose: string): OwnershipKind {
  const slug = purpose.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
  return `helper:${slug || 'unnamed'}`;
}

/** Canonical stage a kind belongs to, when it is one. */
/**
 * Helper purposes launched by exactly one stage, which their sessions' work and
 * cost belong to. `json-code-review` is the review engine's own reviewer call
 * (`review-engine.ts`); without this its sessions had no stage, so the review
 * stage's cost and attribution missed them (HOK-3415).
 */
const HELPER_PURPOSE_STAGE: Readonly<Record<string, OwnershipStage>> = Object.freeze({
  'json-code-review': 'review',
});

/** The stage a kind's sessions do the work of, when the kind names one. */
export function stageForKind(kind: OwnershipKind): OwnershipStage | undefined {
  if ((OWNERSHIP_STAGES as readonly string[]).includes(kind)) return kind as OwnershipStage;
  if (kind.startsWith('helper:')) return HELPER_PURPOSE_STAGE[kind.slice('helper:'.length)];
  return undefined;
}

/**
 * The stage a row's sessions did the work of: the stage the launch recorded,
 * else its kind's (rows written before a helper purpose gained a stage).
 */
export function rowStage(row: Pick<SessionOwnershipRow, 'kind' | 'stage'>): OwnershipStage | undefined {
  return row.stage ?? stageForKind(row.kind);
}

/** Stages a session's cost is reported under: the base stages plus the repair kinds. */
export type ExecutionStage = OwnershipStage | 'ci-fix' | 'conflict-resolution' | 'ready-remediation';

const REPAIR_EXECUTION_STAGES: readonly ExecutionStage[] = ['ci-fix', 'conflict-resolution', 'ready-remediation'];

/**
 * The one answer to "which stage does this session's work and cost count
 * toward?" (HOK-3415): a repair kind is its own stage, never folded into the
 * coder's; everything else is {@link rowStage}. Null for a session no stage
 * owns (an unmapped helper purpose).
 */
export function executionStageForRow(row: Pick<SessionOwnershipRow, 'kind' | 'stage'>): ExecutionStage | null {
  if ((REPAIR_EXECUTION_STAGES as readonly string[]).includes(row.kind)) return row.kind as ExecutionStage;
  return rowStage(row) ?? null;
}

/**
 * The stage whose *own launch* a row records, or null (HOK-3447).
 *
 * {@link executionStageForRow} answers "which stage does this session's work
 * and cost count toward?". A helper call does a stage's work — its cost
 * counts there — but it is not the stage's launch: no helper call is the
 * agent whose liveness the controller tracks. This predicate is the one used
 * by {@link latestStageLaunch}, so "which launch is this?" never names a
 * helper session.
 */
export function stageLaunchForRow(row: Pick<SessionOwnershipRow, 'kind' | 'stage'>): ExecutionStage | null {
  if (row.kind.startsWith('helper:')) return null;
  return executionStageForRow(row);
}

/** Rows grouped by {@link executionStageForRow}; rows no stage owns are left out. */
export function groupByExecutionStage(rows: readonly SessionOwnershipRow[]): Map<ExecutionStage, SessionOwnershipRow[]> {
  const groups = new Map<ExecutionStage, SessionOwnershipRow[]>();
  for (const row of rows) {
    const stage = executionStageForRow(row);
    if (stage) groups.set(stage, [...(groups.get(stage) ?? []), row]);
  }
  return groups;
}

/** Fresh exact session id (lowercase UUID v4, accepted by `claude --session-id`). */
export function newSessionRef(): string {
  return randomUUID();
}

export function pendingSessionRef(nonce: string): string {
  return `${PENDING_PREFIX}${nonce}`;
}

export function isPendingSessionRef(ref: string): boolean {
  return ref.startsWith(PENDING_PREFIX);
}

/** Nonce of a pending ref, or null for an exact ref. */
export function pendingNonce(ref: string): string | null {
  return isPendingSessionRef(ref) ? ref.slice(PENDING_PREFIX.length) : null;
}

/** First prompt line that lets a Codex rollout prove which launch started it. */
export function launchNonceLine(nonce: string): string {
  return `<!-- ${LAUNCH_NONCE_MARKER}: ${nonce} -->`;
}

/** The launch nonce a prompt carries, or null. */
export function extractLaunchNonce(text: string): string | null {
  const match = new RegExp(`<!-- ${LAUNCH_NONCE_MARKER}: ([0-9a-f-]{8,64}) -->`).exec(text);
  return match ? match[1] : null;
}

/**
 * `<kind>@<head7>#<epoch-seconds>` — identical to the shell twin's format.
 *
 * `uniqueToken` is appended (`…-<token>`) by launch sites that can start twice
 * within one second (native launches, HOK-3447): the whole-seconds stamp alone
 * would give two real attempts one identity and let readers group them.
 */
export function buildAttemptId(
  kind: OwnershipKind,
  head: string | null | undefined,
  at: Date,
  uniqueToken?: string,
): string {
  const head7 = typeof head === 'string' && /^[0-9a-f]{7,}$/i.test(head) ? head.slice(0, 7).toLowerCase() : 'nohead';
  const base = `${kind}@${head7}#${Math.floor(at.getTime() / 1000)}`;
  return uniqueToken ? `${base}-${uniqueToken}` : base;
}

// ────────────────────────────────────────────────────────────────
// Writers
// ────────────────────────────────────────────────────────────────

function appendLine(stateDir: string, line: LaunchLine | ResolutionLine): void {
  mkdirSync(stateDir, { recursive: true });
  // One O_APPEND write of a short line: concurrent launchers never interleave.
  appendFileSync(join(stateDir, SESSION_OWNERSHIP_FILE), `${JSON.stringify(line)}\n`, 'utf8');
}

/**
 * Record one launch. Throws on a malformed row (a programmer error at the
 * launch site); I/O errors propagate so the caller decides whether a launch
 * may proceed unrecorded.
 */
export function appendOwnershipRow(stateDir: string, input: AppendOwnershipRowInput): SessionOwnershipRow {
  if (!stateDir) throw new Error('appendOwnershipRow: stateDir is required');
  if (typeof input.sessionRef !== 'string' || input.sessionRef.trim() === '') {
    throw new Error('appendOwnershipRow: sessionRef is required');
  }
  if (!SESSION_HARNESSES.includes(input.harness)) {
    throw new Error(`appendOwnershipRow: unknown harness ${String(input.harness)}`);
  }
  if (input.authSource !== undefined && (input.harness !== 'claude-code' || !['subscription', 'explicit-key'].includes(input.authSource))) {
    throw new Error('appendOwnershipRow: invalid Claude auth source');
  }
  if (!isOwnershipKind(input.kind)) {
    throw new Error(`appendOwnershipRow: unknown kind ${String(input.kind)}`);
  }
  const stage = input.stage ?? stageForKind(input.kind);
  if (input.kind === 'native-arm' && !stage) {
    throw new Error('appendOwnershipRow: a native-arm row needs its stage');
  }
  const launchedAt = input.launchedAt instanceof Date
    ? input.launchedAt
    : input.launchedAt ? new Date(input.launchedAt) : new Date();
  const attemptRef = input.attemptRef ?? (input.taskIdentity?.sdkRunId
    ? projectTaskAttemptRef({ ...input.taskIdentity, stageAttemptId: mintStageAttemptId() }) : null);
  if (attemptRef) validateTaskAttemptRef(attemptRef);
  const row: SessionOwnershipRow = {
    ...(attemptRef ? { attemptRef } : {}),
    sessionRef: input.sessionRef.trim(),
    harness: input.harness,
    ...(input.authSource ? { authSource: input.authSource } : {}),
    kind: input.kind,
    ...(stage ? { stage } : {}),
    model: input.model ?? '',
    launchedAt: launchedAt.toISOString(),
    attemptId: input.attemptId ?? buildAttemptId(input.kind, input.head, launchedAt),
    ...(input.cwd ? { cwd: input.cwd } : {}),
  };
  appendLine(stateDir, { schemaVersion: SESSION_OWNERSHIP_SCHEMA_VERSION, type: 'launch', ...row });
  return row;
}

/**
 * Launch-site wrapper: record a launch, but never fail it. A missing state
 * dir (a launch outside any task) records nothing — the session then shows up
 * as unowned, never as task cost. An I/O error is logged.
 */
export function recordLaunch(
  stateDir: string | null | undefined,
  input: AppendOwnershipRowInput,
  logger: Pick<Console, 'warn'> = console,
): SessionOwnershipRow | null {
  if (!stateDir) return null;
  try {
    return appendOwnershipRow(stateDir, input);
  } catch (error) {
    logger.warn(`[session-ownership] launch row not recorded: ${(error as Error).message}`);
    return null;
  }
}

/**
 * Kind of a native launch: `$WAVEMILL_SESSION_KIND` when a remediation
 * launcher set it, else `native-arm` (whose stage is the native phase).
 */
export function nativeLaunchKind(env: NodeJS.ProcessEnv = process.env): OwnershipKind {
  const kind = env.WAVEMILL_SESSION_KIND;
  return isOwnershipKind(kind) ? kind : 'native-arm';
}

/** Resolve a `pending:<nonce>` row to its exact Codex thread id (once). */
export function appendSessionRefResolution(stateDir: string, pendingRef: string, sessionRef: string, at = new Date()): void {
  if (!isPendingSessionRef(pendingRef)) throw new Error(`appendSessionRefResolution: ${pendingRef} is not pending`);
  if (!sessionRef || isPendingSessionRef(sessionRef)) throw new Error('appendSessionRefResolution: exact sessionRef required');
  appendLine(stateDir, {
    schemaVersion: SESSION_OWNERSHIP_SCHEMA_VERSION,
    type: 'resolution',
    pendingRef,
    sessionRef,
    resolvedAt: at.toISOString(),
  });
}

// ────────────────────────────────────────────────────────────────
// Readers
// ────────────────────────────────────────────────────────────────

export interface OwnershipReadResult {
  rows: SessionOwnershipRow[];
  /** Lines skipped as malformed (count only). */
  malformedLines: number;
}

function parseLaunch(value: Record<string, unknown>): SessionOwnershipRow | null {
  const { sessionRef, harness, kind, stage, model, launchedAt, attemptId, cwd, authSource } = value;
  let attemptRef: TaskAttemptRef | undefined;
  if (value.attemptRef !== undefined) {
    try { validateTaskAttemptRef(value.attemptRef); attemptRef = value.attemptRef; } catch { return null; }
  }
  if (typeof sessionRef !== 'string' || sessionRef === '') return null;
  if (!SESSION_HARNESSES.includes(harness as SessionHarness)) return null;
  if (authSource !== undefined && (harness !== 'claude-code' || !['subscription', 'explicit-key'].includes(authSource as string))) return null;
  if (!isOwnershipKind(kind)) return null;
  if (typeof launchedAt !== 'string' || !Number.isFinite(Date.parse(launchedAt))) return null;
  const validStage = (OWNERSHIP_STAGES as readonly unknown[]).includes(stage) ? stage as OwnershipStage : undefined;
  return {
    ...(attemptRef ? { attemptRef } : {}),
    sessionRef,
    harness: harness as SessionHarness,
    ...(authSource ? { authSource: authSource as ClaudeAuthSource } : {}),
    kind,
    ...(validStage ? { stage: validStage } : {}),
    model: typeof model === 'string' ? model : '',
    launchedAt,
    attemptId: typeof attemptId === 'string' ? attemptId : '',
    ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
  };
}

function readFileLines(file: string, launches: SessionOwnershipRow[], resolutions: Map<string, string>): number {
  let malformed = 0;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return 0;
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    if (!value || typeof value !== 'object') {
      malformed++;
      continue;
    }
    const record = value as Record<string, unknown>;
    if (record.type === 'resolution') {
      if (typeof record.pendingRef === 'string' && typeof record.sessionRef === 'string'
        && isPendingSessionRef(record.pendingRef) && !isPendingSessionRef(record.sessionRef)) {
        if (!resolutions.has(record.pendingRef)) resolutions.set(record.pendingRef, record.sessionRef);
      } else {
        malformed++;
      }
      continue;
    }
    const launch = parseLaunch(record);
    if (launch) launches.push(launch);
    else malformed++;
  }
  return malformed;
}

/**
 * Read lossless launch history. Resolutions replace pending refs and identical
 * archived copies collapse; distinct launches sharing a session stay distinct.
 */
export function readLaunchHistory(files: readonly string[]): OwnershipReadResult {
  const launches: SessionOwnershipRow[] = [];
  const resolutions = new Map<string, string>();
  let malformedLines = 0;
  for (const file of files) {
    if (existsSync(file)) malformedLines += readFileLines(file, launches, resolutions);
  }

  const distinct = new Map<string, SessionOwnershipRow>();
  for (const launch of launches) {
    const row = { ...launch, sessionRef: resolutions.get(launch.sessionRef) ?? launch.sessionRef };
    distinct.set(JSON.stringify(row), row);
  }
  return { rows: [...distinct.values()].sort((a, b) => Date.parse(a.launchedAt) - Date.parse(b.launchedAt)), malformedLines };
}

/** Legacy shared sessions are billed once; execution evidence retains all launches. */
export function getSdkMeteringProjection(rows: readonly SessionOwnershipRow[]): SessionOwnershipRow[] {
  const byRef = new Map<string, SessionOwnershipRow>();
  for (const row of rows) {
    const sessionRef = row.sessionRef;
    const existing = byRef.get(sessionRef);
    if (!existing || Date.parse(row.launchedAt) < Date.parse(existing.launchedAt)) {
      byRef.set(sessionRef, row);
    }
  }
  return [...byRef.values()].sort((a, b) => Date.parse(a.launchedAt) - Date.parse(b.launchedAt));
}

/**
 * Canonical latest-stage-launch selection (HOK-3447).
 *
 * The one answer to "which recorded launch is this stage's current attempt?".
 * It consumes the *full* launch history and never collapses rows by
 * `sessionRef`: a repair that reused a legacy deterministic session id is
 * still the newest attempt, and dropping it hid the repair from disposition
 * and progress. `sessionRef` deduplication exists only for SDK metering
 * ({@link getSdkMeteringProjection}).
 *
 * Ties (two launches in the same second) are broken by append order: the
 * later row in the file wins, which is the launch that actually happened
 * last. Rows are expected in {@link readLaunchHistory} order (launchedAt
 * ascending, stable), and the comparison is done in place so any order with
 * ties resolves to the last candidate.
 */
export function latestStageLaunch(
  rows: readonly SessionOwnershipRow[],
  stage: ExecutionStage,
  boundAttemptRefOrQuery?: TaskAttemptRef | StageLaunchQuery | null,
  query: StageLaunchQuery = {},
): SessionOwnershipRow | null {
  const isRef = boundAttemptRefOrQuery === null || (boundAttemptRefOrQuery !== undefined && 'task_id' in boundAttemptRefOrQuery);
  const boundAttemptRef = isRef ? boundAttemptRefOrQuery as TaskAttemptRef | null : undefined;
  if (!isRef && boundAttemptRefOrQuery) query = boundAttemptRefOrQuery as StageLaunchQuery;
  return latestStageLaunchInternal(rows, stage, query, boundAttemptRef);
}

function latestStageLaunchInternal(
  rows: readonly SessionOwnershipRow[], stage: ExecutionStage, query: StageLaunchQuery,
  boundAttemptRef?: TaskAttemptRef | null,
): SessionOwnershipRow | null {
  if (boundAttemptRef === null) return null;
  const harnesses = query.harnesses ? new Set(query.harnesses) : null;
  let best: SessionOwnershipRow | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (stageLaunchForRow(row) !== stage) continue;
    if (boundAttemptRef && (!row.attemptRef || !sameTaskAttemptRef(row.attemptRef, boundAttemptRef))) continue;
    if (harnesses && !harnesses.has(row.harness)) continue;
    const ms = Date.parse(row.launchedAt);
    if (!Number.isFinite(ms)) continue;
    if (best !== null && ms < bestMs) continue;
    best = row;
    bestMs = ms;
  }
  return best;
}

function sameTaskAttemptRef(left: TaskAttemptRef, right: TaskAttemptRef): boolean {
  try {
    const a = projectTaskAttemptRef({ taskId: left.task_id, sdkRunId: left.run_id, stageAttemptId: left.stage_attempt_id });
    const b = projectTaskAttemptRef({ taskId: right.task_id, sdkRunId: right.run_id, stageAttemptId: right.stage_attempt_id });
    return !!a && !!b && a.task_id === b.task_id && a.run_id === b.run_id && a.stage_attempt_id === b.stage_attempt_id;
  } catch { return false; }
}

/** Narrowing for {@link latestStageLaunch}. */
export interface StageLaunchQuery {
  /** Restrict the launch to these harnesses (omit for any harness). */
  harnesses?: readonly SessionHarness[];
}

/** {@link latestStageLaunch} over one state directory's recorded history. */
export function readLatestStageLaunch(
  stateDir: string,
  stage: ExecutionStage,
  boundAttemptRefOrQuery?: TaskAttemptRef | StageLaunchQuery | null,
  query: StageLaunchQuery = {},
): SessionOwnershipRow | null {
  return latestStageLaunch(readLaunchHistory([join(stateDir, SESSION_OWNERSHIP_FILE)]).rows, stage, boundAttemptRefOrQuery, query);
}

/** Identity-establishing read used only before bindStageAttempt writes the immutable ref. */
export function readLatestStageLaunchForBinding(stateDir: string, stage: ExecutionStage): SessionOwnershipRow | null {
  return latestStageLaunchInternal(readLaunchHistory([join(stateDir, SESSION_OWNERSHIP_FILE)]).rows, stage, {});
}

/**
 * The task's full launch history. Execution questions (which launch, which
 * attempt) must read this; only cost metering may collapse by `sessionRef`.
 */
export function readOwnershipFiles(files: readonly string[]): OwnershipReadResult {
  return readLaunchHistory(files);
}

/** Rows recorded in one state directory. */
export function readOwnershipRows(stateDir: string): SessionOwnershipRow[] {
  return readOwnershipFiles([join(stateDir, SESSION_OWNERSHIP_FILE)]).rows;
}

/**
 * Resolve any pending Codex refs in {@link rows} to their thread ids. When
 * {@link stateDir} is a non-empty path, each resolution is appended once to
 * the ownership record there. The returned rows carry the exact thread id in
 * place of the pending ref.
 *
 * HOK-3554: the one function that owns "which Codex thread did this launch
 * become". Every reader that needs resolved rows (meter, archive, task
 * progress, executed-model resolver) calls this; the private reads it
 * replaces are deleted.
 */
export function resolveOwnershipPendingRefs(
  rows: readonly SessionOwnershipRow[],
  stateDir: string,
  codexRoots: readonly string[] = [codexSessionsRoot()],
  logger: Pick<Console, 'warn'> = console,
): SessionOwnershipRow[] {
  let resolved: Map<string, string>;
  try {
    resolved = resolveCodexLaunchNonces(rows, codexRoots);
  } catch (error) {
    logger.warn(`session ownership: codex nonce scan failed — ${errorMessage(error)}`);
    return [...rows];
  }
  if (resolved.size === 0) return [...rows];
  if (stateDir) {
    for (const [pendingRef, threadId] of resolved) {
      try {
        appendSessionRefResolution(stateDir, pendingRef, threadId);
      } catch (error) {
        logger.warn(`session ownership: codex resolution not recorded — ${errorMessage(error)}`);
      }
    }
  }
  return rows.map((row) => resolved.has(row.sessionRef)
    ? { ...row, sessionRef: resolved.get(row.sessionRef)! }
    : row);
}

/**
 * Read ownership rows from {@link stateDir} with pending Codex refs resolved
 * through {@link resolveOwnershipPendingRefs}. HOK-3554: the one reader for
 * execution questions that need an exact session id.
 */
export function readOwnershipRowsResolved(
  stateDir: string,
  codexRoots?: readonly string[],
  logger?: Pick<Console, 'warn'>,
): OwnershipReadResult {
  const read = readOwnershipFiles([join(stateDir, SESSION_OWNERSHIP_FILE)]);
  return {
    rows: resolveOwnershipPendingRefs(read.rows, stateDir, codexRoots, logger),
    malformedLines: read.malformedLines,
  };
}

export interface LocateOwnershipInput {
  repoDir?: string;
  issueId?: string;
  slug?: string | null;
  worktreePath?: string;
}

/**
 * Every place a task's ownership file can live, live first: the worktree's
 * and the repo's `features|bugs/<slug>/`, then the eval archive
 * `.wavemill/evals/artifacts/<issue>/`. Same file name everywhere.
 */
export function ownershipFileCandidates(input: LocateOwnershipInput): string[] {
  const dirs: string[] = [];
  if (input.slug) {
    for (const root of [input.worktreePath, input.repoDir]) {
      if (!root) continue;
      for (const kind of ['features', 'bugs']) dirs.push(join(root, kind, input.slug));
    }
  }
  if (input.repoDir && input.issueId) {
    dirs.push(join(input.repoDir, '.wavemill', 'evals', 'artifacts', input.issueId));
  }
  return [...new Set(dirs)].map((dir) => join(dir, SESSION_OWNERSHIP_FILE));
}

/** The task's owned sessions, from whichever live/archive copies exist. */
export function locateOwnershipRows(input: LocateOwnershipInput): OwnershipReadResult & { files: string[] } {
  const files = ownershipFileCandidates(input).filter((file) => existsSync(file));
  return { ...readOwnershipFiles(files), files };
}

/**
 * {@link locateOwnershipRows} with pending Codex refs resolved through
 * {@link resolveOwnershipPendingRefs} (HOK-3635). Read-only: resolutions are
 * not appended, because reporting reads archived copies too.
 */
export function locateOwnershipRowsResolved(
  input: LocateOwnershipInput,
  codexRoots?: readonly string[],
  logger?: Pick<Console, 'warn'>,
): OwnershipReadResult & { files: string[] } {
  const read = locateOwnershipRows(input);
  return { ...read, rows: resolveOwnershipPendingRefs(read.rows, '', codexRoots, logger) };
}

export function locateLaunchHistory(input: LocateOwnershipInput): OwnershipReadResult & { files: string[] } {
  const files = ownershipFileCandidates(input).filter(file => existsSync(file));
  return { ...readLaunchHistory(files), files };
}

// ────────────────────────────────────────────────────────────────
// Groupings and the stage label
// ────────────────────────────────────────────────────────────────

/** Rows whose sessionRef is exact (pending Codex rows are excluded). */
export function exactRows(rows: readonly SessionOwnershipRow[]): SessionOwnershipRow[] {
  return rows.filter((row) => !isPendingSessionRef(row.sessionRef));
}

export function groupByHarness(rows: readonly SessionOwnershipRow[]): Map<SessionHarness, SessionOwnershipRow[]> {
  const groups = new Map<SessionHarness, SessionOwnershipRow[]>();
  for (const row of rows) groups.set(row.harness, [...(groups.get(row.harness) ?? []), row]);
  return groups;
}

export function groupByKind(rows: readonly SessionOwnershipRow[]): Map<OwnershipKind, SessionOwnershipRow[]> {
  const groups = new Map<OwnershipKind, SessionOwnershipRow[]>();
  for (const row of rows) groups.set(row.kind, [...(groups.get(row.kind) ?? []), row]);
  return groups;
}

export function indexBySessionRef(rows: readonly SessionOwnershipRow[]): Map<string, SessionOwnershipRow> {
  return new Map(rows.map((row) => [row.sessionRef, row]));
}

/** Rows that did the given stage's work (stage kinds and native arms of that stage). */
export function rowsForStage(rows: readonly SessionOwnershipRow[], stage: OwnershipStage): SessionOwnershipRow[] {
  return rows.filter((row) => rowStage(row) === stage);
}

/**
 * The `executionEconomics` stage label for a session: read from the row that
 * names it, or `operator` / `unowned` when no launch recorded it. The only
 * producer of a session's `stageRole`.
 */
export function ownershipStageRole(row: SessionOwnershipRow | undefined): ExecutionEconomicsStageRole {
  if (!row) {
    return {
      value: null,
      kind: UNOWNED_SESSION_KIND,
      confidence: 'unowned',
      evidence: 'no launch row in .session-ownership.jsonl names this session',
    };
  }
  return {
    value: rowStage(row) ?? null,
    kind: row.kind,
    confidence: 'launch_record',
    evidence: `launch ${row.attemptId} at ${row.launchedAt}`,
  };
}

/** A time window during which an owned session was active. */
export interface OwnedSessionWindow {
  sessionRef: string;
  kind: OwnershipKind;
  harness: SessionHarness;
  fromMs: number;
  toMs: number;
}

/**
 * Derive owned-session activity windows from launch rows and session
 * transcript files. Helper sessions are excluded because they never commit.
 *
 * Window start is `launchedAt`. Window end is the transcript's last
 * timestamp, from the one owned-session discovery (`ownedSessionEndTimes` in
 * `session-adapters.ts`: Claude Code, Codex rollouts live or archived, native
 * files). A row with no transcript gets no window (HOK-3635): its end is
 * never guessed.
 */
export function ownedSessionWindows(
  rows: readonly SessionOwnershipRow[],
  transcriptEndMs: (row: SessionOwnershipRow) => number | undefined,
): OwnedSessionWindow[] {
  const windows: OwnedSessionWindow[] = [];
  for (const row of rows) {
    if (row.kind.startsWith('helper:')) continue;
    const fromMs = Date.parse(row.launchedAt);
    const toMs = transcriptEndMs(row);
    if (toMs === undefined || !Number.isFinite(toMs) || !Number.isFinite(fromMs)) continue;
    windows.push({ sessionRef: row.sessionRef, kind: row.kind, harness: row.harness, fromMs, toMs });
  }
  return windows.sort((a, b) => a.fromMs - b.fromMs);
}

/** Resolve the active task row for a launch; legacy or unavailable state has no lineage. */
export function launchTaskIdentity(repoDir: string, taskId: string): { taskId: string; sdkRunId?: string } {
  const statePath = process.env.STATE_FILE || join(repoDir, '.wavemill', 'workflow-state.json');
  return { taskId, sdkRunId: readWorkflowState(statePath)?.tasks?.[taskId]?.sdkRunId };
}
