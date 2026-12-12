#!/usr/bin/env -S npx tsx

/**
 * HOK-3642 attribution correction: find eval records where a Codex coder arm
 * was recorded as `coding-stopped-incomplete` (model-fault) due to the HOK-3631
 * bug, and optionally re-classify them as `operator-interrupted` (operator-fault)
 * to remove the false penalty from the model's reliability signal.
 *
 * HOK-3631 root cause: a `claude -p` child process spawned by a Codex test suite
 * inherited WAVEMILL_SESSION/WAVEMILL_ISSUE and wrote Stop hook records. Those
 * records settled the Codex stage as idle → `coding-stopped-incomplete`.
 *
 * Detection heuristic: Codex coder arm, `failureKind = coding-stopped-incomplete`,
 * `faultClass = model-fault`, in the window 2026-10-01..2026-12-11 (the HOK-3631
 * deployment range). The correction marks the record with a note and rewrites
 * `failureKind` / `faultClass` to `operator-interrupted` / `operator-fault`.
 *
 * Usage:
 *   npx tsx tools/correct-false-coding-stopped-incomplete.ts --dry-run
 *   npx tsx tools/correct-false-coding-stopped-incomplete.ts
 *   npx tsx tools/correct-false-coding-stopped-incomplete.ts --file path/to/evals.jsonl
 *   npx tsx tools/correct-false-coding-stopped-incomplete.ts --issue HOK-3600
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTool } from '../shared/lib/tool-runner.ts';

interface EvalRecord {
  id?: string;
  issueId?: string;
  prNumber?: number;
  agentType?: string;
  failureKind?: string | null;
  faultClass?: string | null;
  finishedAt?: string;
  metadata?: {
    correctedBy?: string;
    correctionNote?: string;
    originalFailureKind?: string;
    originalFaultClass?: string;
  };
  [key: string]: unknown;
}

const HOK_3631_WINDOW_START = '2026-10-01T00:00:00Z';
const HOK_3631_WINDOW_END   = '2026-12-11T23:59:59Z';

function isInWindow(finishedAt: string | undefined): boolean {
  if (!finishedAt) return false;
  const t = Date.parse(finishedAt);
  return t >= Date.parse(HOK_3631_WINDOW_START) && t <= Date.parse(HOK_3631_WINDOW_END);
}

function isAffected(record: EvalRecord, issueFilter?: string): boolean {
  if (issueFilter && record.issueId !== issueFilter) return false;
  if (record.failureKind !== 'coding-stopped-incomplete') return false;
  if (record.faultClass !== 'model-fault') return false;
  if (record.agentType !== 'codex') return false;
  if (!isInWindow(record.finishedAt)) return false;
  if (record.metadata?.correctedBy === 'hok-3642') return false; // already corrected
  return true;
}

function applyCorrection(record: EvalRecord): boolean {
  if (!isAffected(record)) return false;

  record.metadata = {
    ...(record.metadata ?? {}),
    correctedBy: 'hok-3642',
    correctionNote:
      'Reclassified from coding-stopped-incomplete (model-fault) to operator-interrupted '
      + '(operator-fault): a foreign claude -p child process (spawned by the Codex test suite) '
      + 'wrote Stop hook records that settled the Codex stage — HOK-3631/HOK-3642.',
    originalFailureKind: record.failureKind ?? '',
    originalFaultClass: record.faultClass ?? '',
  };
  record.failureKind = 'operator-interrupted';
  record.faultClass = 'operator-fault';
  return true;
}

function processFile(filePath: string, dryRun: boolean, issueFilter?: string): { total: number; changed: number } {
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');
  let changed = 0;
  const out: string[] = [];

  for (const line of lines) {
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    let record: EvalRecord;
    try {
      record = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (applyCorrection(record)) {
      changed += 1;
      out.push(JSON.stringify(record));
    } else {
      out.push(line);
    }
  }

  if (!dryRun && changed > 0) {
    writeFileSync(filePath, out.join('\n'), 'utf-8');
  }

  return { total: lines.filter((l) => l.trim()).length, changed };
}

const wavemillRoot = process.env.WAVEMILL_MILLED_REPO_DIR ?? process.env.REPO_DIR;
const DEFAULT_TARGETS = wavemillRoot
  ? [
      join(wavemillRoot, '.wavemill', 'evals', 'evals.jsonl'),
      join(wavemillRoot, '.wavemill', 'evals', 'aggregated-evals.jsonl'),
    ]
  : [];

await runTool({
  name: 'correct-false-coding-stopped-incomplete',
  description:
    'Find and optionally re-classify false coding-stopped-incomplete eval records caused by HOK-3631 (foreign claude child writing hook records before HOK-3642)',
  options: {
    'dry-run': { type: 'boolean', description: 'Report affected records without writing' },
    file: { type: 'string', description: 'Path to a specific evals.jsonl to process' },
    issue: { type: 'string', description: 'Restrict to a single Linear issue (e.g. HOK-3600)' },
  },
  examples: [
    'npx tsx tools/correct-false-coding-stopped-incomplete.ts --dry-run',
    'npx tsx tools/correct-false-coding-stopped-incomplete.ts',
    'npx tsx tools/correct-false-coding-stopped-incomplete.ts --issue HOK-3600',
  ],
  async run({ args }) {
    const dryRun = args['dry-run'] === true;
    const targets = args.file ? [args.file] : DEFAULT_TARGETS;
    const issueFilter = typeof args.issue === 'string' ? args.issue : undefined;

    let totalRecords = 0;
    let totalChanged = 0;

    for (const target of targets) {
      if (!existsSync(target)) {
        console.log(`Skipping (not found): ${target}`);
        continue;
      }
      const { total, changed } = processFile(target, dryRun, issueFilter);
      totalRecords += total;
      totalChanged += changed;
      console.log(`${target}: ${total} record(s), ${changed} corrected${dryRun ? ' (dry-run)' : ''}`);
    }

    console.log(`\nTotal: ${totalRecords} record(s) scanned, ${totalChanged} corrected${dryRun ? ' (dry-run — no files written)' : ''}`);
    if (dryRun && totalChanged > 0) {
      console.log('Re-run without --dry-run to apply the corrections.');
    }
  },
});
