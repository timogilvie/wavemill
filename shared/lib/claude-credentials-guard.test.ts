import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { CLAUDE_CREDENTIALS_GUARD } from './claude-credentials-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');

function findingsOf(file: string, source: string) {
  return checkGuardSource(CLAUDE_CREDENTIALS_GUARD, file, source).map((f) => f.pattern);
}

describe('claude-credentials guard (HOK-3769)', () => {
  it('flags a second live-API preflight in a stage path', () => {
    assert.deepEqual(findingsOf('shared/lib/review-engine.ts', 'await ensureClaudeAvailable({ verbose });'), ['live-api-preflight']);
    assert.deepEqual(findingsOf('tools/review-changes.ts', 'const health = await checkClaudeAvailability();'), ['live-api-preflight']);
  });

  it('flags a private credential read in TypeScript and shell', () => {
    assert.deepEqual(findingsOf('shared/lib/x.ts', 'if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) return;'), ['private-credential-read']);
    assert.deepEqual(findingsOf('shared/lib/x.sh', '[[ -f "$HOME/.claude/.credentials.json" ]] || exit 1'), ['private-credential-read']);
  });

  it('allows a suppressed line', () => {
    assert.deepEqual(findingsOf('shared/lib/x.ts', '// allow-claude-credentials: fixture\nconst t = process.env.CLAUDE_CODE_OAUTH_TOKEN;'), []);
  });

  // The adapter, llm-cli.ts and the operator's setup check are invariant paths.
  it('passes on this repo', () => {
    const result = runSourceGuard(CLAUDE_CREDENTIALS_GUARD, repoRoot);
    assert.equal(result.ok, true, `findings: ${JSON.stringify(result.findings)}`);
  });
});
