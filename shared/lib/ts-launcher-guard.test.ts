import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource } from '../../tools/lib/source-guard.ts';
import { TS_LAUNCHER_GUARD } from './ts-launcher-guard.ts';

const patternsOf = (file: string, source: string) =>
  checkGuardSource(TS_LAUNCHER_GUARD, file, source).map((f) => f.pattern);

describe('ts-launcher guard — forbidden shell invocations (HOK-3692)', () => {
  it('flags npx tsx', () => {
    assert.deepEqual(
      patternsOf('shared/lib/some-file.sh', 'npx tsx "$TOOLS_DIR/my-tool.ts"\n'),
      ['npx-tsx'],
    );
  });

  it('flags node --import tsx', () => {
    assert.deepEqual(
      patternsOf('shared/lib/agent-adapters.sh', 'node --import tsx "$tool"\n'),
      ['node-import-tsx'],
    );
  });

  it('flags node --import followed by a variable', () => {
    // Protects: a site that passes a variable as the tsx import specifier
    // (e.g. node --import $TSX_PATH ...) must still be caught.
    assert.deepEqual(
      patternsOf('shared/lib/wavemill-monitor.sh', 'node --import $TSX_PATH "$tool"\n'),
      ['node-import-tsx'],
    );
  });

  it('flags node --import= (equals form)', () => {
    assert.deepEqual(
      patternsOf('shared/lib/agent-adapters.sh', 'node --import=tsx "$tool"\n'),
      ['node-import-tsx'],
    );
  });

  it('flags node --experimental-strip-types', () => {
    assert.deepEqual(
      patternsOf('shared/lib/task-progress.sh', 'node --experimental-strip-types "$tool"\n'),
      ['node-strip-types'],
    );
  });

  it('does not flag wavemill_run_tool calls', () => {
    assert.deepEqual(
      patternsOf('shared/lib/wavemill-monitor.sh', 'wavemill_run_tool "my-tool.ts"\n'),
      [],
    );
  });

  it('does not flag npx in non-shell contexts', () => {
    // Guard only applies to sh-language files; TS files are not checked for these patterns.
    assert.deepEqual(
      patternsOf('shared/lib/some-lib.ts', 'exec("npx tsx my-tool.ts")\n'),
      [],
    );
  });

  it('allows suppressed lines with allow-ts-launcher comment', () => {
    // Verifies the suppression mechanism: a comment on the preceding line
    // with the marker prevents the finding from firing.
    const source = [
      '# allow-ts-launcher: pane launcher string — runs in a new process',
      'node --experimental-strip-types --no-warnings "$TOOLS_DIR/tool.ts"\n',
    ].join('\n');
    assert.deepEqual(
      patternsOf('shared/lib/wavemill-startup-runner.sh', source),
      [],
    );
  });
});
