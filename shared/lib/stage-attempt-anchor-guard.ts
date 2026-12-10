import type { GuardSpec } from '../../tools/lib/source-guard.ts';

/** Stage decisions may use launch and exit evidence only through a bound attempt. */
export const STAGE_ATTEMPT_ANCHOR_GUARD: GuardSpec = {
  name: 'stage-attempt-anchor',
  findingNoun: 'ambient task write targets or unanchored stage evidence reads',
  suppressionMarker: 'allow-stage-attempt-anchor',
  allowlistFile: 'tools/stage-attempt-anchor-allowlist.txt',
  invariantDocs: ['docs/invariants/stage-attempt-anchor.md'],
  invariantPaths: ['shared/lib/stage-attempt-anchor-guard.ts', 'docs/invariants/stage-attempt-anchor.md'],
  patterns: [{
    name: 'ambient-feature-directory-read',
    description: 'WAVEMILL_FEATURE_DIR cannot choose a task write target',
    lang: 'both',
    re: /(?:process\.env\.WAVEMILL_FEATURE_DIR|\$\{?WAVEMILL_FEATURE_DIR(?:[-}:]|\b))/,
    excludePaths: ['shared/lib/task-worktree-resolver.ts', 'shared/lib/task-worktree-resolver.sh'],
  }],
  structuralChecks: [{
    name: 'direct-stage-evidence-read',
    description: 'stage decisions must use the attempt-filtered ownership and exit readers',
    paths: ['shared/lib/stage-agent-disposition.ts', 'shared/lib/task-progress.ts'],
    find(sourceText) {
      const match = /readFileSync\([^\n]*(?:SESSION_OWNERSHIP_FILE|\.session-ownership\.jsonl|\.terminal-history\.jsonl)/.exec(sourceText);
      if (!match || match.index === undefined) return [];
      return [{ line: sourceText.slice(0, match.index).split('\n').length, detail: 'direct JSONL read bypasses the canonical selector' }];
    },
  }],
  remediation: ['Bind a stage result to its TaskAttemptRef before selecting launch or exit evidence.', 'Resolve task directories from the explicit issue through task-worktree-resolver.'],
};
