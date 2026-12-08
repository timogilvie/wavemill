import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { REVIEW_STATUS_PHASE_GUARD } from './review-status-phase-guard.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
describe('post-refusal phase guard', () => {
  it('rejects a review status truthiness branch that selects review', () => {
    assert.ok(checkGuardSource(
      REVIEW_STATUS_PHASE_GUARD,
      'shared/lib/wavemill-monitor.sh',
      'if [[ -n "$review_status" ]]; then\n echo review\nfi\n',
    ).length > 0);
  });
  it('rejects a failed status selecting review outside resolve_phase', () => {
    assert.ok(checkGuardSource(
      REVIEW_STATUS_PHASE_GUARD,
      'shared/lib/another-phase-owner.sh',
      'if [[ "$review_status" == "failed" ]]; then echo review; fi\n',
    ).length > 0);
  });
  it('allows specific review status comparisons', () => {
    const source = ['if [[ "$review_status" == "running" ]]; then', 'if [[ "$review_status" == "completed" ]]; then', 'if [[ "$review_status" == "aborted" ]]; then'].join('\n');
    assert.deepEqual(checkGuardSource(REVIEW_STATUS_PHASE_GUARD, 'shared/lib/wavemill-monitor.sh', source), []);
  });
  it('rejects a failed review status selecting review', () => {
    assert.ok(checkGuardSource(
      REVIEW_STATUS_PHASE_GUARD,
      'shared/lib/wavemill-monitor.sh',
      'resolve_phase() {\n if [[ "$review_status" == "failed" ]]; then echo review; fi\n}\n',
    ).length > 0);
  });
  it('rejects a phase decision without the reviewed-head comparison', () => {
    const source = 'resolve_phase() {\n echo review\n}\n';
    assert.equal(checkGuardSource(REVIEW_STATUS_PHASE_GUARD, 'shared/lib/wavemill-monitor.sh', source).length, 1);
  });
  it('passes at HEAD', () => {
    const result = runSourceGuard(REVIEW_STATUS_PHASE_GUARD, root);
    assert.deepEqual(result.findings, [], formatGuardResult(REVIEW_STATUS_PHASE_GUARD, result));
  });
});
