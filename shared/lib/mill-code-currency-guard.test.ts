import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { MILL_CODE_CURRENCY_GUARD } from './mill-code-currency-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const names = (file: string, source: string) =>
  checkGuardSource(MILL_CODE_CURRENCY_GUARD, file, source).map((f) => f.pattern);

describe('mill-code-currency guard — preflight-staleness-read (shell)', () => {
  it('flags jq reads of .localBehindOrigin in shell files', () => {
    assert.deepEqual(
      names('shared/lib/wavemill-startup-runner.sh', "if [[ \"$(jq -r '.localBehindOrigin' <<< \"$json\")\" -gt 0 ]]; then"),
      ['preflight-staleness-read'],
    );
  });

  it('flags jq reads of other local* staleness fields', () => {
    for (const field of ['localAheadOfOrigin', 'localCheckedOut', 'localCheckoutPath', 'localFastForwarded']) {
      const findings = names('shared/lib/wavemill-mill.sh', `result="$(jq -r '.${field}' <<< "$json")"`);
      assert.equal(findings.length, 1, `expected 1 finding for .${field}`);
      assert.equal(findings[0], 'preflight-staleness-read', `.${field}`);
    }
  });

  it('ignores whole-line comments naming the staleness fields', () => {
    assert.deepEqual(
      names('shared/lib/foo.sh', '# read .localBehindOrigin to decide restart\n'),
      [],
    );
  });

  it('honours the allow-mill-code-currency suppression on the line above', () => {
    assert.deepEqual(
      names(
        'shared/lib/foo.sh',
        "# allow-mill-code-currency: test for diagnostics\njq '.localBehindOrigin' <<< \"$json\"\n",
      ),
      [],
    );
  });
});

describe('mill-code-currency guard — preflight-staleness-field (TypeScript)', () => {
  it('flags .localBehindOrigin access in TypeScript', () => {
    assert.deepEqual(
      names('tools/foo.ts', 'const behind = staleness.localBehindOrigin;'),
      ['preflight-staleness-field'],
    );
  });

  it('flags other local* fields in TypeScript', () => {
    for (const field of ['localAheadOfOrigin', 'localCheckedOut', 'localFastForwarded']) {
      const findings = names('tools/foo.ts', `if (staleness.${field}) {`);
      assert.equal(findings.length, 1, `expected 1 finding for .${field}`);
    }
  });

  it('ignores TypeScript staleness field access in a comment', () => {
    assert.deepEqual(
      names('tools/foo.ts', '// staleness.localBehindOrigin is not safe to read here\n'),
      [],
    );
  });
});

describe('mill-code-currency guard — install-git-revision (both languages)', () => {
  it('flags WAVEMILL_INSTALL_DIR combined with rev-parse in shell', () => {
    assert.deepEqual(
      names('shared/lib/foo.sh', 'sha="$(git -C "$WAVEMILL_INSTALL_DIR" rev-parse HEAD)"'),
      ['install-git-revision'],
    );
  });

  it('flags resolveWavemillInstallDir() combined with rev-parse in TypeScript', () => {
    assert.deepEqual(
      // allow-template-curly: the ${...} is a literal guard-test sample line, not interpolation
      names('tools/foo.ts', "const sha = execSync(`git -C '${resolveWavemillInstallDir()}' rev-parse HEAD`);"),
      ['install-git-revision'],
    );
  });

  it('ignores whole-line comments naming install + rev-parse', () => {
    assert.deepEqual(
      names('tools/foo.ts', '// git -C $WAVEMILL_INSTALL_DIR rev-parse HEAD returns the install sha\n'),
      [],
    );
  });
});

describe('mill-code-currency guard — repository', () => {
  it('passes at HEAD: no private mill-code currency comparisons remain', () => {
    const result = runSourceGuard(MILL_CODE_CURRENCY_GUARD, repoRoot);
    assert.deepEqual(result.findings, [], formatGuardResult(MILL_CODE_CURRENCY_GUARD, result));
  });
});
