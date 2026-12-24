import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { ALLOWLIST_ROW_GRAMMAR_GUARD } from './allowlist-row-grammar-guard.ts';

describe('allowlist row grammar guard', () => {
  it('flags private parser function declarations', () => {
    const findings = checkGuardSource(
      ALLOWLIST_ROW_GRAMMAR_GUARD,
      'shared/lib/fixture.ts',
      'export function parseFooAllowlist(text: string) { return text; }\n',
    );
    assert.deepEqual(findings.map((finding) => finding.pattern), ['private-allowlist-parser-declaration']);
  });

  it('flags a private row-grammar regex literal, such as the deleted ratchetCountEntry match', () => {
    const findings = checkGuardSource(
      ALLOWLIST_ROW_GRAMMAR_GUARD,
      'shared/lib/fixture.ts',
      'const match = /^(\\S+)\\s+(\\d+)$/.exec(body);\n',
    );
    assert.deepEqual(findings.map((finding) => finding.pattern), ['private-allowlist-row-regex']);
  });

  it('does not flag ordinary code that merely mentions non-whitespace or digit groups separately', () => {
    const findings = checkGuardSource(
      ALLOWLIST_ROW_GRAMMAR_GUARD,
      'shared/lib/fixture.ts',
      'function f(x: string) { return /(\\S+)/.test(x); }\n',
    );
    assert.deepEqual(findings, []);
  });

  it('does not flag an unrelated log-line regex that happens to pair a \\S+ and a \\d+ group', () => {
    const findings = checkGuardSource(
      ALLOWLIST_ROW_GRAMMAR_GUARD,
      'shared/lib/fixture.ts',
      'const match = line.match(/(\\S+)\\s+\\u2192\\s+Re-running failed ready checks for PR #(\\d+)/);\n',
    );
    assert.deepEqual(findings, []);
  });
});
