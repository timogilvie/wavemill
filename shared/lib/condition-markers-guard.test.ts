import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGuardSource, formatGuardResult, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { CONDITION_MARKERS_GUARD } from './condition-markers-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const patternsOf = (file: string, source: string) =>
  checkGuardSource(CONDITION_MARKERS_GUARD, file, source).map((finding) => finding.pattern);

describe('condition-markers guard — forbidden shapes', () => {
  it('flags a raw shell write of the eval-failure decision record (HOK-3452)', () => {
    assert.ok(
      patternsOf('shared/lib/scratch.sh', 'printf \'%s\\n\' "$decision" > "$fd/.eval-failure-decision.json"\n')
        .includes('raw-eval-failure-decision-write'),
    );
  });

  it('flags a raw TypeScript write of the eval-failure decision record', () => {
    assert.ok(
      patternsOf('shared/lib/scratch.ts', "writeFileSync(join(dir, '.eval-failure-decision.json'), body);\n")
        .includes('raw-eval-failure-decision-write'),
    );
  });

  it('flags a direct read of the eval-failure decision record', () => {
    assert.deepEqual(
      patternsOf('shared/lib/scratch.sh', 'cat "$fd/.eval-failure-decision.json"\n'),
      ['private-eval-failure-decision-read'],
    );
  });
});

describe('condition-markers guard — held cleanup verdicts', () => {
  it('flags a private last-checked epoch for a retained task', () => {
    assert.deepEqual(
      patternsOf('shared/lib/scratch.sh', 'printf \'%s\\n\' "$now" > "$STATE_DIR/.retained-check-last-at"\n'),
      ['private-retained-check-epoch'],
    );
    assert.deepEqual(
      patternsOf('shared/lib/scratch.sh', 'monitor_retained_check_throttled "$issue" && return 0\n'),
      ['private-retained-check-epoch'],
    );
  });

  it('flags a local skip branch keyed on the held dispositions', () => {
    assert.deepEqual(
      patternsOf('shared/lib/scratch.sh', 'case "$disposition" in\n  retained|needs-user)\n    printf skip\n    ;;\nesac\n'),
      ['held-disposition-skip-branch'],
    );
  });

  it('flags a retain arm that warns and returns non-zero', () => {
    const source = [
      'case "$action" in',
      '  retain)',
      '    log_warn "$issue cleanup verdict retain; keeping task state"',
      '    return 1',
      '    ;;',
      'esac',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('shared/lib/scratch.sh', source), ['held-verdict-warn-return-one']);
  });

  it('allows a retain arm that returns success and a failure arm that returns non-zero', () => {
    const source = [
      'case "$action" in',
      '  retain)',
      '    set_window_attention_state "$win" "needs-user"',
      '    return 0',
      '    ;;',
      '  *)',
      '    log_warn "$issue cleanup failed; keeping task state"',
      '    return 1',
      '    ;;',
      'esac',
      '',
    ].join('\n');
    assert.deepEqual(patternsOf('shared/lib/scratch.sh', source), []);
  });
});

describe('condition-markers guard — clean shapes', () => {
  it('allows a marker_write call that uses the shared filename constant', () => {
    assert.deepEqual(
      patternsOf(
        'shared/lib/wavemill-common.sh',
        // Fixture source text: the ${...} sequences are literal shell
        // expansions in the snippet under test, not TS interpolation.
        // allow-template-curly: fixture source text, not a TS interpolation
        'marker_write "${wt_dir}/features/${slug}/${EVAL_FAILURE_DECISION_MARKER}" --head "$head"\n',
      ),
      [],
    );
  });

  it('ignores whole-line comments naming the file', () => {
    assert.deepEqual(
      patternsOf('shared/lib/scratch.sh', '# printf ... > .eval-failure-decision.json is the old defect\n'),
      [],
    );
  });

  it('honours the allow-condition-markers suppression on the line and above', () => {
    assert.deepEqual(
      patternsOf(
        'shared/lib/scratch.sh',
        'cat "$fd/.eval-failure-decision.json"  # allow-condition-markers: fixture replay reads the raw record\n',
      ),
      [],
    );
  });
});

describe('condition-markers guard — repository', () => {
  it('passes at HEAD', () => {
    const result = runSourceGuard(CONDITION_MARKERS_GUARD, repoRoot);
    assert.deepEqual(result.findings, [], formatGuardResult(CONDITION_MARKERS_GUARD, result));
  });
});
