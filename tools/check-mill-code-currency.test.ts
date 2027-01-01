import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, runSourceGuard } from './lib/source-guard.ts';
import { MILL_CODE_CURRENCY_GUARD } from '../shared/lib/mill-code-currency-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const patternsOf = (file: string, source: string) =>
  checkGuardSource(MILL_CODE_CURRENCY_GUARD, file, source).map((f) => f.pattern);

describe('check-mill-code-currency guard (HOK-3749)', () => {
  it('fires on a resurrected startup warn reading preflight staleness', () => {
    const source = `behind="$(printf '%s' "$JSON" | jq -r '.localBehindOrigin // empty')"\n`;
    assert.deepEqual(patternsOf('shared/lib/wavemill-mill.sh', source), ['preflight-staleness-read']);
  });

  it('fires on a TypeScript read of localCheckedOut', () => {
    const source = 'if (preflight.localCheckedOut && preflight.localBehindOrigin > 0) warn();\n';
    assert.deepEqual(patternsOf('tools/startup.ts', source), ['preflight-staleness-field']);
  });

  it('fires on a private install HEAD read in shell and TypeScript', () => {
    assert.deepEqual(
      patternsOf('shared/lib/wavemill-monitor.sh', 'sha="$(git -C "$WAVEMILL_INSTALL_DIR" rev-parse HEAD)"\n'),
      ['install-git-revision'],
    );
    assert.deepEqual(
      patternsOf('shared/lib/x.ts', "execFileSync('git', ['-C', resolveWavemillInstallDir(), 'rev-list', 'HEAD..origin/main']);\n"),
      ['install-git-revision'],
    );
  });

  it('honours the suppression marker', () => {
    const source = [
      '  # allow-mill-code-currency: the one millCodeSha writer',
      '  sha="$(git -C "$WAVEMILL_INSTALL_DIR" rev-parse --verify -q HEAD)"',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('shared/lib/wavemill-mill.sh', source), []);
  });

  it('finds nothing in the repository', () => {
    const result = runSourceGuard(MILL_CODE_CURRENCY_GUARD, repoRoot);
    assert.deepEqual(result.findings, []);
    assert.ok(result.scannedFiles > 0);
  });
});
