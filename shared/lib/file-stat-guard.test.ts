// Guard test for file-stat reader (HOK-3767).
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { FILE_STAT_GUARD } from './file-stat-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');

describe('FILE_STAT_GUARD', () => {
  it('flags bare stat -f in shell code', () => {
    const code = `
      mtime=$(stat -f %m "$file" 2>/dev/null)
    `;
    const findings = checkGuardSource(FILE_STAT_GUARD, 'test.sh', code);
    assert.ok(findings.length > 0, 'should flag bare stat -f');
  });

  it('flags bare stat -c in shell code', () => {
    const code = `
      mtime=$(stat -c %Y "$file" 2>/dev/null)
    `;
    const findings = checkGuardSource(FILE_STAT_GUARD, 'test.sh', code);
    assert.ok(findings.length > 0, 'should flag bare stat -c');
  });

  it('allows stat -f in wavemill-worktree-deps.sh (permission bits)', () => {
    const code = `
      mode=$(stat -f %A "$dir" 2>/dev/null)
    `;
    const findings = checkGuardSource(FILE_STAT_GUARD, 'shared/lib/wavemill-worktree-deps.sh', code);
    assert.deepEqual(findings, [], 'should not flag permission bits in wavemill-worktree-deps.sh');
  });

  it('passes at HEAD', () => {
    const result = runSourceGuard(FILE_STAT_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
  });
});
