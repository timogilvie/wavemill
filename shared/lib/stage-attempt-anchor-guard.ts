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
    re: /(?:process\.env\.(?:WAVEMILL_FEATURE_DIR|WAVEMILL_FEATURE_SLUG|FEATURE_SLUG)|\$\{?(?:WAVEMILL_FEATURE_DIR|WAVEMILL_FEATURE_SLUG|FEATURE_SLUG)(?:[-}:]|\b))/,
    excludePaths: ['shared/lib/task-worktree-resolver.ts', 'shared/lib/task-worktree-resolver.sh'],
  }],
  structuralChecks: [{
    name: 'direct-stage-evidence-read',
    description: 'stage decisions must use the attempt-filtered ownership and exit readers',
    paths: ['shared/lib/stage-agent-disposition.ts', 'shared/lib/task-progress.ts', 'tools/stage-result-cli.ts'], // install-paths: allow guard inspection targets
    find(sourceText) {
      const code = sourceText.replace(/^\s*(?:\/\/|\/\*|\*)[^\n]*$/gm, '');
      const findings: Array<{ line: number; detail: string }> = [];
      const directRead = /readFileSync\([^\n]*(?:SESSION_OWNERSHIP_FILE|\.session-ownership\.jsonl|\.terminal-history\.jsonl)/.exec(code);
      if (directRead?.index !== undefined) {
        findings.push({ line: code.slice(0, directRead.index).split('\n').length, detail: 'direct JSONL read bypasses the canonical selector' });
      }
      for (const call of code.matchAll(/\b(?:latestStageLaunch|readLatestStageLaunch)\s*\(([^)]*)\)/gs)) {
        const args = (call[1] ?? '').split(',');
        if (args.length < 3 || !args[2]?.trim()) {
          findings.push({ line: code.slice(0, call.index ?? 0).split('\n').length, detail: 'launch selection omits the bound attempt argument' });
        }
      }
      return findings;
    },
  }],
  remediation: ['Bind a stage result to its TaskAttemptRef before selecting launch or exit evidence.', 'Resolve task directories from the explicit issue through task-worktree-resolver.'],
};
