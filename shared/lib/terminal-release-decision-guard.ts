import type { GuardSpec } from '../../tools/lib/source-guard.ts';

function findClassifiedReturn(source: string): { line: number }[] {
  const start = source.indexOf('export function decideTerminalTask(');
  if (start < 0) return [];
  const open = source.indexOf('{', start);
  let depth = 1;
  let end = open + 1;
  for (; end < source.length && depth; end += 1) {
    if (source[end] === '{') depth += 1;
    if (source[end] === '}') depth -= 1;
  }
  const body = source.slice(open + 1, end - 1);
  const branch = /if\s*\(\s*classified\b[^)]*\)\s*\{([\s\S]*?)\breturn\b/.exec(body);
  return branch ? [{ line: source.slice(0, open + 1 + branch.index).split('\n').length }] : [];
}

export const TERMINAL_RELEASE_DECISION_GUARD: GuardSpec = {
  name: 'terminal-release-decision',
  invariantDocs: ['docs/invariants/terminal-release-decision.md'],
  findingNoun: 'duplicate terminal release decision(s)',
  suppressionMarker: 'allow-terminal-release-decision',
  allowlistFile: 'tools/terminal-release-decision-allowlist.txt',
  invariantPaths: ['shared/lib/terminal-release-decision-guard.ts', 'shared/lib/change-identity.ts', 'tools/check-terminal-release-decision.ts'], // install-paths: allow invariantPaths registry, not an argv target
  patterns: [{
    name: 'git-cherry-cleanup',
    description: 'cleanup must compare local and PR change identity through change-identity.ts, not invoke git cherry',
    lang: 'both',
    re: /\bgit\s+(?:-C\s+\S+\s+)?cherry\b/,
    scopedPaths: ['shared/lib/terminal-inbox-cleanup.ts', 'shared/lib/wavemill-common.sh', 'shared/lib/monitor-async-jobs.sh', 'shared/lib/task-residue-archive.ts'],
  }],
  structuralChecks: [{
    name: 'classifier-verdict-early-return',
    description: 'decideTerminalTask must treat classifier output as evidence only',
    paths: ['shared/lib/terminal-inbox-cleanup.ts'],
    find: findClassifiedReturn,
  }],
  remediation: ['One release decision lives in decideTerminalTask, using settled outcome, change identity, and owned dirt.', 'The shell classifier reports evidence only; cleanup must not use git cherry.'],
};
