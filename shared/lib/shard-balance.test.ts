/**
 * Tests for shard-balance preflight logic (HOK-2939): ci.yml shard-count
 * parsing, weights-manifest validation, and the
 * end-to-end balance check with its stale-entry and indivisible-hotspot paths.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkJobMembership,
  checkShardBalance,
  formatShardBalance,
  loadWeightsManifest,
  parseCertificationJobTests,
  parseShardCount,
} from './shard-balance.ts';
import { discoverTestSuites } from './test-discovery.ts';

const FIXTURE_WORKFLOW = `name: CI

jobs:
  shell:
    name: Shell Tests (shard \${{ matrix.shard }}/3)
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
  unit:
    name: Unit Tests (shard \${{ matrix.shard }}/5)
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4, 5]
  custom:
    name: Custom Harness Tests (shard \${{ matrix.shard }}/3)
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
  journeys:
    name: Golden Journey (shard \${{ matrix.shard }}/2)
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2]
  smoke:
    name: Smoke and Config Tests
`;

interface FixtureOptions {
  shellTests?: string[];
  unitTests?: string[];
  customTs?: string[];
  customSh?: string[];
  journeyTests?: string[];
  manifest?: unknown;
  workflow?: string;
}

function withFixtureRepo(options: FixtureOptions, fn: (repoDir: string) => void): void {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), 'shard-balance-'));
  try {
    mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });
    const unitTests = options.unitTests ?? ['shared/lib/a.test.ts', 'shared/lib/b.test.ts', 'tools/c.test.ts', 'tools/d.test.ts', 'tools/e.test.ts'];
    const customTs = options.customTs ?? [
      'shared/lib/x.test.ts',
      'shared/lib/y.test.ts',
      'shared/lib/z.test.ts',
      'shared/lib/q.test.ts',
      'shared/lib/r.test.ts',
    ];
    const customSh = options.customSh ?? ['tests/w.test.sh'];
    const shellTests = options.shellTests ?? ['s-a.test.sh', 's-b.test.sh', 's-c.test.sh', 's-d.test.sh', 's-e.test.sh', 's-f.test.sh'];
    const journeyTests = options.journeyTests ?? ['j-alpha', 'j-beta', 'j-gamma', 'j-delta'];
    // Suite membership is discovered from the files themselves (HOK-3466).
    const writeTest = (file: string, content: string): void => {
      mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
      writeFileSync(path.join(repoDir, file), content);
    };
    for (const file of shellTests) writeTest(`tests/${file}`, '#!/usr/bin/env bash\n');
    for (const file of unitTests) writeTest(file, '');
    for (const file of customTs) writeTest(file, '// wavemill-test-suite: custom\n');
    for (const file of customSh) writeTest(file, '#!/usr/bin/env bash\n# wavemill-test-suite: custom\n');
    for (const name of journeyTests) writeTest(`tests/journeys/${name}.journey.sh`, '#!/usr/bin/env bash\n');
    writeFileSync(path.join(repoDir, '.github', 'workflows', 'ci.yml'), options.workflow ?? FIXTURE_WORKFLOW);
    const manifest = options.manifest ?? { version: 1, defaultMs: 30000, sources: [], suites: { unit: {}, custom: {}, journeys: {} } };
    writeFileSync(path.join(repoDir, 'tests', 'ci-test-weights.json'), JSON.stringify(manifest));
    fn(repoDir);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
}

test('parseShardCount reads matrix shard lists per job', () => {
  assert.equal(parseShardCount(FIXTURE_WORKFLOW, 'shell'), 3);
  assert.equal(parseShardCount(FIXTURE_WORKFLOW, 'unit'), 5);
  assert.equal(parseShardCount(FIXTURE_WORKFLOW, 'custom'), 3);
  assert.equal(parseShardCount(FIXTURE_WORKFLOW, 'journeys'), 2);
  assert.equal(parseShardCount(FIXTURE_WORKFLOW, 'smoke'), null);
  assert.equal(parseShardCount(FIXTURE_WORKFLOW, 'nonexistent'), null);
});

test('loadWeightsManifest rejects malformed manifests with diagnostics', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'weights-'));
  try {
    const manifestPath = path.join(dir, 'w.json');
    writeFileSync(manifestPath, 'not json');
    assert.throws(() => loadWeightsManifest(manifestPath), /not valid JSON/);
    writeFileSync(manifestPath, JSON.stringify({ version: 2, defaultMs: 1, suites: {} }));
    assert.throws(() => loadWeightsManifest(manifestPath), /version/);
    writeFileSync(manifestPath, JSON.stringify({ version: 1, defaultMs: 0, suites: {} }));
    assert.throws(() => loadWeightsManifest(manifestPath), /defaultMs/);
    writeFileSync(manifestPath, JSON.stringify({ version: 1, defaultMs: 1000 }));
    assert.throws(() => loadWeightsManifest(manifestPath), /suites/);
    writeFileSync(manifestPath, JSON.stringify({ version: 1, defaultMs: 1000, suites: { unit: { 'a.test.ts': -5 } } }));
    assert.throws(() => loadWeightsManifest(manifestPath), /a\.test\.ts/);
    assert.throws(() => loadWeightsManifest(path.join(dir, 'absent.json')), /cannot read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkShardBalance passes on a balanced fixture', () => {
  withFixtureRepo({}, (repoDir) => {
    const result = checkShardBalance(repoDir);
    assert.equal(result.ok, true, formatShardBalance(result));
    assert.equal(result.suites.length, 4);
    const unit = result.suites.find((suite) => suite.suite === 'unit')!;
    assert.equal(unit.shardCount, 5);
    // Every registered test assigned exactly once.
    const assigned = unit.partition.shards.flatMap((shard) => shard.files).sort();
    assert.deepEqual(assigned, [...unit.partition.shards.flatMap((s) => s.files)].sort());
    assert.equal(assigned.length, unit.testCount);
  });
});

test('checkShardBalance fails on stale manifest entries with names', () => {
  withFixtureRepo(
    {
      manifest: {
        version: 1,
        defaultMs: 30000,
        sources: [],
        suites: { unit: { 'shared/lib/deleted.test.ts': 5000 }, custom: {} },
      },
    },
    (repoDir) => {
      const result = checkShardBalance(repoDir);
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /stale weights/);
      assert.match(result.problems.join('\n'), /deleted\.test\.ts/);
    }
  );
});

// The divisible-overload failure path of analyzeBalance is covered directly in
// test-partitioner.test.ts (LPT rarely produces one organically).
test('checkShardBalance excuses a named indivisible hotspot', () => {
  // Hotspot: one 300s test among 10s tests on 3 shards -> excused and named.
  withFixtureRepo(
    {
      unitTests: ['big.test.ts', 's1.test.ts', 's2.test.ts', 's3.test.ts', 's4.test.ts', 's5.test.ts'],
      workflow: FIXTURE_WORKFLOW.replace('shard: [1, 2, 3, 4, 5]', 'shard: [1, 2, 3]'),
      manifest: {
        version: 1,
        defaultMs: 10000,
        sources: [],
        suites: {
          unit: { 'big.test.ts': 300000, 's1.test.ts': 10000, 's2.test.ts': 10000, 's3.test.ts': 10000, 's4.test.ts': 10000, 's5.test.ts': 10000 },
          custom: {},
        },
      },
    },
    (repoDir) => {
      const result = checkShardBalance(repoDir);
      const unit = result.suites.find((suite) => suite.suite === 'unit')!;
      assert.equal(unit.problems.length, 0, unit.problems.join('\n'));
      assert.match(unit.notes.join('\n'), /indivisible test "big\.test\.ts"/);
      const message = formatShardBalance(result);
      assert.match(message, /big\.test\.ts/);
    }
  );
});

test('checkShardBalance reports malformed workflow matrix as a problem', () => {
  withFixtureRepo({ workflow: 'name: CI\n\njobs:\n  smoke:\n    name: Smoke\n' }, (repoDir) => {
    const result = checkShardBalance(repoDir);
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /could not parse shard matrix/);
  });
});

// REQ-F6: cross-job membership check.
function withMembershipRepo(fn: (repoDir: string) => void): string {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), 'membership-'));
  try {
    mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });
    writeFileSync(path.join(repoDir, '.github', 'workflows', 'ci.yml'), FIXTURE_WORKFLOW);
    fn(repoDir);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
  return repoDir;
}

test('parseCertificationJobTests parses the cert runner as data', () => {
  withMembershipRepo((repoDir) => {
    writeFileSync(
      path.join(repoDir, 'tests', 'native-launch-certification.test.sh'),
      '#!/usr/bin/env bash\n'
        + '# wavemill-test-suite: standalone\n'
        + 'run_check "A" \\\n  bash tests/launch-native-planning-phase.test.sh\n'
        + 'bash tests/some-other.test.sh\n',
    );
    assert.deepEqual(parseCertificationJobTests(repoDir), [
      'tests/launch-native-planning-phase.test.sh',
      'tests/some-other.test.sh',
    ]);
  });
});

test('checkJobMembership flags a repeat without an overlap entry', () => {
  withMembershipRepo((repoDir) => {
    writeFileSync(path.join(repoDir, 'tests', 'foo.test.sh'), '#!/usr/bin/env bash\n');
    writeFileSync(
      path.join(repoDir, 'tests', 'native-launch-certification.test.sh'),
      '#!/usr/bin/env bash\n# wavemill-test-suite: standalone\nbash tests/foo.test.sh\n',
    );
    const suites = discoverTestSuites(repoDir);
    const report = checkJobMembership(repoDir, suites);
    assert.ok(
      report.problems.some((p) => /foo\.test\.sh runs in shell, certification without a reason/.test(p)),
      `problems: ${report.problems.join(' | ')}`,
    );
  });
});

test('checkJobMembership accepts a repeat with a matching overlap entry', () => {
  withMembershipRepo((repoDir) => {
    writeFileSync(path.join(repoDir, 'tests', 'foo.test.sh'), '#!/usr/bin/env bash\n');
    writeFileSync(
      path.join(repoDir, 'tests', 'native-launch-certification.test.sh'),
      '#!/usr/bin/env bash\n# wavemill-test-suite: standalone\nbash tests/foo.test.sh\n',
    );
    writeFileSync(
      path.join(repoDir, 'tests', 'ci-job-overlap.txt'),
      'tests/foo.test.sh certification reads WAVEMILL_NATIVE_CERTIFICATION_ROOT for store behaviour\n',
    );
    const suites = discoverTestSuites(repoDir);
    const report = checkJobMembership(repoDir, suites);
    assert.equal(
      report.problems.length,
      0,
      `expected no problems, got: ${report.problems.join(' | ')}`,
    );
  });
});

test('checkJobMembership flags a stale overlap entry', () => {
  withMembershipRepo((repoDir) => {
    writeFileSync(path.join(repoDir, 'tests', 'foo.test.sh'), '#!/usr/bin/env bash\n');
    writeFileSync(
      path.join(repoDir, 'tests', 'native-launch-certification.test.sh'),
      '#!/usr/bin/env bash\n# wavemill-test-suite: standalone\n# no tests run\n',
    );
    writeFileSync(
      path.join(repoDir, 'tests', 'ci-job-overlap.txt'),
      'tests/foo.test.sh certification reads WAVEMILL_NATIVE_CERTIFICATION_ROOT\n',
    );
    const suites = discoverTestSuites(repoDir);
    const report = checkJobMembership(repoDir, suites);
    assert.ok(
      report.problems.some((p) => /stale overlap entry: tests\/foo\.test\.sh/.test(p)),
      `problems: ${report.problems.join(' | ')}`,
    );
  });
});

test('checkJobMembership flags a malformed overlap line', () => {
  withMembershipRepo((repoDir) => {
    writeFileSync(path.join(repoDir, 'tests', 'foo.test.sh'), '#!/usr/bin/env bash\n');
    writeFileSync(
      path.join(repoDir, 'tests', 'ci-job-overlap.txt'),
      'tests/foo.test.sh certification\n',
    );
    const suites = discoverTestSuites(repoDir);
    const report = checkJobMembership(repoDir, suites);
    assert.ok(
      report.problems.some((p) => /has no reason/.test(p)),
      `problems: ${report.problems.join(' | ')}`,
    );
  });
});

test('checkJobMembership treats a missing overlap file as empty', () => {
  withMembershipRepo((repoDir) => {
    writeFileSync(path.join(repoDir, 'tests', 'foo.test.sh'), '#!/usr/bin/env bash\n');
    const suites = discoverTestSuites(repoDir);
    const report = checkJobMembership(repoDir, suites);
    // foo is in shell (only one job), no overlap required.
    assert.equal(
      report.problems.length,
      0,
      `expected no problems, got: ${report.problems.join(' | ')}`,
    );
  });
});

test('checkJobMembership does not flag intentional-unrun or correctly placed lifecycle tests', () => {
  withMembershipRepo((repoDir) => {
    // `none`-marked test: intentionally unrun. `lifecycle`-marked test must be
    // in the lifecycle job (which it is, via discovery).
    writeFileSync(
      path.join(repoDir, 'tests', 'orphan.test.sh'),
      '#!/usr/bin/env bash\n# wavemill-test-suite: none\n',
    );
    writeFileSync(
      path.join(repoDir, 'tests', 'in-lifecycle.test.sh'),
      '#!/usr/bin/env bash\n# wavemill-test-suite: lifecycle\n',
    );
    const suites = discoverTestSuites(repoDir);
    const report = checkJobMembership(repoDir, suites);
    assert.equal(
      report.problems.length,
      0,
      `orphan (none) should be intentional-unrun; lifecycle test should be in lifecycle job; got: ${report.problems.join(' | ')}`,
    );
    assert.ok(report.byJob.lifecycle.includes('tests/in-lifecycle.test.sh'));
  });
});
