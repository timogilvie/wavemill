import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function interval(start, end) {
  return start > 0 && end >= start && Number.isSafeInteger(start) && Number.isSafeInteger(end);
}

// Partition wall time once. If a callee is instrumented inside another
// callee, attribute their shared time to the more specific span.
function calleeTimes(start, end, steps) {
  const spans = steps
    .map(([name, from, to]) => ({ name, from: Math.max(start, from), to: Math.min(end, to) }))
    .filter(({ from, to }) => from < to)
    .sort((left, right) => (left.to - left.from) - (right.to - right.from));
  const boundaries = [...new Set([start, end, ...spans.flatMap(({ from, to }) => [from, to])])]
    .sort((left, right) => left - right);
  const callees = {};
  for (let index = 1; index < boundaries.length; index++) {
    const from = boundaries[index - 1];
    const to = boundaries[index];
    const name = spans.find((span) => span.from <= from && to <= span.to)?.name ?? 'unattributed';
    callees[name] = (callees[name] ?? 0) + to - from;
  }
  return callees;
}

export function deriveJourneyTiming(events) {
  const pending = new Map();
  const lastFinish = new Map();
  const ticks = [];
  const harnessMs = { setup: 0, tend: 0, teardown: 0 };
  let incompletePasses = 0;
  let betweenTickMs = 0;
  for (const row of events.split('\n')) {
    const [producer, kind, first, second, third] = row.split('\t');
    if (producer === 'harness' && Object.hasOwn(harnessMs, kind)) {
      if (interval(Number(first), Number(second))) harnessMs[kind] += Number(second) - Number(first);
      continue;
    }
    const pass = pending.get(producer);
    if (kind === 'start') {
      if (pass) incompletePasses++;
      const start = Number(first);
      const previousFinish = lastFinish.get(producer);
      if (interval(previousFinish, start)) betweenTickMs += start - previousFinish;
      lastFinish.delete(producer);
      pending.set(producer, { start, steps: [], spawns: null });
    } else if (pass && kind === 'step' && interval(Number(second), Number(third))) {
      pass.steps.push([first, Number(second), Number(third)]);
    } else if (pass && kind === 'spawns') {
      pass.spawns = { node: Number(first), gh: Number(second), jq: Number(third) };
    } else if (pass && kind === 'finish') {
      const [tick, bodyEnd, end] = [first, second, third].map(Number);
      if (!Number.isSafeInteger(tick) || tick < 1 || !interval(pass.start, bodyEnd) || !interval(bodyEnd, end)) {
        continue;
      }
      pass.steps.push(['timingAndTickAdvance', bodyEnd, end]);
      ticks.push({
        tick,
        monitorPid: Number(producer),
        elapsedMs: end - pass.start,
        calleesMs: calleeTimes(pass.start, end, pass.steps),
        spawns: pass.spawns,
      });
      pending.delete(producer);
      lastFinish.set(producer, end);
    }
  }

  const totalMs = ticks.reduce((total, tick) => total + tick.elapsedMs, 0);
  const totals = {};
  for (const tick of ticks) {
    for (const [name, elapsedMs] of Object.entries(tick.calleesMs)) {
      totals[name] = (totals[name] ?? 0) + elapsedMs;
    }
  }
  const topCallees = Object.entries(totals)
    .filter(([name]) => name !== 'unattributed')
    .sort(([left, leftMs], [right, rightMs]) => rightMs - leftMs || left.localeCompare(right))
    .slice(0, 3)
    .map(([name, elapsedMs]) => ({ name, elapsedMs, share: elapsedMs / totalMs }));

  // Harness spans can run concurrently with the monitor. Report their own
  // elapsed times separately from the monitor's per-tick wall-time shares.
  return { ticks, incompletePasses: incompletePasses + pending.size, totalMs, betweenTickMs, topCallees, harnessMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, id, elapsed, result] = process.argv;
  const monitorTiming = deriveJourneyTiming(readFileSync(file, 'utf8'));
  console.log(JSON.stringify({ id, elapsedMs: Number(elapsed), result, monitorTiming }));
}
