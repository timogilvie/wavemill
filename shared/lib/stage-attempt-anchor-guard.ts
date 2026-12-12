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
  }, {
    // HOK-3642: selectAgentRecord must only be called inside task-progress.ts
    // (the admission site that filters by sessionRef). Calling it elsewhere
    // bypasses the filter and can admit a foreign process's hook record.
    name: 'direct-agent-record-read',
    description: 'selectAgentRecord must only be called in task-progress.ts (the admission site)',
    lang: 'ts',
    re: /\bselectAgentRecord\s*\(/,
    excludePaths: ['shared/lib/task-progress.ts'],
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
  }, {
    // HOK-3642: agentRecord must not be read directly from the raw hook JSON in
    // shell scripts. The filtered record is exposed through the TS primitive
    // (task-progress.ts) and its cached JSON snapshot. Direct reads bypass the
    // session-identity filter and can admit a foreign process's record.
    name: 'direct-agent-record-read',
    description: 'shell scripts must not read .agentRecord from the hook file directly',
    paths: [
      'shared/lib/agent-remediation-delivery.sh',
      'shared/lib/task-progress.sh',
    ],
    find(sourceText, file) {
      const code = sourceText.replace(/^\s*#[^\n]*$/gm, '');
      const findings: Array<{ line: number; detail: string }> = [];
      for (const match of code.matchAll(/\.agentRecord/g)) {
        findings.push({
          line: code.slice(0, match.index ?? 0).split('\n').length,
          detail: `direct .agentRecord read in ${file}; use task_progress_cached_json | jq '.agentRecord.state'`,
        });
      }
      return findings;
    },
  }],
  remediation: ['Bind a stage result to its TaskAttemptRef before selecting launch or exit evidence.', 'Resolve task directories from the explicit issue through task-worktree-resolver.', 'For agentRecord: use task_progress_cached_json | jq \'.agentRecord.state\' — the TS primitive (task-progress.ts) session-filters the record.'],
};
