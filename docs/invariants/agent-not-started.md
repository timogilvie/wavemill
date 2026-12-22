---
title: Agent start gate and harness preconditions
---

# Agent start gate and harness preconditions

A launch is not an agent session. `task-progress.ts` derives `sessionOpenedAt`
only from admitted agent hook evidence, the owned stage transcript, or the
native session stream at or after the launch anchor. If the existing stall
clock expires with no session evidence and no recorded exit, the shared
primitive emits the generic `agent-not-started` blocking prompt. The existing
stage disposition escalates this prompt once and attention exposes it for an
operator; it does not write a failed model result or spend a retry.

Unreadable or failed probes must not be treated as proof that a session never
opened. A session that opened and went quiet remains an agent stall. Pane text
does not decide whether the agent started. The Codex model-retirement chooser
retains its separate signature because its recovery outcome is different.

Harness start preconditions belong in the shared launcher seam in
`shared/lib/agent-adapters.sh`. Claude trusts the launch cwd and git common
root and records onboarding in the active HOME. Codex receives trusted project
settings for the cwd and git common root on the launch command. Do not add
prompt-specific copies or write trust state elsewhere.

Enforced by `tools/check-ready-remediation-disposition.ts`: the guard ratchets
interactive prompt signatures and prevents duplicate trust writes. The
task-progress invariant is documented in
[`task-progress.md`](task-progress.md); stage settlement is documented in
[`stage-agent-disposition.md`](stage-agent-disposition.md).
