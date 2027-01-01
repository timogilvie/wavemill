import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SCOPE_COMPANION_RULES,
  admitCompanionPaths,
  mergeAddedLines,
  parseAddedLines,
  type ScopeCompanionContext,
} from './scope-companion-rules.ts';

function ctx(
  changedPaths: string[],
  added: Record<string, string[]> = {},
): ScopeCompanionContext {
  return {
    changedPaths,
    addedLines: new Map(Object.entries(added)),
    allowlistEdits: new Map(),
  };
}

const ALL_COMPANIONS = [
  'shared/validators/workflow-decision.validator.cjs',
  'shared/validators/workflow-decision.validator.meta.json',
  'shared/lib/schema-validators.ts',
  'tools/feature-flags-baseline.txt',
  'docs/feature-flags.md',
  'shared/lib/condition-reconciler.sh',
  'tests/marker-clear-allowlist.txt',
  'shared/lib/job-tracker.ts',
  'tools/retry-sentinel-allowlist.txt',
  'docs/workflow-definitions.md',
];

describe('SCOPE_COMPANION_RULES', () => {
  it('every rule names an invariant doc and a unique id', () => {
    const ids = SCOPE_COMPANION_RULES.map((rule) => rule.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const rule of SCOPE_COMPANION_RULES) assert.match(rule.invariantDoc, /^docs\/invariants\/.+\.md$/);
  });

  it('admits nothing when no trigger is in the diff', () => {
    const admitted = admitCompanionPaths(ALL_COMPANIONS, ctx(['shared/lib/foo.ts'], {
      'shared/lib/foo.ts': ['export const foo = 1;'],
    }));
    assert.deepEqual(admitted, []);
  });

  it('schema-validators: a changed schema admits the validators and the registry', () => {
    const admitted = admitCompanionPaths(
      ALL_COMPANIONS,
      ctx(['shared/schemas/workflow-decision.schema.json']),
    );
    assert.deepEqual(admitted.map((entry) => [entry.path, entry.ruleId]), [
      ['shared/lib/schema-validators.ts', 'schema-validators'],
      ['shared/validators/workflow-decision.validator.cjs', 'schema-validators'],
      ['shared/validators/workflow-decision.validator.meta.json', 'schema-validators'],
    ]);
  });

  it('feature-flags: a new env-variable reference admits the baseline and the flag doc', () => {
    const admitted = admitCompanionPaths(ALL_COMPANIONS, ctx(['shared/lib/classifier.ts'], {
      'shared/lib/classifier.ts': ["const on = process.env.WAVEMILL_CLASSIFIER_SHADOW === '1';"],
    }));
    assert.deepEqual(admitted.map((entry) => entry.path), ['docs/feature-flags.md', 'tools/feature-flags-baseline.txt']);
  });

  it('condition-markers: a new marker write admits the reconciler and the clear allowlist', () => {
    const admitted = admitCompanionPaths(ALL_COMPANIONS, ctx(['shared/lib/wavemill-monitor.sh'], {
      'shared/lib/wavemill-monitor.sh': ['  marker_write "$dir/.classifier-held.json" --expires-on head'],
    }));
    assert.deepEqual(admitted.map((entry) => entry.ruleId), ['condition-markers', 'condition-markers']);
    assert.deepEqual(admitted.map((entry) => entry.path), ['shared/lib/condition-reconciler.sh', 'tests/marker-clear-allowlist.txt']);
  });

  it('tracked-job-kinds: a new tracked job launch admits the job registry', () => {
    const admitted = admitCompanionPaths(ALL_COMPANIONS, ctx(['shared/lib/wavemill-monitor.sh'], {
      'shared/lib/wavemill-monitor.sh': ['  launch_tracked_job workflow-classifier "$issue" -- npx tsx tools/x.ts'],
    }));
    assert.deepEqual(admitted, [{ path: 'shared/lib/job-tracker.ts', ruleId: 'tracked-job-kinds' }]);
  });

  it('ratchet-allowlist: a lowered count for a changed file admits the allowlist after the baseline', () => {
    const target = 'shared/lib/wavemill-monitor.sh';
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], {
      changedPaths: [target, allowlist], addedLines: new Map(),
      allowlistEdits: new Map([[allowlist, [{ target, kind: 'lowered' }]]]),
    });
    assert.deepEqual(admitted, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  });

  it('ratchet-allowlist: refuses unregistered allowlist paths', () => {
    const target = 'shared/lib/wavemill-monitor.sh';
    const allowlist = 'tools/not-a-guard-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], {
      changedPaths: [target, allowlist], addedLines: new Map(),
      allowlistEdits: new Map([[allowlist, [{ target, kind: 'lowered' }]]]),
    });
    assert.deepEqual(admitted, []);
  });

  it('ratchet-allowlist: does not admit edits for a target the task did not change', () => {
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], {
      changedPaths: [allowlist], addedLines: new Map(),
      allowlistEdits: new Map([[allowlist, [{ target: 'shared/lib/unrelated.sh', kind: 'lowered' }]]]),
    });
    assert.deepEqual(admitted, []);
  });

  it('ratchet-allowlist: a deleted counted row admits its changed target', () => {
    const target = 'shared/lib/terminal-inbox-cleanup.ts';
    const allowlist = 'tools/settled-attempt-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], {
      changedPaths: [target, allowlist], addedLines: new Map(),
      allowlistEdits: new Map([[allowlist, [{ target, kind: 'removed' }]]]),
    });
    assert.deepEqual(admitted, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  });

  it('ratchet-allowlist: rejects a raised count and an added row', () => {
    const target = 'shared/lib/wavemill-monitor.sh';
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    for (const kind of ['raised', 'added'] as const) {
      assert.deepEqual(admitCompanionPaths([allowlist], {
        changedPaths: [target, allowlist], addedLines: new Map(),
        allowlistEdits: new Map([[allowlist, [{ target, kind }]]]),
      }), []);
    }
  });

  it('ratchet-allowlist: a decrease in another allowlist cannot admit this file', () => {
    const changedFile = 'shared/lib/wavemill-monitor.sh';
    const sourceAllowlist = 'tools/retry-sentinel-allowlist.txt';
    const candidateAllowlist = 'tools/settled-attempt-allowlist.txt';
    const admitted = admitCompanionPaths([candidateAllowlist], {
      changedPaths: [changedFile, sourceAllowlist, candidateAllowlist],
      addedLines: new Map(),
      // Only sourceAllowlist was edited; candidateAllowlist has no entry at
      // all, so its own shrink -- not another file's -- must govern admission.
      allowlistEdits: new Map([[sourceAllowlist, [{ target: changedFile, kind: 'lowered' }]]]),
    });
    assert.deepEqual(admitted, []);
  });

  it('ratchet-allowlist: admits a whole-file row deleted from the test-task-literals allowlist', () => {
    const target = 'tests/some-migrated.test.ts';
    const allowlist = 'tools/test-task-literals-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], {
      changedPaths: [target, allowlist], addedLines: new Map(),
      allowlistEdits: new Map([[allowlist, [{ target, kind: 'removed' }]]]),
    });
    assert.deepEqual(admitted, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  });

  it('a companion never admits itself from its own added lines', () => {
    const admitted = admitCompanionPaths(['shared/lib/condition-reconciler.sh'], ctx(['shared/lib/condition-reconciler.sh'], {
      'shared/lib/condition-reconciler.sh': ['  marker_write "$x" --expires-on head'],
    }));
    assert.deepEqual(admitted, []);
  });
});

describe('parseAddedLines', () => {
  it('keys added lines by destination path and drops deleted files', () => {
    const diff = [
      'diff --git a/a.sh b/a.sh',
      '--- a/a.sh',
      '+++ b/a.sh',
      '@@ -1,0 +2 @@',
      '+marker_write x',
      'diff --git a/gone.sh b/gone.sh',
      '--- a/gone.sh',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-old',
    ].join('\n');
    assert.deepEqual([...parseAddedLines(diff)], [['a.sh', ['marker_write x']]]);
  });

  it('mergeAddedLines concatenates per path', () => {
    const merged = mergeAddedLines(new Map([['a', ['1']]]), new Map([['a', ['2']], ['b', ['3']]]));
    assert.deepEqual([...merged], [['a', ['1', '2']], ['b', ['3']]]);
  });
});

