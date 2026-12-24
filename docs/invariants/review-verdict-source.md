# Review verdict source (HOK-3604, HOK-3690)

The review tool appends its verdict and findings to `reviewIterations` in the
stage result. Decisions for a head must use the newest `source: "tool"`
iteration whose `headSha` matches that head. Agent-authored verdict, exit code,
and blocker count fields are compatibility data only. Blocker obligations are
projected from that same iteration. Every prior obligation needs an explicit
`open`, `fixed`, or `withdrawn` tool account with evidence. The mill retries
malformed review responses at the reviewed head and holds an upheld coder
dispute for an operator decision. Shell callers use the TypeScript gate CLI.

Record a dispute with `stage-result-cli.ts dispute <feature_dir> review
<blocker_id> <coder|operator> "<evidence>"`. The reviewer receives the dispute
with the prior obligation. After recording an operator overrule, use
`re-review <issue-id>` to obtain a fresh verdict at the current head.

The late `.review-analysis-findings.json` hand-off must not return. Recovery
must not rewrite a terminal review result merely to annotate a failed attempt;
review-artifact expiry follows attempt run ID and verdict.

**Review completion decision (HOK-3690)**: The monitor derives review stage
completion from the tool verdict — settled agent + bound iteration at head →
`completed`; settled + no iteration → `no-usable-verdict`. The agent writing
`--status completed` is no longer required. `decideReviewFinished` in
`shared/lib/stage-result.ts` is the only site that decides this. Shell callers
use `review_finished_decision` (monitor wrapper) → `review-gate-remediation-cli.ts decide-finished`.
No other site may read `--status completed` from the stage result to decide
completion, compare `.review-complete` marker existence, or write
`status: 'completed'` for the review stage privately.

The same record decides whether a head needs another review launch: see
[review launch decision](review-launch-decision.md).
