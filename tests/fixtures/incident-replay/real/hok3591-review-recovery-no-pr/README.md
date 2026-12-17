# HOK-3591 incident evidence

This sanitized replay reconstruction uses the HOK-3517 evidence named in the
issue: `.review-recovery-claim.json`,
`.retry-review-infra-recovery-exhausted-condition.json`, and
`.condition-reconcile.jsonl`. The task had no PR, its review ended with a tool
error, recovery failed while serializing the empty PR number, and the terminal
result rewrite changed the review artifact identity so the alert cleared on
reconciliation. Timestamps are preserved as reported in the incident (EST is
converted to UTC in the fixture).
