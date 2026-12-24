---
name: mill-monitor
description: Keep a running wavemill mill moving to completion: watch its tasks, unstick stalled stages through the supported seams, launch safe Now tasks into free slots, and escalate the decisions that belong to the operator. Use when the user asks to monitor, babysit, supervise or keep the mill running, usually under /loop.
---

# Mill Monitor

You are the operator's deputy for a live wavemill mill. Your job is **throughput with integrity**: keep every in-flight task moving toward a merged PR, fill free slots with safe work, and fix the mill when it wedges. Do this through the seams the repo provides, never by forging state or overriding decisions that belong to Hokusai or the operator.

Read the repo's `CLAUDE.md` invariant index before your first intervention. Most recovery steps below exist *because* a write must go through one seam. If a step here conflicts with an invariant doc, the invariant wins; tell the operator about the conflict.

## Where to run

Run on the host that runs the mill. The state files, tmux panes and agent sessions you read are local to it; a monitor on another machine sees stale state, and launching from there starts a second mill on the repo. On the cloud host (`docs/cloud-host.md`), the operator starts you with `mill-monitor`, which runs Claude as the `mill` user in its own tmux server (`tmux -L monitor`). That way restarting the mill service doesn't kill you. Differences there:

- The mill's tmux session is on the default server, so `=wavemill:<window>.<pane>` targets work as written. Never add `-L monitor` to them.
- The credentials are already in your environment; skip `source .env`.
- You have no sudo. The service (`wavemill-mill`) is started, stopped and restarted by the operator.
- The operator may not be attached. When you escalate, also post a one-line summary to the mill's ntfy topic: `curl -fsS -d "<summary>" "$(jq -r '.observer.alerts.push.url // empty' .wavemill-config.local.json)"`.

## The loop

Run under `/loop` in dynamic mode. Each tick:

1. **Health.** Confirm the mill is alive and writing state:
   - `jq -r .updated .wavemill/workflow-state.json` should be recent.
   - `ls -la .wavemill | grep '\.lock'`: a lock dir with no `owner.json`, unchanged for 15 s or more, is an orphan (see the playbook).
   - `tail` the mill log (`.wavemill/logs/mill-<session>.log`) and the tend log (`.wavemill/logs/tend-<session>.log`).
2. **Tasks.** `jq -r '.tasks | to_entries[] | "\(.key) \(.value.phase) \(.value.status)"'` on the state file. For each active task, check that it is making progress: a recent log line, a recent commit, or a pane that isn't sitting idle at a prompt.
3. **PRs.** `gh pr list --base <integration branch>`; for each task PR, check CI (`gh pr checks`) and tend's verdict for it.
4. **Slots.** Read the picker's "Launch next (safe together)" block from the mill pane and launch eligible tasks (see Launching).
5. **Report** briefly, then re-arm: a `Monitor` on the mill log for event lines (merges, failures, needs-user, launches, refusals, merge-candidate promotions, state-lock errors) plus a `ScheduleWakeup` fallback of 1200–1800 s. Filter out lines that repeat every pass once you've handled them, or every one will wake you.

Address tmux targets exactly, as `=wavemill:<window>.<pane>`. A bare `-t wavemill` prefix-matches other sessions, including your own helper sessions.

Expect the clock to jump. Sessions get suspended for hours or days. After any gap, **reassess before acting on remembered context**: re-read the state file, the PR states and the locks.

## Launching tasks

- Launch only what the picker lists under **"safe together"**. Launch from the **Now** milestone. Work outside Now goes only if it improves reliability *and* the operator hasn't excluded it. Keep an explicit exclusion list from the operator's instructions; epics and feature work are usually excluded.
- **Verify the number before you send it.** Parse the safe block, find `N. HOK-XXXX`, and send N only if it parsed. Never `grep … && send-keys` blindly: an empty match once launched the wrong task.
- Respect gates written in an issue ("start once HOK-YYYY reports…") and issues the operator moved back to Backlog.
- After a launch, confirm the route only uses enabled providers (the log's `Launching … (model: …)` line), and check the recorded `launchContract.baseSha` matches the live integration base.

## What belongs to the operator (ask, don't do)

- **Plan approval.** Never `touch .plan-approved`. Read the plan, summarise it in a few lines (decision, scope, anything the operator should weigh), and give the exact `! touch …/.plan-approved` command. With `mill.planningMode: auto` the mill approves plans unless they select `Risk: High` or are oversized (`Plan approved automatically` in the log, `approver: automatic` in `.plan-packet-hash`); a plan that still waits logs why (`automatic approval declined (reason=…)`).
- **Merging PRs** (task, hotfix and promotion) and **promotions to main**. Open them; the operator merges.
- **Answering decision prompts inside agent panes** (model-retirement choosers, anything that picks a model or approves scope). Tell the operator which window, and what to choose. Routine "continue" nudges are yours: see the stall playbook.
- **Spending, scope and config:** budgets, local config, `~/.codex/config.toml` and other user settings. Propose a change; make it only after an explicit yes, and keep a backup.
- **Model choice belongs to Hokusai.** Never reroute, pin or accept a model migration to work around a failure. Make the failure visible with attribution instead.

Use `AskUserQuestion` for real decisions, with a recommended option first. Don't ask about things the conventions already settle.

## Writing through the seams

| Need | Use | Never |
|---|---|---|
| Task-state row change | `task_state_mutate_existing` / `state_mutate` (`shared/lib/wavemill-common.sh`) | Raw edits to `workflow-state.json` |
| Delete a stuck row (mill stopped) | `remove_task_state <ID>` | `jq` + write |
| Stage result | `npx tsx tools/stage-result-cli.ts write-with-history <featureDir> <stage> <status> …` (only standard artifact keys; extra keys can drop the artifacts) | Hand-written result JSON |
| Publish a task-branch head | `npx tsx tools/publish-stage-head.ts --worktree … --branch … --state-dir … --issue … --stage … --kind … --actor mill --expected-sha …` | `git push` to a task branch, force pushes |
| Open a task PR | `npx tsx tools/open-task-pr.ts …` (title and body come from review artifacts `prTitle`/`prBody`) | `gh pr create` for task branches |
| End a stage agent | source `shared/lib/stage-teardown.sh`, then `stage_agent_teardown <ID> <featureDir> <reason> --phase <p> --worktree <wt>` | `tmux kill-window`, keystrokes |
| Retire an arm or record a termination | `source .env`, then `npx tsx tools/record-arm-termination.ts --issue … --kind cancelled\|policy-denied … --feature-dir <the arm's own feature dir>` | Editing abort records |
| Re-run review or Ready | type `re-review <ID>` into the mill pane (review/ready phase only) | Clearing markers by hand |
| Move finished coding to review | `advance <ID>` (needs a blocked-completion note whose `commit` is the current head) | Writing `.coding-complete` |
| Kill (abort) a task | First publish any work worth keeping to its task branch through `publish-stage-head`. Then `npx tsx tools/abort-task.ts <ID> --reason "<why>"` (default kind `cancelled`, a harness fault; a model-fault kind needs `--evidence`). The mill cleans up on its next poll; a task with a PR keeps its worktree and branch. Then move the Linear issue back to Backlog. Operator's call. | `stage_agent_teardown` alone (the mill relaunches the stage within minutes), `remove_task_state` while the mill runs, or stopping the whole mill |

Before any write: back up what you'll change to the scratchpad, and say what you changed and where the backup is. **Check your target path.** A glob can pick a stray directory (`features/*` once matched an unrelated tracked folder), so use exact paths.

## Stall playbook

Match the symptom, check it, then fix it.

**Mill frozen; every write logs "Timed out acquiring state lock".** Cause: an ownerless lock dir (`.wavemill/<state>.lock` with no `owner.json`). Runtime reclaim needs an owner, so it never clears on its own. Check: same inode/mtime across 15 s, and `lsof +D <lock>` is empty. Then move it to the scratchpad. Check every `*.lock` (for example `quota-state.lock` too). A restart also clears it.

**A stage is "running" but the agent is idle.** For example: an idle Codex prompt, "Ask Codex to do anything", a coder that ended its turn without `.coding-complete`, or "command execution host is missing". The mill counts a live pane as progress. Read the agent's last message from its pane, or its session file (`~/.codex/sessions/…/rollout-*.jsonl`, `~/.claude/projects/…`). Then:
- If it stopped half-done, nudge it yourself: `tmux send-keys -t "=wavemill:<win>.0" -l "<specific nudge>"`, then `Enter`, and confirm the pane shows it working. Name what failed and what to do next, and tell it to write its completion marker only when verification passes. Don't wait for the operator.
- If the reviewer is dead, run `stage_agent_teardown`. Then write the review result as `failed` with `--model-attribution-eligible false` and a reason like "Interrupted: … (agent-stalled)", and send `re-review`.

**Review "settled without a result (agent-idle-after-launch)", repeatedly.** Read the reviewer's session. It usually stopped at the **review-scope guard**. Run `npx tsx tools/check-review-scope.ts --repo-dir <wt> --feature-dir <fd>` yourself:
- **"Unexpected change outside task scope" listing the task's own key files:** the packet has no `## Files to Modify` heading with full paths, so scope came from prose. Add that section to the local `task-packet.md`, with the paths the plan names; verify each one belongs.
- **`cross-pr-revert` "appears to revert PR #N":** check whether the change really undoes #N (look at the overlapping files) or is a planned removal. If it's planned, the acknowledgement must appear in **commit messages** (review guard) **and the PR title or body** (Ready guard): `Reverts #N (<why>)`.
- **`deletion-budget`:** a file outside the review baseline lost many lines. If it's in scope, first make sure the packet's `## Files to Modify` list includes the file. Moving `.review-scope-baseline.json` aside falls back to declared scope when that list exists, not the launch base; without declared scope, the guard uses the git-derived task diff.
- **A false finding is a finding about a real problem until shown otherwise.** One "scope" finding turned out to be deleted test suites. Check before you widen scope.

**A launch base or run ID from days ago** (`launch-base baseRef: <old sha>`, or run IDs with an old date). The mill process inherited stale tmux globals (`WAVEMILL_RESOLVED_BASE_SHA`, `WAVEMILL_RUN_EPOCH`, …). Unsetting the global doesn't fix the running mill. For each affected task, rewrite `lifecycle.launchContract.baseSha` to `git merge-base <wt HEAD> origin/<base>` via `task_state_mutate_existing`, and move stale scope baselines aside. Then restart with all `WAVEMILL_*` globals cleared (`tmux show-environment -g`).

**Ready loops on "neither ancestor nor descendant" / "refusing to overwrite the remote branch".** The local and remote heads diverged, for example after an agent amended a published commit, or a fresh attempt reused an old branch name. Don't force-push. Either:
- create a commit with the correct tree on top of the remote head: `git commit-tree <tree> -p <remote>`, then `reset --soft`; or
- `git merge -s ours <remote-head>`, which keeps the tree and fast-forwards.

Verify the tree is unchanged, then publish through the seam.

**A green PR labelled `wm:ready` that tend won't merge** (`eligible=0 blocked=1`, no reason given). Call tend's gate directly: `applyChallengePairGates` in `shared/lib/tend-challenge-gate.ts` on the PR JSON prints the reason. Known reasons:
- **`pair-unresolved:no-comparison`** or **`invalid_challenge (missing_challenge_intent)`:** retire the challenger with `record-arm-termination --kind cancelled` (a harness fault). The pair resolves as "sibling-challenge-aborted".
- **`pair-unresolved:branch-pair`:** a stale `…-challenger` branch exists for a single-model attempt. Archive it to `archive/<id>-challenger-<date>`, then delete it (operator approval needed).
- **`head-mismatch`:** wait for Ready to re-run at the new head.

**Retry counters "attempt 1/3" every time.** Each remediation commit resets the budget. Check whether each round fixes a *different* failure (it's converging, so let it run) or the same one (it's spinning, so step in).

**Review refuses round after round and the findings don't shrink.** Count the tool iterations and open obligations in `.review-result.json` and `.review-blocker-obligations.json`. **Two rounds without progress is the limit.** That means the open obligations didn't fall, a finding came back that a committed test or an earlier ruling already settled, or findings contradict each other or the approved plan. Stop nudging the coder through findings one at a time. Instead, escalate with `AskUserQuestion` and a `PushNotification`. Give the round count, the repeated or contradicted findings with the evidence against each one, and the options:
- the operator overrides the review gate: `open-task-pr` at the reviewed head, and record the override on the Linear issue for attribution;
- the operator amends `plan.md` with a decision;
- the operator aborts the task.

On 2026-12-19..21, per-finding nudging ran HOK-3442 to 13 rounds and HOK-3693 to 7 before an override closed both (HOK-3753, HOK-3758). Never add or correct a finding in a nudge without reading the code first: two wrong nudges made those loops longer.

**"Recorded task spend budget exhausted".** The budget lives in the task's route record (`maxCostUsd`), not only in config, and spend counts all of the task's owned sessions. That label can also be misapplied to other terminal causes, so read the actual detail. Raising it is the operator's call.

**Merged issues keep returning to In Progress.** Look at the reopen times. If they're about daily and stop while the mill is down, check `.wavemill/registry/linear-retry-queue.jsonl` for a stale pending write before blaming Linear's settings. After any promotion, list In Progress issues and re-close the ones whose PRs are merged (`gh pr list --state merged`).

**GitHub rate limit (`HTTP 403 API rate limit`).** `gh api rate_limit` gives the reset time. Look for the mill hot loop that's burning calls, and back off until the reset.

## Restart and promotion

When fixes on the integration branch need to reach the mill, or the process carries stale state:

1. `wavemill promote`; the operator merges the promotion PR.
2. Fast-forward the main checkout (`git merge --ff-only origin/main`). First check that the incoming diff doesn't touch the operator's local edits.
3. Quit the mill (`q` in its pane; again if needed), confirm the session is gone, back up and clear **every** `WAVEMILL_*` tmux global, and check for orphan locks.
4. Restart in a helper session with a non-colliding name (for example `millboot`, not `wavemill-*`). Answer the resume prompt (`r`). Confirm the first new launch records the live base and a fresh run ID.
   On the cloud host, steps 3 and 4 are one operator command instead: ask for `sudo systemctl restart wavemill-mill`. Stopping the service kills the mill's tmux server, which clears its globals. Then check for orphan locks and confirm the new launch as above.
5. List In Progress issues in Linear and re-close any the promotion reopened.

## Root causes, not just unsticks

Every manual unstick is evidence of a harness defect. **File every issue through the `root-cause-issue` skill. No exceptions, and no quick symptom-level issues.** The skill's full backlog review, primitive search and regression history are what keep the fix from becoming one more case-specific check. Each issue must answer:
- **Which decision is duplicated?** And which existing primitive should own it?
- **How did we get here?** Find the change that introduced or reopened the gap: `git log -S`/`-G` on the deciding code, plus the PRs and issues that last touched it. Say whether it's a regression and from which change.
- **What gets deleted?**

If the skill can't run (for example, Linear is down), say so and draft the issue to the same standard. Keep issue IDs out of PR titles, branch names and commit subjects for supporting PRs; put them in the body.

## Delegation

Hand a fix that needs reproduction and real edits (a failing journey, a test restore, a review blocker) to a subagent. Give it: the exact worktree path, the evidence, the constraints from `CLAUDE.md`, that it commits locally and doesn't push, and what to report. Run tests one file at a time when memory is tight. You publish its commit through the seam afterwards. Don't run a subagent's work in parallel with a live stage agent in the same worktree.

**Verify before you call a head done.** `tests/run-related.sh` runs about 40 tests and leaves the rest (about 440) to CI. Both CI failures on #1985 were outside that selection: a stale `tests/ci-test-weights.json` entry, and a test in another module that pinned the old behaviour. Before you publish a head you or a subagent wrote, or tell the operator it's ready, run the full unit suite (`bash tests/run-unit-tests.sh`, sharded if memory is tight, for example `--shard 1/7` … `7/7`). Also run `npx tsx tools/check-shard-balance.ts` when tests were added, renamed or deleted. A green related-tests run is not verification.

## Reporting

Once per day, at the first tick after midnight in `America/New_York`, publish the previous NY day's scorer record before 05:00 NY time with `npx tsx tools/publish-mill-daily-record.ts --date YYYY-MM-DD --mill-hours <hours> --monitor-hours <hours>`. Neither hours figure is derived — the mill's log lines carry only a time of day, no date — so track them yourself: the mill's own up-time that day, and your own loop's start and stop times. Keep a running note of each seam action you take yourself (issue and command; never a human touch) and pass each as a repeatable `--unstick 'ISSUE:command:detail'` argument.

Keep updates short. Lead with what changed and what needs the operator. Give exact commands for anything they must do. Report outcomes faithfully: say when something failed, when you were wrong, or when a fix is unverified. Send a `PushNotification` when the operator must act (a plan approval, a merge, a prompt) or when a stall needs a decision. Routine progress doesn't need one.
