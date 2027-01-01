/**
 * Replay test for HOK-3808: false-positive tokens like `advanced`/`settled`
 * must not appear in touch sets, and held rows must name only true
 * overlapping paths.
 *
 * The synthetic tests below are quick, self-contained regression cases. The
 * `real fixture` suite at the bottom replays the actual HOK-3801/HOK-3781
 * `Key Files` text (see `tests/fixtures/incident-replay/real/hok3808-hold-overlap-only/README.md`
 * for provenance) and asserts the held row names the true overlap.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { extractPredictedFiles } from './task-packet-utils.ts';
import { gatherTaskWorkFacts, filterTaskWorkPaths } from './mill-owned-paths.ts';
import { augmentPlanWithInFlight, type InFlightTouchSet } from './in-flight-touch-sets.ts';
import { selectLaunchSet, type QueuePlan } from './plan-queue-utils.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE_DIR = join(REPO_ROOT, 'tests/fixtures/incident-replay/real/hok3808-hold-overlap-only');

function taskWorkFilesFor(markdown: string): string[] {
  const extracted = extractPredictedFiles(markdown);
  const facts = gatherTaskWorkFacts(REPO_ROOT, extracted);
  return filterTaskWorkPaths(extracted, facts);
}

test('extractPredictedFiles: does not capture prose-span tokens like advanced or settled', () => {
  const markdown = `
## Files to Modify

- \`shared/lib/x.ts\` (new) - makes \`advanced\` \`settled\`
- \`a.ts\`, \`b.ts\` - note \`exitOnHelp\`
  `;
  const files = extractPredictedFiles(markdown);
  // Should be: shared/lib/x.ts, a.ts, b.ts
  // NOT: advanced, settled, exitOnHelp
  assert(!files.includes('advanced'), 'advanced should not be extracted');
  assert(!files.includes('settled'), 'settled should not be extracted');
  assert(!files.includes('exitOnHelp'), 'exitOnHelp should not be extracted');
  assert(files.includes('shared/lib/x.ts'));
  assert(files.includes('a.ts'));
  assert(files.includes('b.ts'));
});

test('extractPredictedFiles: handles comma-separated entry spans correctly', () => {
  const markdown = `
## Files to Modify

- \`a.ts\`, \`b.ts\` - both touched
  `;
  const files = extractPredictedFiles(markdown);
  assert.deepEqual(files, ['a.ts', 'b.ts']);
});

test('extractPredictedFiles: stops at prose after entry spans', () => {
  const markdown = `
## Files to Modify

- \`a.ts\` — transitions from one state to another \`state.ts\`
  `;
  const files = extractPredictedFiles(markdown);
  // Should be a.ts only, not state.ts
  assert.deepEqual(files, ['a.ts']);
});

test('extractPredictedFiles: does not capture mill-owned untracked like invariant-index.md', () => {
  const markdown = `
## Files to Modify

- \`.wavemill/context/invariant-index.md\`
- \`real/file.ts\`
  `;
  // extractPredictedFiles itself is path-agnostic (HOK-3782: the one parser);
  // filtering mill-owned untracked paths is isTaskWorkPath's job, not the
  // parser's, so both paths are captured here...
  const files = extractPredictedFiles(markdown);
  assert(files.includes('.wavemill/context/invariant-index.md'));
  assert(files.includes('real/file.ts'));
  // ...and the mill-owned one is the one the task-work filter drops.
  const filtered = taskWorkFilesFor(markdown);
  assert(!filtered.includes('.wavemill/context/invariant-index.md'));
  assert(filtered.includes('real/file.ts'));
});

test('real fixture: HOK-3801/HOK-3781 Key Files lines match the recorded expected.json', () => {
  const plans = JSON.parse(readFileSync(join(FIXTURE_DIR, 'plans.json'), 'utf-8')) as Record<string, { issue: string; planMarkdown: string }>;
  const recordedExpected = JSON.parse(readFileSync(join(FIXTURE_DIR, 'expected.json'), 'utf-8')) as {
    hok3801: { extractedByFixedParser: string[]; legacyExtractionForContrast: string[]; taskWorkFiltered: string[] };
    hok3781: { extractedByFixedParser: string[]; legacyExtractionForContrast: string[]; taskWorkFiltered: string[] };
    candidate: { taskWorkFiltered: string[] };
    inFlightPairOverlap_hok3801_vs_hok3781: string[];
    candidateVsHok3801Overlap: string[];
    candidateVsHok3781Overlap: string[];
  };

  const legacyBacktickSpan = /`([^`\n]+)`/g;
  const legacyIsNonPathSpan = (span: string) => /[\s(){}[\]]/.test(span);
  function legacyExtract(markdown: string): string[] {
    const seen = new Set<string>();
    const files: string[] = [];
    for (const line of markdown.split('\n')) {
      const item = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
      if (!item) continue;
      const spans = [...item[1].matchAll(legacyBacktickSpan)].map((m) => m[1].trim()).filter((s) => !legacyIsNonPathSpan(s));
      for (const p of spans) if (!seen.has(p)) { seen.add(p); files.push(p); }
    }
    return files;
  }

  const hok3801Extracted = extractPredictedFiles(plans.hok3801!.planMarkdown);
  const hok3801Filtered = taskWorkFilesFor(plans.hok3801!.planMarkdown);
  const hok3781Extracted = extractPredictedFiles(plans.hok3781!.planMarkdown);
  const hok3781Filtered = taskWorkFilesFor(plans.hok3781!.planMarkdown);
  const candidateFiltered = taskWorkFilesFor(plans.candidate!.planMarkdown);

  // The fixed parser, recomputed now, matches what expected.json recorded.
  assert.deepEqual(hok3801Extracted, recordedExpected.hok3801.extractedByFixedParser);
  assert.deepEqual(hok3801Filtered, recordedExpected.hok3801.taskWorkFiltered);
  assert.deepEqual(hok3781Extracted, recordedExpected.hok3781.extractedByFixedParser);
  assert.deepEqual(hok3781Filtered, recordedExpected.hok3781.taskWorkFiltered);
  assert.deepEqual(candidateFiltered, recordedExpected.candidate.taskWorkFiltered);

  // The incident's actual false positives: the legacy (pre-HOK-3808) parser
  // really did produce `advanced`/`settled` and the mill-owned path from
  // this real text; the fixed parser and the task-work filter do not.
  assert.deepEqual(legacyExtract(plans.hok3801!.planMarkdown), recordedExpected.hok3801.legacyExtractionForContrast);
  assert(legacyExtract(plans.hok3801!.planMarkdown).includes('advanced'), 'legacy extraction should have hit the real advanced false positive');
  assert(legacyExtract(plans.hok3801!.planMarkdown).includes('settled'), 'legacy extraction should have hit the real settled false positive');
  assert(!hok3801Filtered.includes('advanced'));
  assert(!hok3801Filtered.includes('settled'));
  assert(!hok3781Filtered.includes('.wavemill/context/invariant-index.md'));
  assert(hok3781Extracted.includes('.wavemill/context/invariant-index.md'), 'the parser still extracts it; isTaskWorkPath is what drops it');

  // The real overlap the issue names: both in-flight issues' Key Files
  // declare shared/lib/wavemill-monitor.sh, and nothing else real overlaps.
  const overlap = hok3801Filtered.filter((f) => hok3781Filtered.includes(f));
  assert.deepEqual(overlap.sort(), recordedExpected.inFlightPairOverlap_hok3801_vs_hok3781);
  assert.deepEqual(overlap, ['shared/lib/wavemill-monitor.sh']);
});

test('real fixture: the held row names exactly the overlap, not the whole in-flight set', () => {
  const plans = JSON.parse(readFileSync(join(FIXTURE_DIR, 'plans.json'), 'utf-8')) as Record<string, { issue: string; planMarkdown: string }>;
  const hok3801Files = taskWorkFilesFor(plans.hok3801!.planMarkdown);
  const hok3781Files = taskWorkFilesFor(plans.hok3781!.planMarkdown);
  const candidateFiles = taskWorkFilesFor(plans.candidate!.planMarkdown);

  const inFlight: InFlightTouchSet[] = [
    { id: 'HOK-3801', files: hok3801Files, source: 'actual' },
    { id: 'HOK-3781', files: hok3781Files, source: 'actual' },
  ];
  const plan: QueuePlan = {
    availableNow: ['HOK-CAND-EXAMPLE'],
    queuedAfterDependencies: [],
    avoidRunningTogether: [],
    sharedSurfaceConflicts: [],
    needsTriage: [],
  };
  const candidateTouchSets = new Map<string, readonly string[]>([['HOK-CAND-EXAMPLE', candidateFiles]]);

  const result = selectLaunchSet(
    augmentPlanWithInFlight(plan, inFlight, candidateTouchSets),
    [{ id: 'HOK-CAND-EXAMPLE', score: 1, touchSetKnown: true }],
    { freeSlots: 2, inFlight },
  );

  assert.deepEqual(result.launchNext, []);
  assert.equal(result.held.length, 1);
  const detail = result.held[0]!.detail;
  assert.equal(detail.kind, 'conflicts_with_in_flight');
  assert.ok(detail.kind === 'conflicts_with_in_flight');
  // The whole-set-union bug (pre-HOK-3808): this would have been the union
  // of the candidate's edge with the WHOLE winning in-flight task's files
  // (6+ paths, `(+N more)`), not just the one real shared path.
  assert.deepEqual(detail.files, ['shared/lib/wavemill-monitor.sh']);
});
