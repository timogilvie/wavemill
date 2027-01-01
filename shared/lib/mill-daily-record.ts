/**
 * Day aggregation for the mill daily record (HOK-3775).
 *
 * The backlog scorer runs outside the mill and cannot read its logs, the
 * human-touch record, or the cost ledger. This module builds one day's
 * worth of facts — purely by reading the existing touch classifier
 * (`reliability-metrics.ts` / `operator-intervention.ts`) and the existing
 * cost report (`cost-baseline/loader.ts`) — for `mill-daily-record-publisher.ts`
 * to write to Linear. No second touch filter, no new cost computation: this
 * is a join and a render over numbers those modules already produced.
 */
import type { OperatorTouchKind } from './operator-intervention.ts';
import {
  buildReliabilityContext,
  collectMergedTasks,
  computeTaskReliability,
  type ReliabilityContext,
  type TouchEvent,
} from './reliability-metrics.ts';
import { getReliabilityConfig } from './config.ts';
import { loadMergedEvalCohort, resolveBaselineSources, type EvalCohortTask } from './cost-baseline/loader.ts';
import type { BaselineSession } from './cost-baseline/types.ts';

export type MillDailyRecordClass = 'Rule' | 'Diagnosis' | 'Decision';

export interface MillDailyRecordDay {
  date: string;
  millHours: number | null;
  monitorHours: number | null;
  mergedTasks: Array<{ issue: string; costUsd: number | null; hoursLaunchToMerge: number | null; touchCount: number }>;
  touches: Array<{ issue: string; what: string; class: MillDailyRecordClass }>;
  unsticks: Array<{ issue: string; command: string; detail?: string }>;
  stalls: Array<{ issue: string; hours: number; cause: string }>;
  zeroTouchShare: number | null;
}

// ── NY calendar day → UTC window ────────────────────────────────────────────

const NY_INSTANT_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Offset (ms) to add to a UTC instant to get its America/New_York wall-clock reading. */
function nyOffsetMs(ms: number): number {
  const parts = NY_INSTANT_FORMATTER.formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - ms;
}

/** The UTC instant of `dateStr`'s midnight in America/New_York. */
function nyMidnightUtcMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const naiveMs = Date.UTC(y, m - 1, d, 0, 0, 0);
  return naiveMs - nyOffsetMs(naiveMs);
}

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` (an America/New_York calendar day) → its UTC `[since, until)` instant window. */
export function resolveNyDay(dateStr: string): { since: string; until: string } {
  return {
    since: new Date(nyMidnightUtcMs(dateStr)).toISOString(),
    until: new Date(nyMidnightUtcMs(addDays(dateStr, 1))).toISOString(),
  };
}

// ── Touch kind → record class ───────────────────────────────────────────────

/**
 * Mill deputy epic classes, keyed on the touch's evidence kind (not on the
 * O/L/S/R class, which mixes "why" with "who"): a nudge/ack the stall
 * playbook already names a pattern for is a missing **Rule**; a touch
 * written only after reading logs, a transcript or code is a **Diagnosis**;
 * a merge, relabel or hand-edit outside the mill is a **Decision** only the
 * operator could have made.
 */
export const TOUCH_KIND_RECORD_CLASS: Readonly<Record<OperatorTouchKind, MillDailyRecordClass>> = {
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

export function recordClassForTouch(touch: Pick<TouchEvent, 'kind'>): MillDailyRecordClass {
  return TOUCH_KIND_RECORD_CLASS[touch.kind];
}

function truncate(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function issueLabel(task: { issue?: string; prNumber?: string; title: string }): string {
  return task.issue ?? (task.prNumber ? `#${task.prNumber}` : task.title);
}

function earliestFirstTurnMs(sessions: BaselineSession[]): number | null {
  let earliest: number | null = null;
  for (const session of sessions) {
    const ms = session.firstTurnAt ? Date.parse(session.firstTurnAt) : NaN;
    if (Number.isFinite(ms) && (earliest === null || ms < earliest)) earliest = ms;
  }
  return earliest;
}

// ── Day aggregation ──────────────────────────────────────────────────────────

export interface BuildMillDailyRecordDayOptions {
  repoDir: string;
  /** `YYYY-MM-DD`, an America/New_York calendar day. */
  date: string;
  /** Monitor-supplied; `null` when not reported. */
  millHours?: number | null;
  monitorHours?: number | null;
  /** The monitor's own seam actions that day — never a human touch. */
  unsticks?: Array<{ issue: string; command: string; detail?: string }>;
  branches?: string[];
  /** Pre-built evidence context (tests); built from the repo when omitted. */
  context?: ReliabilityContext;
  /** Pre-loaded eval cohort (tests); read from `evals.jsonl` when omitted. */
  evalCohortTasks?: EvalCohortTask[];
}

/**
 * Join the day's merged-task touch classification (`computeTaskReliability`,
 * the same primitive `tools/report-reliability.ts` scores) with the day's
 * cost-cohort rows (`loadMergedEvalCohort`, the same primitive the cost
 * baseline reads) into one day's record.
 */
export async function buildMillDailyRecordDay(opts: BuildMillDailyRecordDayOptions): Promise<MillDailyRecordDay> {
  const { since, until } = resolveNyDay(opts.date);
  const ctx = opts.context ?? buildReliabilityContext({ repoDir: opts.repoDir });
  const merged = collectMergedTasks({
    repoDir: opts.repoDir,
    sinceIso: since,
    untilIso: until,
    ...(opts.branches ? { branches: opts.branches } : {}),
    archiveByPr: ctx.archiveByPr,
  });
  const stallMinutes = getReliabilityConfig(opts.repoDir).stallMinutes;
  const tasks = merged.map((task) => computeTaskReliability(task, ctx, { stallMinutes }));

  const evalCohortTasks = opts.evalCohortTasks
    ?? (await loadMergedEvalCohort(resolveBaselineSources(opts.repoDir).evalsPath, { since, until })).tasks;
  const costByIssue = new Map(evalCohortTasks.map((task) => [task.issueId, task]));

  const mergedTasks = tasks.map((t) => {
    const issue = issueLabel(t.task);
    const evalTask = costByIssue.get(issue);
    const earliestFirstTurn = evalTask ? earliestFirstTurnMs(evalTask.sessions) : null;
    const mergedAtMs = Date.parse(t.task.mergedAt);
    const hoursLaunchToMerge = earliestFirstTurn !== null && Number.isFinite(mergedAtMs)
      ? (mergedAtMs - earliestFirstTurn) / 3_600_000
      : null;
    return {
      issue,
      costUsd: evalTask?.workflowCost ?? null,
      hoursLaunchToMerge,
      touchCount: t.touchCount,
    };
  });

  const touches = tasks.flatMap((t) => {
    const issue = issueLabel(t.task);
    return t.touches.map((touch) => ({
      issue,
      what: truncate(touch.detail ?? touch.kind),
      class: recordClassForTouch(touch),
    }));
  });

  const stalls = tasks.flatMap((t) => {
    const issue = issueLabel(t.task);
    return t.stallIntervals
      .filter((interval) => interval.durationMs > 3_600_000)
      .map((interval) => ({
        issue,
        hours: interval.durationMs / 3_600_000,
        cause: interval.cause ?? 'unknown',
      }));
  });

  const zeroTouchShare = mergedTasks.length > 0
    ? mergedTasks.filter((t) => t.touchCount === 0).length / mergedTasks.length
    : null;

  return {
    date: opts.date,
    millHours: opts.millHours ?? null,
    monitorHours: opts.monitorHours ?? null,
    mergedTasks,
    touches,
    unsticks: opts.unsticks ?? [],
    stalls,
    zeroTouchShare,
  };
}

// ── Markdown render + 14-day ring buffer ────────────────────────────────────

export function upsertDaySection(existingContent: string, date: string, section: string, keep = 14): string {
  const sections = new Map<string, string>();
  const headerRe = /^## (\d{4}-\d{2}-\d{2})\s*$/gm;
  const headers: { date: string; bodyStart: number; headerStart: number }[] = [];
  for (const match of existingContent.matchAll(headerRe)) {
    headers.push({ date: match[1], bodyStart: match.index! + match[0].length, headerStart: match.index! });
  }
  for (let i = 0; i < headers.length; i++) {
    const bodyEnd = i + 1 < headers.length ? headers[i + 1].headerStart : existingContent.length;
    sections.set(headers[i].date, existingContent.slice(headers[i].bodyStart, bodyEnd).trim());
  }
  sections.set(date, section.replace(/^## \d{4}-\d{2}-\d{2}\s*\n/, '').trim());
  return [...sections.entries()].sort(([a], [b]) => b.localeCompare(a)).slice(0, keep).map(([day, body]) => `## ${day}\n\n${body}`).join('\n\n');
}

export function renderDaySection(day: MillDailyRecordDay): string {
  const lines = [`## ${day.date}`, '', `Mill hours: ${day.millHours ?? 'unknown'}; monitor hours: ${day.monitorHours ?? 'unknown'}.`, '', '### Merged tasks', '', '| Issue | Cost (USD) | Launch to merge (hours) | Human touches |', '| --- | ---: | ---: | ---: |', ...day.mergedTasks.map(t => `| ${t.issue} | ${t.costUsd ?? 'unknown'} | ${t.hoursLaunchToMerge ?? 'unknown'} | ${t.touchCount} |`), '', '### Human touches', '', ...day.touches.map(t => `- ${t.issue}: ${t.what} (${t.class})`), '', '### Monitor unsticks', '', ...day.unsticks.map(u => `- ${u.issue}: \`${u.command}\`${u.detail ? ` — ${u.detail}` : ''}`), '', '### Stalls over one hour', '', ...day.stalls.map(s => `- ${s.issue}: ${s.hours.toFixed(2)} hours; cause: ${s.cause}`), '', `Zero-touch share: ${day.zeroTouchShare === null ? 'unknown' : `${(day.zeroTouchShare * 100).toFixed(1)}%`}.`];
  return lines.join('\n');
}
