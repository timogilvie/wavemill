/**
 * Protects: the generated invariant index (HOK-3786) is correctly derived from
 * docs/invariants/*.md frontmatter and stays bounded in size.
 *
 * A PR that adds an invariant adds one doc; these tests ensure it has a valid
 * header and that the rendered index stays well under the byte budget.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseInvariantDocs, renderInvariantIndex } from '../../shared/lib/invariant-index-renderer.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const invariantDir = join(repoRoot, 'docs', 'invariants');

describe('invariant index', () => {
  it('every invariant doc has a valid header', () => {
    // parseInvariantDocs throws descriptively on any missing/malformed header
    let entries;
    try {
      entries = parseInvariantDocs(invariantDir);
    } catch (err) {
      assert.fail(`${err instanceof Error ? err.message : err}`);
    }
    assert.ok(entries.length > 0, 'expected at least one invariant doc');
  });

  it('rendered index stays under 20 KB', () => {
    const entries = parseInvariantDocs(invariantDir);
    const rendered = renderInvariantIndex(entries);
    const bytes = Buffer.byteLength(rendered, 'utf-8');
    assert.ok(bytes < 20_000, `rendered index is ${bytes} bytes; keep under 20,000`);
  });

  it('links no invariant file that does not exist', () => {
    const entries = parseInvariantDocs(invariantDir);
    const missing = entries.filter((e) => !existsSync(join(repoRoot, e.file)));
    assert.deepEqual(
      missing.map((e) => e.file),
      [],
      'some invariant doc files linked from entries do not exist',
    );
  });

  it('no duplicate entries in the rendered index', () => {
    const entries = parseInvariantDocs(invariantDir);
    const files = entries.map((e) => e.file);
    const seen = new Set<string>();
    const dupes = files.filter((f) => {
      if (seen.has(f)) return true;
      seen.add(f);
      return false;
    });
    assert.deepEqual(dupes, [], 'some invariant files appear more than once');
  });
});
