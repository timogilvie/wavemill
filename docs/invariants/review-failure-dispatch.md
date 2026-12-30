---
title: Review-failure dispatch
rule: Failed review dispatch goes through one unified path, with or without a PR.
guard: tools/check-review-failure-dispatch.ts
group: review
---
# Review-failure dispatch (HOK-3695)

**Rule:** A failed review result has one unified dispatch path, regardless of whether a PR exists.

**Where:**
- Every `if [[ "$review_status" == "failed" ]]` branch in `wavemill-monitor.sh` calls `_monitor_recover_failed_stage` within that same conditional block.
- `handle_review_gate_refusal`'s `code-failure` arm returns 6 unconditionally; it does not fork on `pr_number`.

**Why:** After a review refusal on a task with a PR, the mill must relaunch coding with the recorded blockers in its remediation prompt. This path was unreachable before HOK-3679 landed, so PR-backed refusals had no consumer. Unifying the dispatch prevents future regressions.

**Guard:** `tools/check-review-failure-dispatch.ts` → `docs/invariants/review-failure-dispatch.md`
