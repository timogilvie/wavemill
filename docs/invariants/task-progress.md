---
title: Task progress / liveness
---

# Task progress / liveness

HOK-3745 adds `sessionOpenedAt`, derived from launch-bound agent hook, owned
transcript, or native session evidence. When the existing stall threshold
expires with no opened session and no recorded exit, `blockingPrompt` becomes
the generic `agent-not-started` gate. A session that opened and went quiet
remains stalled; probe errors must not be read as proof of no session. See
[agent-not-started.md](agent-not-started.md).

`task-progress.ts` / `task-progress.sh` - The task progress/liveness invariant (HOK-3101): every liveness decision site (observer, monitor stage-owner check, ready-watchdog, reconciler pane release, dashboard, next-done, pane-message delivery) derives `{ lastProgressAt, sources[], agentState, agentIdle, terminal, terminalIdle, stalled, blockingPrompt }` from a single primitive. The primitive enforces three invariants: **(1) pane or process existence is NEVER progress** (it can only be reported as `agentProcessLive`, never as `lastProgressAt`); **(2) monitor/controller writes are NEVER agent evidence** (monitor-written hooks, launcher `working` status, and wavemill's own `tools/*.ts` / monitor child processes are excluded); **(3) an agent's own `idle`/`Stop` survives later monitor writes** (revoked only by a later agent work event, via the preserved `.agentRecord`). Shell callers use `wavemill_hook_read` (raw hook accessor, replaces the ten copy-paste TTL blocks) or `task_progress_json` (CLI spawn, cached). Dashboard reads only the cache. **New decision sites must go through the primitive — never re-derive liveness from a private TTL check.** Enforced by `tools/check-hook-ttl.ts` (TTL constant, raw hook `.timestamp` reads, hard-coded 300s comparisons; pre-existing monitor sites held by a count ratchet). **One background-work decision (HOK-3374):** `deriveAgentBackgroundWork` decides "is the agent running background work" purely from process ownership — a descendant of the agent process that started after it, lag-floored against the agent's own etime — never by command name (HOK-3222: the agent's own `bash tests/run-related.sh` / `tools/*.ts` children were classified "neutral"/"controller" and a live 54-minute test run was killed as owner-lost). `isWavemillControllerProcess` stays scoped to invariant 2 (hook writes and process trees that are not under the agent) and is forbidden inside the derivation; the deleted HOK-3222 classifier (`NEUTRAL_PROCESS_BASENAME_REGEX`, `isNeutralProcessCommand`, `classifyPaneProcess`, `PaneProcessClass`, `findSubstantiveAncestor`) must not return. Enforced by `tools/check-agent-background-work.ts` (`AGENT_BACKGROUND_WORK_GUARD` in `shared/lib/agent-background-work-guard.ts`: deleted classifier symbols; controller-regex use, command-name matching, process IO or a second probe inside the derivation body; suppression marker `allow-agent-background-work`, allowlist `tools/agent-background-work-allowlist.txt`). The tend challenge gate follows the same rule (HOK-3128): a tracked no-PR challenge sibling is live only while the primitive shows progress; otherwise `pair-unresolvable:sibling-stalled` (`isNoPrSiblingStalled` / `evaluateSiblingLiveness` in `tend-challenge-gate.ts`).

Gather agent hook state after slow process and terminal probes. Otherwise an
agent waking from its background task can be read as the old idle record paired
with the later absence of its child, triggering a duplicate launch. This changes
sampling order only; process presence remains reporting-only evidence.
