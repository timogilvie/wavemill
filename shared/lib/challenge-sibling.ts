/**
 * HOK-3537: the one challenge sibling-PR lookup.
 *
 * "Which PR did my challenge sibling open?" is answered here for both the
 * TypeScript cleanup decider (`terminal-inbox-cleanup.ts`) and the shell
 * callers (`get_challenge_sibling_pr` in `wavemill-common.sh`, through
 * `tools/challenge-sibling-pr.ts`). The answer must not depend on whether the
 * sibling's task row still exists: a merged sibling is routinely reaped from
 * `workflow-state.json` before the surviving arm asks, and its PR then lives
 * only in terminal history or a tombstone.
 *
 * Pure over the state object; the only side effect is the optional `gh`
 * fallback for rows whose pair metadata had to be inferred (HOK-3209).
 */
import {
  challengerTaskKey,
  isChallengerTaskId,
  parseTaskId,
  resolveLinearIssueId,
} from './task-identity.ts';
import type { WorkflowState } from './workflow-state.ts';

type JsonRecord = Record<string, unknown>;

/** The subset of workflow state the lookup reads. */
export type SiblingLookupState = Pick<WorkflowState, 'tasks' | 'terminalTaskHistory' | 'terminalTaskTombstones'>;

export type SiblingPairEvidence = 'task-metadata' | 'inferred-from-task-id' | 'none';
export type SiblingRole = 'primary' | 'challenger' | '';

/**
 * HOK-3209: sibling identity. `role` is the asking task's role; `sibKey` is
 * the sibling's task key. For rows that lost their pair metadata (the
 * HOK-3150_c shape) the role and pair ID come from the task ID through the
 * canonical task-identity helpers, and `pairEvidence` is a tentative
 * `'inferred-from-task-id'` the caller downgrades when no sibling PR exists.
 */
export interface SiblingIdentity {
  sibKey: string;
  role: SiblingRole;
  pairId: string;
  pairEvidence: SiblingPairEvidence;
}

export interface SiblingLookupOptions {
  /** The asking task's slug; seeds the `gh pr list` branch candidates. */
  taskSlug?: string;
  repoDir?: string;
  /** Runs `gh`; only consulted for inferred identities. Omit to stay offline. */
  gh?: (args: string[], cwd: string) => string;
}

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function recordString(record: unknown, key: string): string {
  if (!isRecord(record)) return '';
  const value = record[key];
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value : '';
}

function recordPr(record: unknown): string {
  return recordString(record, 'prNumber') || recordString(record, 'pr');
}

function historySection(state: SiblingLookupState, key: 'tasks' | 'challengePairs'): JsonRecord | undefined {
  const history = state.terminalTaskHistory;
  if (!isRecord(history)) return undefined;
  const section = history[key];
  return isRecord(section) ? section : undefined;
}

export function findHistoricalTask(state: SiblingLookupState, issue: string): JsonRecord | undefined {
  const value = historySection(state, 'tasks')?.[issue];
  return isRecord(value) ? value : undefined;
}

export function resolveSiblingIdentity(task: JsonRecord | undefined, issue: string): SiblingIdentity {
  const recordedRole = recordString(task, 'challengeRole');
  const recordedPair = recordString(task, 'challengePairId');
  if (recordedRole && recordedPair) {
    const role: SiblingRole = recordedRole === 'primary' || recordedRole === 'challenger' ? recordedRole : '';
    return {
      sibKey: recordedRole === 'primary' ? challengerTaskKey(recordedPair) : recordedPair,
      role,
      pairId: recordedPair,
      pairEvidence: 'task-metadata',
    };
  }
  const parsed = parseTaskId(issue);
  if (!parsed) {
    return { sibKey: '', role: '', pairId: '', pairEvidence: 'none' };
  }
  if (parsed.role === 'challenger') {
    // Challenger task ID → sibling is the primary with the base Linear ID.
    const resolved = resolveLinearIssueId(issue, task);
    return {
      sibKey: resolved.ok ? resolved.linearId : parsed.linearId,
      role: 'challenger',
      pairId: parsed.linearId,
      pairEvidence: 'inferred-from-task-id',
    };
  }
  // Primary task ID → sibling is the challenger; the pair ID is the base ID.
  return {
    sibKey: challengerTaskKey(parsed.linearId),
    role: 'primary',
    pairId: parsed.linearId,
    pairEvidence: 'inferred-from-task-id',
  };
}

/**
 * HOK-3209: candidate sibling branch names for the `gh pr list` fallback.
 * Prefers slug-level transformation of the asking task's slug (strip or append
 * `-challenger`), then the lowercased sibling task key. Operates on slugs and
 * branch strings only, never on issue IDs (HOK-3118).
 */
export function siblingBranchCandidates(sibKey: string, taskSlug: string, taskRole: SiblingRole): string[] {
  const candidates: string[] = [];
  const CHALLENGER_SLUG_SUFFIX = '-challenger';
  if (taskSlug) {
    if (taskRole === 'challenger' && taskSlug.endsWith(CHALLENGER_SLUG_SUFFIX)) {
      candidates.push(`task/${taskSlug.slice(0, -CHALLENGER_SLUG_SUFFIX.length)}`);
    } else if (taskRole === 'primary') {
      candidates.push(`task/${taskSlug}${CHALLENGER_SLUG_SUFFIX}`);
    }
  }
  if (sibKey) {
    const base = sibKey.toLowerCase();
    candidates.push(isChallengerTaskId(sibKey) ? `task/${base}-challenger` : `task/${base}`);
  }
  return [...new Set(candidates)];
}

function pairHistoryPr(state: SiblingLookupState, identity: SiblingIdentity): string {
  const pairs = historySection(state, 'challengePairs');
  if (!pairs) return '';
  // Direct slot: challengePairs[pairId][siblingRole]. Covers legacy entries
  // that predate the inner `issue` field.
  const siblingRole = identity.role === 'primary' ? 'challenger' : identity.role === 'challenger' ? 'primary' : '';
  if (identity.pairId && siblingRole) {
    const slot = isRecord(pairs[identity.pairId]) ? (pairs[identity.pairId] as JsonRecord)[siblingRole] : undefined;
    const slotIssue = recordString(slot, 'issue');
    if (!slotIssue || slotIssue === identity.sibKey) {
      const slotPr = recordPr(slot);
      if (slotPr) return slotPr;
    }
  }
  // Any pair entry whose inner record names the sibling.
  for (const pair of Object.values(pairs)) {
    if (!isRecord(pair)) continue;
    for (const inner of Object.values(pair)) {
      if (recordString(inner, 'issue') !== identity.sibKey) continue;
      const pairPr = recordPr(inner);
      if (pairPr) return pairPr;
    }
  }
  return '';
}

/**
 * HOK-3209 / HOK-3537: sibling-PR lookup. Ordered chain:
 *   1. `state.tasks[sibKey].pr` (live row)
 *   2. `terminalTaskHistory.tasks[sibKey]`
 *   3. `terminalTaskTombstones[*]` whose `issue === sibKey`
 *   4. `terminalTaskHistory.challengePairs[pairId][siblingRole]`, then any
 *      pair entry whose `issue === sibKey`
 *   5. `gh pr list --head task/<slug>` — only for inferred identities, and
 *      only when a `gh` runner is supplied
 * Steps 2–4 hold the answer once the sibling's row has been reaped.
 * Returns '' when no sibling PR is known.
 */
export function findSiblingPr(
  state: SiblingLookupState,
  identity: SiblingIdentity,
  options: SiblingLookupOptions = {},
): string {
  const sibKey = identity.sibKey;
  if (!sibKey) return '';

  const livePr = recordString(state.tasks?.[sibKey], 'pr');
  if (livePr) return livePr;

  const historicalPr = recordPr(findHistoricalTask(state, sibKey));
  if (historicalPr) return historicalPr;

  const tombstones = state.terminalTaskTombstones;
  if (isRecord(tombstones)) {
    for (const value of Object.values(tombstones)) {
      if (recordString(value, 'issue') !== sibKey) continue;
      const tombstonePr = recordPr(value);
      if (tombstonePr) return tombstonePr;
    }
  }

  const pairPr = pairHistoryPr(state, identity);
  if (pairPr) return pairPr;

  // A well-formed row that reached this point simply has no sibling PR.
  if (identity.pairEvidence === 'inferred-from-task-id' && options.gh) {
    for (const branch of siblingBranchCandidates(sibKey, options.taskSlug ?? '', identity.role)) {
      try {
        const parsed = JSON.parse(options.gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number', '--limit', '1'], options.repoDir ?? process.cwd()));
        const number = Array.isArray(parsed) && parsed.length > 0 ? recordString(parsed[0], 'number') : '';
        if (number) return number;
      } catch {
        // Missing CLI, auth, network, no match → no sibling from this branch.
      }
    }
  }
  return '';
}

/** Resolve the asking task's identity from state and look up its sibling's PR. */
export function lookupChallengeSiblingPr(
  state: SiblingLookupState,
  issue: string,
  options: Omit<SiblingLookupOptions, 'taskSlug'> = {},
): { identity: SiblingIdentity; pr: string } {
  const row = state.tasks?.[issue];
  const task = isRecord(row) ? row : undefined;
  const identity = resolveSiblingIdentity(task, issue);
  return { identity, pr: findSiblingPr(state, identity, { ...options, taskSlug: recordString(task, 'slug') }) };
}
