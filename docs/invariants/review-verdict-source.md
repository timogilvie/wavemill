# Review verdict source (HOK-3604)

The review tool appends its verdict and findings to `reviewIterations` in the
stage result. Decisions for a head must use the newest `source: "tool"`
iteration whose `headSha` matches that head. Agent-authored verdict, exit code,
and blocker count fields are compatibility data only. Blocker obligations are
projected from that same iteration; a placeholder is allowed only when no tool
iteration exists for the head. Shell callers use the TypeScript gate CLI.

The late `.review-analysis-findings.json` hand-off must not return. Recovery
must not rewrite a terminal review result merely to annotate a failed attempt;
review-artifact expiry follows attempt run ID and verdict.

The same record decides whether a head needs another review launch: see
[review launch decision](review-launch-decision.md).
