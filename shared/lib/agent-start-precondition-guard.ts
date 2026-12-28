// allow-agent-start-precondition: this is the invariant definition.
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

const SEAM_FILE = 'shared/lib/agent-adapters.sh';
const SEAM_FUNCTIONS = ['agent_claude_start_precondition_snippet', 'agent_codex_start_precondition_flags'];
const TRUST_WRITE_TOKEN = /hasTrustDialogAccepted|hasCompletedProjectOnboarding|hasCompletedOnboarding|customApiKeyResponses|trust_level/;
const SIGNATURE_ARRAY_START = /INTERACTIVE_PROMPT_SIGNATURES\s*:\s*InteractivePromptSignature\[\]\s*=\s*\[/;
const ALLOWED_SIGNATURE_IDS = new Set(['codex_model_retirement']);

/**
 * `shared/lib/agent-adapters.sh`'s two start-precondition functions are the
 * only place allowed to write Claude's `~/.claude.json` trust/onboarding
 * fields or construct a Codex `trust_level` directive. Everything else in
 * that file (and every other tracked source file) is scanned for the same
 * tokens — a line-oriented pattern cannot tell "inside the seam" from
 * "outside it" in one file, so this walks the two function bodies instead.
 */
function findTrustWriteOutsideSeam(source: string): StructuralMatch[] {
  const lines = source.split(/\r?\n/);
  const seamRanges: Array<[number, number]> = [];
  for (const fn of SEAM_FUNCTIONS) {
    const startIdx = lines.findIndex((l) => new RegExp(`^${fn}\\(\\)\\s*\\{`).test(l));
    if (startIdx < 0) continue; // missing entirely is its own problem, not this check's
    let endIdx = lines.length - 1;
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      if (lines[i] === '}') { endIdx = i; break; }
    }
    seamRanges.push([startIdx, endIdx]);
  }
  const inSeam = (i: number) => seamRanges.some(([s, e]) => i >= s && i <= e);

  const matches: StructuralMatch[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (inSeam(i)) continue;
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('#')) continue; // prose naming the forbidden shape is not an occurrence of it
    if (TRUST_WRITE_TOKEN.test(lines[i])) {
      matches.push({ line: i + 1, detail: 'trust/onboarding write outside the agent start-precondition seam' });
    }
  }
  return matches;
}

/**
 * HOK-3745: `INTERACTIVE_PROMPT_SIGNATURES` must never grow back. The
 * unrecognized-prompt problem this catalog used to patch one entry at a time
 * is now the general `sessionOpenedAt` / `agent-not-started` fact; a new
 * entry here is the exact mistake this issue fixed. `codex_model_retirement`
 * keeps its own signature because its outcome differs (a Hokusai reroute,
 * HOK-3517) — the ratchet allows only that one id.
 */
function findSignatureCatalogGrowth(source: string): StructuralMatch[] {
  const lines = source.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => SIGNATURE_ARRAY_START.test(l));
  if (startIdx < 0) return [];
  let endIdx = -1;
  for (let i = startIdx; i < lines.length; i += 1) {
    if (lines[i].trim() === '];') { endIdx = i; break; }
  }
  if (endIdx < 0) return [];

  const matches: StructuralMatch[] = [];
  const idPattern = /\bid:\s*'([^']+)'/;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const m = idPattern.exec(lines[i]);
    if (!m) continue;
    if (!ALLOWED_SIGNATURE_IDS.has(m[1])) {
      matches.push({ line: i + 1, detail: `new INTERACTIVE_PROMPT_SIGNATURES entry '${m[1]}'` });
    }
  }
  return matches;
}

/**
 * HOK-3745: "is this launched agent blocked before it ever started, or just
 * mid-turn and slow?" is answered only by `sessionOpenedAt` /
 * `agent-not-started` in `task-progress.ts` — never a new pane-text
 * signature. "Is this harness ready to start unattended in this worktree?"
 * is answered only by the two `agent-adapters.sh` start-precondition
 * functions — never a private trust/onboarding write.
 */
export const AGENT_START_PRECONDITION_GUARD: GuardSpec = {
  name: 'agent-start-precondition',
  invariantDocs: ['docs/invariants/agent-start-precondition.md'],
  findingNoun: 'private agent start-precondition write(s) or signature-catalog growth',
  suppressionMarker: 'allow-agent-start-precondition',
  allowlistFile: 'tools/agent-start-precondition-allowlist.txt',
  invariantPaths: [
    'shared/lib/agent-start-precondition-guard.ts',
    'tests/deepseek-first-run-seed.test.sh',
    'tests/codex-start-precondition.test.sh',
  ],
  patterns: [
    { name: 'claude-trust-write', lang: 'sh', re: TRUST_WRITE_TOKEN, excludePaths: [SEAM_FILE],
      description: 'Claude trust/onboarding and Codex trust_level are written only by agent-adapters.sh\'s two start-precondition functions (HOK-3745).' },
    { name: 'claude-trust-write-ts', lang: 'ts', re: TRUST_WRITE_TOKEN, excludePaths: [SEAM_FILE],
      description: 'Claude trust/onboarding and Codex trust_level are written only by agent-adapters.sh\'s two start-precondition functions (HOK-3745).' },
  ],
  structuralChecks: [
    {
      name: 'trust-write-outside-seam',
      description: 'A trust/onboarding write inside agent-adapters.sh must stay inside its two seam functions',
      paths: [SEAM_FILE],
      find: findTrustWriteOutsideSeam,
    },
    {
      name: 'signature-catalog-ratchet',
      description: 'INTERACTIVE_PROMPT_SIGNATURES must not grow past codex_model_retirement',
      paths: ['shared/lib/task-progress.ts'],
      find: findSignatureCatalogGrowth,
    },
  ],
  remediation: [
    'Agent start-precondition facts (HOK-3745):',
    '  Is the launched agent blocked before it started? task-progress.ts: sessionOpenedAt / blockingPrompt.id === "agent-not-started" — never a new INTERACTIVE_PROMPT_SIGNATURES entry.',
    '  Is the harness ready to start unattended? shared/lib/agent-adapters.sh: agent_claude_start_precondition_snippet (Claude) / agent_codex_start_precondition_flags (Codex) — the only place that writes Claude trust/onboarding or constructs a Codex trust_level directive.',
  ],
};
