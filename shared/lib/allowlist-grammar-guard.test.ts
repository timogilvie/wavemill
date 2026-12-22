import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { ALLOWLIST_GRAMMAR_GUARD } from './allowlist-grammar-guard.ts';

describe('allowlist grammar guard', () => {
  it('flags a private path/count row parser and ignores the canonical reader', () => {
    const fixture = String.raw`const row = /(\S+)\s+(\d+)/;`;
    assert.equal(checkGuardSource(ALLOWLIST_GRAMMAR_GUARD, 'shared/lib/private.ts', fixture).length, 1);
    assert.deepEqual(checkGuardSource(ALLOWLIST_GRAMMAR_GUARD, 'tools/lib/source-guard.ts', 'const rows = parseGuardAllowlist(text);'), []);
  });
});
