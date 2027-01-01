/**
 * Shard balance and weights-manifest logic (HOK-2939).
 *
 * Business logic behind tools/partition-tests.ts and
 * tools/check-shard-balance.ts:
 *
 * - loading and validating the checked-in weights manifest
 *   (tests/ci-test-weights.json);
 * - parsing shard counts straight from .github/workflows/ci.yml so the
 *   preflight check can never disagree with the real matrix;
 * - reading suite membership from test discovery
 *   (shared/lib/test-discovery.ts, the single source of truth);
 * - running the deterministic partitioner over each suite and enforcing
 *   REQ-F1 (exactly-once assignment), REQ-F3 (130%-of-median balance with a
 *   named indivisible-hotspot exception), and manifest hygiene (no stale
 *   entries, no malformed weights).
 *
 * @module shard-balance
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyzeBalance,
  partitionTests,
  validateWeights,
  type BalanceAnalysis,
  type PartitionResult,
} from './test-partitioner.ts';
import { discoverTestSuites, type DiscoveredSuites } from './test-discovery.ts';

/** Checked-in weights manifest shape (tests/ci-test-weights.json). */
export interface WeightsManifest {
  version: number;
  /** Conservative weight in ms for tests without a measurement. */
  defaultMs: number;
  /** Provenance of the samples the medians were computed from. */
  sources: Array<{ runId: string; createdAt: string }>;
  /** Per-suite median elapsed ms per test file. */
  suites: Record<string, Record<string, number>>;
}

/**
 * The suites whose CI jobs use weighted partitioning.
 * `journeys` is included: the journeys job uses a shard matrix built from
 * discovery output, just like shell/unit/custom.
 */
export const PARTITIONED_SUITES = ['shell', 'unit', 'custom', 'journeys'] as const;
export type PartitionedSuite = (typeof PARTITIONED_SUITES)[number];

/** Default manifest location relative to the repo root. */
export const WEIGHTS_MANIFEST_PATH = 'tests/ci-test-weights.json';

/**
 * Load and validate the weights manifest. Throws a diagnostic naming the
 * problem on any malformed content — a bad manifest must fail loudly rather
 * than silently dropping or defaulting tests.
 */
export function loadWeightsManifest(filePath: string): WeightsManifest {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`weights manifest: cannot read ${filePath}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`weights manifest: ${filePath} is not valid JSON: ${(error as Error).message}`);
  }
  const manifest = parsed as WeightsManifest;
  if (typeof manifest !== 'object' || manifest === null) {
    throw new Error(`weights manifest: ${filePath} must be a JSON object`);
  }
  if (manifest.version !== 1) {
    throw new Error(`weights manifest: unsupported version ${JSON.stringify(manifest.version)} (expected 1)`);
  }
  if (typeof manifest.defaultMs !== 'number' || !Number.isFinite(manifest.defaultMs) || manifest.defaultMs <= 0) {
    throw new Error(`weights manifest: defaultMs must be a finite number > 0, got ${JSON.stringify(manifest.defaultMs)}`);
  }
  if (typeof manifest.suites !== 'object' || manifest.suites === null) {
    throw new Error('weights manifest: missing "suites" object');
  }
  for (const [suite, weights] of Object.entries(manifest.suites)) {
    if (typeof weights !== 'object' || weights === null) {
      throw new Error(`weights manifest: suites.${suite} must be an object`);
    }
    validateWeights(weights, `weights manifest suites.${suite}`);
  }
  return manifest;
}

/**
 * Parse the `shard: [1, 2, ...]` matrix list for a job key straight out of
 * ci.yml, so shard counts used by checks always match the real matrix.
 * Returns the number of shards, or null when the job has no shard matrix.
 */
export function parseShardCount(workflowYaml: string, jobKey: string): number | null {
  const jobsBlock = workflowYaml.match(/^jobs:\n(?<body>[\s\S]*)$/m)?.groups?.body;
  if (!jobsBlock) return null;
  const jobMatches = [...jobsBlock.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)];
  for (let i = 0; i < jobMatches.length; i++) {
    if (jobMatches[i][1] !== jobKey) continue;
    const start = (jobMatches[i].index ?? 0) + jobMatches[i][0].length;
    const end = i + 1 < jobMatches.length ? jobMatches[i + 1].index ?? jobsBlock.length : jobsBlock.length;
    const block = jobsBlock.slice(start, end);
    const shardList = block.match(/^\s*shard:\s*\[(.*?)\]\s*$/m)?.[1];
    if (!shardList) return null;
    const values = shardList.split(',').map((value) => value.trim()).filter(Boolean);
    return values.length > 0 ? values.length : null;
  }
  return null;
}

export interface SuiteBalanceReport {
  suite: PartitionedSuite;
  shardCount: number;
  testCount: number;
  partition: PartitionResult;
  balance: BalanceAnalysis;
  /** Manifest entries that reference tests no longer in the suite. */
  staleWeights: string[];
  /** Discovered tests with no manifest entry (assigned defaultMs). */
  unmeasured: string[];
  problems: string[];
  notes: string[];
}

export interface ShardBalanceResult {
  ok: boolean;
  suites: SuiteBalanceReport[];
  problems: string[];
  /** Cross-job membership check (REQ-F6). */
  membership?: JobMembershipReport;
}

/** Location of the overlap record (HOK-3689, REQ-F5/F6). */
export const JOB_OVERLAP_PATH = 'tests/ci-job-overlap.txt';
/** Every CI job that runs test files, per task-packet REQ-F6. */
export const CI_JOBS = ['shell', 'unit', 'custom', 'journeys', 'lifecycle', 'certification'] as const;
export type CiJob = (typeof CI_JOBS)[number];

export interface OverlapEntry {
  test: string;
  extraJob: CiJob;
  reason: string;
  lineNo: number;
}

export interface JobMembershipReport {
  /** Per-job test membership (repo-relative paths). */
  byJob: Record<CiJob, string[]>;
  /** Parsed overlap records (declared extras). */
  overlapEntries: OverlapEntry[];
  /** Problems to surface in the preflight (one per line). */
  problems: string[];
}

/** Script the certification job runs; we parse it as data to compute membership. */
const CERTIFICATION_RUNNER = 'tests/native-launch-certification.test.sh';

/**
 * Parse the certification runner for the test files it invokes. We read the
 * shell script as data (never execute it) and recognise `bash tests/<name>.test.{sh,ts}`
 * tokens, which is the one form the runner uses. A missing file means the job
 * has no tests (not an error) — the overlap check degrades to empty.
 *
 * Contract: the certification runner must invoke every test file via
 * `bash tests/<name>.test.{sh,ts}`. Other invocation shapes (e.g.
 * `node --test ...`, `npm run ...`) are not parsed and would silently
 * bypass the REQ-F6 overlap check — update this parser and the runner
 * together if the shape ever has to change.
 */
export function parseCertificationJobTests(repoDir: string): string[] {
  const file = join(repoDir, CERTIFICATION_RUNNER);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const tests = new Set<string>();
  for (const match of text.matchAll(/\bbash\s+(tests\/[\w./-]+\.test\.(?:sh|ts))\b/g)) {
    tests.add(match[1]);
  }
  return [...tests].sort();
}

/**
 * Load the overlap record. Each non-blank, non-comment line has three or more
 * whitespace-separated columns: `<test-path> <extra-job> <reason...>`. A
 * missing file is treated as empty (an invariant per task-packet REQ-F6).
 */
export function loadOverlapEntries(repoDir: string): { entries: OverlapEntry[]; problems: string[] } {
  const problems: string[] = [];
  const entries: OverlapEntry[] = [];
  const file = join(repoDir, JOB_OVERLAP_PATH);
  if (!existsSync(file)) return { entries, problems };
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) {
      problems.push(`overlap entry for "${parts[0] ?? ''}" has no reason (${JOB_OVERLAP_PATH}:${i + 1})`);
      continue;
    }
    const [test, extraJobRaw, ...rest] = parts;
    const extraJob = extraJobRaw as CiJob;
    if (!(CI_JOBS as readonly string[]).includes(extraJob)) {
      problems.push(`overlap entry names unknown job "${extraJobRaw}" (${JOB_OVERLAP_PATH}:${i + 1})`);
      continue;
    }
    entries.push({ test, extraJob, reason: rest.join(' '), lineNo: i + 1 });
  }
  return { entries, problems };
}

function tagShellPaths(ids: string[]): string[] {
  return ids.map((id) => (id.startsWith('tests/') ? id : `tests/${id}`));
}

/**
 * Compute cross-job membership and flag:
 * - any discovered test that is in no CI job (REQ-F6);
 * - any test in more than one job without an overlap entry (REQ-F5/F6);
 * - any overlap entry whose test no longer repeats (stale);
 * - any missing-reason or unknown-job overlap entry (malformed).
 */
export function checkJobMembership(repoDir: string, suites: DiscoveredSuites): JobMembershipReport {
  const byJob: Record<CiJob, string[]> = {
    shell: tagShellPaths(suites.shell),
    unit: [...suites.unit],
    custom: [...suites.custom],
    journeys: tagShellPaths(suites.journeys),
    lifecycle: [...suites.other.lifecycle],
    certification: parseCertificationJobTests(repoDir),
  };
  for (const job of CI_JOBS) byJob[job].sort();

  const { entries, problems: overlapProblems } = loadOverlapEntries(repoDir);
  const problems: string[] = [...overlapProblems];

  // Primary (discovery-suite) job for each test, used to name the "extra" job
  // in the "without a reason" message.
  const primaryOf = new Map<string, CiJob>();
  for (const job of CI_JOBS) {
    if (job === 'certification') continue;
    for (const test of byJob[job]) {
      if (!primaryOf.has(test)) primaryOf.set(test, job);
    }
  }

  // Which jobs each test is in.
  const jobsOf = new Map<string, CiJob[]>();
  for (const job of CI_JOBS) {
    for (const test of byJob[job]) {
      const list = jobsOf.get(test) ?? [];
      if (!list.includes(job)) list.push(job);
      jobsOf.set(test, list);
    }
  }

  // Index declared overlaps by test, so we can check completeness and staleness.
  const overlapsByTest = new Map<string, OverlapEntry[]>();
  for (const entry of entries) {
    const list = overlapsByTest.get(entry.test) ?? [];
    list.push(entry);
    overlapsByTest.set(entry.test, list);
  }

  // Tests discovered but running in no CI job. `standalone` and `none` are
  // intentional-unrun markers and are not reported here (preserves HOK-3466
  // behaviour per task packet). This branch is defensive: today every suite
  // feeding `discovered` has a matching `byJob` entry above, so the check is
  // effectively unreachable. It is kept to catch a future divergence where a
  // new runner suite is added to CI_JOBS but not wired into byJob, or vice
  // versa — which would otherwise silently drop coverage.
  const discovered = new Set<string>([
    ...tagShellPaths(suites.shell),
    ...suites.unit,
    ...suites.custom,
    ...tagShellPaths(suites.journeys),
    ...suites.other.lifecycle,
  ]);
  for (const test of discovered) {
    if (!jobsOf.has(test) || jobsOf.get(test)!.length === 0) {
      problems.push(`test ${test} is in no CI job`);
    }
  }

  // Multi-job tests must be covered by an overlap entry.
  for (const [test, jobs] of jobsOf) {
    if (jobs.length < 2) continue;
    const primary = primaryOf.get(test);
    const extras = jobs.filter((job) => job !== primary);
    const declared = new Set((overlapsByTest.get(test) ?? []).map((entry) => entry.extraJob));
    const undeclared = extras.filter((job) => !declared.has(job));
    if (undeclared.length > 0) {
      const inJobs = jobs.join(', ');
      problems.push(
        `test ${test} runs in ${inJobs} without a reason in ${JOB_OVERLAP_PATH}`,
      );
    }
  }

  // Stale: overlap entry whose test no longer runs in that extra job.
  for (const entry of entries) {
    const jobs = jobsOf.get(entry.test) ?? [];
    if (!jobs.includes(entry.extraJob)) {
      problems.push(
        `stale overlap entry: ${entry.test} no longer runs in ${entry.extraJob} (${JOB_OVERLAP_PATH}:${entry.lineNo})`,
      );
    }
  }

  return { byJob, overlapEntries: entries, problems };
}

/**
 * Run the full preflight shard-balance check for a repo. Never throws for
 * content problems — they are reported in `problems` so every issue surfaces
 * in one pass; only unreadable/malformed inputs throw.
 */
export function checkShardBalance(repoDir: string, { thresholdRatio = 1.3 }: { thresholdRatio?: number } = {}): ShardBalanceResult {
  const workflow = readFileSync(join(repoDir, '.github', 'workflows', 'ci.yml'), 'utf8');
  const manifest = loadWeightsManifest(join(repoDir, WEIGHTS_MANIFEST_PATH));
  const registered = discoverTestSuites(repoDir);

  const suites: SuiteBalanceReport[] = [];
  const globalProblems: string[] = [];

  for (const suite of PARTITIONED_SUITES) {
    const shardCount = parseShardCount(workflow, suite);
    if (shardCount === null) {
      globalProblems.push(`ci.yml: could not parse shard matrix for job "${suite}"`);
      continue;
    }
    const files = registered[suite];
    const weights = manifest.suites[suite] ?? {};
    const problems: string[] = [];
    const notes: string[] = [];

    const fileSet = new Set(files);
    const staleWeights = Object.keys(weights).filter((file) => !fileSet.has(file)).sort();
    if (staleWeights.length > 0) {
      problems.push(
        `${suite}: stale weights manifest entries (tests no longer in the suite): ${staleWeights.join(', ')} — refresh ${WEIGHTS_MANIFEST_PATH}`
      );
    }
    const unmeasured = files.filter((file) => !Object.prototype.hasOwnProperty.call(weights, file)).sort();

    const partition = partitionTests({ files, weights, defaultMs: manifest.defaultMs, shardCount });

    // Belt-and-braces exactly-once check over the computed assignment (REQ-F1).
    const assigned = partition.shards.flatMap((shard) => shard.files);
    const assignedSet = new Set(assigned);
    if (assigned.length !== files.length || files.some((file) => !assignedSet.has(file))) {
      problems.push(`${suite}: partition did not assign every discovered test exactly once`);
    }

    const balance = analyzeBalance(partition, { thresholdRatio });
    for (const hotspot of balance.indivisibleHotspots) {
      notes.push(
        `${suite}: shard ${hotspot.shardIndex + 1}/${shardCount} exceeds ${Math.round(thresholdRatio * 100)}% of median because indivisible test "${hotspot.file}" alone weighs ${Math.round(hotspot.weightMs)}ms (allowed exception)`
      );
    }
    for (const over of balance.overloaded) {
      problems.push(
        `${suite}: shard ${over.shardIndex + 1}/${shardCount} estimate ${Math.round(over.estimatedMs)}ms exceeds ${Math.round(balance.thresholdMs)}ms (${Math.round(thresholdRatio * 100)}% of median ${Math.round(balance.medianMs)}ms) — rebalance or refresh ${WEIGHTS_MANIFEST_PATH}`
      );
    }

    suites.push({
      suite,
      shardCount,
      testCount: files.length,
      partition,
      balance,
      staleWeights,
      unmeasured,
      problems,
      notes,
    });
  }

  const membership = checkJobMembership(repoDir, registered);
  const problems = [
    ...globalProblems,
    ...suites.flatMap((report) => report.problems),
    ...membership.problems,
  ];
  return { ok: problems.length === 0, suites, problems, membership };
}

/** Human-readable formatter for the preflight check. */
export function formatShardBalance(result: ShardBalanceResult): string {
  const lines: string[] = [];
  for (const report of result.suites) {
    const estimates = report.partition.shards
      .map((shard, index) => `${index + 1}:${Math.round(shard.estimatedMs / 1000)}s`)
      .join(' ');
    lines.push(
      `shard-balance: ${report.suite} ${report.testCount} tests across ${report.shardCount} shards (${estimates}; median ${Math.round(report.balance.medianMs / 1000)}s)`
    );
    if (report.unmeasured.length > 0) {
      lines.push(`shard-balance: ${report.suite} ${report.unmeasured.length} test(s) using defaultMs (no measurement yet)`);
    }
    for (const note of report.notes) {
      lines.push(`shard-balance: note: ${note}`);
    }
  }
  if (result.membership) {
    const counts = CI_JOBS.map((job) => `${job}=${result.membership!.byJob[job].length}`).join(' ');
    lines.push(`shard-balance: membership ${counts}`);
  }
  if (result.ok) {
    lines.push('shard-balance: ok');
  } else {
    lines.push('shard-balance: FAILED:');
    lines.push(...result.problems.map((problem) => `- ${problem}`));
  }
  return lines.join('\n');
}
