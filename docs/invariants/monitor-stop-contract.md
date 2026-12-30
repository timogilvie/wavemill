---
title: Monitor stop contract
rule: INT/TERM traps must exit; the supervisor bounds the wait.
guard: tools/check-monitor-stop-contract.ts
group: ops
---
# Monitor Stop Contract (HOK-3774)

An INT or TERM signal to the monitor must cause it to exit, not return. The incident (2026-12-23): a combined trap `trap cleanup_dashboard_pane EXIT INT TERM` closed panes and returned; TERM was absorbed; the monitor kept running; the supervisor and all callers (journeys) waiting on it hung forever until the CI job timeout (20 minutes).

**The rule:** trap handlers for INT or TERM on the monitor process must exit with a standard status code (130 for INT, 143 for TERM). EXIT traps may return after cleanup. The supervisor's `stop_monitor_child()` enforces a 5-second bound on its wait and kills the monitor after that; that defensive timeout is the outer layer.

**Guarded files:** `shared/lib/wavemill-monitor.sh`, `shared/lib/wavemill-monitor-supervisor.sh`.

**Guard:** `tools/check-monitor-stop-contract.ts` (registered in `tools/preflight-guards.txt`). It scans for trap statements that handle INT or TERM; if the handler does not exit, it fails the preflight.
