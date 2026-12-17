# HOK-3517 post-refusal phase replay

This sanitized fixture captures the 2026-12-03 refusal at commit prefix
`a814ea83` and the 22:04:19 remediation coder launch. The replay test builds a
temporary Git worktree from this evidence and checks that the refused verdict
remains evidence while the coding stage is running.
