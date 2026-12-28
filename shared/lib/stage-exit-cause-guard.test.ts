import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { STAGE_EXIT_CAUSE_GUARD } from './stage-exit-cause-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const patternsOf = (file: string, source: string) =>
  checkGuardSource(STAGE_EXIT_CAUSE_GUARD, file, source).map((finding) => finding.pattern);

describe('stage-exit-cause guard — synthetic violations (HOK-3746)', () => {
  it('flags a reintroduced stamp-wording regex', () => {
    // protects: the three deleted NATIVE_POST_PROVIDER_SIGNATURES regexes
    // (HOK-3442/HOK-3688 root cause) must not come back anywhere else.
    assert.deepEqual(
      patternsOf(
        'shared/lib/some-other-module.ts',
        "const RE = /interrupted: coding agent stopped incomplete/;\n",
      ),
      ['exit-stamp-wording-regex'],
    );
    assert.deepEqual(
      patternsOf(
        'shared/lib/some-other-module.ts',
        "const RE = /interrupted: .*agent settled without a result/;\n",
      ),
      ['exit-stamp-wording-regex'],
    );
  });

  it('flags a classifyArmFault call with no exitEvidence in an authorised reader', () => {
    // protects: a reader that is supposed to agree with attributionFor
    // (HOK-3442/HOK-3688 root cause: a reader disagreeing with the policy).
    assert.deepEqual(
      patternsOf(
        'shared/lib/arm-reliability.ts',
        'const faultClass = classifyArmFault({\n  failureKind,\n  detail,\n});\n',
      ),
      ['arm-fault-without-exit-evidence'],
    );
  });

  it('does not flag classifyArmFault callers outside the authorised readers', () => {
    // A certification canary or selection-health diagnostic has no real
    // stage-agent disposition in scope; this check is deliberately scoped.
    assert.deepEqual(
      patternsOf(
        'shared/lib/native-agent/certification/some-canary.ts',
        'const faultClass = classifyArmFault({ failureKind: "completion-protocol" });\n',
      ),
      [],
    );
  });

  it('flags a near-total private copy of ArmFailureKind', () => {
    // protects: the deleted arm-termination.ts VALID_KINDS shape — a private
    // array that duplicates most of the taxonomy instead of deriving from it.
    const copy = `export const PRIVATE_KINDS = [\n${[
      'context-exhausted', 'context-window-exceeded', 'invalid-model-id', 'provider-rate-limited',
      'provider-quota-exhausted', 'provider-transient-error', 'provider-credit-exhausted',
      'provider-config-error', 'claude-auth-environment-error', 'recovery_contract_unavailable',
      'tool-use-unsupported', 'empty-model-turn', 'native-provider-error', 'codex-model-retirement',
      'completion-protocol', 'coding-exited-without-result', 'coding-stopped-incomplete',
      'review-no-output', 'native-unclassified', 'native-stage-timeout', 'sibling-stalled',
    ].map((kind) => `  '${kind}',`).join('\n')}\n];\n`;
    assert.deepEqual(patternsOf('shared/lib/some-other-module.ts', copy), ['private-arm-failure-kind-list']);
  });

  it('leaves a small, legitimate kind subset alone', () => {
    // A handful of shared vocabulary tokens is normal domain overlap, not a
    // copy of the acceptance list (e.g. a credit/quota-only subset).
    assert.deepEqual(
      patternsOf(
        'shared/lib/some-other-module.ts',
        "const QUOTA_KINDS = new Set(['provider-credit-exhausted', 'provider-quota-exhausted']);\n",
      ),
      [],
    );
  });
});

describe('stage-exit-cause guard — live tree', () => {
  it('passes on the current repository', () => {
    // protects: the ratchet itself — a new stamp-wording regex, an
    // unevidenced classifyArmFault call in an authorised reader, or a
    // reintroduced private kind list fails preflight.
    const result = runSourceGuard(STAGE_EXIT_CAUSE_GUARD, repoRoot);
    assert.deepEqual(result.findings.map((f) => `${f.file}:${f.line} ${f.pattern}`), []);
  });
});
