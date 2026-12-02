# Workflow classifier shadow mode

The workflow classifier is observation-only. It records a proposal and the
operator's choice; workflow labels do not select a stage path, bypass planning,
or change dispatch. HOK-3481 owns those launch guards.

The immutable v0 example snapshot is
`shared/fixtures/workflow-classifier/gold-examples.json` (150 examples imported
from the approved HOK-3486 Gold set). Runtime decisions are appended to
`~/.wavemill/workflow-decisions/decisions.jsonl`; each decision contains the
normalized input hash, proposal, classifier version and provenance. Resolutions
append a second row and preserve the original proposal. New resolved decisions
may join the example pool in a weekly reviewed update; never edit the gold
snapshot or silently relabel history.

The prompt uses only the six v2 two-sentence definitions from
`docs/workflow-definitions.md` plus a deterministic, balanced nearest-example
subset. It excludes that document's direct-risk tests. An Epic with open
children is forced to `decompose`; explicit mainnet, testnet, production-data,
or model-registry execution is forced to `operate`. Missing or invalid model
output becomes an explicit `standard` fallback with diagnostic provenance.

The monitor prepares proposals as tracked background jobs for the first 12
backlog candidates; pending rows stay selectable while classification runs.
Run or refresh a single proposal with `npx tsx tools/classify-workflow.ts HOK-123 [repo-dir]`.
At the startup picker, record a choice with `workflow HOK-123 <label>`; the
picker displays proposal, confidence, reason, and any Tim choice when a record
exists. Run `npx tsx tools/workflow-shadow-report.ts` for override rates,
confusion counts, unresolved count, classifier errors and the operate/decompose
to direct safety counter. The report is on demand; no weekly mutating job is
scheduled.

Phase 2 requires two weeks of live shadow data, an overall override rate at or
below 15%, and zero cases where Tim chose operate/decompose after a direct
proposal.
