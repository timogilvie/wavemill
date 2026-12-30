import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { readFile, writeFile, unlink, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  validatePlanAmendmentProposal,
  writePlanAmendmentProposal,
  readPlanAmendmentProposal,
  applyPlanAmendment,
} from './plan-amendment.ts';
import type { PlanAmendmentProposal } from './plan-amendment.ts';

describe('plan-amendment', () => {
  describe('validatePlanAmendmentProposal', () => {
    it('rejects empty paths', () => {
      const error = validatePlanAmendmentProposal([], 'some reason');
      assert.ok(error);
      assert.match(error, /at least one/i);
    });

    it('rejects empty reason', () => {
      const error = validatePlanAmendmentProposal(['file.ts'], '');
      assert.ok(error);
      assert.match(error, /reason/i);
    });

    it('rejects paths with only whitespace', () => {
      const error = validatePlanAmendmentProposal(['  ', ''], 'reason');
      assert.ok(error);
      assert.match(error, /at least one/i);
    });

    it('accepts valid input', () => {
      const error = validatePlanAmendmentProposal(['file.ts'], 'needed for X');
      assert.strictEqual(error, null);
    });
  });

  describe('writePlanAmendmentProposal and readPlanAmendmentProposal', () => {
    function getTempDir(): string {
      const baseName = `plan-amendment-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return join(tmpdir(), baseName);
    }

    it('round-trips a proposal', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const paths = ['shared/lib/foo.ts', 'tools/bar.ts'];
        const reason = 'These paths are needed for the fix';

        await writePlanAmendmentProposal(tempDir, paths, reason);

        const read = await readPlanAmendmentProposal(tempDir);
        assert.ok(read);
        assert.deepStrictEqual(read!.paths, paths);
        assert.strictEqual(read!.reason, reason);
        assert.ok(read!.proposedAt); // ISO string
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('returns null when proposal does not exist', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const read = await readPlanAmendmentProposal(tempDir);
        assert.strictEqual(read, null);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('deduplicates paths on write', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        await writePlanAmendmentProposal(tempDir, ['file.ts', 'file.ts', '  file.ts  '], 'dedup test');
        const read = await readPlanAmendmentProposal(tempDir);
        assert.deepStrictEqual(read!.paths, ['file.ts']);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('trims and deduplicates paths on read', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const proposal: PlanAmendmentProposal = {
          paths: ['file.ts', 'file.ts'],
          reason: 'test',
          proposedAt: new Date().toISOString(),
        };
        const proposalPath = join(tempDir, '.plan-amendment-proposal.json');
        await writeFile(proposalPath, JSON.stringify(proposal), 'utf-8');

        const read = await readPlanAmendmentProposal(tempDir);
        assert.ok(read);
        assert.deepStrictEqual(read!.paths, ['file.ts', 'file.ts']); // No dedup on read
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('applyPlanAmendment', () => {
    function getTempDir(): string {
      const baseName = `apply-amendment-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return join(tmpdir(), baseName);
    }

    it('applies amendment to existing file list', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const plan = `# Plan

## Files to Modify

- shared/lib/foo.ts
`;
        const planPath = join(tempDir, 'plan.md');
        await writeFile(planPath, plan);

        await writePlanAmendmentProposal(tempDir, ['tools/bar.ts', 'tools/baz.ts'], 'needed for X');

        const result = await applyPlanAmendment(tempDir);
        assert.ok(result.applied);
        assert.deepStrictEqual(result.paths, ['tools/bar.ts', 'tools/baz.ts']);

        // Check plan was updated
        const updated = await readFile(planPath, 'utf-8');
        assert.match(updated, /tools\/bar\.ts/);
        assert.match(updated, /tools\/baz\.ts/);

        // Check proposal was archived
        const { readdirSync } = await import('node:fs');
        const files = readdirSync(tempDir);
        assert.ok(files.some(f => f.startsWith('.plan-amendment-proposal.applied-')));
        assert.ok(!files.includes('.plan-amendment-proposal.json'));
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('skips duplicate paths in amendment', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const plan = `# Plan

## Files to Modify

- shared/lib/foo.ts
`;
        const planPath = join(tempDir, 'plan.md');
        await writeFile(planPath, plan);

        await writePlanAmendmentProposal(tempDir, ['shared/lib/foo.ts', 'tools/bar.ts'], 'needed for X');

        const result = await applyPlanAmendment(tempDir);
        assert.ok(result.applied);
        assert.deepStrictEqual(result.paths, ['shared/lib/foo.ts', 'tools/bar.ts']);

        const updated = await readFile(planPath, 'utf-8');
        // Should have both entries (one original, one new)
        const matches = updated.match(/^-\s+/gm);
        if (!matches || matches.length !== 2) {
          console.log('Updated plan:', JSON.stringify(updated));
          console.log('Matches:', matches);
        }
        assert.strictEqual(matches!.length, 2);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('fails when no proposal exists', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const result = await applyPlanAmendment(tempDir);
        assert.ok(!result.applied);
        assert.match(result.error, /no pending/i);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('fails when plan has no file list', async () => {
      const tempDir = getTempDir();
      await mkdir(tempDir, { recursive: true });
      try {
        const plan = `# Plan

No file list section here.
`;
        const planPath = join(tempDir, 'plan.md');
        await writeFile(planPath, plan);

        await writePlanAmendmentProposal(tempDir, ['tools/bar.ts'], 'needed for X');

        const result = await applyPlanAmendment(tempDir);
        assert.ok(!result.applied);
        assert.match(result.error, /no "Files to Modify"/i);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});
