import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCOPE_COMPANION_RULES,
  admitCompanionPaths,
  mergeAddedLines,
  parseAddedLines,
  parseRemovedLines,
  type ScopeCompanionContext,
} from './scope-companion-rules.ts';

function ctx(
  changedPaths: string[],
  added: Record<string, string[]> = {},
  removed: Record<string, string[]> = {},
): ScopeCompanionContext {
  return {
    changedPaths,
    addedLines: new Map(Object.entries(added)),
    removedLines: new Map(Object.entries(removed)),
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
  it('replays HOK-3636 deleted ratchet row as an admitted companion', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
    const replay = JSON.parse(readFileSync(join(root, 'tests/fixtures/incident-replay/real/hok3636-ratchet-row-deleted/incident.json'), 'utf8'));
    const allowlist = replay.evidence.allowlist as string;
    const admitted = admitCompanionPaths([allowlist], ctx([...replay.evidence.changedPaths, allowlist], {}, {
      [allowlist]: [replay.evidence.baseRow],
    }));
    assert.deepEqual(admitted, [{ path: allowlist, ruleId: replay.expected.ruleId }]);
  });

  it('registers every declared guard allowlist path explicitly', async () => {
    const { GUARD_ALLOWLIST_PATHS } = await import('../../tools/lib/source-guard.ts');
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = join(fileURLToPath(new URL('.', import.meta.url)), '../..');
    const registered = new Set(GUARD_ALLOWLIST_PATHS);
    const source = readFileSync(join(root, 'tools/lib/source-guard.ts'), 'utf8');
    const specs = new Set([...source.matchAll(/allowlistFile:\s*['\"]([^'\"]+)['\"]/g)].map((match) => match[1]));
    for (const path of specs) assert.ok(registered.has(path), `${path} is missing from GUARD_ALLOWLIST_PATHS`);
    assert.ok(registered.has('tests/marker-clear-allowlist.txt'));
    assert.ok(registered.has('tests/label-write-allowlist.txt'));
    assert.ok(registered.has('tools/test-task-literals-allowlist.txt'));
  });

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
    const changedFile = 'shared/lib/wavemill-monitor.sh';
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], ctx([changedFile, allowlist], {
      [allowlist]: [`${changedFile} 5  # bounded retry increments`],
    }, {
      [allowlist]: [`${changedFile} 6  # bounded retry increments`],
    }));
    assert.deepEqual(admitted, [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  });

  it('ratchet-allowlist: does not admit a count for a file the task did not change', () => {
    const allowlist = 'tools/retry-sentinel-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], ctx([allowlist], {
      [allowlist]: ['shared/lib/unrelated.sh 5  # bounded retry increments'],
    }));
    assert.deepEqual(admitted, []);
  });

  it('ratchet-allowlist: does not admit a count unless a removed count was higher', () => {
    const changedFile = 'shared/lib/wavemill-monitor.sh';
    const allowlist = 'tools/nested-retry-allowlist.txt';
    const admitted = admitCompanionPaths([allowlist], ctx([changedFile, allowlist], {
      [allowlist]: [`${changedFile} 7  # bounded retry increments`],
    }, {
      [allowlist]: [`${changedFile} 6  # bounded retry increments`],
    }));
    assert.deepEqual(admitted, []);
  });

  it('ratchet-allowlist: admits deletion of the last finding for a changed target', () => {
    const allowlist = 'tools/settled-attempt-allowlist.txt';
    const target = 'shared/lib/terminal-inbox-cleanup.ts';
    assert.deepEqual(admitCompanionPaths([allowlist], ctx([target, allowlist], {}, {
      [allowlist]: [`${target} 1  # pre-HOK-3373 site`],
    })), [{ path: allowlist, ruleId: 'ratchet-allowlist' }]);
  });

  it('ratchet-allowlist: refuses deletion for an unchanged target and refuses growth', () => {
    const allowlist = 'tools/settled-attempt-allowlist.txt';
    const target = 'shared/lib/terminal-inbox-cleanup.ts';
    assert.deepEqual(admitCompanionPaths([allowlist], ctx([allowlist], {}, {
      [allowlist]: [`${target} 1 # old`],
    })), []);
    assert.deepEqual(admitCompanionPaths([allowlist], ctx([target, allowlist], {
      [allowlist]: [`${target} 2 # old`],
    }, {
      [allowlist]: [`${target} 1 # old`],
    })), []);
    assert.deepEqual(admitCompanionPaths([allowlist], ctx([target, allowlist], {
      [allowlist]: [`${target} 1 # old`],
    })), []);
  });

  it('ratchet-allowlist: admits whole-file row deletion and lowered shell allowlist counts', () => {
    const target = 'shared/lib/terminal-inbox-cleanup.ts';
    assert.deepEqual(admitCompanionPaths(['tools/test-task-literals-allowlist.txt'], ctx([target, 'tools/test-task-literals-allowlist.txt'], {}, {
      'tools/test-task-literals-allowlist.txt': [`${target}  # test fixture`],
    })), [{ path: 'tools/test-task-literals-allowlist.txt', ruleId: 'ratchet-allowlist' }]);
    const shellAllowlist = 'tests/marker-clear-allowlist.txt';
    assert.deepEqual(admitCompanionPaths([shellAllowlist], ctx([target, shellAllowlist], {
      [shellAllowlist]: [`${target} 1 # marker clear`],
    }, {
      [shellAllowlist]: [`${target} 2 # marker clear`],
    })), [{ path: shellAllowlist, ruleId: 'ratchet-allowlist' }]);
  });

  it('ratchet-allowlist: a decrease in another allowlist cannot admit this file', () => {
    const changedFile = 'shared/lib/wavemill-monitor.sh';
    const sourceAllowlist = 'tools/retry-sentinel-allowlist.txt';
    const candidateAllowlist = 'tools/settled-attempt-allowlist.txt';
    const admitted = admitCompanionPaths([candidateAllowlist], ctx([changedFile, sourceAllowlist, candidateAllowlist], {
      [candidateAllowlist]: [`${changedFile} 5  # settled attempts`],
    }, {
      [sourceAllowlist]: [`${changedFile} 6  # retry sentinels`],
    }));
    assert.deepEqual(admitted, []);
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

describe('parseRemovedLines', () => {
  it('keys removed rows by source path and drops added files', () => {
    const diff = [
      'diff --git a/tools/retry-sentinel-allowlist.txt b/tools/retry-sentinel-allowlist.txt',
      '--- a/tools/retry-sentinel-allowlist.txt',
      '+++ b/tools/retry-sentinel-allowlist.txt',
      '@@ -1 +1 @@',
      '-shared/lib/wavemill-monitor.sh 6 # bounded retry increments',
      '+shared/lib/wavemill-monitor.sh 5 # bounded retry increments',
      'diff --git a/tools/new-allowlist.txt b/tools/new-allowlist.txt',
      '--- /dev/null',
      '+++ b/tools/new-allowlist.txt',
      '@@ -0,0 +1 @@',
      '+shared/lib/foo.sh 1 # reason',
    ].join('\n');
    assert.deepEqual([...parseRemovedLines(diff)], [[
      'tools/retry-sentinel-allowlist.txt',
      ['shared/lib/wavemill-monitor.sh 6 # bounded retry increments'],
    ]]);
  });
});
