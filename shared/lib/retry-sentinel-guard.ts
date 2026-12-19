// allow-retry-sentinel: this file *is* the bounded-retry guard; its pattern
// table names every forbidden shape. It is auto-excluded from its own scan
// (see invariantPaths); the marker above is defensive.
/**
 * Preflight guard for the bounded-retry invariant (HOK-2924, enforced by
 * HOK-3236): every relaunch path counts attempts through
 * shared/lib/bounded-retry.{sh,ts} — never a private retry counter.
 *
 * Two mechanical shapes give a private counter away:
 *
 * - reaching into the helper's storage (`.retry-<bucket>-count`,
 *   `-head`, `-exhausted`, …) instead of calling `bounded_retry_*` /
 *   `createStateDirRetry`, which bypasses the head-keyed reset, the backoff
 *   and the HOK-3172 condition companion;
 * - minting a new `.<name>-attempts` / `-retries` / `-retry-count` state file,
 *   which is a second counter with none of those properties.
 *
 * Readers that only *observe* bucket state for detection (observer, the
 * HOK-3229 invariant checker, ledger consistency) are allowlisted with a
 * reason in tools/retry-sentinel-allowlist.txt.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const RETRY_SENTINEL_GUARD: GuardSpec = {
  name: 'retry-sentinel',
  invariantDocs: ['docs/invariants/bounded-retry.md'],
  findingNoun: 'private retry-counter site(s)',
  suppressionMarker: 'allow-retry-sentinel',
  allowlistFile: 'tools/retry-sentinel-allowlist.txt',
  invariantPaths: [
    'shared/lib/bounded-retry.sh',
    'shared/lib/bounded-retry.ts',
    'shared/lib/retry-sentinel-guard.ts',
  ],
  patterns: [
    {
      name: 'legacy-private-retry-file',
      description: 'legacy `/tmp/wavemill-*.retry` counter file — use the bounded-retry helper with a stage-failure bucket',
      lang: 'both',
      re: /\/tmp\/wavemill-[^\s'"`]*\.retry\b/,
    },
    {
      name: 'private-count-file',
      description: 'private `-count` counter file — use the bounded-retry helper with a stage-failure bucket',
      lang: 'both',
      re: /(?:\/tmp\/wavemill-[^\s'"`]*-count\b|\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)\/\.(?!retry-)(?!push-retry-count)[a-z0-9][a-z0-9_-]*-count(?:\.json)?\b)/,
    },
    {
      name: 'retry-state-file',
      description: 'hand-built `.retry-<bucket>-*` path — bounded-retry storage is private to shared/lib/bounded-retry.{sh,ts}; call bounded_retry_* / createStateDirRetry',
      lang: 'both',
      // `.retry-<literal|var>-<suffix>` (or the bare prefix right before a quote)
      // and the legacy `.failed-ready-recheck-<suffix>` names.
      re: /\.(?:retry-(?:[a-z0-9][a-z0-9-]*?|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)|failed-ready-recheck)(?:-(?:count|head|last-at|exhausted|fingerprint|step-id)\b|-?(?=['"`]))/,
    },
    {
      name: 'private-attempt-counter-file',
      description: 'new `.<name>-attempts` / `-retries` / `-retry-count` state file — a private retry counter; use the bounded-retry helper with its own bucket',
      lang: 'both',
      re: /['"`/]\.[a-z0-9][a-z0-9_-]*-(?:attempts|retries|retry-count|attempt-count)(?:\.json)?\b/,
    },
  ],
  structuralChecks: [{
    name: 'no-cleanup-private-counter',
    description: 'cleanupEpisode.attemptCount and cleanup_episode_max_attempts are deleted; a new use is a private retry counter',
    paths: ['shared/lib/wavemill-common.sh'],
    find(source) {
      const findings: {line: number; detail: string}[] = [];
      const lines = source.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/\bcleanupEpisode\.attemptCount\b/.test(line) || /\bcleanup_episode_max_attempts\b/.test(line)) {
          if (!/^\s*#/.test(line) && !/\/\/ allow-retry-sentinel:/.test(line) && !/#\s*allow-retry-sentinel:/.test(line)) {
            findings.push({line: i + 1, detail: line.trim()});
          }
        }
      }
      return findings;
    },
  }, {
    name: 'physical-step-needs-decision-head',
    description: 'every safe_remove_task_worktree_and_branch call in cleanup_completed_task must pass decision_head (7th arg) so the classifier is not re-run',
    paths: ['shared/lib/wavemill-common.sh'],
    find(source) {
      const findings: {line: number; detail: string}[] = [];
      // Extract the cleanup_completed_task function body
      const fnMatch = /^cleanup_completed_task\(\) \{([\s\S]*?)^\}/m.exec(source);
      if (!fnMatch) return findings;
      const bodyStart = source.indexOf(fnMatch[0]);
      const bodyLines = fnMatch[1].split('\n');
      const fnLineStart = source.slice(0, bodyStart).split('\n').length;
      for (let i = 0; i < bodyLines.length; i++) {
        const line = bodyLines[i];
        if (!line.includes('safe_remove_task_worktree_and_branch')) continue;
        // Collect the full call (may span multiple lines via backslash continuation)
        let callLines = line;
        let j = i;
        while (callLines.trimEnd().endsWith('\\') && j + 1 < bodyLines.length) {
          j++;
          callLines += '\n' + bodyLines[j];
        }
        // Count positional arguments (quoted $var, $(...), or literal strings)
        // Simplified: check that "$decision_head" appears in the call
        if (!callLines.includes('"$decision_head"') && !callLines.includes("'$decision_head'")) {
          findings.push({line: fnLineStart + i + 1, detail: 'missing $decision_head (7th arg)'});
        }
      }
      return findings;
    },
  }, {
    name: 'stage-retry-input',
    description: 'stage-failure admission and accounting must use stage_failure_retry_key, never the stage output',
    paths: ['shared/lib/wavemill-monitor.sh'],
    find(source) {
      const findings: {line: number; detail: string}[] = [];
      const functions = /^(_monitor_claim_failed_stage_action|_dispatch_failed_stage_recovery)\(\) \{[\s\S]*?^\}/gm;
      for (const match of source.matchAll(functions)) {
        const body = match[0];
        const hasInputKey = /retry_identity="\$\(stage_failure_retry_key "\$issue" "\$feature_dir" "\$stage"\)"/.test(body);
        const calls = body.split('\n').filter(line => /bounded_retry_(gate|increment)\s/.test(line));
        if (!hasInputKey || calls.length !== 1 || calls.some(line => !line.includes('"$retry_key"'))) {
          findings.push({line: source.slice(0, match.index).split('\n').length, detail: match[1]});
        }
      }
      return findings;
    },
  }, {
    name: 'exhausted-job-no-stage-failure',
    description: 'an exhausted tracked-job retry bucket holds its consumer without writing a stage failure',
    paths: ['shared/lib/monitor-async-jobs.sh'],
    find(source) {
      const findings: {line: number; detail: string}[] = [];
      const lines = source.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (!/^\s*(?:exhausted\|exhausted-quiet\)|exhausted\)|exhausted-quiet\))/.test(lines[index])) continue;
        const branch: string[] = [lines[index]];
        for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
          branch.push(lines[cursor]);
          if (/^\s*;;/.test(lines[cursor])) break;
        }
        const suppressed = /(?:#|\/\/) allow-retry-sentinel:\s*\S+/.test(lines[index - 1] ?? '')
          || /(?:#|\/\/) allow-retry-sentinel:\s*\S+/.test(lines[index]);
        if (!suppressed && /cross_pr_revert_gate_apply_result|write_stage_result|maybe_retry_failed_stage/.test(branch.join('\n'))) {
          findings.push({line: index + 1, detail: 'exhausted tracked-job branch writes a stage failure'});
        }
      }
      return findings;
    },
  }],
  remediation: [
    'Every path that relaunches work after a failure must count attempts through',
    'shared/lib/bounded-retry.{sh,ts} (HOK-2924): a (state_dir, bucket, head SHA) key,',
    'backoff, a terminal ceiling with a recorded reason, and reset on a new head.',
    'Never implement a private retry counter or read/write the helper\'s files directly.',
  ],
};
