import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { behindBaseGuardSpec } from './behind-base-guard.ts';

describe('behind-base-guard', () => {
  it('has valid guard spec with patterns', () => {
    assert(behindBaseGuardSpec.name === 'behind-base');
    assert(Array.isArray(behindBaseGuardSpec.patterns));
    assert(behindBaseGuardSpec.patterns.length > 0);
  });

  it('detects git merge-base --is-ancestor outside allowed files', () => {
    const pattern = behindBaseGuardSpec.patterns.find((p) => p.message.includes('merge-base --is-ancestor'));
    assert(pattern, 'Should have merge-base pattern');

    assert.match('git merge-base --is-ancestor foo bar', pattern.pattern!);
    assert(!pattern.allowFiles?.includes('tools/observer.ts'));
  });
});
