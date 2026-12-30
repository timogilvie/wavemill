---
title: Review launch decision
rule: "All review launches go through `launch_review_at_head`; a head with a tool verdict or a live reviewer never gets another."
guard: tools/check-review-launch-decision.ts
group: review
---
# Review launch decision (HOK-3679)

`review_launch_needed` is the only answer to "does this head need a review
launch?". `launch_review_at_head` asks it and then runs the launch command, so
no automatic path reaches a review launcher any other way.

| Answer | Exit | Meaning |
| -- | -- | -- |
| `no-verdict` | 0 | Nothing reviewed this head and nobody is reviewing it. Launch. |
| `verdict-at-head` | 1 | The tool recorded a verdict here. A refused verdict is still a verdict: findings go back to coding. |
| `reviewer-in-flight` | 1 | A reviewer is working. |
| `reviewer-settled` | 1 | A reviewer settled with no bound tool iteration at head (the review-finished decider returned `no-usable-verdict`). |
| `undetermined` | 2 | No head, or a probe failed. |

- The verdict is a live read of the head-keyed tool record through the review
  gate CLI (see [review verdict source](review-verdict-source.md)), never the
  per-pass snapshot. An infrastructure error is not a verdict.
- Liveness and completion are both read through `review_launch_needed`: liveness is
  `stage_agent_disposition … review` (see [stage-agent disposition](stage-agent-disposition.md));
  completion is `decideReviewFinished` from `shared/lib/stage-result.ts`
  (see [review verdict source](review-verdict-source.md)). `verdict-at-head` is returned
  when the decider says `completed`; `reviewer-settled` is returned when it says
  `no-usable-verdict`.
- `launch_review_at_head` returns 6 when the launch is held. Callers hold until
  the next pass. `reviewer-settled` also goes to `_stage_disposition_act`, which
  fails the stage into the bounded `stage-failure-review` budget.
- A stale per-pass snapshot answers `deferred: true`. It is not an
  infrastructure failure, and nothing launches or fails a stage because of it.
- Only an admitted launch writes `running` to the review result.

Exempt, each with `# allow-review-launch-decision: <reason>`: the first review
of a finished coding stage, the operator's `re-review` command, and the bodies
of the launchers themselves.

Guard: `tools/check-review-launch-decision.ts`.
