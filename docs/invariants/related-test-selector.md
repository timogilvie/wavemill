---
title: Related-test budget
rule: "`select-core.ts` alone bounds the local plan by `maxLocalCiSeconds`; runners never filter by reason."
guard: tools/check-related-test-selector.ts
group: testing
---
# One Related-Test Budget (HOK-3687)

## Rule

**`tools/related-tests/select-core.ts` alone decides which related tests run
locally and which are deferred to PR CI.** `selectRelatedTests` returns the
local plan already bounded; `tests/run-related.sh` prints the plan's
`deferralNotice` and runs `tests` as given. No runner, wrapper or tool filters
selected rows by their relation reason or applies a second count or time cap.

## The budget

- `getRelatedTestsConfig().maxLocalCiSeconds` (default 120) is the local time
  budget. It applies to every relation kind.
- A row costs its median in `tests/ci-test-weights.json` (HOK-2939), or the
  manifest's `defaultMs` when it has none.
- Changed tests, changed journeys, preflight and the smoke journey always run
  and cost nothing.
- Other rows are admitted by relation strength — functions the diff touches
  (`shell-fn`), then TS imports (`ts-dep`), then basename references
  (`shell-dep`) — and, within one relation, cheapest first, while they fit.
  The rest go to `deferred` / `deferredToCI`. PR CI runs the complete suites.
- `shell-fn` hits come from the functions a `git diff -U0` touches
  (`touchedShellFunctions`), not every function the file defines. A changed
  shell file absent from the diff falls back to every function it defines.

## Why

Before HOK-3687 the local ceiling lived in `tests/run-related.sh`: a count cap
(`maxLocalTests = 40`) that deferred only `ts-dep` rows. Every shell row ran
unconditionally, so a change to `wavemill-monitor.sh` selected ~130 tests and
one verification took over 1.5 hours (HOK-3660, HOK-3655, HOK-3636).

## Guard

`tools/check-related-test-selector.ts` (registered in
`tools/preflight-guards.txt`) fails on, outside the selector and this guard:

- `reason-kind-filter`: a comparison of a row's `reason` with a relation kind
  (`ts-dep`, `shell-dep`, `shell-fn`, `changed-test`, ...), in shell, jq or TS;
- `max-local-tests`: any reference to the deleted `maxLocalTests` cap.

Suppress one line with `# allow-related-test-selector: <reason>` (or `//` in
TS).
