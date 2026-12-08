// allow-stage-exit-settle: this file *is* the stage-exit-settle guard.
/**
 * Preflight guard for the stage-exit-settle invariant (HOK-3602):
 * every stage exit that publishes a head must first run `settleStageExit`
 * (or its shell wrapper `settle_stage_exit`). Two rules:
 *
 * 1. `git status --porcelain` / `git status -z` must not appear in shared/lib
 *    or tools outside the three authoritative readers:
 *    `worktree-dirty-status.ts`, `task-residue-archive.ts`, and
 *    `stage-exit-settle.ts`. Any new raw-status read is a potential
 *    dirty-worktree regression.
 *
 * 2. Every `publishStageHead` call outside `branch-publication.ts` and
 *    `stage-exit-settle.ts` must be allowlisted. The two stage-less call
 *    sites (Ready sync watchdog and promotion controller) carry an explicit
 *    allow-stage-exit-settle reason.
 *
 * See docs/invariants/stage-exit-settle.md.
 */
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

const AUTHORISED_STATUS_READERS = new Set([
  'shared/lib/worktree-dirty-status.ts',
  'shared/lib/task-residue-archive.ts',
  'shared/lib/stage-exit-settle.ts',
]);

const AUTHORISED_PUBLISH_FILES = new Set([
  'shared/lib/branch-publication.ts',
  'shared/lib/stage-exit-settle.ts',
  'tools/publish-stage-head.ts', // install-paths: allow authorised-publisher source path, not an argv target
]);

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

function findRawStatusRead(source: string, file: string): StructuralMatch[] {
  if (AUTHORISED_STATUS_READERS.has(file)) return [];
  const re = /git\s+status\s+(?:--porcelain|-z)/g;
  const findings: StructuralMatch[] = [];
  for (const match of source.matchAll(re)) {
    findings.push({
      line: lineOf(source, match.index ?? 0),
      detail: `raw 'git status --porcelain' in ${file} — use readTaskDirtyPaths / wavemill_worktree_dirty_status`,
    });
  }
  return findings;
}

function findUnescortedPublishStageHead(source: string, file: string): StructuralMatch[] {
  if (AUTHORISED_PUBLISH_FILES.has(file)) return [];
  const re = /\bpublishStageHead\s*\(/g;
  const findings: StructuralMatch[] = [];
  for (const match of source.matchAll(re)) {
    findings.push({
      line: lineOf(source, match.index ?? 0),
      detail: `publishStageHead call outside branch-publication.ts / stage-exit-settle.ts — add an allowlist entry with a reason`,
    });
  }
  return findings;
}

export const STAGE_EXIT_SETTLE_GUARD: GuardSpec = {
  name: 'stage-exit-settle',
  findingNoun: 'stage-exit publication site(s) missing the settle step',
  invariantDocs: ['docs/invariants/stage-exit-settle.md'],
  suppressionMarker: 'allow-stage-exit-settle',
  allowlistFile: 'tools/stage-exit-settle-allowlist.txt',
  invariantPaths: [
    'shared/lib/stage-exit-settle.ts',
    'shared/lib/stage-exit-settle-guard.ts',
    'tools/check-stage-exit-settle.ts', // install-paths: allow invariantPaths list, not an argv target
  ],
  patterns: [],
  structuralChecks: [
    {
      name: 'raw-git-status',
      description: 'git status --porcelain / -z must only appear in the three authorised dirty-status readers',
      scopedPaths: ['shared/lib/', 'tools/'],
      find: (source, file) => findRawStatusRead(source, file),
    },
    {
      name: 'unsettled-publish',
      description: 'publishStageHead callers outside branch-publication.ts and stage-exit-settle.ts must be allowlisted',
      scopedPaths: ['shared/lib/', 'tools/'],
      find: (source, file) => findUnescortedPublishStageHead(source, file),
    },
  ],
  remediation: [
    'HOK-3602: every stage exit runs settleStageExit before publishStageHead. The settle step',
    'reconciles the agent\'s git state (amends, uncommitted changes) with the published head,',
    'then delegates to publishStageHead. Stage-less publish paths (watchdog, promotion)',
    'carry an explicit allow-stage-exit-settle comment in the source.',
  ],
};
