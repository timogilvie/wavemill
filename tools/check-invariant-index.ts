#!/usr/bin/env -S npx tsx
/**
 * Preflight guard: invariant-index (HOK-3786).
 *
 * Checks three things:
 * 1. No hand-written index line in CLAUDE.md (old pattern was
 *    `- **…** — … Guard: … → [details/invariant/rule](docs/invariants/`).
 * 2. No second definition of `renderInvariantIndex` or `parseInvariantDocs`
 *    outside the canonical module.
 * 3. Every `docs/invariants/*.md` file has a valid frontmatter header with
 *    `title`, `rule`, `guard`, and `group` fields.
 */
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInvariantDocs } from '../shared/lib/invariant-index-renderer.ts';
import { DEFAULT_TS_EXTENSIONS, runGuardsCli, type GuardSpec } from './lib/source-guard.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const INVARIANT_INDEX_GUARD: GuardSpec = {
  name: 'invariant-index',
  findingNoun: 'hand-written invariant index line(s) or second renderer(s)',
  suppressionMarker: 'allow-invariant-index',
  allowlistFile: 'tools/check-invariant-index-allowlist.txt',
  invariantPaths: [
    'tools/check-invariant-index.ts', // install-paths: allow self-reference in invariantPaths
    'shared/lib/invariant-index-renderer.ts',
    'tools/generate-invariant-index.ts', // install-paths: allow self-reference in invariantPaths
  ],
  invariantDocs: ['docs/invariants/mill-owned-paths.md'],
  // Include .md so CLAUDE.md and docs/invariants/*.md are scanned.
  tsExtensions: [...DEFAULT_TS_EXTENSIONS, '.md'],
  patterns: [
    {
      name: 'no-hand-written-index-line',
      description:
        'Hand-written invariant index lines must not appear in CLAUDE.md; ' +
        'the index is generated from docs/invariants/*.md frontmatter.',
      lang: 'both',
      re: /^- \*\*.*?\*\* — .*Guard:.*→ \[(?:details|invariant|rule)\]\(docs\/invariants\//,
      scopedPaths: ['CLAUDE.md'],
    },
    {
      name: 'no-second-renderer',
      description:
        'Only shared/lib/invariant-index-renderer.ts may export ' +
        'renderInvariantIndex or parseInvariantDocs.',
      lang: 'ts',
      re: /(?:export\s+function\s+renderInvariantIndex|export\s+function\s+parseInvariantDocs)/,
      excludePaths: ['shared/lib/invariant-index-renderer.ts'],
    },
  ],
  structuralChecks: [
    {
      name: 'valid-invariant-headers',
      description: 'Every docs/invariants/*.md must have a valid frontmatter header',
      paths: (() => {
        try {
          return readdirSync(join(root, 'docs', 'invariants'))
            .filter((f) => f.endsWith('.md'))
            .map((f) => `docs/invariants/${f}`);
        } catch {
          return [];
        }
      })(),
      find(_sourceText: string, _file: string) {
        // Inline validation matching the renderer's logic (can't call parseInvariantDocs per-file).
        const lines = _sourceText.split('\n');
        if (lines[0]?.trim() !== '---') {
          return [{ line: 1, column: 1, detail: 'missing frontmatter (first line must be ---)' }];
        }
        const closeIdx = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
        if (closeIdx === -1) {
          return [{ line: 1, column: 1, detail: 'frontmatter not closed (no closing ---)' }];
        }
        const fields: Record<string, string> = {};
        for (const line of lines.slice(1, closeIdx)) {
          const m = line.match(/^(\w[\w-]*):\s*(.*)/);
          if (m) fields[m[1]] = m[2].trim();
        }
        const missing = ['title', 'rule', 'guard', 'group'].filter((k) => !fields[k]);
        if (missing.length > 0) {
          return [{ line: 1, column: 1, detail: `missing frontmatter fields: ${missing.join(', ')}` }];
        }
        return [];
      },
    },
  ],
  remediation: [
    'To add an invariant: add one docs/invariants/<name>.md with frontmatter',
    '(title, rule, guard, group) and run npx tsx tools/generate-invariant-index.ts.',
    'Do not add index lines to CLAUDE.md.',
  ],
};

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) {
  // Also run a quick structural check that all docs parse without error
  const invariantDir = join(root, 'docs', 'invariants');
  try {
    parseInvariantDocs(invariantDir);
  } catch (err) {
    console.error(`invariant-index: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  runGuardsCli([INVARIANT_INDEX_GUARD], process.argv[2] ?? root);
}

export { INVARIANT_INDEX_GUARD };
