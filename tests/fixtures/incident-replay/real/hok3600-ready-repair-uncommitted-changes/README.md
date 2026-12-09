# HOK-3600 Ready-repair uncommitted-changes replay

Hand-built fixture for the 2026-12-04 incident on HOK-3517 / PR #1946
(the incident was never recorded in `.wavemill/incidents/`, so there was no
evidence for `tools/incident-to-fixture.ts` to convert; see HOK-3608).

A Ready remediation agent launched at 17:47:06 EST gave up an hour later with
eight uncommitted tracked files and no commit ("the fix remains unverified").
The mill settled the stage at `07b2c0d`, then every mill-side base merge for
PR #1946 failed with `error:dirty-worktree` — three times, with nothing
changing between retries — until 18:54:14 EST, when the Ready stage exhausted
its retries as `native-unclassified` and escalated to needs-user.

Fixed by `settleStageExit` (HOK-3602): a `ready`/`remediation` exit with
outcome `give-up` archives the uncommitted repair attempt and restores the
worktree to the published head, so the base merge no longer sees a dirty tree.

The incident lifecycle replay runs through the harness
(`shared/lib/incident-replay-harness.test.ts`). The companion replay test
`shared/lib/stage-exit-settle-incident-replay.test.ts` rebuilds the recorded
uncommitted state in a temporary git repo and drives `settleStageExit` with
this fixture's metadata; it fails on pre-HOK-3602 code (no
`stage-exit-settle.ts` module) and passes after it.
