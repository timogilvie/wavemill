---
title: Behind-base decision
rule: One centralized behind-base decision via git ancestry
guard: check-behind-base.ts
group: queue
---

## Behind-base decision

**One implementation only.** `decideBehindBase` in `shared/lib/promotion-controller.ts` is the single source of truth for whether a PR head contains its base. It uses `git merge-base --is-ancestor` and never reads GitHub `mergeable`/`mergeStateStatus` or commit-count comparisons.

### Why

On 2026-12-29, four independent detectors existed:
- Tend's `isRemoteIntegrationAncestorOfPrHead` (merge-time)
- Monitor's `_ready_failure_update_base` (ready-failure path)
- Monitor's conflict launch (conflict path)
- Observer's `BEHIND_BASE_THRESHOLD_COMMITS = 5` detector

A PR that was green, awaiting human merge (parked, no `wm:ready`), and behind by 1 commit fell through all four: tend didn't run (no merge time), ready path didn't run (no ready failure), conflict path didn't run (no conflict), and observer only fires above 5 commits.

GitHub's `mergeable: MERGEABLE` means "no conflicts", not "contains base". The four partial answers created a gap.

### How to apply

1. **Decisions**: Call `decideBehindBase` for any "is this head behind its base?" question. The function returns a typed verdict: `contains-base`, `behind`, or `unknown`.

2. **Merge-ready reporting**: Only report a PR as merge-ready when `isMergeReadyHead(decision, currentHeadSha)` is true. If no decision exists for the current head, report "base check pending".

3. **Refresh**: When behind and safe to touch, call `refreshIfBehind` to merge the base and handle conflicts through the existing HOK-3385 path unchanged.

4. **Diagnostics**: `mergeable`/`mergeStateStatus` may remain in log lines for diagnostics only — never in conditionals.

### Enforcement

`check-behind-base.ts` (preflight guard) fails on:
- `git merge-base --is-ancestor` outside `promotion-controller.ts` and tests
- `rev-list --count` behind-style comparisons outside the same files
- `mergeStateStatus === 'BEHIND'` conditionals outside tend (diagnostics only there)
- `mergeable` in a conditional outside tests

Suppressions use `// allow-behind-base: <reason>` inline or the shared allowlist.
