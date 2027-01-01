import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultCleanupDeps } from './terminal-inbox-cleanup.ts';

// HOK-3744: an installed node_modules makes a worktree's ignored-file listing
// pass Node's 1 MiB default output cap. The capped read threw, cleanup read the
// worktree as unreadable, and every aborted task was retained.
describe('terminal cleanup git reads', () => {
  it('reads an ignored-file listing larger than 1 MiB', () => {
    const repo = mkdtempSync(join(tmpdir(), 'cleanup-output-cap-'));
    try {
      execFileSync('git', ['init', '-q', repo]);
      writeFileSync(join(repo, '.gitignore'), 'deps/\n');
      const deps = join(repo, 'deps');
      mkdirSync(deps);
      const stem = 'x'.repeat(200);
      for (let i = 0; i < 6000; i += 1) writeFileSync(join(deps, `${stem}-${i}`), '');

      const listing = defaultCleanupDeps.git(['-C', repo, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'], repo);

      assert.ok(listing.length > 1024 * 1024, `listing was ${listing.length} bytes`);
      assert.equal(listing.split('\0').filter(Boolean).length, 6000);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
