import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { AGENT_START_PRECONDITION_GUARD } from './agent-start-precondition-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');

function findingsOf(file: string, source: string) {
  return checkGuardSource(AGENT_START_PRECONDITION_GUARD, file, source).map((f) => f.pattern);
}

describe('agent-start-precondition guard (HOK-3745)', () => {
  it('flags a trust/onboarding write in any other TypeScript or shell file', () => {
    assert.deepEqual(findingsOf('shared/lib/x.ts', "obj.hasTrustDialogAccepted = true;"), ['claude-trust-write-ts']);
    assert.deepEqual(findingsOf('shared/lib/x.sh', 'jq \'.hasCompletedProjectOnboarding = true\' "$f"'), ['claude-trust-write']);
    assert.deepEqual(findingsOf('shared/lib/x.sh', "codex -c 'projects.\"/wt\".trust_level=\"trusted\"'"), ['claude-trust-write']);
  });

  it('allows the trust/onboarding tokens inside agent-adapters.sh\'s two seam functions', () => {
    const source = [
      'agent_claude_start_precondition_snippet() {',
      '  cat <<\'SNIPPET\'',
      '  .hasTrustDialogAccepted = true',
      'SNIPPET',
      '}',
      '',
      'agent_codex_start_precondition_flags() {',
      // allow-template-curly: literal shell text fed to the guard's structural scan, not JS interpolation
      "  add=\"\\${add} -c 'projects.\\\"\\${cwd}\\\".trust_level=\\\"trusted\\\"'\"",
      '}',
    ].join('\n');
    assert.deepEqual(findingsOf('shared/lib/agent-adapters.sh', source), []);
  });

  it('flags a trust/onboarding write in agent-adapters.sh outside the two seam functions', () => {
    const source = [
      'agent_some_other_function() {',
      '  jq \'.hasTrustDialogAccepted = true\' "$f"  # a private copy outside the seam',
      '}',
      '',
      'agent_claude_start_precondition_snippet() {',
      '  cat <<\'SNIPPET\'',
      'SNIPPET',
      '}',
    ].join('\n');
    assert.deepEqual(findingsOf('shared/lib/agent-adapters.sh', source), ['trust-write-outside-seam']);
  });

  it('ignores a comment line naming the forbidden shape, even outside the seam', () => {
    const source = [
      'agent_some_other_function() {',
      '  # formerly wrote hasTrustDialogAccepted here; moved to the seam',
      '}',
    ].join('\n');
    assert.deepEqual(findingsOf('shared/lib/agent-adapters.sh', source), []);
  });

  it('allows the one surviving signature id', () => {
    const source = [
      "export const INTERACTIVE_PROMPT_SIGNATURES: InteractivePromptSignature[] = [",
      '  {',
      "    id: 'codex_model_retirement',",
      '  },',
      '];',
    ].join('\n');
    assert.deepEqual(findingsOf('shared/lib/task-progress.ts', source), []);
  });

  it('flags any other signature id as catalog growth', () => {
    const source = [
      "export const INTERACTIVE_PROMPT_SIGNATURES: InteractivePromptSignature[] = [",
      '  {',
      "    id: 'codex_model_retirement',",
      '  },',
      '  {',
      "    id: 'claude_first_run_theme',",
      '  },',
      '];',
    ].join('\n');
    assert.deepEqual(findingsOf('shared/lib/task-progress.ts', source), ['signature-catalog-ratchet']);
  });

  it('allows a suppressed line', () => {
    assert.deepEqual(
      findingsOf('shared/lib/x.ts', '// allow-agent-start-precondition: fixture\nobj.hasTrustDialogAccepted = true;'),
      [],
    );
  });

  it('passes on this repo', () => {
    const result = runSourceGuard(AGENT_START_PRECONDITION_GUARD, repoRoot);
    assert.equal(result.ok, true, `findings: ${JSON.stringify(result.findings)}`);
  });
});
