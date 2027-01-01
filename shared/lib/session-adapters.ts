import { createHash } from 'node:crypto';
import { archivedSessionRoots, resolveTaskArtifactDirs } from './task-artifact-lookup.ts';
import { TASK_ID_EMBEDDED_GLOBAL_RE } from './task-identity.ts';
/**
 * Session adapters — native runtime session parsing for workflow cost
 * and intervention detection.
 *
 * Only the NativeSessionAdapter remains here (HOK-3407): Claude Code and
 * Codex transcripts are read through `@hokusai/costs` sources (the SDK's
 * own `parseClaudeCodeTranscript` and `parseCodexRollout`), surfaced from
 * `shared/lib/sdk-task-cost/measure.ts` as per-session SDK usage rows. The
 * meter exposes them on `MeteredWorkflowCost.sessionUsageRows`; downstream
 * (execution-economics, executed-model-resolver) reads from there. There is
 * exactly one parser per harness.
 *
 * @module session-adapters
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { codexSessionsRoot } from './codex-rollout-resolver.ts';
import { isPendingSessionRef, type SessionOwnershipRow } from './session-ownership.ts';
import { readJsonlFile } from './jsonl-utils.ts';
import { piUsageToSessionModelUsage } from './native-agent/pi-usage-cost.ts';
import type { TranscriptEvent } from './native-agent/transcript.ts';
import type { NativeProviderExecution, TaskCostTokenUsage } from '@hokusai/core';
import { resolveProjectsDirs } from './wavemill-session-paths.ts';

/**
 * Claude transcript projects dirs for a set of working directories.
 *
 * This is the one session-discovery seam for Claude Code roots: it owns the
 * path primitive (including repo-scoped provider homes) so the HOK-3077 cost-ownership guard's "session-path
 * primitive outside session-discovery sites" check keeps every other module
 * out of `wavemill-session-paths.ts`.
 */
export function resolveClaudeProjectsDirsFor(cwds: readonly string[], repoDir?: string, issueId?: string, featureDir?: string): string[] {
  return [...new Set([...cwds.flatMap((cwd) => resolveProjectsDirs(cwd, repoDir)),
    ...retainedSessionRoots('claude-code', repoDir, issueId, featureDir)])];
}

function retainedSessionRoots(harness: SessionOwnershipRow['harness'], repoDir?: string, issueId?: string, featureDir?: string): string[] {
  const archiveDir = issueId ? resolveTaskArtifactDirs({ issueId, repoDir }).archiveDir : null;
  return [...new Set([featureDir, archiveDir].flatMap(dir => archivedSessionRoots(dir, harness)))];
}

export function resolveCodexSessionRoots(repoDir?: string, issueId?: string, featureDir?: string): string[] {
  const sessions = codexSessionsRoot();
  return [sessions, join(dirname(sessions), 'archived_sessions'), ...retainedSessionRoots('codex', repoDir, issueId, featureDir)];
}

/** One native-file discovery path for metering, identity and retention. */
export function nativeSessionFiles(opts: { worktreePath?: string; repoDir?: string; issueId?: string; branchName?: string; featureDir?: string; sessionRefs?: readonly string[] }): string[] {
  if (opts.sessionRefs?.length === 0) return [];
  const dirs = new Map<string, string | undefined>();
  for (const root of [opts.worktreePath, opts.repoDir]) {
    if (!root) continue;
    const runs = join(root, '.wavemill', 'runs');
    if (!existsSync(runs)) continue;
    for (const entry of readdirSync(runs, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.set(join(runs, entry.name, 'native-sessions'), entry.name);
    }
  }
  const archive = opts.issueId ? resolveTaskArtifactDirs({ issueId: opts.issueId, repoDir: opts.repoDir }).archiveDir : null;
  for (const dir of [opts.featureDir, archive]) if (dir) dirs.set(join(dir, 'native-sessions'), undefined);
  for (const dir of retainedSessionRoots('native', opts.repoDir, opts.issueId, opts.featureDir)) dirs.set(dir, undefined);
  const files = new Set<string>();
  for (const [dir, run] of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl') && (opts.sessionRefs !== undefined || matchesIssue(entry.name, opts.issueId, opts.branchName, run))) files.add(join(dir, entry.name));
    }
  }
  return [...files];
}

export interface OwnedSessionFile {
  source: string; data: Buffer; compressedData?: Buffer;
}
export interface OwnedSessionEvidence {
  row: SessionOwnershipRow; status: 'archived' | 'missing' | 'pending' | 'foreign-cwd'; files: OwnedSessionFile[];
}

export function listSessionFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 6) visit(path, depth + 1);
      else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) files.push(path);
    }
  };
  visit(root, 0);
  return files;
}

/** Uniform user-message evidence decoded from Claude Code and Codex sessions. */
export interface DecodedSessionMessage {
  content: string;
  timestamp: string;
  sessionId: string;
  sessionFile: string;
  cwd?: string;
  firstInSession?: boolean;
  headless: boolean;
  provenance: { isMeta?: boolean; isCompactSummary?: boolean; originKind?: string; promptSource?: string };
}

export function decodeClaudeSessionEntry(entry: Record<string, unknown>, sessionFile: string): DecodedSessionMessage | undefined {
  const nested = entry.provenance as Record<string, unknown> | undefined;
  const flag = (key: string) => entry[key] !== undefined ? entry[key] : nested?.[key];
  const entrypoint = flag('entrypoint');
  const headless = (typeof entrypoint === 'string' && entrypoint.startsWith('sdk-')) || flag('promptSource') === 'sdk';
  let content: string | undefined;
  let originKind: string | undefined;
  if (entry.type === 'user') {
    const message = entry.message as Record<string, unknown> | undefined;
    if (typeof message?.content !== 'string') return;
    content = message.content;
    originKind = typeof flag('originKind') === 'string' ? flag('originKind') as string : undefined;
  } else if (entry.type === 'attachment') {
    const attachment = entry.attachment as Record<string, unknown> | undefined;
    const origin = attachment?.origin as Record<string, unknown> | undefined;
    if (attachment?.type !== 'queued_command' || !['prompt', 'task-notification'].includes(String(attachment.commandMode)) || typeof attachment.prompt !== 'string') return;
    if (origin?.kind !== 'human' && origin?.kind !== 'task-notification') return;
    content = attachment.prompt;
    originKind = typeof origin?.kind === 'string' ? origin.kind : undefined;
  } else return;
  return {
    content,
    timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : new Date().toISOString(),
    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : sessionFile,
    sessionFile,
    provenance: {
      isMeta: Boolean(flag('isMeta')), isCompactSummary: Boolean(flag('isCompactSummary')),
      originKind,
      promptSource: typeof flag('promptSource') === 'string' ? flag('promptSource') as string : undefined,
    },
    headless,
  };
}

export function decodeCodexSessionEntry(entry: Record<string, unknown>, ctx: { sessionFile: string; sessionId?: string; cwd?: string; originator?: string }): DecodedSessionMessage | undefined {
  const payload = entry.payload as Record<string, unknown> | undefined;
  if (entry.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') return;
  const parts = Array.isArray(payload.content) ? payload.content : [];
  const content = parts
    .filter((part): part is { type: string; text: string } => Boolean(part && typeof part === 'object' && (part as any).type === 'input_text' && typeof (part as any).text === 'string'))
    .map(part => {
      const text = part.text.trim();
      if (text.startsWith('# AGENTS.md instructions for ')) return '';
      for (const tag of ['environment_context', 'user_instructions']) {
        const opening = `<${tag}>`;
        const closing = `</${tag}>`;
        if (text.startsWith(opening)) {
          const end = text.indexOf(closing, opening.length);
          return end < 0 ? '' : text.slice(end + closing.length).trim();
        }
      }
      return text;
    })
    .filter(text => text.length > 0)
    .join('\n');
  if (!content) return;
  return { content, timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : new Date().toISOString(), sessionId: ctx.sessionId ?? ctx.sessionFile, sessionFile: ctx.sessionFile, cwd: ctx.cwd, headless: ctx.originator === 'codex_exec', provenance: {} };
}

/** Discover user messages through the shared Claude/Codex session roots. */
export function discoverSessionUserMessages(opts: { worktreePath: string; branchName: string; repoDir?: string; issueId?: string }): { messages: DecodedSessionMessage[]; filesRead: number } {
  const messages: DecodedSessionMessage[] = [];
  let filesRead = 0;
  const seen = new Set<string>();
  const allowed = (cwd: string) => resolve(cwd) === resolve(opts.worktreePath) || resolve(cwd).startsWith(resolve(opts.worktreePath) + '/');
  const read = (file: string, harness: 'claude' | 'codex') => {
    try {
      const raw = readFileSync(file);
      const data = file.endsWith('.zst') ? zstdDecompressSync(raw) : raw;
      let sessionId: string | undefined; let cwd: string | undefined; let originator: string | undefined; let first = true;
      filesRead++;
      const lines = data.toString('utf8').split('\n');
      // Codex session metadata describes the whole rollout and can appear
      // after an early response_item, so resolve it before decoding messages.
      if (harness === 'codex') for (const line of lines) {
        let entry: Record<string, unknown>; try { entry = JSON.parse(line); } catch { continue; }
        if (entry.type !== 'session_meta') continue;
        const meta = entry.payload as Record<string, unknown> | undefined;
        if (typeof meta?.id === 'string') sessionId = meta.id;
        if (typeof meta?.cwd === 'string') cwd = meta.cwd;
        if (typeof meta?.originator === 'string') originator = meta.originator;
        break;
      }
      for (const line of lines) {
        let entry: Record<string, unknown>; try { entry = JSON.parse(line); } catch { continue; }
        if (harness === 'codex' && entry.type === 'session_meta') {
          // A later session_meta in the same rollout file starts a new
          // segment; apply its facts to the messages that follow it.
          const meta = entry.payload as Record<string, unknown> | undefined;
          if (typeof meta?.id === 'string') sessionId = meta.id;
          if (typeof meta?.cwd === 'string') cwd = meta.cwd;
          if (typeof meta?.originator === 'string') originator = meta.originator;
          continue;
        }
        const decoded = harness === 'claude' ? decodeClaudeSessionEntry(entry, file) : decodeCodexSessionEntry(entry, { sessionFile: file, sessionId, cwd, originator });
        if (!decoded || (harness === 'claude' ? entry.gitBranch !== opts.branchName : !cwd || !allowed(cwd))) continue;
        const key = JSON.stringify([decoded.sessionId, decoded.timestamp, decoded.content]); if (seen.has(key)) continue; seen.add(key);
        decoded.firstInSession = first; first = false; messages.push(decoded);
      }
    } catch { /* unreadable session files are skipped */ }
  };
  for (const root of resolveClaudeProjectsDirsFor([opts.worktreePath], opts.repoDir, opts.issueId)) if (existsSync(root)) {
    try { for (const name of readdirSync(root)) if (name.endsWith('.jsonl')) read(join(root, name), 'claude'); } catch { /* inaccessible root */ }
  }
  for (const root of resolveCodexSessionRoots(opts.repoDir, opts.issueId)) for (const file of listSessionFiles(root)) read(file, 'codex');
  return { messages, filesRead };
}

/** Roots and listings memoized across the rows of one discovery pass. */
type SessionDiscoveryCache = Map<string, string[]>;
function memo(cache: SessionDiscoveryCache | undefined, key: string, load: () => string[]): string[] {
  let hit = cache?.get(key);
  if (!hit) { hit = load(); cache?.set(key, hit); }
  return hit;
}

/**
 * Candidate transcript files for one exact Claude Code or Codex session, live
 * roots first (HOK-3635). The one place a transcript is looked up by its
 * sessionRef: evidence discovery reads these, liveness picks one.
 */
export function ownedSessionCandidatePaths(
  row: Pick<SessionOwnershipRow, 'harness' | 'sessionRef' | 'cwd'>,
  opts: { repoDir?: string; worktreePath?: string; issueId?: string },
  cache?: SessionDiscoveryCache,
): string[] {
  if (isPendingSessionRef(row.sessionRef)) return [];
  const cwd = row.cwd || opts.worktreePath;
  const roots = memo(cache, `\0roots\0${row.harness}\0${row.harness === 'claude-code' ? cwd : ''}`, () =>
    row.harness === 'codex' ? resolveCodexSessionRoots(opts.repoDir, opts.issueId)
      : row.harness === 'claude-code' && cwd ? resolveClaudeProjectsDirsFor([cwd], opts.repoDir, opts.issueId) : []);
  const list = (root: string) => memo(cache, root, () => listSessionFiles(root));
  return [...new Set(roots.flatMap(list).filter(path => {
    const stem = basename(path).replace(/\.jsonl(?:\.zst)?$/, '');
    return stem === row.sessionRef || stem.endsWith('-' + row.sessionRef);
  }))];
}

/** Exact ownership selection only; decoding is transport, usage remains SDK-owned. */
export function discoverOwnedSessionEvidence(rows: readonly SessionOwnershipRow[], opts: { repoDir: string; worktreePath: string; issueId: string }): OwnedSessionEvidence[] {
  const cache: SessionDiscoveryCache = new Map();
  const nativeRefs = rows.filter(row => row.harness === 'native').map(row => row.sessionRef);
  const native = nativeSessionFiles({ ...opts, sessionRefs: nativeRefs });
  const allowedCwd = (cwd: string) => resolve(cwd) === resolve(opts.repoDir)
    || resolve(cwd) === resolve(opts.worktreePath) || resolve(cwd).startsWith(resolve(opts.worktreePath) + '/');
  return rows.map(row => {
    if (isPendingSessionRef(row.sessionRef)) return { row, status: 'pending', files: [] };
    if (row.cwd && !allowedCwd(row.cwd)) return { row, status: 'foreign-cwd', files: [] };
    const candidates = row.harness === 'native' ? native : ownedSessionCandidatePaths(row, opts, cache);
    const files: OwnedSessionFile[] = [];
    for (const source of new Set(candidates)) {
      const bytes = readFileSync(source);
      const compressed = source.endsWith('.zst');
      const data = compressed ? zstdDecompressSync(bytes) : bytes;
      let matches = false;
      for (const line of data.toString('utf8').split('\n')) {
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r || typeof r !== 'object') continue;
        const id = r.type === 'session_meta' ? r.payload?.id : r.sessionId;
        if (id !== row.sessionRef) continue;
        const cwd = r.type === 'session_meta' ? r.payload?.cwd : r.worktreePath ?? r.cwd;
        if (typeof cwd === 'string' && !allowedCwd(cwd)) continue;
        matches = true; break;
      }
      if (matches) files.push({ source, data, ...(compressed ? { compressedData: bytes } : {}) });
    }
    return { row, status: files.length ? 'archived' : 'missing', files };
  });
}

/** Last recorded timestamp (epoch ms) in one transcript's bytes, read from the tail. */
function lastTimestampMs(data: Buffer): number | undefined {
  const lines = data.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"timestamp"')) continue;
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    const ts = typeof entry?.timestamp === 'number' ? entry.timestamp : Date.parse(entry?.timestamp ?? '');
    if (Number.isFinite(ts)) return ts;
  }
  return undefined;
}

/**
 * When each owned session ended: the last recorded timestamp across the files
 * {@link discoverOwnedSessionEvidence} finds for it (HOK-3635). A session with
 * no transcript has no entry; nothing here guesses an end.
 */
export function ownedSessionEndTimes(
  rows: readonly SessionOwnershipRow[],
  opts: { repoDir: string; worktreePath: string; issueId?: string },
): Map<string, number> {
  const ends = new Map<string, number>();
  for (const { row, files } of discoverOwnedSessionEvidence(rows, { ...opts, issueId: opts.issueId ?? '' })) {
    for (const file of files) {
      const ts = lastTimestampMs(file.data);
      if (ts !== undefined && ts > (ends.get(row.sessionRef) ?? -Infinity)) ends.set(row.sessionRef, ts);
    }
  }
  return ends;
}

// ────────────────────────────────────────────────────────────────
// Common types
// ────────────────────────────────────────────────────────────────

/** Per-model aggregated token usage (without cost — cost is computed later). */
export interface SessionModelUsage {
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface NativeSessionUsageRecord {
  sessionId: string;
  filePath: string;
  provider: string;
  modelId: string;
  requestedModel?: string;
  turnCount: number;
  responseIds: string[];
  turns: Array<{
    providerRequest?: Pick<NativeProviderExecution, 'requestedRouting' | 'pricingSnapshot'>;
    responseId?: string;
    responseModel?: string;
    inputTokens?: number;
    cacheCreationTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    providerReportedCostUsd?: number;
    usageAvailable: boolean;
    invalidUsage: boolean;
  }>;
  inputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  providerReportedCostUsd?: number;
  usageAvailable: boolean;
  invalidUsage: boolean;
}

/** Shared observation identity for billing and provider evidence, including archived copies. */
export function nativeSessionObservations(sessions: readonly NativeSessionUsageRecord[]) {
  const seen = new Set<string>();
  return sessions.flatMap(session => {
    const turns: NativeSessionUsageRecord['turns'] = session.turns.length ? session.turns : [session];
    return turns.flatMap((turn, index) => {
      const identity = turn.responseId ?? [basename(session.filePath), session.modelId, index];
      const key = JSON.stringify([session.sessionId, session.provider, identity]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ session, turn, index, observationId: createHash('sha256').update(key).digest('hex') }];
    });
  });
}

export function nativeTurnUsage(turn: NativeSessionUsageRecord['turns'][number]): TaskCostTokenUsage {
  const usable = turn.usageAvailable && !turn.invalidUsage ? turn : {};
  return { input_tokens: usable.inputTokens ?? null, output_tokens: usable.outputTokens ?? null,
    cache_read_tokens: usable.cacheReadTokens ?? null, cache_write_tokens: usable.cacheCreationTokens ?? null,
    reasoning_tokens: null };
}

/** Result of scanning sessions for a given agent. */
export interface SessionUsageResult {
  /** Per-model token usage breakdown. */
  models: Record<string, SessionModelUsage>;
  /** Number of session files that contributed data. */
  sessionCount: number;
  /** Number of assistant turns counted (or 1 per session for agents with cumulative totals). */
  turnCount: number;
  /** Source identifier; `native` is the only remaining harness here (HOK-3407). */
  source?: 'native';
  /** Native per-session usage details. Present only for native transcript scans. */
  nativeSessions?: NativeSessionUsageRecord[];
}

/** Options for scanning sessions. */
export interface SessionScanOptions {
  worktreePath: string;
  branchName: string;
  /**
   * Main repository directory. Native transcripts are written under the *repo*
   * (`makeTranscriptPath` uses `repoDir`), not the task worktree, so scanning
   * only `worktreePath` finds nothing for any mill task and the run's cost is
   * silently reported as unavailable.
   */
  repoDir?: string;
  /**
   * Issue being evaluated. Native transcripts for every task share one
   * directory (`<repo>/.wavemill/runs/<session>/native-sessions/`), so without
   * this every task's usage is summed into whichever task is being costed.
   */
  issueId?: string;
  featureDir?: string;
  /** Exact ownership overrides filename hints, which may carry a canonical issue rather than the arm. */
  sessionRefs?: readonly string[];
}

/** A session adapter knows how to scan an agent's session files. */
export interface SessionAdapter {
  scan(opts: SessionScanOptions): SessionUsageResult | null;
}

// ────────────────────────────────────────────────────────────────
// Native adapter
// ────────────────────────────────────────────────────────────────

/**
 * Reads native runtime transcript files from worktree-local run directories.
 *
 * Native transcripts are worktree-scoped, so branchName is not currently used
 * for discovery. Assistant message usage is aggregated per model, preferring
 * the event's model and falling back to the session_started model when needed.
 */
/**
 * Whether a native transcript belongs to the task being costed.
 *
 * Transcripts for every task share one directory, so without this each task's
 * cost absorbs every other task's tokens. Naming is not uniform across stages:
 * coding and planning use `<stage>-<ISSUE>.jsonl`, review uses
 * `<session>-review-<branch>.jsonl`, and expansion uses
 * `expansion-expansion-<ISSUE>-<timestamp>.jsonl` inside a run dir of the same
 * name, with the issue in the middle rather than at the end.
 *
 * So this excludes transcripts that demonstrably belong to a *different* task
 * rather than including only those that match a single naming convention —
 * filtering on the issue alone would silently drop the whole review phase from
 * a native run's cost. A task ID anywhere in the filename or `runDirName`
 * attributes the file; only files with no task or branch identity at all are
 * kept unattributed (HOK-3256: the old end-anchored check missed every
 * expansion transcript, charging each task the whole growing pool).
 */
export function matchesIssue(
  fileName: string,
  issueId?: string,
  branchName?: string,
  runDirName?: string,
): boolean {
  if (!issueId && !branchName) return true;
  const sanitize = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, '-');
  const base = fileName.replace(/\.jsonl$/, '');

  if (issueId && base.endsWith(`-${sanitize(issueId)}`)) return true;
  if (branchName && base.endsWith(`-${sanitize(branchName)}`)) return true;

  if (issueId) {
    // `coding-HOK-537_c`, `expansion-expansion-HOK-1309-1788901038378`. Exact
    // token match, so a primary never claims its challenger's `_c` file.
    const embeddedIds = [base, runDirName ?? '']
      .flatMap((name) => name.match(TASK_ID_EMBEDDED_GLOBAL_RE) ?? []);
    if (embeddedIds.includes(sanitize(issueId))) return true;
    if (embeddedIds.length > 0) return false;
  }
  // Names another branch: every review transcript is `<session>-review-<branch>`
  // (`manual-review-review-fix-glm-5-2-live-pricing`), whatever the branch prefix.
  if (branchName && /-(review|task|feature|bug|bugfix)-/.test(base)) return false;

  return true;
}

export class NativeSessionAdapter implements SessionAdapter {
  scan(opts: SessionScanOptions): SessionUsageResult | null {
    let sessionFiles: string[];
    try { sessionFiles = nativeSessionFiles(opts); } catch { return null; }

    if (sessionFiles.length === 0) {
      return null;
    }

    sessionFiles = [...new Set(sessionFiles)];

    const models: Record<string, SessionModelUsage> = {};
    let sessionCount = 0;
    let turnCount = 0;
    const nativeSessions: NativeSessionUsageRecord[] = [];
    const seenSessionIds = new Set<string>();

    for (const filePath of sessionFiles) {
      let sessionId = '';
      let sessionModel = 'unknown';
      let sessionProvider = 'unknown';
      let sessionHadTurns = false;
      let sessionTurnCount = 0;
      const sessionModels = new Map<string, NativeSessionUsageRecord>();
      const sessionModelUsage: Record<string, SessionModelUsage> = {};

      try {
        for (const entry of readJsonlFile<TranscriptEvent>(filePath)) {
          sessionId ||= entry.sessionId || filePath;
          if (opts.sessionRefs && !opts.sessionRefs.includes(sessionId)) break;
          if (entry.type === 'session_started') {
            sessionModel = entry.model || sessionModel;
            sessionProvider = entry.provider || sessionProvider;
            continue;
          }

          if (entry.type !== 'assistant_message') {
            continue;
          }

          const modelId = entry.model || sessionModel || 'unknown';
          const key = `${sessionProvider}\0${modelId}`;
          let nativeRecord = sessionModels.get(key);
          if (!nativeRecord) {
            nativeRecord = {
              sessionId: sessionId || entry.sessionId || filePath,
              filePath,
              provider: sessionProvider,
              modelId,
              ...(sessionModel !== 'unknown' ? { requestedModel: sessionModel } : {}),
              turnCount: 0,
              responseIds: [],
              turns: [],
              usageAvailable: false,
              invalidUsage: false,
            };
            sessionModels.set(key, nativeRecord);
          }

          nativeRecord.turnCount++;
          const turnRecord: NativeSessionUsageRecord['turns'][number] = {
            ...(entry.providerRequest ? { providerRequest: entry.providerRequest } : {}),
            ...(entry.responseId ? { responseId: entry.responseId } : {}),
            ...(entry.responseModel ? { responseModel: entry.responseModel } : {}),
            usageAvailable: false,
            invalidUsage: false,
          };
          if (entry.responseId) {
            nativeRecord.responseIds.push(entry.responseId);
          }
          if (entry.usage?.cost?.total !== undefined) {
            nativeRecord.providerReportedCostUsd =
              (nativeRecord.providerReportedCostUsd ?? 0) + entry.usage.cost.total;
            turnRecord.providerReportedCostUsd = entry.usage.cost.total;
          }

          const usage = piUsageToSessionModelUsage(entry.usage);
          if (!usage) {
            nativeRecord.invalidUsage = nativeRecord.invalidUsage || false;
            nativeRecord.turns.push(turnRecord);
            sessionTurnCount++;
            sessionHadTurns = true;
            continue;
          }

          const tokenValues = [
            usage.inputTokens,
            usage.cacheCreationTokens,
            usage.cacheReadTokens,
            usage.outputTokens,
            entry.usage?.totalTokens ?? 0,
          ];
          const usageValid = tokenValues.every((value) => Number.isFinite(value) && value >= 0);
          if (!usageValid) {
            nativeRecord.invalidUsage = true;
            turnRecord.invalidUsage = true;
            nativeRecord.turns.push(turnRecord);
            sessionTurnCount++;
            sessionHadTurns = true;
            continue;
          }

          nativeRecord.usageAvailable = true;
          turnRecord.usageAvailable = true;
          turnRecord.inputTokens = usage.inputTokens;
          turnRecord.cacheCreationTokens = usage.cacheCreationTokens;
          turnRecord.cacheReadTokens = usage.cacheReadTokens;
          turnRecord.outputTokens = usage.outputTokens;
          turnRecord.totalTokens =
            entry.usage?.totalTokens ?? usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens + usage.outputTokens;
          nativeRecord.inputTokens = (nativeRecord.inputTokens ?? 0) + usage.inputTokens;
          nativeRecord.cacheCreationTokens = (nativeRecord.cacheCreationTokens ?? 0) + usage.cacheCreationTokens;
          nativeRecord.cacheReadTokens = (nativeRecord.cacheReadTokens ?? 0) + usage.cacheReadTokens;
          nativeRecord.outputTokens = (nativeRecord.outputTokens ?? 0) + usage.outputTokens;
          nativeRecord.totalTokens =
            (nativeRecord.totalTokens ?? 0) +
            (entry.usage?.totalTokens ?? usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens + usage.outputTokens);
          nativeRecord.turns.push(turnRecord);

          if (!sessionModelUsage[modelId]) {
            sessionModelUsage[modelId] = {
              inputTokens: 0,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
            };
          }

          sessionModelUsage[modelId].inputTokens += usage.inputTokens;
          sessionModelUsage[modelId].cacheCreationTokens += usage.cacheCreationTokens;
          sessionModelUsage[modelId].cacheReadTokens += usage.cacheReadTokens;
          sessionModelUsage[modelId].outputTokens += usage.outputTokens;

          sessionTurnCount++;
          sessionHadTurns = true;
        }
      } catch {
        continue;
      }

      if (sessionHadTurns) {
        const dedupeKey = sessionId || filePath;
        if (seenSessionIds.has(dedupeKey)) {
          continue;
        }
        seenSessionIds.add(dedupeKey);
        sessionCount++;
        turnCount += sessionTurnCount;
        for (const [modelId, usage] of Object.entries(sessionModelUsage)) {
          if (!models[modelId]) {
            models[modelId] = {
              inputTokens: 0,
              cacheCreationTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
            };
          }

          models[modelId].inputTokens += usage.inputTokens;
          models[modelId].cacheCreationTokens += usage.cacheCreationTokens;
          models[modelId].cacheReadTokens += usage.cacheReadTokens;
          models[modelId].outputTokens += usage.outputTokens;
        }
        nativeSessions.push(...sessionModels.values());
      }
    }

    if (turnCount === 0) {
      return null;
    }

    return { models, sessionCount, turnCount, source: 'native', nativeSessions };
  }
}

// ────────────────────────────────────────────────────────────────
// Native provider metadata
// ────────────────────────────────────────────────────────────────

/**
 * Extract provider metadata from the latest native session_started event.
 *
 * Returns the provider and optional endpoint (api) from the first
 * session_started event found in any native session file for this worktree.
 *
 * @returns Provider metadata or null if no native sessions exist
 */
export function getNativeProviderMetadata(
  worktreePath: string,
  repoDir?: string,
  issueId?: string,
): { provider: string; endpoint?: string } | null {
  let files: string[];
  try { files = nativeSessionFiles({ worktreePath, repoDir, issueId }); } catch { return null; }
  for (const filePath of files) {
    try {
      for (const entry of readJsonlFile<TranscriptEvent>(filePath)) {
        if (entry.type === 'session_started') return { provider: entry.provider, ...(entry.api ? { endpoint: entry.api } : {}) };
      }
    } catch { /* A malformed stream contributes no provider fact. */ }
  }
  return null;
}
