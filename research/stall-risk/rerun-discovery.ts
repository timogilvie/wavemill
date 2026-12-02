// Re-extract the frozen cohort with a specified, tested checkout's shared discovery.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, linkSync, copyFileSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

const base = dirname(fileURLToPath(import.meta.url));
const codeRoot = resolve(process.argv[2]);
const { resolveClaudeProjectsDirsFor } = await import(pathToFileURL(join(codeRoot, 'shared/lib/session-adapters.ts')).href);
const out = join(base, 'extraction-v2');
const snap = '/private/tmp/hok3474-stall-risk-extraction-v2';
if (existsSync(snap)) throw new Error('Refusing to overwrite extraction-v2 snapshot');
mkdirSync(out, { recursive: true });
mkdirSync(snap);
const original = JSON.parse(readFileSync(join(base, 'manifest.json'), 'utf8'));
const canonical = JSON.parse(readFileSync(join(base, 'canonical-audit.json'), 'utf8'));
const manifest = { ...original, snapshotRoot: snap, originalSnapshotRoot: original.snapshotRoot,
  additionalTranscriptCaptureAt: new Date().toISOString(), extractionCodeRoot: codeRoot,
  sources: original.sources.map(s => ({ ...s })) };
// Immutable source bytes are shared by hard link, never rewritten.
for (const source of original.sources) {
  const dest = join(snap, source.snapshot);
  mkdirSync(dirname(dest), { recursive: true });
  if (!existsSync(dest)) linkSync(join(original.snapshotRoot, source.snapshot), dest);
}
for (const name of ['canonical-audit.json', 'session-identities.json', 'protocol.json']) copyFileSync(join(base, name), join(out, name));
copyFileSync(join(original.snapshotRoot, 'trace-records.json'), join(snap, 'trace-records.json'));

const files = new Map<string, Set<string>>();
function indexDir(dir: string, recursive = false) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && recursive) indexDir(path, true);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const stem = entry.name.slice(0, -6);
      if (!files.has(stem)) files.set(stem, new Set());
      files.get(stem)!.add(path);
    }
  }
}
indexDir(join(homedir(), '.claude/projects'), true);
indexDir(join(homedir(), '.codex/sessions'), true);
const refs = new Map<string, { task: string; sid: string }>();
const add = (task: string, sid: string) => refs.set(JSON.stringify([task, sid]), { task, sid });
for (const repo of canonical) {
  const name = basename(repo.repo);
  const rows = readFileSync(join(original.snapshotRoot, name, 'evals.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const cwds = new Set<string>();
  for (const row of rows) for (const ec of row.executionEconomics ?? []) for (const s of ec.sessions ?? []) {
    if (s.stageRole?.value === 'coding') add(row.issueId, s.sessionId);
  }
  for (const task of repo.tasks) {
    const terminal = join(original.snapshotRoot, name, 'artifacts', task.name, 'terminal-record.json');
    if (existsSync(terminal)) {
      const cwd = JSON.parse(readFileSync(terminal, 'utf8')).worktree;
      if (cwd) cwds.add(cwd);
    }
    for (const row of task.ownership?.rows ?? []) {
      if (row.cwd) cwds.add(row.cwd);
      if (row.stage === 'coding' || row.kind === 'coding') add(task.name, row.sessionRef);
    }
  }
  for (const dir of resolveClaudeProjectsDirsFor([...cwds], repo.repo)) indexDir(dir);
}
const found: string[][] = [];
let added = 0;
for (const { task, sid } of refs.values()) {
  const candidates = [...files].flatMap(([stem, paths]) => stem === sid || stem.endsWith('-' + sid) ? [...paths] : []).sort();
  if (!candidates.length) continue;
  const path = candidates[0];
  found.push([task, sid, path]);
  const data = readFileSync(path);
  const sha = createHash('sha256').update(data).digest('hex');
  const relative = join('external-transcripts', sid, `${sha.slice(0, 16)}-${basename(path)}`);
  const existing = manifest.sources.some(s => s.sha256 === sha && s.snapshot.startsWith(`external-transcripts/${sid}/`));
  if (existing) continue;
  const dest = join(snap, relative);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, data);
  manifest.sources.push({ source: path, snapshot: relative, bytes: data.length, sha256: sha });
  added++;
}
writeFileSync(join(snap, 'coding-session-paths.json'), JSON.stringify(found, null, 2) + '\n');
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const summary = { references: refs.size, previousFound: JSON.parse(readFileSync(join(original.snapshotRoot, 'coding-session-paths.json'), 'utf8')).length,
  found: found.length, additionalTranscriptFiles: added, snapshot: snap,
  note: 'Same frozen eval/ownership cohort; additional transcript bytes captured later. No labels or production evals overwritten.' };
writeFileSync(join(out, 'discovery-summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
