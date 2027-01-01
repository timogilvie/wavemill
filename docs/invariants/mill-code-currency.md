---
title: Mill-code currency
rule: "`wavemill_record_mill_code_sha` writes `millCodeSha` once per run; only I11 in `state-invariants.ts` compares the install against its base."
guard: tools/check-mill-code-currency.ts
group: launch
---
# Mill-code currency (HOK-3749)

## Rule

**"Is the running mill on the code it merges into?" is answered once, by
`I11-mill-code-behind-base` in `shared/lib/state-invariants.ts`.**

- **One fact.** At startup, after the base preflight and before the monitor is
  copied to `/tmp/<session>-monitor.sh`, `wavemill_record_mill_code_sha`
  (`shared/lib/wavemill-common.sh`, called by `wavemill-mill.sh`) writes the install `HEAD` once to the run
  record as `millCodeSha`, beside `runEpoch`. It is run-level; tasks join it
  through `lifecycle.launchContract.runEpoch`.
- **One evaluator.** I11 runs every invariant tick. It applies only when the
  install's git common dir is the milled repo's. It fires when either
  - a commit in `millCodeSha..origin/<baseBranch>` changes a path under
    `INSTALL_OWNED_ROOTS` (`shared/lib/native-agent/install-paths.ts`), or
  - the install `HEAD` is no longer `millCodeSha` (a mixed-version run: the
    frozen monitor copy sits on live libraries and tools).

  The signature is `I11:<runEpoch>:<originBaseSha>`. The finding travels the
  usual urgent path (`appendObserverFinding` → incident → `attention.json`)
  as "restart the mill: N commits touching mill code since start", and it
  stops firing once a new run's `millCodeSha` catches up.
- **One startup primitive.** `wavemill_base_ref_local_staleness_json`
  (`shared/lib/wavemill-common.sh`) fast-forwards a strictly-behind local base:
  by compare-and-swap `update-ref` when nothing has it checked out, or by
  `git merge --ff-only` when the checkout is the wavemill install itself. Git
  refuses that merge when it would overwrite local edits; the mill then starts
  anyway and I11 reports the gap. A checkout anywhere else is never touched.
  `wavemill_base_ref_report` prints the one provenance line; it decides
  nothing.

## Forbidden

- Reading the preflight's `.localBehindOrigin` / `.localCheckedOut` /
  `.localFastForwarded` fields to warn or decide (the deleted startup warn
  twins in `wavemill-mill.sh` and `wavemill-startup-runner.sh`).
- Asking the install's git for its `HEAD`, or a `rev-list` against it,
  outside `wavemill-common.sh` and `tools/state-invariants.ts`.
- Treating "base-relative comparisons use origin" as proof that a stale
  install is harmless, or the supervisor's exit code as the only restart
  signal.

## Guard

`tools/check-mill-code-currency.ts` (spec `shared/lib/mill-code-currency-guard.ts`,
registered in `tools/preflight-guards.txt`). Invariant paths:
`shared/lib/wavemill-common.sh`, `shared/lib/state-invariants.ts`,
`tools/state-invariants.ts` and the guard spec. Suppress one line with
`# allow-mill-code-currency: <reason>`.

## Not here

- Restarting the mill. I11 only produces the fact; an unattended restart is
  HOK-3539's (deputy) decision.
- Attribution. A stage failure while I11 is active can be told apart by
  joining its `launchContract.runEpoch` to the run's `millCodeSha`. Whether it
  should also get a harness fault class through `failure-policy.ts` is an open
  question for the failure-policy owner.
