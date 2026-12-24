import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { ALLOWLIST_GRAMMAR_GUARD } from './allowlist-grammar-guard.ts';

describe('allowlist grammar guard', () => {
  it('flags private parser function declarations', () => {
    const findings = checkGuardSource(
      ALLOWLIST_GRAMMAR_GUARD,
      'shared/lib/fixture.ts',
      'export function parseFooAllowlist(text: string) { return text; }\n',
    );
    assert.deepEqual(findings.map((finding) => finding.pattern), ['private-allowlist-parser-declaration']);
  });
});
