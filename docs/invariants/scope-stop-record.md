---
title: Scope stop record
rule: "Refusals write `.review-scope-stop.json`; `isScopeGuardFinding` alone decides the category."
guard: tools/check-scope-stop-record.ts, tools/check-scope-finding-category.ts
group: review
---
# Scope Stop Record Invariant

## Rule

Every review scope-guard refusal records a typed `.review-scope-stop.json` finding through `writeMarker`. The reviewer then restores each refused staged or working-tree path, records every refused path as a `scope-violation` finding in the review result, and finishes the review with verdict `not_ready`. The prompt must never instruct the agent to wait, pause, or exit on a scope stop.

## Rationale

HOK-3358 and HOK-3231 parked tasks whose reviewer stopped on a scope refusal and sat idle. HOK-3457 made the reviewer exit so the mill could route the task back to coding from the stop record, but an exit ends the review stage without a verdict: HOK-3480 went through five review launches, each refused on the next file the feature needed, each recorded as `agent-idle-after-launch` and relaunched through coding (HOK-3545).

A refusal now ends in a verdict in the same review stage. The finding carries the refused path and the reviewer's reason into the next coding prompt; the stop record stays as the fallback for a reviewer that dies before writing its result.

## Implementation

1. **Producer**: `tools/check-review-scope.ts` writes `.review-scope-stop.json` via `writeMarker` with `--expires-on head,operator-event` on a scope violation, and prints the restore command for each refused uncommitted path plus a ready-to-paste `findings[]` snippet (`formatReviewScopeGuardResult` in `shared/lib/review-scope-guard.ts`).
2. **Prompt**: `tools/prompts/review-phase.md`, `tools/prompts/self-review-instructions.md`, `commands/workflow.md`, `commands/bugfix.md` and the review heredoc in `shared/lib/agent-adapters.sh` carry the same exit-1 instruction (`tools/review-scope-prompt.test.ts`).
3. **Consumer**: `review_scope_stop_evidence` in `shared/lib/wavemill-monitor.sh` is the one reader. It returns the reviewer's recorded `scope-violation` findings, else the current stop record. A completed pre-PR review with such findings fails the review stage; `stage_failure_decision` classifies it as `code-failure`, and the bounded stage-failure recovery relaunches coding with the refused paths and instruction to propose an amendment using `tools/propose-plan-amendment.ts` (never to edit the plan directly — HOK-3781). The mill applies the amendment, re-binds, and re-evaluates through the approval rule; review launch is held until the amendment is accepted. `reviewResultFindings` in `shared/lib/review-gate-remediation.ts` reads findings wherever the review result carries them.
4. **Declared scope**: the guard admits a new path only when the task declares it. `assessDeclaredScope` (`shared/lib/task-contract.ts`) requires a file list, and the monitor re-plans a plan without one before it is offered for approval. Invariant companions (validators, flag baseline, reconciler, job registry) are admitted by `SCOPE_COMPANION_RULES` in `shared/lib/scope-companion-rules.ts` while their trigger is in the diff. A ratchet shrink is always a required companion: when a guard's own ratchet (`runSourceGuard` in `tools/lib/source-guard.ts`) requires an allowlist row to be removed or its count lowered for a target already in scope, `ratchet-allowlist` admits that edit through `classifyAllowlistEdit` — a guard can never require an edit the scope guard then refuses (HOK-3691).
5. **Guard**: `tools/check-scope-stop-record.ts` enforces the phrasing through pattern matching in source files.

The stop record never vetoes a passing review: its readers run only on a failed review stage or a refused review gate.

## Scope finding category (HOK-3694)

A finding owned by the review scope guard uses `REVIEW_SCOPE_VIOLATION_CATEGORY` (`scope-violation`) and is recognized only through `isScopeGuardFinding` from `shared/lib/review-scope-guard.ts`. The legacy `review-scope` category remains for warning findings that say scope could not be verified.

`openReviewBlockers` applies the predicate to tool-recorded iterations and gate findings. Scope findings do not become review blocker obligations because the scope guard re-checks them at every head. Review result writes reconcile each newly supplied resolution against the `priorBlockers` the write will persist. That list is mill-owned: the seam settles it from `.review-blocker-obligations.json`, or keeps the stored list when there is no ledger, so a caller cannot clear or swap obligations by supplying its own. An unknown id, invalid status/evidence or duplicate is rejected immediately; an obligation with no resolution yet is left to the ready gate. The ready gate continues to require complete, unique coverage.

Use the exported category and predicate wherever scope ownership is decided. Do not hardcode `scope-violation` or create blocker findings with `category: 'review-scope'` outside the guard. Shell and reviewer-prompt mirrors are ratcheted in `tools/scope-finding-category-allowlist.txt`. Guard: `tools/check-scope-finding-category.ts`.

Implementation: `shared/lib/review-scope-guard.ts`, `shared/lib/review-blocker-obligations.ts`, `shared/lib/stage-result.ts`, and `shared/lib/review-gate-remediation.ts`.

Related issues: HOK-3654, HOK-3604, HOK-3547, HOK-3457, HOK-3691.

## Allowed Patterns

- "record the finding in the review result and finish the review; never end the review without writing its result"

## Forbidden Patterns

- "exit 1 immediately" on a scope stop — ends the stage without a verdict (HOK-3545)
- "preserve the index, report the violation, and stop review-fix committing" — old instruction that causes stalls
- "wait...scope" or "pause" on scope violations

## References

- Related incidents: HOK-3358, HOK-3231, HOK-3480
- Related tasks: HOK-3457, HOK-3545, HOK-2890 (original remediation design), HOK-3691 (ratchet shrinks are always an admitted companion)
