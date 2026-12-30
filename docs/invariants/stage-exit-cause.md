---
title: Stage-exit cause
rule: "The exit kind and fault class derive once from the typed `exitEvidence` fact; never re-parse stamp wording or call `classifyArmFault` without `exitEvidence`."
guard: tools/check-stage-exit-cause.ts
group: coding
---

# Stage-exit cause

**One derivation, from the typed exit fact (HOK-3746).** "What ended this
stage attempt, and is it the model's fault?" has one answer, derived once
from the facts `decideStageAgentDisposition` (`shared/lib/stage-agent-disposition.ts`)
already carries with its settled reason:

- `sessionStarted: boolean | null` — `false` when a launch row exists but its
  `sessionRef` never resolved past `pending:` (the agent process never
  started); `null` when there is no launch row to say.
- `exitedSource: AgentExitedSource | null` — copied from
  `progress.agentExited?.source` (`task-progress.ts`) when the settle reason
  is `agent-exited` (a recorded process exit); diagnostic only, not read by
  `classifyArmFault`.
- `ownTurnEnded: boolean` — `true` exactly when the reason is
  `agent-idle-after-launch` or `agent-<idle|error>-after-launch` — the
  agent's own transcript/hook recorded it stopping, in any stage, before a
  terminal result existed. `false` for `agent-exited` (process death) and
  `agent-stalled` (no agent evidence at all).

`_stage_stamp_settled_without_result` (`shared/lib/wavemill-monitor.sh`)
writes these three facts into `artifacts.exitEvidence` and nothing else;
`detail` is a generic, stage-agnostic display sentence
(`"Interrupted: ${stage} agent ${reason}"`) that nothing downstream parses.

`classifyFailure` (`shared/lib/failure-policy.ts`) derives the kind from
`evidence.exitEvidence` before falling back to `detectFailureKind`'s text
signatures, and only when no typed `failureKind`/`handoffReason` has already
answered the question — a typed handoff reason (`budget_exhausted`, a
completion-protocol reason) always wins first. The own-turn-ended stage→kind
table (`OWN_TURN_ENDED_KIND`) maps `coding` to `coding-stopped-incomplete`
and `review` to `review-no-output` — the HOK-3688 14:32 review stop's
kind: model-attributable, already in the taxonomy, no new kind added.

`classifyArmFault` (`shared/lib/arm-failure-taxonomy.ts`)'s
`coding-exited-without-result` case resolves `harness-fault` when
`exitEvidence.harnessHold` is set, **or when `exitEvidence.sessionStarted ===
false`** — a session that never started is never charged to a model, even
with no harness hold recorded (the HOK-3442 attempts 1-2 shape).
`attributionFor` always passes `exitEvidence` into `classifyArmFault`, so
attribution can never disagree with the policy that decided the kind.

**Never:**
- re-derive the kind from the stamp's display text (a new regex over
  `"interrupted:"` + `"stopped incomplete"` / `"settled without"` wording)
  anywhere outside `failure-policy.ts`'s own derivation;
- call `classifyArmFault` without passing `exitEvidence` (the taxonomy's and
  the policy's own three authorised call sites are excluded as invariant
  source; every other caller must pass the fact);
- keep a private copy of two or more `ArmFailureKind` members in an
  array/set literal outside `arm-failure-taxonomy.ts` — derive the accepted
  set from `ARM_FAILURE_KINDS`.

Enforced by `tools/check-stage-exit-cause.ts`
(`shared/lib/stage-exit-cause-guard.ts`): `exit-stamp-wording-regex`,
`arm-fault-without-exit-evidence`, `private-arm-failure-kind-list`.

See also [failure-policy.md](failure-policy.md) for the surrounding
terminal/code-failure/retryable classification and the one attribution rule.
