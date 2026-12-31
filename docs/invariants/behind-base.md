---
title: Behind-base decision
rule: "Whether a head contains its base is answered once, by `decideBehindBase` (git ancestry); never by a private ancestry check, commit count or GitHub `mergeStateStatus`."
guard: tools/check-behind-base.ts
group: queue
---

# Behind-base decision

**One behind-base decision (HOK-3796):** `decideBehindBase` in
`shared/lib/promotion-controller.ts` runs `git merge-base --is-ancestor
<remote>/<base> <head>`: exit 0 is `contains-base`, exit 1 is `behind`, anything
else (including a fetch failure) is `unknown`. It never reads GitHub
`mergeable`/`mergeStateStatus` and never compares commit counts; a distance, when
shown, is display only. Tend's pre-merge skip and strict-base classifier, the
monitor's Ready-failure and conflict update (`try_update_branch_from_base`,
`ready_failure_base_drift`) and the per-pass sweep all call it.

**Every open task PR, every pass:** the monitor launches `tools/behind-base.ts
--all-open --refresh` as the tracked job `behind-base-sweep`, whatever the PR's
phase, label or needs-user state. A behind PR is refreshed through
`refreshIfBehind` → `updateBranchWithBase` (the head-publication seam). A task
with an in-flight stage agent, a missing worktree or a dirty worktree is
deferred to the next pass; a conflict is left to the HOK-3385 conflict path. No
marker, flag, retry counter or terminal cause exists for any of this.

**Merge-ready needs the base:** `isMergeReadyHead(decision, currentHead)` is true
only for a `contains-base` decision made at the current head. A green,
`MERGEABLE` PR that is behind is "behind base", never ready; no decision at the
current head is "base check pending".

`tools/check-behind-base.ts` rejects a private `merge-base --is-ancestor` against
a base ref, a `rev-list --count` behind count, and a `mergeStateStatus` `BEHIND`
condition outside `promotion-controller.ts`. Justified exceptions use
`allow-behind-base: <reason>`.
