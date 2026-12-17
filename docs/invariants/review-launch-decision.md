# Review launch decision (HOK-3679)

`review_launch_needed` is the only answer to "does this head need a review
launch?". `launch_review_at_head` asks it and then runs the launch command, so
no automatic path reaches a review launcher any other way.

| Answer | Exit | Meaning |
| -- | -- | -- |
| `no-verdict` | 0 | Nothing reviewed this head and nobody is reviewing it. Launch. |
| `verdict-at-head` | 1 | The tool recorded a verdict here. A refused verdict is still a verdict: findings go back to coding. |
| `reviewer-in-flight` | 1 | A reviewer is working. |
| `reviewer-settled` | 1 | A reviewer stopped and its `running` result is unconsumed. |
| `undetermined` | 2 | No head, or a probe failed. |

- The verdict is a live read of the head-keyed tool record through the review
  gate CLI (see [review verdict source](review-verdict-source.md)), never the
  per-pass snapshot. An infrastructure error is not a verdict.
- Liveness is `stage_agent_disposition … review`
  (see [stage-agent disposition](stage-agent-disposition.md)).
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
