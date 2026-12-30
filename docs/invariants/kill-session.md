---
title: Kill-session via terminal seam
rule: "Never call `tmux kill-session` outside terminal-backend.sh; use `wavemill_teardown_active_stages_for_quit` + `term_kill_session`."
guard: tools/check-kill-session.ts
group: launch
---

# Kill-session via terminal seam

`terminal-backend.sh` `term_kill_session()` - The one session kill (HOK-3747): when the monitor force-quits or the mill resumes finds a stale session, the teardown for all active stage agents must run BEFORE the session dies. `wavemill_teardown_active_stages_for_quit <state_file>` (shared/lib/stage-teardown.sh) reads workflow-state.json, calls `stage_agent_teardown` for each active task (outcome="active", phase in planning/coding/review) with the named reason `WAVEMILL_SESSION_TEARDOWN_REASON` ("operator-quit"), then kills the session via the shared seam. The three Wavemill sites that kill sessions now use this pattern:

1. `quit_and_kill_session` (wavemill-monitor.sh) — operator force-quit (q-q).
2. `create_tmux_session` (wavemill-mill.sh) — mill startup finds a leftover session for the same repo.
3. `wavemill_cleanup_launch_attempt` (wavemill-common.sh) — launch-attempt cleanup after a partial start.

For each active stage at each site: (1) `stage_agent_teardown ... --no-settle` settles the agent (or skips if already settled/not running) and records `controller-termination` with `reason: "operator-quit"` to `.terminal-history.jsonl`; (2) `term_kill_session "$SESSION"` kills the session via the host adapter. No stage agent records a spurious model failure; on resume, `readExitRecordReason` populates `AgentExitedFact.reason` from the recorded reason, and `_restore_inflight_task_window_if_missing` reads that reason and replays the stage contract without calling failure-policy (HOK-3326). **Never call `tmux kill-session` directly outside terminal-backend.sh.** Callers must pass the bare session name to `term_kill_session`; the seam normalises the `=` prefix. Passing an `=`-prefixed argument is rejected by `tools/check-kill-session.ts`. Enforced by `tools/check-kill-session.ts` (ratchet `tools/kill-session-allowlist.txt`, allowlist holder marked with reason).
