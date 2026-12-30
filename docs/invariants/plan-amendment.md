---
title: Plan amendment
rule: "An amendment to an approved plan must go through the existing approval rule; review never launches between amendment proposal and its acceptance."
guard: tools/check-plan-amendment.ts
group: review
---

# Plan Amendment (HOK-3781)

**Rule:** An amendment to an approved plan must go through the existing approval rule; review never launches between amendment proposal and its acceptance.

**Guard:** `tools/check-plan-amendment.ts` (run preflight). Forbids writing `.plan-amendment-proposal.json` or modifying the `## Files to Modify` section outside the designated amendment path.

## Context

When a review is refused for scope (files outside the declared scope), the coder must propose an amendment instead of editing `plan.md` directly. The amendment is applied by the monitor, re-bound, and re-approved through `decidePlanAutoApproval` or escalated to the operator.

## One Amendment Path

| Step | Actor | Artifact | Decision |
| -- | -- | -- | -- |
| Proposal | Coder | `tools/propose-plan-amendment.ts` writes `.plan-amendment-proposal.json` | (None; mill takes next step) |
| Application | Mill | `tools/apply-plan-amendment.ts` appends paths to `plan.md`, archives proposal | (None; proceeds to approval) |
| Binding | Mill | `plan_packet_record_binding` records `preparation` binding over amended plan | (None; proceeds to approval) |
| Approval | Rule or Operator | `decidePlanAutoApproval` (via `plan_amendment_process`) or `.plan-amendment-approved` marker | Approved → `plan_packet_record_approval` + "automatic" or "human"; Declined → `needs-user` escalation |
| Review Launch Gate | Mill | `launch_review_at_head` calls `plan_amendment_process` before computing head | Pending amendment or unresolved approval → hold (return 6) |

## Primitives Reused

- **Binding:** `plan_packet_record_binding` and `plan_packet_check_binding` (`plan-packet-binding.sh`, HOK-3099/3253). Unchanged; one more caller.
- **Auto-approval:** `decidePlanAutoApproval` (`plan-auto-approval.ts`, HOK-3688). Unchanged; runs on the amended plan.
- **Approval recording:** `plan_packet_record_approval` (HOK-3471/3688). Unchanged; records amendment approval.
- **Reapproval reason:** `plan_packet_set_reapproval_reason` and `plan_packet_recorded_reapproval_reason` (HOK-3253). Existing state shape; operator notification via hook detail.

## Voided Approvals

When a plan was approved and its binding no longer matches (outside the amendment path), `buildTaskContract` reports a warning and keeps the plan governing (instead of silently dropping to packet-first). The warning names the reason (plan or packet changed) and directs review to the amendment process.

Related: [[inputs-before-approval]], [[scope-stop-record]]

## Write Sites (Guarded)

| Write | Allowed Sites | Forbidden | Guard |
| -- | -- | -- | -- |
| `.plan-amendment-proposal.json` | `tools/propose-plan-amendment.ts` | Anywhere else | `check-plan-amendment` |
| `## Files to Modify` section append | `shared/lib/plan-amendment.ts::appendFilesToModify` | Direct edits | `check-plan-amendment` |
| Plan-governs decision in `shared/lib/task-contract.ts` | `wasApproved && (bindingCheck?.ok \|\| voided)` | A ternary that drops to packet-first (`undefined`) on `.ok` alone, without the `voided` branch | `check-plan-amendment` |
