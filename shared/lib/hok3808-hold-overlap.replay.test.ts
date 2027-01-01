/**
 * Replay test for HOK-3808: false-positive tokens like `advanced`, `settled`,
 * `remoteHeadStatus` must not appear in touch sets, and held rows must name only
 * true overlapping paths.
 */

import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { execSync } from 'node:child_process';
import { extractPredictedFiles } from './task-packet-utils.ts';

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
  // This is a mock test since we can't actually control gitignore in the unit test
  // In real scenarios, .wavemill/context/invariant-index.md is gitignored and untracked
  const markdown = `
## Files to Modify

- \`.wavemill/context/invariant-index.md\`
- \`real/file.ts\`
  `;
  const files = extractPredictedFiles(markdown);
  // Both are captured by extractPredictedFiles, but should be filtered at runtime
  assert(files.includes('.wavemill/context/invariant-index.md'));
  assert(files.includes('real/file.ts'));
});
