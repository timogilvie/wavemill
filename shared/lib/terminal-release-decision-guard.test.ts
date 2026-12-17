import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { TERMINAL_RELEASE_DECISION_GUARD } from './terminal-release-decision-guard.ts';

describe('terminal release decision guard', () => {
  it('rejects classifier verdict returns and cleanup git cherry calls', () => {
    const branch = 'export function decideTerminalTask() { if (classified.classification === "safe") { return decision; } }';
    assert.ok(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/terminal-inbox-cleanup.ts', branch).some(f => f.pattern === 'classifier-verdict-early-return'));
    assert.ok(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/wavemill-common.sh', 'git -C "$repo" cherry "$base" "$branch"').some(f => f.pattern === 'git-cherry-cleanup'));
  });
  it('allows evidence-only classification and the change-identity primitive', () => {
    assert.deepEqual(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/terminal-inbox-cleanup.ts', 'if (classified) { evidence = classified.worktreeIdentity; }'), []);
    assert.deepEqual(checkGuardSource(TERMINAL_RELEASE_DECISION_GUARD, 'shared/lib/change-identity.ts', 'git cherry <head>'), []);
  });
});
