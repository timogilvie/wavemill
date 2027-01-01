/**
 * HOK-3769 — preflight guard: one Claude credential fact for stage tools.
 *
 * Built on `tools/lib/source-guard.ts`; the invariant lives in
 * `docs/invariants/claude-credentials.md`.
 */
import type { GuardSpec } from '../../tools/lib/source-guard.ts';

export const CLAUDE_CREDENTIALS_GUARD: GuardSpec = {
  name: 'claude-credentials',
  invariantDocs: ['docs/invariants/claude-credentials.md'],
  findingNoun: 'second Claude credential check(s)',
  suppressionMarker: 'allow-claude-credentials',
  allowlistFile: 'tools/claude-credentials-allowlist.txt',
  invariantPaths: [
    'shared/lib/model-adapters/claude-cli-adapter.ts',
    'shared/lib/llm-cli.ts',
    'shared/lib/claude-credentials-guard.ts',
    'docs/invariants/claude-credentials.md',
    'tools/claude-credentials-allowlist.txt',
    // The operator's hand-run setup check; it runs in the operator's shell.
    'tools/check-review-setup.ts', // install-paths: allow invariant path string, not an executable invocation
  ],
  patterns: [
    {
      name: 'live-api-preflight',
      description: 'a stage path must not run a live CLI round trip before its real call; the real call is the credential check and its failure is typed',
      lang: 'ts',
      re: /\b(?:ensure(?:Claude|Codex|Cli)Available|check(?:Claude|Codex)Availability|claudeCliAvailabilityCommand)\b/,
    },
    {
      name: 'private-credential-read',
      description: 'Claude credentials are read only by the CLI through claudeCliEnv(); never inspect the token or the stored login directly',
      lang: 'both',
      re: /\bCLAUDE_CODE_OAUTH_TOKEN\b|\.claude\/\.credentials\.json/,
    },
  ],
  remediation: [
    'Spawn the Claude CLI through the transport adapter (claudeCliEnv) and let its own failure decide.',
    'A missing login surfaces as the typed review-cli-auth-failure category, never a second probe.',
  ],
};
