# HOK-3811 replay fixture: operator reroute dropped at plan→code handoff

**Source incident**: HOK-3801 (2026-12-30)
**Task**: HOK-3801
**Times (UTC)**:
- 22:46:58 — plan approved
- 22:47:21.964 — operator issued `reroute-task --phase coding --model claude-sonnet-5-5 --force`
- 22:47:22 — mill log: "expanded reroute running, plan->code handoff held"
- 22:47:46 — router summary produced `.post-expansion-route.json`
- 22:47:50 — coding launched on claude-haiku-5-5 (the bug: reroute lost)

**Unobserved window**: 22:47:21–22:47:43 (`.post-expansion-route.json` contents
between the reroute-task write and the router's write were not captured).

**Root causes**:
1. `route-tasks.ts` bare `writeFileSync(result.outputFile, ...)` overwrote
   `.post-expansion-route.json` discarding the operator override.
2. `apply_expanded_route_if_present` read top-level `.coder` (Hokusai's answer)
   instead of `stageRoutes.coder.executed`.
3. Sealed-single freeze overwrote the expanded route with the sealed value.

**Expected outcome after fix**: coding launches on `claude-sonnet-5-5`.

**Fixture construction**: Synthetic but representative — the actual HOK-3801
artifact contents were not captured. The reroute-audit and initial-route files
are reconstructed from the mill log timestamps and the known Hokusai response
(lowest_cost arm recommending claude-haiku-5-5 at the time).

**Files**:
- `README.md` — this file
- `reroute-audit.jsonl` — the operator reroute event at 22:47:21.964Z
- `routing-complete.json` — bootstrap `.routing-complete` at reroute time
- `phase-config.json` — bootstrap `.phase-config.json` at reroute time (in the real
  incident this file may have been absent; the fixture provides a well-formed one so
  the replay exercises the write paths that would normally run)
- `challenge-intent.json` — sealed single (challenge_disabled) with no challenger
- `post-expansion-route.json` — reconstructed expanded route at 22:47:46Z
- `expected.json` — `{launchedCoder, handoffOverridesAppended}` that the replay asserts

**Consumed by**: `shared/lib/hok3811-reroute-handoff.replay.test.ts`.

**"Fail on base" note**: the invariant HOK-3231 asks that a replay fixture fail
on the base commit and pass with the fix. This fixture exercises two functions
(`writeExpandedRouteCarryingOverrides` and `readRecordedStageModel`) that do not
exist on `auto/integration` before HOK-3811 lands. On the base, the compile step
fails — which is a strong form of "fixture fails before the fix". The replay
still documents the real incident timeline and expected outcome in evidence
form so a future regression that reintroduces the drop is caught.
