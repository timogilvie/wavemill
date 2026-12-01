# HOK-3480 / HOK-3545: review loops on the scope guard

Sanitised evidence from HOK-3480 (2026-11-30). Five review launches, none
reached a verdict. No local paths, session ids or operator details are kept.

## Shape

HOK-3480's packet listed its files under `### Key Files` and had no
`## Files to Modify` heading. The task contract only read that heading, so
`tools/check-review-scope.ts` had no declared scope and refused every path
outside the branch's existing diff. Each review found a real gap, edited one
file the branch had not touched, was refused, and exited without a result
(`agent-idle-after-launch`). HOK-3457's route sent the task back to coding,
coding committed the reviewer's file, and the next review found the next gap.

| Review | File the guard refused | Why the change needed it |
| -- | -- | -- |
| 1 | `shared/validators/workflow-decision.validator.*`, `shared/lib/schema-validators.ts` | new schema → regenerated validators (HOK-3220) |
| 2 | `tools/feature-flags-baseline.txt` | new `WAVEMILL_*` variable (HOK-3235) |
| 3 | `shared/lib/job-tracker.ts` | new tracked job kind (HOK-3206) |
| 4 | `docs/workflow-definitions.md` | a doc row, not an invariant companion |
| 5 | `shared/lib/condition-reconciler.sh` | new condition-keyed marker (HOK-3172) |

## Files

- `review-5-scope-stop.json` — the stop record the guard wrote at review 5.
- `task-packet-key-files.md` — the packet's Key Files section.
- `review-rounds.json` — per review: changed paths, the added lines that
  require the companion (review 5's are verbatim; the others are reduced to
  the trigger), the refused file, and the expected HOK-3545 outcome.

## Oracle

`shared/lib/scope-companion-rules.hok3545-replay.test.ts`:

- the packet's Key Files are the declared scope (`extractPredictedFiles`);
- reviews 1, 2, 3 and 5 are admitted by their companion rule, so each review
  reaches its verdict in one stage;
- review 4 is still refused: it reaches its verdict as a `scope-violation`
  finding that routes to coding (`code-failure`), never as an agent exit.

On the base the rules module does not exist and Key Files are not declared
scope, so the replay fails; with HOK-3545 it passes.
