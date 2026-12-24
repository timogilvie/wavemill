#!/usr/bin/env -S npx tsx
/**
 * Publish the mill daily record (HOK-3775).
 *
 * Once a day, builds one `## YYYY-MM-DD` section — merged-task cost and
 * launch-to-merge hours, every human touch and its Mill-deputy class, the
 * monitor's own seam unsticks, stalls over an hour, and the zero-touch
 * share — and upserts it into the `Mill daily record` Linear document on
 * the `wavemill` project, so the backlog scorer (which cannot read the
 * mill's logs) can read it instead of guessing from Linear text.
 *
 * Pure wrapper over `shared/lib/mill-daily-record.ts` (the aggregation,
 * already the same touch classifier `tools/report-reliability.ts` scores,
 * and the same cost cohort `shared/lib/cost-baseline/loader.ts` reads) and
 * `shared/lib/mill-daily-record-publisher.ts` (the Linear write).
 *
 * `--mill-hours` and `--monitor-hours` are plain inputs, not derived: the
 * mill's text log lines carry only a time of day, no date, so a safe
 * per-day span cannot be read back out of them without guessing the host's
 * timezone. The record holds facts only — an honest "unknown" beats a
 * silently wrong number.
 */

import { runTool } from '../shared/lib/tool-runner.ts';
import { buildMillDailyRecordDay, resolveNyDay } from '../shared/lib/mill-daily-record.ts';
import { publishMillDailyRecord } from '../shared/lib/mill-daily-record-publisher.ts';

function yesterdayNy(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const today = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  today.setUTCDate(today.getUTCDate() - 1);
  return today.toISOString().slice(0, 10);
}

function parseUnstick(spec: string): { issue: string; command: string; detail?: string } {
  const [issue, command, ...rest] = spec.split(':');
  if (!issue || !command) {
    throw new Error(`--unstick expects "ISSUE:command[:detail]", got "${spec}"`);
  }
  const detail = rest.join(':');
  return detail ? { issue, command, detail } : { issue, command };
}

runTool({
  name: 'publish-mill-daily-record',
  description: 'Publish the daily mill touches/cost record the backlog scorer reads.',
  options: {
    date: { type: 'string', description: "Day to publish, YYYY-MM-DD (America/New_York). Default: yesterday." },
    'repo-dir': { type: 'string', description: 'Repository directory (default: cwd).' },
    project: { type: 'string', description: 'Linear project name. Default: wavemill.' },
    'mill-hours': { type: 'string', description: 'Hours the mill ran that day.' },
    'monitor-hours': { type: 'string', description: 'Hours a monitoring session ran that day.' },
    unstick: {
      type: 'string',
      multiple: true,
      description: 'A seam action the monitor took itself: "ISSUE:command[:detail]". Repeatable.',
    },
    'dry-run': { type: 'boolean', description: 'Print the record without publishing to Linear.' },
    json: { type: 'boolean', description: 'Emit a machine-readable result.' },
  },
  examples: [
    'npx tsx tools/publish-mill-daily-record.ts',
    'npx tsx tools/publish-mill-daily-record.ts --date 2026-12-23 --monitor-hours 18',
    "npx tsx tools/publish-mill-daily-record.ts --unstick 'HOK-1234:re-review:no PR yet' --dry-run",
  ],
  async run({ args }) {
    const date = args.date ?? yesterdayNy();
    const repoDir = args['repo-dir'] ?? process.cwd();
    const millHours = args['mill-hours'] !== undefined ? Number.parseFloat(args['mill-hours']) : null;
    const monitorHours = args['monitor-hours'] !== undefined ? Number.parseFloat(args['monitor-hours']) : null;
    const unsticks = (args.unstick ?? []).map(parseUnstick);

    resolveNyDay(date); // validates the date before any read-only work runs.
    const day = await buildMillDailyRecordDay({
      repoDir,
      date,
      millHours: Number.isFinite(millHours) ? millHours : null,
      monitorHours: Number.isFinite(monitorHours) ? monitorHours : null,
      unsticks,
    });

    if (args['dry-run']) {
      if (args.json) {
        process.stdout.write(`${JSON.stringify({ status: 'dry-run', day }, null, 2)}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(day, null, 2)}\n`);
      }
      return;
    }

    const result = await publishMillDailyRecord({
      day,
      ...(args.project ? { project: args.project } : {}),
    });

    if (args.json) {
      process.stdout.write(`${JSON.stringify({ status: 'ok', ...result }, null, 2)}\n`);
    } else {
      process.stdout.write(`${result.action} ${result.documentId} on project ${result.projectName} for ${date}.\n`);
      if (result.documentUrl) process.stdout.write(`${result.documentUrl}\n`);
    }
  },
});
