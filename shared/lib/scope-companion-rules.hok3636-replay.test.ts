import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyAllowlistEdit } from '../../tools/lib/source-guard.ts';
import { admitCompanionPaths } from './scope-companion-rules.ts';

const fixtureDir = join(fileURLToPath(new URL('.', import.meta.url)), '../../tests/fixtures/incident-replay/real/hok3636-allowlist-deletion');
const evidence = readFileSync(join(fixtureDir, 'evidence.txt'), 'utf8');
const [base, head] = evidence.split('\n\nhead (row deleted):\n');
const baseText = base.replace('base (tools/settled-attempt-allowlist.txt):\n', '');
const headText = head;
const target = 'shared/lib/terminal-inbox-cleanup.ts';
const allowlist = 'tools/settled-attempt-allowlist.txt';

describe('HOK-3636 allowlist deletion replay', () => {
  it('classifies the deleted row and refuses an unregistered allowlist path', () => {
    const edits = classifyAllowlistEdit(baseText, headText);
    assert.deepEqual(edits, [{ target, kind: 'removed' }]);
    const unregistered = 'tools/not-registered-allowlist.txt';
    assert.deepEqual(admitCompanionPaths([unregistered], {
      changedPaths: [target, unregistered],
      addedLines: new Map(),
      allowlistEdits: new Map([[unregistered, edits]]),
    }), []);
  });

  it('admits the registered HOK-3636 allowlist deletion for its changed target', () => {
    const edits = classifyAllowlistEdit(baseText, headText);
    assert.deepEqual(admitCompanionPaths([allowlist], {
      changedPaths: [target],
      addedLines: new Map(),
      allowlistEdits: new Map([[allowlist, edits]]),
    }), [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  });
});
