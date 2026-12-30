---
title: Terminal release
rule: "`decideTerminalTask` releases; physical step classifies once and hands back on evidence drift."
guard: tools/check-terminal-release-decision.ts
group: queue
---
# Terminal release decision

`decideTerminalTask` is the single authority for releasing a terminal task.
It uses the settled task outcome, local-versus-PR change identity, and
worktree dirt ownership. The classifier supplies evidence only. Terminal
cleanup archives unique commits to `refs/archive/wavemill/<issue>` and captures
residue before reap; tracked mill-owned
evidence is captured through the task evidence inventory and hash-verified
before it is discarded. Unknown PR state and unreadable worktree status fail
closed. Challenge-pair membership adds only the merged-sibling requirement.

**Classify-once rule (HOK-3680):** The physical step `safe_remove_task_worktree_and_branch` carries out the decision's intended actions; it does not re-run the classifier. It re-checks only what can change between decision and action — the worktree head and porcelain status, compared against the decision's recorded evidence. If either changed, it returns exit code 10 (head mismatch) or 11 (dirt mismatch), and the caller hands back to the decider instead of re-classifying. Physical-step failures that do not indicate drift charge the `cleanup-decision-job` bounded-retry bucket; exhaustion escalates through the standard path. The private `cleanupEpisode.attemptCount` counter and its associated `cleanup_episode_max_attempts` ceiling are removed.

Guard: `tools/check-terminal-release-decision.ts`.
