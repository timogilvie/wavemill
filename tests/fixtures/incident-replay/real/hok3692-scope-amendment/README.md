# HOK-3692 scope-amendment replay

Reconstructs the inputs behind the HOK-3692 incident (2026-12-27, PR #2011):
review of `72575df6` was refused because five committed files — `CLAUDE.md`,
`wavemill`, `shared/lib/wavemill-run-tool.sh`,
`shared/lib/monitor-async-jobs.sh`, `tools/apply-consolidation-labels.sh` —
were outside the declared scope, though all five belonged to the task.

`plan.md` is the approved plan, naming only `tools/check-ts-launcher.ts`.
`task-packet.md` is the conflicting packet, naming
`tools/check-shell-tool-launcher.ts` instead — the disagreement HOK-3781's
design calls out directly. `proposal.json` is the coder's amendment proposal
for the five refused paths, shaped like `.plan-amendment-proposal.json`.

Tests construct the `.plan-packet-hash` binding for these exact replay
inputs (same convention as `hok3442-approved-plan`), since the binding's
hash depends on exact file bytes.
