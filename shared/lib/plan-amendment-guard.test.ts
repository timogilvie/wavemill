import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { PLAN_AMENDMENT_GUARD } from './plan-amendment-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const patternsOf = (file: string, source: string) =>
  checkGuardSource(PLAN_AMENDMENT_GUARD, file, source).map((finding) => finding.pattern);

describe('plan amendment guard (HOK-3781, REQ-F7)', () => {
  it('flags a direct write to the proposal file outside the amendment tools', () => {
    assert.deepEqual(
      patternsOf('shared/lib/wavemill-monitor.sh', 'writeFileSync(join(fd, ".plan-amendment-proposal.json"), body)\n'),
      ['proposal-json-write'],
    );
  });

  it('flags the deleted scope-refusal advice text', () => {
    assert.deepEqual(
      patternsOf('shared/lib/wavemill-monitor.sh', '  echo "add a path to the plan Files to Modify list"\n'),
      ['scope-refusal-add-path-advice'],
    );
  });

  it('(c) flags a packet-first branch on binding mismatch reintroduced in task-contract.ts', () => {
    assert.deepEqual(
      patternsOf(
        'shared/lib/task-contract.ts',
        '    && checkPlanPacketBinding(binding, packetDigest, planDigest).ok ? plan : undefined;\n',
      ),
      ['packet-first-fallback'],
    );
    assert.deepEqual(
      patternsOf('shared/lib/task-contract.ts', '  const approvedPlan = bindingCheck.ok ? plan : undefined;\n'),
      ['packet-first-fallback'],
    );
  });

  it('does not flag the current voided-aware governingPlan decision', () => {
    assert.deepEqual(
      patternsOf(
        'shared/lib/task-contract.ts',
        '  const governingPlan = wasApproved && (bindingCheck?.ok || voided) ? plan : undefined;\n',
      ),
      [],
    );
  });

  it('does not flag the packet-first-fallback shape outside task-contract.ts', () => {
    // scopedPaths limits this pattern to the one file the fallback was removed from.
    assert.deepEqual(
      patternsOf('shared/lib/other-file.ts', 'const x = binding.ok ? plan : undefined;\n'),
      [],
    );
  });

  it('(a) passes on clean files', () => {
    assert.deepEqual(patternsOf('shared/lib/some-other-file.ts', 'export const x = 1;\n'), []);
  });

  it('skips a whole-line comment and honours the suppression marker', () => {
    assert.deepEqual(
      patternsOf('shared/lib/x.ts', '// writes .plan-amendment-proposal.json in prose\n'),
      [],
    );
    assert.deepEqual(
      patternsOf(
        'shared/lib/task-contract.ts',
        '  // allow-plan-amendment: test fixture\n  const x = bindingCheck.ok ? plan : undefined;\n',
      ),
      [],
    );
  });

  it('passes on the live tree with the seeded allowlist', () => {
    const result = runSourceGuard(PLAN_AMENDMENT_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
  });
});
