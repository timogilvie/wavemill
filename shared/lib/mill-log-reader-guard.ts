// allow-mill-log-reader: this file is the guard spec; it names every forbidden shape.
/**
 * Preflight guard (HOK-3715): every journey reads the mill log through the
 * shared reader primitives in tests/journeys/harness.sh. Direct reads of
 * $JOURNEY_TMP/logs/{monitor.out,status.log,mill.log} and private copies of
 * the reader functions are forbidden in journey files.
 *
 * The SIGPIPE race: `sed ... | grep -qF` with `set -o pipefail` — grep exits
 * on the first match, closes the read end of the pipe, sed receives SIGPIPE
 * (exit 141), and pipefail propagates that as a pipeline failure, causing a
 * false-negative assertion. The shared reader materialises the log into a shell
 * variable before any grep, eliminating the race.
 *
 * See docs/invariants/golden-journeys.md.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const MILL_LOG_READER_GUARD: GuardSpec = {
  name: 'mill-log-reader',
  findingNoun: 'private mill-log reader(s) in journey files',
  suppressionMarker: 'allow-mill-log-reader',
  allowlistFile: 'tools/mill-log-reader-allowlist.txt',
  invariantPaths: [
    'tests/journeys/harness.sh',
    'shared/lib/mill-log-reader-guard.ts',
    'tools/check-mill-log-reader.ts', // install-paths: allow invariant-paths list entry, not an argv
  ],
  invariantDocs: ['docs/invariants/golden-journeys.md'],
  excludedPrefixes: [
    // Default list minus `tests/` so this guard can scan journey files.
    'features/', '.wavemill/', 'node_modules/', 'worktrees/', 'spike/', '.git/', 'shared/validators/', 'tests/fixtures/',
  ],
  includeTests: true,
  patterns: [
    {
      name: 'direct-log-path-access',
      description:
        'direct read from $JOURNEY_TMP/logs/{monitor.out,status.log,mill.log} — use journey_mill_log / journey_dashboard_frame_path instead',
      lang: 'sh',
      re: /\$JOURNEY_TMP\/logs\/(monitor\.out|status\.log|mill\.log)\b/,
      scopedPaths: ['tests/journeys/'],
    },
    {
      name: 'private-reader-definition',
      description:
        'private monitor_logged / monitor_log / mill_log_count / mill_log_line function definition — use the shared journey_* readers from harness.sh',
      lang: 'sh',
      re: /\b(monitor_logged|monitor_log|mill_log_count|mill_log_line)\s*\(\)/,
      scopedPaths: ['tests/journeys/'],
    },
  ],
  remediation: [
    'HOK-3715: every journey reads the mill log through the shared reader in tests/journeys/harness.sh:',
    '  journey_mill_log            — full log with ANSI stripped (status.log preferred, monitor.out fallback)',
    '  journey_mill_logged <text>  — fixed-string predicate (safe under set -o pipefail)',
    '  journey_mill_not_logged     — negated form',
    '  journey_mill_log_count      — count occurrences',
    '  journey_mill_log_line       — 1-indexed line number of first occurrence',
    '  journey_dashboard_frame_path — path to monitor.out for dashboard-frame-only content',
    'Never read $JOURNEY_TMP/logs/monitor.out or status.log directly in a journey file;',
    'never define a private monitor_logged / mill_log_count in a journey file.',
  ],
};
