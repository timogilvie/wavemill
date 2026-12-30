/**
 * Generate the invariant index from docs/invariants/*.md frontmatter.
 *
 * Usage:
 *   npx tsx tools/generate-invariant-index.ts [--wt-dir <path>] [--check]
 *
 * --wt-dir <path>  Read docs from <path>/docs/invariants/ and write the index
 *                  to <path>/.wavemill/context/invariant-index.md
 *                  (default: the repo root containing this script)
 * --check          Validate headers of the repo-root docs without writing;
 *                  exits non-zero on error
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseInvariantDocs,
  writeInvariantIndexForWorktree,
} from '../shared/lib/invariant-index-renderer.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function usage(): never {
  console.error('Usage: generate-invariant-index.ts [--wt-dir <path>] [--check]');
  process.exit(1);
}

let wtDir = repoRoot;
let checkOnly = false;

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--wt-dir') {
    if (!args[i + 1]) usage();
    wtDir = resolve(args[++i]);
  } else if (arg === '--check') {
    checkOnly = true;
  } else {
    console.error(`Unknown argument: ${arg}`);
    usage();
  }
}

if (checkOnly) {
  try {
    const entries = parseInvariantDocs(join(repoRoot, 'docs', 'invariants'));
    console.log(`invariant-index: all ${entries.length} docs have valid headers`);
    process.exit(0);
  } catch (err) {
    console.error(`invariant-index: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

try {
  const result = writeInvariantIndexForWorktree(wtDir);
  if (!result) {
    console.log(`invariant-index: no docs/invariants/ in ${wtDir}; nothing to generate`);
    process.exit(0);
  }
  console.log(`invariant-index: wrote ${result.count} entries to ${result.outputPath}`);
} catch (err) {
  console.error(`invariant-index: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
