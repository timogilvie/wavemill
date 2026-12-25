import { INCIDENT_CURRENTNESS_GUARD } from '../../shared/lib/incident-currentness-guard.ts';
import assert from 'node:assert/strict';
import { STAGE_EXIT_IDENTITY_GUARD } from '../../shared/lib/stage-exit-identity-guard.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkGuardSource,
  classifyAllowlistEdit,
  collectDeclaredAllowlistFiles,
  isGuardAllowlistPath,
  isAllowlistShrink,
  formatGuardResult,
  isCommentLine,
  parseGuardAllowlist,
  runSourceGuard,
  truncate,
  type GuardSpec,
} from './source-guard.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SPEC: GuardSpec = {
  name: 'demo',
  findingNoun: 'forbidden call(s)',
  suppressionMarker: 'allow-demo',
  allowlistFile: 'tools/demo-allowlist.txt',
  invariantPaths: ['shared/lib/demo.ts'],
  patterns: [
    { name: 'ts-forbidden', description: 'forbidden() in TS', lang: 'ts', re: /\bforbidden\(/ },
    { name: 'sh-forbidden', description: 'forbidden_cmd in shell', lang: 'sh', re: /\bforbidden_cmd\b/ },
    { name: 'both-token', description: 'BAD_TOKEN anywhere', lang: 'both', re: /\bBAD_TOKEN\b/, excludePaths: ['shared/lib/token-owner.ts'] },
  ],
  structuralChecks: [{
    name: 'needs-footer',
    description: 'file must end with a FOOTER line',
    paths: ['shared/lib/structured.ts'],
    find: (text) => (text.includes('FOOTER') ? [] : [{ line: 1, detail: 'missing' }]),
  }],
  remediation: ['Use the demo helper instead.'],
};

const patternsOf = (file: string, source: string, spec: GuardSpec = SPEC) =>
  checkGuardSource(spec, file, source).map((finding) => finding.pattern);

describe('checkGuardSource — matching', () => {
  it('reports file, 1-indexed line, column anchor, pattern and trimmed text', () => {
    const [finding] = checkGuardSource(SPEC, 'shared/lib/a.ts', 'const ok = 1;\n  const x = forbidden(1);\n');
    assert.deepEqual(finding, {
      file: 'shared/lib/a.ts',
      line: 2,
      column: 13,
      pattern: 'ts-forbidden',
      description: 'forbidden() in TS',
      text: 'const x = forbidden(1);',
    });
  });

  it('dispatches patterns by language', () => {
    assert.deepEqual(patternsOf('a.ts', 'forbidden(); forbidden_cmd; BAD_TOKEN'), ['ts-forbidden', 'both-token']);
    assert.deepEqual(patternsOf('a.sh', 'forbidden(); forbidden_cmd; BAD_TOKEN'), ['sh-forbidden', 'both-token']);
    assert.deepEqual(patternsOf('a.mjs', 'forbidden()'), ['ts-forbidden']);
    assert.deepEqual(patternsOf('a.md', 'forbidden(); BAD_TOKEN'), [], 'unknown extensions are never scanned');
  });

  it('honours per-spec extension overrides', () => {
    const tsOnly: GuardSpec = { ...SPEC, shellExtensions: [], tsExtensions: ['.ts'] };
    assert.deepEqual(patternsOf('a.sh', 'forbidden_cmd', tsOnly), []);
    assert.deepEqual(patternsOf('a.js', 'forbidden()', tsOnly), []);
  });

  it('skips a pattern on its excluded paths only', () => {
    assert.deepEqual(patternsOf('shared/lib/token-owner.ts', 'BAD_TOKEN; forbidden()'), ['ts-forbidden']);
  });

  it('runs structural checks only on their listed paths', () => {
    assert.deepEqual(patternsOf('shared/lib/structured.ts', 'const a = 1;\n'), ['needs-footer']);
    assert.deepEqual(patternsOf('shared/lib/structured.ts', '// FOOTER\n'), []);
    assert.deepEqual(patternsOf('shared/lib/other.ts', 'const a = 1;\n'), []);
    const [finding] = checkGuardSource(SPEC, 'shared/lib/structured.ts', '  const a = 1;\n');
    assert.equal(finding.description, 'file must end with a FOOTER line (missing)');
    assert.equal(finding.column, 3, 'structural column defaults to the first non-blank character');
  });
});

describe('checkGuardSource — structural checks without listed paths', () => {
  const everywhere: GuardSpec = {
    ...SPEC,
    patterns: [],
    structuralChecks: [
      { name: 'any-file', description: 'TODO marker', find: (text, file) => (text.includes('TODO') ? [{ line: 1, detail: file }] : []) },
      { name: 'tools-only', description: 'TODO marker in tools', scopedPaths: ['tools/'], find: (text) => (text.includes('TODO') ? [{ line: 1 }] : []) },
    ],
  };

  it('runs on every scanned file, narrowed by scopedPaths, and passes the file to find', () => {
    assert.deepEqual(patternsOf('shared/lib/a.ts', 'TODO\n', everywhere), ['any-file']);
    assert.deepEqual(patternsOf('tools/a.ts', 'TODO\n', everywhere), ['any-file', 'tools-only']);
    assert.equal(checkGuardSource(everywhere, 'shared/lib/a.ts', 'TODO\n')[0].description, 'TODO marker (shared/lib/a.ts)');
    assert.deepEqual(patternsOf('shared/lib/a.ts', '// allow-demo: tracked elsewhere\nTODO\n', everywhere), []);
  });
});

describe('checkGuardSource — comments and suppression', () => {
  it('skips whole-line comments per language but not trailing comments', () => {
    assert.deepEqual(patternsOf('a.ts', '// forbidden()\n/* forbidden() */\n * forbidden()\n'), []);
    assert.deepEqual(patternsOf('a.sh', '# forbidden_cmd\n'), []);
    assert.deepEqual(patternsOf('a.sh', '// forbidden_cmd\n'), ['sh-forbidden'], '// is not a shell comment');
    assert.deepEqual(patternsOf('a.ts', 'forbidden(); // trailing note\n'), ['ts-forbidden']);
  });

  it('suppresses on the same line or the line directly above, not two above', () => {
    assert.deepEqual(patternsOf('a.ts', 'forbidden(); // allow-demo: reason\n'), []);
    assert.deepEqual(patternsOf('a.ts', '// allow-demo: reason\nforbidden();\n'), []);
    assert.deepEqual(patternsOf('a.sh', '# allow-demo: reason\nforbidden_cmd\n'), []);
    assert.deepEqual(patternsOf('a.ts', '// allow-demo: reason\n\nforbidden();\n'), ['ts-forbidden']);
  });

  it('suppresses structural findings at their anchor line', () => {
    assert.deepEqual(patternsOf('shared/lib/structured.ts', 'const a = 1; // allow-demo: legacy\n'), []);
  });
});

describe('helpers', () => {
  it('isCommentLine treats blank lines as code', () => {
    assert.equal(isCommentLine('   ', false), false);
    assert.equal(isCommentLine('   # x', true), true);
    assert.equal(isCommentLine('   # x', false), false);
  });

  it('truncate collapses whitespace and caps the length', () => {
    assert.equal(truncate('a   b\tc'), 'a b c');
    const long = truncate('x'.repeat(200));
    assert.equal(long.length, 160);
    assert.ok(long.endsWith('...'));
  });
});

describe('parseGuardAllowlist', () => {
  it('parses whole-file and counted entries with same-line reasons', () => {
    const parsed = parseGuardAllowlist([
      '# header comment',
      '',
      'shared/lib/a.ts  # whole file',
      'shared/lib/b.sh 3  # three sites',
      'shared/lib/c.ts',
      'shared/lib/d.ts 2',
    ].join('\n'));
    assert.deepEqual(parsed.entries, [
      { path: 'shared/lib/a.ts', reason: 'whole file', line: 3 },
      { path: 'shared/lib/b.sh', reason: 'three sites', line: 4, maxFindings: 3 },
    ]);
    assert.deepEqual(parsed.missingReason.map((entry) => entry.path), ['shared/lib/c.ts', 'shared/lib/d.ts']);
  });

  it('accepts reasonless entries when reasons are not required', () => {
    const parsed = parseGuardAllowlist('# reason above\nshared/lib/a.ts\n', false);
    assert.deepEqual(parsed.entries, [{ path: 'shared/lib/a.ts', reason: '', line: 2 }]);
    assert.deepEqual(parsed.missingReason, []);
  });
});

describe('classifyAllowlistEdit', () => {
  const row = (path: string, count?: number, reason = 'reason') =>
    `${path}${count === undefined ? '' : ` ${count}`}  # ${reason}`;

  it('classifies removal, addition, lowering, raising, and reason-only edits', () => {
    assert.deepEqual(classifyAllowlistEdit(
      [row('removed.ts', 1), row('lowered.ts', 4), row('raised.ts', 2), row('reason.ts', 3)].join('\n'),
      [row('lowered.ts', 2), row('raised.ts', 5), row('reason.ts', 3, 'updated') , row('added.ts', 1)].join('\n'),
    ), [
      { target: 'added.ts', kind: 'added' },
      { target: 'lowered.ts', kind: 'lowered' },
      { target: 'raised.ts', kind: 'raised' },
      { target: 'reason.ts', kind: 'reason-only' },
      { target: 'removed.ts', kind: 'removed' },
    ]);
  });

  it('fails closed for malformed rows and duplicate targets, with sorted output', () => {
    assert.deepEqual(classifyAllowlistEdit(
      'z.ts 2  # valid\ndup.ts 2  # first\ndup.ts 1  # duplicate',
      'z.ts 1  # valid\ndup.ts 1  # first\nmalformed.ts nope  # invalid',
    ), [
      { target: 'dup.ts', kind: 'added' },
      { target: 'malformed.ts', kind: 'added' },
      { target: 'z.ts', kind: 'lowered' },
    ]);
  });

  it('collapses a malformed row and valid row for the same target into one fail-closed edit', () => {
    assert.deepEqual(classifyAllowlistEdit(
      'same.ts 2  # valid',
      'same.ts 1  # valid\nsame.ts nope  # malformed duplicate',
    ), [{ target: 'same.ts', kind: 'added' }]);
  });

  it('ignores an unrelated malformed row that is unchanged, so it never blocks a genuine shrink', () => {
    assert.deepEqual(classifyAllowlistEdit(
      'shrink.ts 2  # valid\nstale.ts nope  # pre-existing malformed row, untouched',
      'shrink.ts 1  # valid\nstale.ts nope  # pre-existing malformed row, untouched',
    ), [{ target: 'shrink.ts', kind: 'lowered' }]);
  });

  it('classifies whole-file removal and count/unbounded transitions', () => {
    assert.deepEqual(classifyAllowlistEdit(
      [row('whole.ts'), row('to-count.ts'), row('to-unbounded.ts', 7)].join('\n'),
      [row('to-count.ts', 4), row('to-unbounded.ts')].join('\n'),
    ), [
      { target: 'to-count.ts', kind: 'lowered' },
      { target: 'to-unbounded.ts', kind: 'raised' },
      { target: 'whole.ts', kind: 'removed' },
    ]);
  });

  it('omits unchanged rows and recognizes registered allowlist paths', () => {
    assert.deepEqual(classifyAllowlistEdit(row('same.ts', 2), row('same.ts', 2)), []);
    assert.equal(isGuardAllowlistPath('tools/retry-sentinel-allowlist.txt'), true);
    assert.equal(isGuardAllowlistPath('tests/marker-clear-allowlist.txt'), true);
    assert.equal(isGuardAllowlistPath('tools/not-registered-allowlist.txt'), false);
    assert.equal(isGuardAllowlistPath('tools/guard-allowlist.md'), false);
    assert.equal(isAllowlistShrink('removed'), true);
    assert.equal(isAllowlistShrink('lowered'), true);
    assert.equal(isAllowlistShrink('raised'), false);
  });
});

describe('collectDeclaredAllowlistFiles', () => {
  it('finds a GuardSpec allowlistFile literal and a shell twin literal, skipping tests and excluded prefixes', () => {
    const repo = mkdtempSync(join(tmpdir(), 'declared-allowlists-'));
    try {
      const write = (relPath: string, contents: string) => {
        const fullPath = join(repo, relPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, contents);
      };
      execFileSync('git', ['init', '-q'], { cwd: repo });
      write('shared/lib/some-guard.ts', "export const SPEC = { allowlistFile: 'tools/some-allowlist.txt' };\n");
      write('shared/lib/some-guard.test.ts', "export const SPEC = { allowlistFile: 'tools/test-only-allowlist.txt' };\n");
      write('features/x/plan.ts', "const allowlistFile = 'tools/excluded-allowlist.txt';\n");
      write('tests/check-foo-sites.test.sh', '#!/usr/bin/env bash\nALLOWLIST="$SCRIPT_DIR/foo-sites-allowlist.txt"\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      assert.deepEqual(
        [...collectDeclaredAllowlistFiles(repo)].sort(),
        ['tests/foo-sites-allowlist.txt', 'tools/some-allowlist.txt'],
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('runSourceGuard', () => {
  let repo: string;

  function write(relPath: string, contents: string): void {
    const fullPath = join(repo, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, contents);
  }

  function track(...paths: string[]): void {
    execFileSync('git', ['add', ...paths], { cwd: repo });
  }

  function summary(spec: GuardSpec = SPEC): string[] {
    return runSourceGuard(spec, repo).findings.map((f) => `${f.file}:${f.line}:${f.pattern}`).sort();
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'source-guard-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('scans tracked files only and skips invariant, test, and excluded-prefix paths', () => {
    write('shared/lib/bad.ts', 'forbidden();\n');
    write('shared/lib/demo.ts', 'forbidden();\n');
    write('shared/lib/bad.test.ts', 'forbidden();\n');
    write('shared/lib/bad.test.sh', 'forbidden_cmd\n');
    write('tests/helper.sh', 'forbidden_cmd\n');
    write('features/x/plan.ts', 'forbidden();\n');
    write('shared/validators/gen.cjs', 'forbidden();\n');
    track('.');
    write('shared/lib/untracked.ts', 'forbidden();\n');

    const result = runSourceGuard(SPEC, repo);
    assert.deepEqual(summary(), ['shared/lib/bad.ts:1:ts-forbidden']);
    assert.equal(result.scannedFiles, 1);
    assert.equal(result.ok, false);
  });

  it('throws for an allowlistFile no GuardSpec declares, only when scanning the real repo root', () => {
    const unregisteredSpec: GuardSpec = {
      name: 'unregistered-probe',
      findingNoun: 'probe finding(s)',
      suppressionMarker: 'allow-unregistered-probe',
      allowlistFile: 'tools/not-registered-allowlist.txt',
      invariantPaths: [],
      patterns: [],
      remediation: [],
    };
    assert.throws(
      () => runSourceGuard(unregisteredSpec, repoRoot),
      /^Error: unregistered guard allowlist: tools\/not-registered-allowlist\.txt; add it to GUARD_ALLOWLIST_PATHS$/,
    );
    // A tmp repo (not the checked-out root) is never scanned for registration.
    assert.deepEqual(runSourceGuard(unregisteredSpec, repo).findings, []);
  });

  it('includeTests: true scans *.test.* files; testsOnly: true scans ONLY *.test.*', () => {
    // protects: HOK-3237 — a guard whose target is test code must be able to
    // scan test files (includeTests), and conversely a tests-only guard must
    // skip every production source so it never flags its own invariant target.
    write('shared/lib/a.test.ts', 'forbidden();\n');
    write('shared/lib/b.ts', 'forbidden();\n');
    track('.');
    const defaultSummary = runSourceGuard(SPEC, repo).findings.map((f) => f.file).sort();
    assert.deepEqual(defaultSummary, ['shared/lib/b.ts']);
    const includeSummary = runSourceGuard({ ...SPEC, includeTests: true }, repo).findings.map((f) => f.file).sort();
    assert.deepEqual(includeSummary, ['shared/lib/a.test.ts', 'shared/lib/b.ts']);
    const onlySummary = runSourceGuard({ ...SPEC, testsOnly: true }, repo).findings.map((f) => f.file).sort();
    assert.deepEqual(onlySummary, ['shared/lib/a.test.ts']);
  });

  it('honours custom excluded prefixes', () => {
    write('tests/helper.sh', 'forbidden_cmd\n');
    track('.');
    assert.deepEqual(summary({ ...SPEC, excludedPrefixes: [] }), ['tests/helper.sh:1:sh-forbidden']);
  });

  it('exempts a whole-file entry and reports reasonless entries without honouring them', () => {
    write('shared/lib/listed.ts', 'forbidden();\n');
    write('shared/lib/unexplained.ts', 'forbidden();\n');
    write(SPEC.allowlistFile, 'shared/lib/listed.ts  # legacy\nshared/lib/unexplained.ts\n');
    track('.');
    assert.deepEqual(summary(), [
      'shared/lib/unexplained.ts:1:ts-forbidden',
      'tools/demo-allowlist.txt:2:allowlist-missing-reason',
    ]);
  });

  it('enforces a count ratchet: at budget passes, above fails with every site listed', () => {
    write('shared/lib/counted.sh', 'forbidden_cmd\nforbidden_cmd\n');
    write(SPEC.allowlistFile, 'shared/lib/counted.sh 2  # two legacy sites\n');
    track('.');
    assert.equal(runSourceGuard(SPEC, repo).ok, true);

    write('shared/lib/counted.sh', 'forbidden_cmd\nforbidden_cmd\nforbidden_cmd\n');
    assert.deepEqual(summary(), [
      'shared/lib/counted.sh:1:sh-forbidden',
      'shared/lib/counted.sh:2:sh-forbidden',
      'shared/lib/counted.sh:3:sh-forbidden',
      'tools/demo-allowlist.txt:1:allowlist-count-exceeded',
    ]);
  });

  it('reports over-allowing entries so the list only shrinks', () => {
    write('shared/lib/counted.sh', 'forbidden_cmd\n');
    write('shared/lib/clean.ts', 'ok();\n');
    write('shared/lib/demo.ts', 'forbidden();\n');
    write(SPEC.allowlistFile, [
      'shared/lib/counted.sh 3  # fewer sites than budget',
      'shared/lib/clean.ts  # no findings left',
      'shared/lib/gone.ts  # file removed',
      'shared/lib/demo.ts  # invariant source must not be listed',
      '',
    ].join('\n'));
    track('.');
    const result = runSourceGuard(SPEC, repo);
    assert.deepEqual(result.findings.map((f) => `${f.line}:${f.pattern}`), [
      '1:allowlist-stale',
      '2:allowlist-stale',
      '3:allowlist-stale',
      '4:allowlist-stale',
    ]);
    assert.match(result.findings[0].description, /lower its allowlist count from 3 to 1/);
    assert.match(result.findings[2].description, /does not exist/);
  });

  it('skips the ratchet and whole-file scans when ratchet is off', () => {
    write('shared/lib/clean.ts', 'ok();\n');
    write(SPEC.allowlistFile, 'shared/lib/clean.ts  # stale but tolerated\n');
    track('.');
    const result = runSourceGuard({ ...SPEC, ratchet: false }, repo);
    assert.equal(result.ok, true);
    assert.equal(result.scannedFiles, 0, 'a whole-file entry is not scanned without the ratchet');
  });

  it('treats a missing allowlist as empty', () => {
    write('shared/lib/clean.ts', 'ok();\n');
    track('.');
    assert.deepEqual(runSourceGuard(SPEC, repo), { ok: true, scannedFiles: 1, findings: [] });
  });

  it('fails when an invariant doc does not exist in the repo that defines the guard', () => {
    write('shared/lib/clean.ts', 'ok();\n');
    track('.');
    // The doc is resolved against this checkout, not the scanned repo, so a
    // fixture repo carries the offenders without carrying the documentation.
    const withDocs = { ...SPEC, invariantDocs: ['docs/invariants/failure-policy.md'] };
    assert.equal(runSourceGuard(withDocs, repo).ok, true);

    const missing = { ...SPEC, invariantDocs: ['docs/invariants/gone.md'] };
    assert.deepEqual(summary(missing), ['docs/invariants/gone.md:1:missing-invariant-doc']);
  });
});

describe('formatGuardResult', () => {
  it('prints an ok line with the scanned-file count', () => {
    assert.equal(formatGuardResult(SPEC, { ok: true, scannedFiles: 7, findings: [] }), 'demo: ok (7 files scanned)');
  });

  it('lists findings with remediation, allowlist and suppression instructions', () => {
    const output = formatGuardResult(SPEC, {
      ok: false,
      scannedFiles: 2,
      findings: [{ file: 'shared/lib/a.ts', line: 4, column: 9, pattern: 'ts-forbidden', description: 'forbidden() in TS', text: 'forbidden()' }],
    });
    assert.match(output, /^demo: found 1 forbidden call\(s\):/);
    assert.match(output, /1\. shared\/lib\/a\.ts:4:9 \[ts-forbidden\] forbidden\(\) in TS\n {3}forbidden\(\)/);
    assert.match(output, /Use the demo helper instead\./);
    assert.match(output, /tools\/demo-allowlist\.txt/);
    assert.match(output, /\/\/ allow-demo: <reason>/);
    assert.doesNotMatch(output, /Full invariant:/, 'no pointer without invariantDocs');
  });

  it('sends the reader to the full invariant text when the spec names one', () => {
    const output = formatGuardResult({ ...SPEC, invariantDocs: ['docs/invariants/demo.md'] }, {
      ok: false,
      scannedFiles: 1,
      findings: [{ file: 'shared/lib/a.ts', line: 1, column: 1, pattern: 'ts-forbidden', description: 'forbidden() in TS', text: 'forbidden()' }],
    });
    assert.match(output, /Full invariant: docs\/invariants\/demo\.md/);
    assert.ok(
      output.indexOf('Full invariant:') < output.indexOf('Use the demo helper instead.'),
      'the pointer precedes the remediation',
    );
  });
});

describe('runGuardCli (via a tools/check-* wrapper)', () => {
  it('exits 0 with the ok line on a clean repo and 1 with findings on stderr otherwise', () => {
    const repo = mkdtempSync(join(tmpdir(), 'source-guard-cli-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      mkdirSync(join(repo, 'shared', 'lib'), { recursive: true });
      writeFileSync(join(repo, 'shared/lib/clean.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      const tool = join(repoRoot, 'tools', 'check-failure-policy.ts');

      const clean = spawnSync(process.execPath, [tool, repo], { encoding: 'utf-8' });
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stdout, /^failure-policy: ok \(1 files scanned\)/);

      writeFileSync(join(repo, 'shared/lib/parks.ts'), 'export const c = { retryable: false };\n');
      execFileSync('git', ['add', '.'], { cwd: repo });
      const failing = spawnSync(process.execPath, [tool, repo], { encoding: 'utf-8' });
      assert.equal(failing.status, 1);
      assert.match(failing.stderr, /shared\/lib\/parks\.ts:1:\d+ \[non-retryable-classification\]/);
      assert.match(failing.stderr, /allow-failure-policy: <reason>/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// protects: new stage readers/launchers cannot bypass the primitives that recover native crashes.
it('guards native execution against private timestamp/statistics and unbounded coding', () => {
  const check = (file: string, source: string) => checkGuardSource(STAGE_EXIT_IDENTITY_GUARD, file, source);
  assert.equal(check('stage.sh', 'started_epoch="$(date -d "$started_at" +%s)"')[0]?.pattern, 'private-stage-timestamp');
  assert.equal(check('patch.ts', 'const table = buildLcsTable(before, after);')[0]?.pattern, 'quadratic-patch-statistics');
  assert.equal(check('shared/lib/native-agent/launch-coding.ts', 'runWavemillLoop({ model, convertToLlm: convert });')[0]?.pattern, 'unbounded-native-coding');
  assert.deepEqual(check('stage.sh', 'started_epoch="$(wavemill_iso8601_to_epoch "$started_at")"'), []);
  assert.deepEqual(check('shared/lib/native-agent/launch-coding.ts', 'runWavemillLoop({ model, budget: { maxCostUsd: 5 }, convertToLlm: convert });'), []);
  // HOK-3492: a production loop launch that never supplies the task spend limit is flagged.
  assert.equal(
    check('shared/lib/native-agent/launch-coding.ts', 'runWavemillLoop({ model, budget: limits, convertToLlm: convert });')
      .find(finding => finding.pattern === 'missing-task-spend-limit')?.pattern,
    'missing-task-spend-limit',
  );
});

it('rejects private job readers and observed-presence recovery bypasses', () => {
  const check = (source: string) => checkGuardSource(INCIDENT_CURRENTNESS_GUARD, 'consumer.ts', source);
  assert.equal(check('function readJobs(repoDir: string) { return []; }')[0]?.pattern, 'private-job-reader');
  assert.equal(check('const success = resultExists(repoDir, job.resultPath);')[0]?.pattern, 'result-presence-recovery');
  assert.equal(check('if (observedFingerprints.has(record.fingerprint)) continue;')[0]?.pattern, 'observed-skips-recovery');
  assert.deepEqual(check('const current = reconcileIncidentForFiling(record, repoDir);'), []);
});

// protects: coding recovery cannot regain the planning fallback or private challenger identity selection.
it('rejects private recovery identity and coding-to-planning fallback', () => {
  for (const source of ['resolve_challenger_transient_retry_launch_intent() {', 'retry_phase="planning"']) {
    assert.ok(checkGuardSource(STAGE_EXIT_IDENTITY_GUARD, 'shared/lib/wavemill-monitor.sh', source)
      .some(finding => finding.pattern === 'private-recovery-contract'));
  }
});

// protects: a read-only launcher cannot omit or override the shared final synthesis option.
it('requires terminal synthesis on planning/review loop calls and shared configurations', () => {
  const file = 'shared/lib/native-agent/launch-planning.ts';
  const findings = (source: string) => checkGuardSource(STAGE_EXIT_IDENTITY_GUARD, file, source)
    .filter(finding => finding.pattern === 'missing-readonly-terminal-synthesis');
  assert.equal(findings('runWavemillLoop({ model });').length, 1);
  assert.equal(findings('const config = { model }; runWavemillLoop(config);').length, 1);
  const shared = 'const config = { terminalSynthesis: { prompt: "Finish" } };';
  assert.equal(findings(shared + 'runWavemillLoop(config); runWavemillLoop({ ...config, context });').length, 0);
  assert.equal(findings(shared + 'runWavemillLoop({ ...config, terminalSynthesis: undefined });').length, 1);
  assert.equal(findings(shared + 'const disabled = { terminalSynthesis: undefined }; runWavemillLoop({ ...config, ...disabled });').length, 1);
  assert.equal(findings(shared + 'const other = { context }; runWavemillLoop({ ...config, ...other });').length, 0);
  assert.equal(findings('nativeReviewDeps.runWavemillLoop({ terminalSynthesis: { prompt: "Finish" } });').length, 0);
});
