import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { readOwnershipFiles } from '../../shared/lib/session-ownership.ts';
import { readStageResultSync } from '../../shared/lib/intervention-detector.ts';
import { resolveClaudeProjectsDirsFor } from '../../shared/lib/session-adapters.ts';
import { buildEvalsIndex, collectOperatorTouches } from '../../shared/lib/reliability-metrics.ts';

const root = new URL('../../', import.meta.url).pathname;
const output = new URL('./readiness/', import.meta.url).pathname;
const selection = JSON.parse(readFileSync(join(output, 'selection.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'));
const snap = manifest.snapshot;
const evals = buildEvalsIndex(join(snap, 'evals.jsonl'));
const contexts = { repoDir: root, evals, github: { enabled: false } };
const results = [];
for (const run of selection.runs) {
  const dirs = run.evidenceDirs.map(d => ({ ...d, path: join(snap, d.snapshot) }));
  const ownershipFiles = dirs.map(d => join(d.path, '.session-ownership.jsonl')).filter(existsSync);
  const ownership = readOwnershipFiles(ownershipFiles);
  const discoveredProjectDirs = resolveClaudeProjectsDirsFor([run.worktree, root].filter(Boolean));
  const raw = ownershipFiles.flatMap(p => readFileSync(p, 'utf8').split('\n').filter(Boolean).map(JSON.parse));
  const rawLaunches = [...new Map(raw.filter(r => r.type === 'launch').map(r => [JSON.stringify(r), r])).values()];
  const stageResults = dirs.flatMap(d => ['planning', 'coding', 'review', 'ready'].flatMap(stage => {
    const path = join(d.path, `.${stage}-result.json`);
    const result = readStageResultSync(path);
    return result ? [{ source: path, stage, result }] : [];
  }));
  const archive = dirs.find(d => d.kind === 'archive');
  const live = dirs.find(d => d.kind === 'live');
  let touches = [], touchError = null;
  try {
    const all = collectOperatorTouches({ repoDir: root, context: contexts,
      task: { issue: run.issue, title: run.issue, mergedAt: run.createdAt ?? selection.capturedAt,
        worktree: run.worktree, branch: run.branch,
        ...(archive ? { archiveDir: archive.path } : {}), ...(live ? { featureDir: live.path } : {}) } });
    touches = all.filter(t => Date.parse(t.at) >= Date.parse(run.selectedLaunchAt));
  } catch (error) { touchError = String(error); }
  results.push({ issue: run.issue, runId: run.runId, rawLaunches, ownership, discoveredProjectDirs,
    stageResults, touches, touchError });
}
// Full evidence/touch text remains in the private snapshot.
writeFileSync(join(snap, 'canonical-readiness.json'), JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results.map(r => ({ issue: r.issue, rawLaunches: r.rawLaunches.length,
  canonicalSessions: r.ownership.rows.length, stageResults: r.stageResults.length,
  touches: r.touches.reduce((c, t) => { c[t.attribution] = (c[t.attribution] ?? 0) + 1; return c; }, {}),
  touchError: r.touchError })), null, 2));
