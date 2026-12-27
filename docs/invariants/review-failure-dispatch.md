# Review-failure dispatch (HOK-3695)

One dispatch path for a failed review result, with or without a PR.

## Rule

A refused review (status: `failed` in `.review-result.json`) with an open blocker or scope-guard finding must dispatch to coding remediation through `_monitor_recover_failed_stage`, whether or not a PR exists on the task.

Specifically:
- Every `if [[ "$review_status" == "failed" ]]` branch in the monitor must call `_monitor_recover_failed_stage` within that conditional block.
- The `handle_review_gate_refusal` function's `code-failure` arm must return 6 and call `set_task_phase review` unconditionally, without branching on whether `pr_number` is set.

## Why

Before HOK-3679, a PR-backed refusal had no consumer; the review-phase branch's private status triage never handled `failed` with a PR, only without one. After HOK-3679 added the dispatch, the special case in `handle_review_gate_refusal` became dead code — both PR and no-PR paths end up the same place. This invariant locks that behavior: no new forks on PR existence can sneak in. It simplifies the failure-recovery decision: PR state does not affect who handles a failed review (HOK-3176, HOK-3277).

## Guard

`tools/check-review-failure-dispatch.ts` and `tools/review-failure-dispatch-allowlist.txt`.
