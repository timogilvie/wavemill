// Re-run the ten-run evidence readers from the tested checkout; no eval writes.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const base = dirname(fileURLToPath(import.meta.url));
const code = resolve(process.argv[2]);
const load = (path: string) => import(pathToFileURL(join(code, path)).href);
const { resolveClaudeProjectsDirsFor } = await load('shared/lib/session-adapters.ts');
const { resolveStageExecutedModel } = await load('shared/lib/executed-model-resolver.ts');
const { detectSessionRedirects } = await load('shared/lib/intervention-detector.ts');
const { meterWorkflowCost } = await load('shared/lib/sdk-task-cost/meter.ts');
const { loadPricingTable } = await load('shared/lib/pricing/model-pricing.ts');
const out = join(base, 'extraction-v2');
const selection = JSON.parse(readFileSync(join(base, 'readiness/selection.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(base, 'readiness/manifest.json'), 'utf8'));
const evidence = JSON.parse(readFileSync(join(manifest.snapshot, 'canonical-readiness.json'), 'utf8'));
const detailed = JSON.parse(readFileSync(join(manifest.snapshot, 'session-audit-detail.json'), 'utf8'));
const results = [];
for (const run of selection.runs) {
  const old = evidence.find(r => r.issue === run.issue);
  const expected = detailed.find(r => r.issue === run.issue);
  const repoDir = '/Users/timothyogilvie/Dropbox/wavemill';
  const ownership = old.ownership.rows.filter(r => !r.cwd || r.cwd === run.worktree);
  const roots = resolveClaudeProjectsDirsFor([run.worktree], repoDir);
  const missed = expected.items.flatMap(i => i.foreignCwd ? [] : i.files)
    .filter(f => f.providerHome && f.foundByCanonicalProjectsReader === false);
  const nowFound = [...new Set(missed.map(f => f.source))].filter(path => roots.includes(dirname(path)));
  const dir = run.evidenceDirs.find(d => d.kind === 'live') ?? run.evidenceDirs[0];
  const branchName = run.branch ?? run.lifecycle?.attempt?.effectiveBranch ?? `task/${run.slug}`;
  const identity = resolveStageExecutedModel({ repoDir, worktreePath: run.worktree,
    featureDir: join(manifest.snapshot, dir.snapshot), stage: 'coding', branchName, existing: null });
  const redirects = detectSessionRedirects(run.worktree, branchName, run.issue, repoDir);
  const cost = await meterWorkflowCost({ repoDir, worktreePath: run.worktree, issueId: run.issue,
    branchName, ownership, pricingTable: loadPricingTable(repoDir), exactPricing: { enabled: false },
    label: 'discovery-replay', now: () => new Date(selection.capturedAt), logger: { log() {}, warn() {} } });
  results.push({ issue: run.issue, previouslyMissedProviderFiles: missed.length,
    recoveredProviderFiles: nowFound.length, executedModel: identity.executedModel,
    executionEvidenceStatus: identity.evidenceStatus, interventionTranscriptsRead: redirects.transcriptsRead,
    costStatus: cost.outcome.status, totalUsd: cost.outcome.totalCostUsd ?? null,
    codingUsd: cost.outcome.byKind?.coding ?? null,
    codingSummaries: (cost.summariesByStage.get('coding') ?? []).map(s => ({ harness: s.harness, totalCostUsd: s.total_cost_usd, coverage: s.coverage })),
    coverage: cost.outcome.attribution?.coverage ?? null,
    sourceSessionRefs: [...cost.sessionUsageRows.keys()],
  });
  console.log(JSON.stringify(results.at(-1)));
}
writeFileSync(join(out, 'ten-run-verification.json'), JSON.stringify({ codeRoot: code,
  cutoff: selection.capturedAt, notes: 'Read-only SDK replay, not a production eval backfill; missing/unpriced usage remains explicit.', results }, null, 2) + '\n');
