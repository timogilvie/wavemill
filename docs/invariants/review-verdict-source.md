---
title: Review verdict source
rule: The newest tool iteration at the review head owns verdict, blockers and completion.
guard: tools/check-review-verdict-source.ts
group: review
---
# Review verdict source (HOK-3604, HOK-3690)

The review tool appends its verdict and findings to `reviewIterations` in the
stage result. Decisions for a head must use the newest `source: "tool"`
iteration whose `headSha` matches that head. Agent-authored verdict, exit code,
and blocker count fields are compatibility data only. Blocker obligations are
projected from that same iteration. Every prior obligation needs an explicit
`open`, `fixed`, or `withdrawn` tool account with evidence. The mill retries
malformed review responses at the reviewed head and holds an upheld coder
dispute for an operator decision. Shell callers use the TypeScript gate CLI.

The verdict must account for the live obligation ledger, including dispute
evidence on existing IDs. A changed ledger invalidates cached readiness and
requires fresh review at the same head. Valid clearance remains auditable in
the tool iteration even after the live ledger is removed.

Workers record disputes with `stage-result-cli.ts dispute <feature_dir> review
<blocker_id> "<evidence>"`. Operators use `stage-result-cli.ts adjudicate
<feature_dir> review <blocker_id> "<evidence>"` from a separate interactive
terminal outside the mill's worker panes. The changed dispute evidence
triggers fresh verification at the current head.
This is a process boundary for managed launches. Deployments requiring
isolation from arbitrary same-user filesystem access need OS-level separation.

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

**One blocker handoff (HOK-3779)**: `reviewFindingRecords`
(`review-analysis-identity.ts`) is the only mapper from review findings to
finding records, and `formatReviewBlockerObligations` is the only renderer of
open blockers, for the next reviewer and for the coder. `ReviewBlockerObligation`
carries the optional `requirementAnchor`, `observedBehavior`, `evidence` and
`proposedFix`; `reviewBlockerId` still hashes only location, category and
description, and a stored ledger is never rewritten to add fields. Shell gets
coder-facing text only through `review-gate-remediation-cli.ts coder-assignment`
(via `wavemill_run_tool`), never by formatting `openBlockers` with jq. A refusal
with scope and code findings is one assignment: scope instructions first, then
every open blocker. The guard patterns `second-review-finding-mapper` and
`jq-openblockers-field-format` enforce this.
