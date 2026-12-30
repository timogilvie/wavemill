# Rework Risk and Golden Journeys

The CI workflow uses Rework Risk for pull requests into `auto/integration`. Baseline jobs run independently. The required **Golden Journeys** check reports whether the selected journey coverage passed.

| Change | Journey coverage |
| --- | --- |
| Promotion, a push to `main`, nightly or manual run | Full matrix |
| Critical paths including CI, the merge lane and the test harness | Full matrix for eligible PRs |
| A high-risk PR with code changes | Full matrix, including if the original path filter would skip it |
| A low-risk PR that normally runs journeys | Full matrix in shadow mode. In focused mode, run `happy-path` and the journey files added or modified by the PR. |
| Docs-only, no usable score, or incomplete change detection | Existing path policy. If path detection fails, the required check fails. |

The policy reads the `hokusai.rework-risk.ci/v1` payload from the official App’s Check on the PR head. It accepts only a result that matches the repository, PR and commit. CI waits up to 90 seconds. An old score shown in a Check for context never reduces coverage. The high band uses the model’s cutoff, so the share of Wavemill PRs in it can vary.

## Roll out focused coverage

1. Turn on Rework Risk for Wavemill and deploy the versioned Check payload first.
2. Leave the Actions repository variable `REWORK_RISK_JOURNEYS_MODE` unset or set it to `shadow`. The policy summary shows actual and candidate coverage. For focused candidates, the **Golden Journeys** summary compares the selected names with the full results and lists any failures the focused suite would have missed. An incomplete full run without observed misses is inconclusive.
3. Review those comparisons and the `timing-journeys` artifacts. When ready, set the variable to `focused` to reduce coverage on eligible low-risk PRs.
4. Set the variable to `off` to restore the previous path-based selection. Running the workflow manually still runs the full matrix.

## Pause journeys to clear a backlog

Set `REWORK_RISK_JOURNEYS_MODE` to `paused` to skip Golden Journeys on every pull request that does not target `main`, including changes to critical paths. All other tests still run.

```bash
gh variable set REWORK_RISK_JOURNEYS_MODE -R timogilvie/wavemill --body paused   # pause
gh variable delete REWORK_RISK_JOURNEYS_MODE -R timogilvie/wavemill              # resume
gh workflow run ci.yml -R timogilvie/wavemill --ref auto/integration             # full run now
```

A merge to `auto/integration` still runs the full matrix as a checkpoint when any of these is true:

- It is the tenth merge since the last full run.
- The last full run started over 24 hours ago.
- The last full run failed. Each later merge repeats the full matrix until one passes.
- The history of full runs cannot be read.

The checks happen when something merges, so a quiet day has no checkpoint. A checkpoint does not block pull requests. While journeys are paused, a green **Golden Journeys** check on a merge can mean they were skipped, and the job summary gives the reason. Promotion, pushes to `main`, nightly runs and manual runs always use the full matrix.

The [Rework Risk CI guide](https://hokus.ai/rework-risk/ci#live-pr-ci) has a reusable lookup job for other repositories.
