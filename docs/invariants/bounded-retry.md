---
title: Bounded retry
rule: New relaunch paths must use this helper — never implement a private retry counter.
guard: tools/check-retry-sentinel.ts
group: coding
---

# Bounded retry

`bounded-retry.sh` - The bounded-retry invariant (HOK-2924): every path that relaunches work after a failure must count attempts against a `(state_dir, bucket, input identity)` key (usually head SHA), back off between attempts, terminalize at a ceiling with a greppable recorded reason (`.retry-<bucket>-exhausted` sentinel, with a `.retry-<bucket>-exhausted-condition.json` condition companion per HOK-3172), and reset on changed input or a successful launch where the caller contract permits it. Terminal causes short-circuit via `bounded_retry_mark_exhausted` without consuming the budget. **New relaunch paths must use this helper — never implement a private retry counter.** Enforced by `tools/check-retry-sentinel.ts` (hand-built `.retry-<bucket>-*` paths, new `.<name>-attempts`/`-retries` files). Example bucket: `coding-dirty-handoff` (HOK-3128) — relaunch once per head after a coding agent exits with `.coding-complete` and a dirty tree; a challenger that exhausts it is aborted so its pair forfeits to the primary. Example buckets: `coding-launch-refused` / `coding-launch-resolver` (HOK-3142) — a typed deterministic coding launch refusal re-routes the coder with the refused model excluded (`tools/reroute-refused-coder.ts`), and terminalizes to needs-user with the certify command when no launchable coder remains, the coder is pinned, or the budget (`WAVEMILL_CODING_LAUNCH_REFUSAL_MAX_ATTEMPTS`, default 3) is spent; transient resolver failures back off in their own bucket. Example buckets: `ready-remediation` / `stage-failure-ready` (HOK-3147/HOK-3371/HOK-3603) — Ready's failure budget is the shared `stage-failure-<stage>` bucket (the private `failed-ready-recheck` counter is retired); a challenge arm that exhausts it while its sibling's Ready is green is retired and its PR closed (`ready_exhausted_challenge_terminalize`): `terminal_stage_failure:ready-exhausted` for red checks (forfeit) or `invalid_challenge:ready-transition-failed|ready-unattributed` for infrastructure (no winner; tend's `challenge-void` releases the survivor once the retired PR is closed). Example bucket: `pending-ready-recheck` (HOK-3154) — the HOK-3147 third terminal path: when a Ready launch is refused because the review verdict can never pass the readiness gate (same green-sibling precondition), `review_refused_challenge_terminalize` retires the arm with cause `terminal_stage_failure:review-{malformed-response,no-output,not-ready}` (model-fault forfeit; only emitted when execution evidence proves which reviewer ran) or `invalid_challenge:review-{identity-mismatch,unattributed}` (harness-fault; survivor released through `challenge-void`). Attribution runs against the **reviewer actually used**, not the coder. Infra review categories (`native-review-timeout` etc.) route through the HOK-3106 bucket instead. TypeScript callers should use `shared/lib/bounded-retry.ts` (`createStateDirRetry`), which is the typed bridge to the shell helper. Example bucket: `window-recreate` (HOK-3210) — the monitor's missing-window recovery recreates a task window at most `WAVEMILL_WINDOW_RECREATE_MAX_ATTEMPTS` (default 3) times per worktree head, then parks at needs-user; a task whose state row is gone/an orphan stub with a tombstone or missing worktree is dropped from tracking (`monitor_task_reap_reason`) instead of recreated. Example bucket: `conflict-remediation-relaunch` (HOK-3092/HOK-3273) — one Ready conflict resolver per `(head, base)`, charged in `launch_ready_phase`'s resolver launch tail only when the launch succeeds (a guard/ownership deferral or a refused launch never charges); the launch also writes the single condition-keyed `.conflict-remediation.json` (`--expires-on head,remote,operator-event`). Conflict state itself is read from GitHub on every Ready run, never latched. Example buckets: `backstage-tend-restart` / `backstage-observer-restart` (HOK-3244) — the backstage health watchdogs retry each loop up to `BACKSTAGE_RESTART_NEEDS_USER_AFTER_ATTEMPTS` (default 3) with `BACKSTAGE_RESTART_COOLDOWN`/`BACKSTAGE_RESTART_BACKOFF_MAX_SECONDS` backoff before latching `needs-user`; a successful restart (healthy heartbeat / healthy pane) clears the bucket, a pane identity change resets it, and an exhausted bucket records `observer-restart-exhausted` / `tend-restart-exhausted` in the sentinel for operator discovery.


## Stage input, not stage output (HOK-3491)

A stage-failure allowance resets on changed **input**, never on its own output.
`stage_failure_retry_key` is the monitor's one key adapter for both admission
and accounting. Planning/coding use the existing task `runId` and recorded
`lifecycle.launchContract.baseSha`. Their current HEAD and a moving merge-base
cannot replenish the allowance. Legacy missing identity stays a stable unknown
input rather than falling back to output. A new run or explicitly replaced
recorded input receives a fresh allowance. Coding remediation also uses the
tool iteration bound to the refused review attempt (HOK-3670). Distinct
refusals can assign new work on the same reviewed head. The stage-result reader
supplies that identity from the recorded refusal, so fix-up commits cannot
replenish its budget.

Review and Ready’s `stage-failure-ready` bucket consume the worktree head and
merge-base and retain the existing reset behavior. Ready remediation uses the
failing check set, recorded base and runId as its input key (HOK-3603), so its
own commits do not replenish the budget. The private reconciliation-fingerprint
reset is retired. The bounded-retry helper still owns counting, backoff and reset;
no second counter, bucket or stored task field is introduced. Input-keyed
exhaustion companions expire on operator events, not against the coder's HEAD;
the gate resets them when recorded input changes. `tools/check-retry-sentinel.ts`
enforces that admission and accounting both consume the shared adapter and
that it delegates remediation evidence reads.

Behavioral contract and pilot: [retry contract pilot](../retry-contract-pilot.md).

The `cross-pr-guard-job` bucket is the sole retry budget for a guard that has not produced a verdict; exhaustion escalates once and holds Ready without writing a stage failure.

The `cleanup-decision-job` bucket (HOK-3680) is the sole retry budget for the terminal cleanup physical step (`safe_remove_task_worktree_and_branch`). The old private `cleanupEpisode.attemptCount` counter and `cleanup_episode_max_attempts` ceiling are removed. Drift between decision and action (changed head or porcelain status) is not a failure — it triggers handback to the decider without charging the bucket.
