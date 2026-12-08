# HOK-3590 reviewer uncommitted-fix-discarded replay

Hand-built fixture for the 2026-12-04 incident on HOK-3517 (the incident was
never recorded in `.wavemill/incidents/`, so there was no evidence for
`tools/incident-to-fixture.ts` to convert; see HOK-3608).

At 04:49 EST a reviewer edited `shared/lib/wavemill-monitor.sh` to fix a
blocker from the previous review, then the review was refused at 04:55:12 on a
different blocker, leaving the fix uncommitted. The mill launched a coder with
the dirty-handoff instruction, which described the reviewer's edit as the
coder's own leftover; at 04:56:54 the coder ran `git restore --source=HEAD` on
the file and the next review started at 04:57:16 without the fix, paying for
another review to find the same problem again.

Fixed by `settleStageExit` (HOK-3602): a `review`/`review-fix` exit with
outcome `refusal` archives the uncommitted fix (the archive's `diff.patch`
keeps a copy) and writes `.stale-artifacts-context.json` naming the stage that
made it, so the change is never handed to the next coder as its own leftover.

The incident lifecycle replay runs through the harness
(`shared/lib/incident-replay-harness.test.ts`). The companion replay test
`shared/lib/stage-exit-settle-incident-replay.test.ts` rebuilds the recorded
uncommitted state in a temporary git repo and drives `settleStageExit` with
this fixture's metadata; it fails on pre-HOK-3602 code (no
`stage-exit-settle.ts` module) and passes after it.
