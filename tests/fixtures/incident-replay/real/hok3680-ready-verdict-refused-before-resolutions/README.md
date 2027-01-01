# HOK-3680 — ready verdict refused before the reviewer recorded resolutions

**Incident date:** 2026-12-19
**Follow-up:** HOK-3753 (root-cause issue; this hotfix is superseded by it).

A Claude reviewer (claude-sonnet-4-6) ran the review tool, which recorded a
`ready` iteration at head `d8c234c6`. Two obligations from the first review's
refusal (head `3bfc50b3`) were still open. The review prompt has the agent
record `blockerResolutions` for prior obligations after the tool run (steps 0
and 4), but the mill completed the review from the tool verdict while the
agent was still working, and the ready gate refused the verdict because the
obligations had no resolution. Round 5 timeline, UTC:

- 19:42:23 the tool records iteration 5, `ready`, at `d8c234c6`;
- 19:43:05 the mill logs "review completed via tool verdict at head d8c234c6";
- 19:43:31 the mill logs "review refused on fixable findings
  (review-blocking-finding)" and returns the task to coding;
- 19:44:17 the reviewer, still running, starts "writing PR description and
  recording result".

Three ready verdicts were lost this way.

**Fix:** `_stage_disposition_act_now` completes the review from the tool
verdict only when `stage_agent_disposition` says the reviewer settled. A
reviewer still in flight holds; a dead or idle one settles through the same
disposition.

Files:

- `stage-result.json`: the review result as the mill saw it at 19:43:05
  (status `running`, iterations 1 and 5, both prior blockers, no
  resolutions);
- `blocker-obligations.json`: the obligation ledger at that time;
- `blocker-resolutions.json`: the account the reviewer would record in step 4
  (reconstructed: the incident agent never got to record it).

Consumed by `tests/review-refusal-waits-for-reviewer.test.sh`; the end-to-end
replay is `tests/journeys/review-resolutions-after-verdict.journey.sh`.

Source: the review result, obligation ledger, reviewer transcript and mill log
from the incident. The task ID is rewritten to `HOK-FIXTURE-2`, descriptions
are cut to their first sentence, later iterations and the third obligation
(from round 6) are dropped, and no transcript content or local paths are kept.
Run IDs and heads are unchanged.

The current replay uses the reconstructed evidence as tool accounts on a new
iteration. It exercises a monitor pass before the reviewer separately writes
PR metadata. The original snapshot remains the negative case because the
legacy verdict omitted its blocker accounts.
