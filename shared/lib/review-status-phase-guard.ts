import type { GuardSpec } from '../../tools/lib/source-guard.ts';

/** Prevents review-result status alone from selecting the active phase. */
export const REVIEW_STATUS_PHASE_GUARD: GuardSpec = {
  name: 'post-refusal-phase',
  findingNoun: 'review-status-only phase decisions',
  suppressionMarker: 'allow-post-refusal-phase',
  allowlistFile: 'tools/post-refusal-phase-allowlist.txt',
  invariantDocs: ['docs/invariants/post-refusal-phase.md'],
  invariantPaths: ['shared/lib/review-status-phase-guard.ts', 'docs/invariants/post-refusal-phase.md'],
  patterns: [
    {
      name: 'review-result-status-ternary',
      description: 'review-result status truthiness cannot select the phase',
      lang: 'ts',
      re: /(?:reviewResult|review_result)\??\.status\s*\?\s*['"]review['"]/i,
    },
  ],
  structuralChecks: [{
    name: 'resolve-phase-review-status',
    description: 'resolve_phase cannot derive the phase from a review status field',
    paths: ['shared/lib/wavemill-monitor.sh', 'tests/stage-state.test.sh'],
    find(sourceText) {
      const match = sourceText.match(/(?:^|\n)resolve_phase\(\)\s*\{/);
      if (!match || match.index === undefined) return [];
      const start = match.index + match[0].length;
      let depth = 1;
      let end = start;
      for (; end < sourceText.length && depth > 0; end++) {
        if (sourceText[end] === '{') depth++;
        else if (sourceText[end] === '}') depth--;
      }
      const body = sourceText.slice(start, end);
      const statusRead = /(?:review_status|review_result_status|\.review-result\.json)/i.exec(body);
      if (statusRead) {
        const prefix = sourceText.slice(0, start + statusRead.index);
        return [{ line: prefix.split('\n').length, detail: 'review status read inside resolve_phase' }];
      }
      if (!body.includes('review_result_head_matches_current_head') || !body.includes('coding_launch_after_review_refusal')) {
        return [{ line: sourceText.slice(0, start).split('\n').length, detail: 'phase decision must compare the reviewed head with current HEAD' }];
      }
      return [];
    },
  }, {
    name: 'review-status-phase-outside-resolver',
    description: 'no source file may select the review phase from a review status comparison',
    find(sourceText) {
      const lines = sourceText.split('\n');
      for (let index = 0; index < lines.length; index++) {
        if (!/\b\w*review\w*status\w*\b/i.test(lines[index])) continue;
        if (!/(?:==|===|!=|=|\btest\b|\-n\s+|if\s*\()/.test(lines[index])) continue;
        const branch = lines.slice(index, index + 6).join('\n');
        if (/(?:echo|printf)\s+["']?review\b|(?:phase|resolved_phase)\s*=\s*["']review\b/i.test(branch)) {
          return [{ line: index + 1, detail: 'review status comparison selects phase=review' }];
        }
      }
      return [];
    },
  }],
  remediation: ['resolve_phase is the single phase decision.', 'A refused verdict remains evidence; compare its reviewed head with the current head.'],
};
