import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { STAGE_ATTEMPT_ANCHOR_GUARD } from './stage-attempt-anchor-guard.ts';

describe('stage-attempt-anchor guard', () => {
  it('rejects ambient feature-directory reads and accepts explicit issue resolution', () => {
    assert.deepEqual(checkGuardSource(STAGE_ATTEMPT_ANCHOR_GUARD, 'shared/lib/example.ts', 'const dir = process.env.WAVEMILL_FEATURE_DIR;').map(f => f.pattern), ['ambient-feature-directory-read']);
    assert.deepEqual(checkGuardSource(STAGE_ATTEMPT_ANCHOR_GUARD, 'shared/lib/example.sh', 'feature_dir="${WAVEMILL_FEATURE_DIR:-}"').map(f => f.pattern), ['ambient-feature-directory-read']);
    assert.deepEqual(checkGuardSource(STAGE_ATTEMPT_ANCHOR_GUARD, 'shared/lib/task-worktree-resolver.ts', 'const dir = process.env.WAVEMILL_FEATURE_DIR;'), []);
    assert.deepEqual(checkGuardSource(STAGE_ATTEMPT_ANCHOR_GUARD, 'shared/lib/example.ts', '// process.env.WAVEMILL_FEATURE_DIR is unsafe'), []);
  });
});
