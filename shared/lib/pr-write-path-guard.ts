// allow-pr-write-path: this file *is* the PR write path guard; its pattern
// table names the avoided command. It is auto-excluded from its own scan.
/**
 * Preflight guard for the one-PR-write-path invariant (HOK-3771):
 * PR title and body writes use the REST API (`gh api --method PATCH
 * repos/{repo}/pulls/{n}`) through `updatePullRequest` or `tools/update-pr.ts`,
 * never the deprecated `gh pr edit` command which fails on gh < 2.49.
 *
 * This consolidates the write path after labels were moved off `gh pr edit`
 * to the REST API in PR #311 (`addLabelsToPullRequest`). Three code sites
 * previously wrote PR metadata via `gh pr edit`:
 * - `shared/lib/github.ts` `updatePullRequest`
 * - `shared/lib/wavemill-monitor.sh` `record_depends_on_metadata`
 * - `shared/lib/agent-adapters.sh` prompts
 *
 * All now use the REST API path and are guarded against regression.
 *
 * Forbidden:
 * - any `gh pr edit` command for changing title/body/labels outside the
 *   REST API write paths
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const PR_WRITE_PATH_GUARD: GuardSpec = {
  name: 'pr-write-path',
  invariantDocs: ['docs/invariants/pr-write-path.md'],
  findingNoun: 'PR write command(s) outside the REST API path',
  suppressionMarker: 'allow-pr-write-path',
  allowlistFile: 'tools/pr-write-path-allowlist.txt',
  invariantPaths: [
    'shared/lib/github.ts',
    'shared/lib/pr-write-path-guard.ts',
    'tools/update-pr.ts', // install-paths: allow guard-table file name, not a resolved path
    'tools/add-pr-label.ts', // install-paths: allow guard-table file name, not a resolved path
  ],
  patterns: [
    {
      name: 'gh-pr-edit',
      description: 'Use the REST API (gh api --method PATCH repos/{repo}/pulls/{n}) via updatePullRequest or tools/update-pr.ts, not `gh pr edit`',
      lang: 'both',
      re: /\bgh\s+pr\s+edit\b/,
    },
  ],
  remediation: [
    'All PR title/body writes go through updatePullRequest (shared/lib/github.ts) or tools/update-pr.ts (HOK-3771).',
    'updatePullRequest uses the REST API: gh api --method PATCH repos/{repo}/pulls/{n} with stdin payload.',
    'This avoids the deprecated GraphQL path in gh pr edit, which fails on gh < 2.49.',
  ],
};
