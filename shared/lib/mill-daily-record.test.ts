/**
 * HOK-3775 — unit tests for the daily mill record aggregator.
 *
 * All IO happens under `mkdtemp` per HOK-3157; no tracked files are written.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildMillDailyRecordDay,
  recordClassForTouch,
  renderDaySection,
  resolveNyDay,
  TOUCH_KIND_RECORD_CLASS,
  upsertDaySection,
  type MillDailyRecordDay,
} from './mill-daily-record.ts';
import { buildReliabilityContext } from './reliability-metrics.ts';
import type { OperatorTouchKind } from './operator-intervention.ts';
import type { EvalCohortTask } from './cost-baseline/loader.ts';

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'wm-mill-daily-record-'));
}

function gitCommit(repo: string, at: string, subject: string): void {
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', subject], {
    env: { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at },
  });
}

describe('mill-daily-record', () => {
  describe('resolveNyDay', () => {
    it('resolves an ordinary day to a 24h UTC window (EST, UTC-5)', () => {
      assert.deepEqual(resolveNyDay('2026-12-23'), {
        since: '2026-12-23T05:00:00.000Z',
        until: '2026-12-24T05:00:00.000Z',
      });
    });

    it('resolves the US spring-forward day to a 23h window', () => {
      // 2026-03-08: midnight starts in EST (UTC-5); the next midnight is EDT (UTC-4).
      const { since, until } = resolveNyDay('2026-03-08');
      assert.equal(since, '2026-03-08T05:00:00.000Z');
      assert.equal(until, '2026-03-09T04:00:00.000Z');
      assert.equal(Date.parse(until) - Date.parse(since), 23 * 3_600_000);
    });

    it('resolves the US fall-back day to a 25h window', () => {
      // 2026-11-01: midnight starts in EDT (UTC-4); the next midnight is EST (UTC-5).
      const { since, until } = resolveNyDay('2026-11-01');
      assert.equal(since, '2026-11-01T04:00:00.000Z');
      assert.equal(until, '2026-11-02T05:00:00.000Z');
      assert.equal(Date.parse(until) - Date.parse(since), 25 * 3_600_000);
    });
  });

  describe('recordClassForTouch', () => {
    const expected: Record<OperatorTouchKind, 'Rule' | 'Diagnosis' | 'Decision'> = {
      'operator-event': 'Rule',
      'pane-message': 'Rule',
      'session-redirect': 'Rule',
      'operator-intervention': 'Diagnosis',
      'eval-intervention': 'Diagnosis',
      'label-edit': 'Decision',
      'external-merge': 'Decision',
      'manual-push': 'Decision',
      'state-edit': 'Decision',
      'plan-approval': 'Decision',
    };

    for (const kind of Object.keys(expected) as OperatorTouchKind[]) {
      it(`maps ${kind} to ${expected[kind]}`, () => {
        assert.equal(recordClassForTouch({ kind }), expected[kind]);
        assert.equal(TOUCH_KIND_RECORD_CLASS[kind], expected[kind]);
      });
    }
  });

  describe('upsertDaySection', () => {
    const section = (date: string, body = 'body') => `## ${date}\n\n${body}`;

    it('inserts the first day into an empty document', () => {
      const result = upsertDaySection('', '2026-12-23', section('2026-12-23'));
      assert.equal(result, '## 2026-12-23\n\nbody');
    });

    it('republishing the same day replaces it in place', () => {
      const first = upsertDaySection('', '2026-12-23', section('2026-12-23', 'v1'));
      const second = upsertDaySection(first, '2026-12-23', section('2026-12-23', 'v2'));
      assert.equal(second, '## 2026-12-23\n\nv2');
    });

    it('inserts a new day before older days (newest first)', () => {
      const day1 = upsertDaySection('', '2026-12-22', section('2026-12-22'));
      const day2 = upsertDaySection(day1, '2026-12-23', section('2026-12-23'));
      assert.equal(day2, '## 2026-12-23\n\nbody\n\n## 2026-12-22\n\nbody');
    });

    it('preserves a prior day whose body spans multiple lines when inserting a new day', () => {
      const day1 = upsertDaySection('', '2026-12-22', section('2026-12-22', 'line one\nline two\n\nline three'));
      const day2 = upsertDaySection(day1, '2026-12-23', section('2026-12-23'));
      assert.equal(day2, '## 2026-12-23\n\nbody\n\n## 2026-12-22\n\nline one\nline two\n\nline three');
    });

    it('keeps only the newest 14 days', () => {
      let content = '';
      for (let i = 1; i <= 16; i++) {
        const date = `2026-12-${String(i).padStart(2, '0')}`;
        content = upsertDaySection(content, date, section(date));
      }
      const days = [...content.matchAll(/^## (\d{4}-\d{2}-\d{2})/gm)].map((m) => m[1]);
      assert.equal(days.length, 14);
      assert.deepEqual(days, days.slice().sort().reverse());
      assert.equal(days[0], '2026-12-16');
      assert.equal(days[13], '2026-12-03');
    });
  });

  describe('buildMillDailyRecordDay', () => {
    it('returns a zero-merged-task day with zeroTouchShare: null', async () => {
      const tmp = makeTmpDir();
      try {
        execFileSync('git', ['-C', tmp, 'init', '-q', '-b', 'main']);
        gitCommit(tmp, '2026-10-01T00:00:00Z', 'base');
        const context = buildReliabilityContext({ repoDir: tmp, github: false });
        const day = await buildMillDailyRecordDay({
          repoDir: tmp,
          date: '2026-12-23',
          context,
          evalCohortTasks: [],
          branches: ['main'],
        });
        assert.deepEqual(day.mergedTasks, []);
        assert.deepEqual(day.touches, []);
        assert.equal(day.zeroTouchShare, null);
        assert.equal(day.millHours, null);
        assert.equal(day.monitorHours, null);
        assert.deepEqual(day.unsticks, []);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('joins a merged task with its eval-cohort cost row by issue id', async () => {
      const tmp = makeTmpDir();
      try {
        execFileSync('git', ['-C', tmp, 'init', '-q', '-b', 'main']);
        gitCommit(tmp, '2026-12-22T23:00:00Z', 'base');
        gitCommit(tmp, '2026-12-23T10:00:00Z', 'HOK-1234: do the thing (#500)');
        const context = buildReliabilityContext({ repoDir: tmp, github: false });
        const evalCohortTasks: EvalCohortTask[] = [{
          issueId: 'HOK-1234',
          isChallenger: false,
          evalTimestamp: '2026-12-23T10:05:00Z',
          prNumber: 500,
          workflowCost: 1.5,
          workflowCostStatus: 'measured',
          phaseDurations: {},
          timeToMergeSeconds: null,
          ciChecks: [],
          ciPassed: true,
          sessions: [{
            sessionId: 's1',
            harness: 'claude-code',
            kind: 'coding',
            confidence: null,
            launchEvidence: null,
            costUsd: 1.5,
            costSource: 'actual',
            firstTurnAt: '2026-12-23T08:00:00Z',
            lastTurnAt: '2026-12-23T09:00:00Z',
            turnCount: 5,
            tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }],
        }];
        const day = await buildMillDailyRecordDay({
          repoDir: tmp,
          date: '2026-12-23',
          context,
          evalCohortTasks,
          branches: ['main'],
        });
        assert.equal(day.mergedTasks.length, 1);
        const task = day.mergedTasks[0];
        assert.equal(task.issue, 'HOK-1234');
        assert.equal(task.costUsd, 1.5);
        // mergedAt (10:00) - firstTurnAt (08:00) = 2 hours.
        assert.equal(task.hoursLaunchToMerge, 2);
        assert.equal(day.zeroTouchShare, 1); // no touch evidence recorded for this task
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('leaves cost and hours null for a task absent from the eval cohort, never 0', async () => {
      const tmp = makeTmpDir();
      try {
        execFileSync('git', ['-C', tmp, 'init', '-q', '-b', 'main']);
        gitCommit(tmp, '2026-12-22T23:00:00Z', 'base');
        gitCommit(tmp, '2026-12-23T10:00:00Z', 'HOK-5678: untracked by evals (#501)');
        const context = buildReliabilityContext({ repoDir: tmp, github: false });
        const day = await buildMillDailyRecordDay({
          repoDir: tmp,
          date: '2026-12-23',
          context,
          evalCohortTasks: [],
          branches: ['main'],
        });
        assert.equal(day.mergedTasks.length, 1);
        assert.equal(day.mergedTasks[0].issue, 'HOK-5678');
        assert.equal(day.mergedTasks[0].costUsd, null);
        assert.equal(day.mergedTasks[0].hoursLaunchToMerge, null);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('passes millHours, monitorHours and unsticks straight through', async () => {
      const tmp = makeTmpDir();
      try {
        execFileSync('git', ['-C', tmp, 'init', '-q', '-b', 'main']);
        gitCommit(tmp, '2026-12-23T00:00:00Z', 'base');
        const context = buildReliabilityContext({ repoDir: tmp, github: false });
        const day = await buildMillDailyRecordDay({
          repoDir: tmp,
          date: '2026-12-23',
          context,
          evalCohortTasks: [],
          branches: ['main'],
          millHours: 20.5,
          monitorHours: 18,
          unsticks: [{ issue: 'HOK-1', command: 're-review', detail: 'no PR yet' }],
        });
        assert.equal(day.millHours, 20.5);
        assert.equal(day.monitorHours, 18);
        assert.deepEqual(day.unsticks, [{ issue: 'HOK-1', command: 're-review', detail: 'no PR yet' }]);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe('renderDaySection', () => {
    it('renders facts only — no scoring, ranking or recommendation language', () => {
      const day: MillDailyRecordDay = {
        date: '2026-12-23',
        millHours: 20,
        monitorHours: 18,
        mergedTasks: [{ issue: 'HOK-1', costUsd: 1.23, hoursLaunchToMerge: 2.5, touchCount: 0 }],
        touches: [],
        unsticks: [{ issue: 'HOK-2', command: 're-review' }],
        stalls: [{ issue: 'HOK-3', hours: 1.5, cause: 'unknown' }],
        zeroTouchShare: 1,
      };
      const text = renderDaySection(day);
      assert.match(text, /^## 2026-12-23/);
      assert.match(text, /HOK-1/);
      assert.match(text, /Zero-touch share: 100\.0%/);
      assert.doesNotMatch(text.toLowerCase(), /priority|score|rank|recommend/);
    });
  });
});
