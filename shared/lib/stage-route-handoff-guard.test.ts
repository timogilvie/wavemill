import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGuardSource, runSourceGuard } from '../../tools/lib/source-guard.ts';
import { STAGE_ROUTE_HANDOFF_GUARD } from './stage-route-handoff-guard.ts';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = join(dirname(__filename), '..', '..');

const patternsOf = (file: string, source: string) =>
  checkGuardSource(STAGE_ROUTE_HANDOFF_GUARD, file, source).map((f) => f.pattern);

describe('stage-route-handoff guard — raw expanded-route writes (HOK-3811)', () => {
  it('flags writeFileSync(result.outputFile, ...) — original bug form', () => {
    assert.deepEqual(
      patternsOf(
        'tools/route-tasks.ts',
        'writeFileSync(result.outputFile, JSON.stringify(result.decision, null, 2))\n',
      ),
      ['raw-expanded-route-write-result-outputFile'],
    );
  });

  it('flags writeFileSync with literal .post-expansion-route.json path', () => {
    assert.deepEqual(
      patternsOf(
        'tools/some-tool.ts',
        "writeFileSync('.post-expansion-route.json', JSON.stringify(data))\n",
      ),
      ['raw-expanded-route-write-literal-path'],
    );
  });

  it('flags writeFile with literal post-expansion-route.json path', () => {
    assert.deepEqual(
      patternsOf(
        'shared/lib/some-lib.ts',
        'await writeFile("some-dir/.post-expansion-route.json", content)\n',
      ),
      ['raw-expanded-route-write-literal-path'],
    );
  });

  it('does not flag writeExpandedRouteCarryingOverrides calls', () => {
    assert.deepEqual(
      patternsOf(
        'tools/route-tasks.ts',
        'await writeExpandedRouteCarryingOverrides(featureDir, result.decision)\n',
      ),
      [],
    );
  });

  it('does not flag writeFileSync with unrelated output file', () => {
    assert.deepEqual(
      patternsOf(
        'tools/some-tool.ts',
        'writeFileSync(outputPath, JSON.stringify(data))\n',
      ),
      [],
    );
  });

  it('does not flag comment-only lines', () => {
    assert.deepEqual(
      patternsOf(
        'tools/route-tasks.ts',
        '// writeFileSync(result.outputFile, JSON.stringify(...))\n',
      ),
      [],
    );
  });

  it('suppression marker silences finding', () => {
    const source = [
      '// allow-stage-route-handoff: legacy path in migration helper',
      'writeFileSync(result.outputFile, JSON.stringify(data))\n',
    ].join('\n');
    assert.deepEqual(patternsOf('tools/route-tasks.ts', source), []);
  });

  it('does not flag shell files', () => {
    assert.deepEqual(
      patternsOf(
        'shared/lib/wavemill-common.sh',
        'writeFileSync(result.outputFile, json_data)\n',
      ),
      [],
    );
  });

  it('real repo passes the guard', () => {
    const result = runSourceGuard(STAGE_ROUTE_HANDOFF_GUARD, repoRoot);
    assert.ok(result.ok, `guard found violations:\n${result.findings.map((f) => `  ${f.file}:${f.line} — ${f.pattern}`).join('\n')}`);
  });
});
