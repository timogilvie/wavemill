/**
 * Generate the invariant index from docs/invariants/*.md frontmatter.
 *
 * Usage:
 *   npx tsx tools/generate-invariant-index.ts [--wt-dir <path>] [--check]
 *
 * --wt-dir <path>  Write the index to <path>/.wavemill/context/invariant-index.md
 *                  (default: $REPO_DIR or the repo root containing this script)
 * --check          Validate headers without writing; exits non-zero on error
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInvariantDocs, renderInvariantIndex } from '../shared/lib/invariant-index-renderer.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function usage(): never {
  console.error('Usage: generate-invariant-index.ts [--wt-dir <path>] [--check]');
  process.exit(1);
}

let wtDir = process.env['REPO_DIR'] ?? repoRoot;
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

const invariantDir = join(repoRoot, 'docs', 'invariants');

let entries;
try {
  entries = parseInvariantDocs(invariantDir);
} catch (err) {
  console.error(`invariant-index: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

if (checkOnly) {
  console.log(`invariant-index: all ${entries.length} docs have valid headers`);
  process.exit(0);
}

const rendered = renderInvariantIndex(entries);

const outputDir = join(wtDir, '.wavemill', 'context');
const outputPath = join(outputDir, 'invariant-index.md');

mkdirSync(outputDir, { recursive: true });
writeFileSync(outputPath, rendered, 'utf-8');

console.log(`invariant-index: wrote ${entries.filter((e) => !e.retired).length} entries to ${outputPath}`);
