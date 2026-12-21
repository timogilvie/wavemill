# HOK-3633 — CLI review settled with ready verdict, stamped failed

**Incident date:** 2026-12-15  
**Root cause:** HOK-3690 regression introduced by HOK-3604.

A Claude reviewer (claude-haiku-4-5) produced a `ready` tool iteration at
head `56fb05d4`. The HOK-3604 rewrite removed the prompt instruction that
wrote `--status completed`, so the stage result stayed `status: running`.
When the agent idled, the hook wrote `waiting`; the disposition read `waiting`
as a live state and later stamped the stage as "settled without a result",
overwriting the ready verdict and routing to `stage-failure-review`.

**Fix:** `decideReviewFinished` (HOK-3690) — when the disposition is settled
AND a bound tool iteration exists at the current head, the mill writes
`completed` itself instead of relying on the agent.

`stage-result.json` is the **pre-stamp** state (status running, iteration
recorded). The test in `tests/review-completion-dispatch.test.sh` asserts
that `review_finished_decision` returns `completed` for this fixture when
called with `--settled`, and that it returns `in-flight` without `--settled`.

Source: reconstructed from the post-wipe scratchpad snapshot
`hok3633-review-result-1432.json` (personal paths stripped; task ID rewritten
to `HOK-FIXTURE-1`; run IDs unchanged; model/agent preserved as attribution
context).
