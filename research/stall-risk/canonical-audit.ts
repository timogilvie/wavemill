// Offline audit adapter: reuse production identity, deduplication and ownership readers.
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deduplicateEvalRecords } from '../../shared/lib/eval-deduplication.ts';
import { parseTaskId, challengerTaskId, ISSUE_ID_WORD_RE } from '../../shared/lib/task-identity.ts';
import { resolveEvalsDir } from '../../shared/lib/evals-paths.ts';
import { readOwnershipFiles } from '../../shared/lib/session-ownership.ts';
import { classifyOperatorTouch, evalDetectorName } from '../../shared/lib/operator-intervention.ts';

const output = new URL('.', import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'));
const records = [];
for (const repo of manifest.repositories) {
  const dir = join(manifest.snapshotRoot, repo.snapshot);
  if (!repo.evalExists) continue;
  const rows = readFileSync(join(dir, 'evals.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const dedup = deduplicateEvalRecords(rows);
  const reliabilityPath = join(dir, 'reliability-records.jsonl');
  const reliability = existsSync(reliabilityPath)
    ? readFileSync(reliabilityPath, 'utf8').split('\n').filter(Boolean).map(line => {
      const row = JSON.parse(line);
      const parsed = parseTaskId(row.issueId);
      const key = parsed && row.challengeRole === 'challenger' ? challengerTaskId(parsed.linearId) : parsed?.taskId;
      return { ...row, identity: parseTaskId(key) };
    }) : [];
  const archive = join(dir, 'artifacts');
  const tasks = existsSync(archive) ? readdirSync(archive).map(name => {
    const taskDir = join(archive, name);
    const ownershipPath = join(taskDir, '.session-ownership.jsonl');
    const ownership = existsSync(ownershipPath) ? readOwnershipFiles([ownershipPath]) : null;
    return { name, identity: parseTaskId(name), ownership };
  }) : [];
  const touches = rows.flatMap(row => (row.interventions ?? []).map(ev => {
    const detector = evalDetectorName(ev.note ?? ev.type);
    const kind = detector === 'session_redirect' ? 'session-redirect'
      : detector === 'operator_recovery' ? 'operator-intervention'
      : detector === 'manual_edit' ? 'manual-push' : 'eval-intervention';
    const detail = ev.note ?? ev.type;
    // Eval copies lack transcript provenance: these are candidate labels only.
    const classification = classifyOperatorTouch({ kind, detail,
      ...(kind === 'session-redirect' ? { text: detail.replace(/^\[[a-z_]+\]\s*/, '') } : {}) });
    return { issueId: row.issueId, evalId: row.id, timestamp: ev.timestamp,
      detector, ...classification };
  }));
  let canonicalEvalsDir: string | null = null;
  let configError: string | null = null;
  try { canonicalEvalsDir = resolveEvalsDir(undefined, repo.repo).dir; }
  catch (error) { configError = String(error); }
  records.push({ repo: repo.repo, canonicalEvalsDir, configError,
    explicitInventoryPath: resolveEvalsDir(repo.evalDir).dir,
    snapshotDirMatchesCanonical: canonicalEvalsDir === repo.evalDir,
    total: dedup.totalRecords, canonicalUniqueIssuePr: dedup.uniqueRecords,
    duplicatesRemoved: dedup.duplicatesRemoved,
    canonicalPriced: dedup.deduplicatedRecords.filter(r => typeof r.workflowCost === 'number').length,
    tasks, reliability, candidateTouches: touches,
    dedupKeys: dedup.deduplicatedRecords.map(r => ({ id: r.id, issueId: r.issueId,
      prUrl: r.prUrl, timestamp: r.timestamp, workflowCost: r.workflowCost })) });
}
writeFileSync(join(output, 'canonical-audit.json'), JSON.stringify(records, null, 2) + '\n');
const sessionIdentities = manifest.sources.filter(s => /native-transcripts|session-events/.test(s.snapshot))
  .map(s => ({ snapshot: s.snapshot, identity: parseTaskId(s.snapshot.split('/').at(-1)?.match(ISSUE_ID_WORD_RE)?.[0]) }));
writeFileSync(join(output, 'session-identities.json'), JSON.stringify(sessionIdentities, null, 2) + '\n');
console.log(JSON.stringify(records.map(({ repo, total, canonicalUniqueIssuePr, canonicalPriced,
  snapshotDirMatchesCanonical }) => ({ repo, total, canonicalUniqueIssuePr, canonicalPriced, snapshotDirMatchesCanonical }))));
