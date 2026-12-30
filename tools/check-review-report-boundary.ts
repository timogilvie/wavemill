#!/usr/bin/env -S npx tsx
/**
 * Preflight guard (HOK-3448, HOK-3800): one boundary for Claude CLI stdout,
 * and one review report — the contract JSON. No module reads a review tool
 * report, and every Claude review call denies the CLI's reporting tool.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardCli, type GuardSpec, type StructuralMatch } from './lib/source-guard.ts';

const CLI_OUTPUT = 'shared/lib/model-adapters/claude-cli-output.ts';
const REVIEW_ENGINE = 'shared/lib/review-engine.ts';
const STDOUT_READERS = ['shared/lib/llm-cli.ts', 'shared/lib/model-adapters/', REVIEW_ENGINE];
const DENY_FLAGS = 'CLAUDE_REVIEW_CLI_FLAGS';

/**
 * Every `callLLM(...)` in the review engine must pass the deny flags, and no
 * `cliFlags` there may name anything else (HOK-3800).
 */
export function findReviewCallsWithoutDenyFlag(sourceText: string): StructuralMatch[] {
  const lines = sourceText.split(/\r?\n/);
  const matches: StructuralMatch[] = [];
  const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);
  lines.forEach((line, index) => {
    if (isComment(line)) return;
    const call = line.indexOf('callLLM(');
    if (call >= 0) {
      let depth = 0;
      let body = '';
      outer: for (let i = index; i < lines.length; i += 1) {
        const text = i === index ? lines[i].slice(call + 'callLLM'.length) : lines[i];
        for (const ch of text) {
          body += ch;
          if (ch === '(') depth += 1;
          if (ch === ')' && --depth === 0) break outer;
        }
        body += '\n';
      }
      if (!body.includes(DENY_FLAGS)) {
        matches.push({ line: index + 1, detail: `callLLM without ${DENY_FLAGS}` });
      }
    }
    if (/\bcliFlags\s*:/.test(line) && !line.includes(DENY_FLAGS)) {
      matches.push({ line: index + 1, detail: `cliFlags without ${DENY_FLAGS}` });
    }
  });
  if (!sourceText.includes(DENY_FLAGS)) {
    matches.push({ line: 1, detail: `${REVIEW_ENGINE} never passes ${DENY_FLAGS}` });
  }
  return matches;
}

export const REVIEW_REPORT_BOUNDARY_GUARD: GuardSpec = {
  name: 'review-report-boundary',
  invariantDocs: ['docs/invariants/review-result.md'],
  findingNoun: 'review-report boundary violation(s)',
  suppressionMarker: 'allow-review-report-boundary',
  allowlistFile: 'tools/review-report-boundary-allowlist.txt',
  invariantPaths: [
    'tools/check-review-report-boundary.ts', // install-paths: allow source-guard file identity, not an executable argv
  ],
  patterns: [
    {
      name: 'retired-text-completion',
      description: 'looksLikeJson and unwrapJsonEnvelope were deleted in HOK-3448; use the single claude-cli-output boundary.',
      lang: 'both',
      re: /\blooksLikeJson\b|\bunwrapJsonEnvelope\b/,
    },
    {
      name: 'private-report-findings',
      description: 'The ReportFindings tool name lives only in claude-cli-output.ts, as the tool every review denies (CLAUDE_REVIEW_CLI_FLAGS).',
      lang: 'both',
      scopedPaths: STDOUT_READERS,
      excludePaths: [CLI_OUTPUT],
      re: /\bReportFindings\b|\bCLAUDE_CLI_REPORT_TOOL\b/,
    },
    {
      name: 'review-tool-report-reader',
      description: 'A review tool report is never read (HOK-3800): the contract JSON parsed by parseNativeReviewResponse is the only review report.',
      lang: 'ts',
      scopedPaths: ['shared/lib/', 'tools/'],
      re: /\b(?:structuredReport|structuredReportError|toolReport|toolReportError|ReviewToolReport|ReportedReviewFinding|extractToolReport|reviewContractFromToolReport|REPORT_FINDINGS_SOURCE)\b/,
    },
    {
      name: 'private-claude-envelope-is_error',
      description: 'Reading .is_error outside claude-cli-output.ts duplicates the single stdout interpreter.',
      lang: 'ts',
      scopedPaths: STDOUT_READERS,
      excludePaths: [CLI_OUTPUT],
      re: /\.is_error\b/,
    },
    {
      name: 'private-claude-envelope-total_cost_usd',
      description: 'Reading total_cost_usd outside claude-cli-output.ts duplicates the single stdout interpreter.',
      lang: 'ts',
      scopedPaths: STDOUT_READERS,
      excludePaths: [CLI_OUTPUT],
      re: /\btotal_cost_usd\b/,
    },
    {
      name: 'private-claude-envelope-modelUsage',
      description: 'Reading modelUsage outside claude-cli-output.ts duplicates the single stdout interpreter.',
      lang: 'ts',
      scopedPaths: STDOUT_READERS,
      excludePaths: [CLI_OUTPUT],
      re: /\bmodelUsage\b/,
    },
    {
      name: 'review-tool-use-scan',
      description: 'Scanning tool_use / tool_result blocks reads a tool report; claude-cli-output.ts reads only the result envelope (HOK-3800).',
      lang: 'ts',
      scopedPaths: ['shared/lib/model-adapters/', REVIEW_ENGINE],
      re: /type\s*===?\s*['"]tool_(?:use|result)['"]/,
    },
  ],
  structuralChecks: [
    {
      name: 'review-call-deny-flag',
      description: `every Claude review call passes cliFlags ${DENY_FLAGS} (--disallowedTools ReportFindings)`,
      paths: [REVIEW_ENGINE],
      find: findReviewCallsWithoutDenyFlag,
    },
  ],
  remediation: [
    'Claude CLI stdout is read only by shared/lib/model-adapters/claude-cli-output.ts, and only its result envelope.',
    'The review report is the contract JSON parsed by parseNativeReviewResponse; never read a ReportFindings tool call.',
    'Claude review calls pass cliFlags: [...CLAUDE_REVIEW_CLI_FLAGS] so the reviewer has no second report channel.',
  ],
};

const filename = fileURLToPath(import.meta.url);
if (process.argv[1] === filename) {
  runGuardCli(REVIEW_REPORT_BOUNDARY_GUARD, process.argv[2] ?? join(dirname(filename), '..'));
}
