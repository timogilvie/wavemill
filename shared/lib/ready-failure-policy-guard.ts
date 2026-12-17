// allow-ready-failure-policy: this file *is* the Ready-failure-policy guard;
// its pattern table names every forbidden shape. It is auto-excluded from its
// own scan (see invariantPaths); the marker above is defensive.
/**
 * Preflight guard for the one Ready-failure disposition (HOK-3371): every
 * Ready-failure branch in the monitor is classified by the single failure
 * policy (`failure_policy_decide` / `classifyFailure`) through
 * `ready_failure_classify_and_act`. A Ready-failure branch that acts on a
 * stage name, a private counter, or a bare default is exactly what the
 * invariant forbids.
 *
 * Shapes caught:
 * - a Ready-failure branch (the `set_ready_pass_labels` failure caller, the
 *   `ready_status == failed` block) with no policy call in its block;
 * - the `transition_stage="github-api"` magic default that used to hide every
 *   untyped failure as a GitHub API failure;
 * - any live reference to the retired `failed-ready-recheck` private bucket
 *   (the upgrade-compatibility shims in bounded-retry.sh /
 *   condition-reconciler.sh / ledger-consistency.ts / observer.ts are
 *   allowlisted with a reason; the ratchet forces them out once they go).
 */
import type { GuardSpec, StructuralMatch } from '../../tools/lib/source-guard.ts';

/** How far past an anchor the enclosing Ready-failure branch can extend. */
const MAX_BRANCH_LINES = 60;

const POLICY_CALL = /failure_policy_decide|classifyFailure|ready_failure_classify_and_act/;

/**
 * HOK-3513: a conflict after Ready passed has ONE disposition. The mill
 * withdraws the verdict through `readyVerdictInvalidation` /
 * `invalidate_ready_verdict`, and repair happens only in `launch_ready_phase`'s
 * CONFLICTED branch (mill-side base merge + one resolver per (head, base)).
 *
 * A site that reads conflict mergeability and then PARKS the PR — needs-user,
 * an escalation, a bounded-retry exhaustion, a stale mark, a candidate
 * demotion — is a second conflict disposition: it leaves the conflict
 * unrepaired until a person touches it. That is the incident this invariant
 * exists to prevent.
 */
/**
 * A read that names a merge conflict: GitHub's `CONFLICTING` mergeable /
 * `DIRTY` mergeStateStatus, Ready's `CONFLICTED` artifact, shell's
 * `conflict:*` result shape, or a typed `'conflict'` status comparison.
 * Deliberately not the bare word (a resolver may pass it as a publication kind).
 */
const CONFLICT_SIGNAL = /\bCONFLICTING\b|\bCONFLICTED\b|['"`]DIRTY['"`]|\bconflict:|(?:===|!==|==|!=)\s*['"`]conflict['"`]/;

/** Lines that mean "the PR is parked" when they follow a conflict signal. */
const PARK_SIGNAL = /needs-user|escalate_operator_attention|escalateReadyWatchdogAttention|bounded_retry_mark_exhausted|mark_ready_stale|demote_merge_candidate/;

/** How far below a conflict signal a park still counts as that signal's outcome. */
const MAX_PARK_LINES = 8;

/** A comment line in either language: prose never parks anything. */
function isCommentLineEither(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/**
 * The body of `launch_ready_phase` — the one place allowed to read conflict
 * mergeability and act on it — as 0-indexed inclusive line spans.
 */
function launchReadyPhaseSpans(lines: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^launch_ready_phase\(\) \{/.test(lines[i])) continue;
    let end = i;
    while (end + 1 < lines.length && !/^\}/.test(lines[end + 1])) end += 1;
    spans.push([i, end]);
  }
  return spans;
}

export const READY_FAILURE_POLICY_GUARD: GuardSpec = {
  name: 'ready-failure-policy',
  invariantDocs: ['docs/invariants/failure-policy.md'],
  findingNoun: 'unclassified Ready-failure branch(es)',
  suppressionMarker: 'allow-ready-failure-',
  allowlistFile: 'tools/ready-failure-policy-allowlist.txt',
  invariantPaths: [
    'shared/lib/ready-failure-policy-guard.ts',
  ],
  structuralChecks: [{
    name: 'ready-failure-branch-without-policy',
    description: 'a Ready-failure branch that never names the failure policy; route it through ready_failure_classify_and_act',
    paths: ['shared/lib/wavemill-monitor.sh'],
    find(source) {
      const lines = source.split('\n');
      const findings: StructuralMatch[] = [];
      // Each anchor opens a Ready-failure branch: the set_ready_pass_labels
      // failure caller (records the typed transitionFailure) and the
      // failed-status block (the one dispatch site). The policy call — or the
      // documented handoff to ready_failure_classify_and_act — must appear
      // within the branch's own lines.
      const anchors: ReadonlyArray<RegExp> = [
        /if ! label_output=\$\(set_ready_pass_labels/,
        /if \[\[ "\$ready_status" == "failed" \]\]; then/,
      ];
      for (let i = 0; i < lines.length; i += 1) {
        let matched = false;
        for (const anchor of anchors) {
          if (!anchor.test(lines[i])) continue;
          matched = true;
          break;
        }
        if (!matched) continue;
        const end = Math.min(lines.length, i + MAX_BRANCH_LINES);
        if (!POLICY_CALL.test(lines.slice(i, end).join('\n'))) {
          findings.push({ line: i + 1, detail: `anchor matched line ${i + 1}` });
        }
      }
      return findings;
    },
  }, {
    name: 'ready-free-text-drift-classification',
    description: 'Ready drift and divergence must come from typed outcomes, not free-text regex matching',
    paths: ['shared/lib/wavemill-monitor.sh', 'shared/lib/ready-watchdog.ts'],
    find(source) {
      const lines = source.split('\n');
      const findings: StructuralMatch[] = [];
      const failureText = /non-fast-forward|diverg|dirty-worktree|rejected.*fetch|fetch.*rejected/i;
      const matcher = /grep\s+-E|\[\[[^\n]*=~|\.(?:match|search|test)\s*\(/;
      for (let i = 0; i < lines.length; i += 1) {
        if (isCommentLineEither(lines[i])) continue;
        if (failureText.test(lines[i]) && matcher.test(lines[i]) && /(?:detail|reason)/i.test(lines[i])) {
          findings.push({ line: i + 1, detail: 'free-text Ready failure signal' });
        }
      }
      return findings;
    },
  }, {
    name: 'private-refusal-reason-regex',
    description: 'a private `reason=` regex applied to a refusal line; use agent_parse_refusal_line instead (the single extraction site in agent-adapters.sh)',
    paths: ['shared/lib/wavemill-monitor.sh'],
    find(source) {
      const lines = source.split('\n');
      const findings: StructuralMatch[] = [];
      // A line that (a) captures from a REFUSAL or LAUNCH_REFUSAL variable and
      // (b) uses a regex that names the `reason=` field — but is NOT itself in a
      // comment — is a private extraction site.
      const captureRe = /REFUSAL|refusal_line/i;
      const reasonFieldRe = /reason=/;
      const matcherRe = /=~|grep|sed/;
      for (let i = 0; i < lines.length; i += 1) {
        if (isCommentLineEither(lines[i])) continue;
        if (captureRe.test(lines[i]) && reasonFieldRe.test(lines[i]) && matcherRe.test(lines[i])) {
          findings.push({ line: i + 1, detail: 'private reason= extraction from refusal variable' });
        }
      }
      return findings;
    },
  }, {
    name: 'conflict-park-outside-ready-launcher',
    description: 'a conflict park outside launch_ready_phase; a passed Ready verdict is invalidated by live PR state only through readyVerdictInvalidation / invalidate_ready_verdict, and conflict repair runs only in launch_ready_phase CONFLICTED',
    paths: [
      'shared/lib/ready-watchdog.ts',
      'shared/lib/merge-queue.ts',
      'shared/lib/wavemill-monitor.sh',
      'shared/lib/tend-controller.ts',
      'shared/lib/merge-labels.ts',
    ],
    find(source) {
      const lines = source.split('\n');
      const exempt = new Set<number>();
      for (const [start, end] of launchReadyPhaseSpans(lines)) {
        for (let i = start; i <= end; i += 1) exempt.add(i);
      }
      const findings: StructuralMatch[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (exempt.has(i) || isCommentLineEither(lines[i])) continue;
        if (!CONFLICT_SIGNAL.test(lines[i])) continue;
        const end = Math.min(lines.length, i + 1 + MAX_PARK_LINES);
        for (let j = i + 1; j < end; j += 1) {
          if (exempt.has(j) || isCommentLineEither(lines[j])) continue;
          if (!PARK_SIGNAL.test(lines[j])) continue;
          findings.push({ line: i + 1, detail: `the park is at line ${j + 1}` });
          break;
        }
      }
      return findings;
    },
  }],
  patterns: [
    {
      name: 'github-api-fallback-stage-default',
      description: 'the `transition_stage=github-api` default hides the real failure; keep the failure untyped and let the policy classify the detail',
      lang: 'sh',
      re: /transition_stage=["']?github-api["']?/,
    },
    {
      name: 'ready-free-text-drift-classification',
      description: 'Ready drift and divergence must come from typed outcomes, not free-text matching',
      lang: 'sh',
      re: /^(?=.*(?:grep\s+-E|\[\[.*=~))(?=.*(?:detail|reason))(?=.*(?:non-fast-forward|diverg|dirty|rejected)).*$/i,
    },
    {
      name: 'shell-refusal-certification-list',
      description: 'a private shell list enumerating refusal certifications or reasons; use TRANSIENT_LAUNCH_REFUSAL_CERTIFICATIONS / isDeterministicLaunchRefusal via failure_policy_decide instead',
      lang: 'sh',
      re: /(?:transient|deterministic)_(?:certifications?|reasons?)=["' ]/,
    },
    {
      name: 'legacy-failed-ready-recheck-bucket',
      description: 'the private failed-ready-recheck counter is retired; use the shared stage-failure-ready bucket via maybe_retry_failed_stage',
      lang: 'both',
      re: /failed[-_]ready[-_]recheck/,
    },
  ],
  remediation: [
    'Every Ready failure is classified through ready_failure_classify_and_act',
    '(HOK-3371): base drift first, then failure_policy_decide against the',
    'recorded evidence — terminal retires a challenge arm, code-failure from a',
    'transition tool goes to the operator with the excerpt, everything else',
    'relaunches through the shared stage-failure-ready bounded budget. Never',
    'add a stage-name switch or a private Ready retry counter.',
  ],
};