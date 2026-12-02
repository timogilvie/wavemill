// Read frozen evidence only; classification stays in the production primitive.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { classifyOperatorTouch, parseOperatorInterventions } from '../../shared/lib/operator-intervention.ts';
import { parseTaskId } from '../../shared/lib/task-identity.ts';
const out = new URL('./historical-recovery/', import.meta.url).pathname;
const m = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
const seen = new Set<string>();
const rows: unknown[] = [];
for (const s of m.sources) {
  const name = basename(s.originalSource ?? s.source);
  if (!['.operator-intervention.json', '.operator-events.jsonl', 'operator-touches.jsonl'].includes(name)) continue;
  if (seen.has(s.sha256)) continue;
  seen.add(s.sha256);
  const text = readFileSync(join(m.rawRoot, s.blob), 'utf8');
  let values: any[] = [];
  try { values = name.endsWith('.jsonl') ? text.split('\n').filter(Boolean).map(JSON.parse) : parseOperatorInterventions(JSON.parse(text)); }
  catch { continue; }
  for (const r of values) {
    const id = parseTaskId(r.issue ?? r.issueId);
    if (!id) continue;
    const kind = name === '.operator-intervention.json' ? 'operator-intervention'
      : name === '.operator-events.jsonl' ? 'operator-event' : r.kind;
    const detail = name === '.operator-intervention.json' ? r.trigger ?? r.summary
      : name === '.operator-events.jsonl' ? `${r.command ?? 'operator'} ${r.detail ?? ''}` : r.detail;
    rows.push({task: id.taskId, at: r.occurredAt ?? r.at, source: s.source,
      sha256: s.sha256, sourceKind: name, classification: classifyOperatorTouch({kind, detail}),
      detail, summary: r.summary, actions: r.actionsTaken, stage: r.stage});
  }
}
// Detailed operator narratives remain in the protected evidence store.
writeFileSync(join(m.rawRoot, 'canonical-touches.json'), JSON.stringify(rows, null, 2));
console.log(JSON.stringify({classifiedRecords: rows.length, tasks: new Set(rows.map((r:any)=>r.task)).size}));
