# HOK-3745 incident evidence

`incident.json` is a sanitized reconstruction of the 2026-12-18 incident
(HOK-3442): a Codex coding launch stalled on an unrecognized folder-trust
screen for roughly an hour, and the 30-minute stall clock read it as a
mid-turn stall, burning two of three retries into the same screen before an
operator noticed. The raw pane text is deliberately omitted: the fixture
records only the launch's `pending:` session-ownership row, the absence of
hook/native/owned-session evidence, and the fact that no trust decision is
authorized here. `incident-replay-harness.test.ts` executes this nested
fixture explicitly; the golden journey
(`tests/journeys/agent-not-started-prompt.journey.sh`) covers the live
no-session read, the one escalation, and convergence with zero relaunches
once the pending session resolves.
