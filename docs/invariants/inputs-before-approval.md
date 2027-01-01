---
title: Inputs before approval
rule: "Never write planning `awaiting_user` without passing this gate."
guard: none
group: launch
---

# Inputs before approval

`ensure_task_inputs_ready` (`wavemill-monitor.sh`) / `plan-packet-binding.sh` - The inputs-before-approval invariant (HOK-3253): planning is never offered for approval (`awaiting_user`) until the local task packet exists, the expansion handshake passes, and `.plan-packet-hash` names the packet bytes the request shows (source `preparation`). An already-detailed issue is materialised locally without an LLM (`task_inputs_materialize_detailed`, mirroring native planning's `materializeTaskPacketFromSelectedTask`) at launch and at the gate; a raw issue is expanded by the tracked `prepare-task-inputs` job (bucket `expansion-recovery-job`, attempts counted at launch, exhaustion → needs-user `inputs_preparation_failed` with `wavemill expand <issue>`), never on the monitor hot path. The controller is the sole task-packet producer (HOK-3655); planner prompts only read it, and the controller’s expanded reroute gate alone writes the post-expansion route. With one producer, the publish-time `via=existing` packet-newer-than-plan special case is gone; `enforce_plan_packet_binding` remains the staleness check at handoff. Accepting an approval only annotates the binding (`plan_packet_record_approval`) and the plan→code handoff never touches it (`approve_plan … none`), so neither can re-bless a changed packet; the HOK-3099 handoff guard stays armed and a re-plan that voided an approval says so in the next request (`.plan-reapproval-reason`). Replay: `tests/journeys/inputs-ready-before-approval.journey.sh` (approval budget 1). **Never write planning `awaiting_user` without passing this gate.**

## Approved task requirements (HOK-3758)

`buildTaskContract` gives an approved plan precedence for the objective,
acceptance criteria, and declared files when the approval record matches both
the current packet and plan digests. The review tool receives this projection
with each field's source. The scope guard and in-flight touch set use the same
declared files. Release Readiness continues to come from the packet.

## Automatic plan approval — one rule (HOK-3688, extending HOK-3471)

`mill.planningMode: auto` (default `interactive`; set in `.wavemill-config.json`, never by env var) lets the mill approve a plan itself. It runs only **after** this gate: in the publish path once `ensure_task_inputs_ready … publish` has bound the plan (before `awaiting_user` is written), and for an agent-published request once `… accept` passed. `maybe_auto_approve_plan` asks `tools/plan-auto-approval.ts` (`decidePlanAutoApproval` in `shared/lib/plan-auto-approval.ts`, pure and fail closed) and approves under rule `oversight-v1` when the integrity checks pass **and** neither stop condition holds:

1. **Integrity checks** (all must pass): the `preparation` binding still names the packet **and** plan bytes on disk (`packet_digest_mismatch`, `plan_digest_mismatch`, `binding_missing`).
2. **Risk stop**: the packet's Proposed Labels select `Risk: High` (`extractRiskLevel`; a missing label, Low, Medium, or a conflict that excludes High all approve; a conflict that includes High waits — `risk_high`).
3. **Size stop**: `evaluateTaskSize` (HOK-3469, enforced even when the picker hold is off) says the task is oversized (`size_over_limit`).

A missing risk label **approves**. Unknown added lines **approve** (consistent with the picker's treatment at expansion). The core-path gate (`mill.planAutoApproval.corePaths`) is deleted; review, CI and Ready already gate those files.

The approval goes through the same seam as a person's: `accept_plan_approval` (planning-boundary check, `approve_plan`, pane reap) and `plan_packet_record_approval <fd> automatic <rule>`, which re-checks both hashes at acceptance, never creates a binding, writes `approver: "automatic"`, `rule` and `packetDigest`, and reads the record back before planning is marked completed. A person's approval records `approver: "human"`; a record without `approver` is a legacy human approval, and a later human annotation never relabels an automatic one. Every other outcome — mode off, an operator approval already given, a decline (`risk_high`, `size_over_limit`, `binding_missing`, `packet_digest_mismatch`, `plan_digest_mismatch`), a tool error, a 30 s timeout or a record that cannot be written — leaves today's `awaiting_user` path untouched; a planning run that edited files outside its boundary is rejected for a person's re-approval exactly as on the human path. Each (plan, packet) identity is decided once (`.plan-auto-approval.json`) and logged once at `[status]` level; there is no retry. The `approve-plan` attention item is suppressed for a current automatic approval, `classifyOperatorTouch` counts an automatic `plan-approval` as automation, and the reliability report prints human and automatic plan approvals separately.

**Extended by HOK-3781 (plan amendments):** The same auto-approval rule also runs on amended plans via `plan_amendment_process` when a scope-refused task proposes new paths. The amended plan is re-bound (`preparation` source) and re-evaluated; approval is recorded the same way (`approver: "automatic"` or escalated to `needs-user`), and review launch is held until amendment is accepted.

Replay: `tests/journeys/plan-auto-approval.journey.sh` (approval budget 0, unlabelled plan approves), `tests/journeys/approve-plan-attention-item.journey.sh` (mode on, High-risk plan waits for a person), and `tests/journeys/plan-amendment-approval.journey.sh` (amendment workflow with separate proposal and approval).
