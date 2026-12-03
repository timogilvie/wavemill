/**
 * HOK-3537: the challenge sibling-PR lookup answers the same whether or not the
 * sibling's task row still exists. The CI incident behind this issue had the
 * merged primary reaped, its PR surviving only in
 * `terminalTaskHistory.challengePairs[pair].primary.prNumber`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findSiblingPr, lookupChallengeSiblingPr, resolveSiblingIdentity } from './challenge-sibling.ts';
import { buildWorkflowState } from '../../tests/lib/task-builder.ts';

const challengerRow = { challenge: true, challengeRole: 'challenger', challengePairId: 'JRN-6', slug: 'jrn-6-challenger' };
const primaryRow = { challenge: true, challengeRole: 'primary', challengePairId: 'JRN-6', slug: 'jrn-6' };

describe('lookupChallengeSiblingPr (HOK-3537)', () => {
  it('finds a reaped primary through its pair-history slot (the CI incident shape)', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow }, {
      topLevel: { terminalTaskHistory: { challengePairs: { 'JRN-6': { primary: { prNumber: '1' } } } } },
    });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c').pr, '1');
  });

  it('finds a reaped challenger from the primary side', () => {
    const state = buildWorkflowState({ 'JRN-6': primaryRow }, {
      topLevel: { terminalTaskHistory: { challengePairs: { 'JRN-6': { challenger: { issue: 'JRN-6_c', prNumber: 7 } } } } },
    });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6').pr, '7');
  });

  it('finds a reaped sibling through terminal task history and the legacy `pr` field', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow }, {
      // allow-task-literal: terminalTaskHistory.tasks is the terminal history archive, not the workflow-state task map
      topLevel: { terminalTaskHistory: { tasks: { 'JRN-6': { issue: 'JRN-6', pr: '3' } } } },
    });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c').pr, '3');
  });

  it('finds a reaped sibling through its tombstone', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow }, {
      topLevel: { terminalTaskTombstones: { 'JRN-6:4': { issue: 'JRN-6', prNumber: '4' } } },
    });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c').pr, '4');
  });

  it('prefers the live sibling row over history', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow, 'JRN-6': { ...primaryRow, pr: '9' } }, {
      topLevel: { terminalTaskHistory: { challengePairs: { 'JRN-6': { primary: { issue: 'JRN-6', prNumber: '1' } } } } },
    });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c').pr, '9');
  });

  it('ignores a pair slot that names a different task', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow }, {
      topLevel: { terminalTaskHistory: { challengePairs: { 'JRN-6': { primary: { issue: 'JRN-99', prNumber: '1' } } } } },
    });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c').pr, '');
  });

  it('returns empty when no sibling evidence exists', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow });
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c').pr, '');
  });

  it('never consults gh for a row with recorded pair metadata', () => {
    const state = buildWorkflowState({ 'JRN-6_c': challengerRow });
    let calls = 0;
    const gh = () => { calls += 1; return '[{"number":5}]'; };
    assert.equal(lookupChallengeSiblingPr(state, 'JRN-6_c', { gh }).pr, '');
    assert.equal(calls, 0);
  });

  it('uses gh only for an inferred identity, and only when a runner is supplied', () => {
    const state = buildWorkflowState({ 'JRN-6_c': { challenge: true, slug: 'jrn-6-challenger' } });
    const identity = resolveSiblingIdentity(state.tasks?.['JRN-6_c'] as Record<string, unknown>, 'JRN-6_c');
    assert.equal(identity.pairEvidence, 'inferred-from-task-id');
    assert.equal(findSiblingPr(state, identity), '');
    const heads: string[] = [];
    const gh = (args: string[]) => { heads.push(args[3]); return '[{"number":5}]'; };
    assert.equal(findSiblingPr(state, identity, { taskSlug: 'jrn-6-challenger', gh }), '5');
    assert.deepEqual(heads, ['task/jrn-6']);
  });
});
