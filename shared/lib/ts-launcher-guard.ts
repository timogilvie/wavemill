/**
 * Guard spec for the ts-launcher invariant (HOK-3692).
 *
 * All TypeScript tools must be launched through `wavemill_run_tool` (plain
 * `node --experimental-strip-types --no-warnings`). The three forbidden
 * patterns below are the old launchers. Only `wavemill-run-tool.sh` (which
 * defines `wavemill_run_tool`, sourced by wavemill-common.sh) is allowed to
 * contain them.
 *
 * See docs/invariants/ts-launcher.md for the full invariant text.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const TS_LAUNCHER_GUARD: GuardSpec = {
  name: 'ts-launcher',
  findingNoun: 'ad-hoc TypeScript launcher invocation(s)',
  suppressionMarker: 'allow-ts-launcher',
  allowlistFile: 'tools/ts-launcher-allowlist.txt',
  invariantPaths: [
    'shared/lib/wavemill-run-tool.sh', // canonical launcher definition
    'shared/lib/wavemill-common.sh',   // sources wavemill-run-tool.sh
    'shared/lib/ts-launcher-guard.ts',
    'tools/check-ts-launcher.ts', // install-paths: allow guard self-reference
  ],
  invariantDocs: ['docs/invariants/ts-launcher.md'],
  patterns: [
    {
      name: 'npx-tsx',
      description: 'Use wavemill_run_tool instead of npx tsx',
      lang: 'sh',
      re: /npx\s+tsx\b/,
    },
    {
      name: 'node-import-tsx',
      description: 'Use wavemill_run_tool instead of node --import tsx',
      lang: 'sh',
      re: /node\s+--import[=\s]+tsx\b/,
    },
    {
      name: 'node-strip-types',
      description: 'Use wavemill_run_tool instead of node --experimental-strip-types',
      lang: 'sh',
      re: /node\s+--experimental-strip-types\b/,
    },
  ],
  remediation: [
    'Replace npx tsx, node --import tsx, or node --experimental-strip-types with wavemill_run_tool.',
    'For pane-launcher strings that run in a NEW process (no wavemill_run_tool available), use',
    'node --experimental-strip-types --no-warnings and add # allow-ts-launcher: <reason> above the line.',
  ],
  ratchet: true,
  requireAllowlistReason: true,
};
