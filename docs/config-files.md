---
title: Config Files
---

## Overview

Wavemill configuration has two file layers plus environment variables:

- `.wavemill-config.json`: shared repository defaults, usually committed.
- `.wavemill-config.local.json`: developer-specific overrides, should stay gitignored.
- Environment variables: best for secrets and ephemeral environment-specific overrides.

`sync-config` writes `.wavemill-config.json` only. It never modifies `.wavemill-config.local.json`.

## Related-Test Runner Limits

The optional `relatedTests` object configures local `tests/run-related.sh`
execution. `maxLocalCiSeconds` (default 120) is the local time budget the
selector (`tools/related-tests/select-core.ts`) applies to every relation kind:
each related test costs its `tests/ci-test-weights.json` median (or the
manifest's `defaultMs`), and tests are admitted strongest relation first
(changed-function hits, then TS imports, then basename references), cheapest
first, until the budget is spent. Changed tests, changed journeys, preflight
and the smoke journey always run and do not count; the rest are deferred to PR
CI. `heavyTestThreshold` defaults to 10 local
selections; a run at or above it (or any journey run) consumes a heavy-run slot.
`maxHeavyRuns` defaults to 2 simultaneous heavy runs per repository for the
current OS user. `lockWaitSeconds`
defaults to 1800 seconds for worktree ownership and heavy-slot admission.
Coordination is per-user by design (the mill runs under one account): its
state lives in owner-only directories under `$TMPDIR` (or
`/tmp/wavemill-related-tests-<uid>` when `TMPDIR` is unset), so worktrees of
the same user share the cap and no other user can reach the result handoff. Repository
settings can be overridden in `.wavemill-config.local.json`, following the
normal deep-merge precedence above.

## Precedence at Runtime

At runtime, Wavemill loads config in this order:

1. `.wavemill-config.json` (base)
2. `.wavemill-config.local.json` (deep-merged override when present)
3. Environment variables (where a code path supports env overrides)

Merge behavior for local overrides:

- Nested objects are deep-merged.
- Arrays replace the base array.
- Primitive values in local override win.

## Effective Per-Task Configuration

Already-launched tasks use the persisted `lifecycle.launchContract` in
`.wavemill/workflow-state.json` before mutable current config. Legacy entries
fall back through `.wavemill/runtime-env/<issue>.json`, user config, repository
config, and built-in defaults.

Status and Observer output include the winning value and source for base branch
and confirmation policy. When repository config disagrees with the effective
task value, Wavemill reports that as informational drift so intentional
per-session overrides are visible without being treated as corruption.

### Cross-PR Revert Checker

`tools/check-cross-pr-reverts.ts` resolves the integration branch in this order:

1. `--integration-ref <ref>` when the CLI argument is non-empty.
2. `.wavemill-config.json` / `.wavemill-config.local.json` `integration.integrationBranch`.
3. Default `auto/integration`.

If the resolved integration ref does not exist in the repo, the checker skips gracefully instead of blocking ready on a config lookup failure.

### Pre-PR Verification Drift

`prePrVerification` maps CI job names to locally runnable verification commands. Repositories can use `source: "explicit"` when CI cannot query GitHub branch protection, but the explicit list must still cover every CI test job that has a local equivalent.

`tools/check-ci-verification.ts` scans `.github/workflows/*.yml` and reports `workflow-uncovered` when a workflow job is not listed in `requiredChecks`, `remoteOnlyExceptions`, or `nonEnforcedJobs`. Configure `driftValidation.blockOnUnmapped: true` to hard-fail preflight when CI adds a job without a local recipe, while reserving `nonEnforcedJobs` for aggregators or PR-context gates that are intentionally outside the local contract.

### Backstage Observer Service

The dedicated Backstage Observer pane runs in every mill session by default,
whatever the integration setting (HOK-3094); tend alone stays gated on
integration. Configure or opt out in `.wavemill-config.json` or
`.wavemill-config.local.json`:

```json
{
  "observer": {
    "enabled": true,
    "intervalSeconds": 120,
    "heartbeatStaleSeconds": 300,
    "maxLogLines": 240,
    "retention": {
      "maxSnapshots": 50
    }
  }
}
```

- `enabled` defaults to `true`; set it to `false` to opt out, and Wavemill
  creates no Observer pane and marks any prior Observer health as disabled.
  The observer is detection-only; Linear filing stays off unless
  `observer.linear` is configured.
- `intervalSeconds` controls the `wavemill observer --loop` cadence.
- `heartbeatStaleSeconds` controls when the mill monitor treats the service as
  stale and attempts its single bounded restart.
- `maxLogLines` bounds recent mill log evidence inspected on each pass.
- `retention.maxSnapshots` is reserved for bounded snapshot persistence; the
  current service writes only redacted heartbeat and finding counts to
  `.wavemill/backstage-health.json`.

#### `observer.linear` shadow mode

`observer.linear` exposes a `mode` field with values `off | offline | shadow |
live`. `off` is the default. `offline` (or legacy `detectionOnly: true`) makes
zero network calls and returns `unknown_needs_lookup` where a live path would
need a Linear read. `shadow` performs bounded Linear reads for correlation but
a runtime guard blocks every write method (`createIssue`, `createComment`,
`getOrCreateLabel`, `addLabelsToIssue`), producing exact redacted proposals
plus an auditable JSONL. `live` is the mutating mode and is unchanged.

```json
{
  "observer": {
    "linear": {
      "mode": "shadow",
      "maxIncidentsPerPass": 10,
      "shadow": {
        "auditPath": ".wavemill/observer/shadow-audit.jsonl",
        "countersPath": ".wavemill/observer/shadow-counters.json",
        "maxEntries": 500,
        "maxAgeDays": 14,
        "maxLookupsPerPass": 40
      }
    }
  }
}
```

- `mode` overrides legacy `enabled`/`detectionOnly`. Shadow can only be
  requested through this field; a legacy config keeps its current behaviour.
- `shadow.auditPath` is the bounded JSONL of every eligible incident's exact
  proposal (title, body/comment, correlation target, reconciliation, redaction
  summary, policy decision).
- `shadow.countersPath` is a small JSON of aggregate counters that survives
  restart (each pass appends to the previous total).
- `shadow.maxEntries` and `shadow.maxAgeDays` bound audit retention.
- `shadow.maxLookupsPerPass` caps the number of Linear reads shadow will make
  across the whole pass so a large incident store cannot flood Linear.

The trial procedure and go/no-go thresholds for promoting shadow → live are
documented in `docs/cli-reference.md` under **Shadow trial procedure**.

#### `observer.linear.rollout` — managed live filing gates (HOK-3036)

`observer.linear.rollout` holds the promotion-gate evidence the managed
Backstage service requires before it will run `live`. All fields default to the
safe value, so `live` cannot start until an operator explicitly attests each
gate. The managed service resolves `off | shadow | live` fail-closed from these
fields plus routing and credential readiness (see `docs/cli-reference.md` →
**Managed Backstage filing**).

```json
{
  "observer": {
    "linear": {
      "mode": "live",
      "enabled": true,
      "team": "HOK",
      "project": "Wavemill",
      "label": "observer-incident",
      "rollout": {
        "gatesPassed": true,
        "shadowTrialCompleted": true,
        "rollbackRehearsed": true,
        "maxProposedPerPass": 5
      }
    }
  }
}
```

- `gatesPassed` — operator attestation that HOK-3031..HOK-3035 completion and
  go/no-go review passed.
- `shadowTrialCompleted` — the configured shadow trial completed with zero
  mutations, leakage, cross-task attribution, or ambiguous correlation.
- `rollbackRehearsed` — live→shadow/off rollback was exercised.
- `maxProposedPerPass` — hard positive ceiling on proposed create/update actions
  per pass (default `5`) so a misconfiguration cannot create a ticket storm.

> ⚠️ The generic `--dry-run` flag is **not** the incident-sync safety control;
> it protects only the legacy `--file-linear` path. Managed filing safety comes
> entirely from this fail-closed mode resolution.

#### `observer.linear.lifecycle` — resolution / archival / recurrence sync

`observer.linear.lifecycle` governs how the Observer reflects a linked incident's
lifecycle (auto/operator resolution, archival, recurrence) onto its Linear issue.
Defaults are **conservative and comment-only**; state mutation is opt-in and always
gated on Observer ownership and current-truth reconciliation.

```json
{
  "observer": {
    "linear": {
      "lifecycle": {
        "enabled": false,
        "commentOnly": true,
        "closeOnOperatorResolved": false,
        "resolvedStateName": "Done",
        "closeOnOperatorArchived": false,
        "archivedStateName": "Canceled",
        "reopenOnRecurrence": true,
        "reopenStateName": "Todo"
      }
    }
  }
}
```

- `enabled` (default `false`) — master switch; nothing is commented or transitioned
  until this is on.
- `commentOnly` (default `true`) — when true, lifecycle sync only adds a comment and
  never changes Linear state. Set `false` to allow the opt-in state transitions below.
- `closeOnOperatorResolved` / `resolvedStateName` — move an **explicitly
  operator-resolved** issue to the named completed state. Absence-based
  (auto-resolved) records are always comment-only and never close the issue.
- `closeOnOperatorArchived` / `archivedStateName` — move an operator-archived issue to
  the named completed state.
- `reopenOnRecurrence` / `reopenStateName` — on recurrence, reopen **only** an issue the
  Observer itself previously auto-closed (recorded ownership); a human-closed or
  never-closed issue is only commented on.

State names are resolved against the team's workflow states before any mutation; an
unresolvable name degrades to comment-only rather than leaving an issue half-changed.
A degraded/incomplete detection cycle never resolves or closes an issue, and
reconciliation must not still confirm the incident active before a close.

#### `observer.alerts` — desktop and off-machine (ntfy) push alerts (HOK-3097, HOK-3239)

The Observer can notify a person who is away from the terminal when an urgent or
high finding persists. Each pass, findings at or above `minSeverity` are tracked
in `.wavemill/observer/alert-state.json`; a finding alerts once it has been
present for `persistMinutes`, then re-alerts every `repeatMinutes` while it is
still present. Its entry is pruned as soon as the finding resolves. At most three
notifications go out per pass; more due findings fold into one summary.

Findings ingested from `.wavemill/observer-findings.jsonl` (tend merge-lane
findings such as `mill-tend-disagreement` and `merge-lane-idle-stall`, marker
lifecycle findings, state-invariant violations) are **one-shot events**: the file
is consumed on read and the producer dedups per condition, so they are present
for exactly one pass. They skip `persistMinutes` and alert on the pass that
ingests them.

```json
{
  "observer": {
    "alerts": {
      "enabled": true,
      "minSeverity": "high",
      "persistMinutes": 15,
      "repeatMinutes": 240,
      "desktop": true,
      "push": {
        "url": "https://ntfy.sh/<your-random-topic>",
        "format": "ntfy"
      }
    }
  }
}
```

- `enabled` — defaults to `false`, **except** that configuring a push URL (in
  config or via `WAVEMILL_OBSERVER_PUSH_URL`) turns alerts on when `enabled` is
  not set. An explicit `"enabled": false` always wins, so alerts can be silenced
  without removing the URL.
- `minSeverity` (default `high`) — `urgent` or `high`. Ingested severities outside
  the `urgent | high | medium | low` set are normalized (`warning` → `medium`,
  `info` → `low`, `critical` → `urgent`, unknown/missing → `medium`), so they
  still count in `findingCounts` in `.wavemill/backstage-health.json`.
- `persistMinutes` (default `15`) / `repeatMinutes` (default `240`).
- `desktop` (default `true`) — `osascript` on macOS, `notify-send` on Linux.
- `push.url` — optional; `WAVEMILL_OBSERVER_PUSH_URL` overrides it.
  `push.format` is `ntfy` (default; `Title`/`Priority` headers, urgent → priority
  5, high → 4) or `json` (POST `{title, body, severity, tags}`).

A failed push never breaks the pass; it surfaces as a `low` finding
`observer-alert-send-failed-*`.

**Setting up phone alerts with ntfy:**

1. Install the ntfy app (iOS/Android) and subscribe to a long random topic, e.g.
   `wm-$(openssl rand -hex 12)`. Topic names on `ntfy.sh` are the only access
   control — treat the URL as a secret and keep it out of the tracked
   `.wavemill-config.json`.
2. Put the URL in the gitignored `.wavemill-config.local.json` of the milled repo
   (recommended — the Observer pane reads it regardless of which shell started
   tmux):

   ```json
   { "observer": { "alerts": { "push": { "url": "https://ntfy.sh/wm-<topic>" } } } }
   ```

   Alternatively export `WAVEMILL_OBSERVER_PUSH_URL=https://ntfy.sh/wm-<topic>`
   before `wavemill mill`. Note that panes in an already-running tmux server
   inherit the server's environment, not your shell's; use
   `tmux set-environment -g WAVEMILL_OBSERVER_PUSH_URL …` and restart the Observer
   pane, or prefer the config file.
3. Verify with a synthetic urgent finding — one Observer pass should deliver it:

   ```bash
   cd <milled-repo>
   echo '{"subsystem":"synthetic","title":"Synthetic urgent observer alert","severity":"urgent","context":{"markerPath":"synthetic/alert-test","markerKind":"synthetic-urgent"}}' \
     >> .wavemill/observer-findings.jsonl
   wavemill observer --once
   cat .wavemill/observer/alert-state.json   # entry has lastNotifiedAt
   ```

   The phone should show "Synthetic urgent observer alert" at priority 5. If not,
   check `wavemill observer --once` output for an `observer-alert-send-failed-*`
   finding. (A running Observer pane may consume the JSONL line first; the push
   still arrives on its next pass.)

### Harness Retention Replay

`harness.retention` controls the fixed held-out replay suite used to detect
harness regressions. The tolerance default is `1`, so a candidate may introduce
at most one baseline-pass to candidate-fail regression before enforce mode
blocks.

```json
{
  "harness": {
    "retention": {
      "enabled": true,
      "mode": "shadow",
      "tolerance": 1,
      "suitePath": "shared/fixtures/harness-replay/harness-retention-v1/manifest.json",
      "reportDir": ".wavemill/harness-replay/reports"
    }
  }
}
```

Use `shadow` for the mandatory two-week rollout on `auto/integration`; it
retains reports and blocks nothing. Use `enforce` only after publishing the
shadow rejection rate. Enforce mode fails closed when `D` exceeds tolerance or
when the suite/baseline evidence is invalid.

See `docs/harness-retention-replay.md` for suite ownership, hold-out rules,
probe requirements, and refresh policy.

### Challenge Winner Handling

`challenge.autoMergeWinner` controls what tend does after a decisive challenge
comparison identifies a winner.

- Default: `false`.
- `false`: tend holds the winning PR for manual action. With the current
  TypeScript tend controller, the identified loser can still be closed or
  cleaned up once the comparison is decisive.
- `true`: tend lets the winning PR enter the merge path automatically and
  closes or cleans up the loser.

### Challenge Mode Default

`challenge.enabled` controls whether a new mill task may launch a challenge
pair at all. The shipped `.wavemill-config.json` currently sets
`enabled: true` at `rate: 0.25` for the HOK-3189 staged re-enable window;
the schema default in `wavemill-config.schema.json` remains **`false`**
(HOK-3175).

- With `enabled: false` the launcher short-circuits before any pair state is
  minted: `tools/resolve-challenge-task.ts` returns `mode: 'single'` with
  `reason: 'challenge_disabled'`, no `_c` arm is created, no
  `challengePairId` is written to `.wavemill/workflow-state.json`, and tend
  never engages the pair gate.
- With `enabled: true`, selection proceeds under the configured `rate`,
  `recommendationRate`, and `stageWeights`.
- In-flight pairs resolve normally after flipping the switch: pair membership
  is persisted on each task's state entry and is never re-derived from current
  config.

**Staged re-enable (HOK-3189).** The code-side preconditions (Ledger G
pair rows per [HOK-3186](https://linear.app/hokusai/issue/HOK-3186),
challenge route drift fix per
[HOK-3156](https://linear.app/hokusai/issue/HOK-3156), Ledger C operator-touch
tagging per [HOK-3182](https://linear.app/hokusai/issue/HOK-3182), and the
plan-to-code fork landing per
[HOK-3151](https://linear.app/hokusai/issue/HOK-3151)) have all landed. The
re-enable is staged in three phases:

- **Phase 1 (current PR):** `enabled: true, rate: 0.25` in the shipped
  `.wavemill-config.json`. 7-day low-rate observation window with one pair in
  flight at a time.
- **Phase 2 (follow-up PR):** raise to `rate: 0.75` once phase 1 is clean
  (zero Class O operator touches on pairs, valid judged comparisons recorded,
  unattended rate holds the [HOK-3173](https://linear.app/hokusai/issue/HOK-3173)
  threshold).
- **Phase 3 (follow-up PR):** flip the `wavemill-config.schema.json`
  `properties.challenge.properties.enabled.default` from `false` to `true`
  once phase 2 is clean.

**Rollback.** Set `challenge.enabled: false` in `.wavemill-config.json` —
a one-line revert. The `rate` value may stay at `0.25`; it is inert when
`enabled` is false. In-flight pairs resolve normally after the flip.

**Monitoring during the window.** Track per-pair operator touches with
`wavemill report reliability --include-classes --since 7d`. Any Class O
operator touch on a pair → immediate rollback and a Ledger G follow-up
issue, not a point fix (HOK-3189 step 3).

### Cleanup Episodes

Terminal cleanup episodes are enabled by default. They persist cleanup evidence
in `.wavemill/workflow-state.json`, skip unchanged retained cleanup evidence,
and retry transient cleanup failures with bounded backoff:

```json
{
  "cleanup": {
    "episodes": {
      "enabled": true,
      "maxAttempts": 5,
      "backoffBaseSeconds": 30,
      "backoffCapSeconds": 900,
      "jitterRatio": 0.2
    }
  }
}
```

Set `cleanup.episodes.enabled` to `false` only as a rollback for scheduler
gating. Existing cleanup evidence is preserved, and retained terminal tasks
still do not consume active mill slots.

## Recommended Placement by Category

Use `.wavemill-config.json` for:

- Team-wide defaults that should be consistent for everyone.
- Shared relative repo paths that apply across developers.
- Non-model workflow policy such as challenge rates, router exploration knobs,
  budgets, task selection, and max parallelism.

Use `.wavemill-config.local.json` for:

- Developer-specific challenge rate or other non-model workflow preferences.
- Consent/data-submission preferences when they are personal opt-in choices.
- Machine-specific values that should not be committed.

Use environment variables for:

- API keys, credentials, and tokens.
- CI-specific runtime values.
- Temporary shell-session overrides.

Never store secrets in either config file when an environment variable or secret manager is available.

## Model Ownership

Model membership, model-to-agent mapping, provider model pools, and native
certification metadata are owned by Wavemill's global effective-model
projection. Repository config and local overlays must not define a different
model universe.

The following repo-local fields were removed in config version `1.5.0`
(August 5, 2026):

- `modelRegistry`
- `router.defaultModel`, `router.models`, `router.availableModels`, `router.agentMap`
- `challenge.models`, `challenge.comparisonModel`
- `providers.openrouter.models`, `providers.openrouter.stages`
- `providers.deepseek.models`, `providers.deepseek.stages`
- `nativeAgent.providers.*.models`
- runtime lookup under `.wavemill/native-agent-certifications/`

Run this before upgrading an existing repository:

```bash
wavemill config migrate-model-settings
```

The migrator inventories each removed field, explains the affected models or
behavior, validates that the global projection is usable, backs up the config,
and removes only the deprecated model-local settings. It does not move secrets.

### Native Read-Only Opt-In

Use `.wavemill-config.json` for the shared `nativeAgent.enabled`,
`nativeAgent.allowedPhases`, `nativeAgent.patchCoding.enabled`, and non-secret
provider credentials metadata (`enabled`, `apiKeyEnv`, `baseUrl`, `headers`).
Do not configure provider model allowlists in repo config.

Keep native provider secrets such as `OPENAI_API_KEY` and `OPENROUTER_API_KEY` in environment variables only.

`nativeAgent.patchCoding.enabled` is fail-closed and defaults to `false`. Setting it to `true` does not enable native patch coding by itself; Wavemill also requires a current certification artifact at `.wavemill/native-agent/patch-coding-certification.json`.

`nativeAgent.patchCoding.allowFullSuiteTests` (HOK-3145) also defaults to
`false`. When `false`, the native `run_tests` tool refuses full-suite commands
(`npm test`, `pnpm test`, `yarn test`, and unsharded `tests/run-*.sh`) and
instructs the coding agent to use focused commands (`node --test <files>`,
`bash tests/run-unit-tests.sh --shard i/n`). CI runs the full suite anyway;
set this to `true` only in environments where the mill is expected to run
composite test chains.

Coder routing has a third gate after repo opt-in and the smoke artifact: the
chosen provider/model pair must also have a current global phase certification
artifact whose phase satisfies `patch`. `WAVEMILL_NATIVE_CERTIFICATION_ROOT`
can override the global certification store for tests and controlled operator
environments.

See [Native Read-Only Runtime](./native-read-only-runtime.md) for the exact config shape and phase examples.

### Router Exploration Sampling

`router.exploration` converts deterministic argmax model selection (stage-aware
KNN routing and the Layer 3 policy resolver) into stochastic sampling so newer
or undersampled models keep receiving routing traffic:

```json
{
  "router": {
    "exploration": {
      "enabled": true,
      "mode": "epsilon",
      "rate": 0.15,
      "temperature": 0.7,
      "topK": 3,
      "ucbConstant": 0.05,
      "priors": {
        "enabled": true,
        "blendSamples": 10
      }
    }
  }
}
```

- `enabled` (default `false`): when off, sampling is byte-identical to argmax.
- `mode`: `epsilon` picks a non-argmax candidate from the top-K window with
  probability `rate`; `softmax` samples the top-K window weighted by
  `exp(score / temperature)`.
- `topK`: candidates eligible for sampling per stage (minimum 2, default 3).
- `ucbConstant` (default `0` = off): adds a UCB-style uncertainty bonus
  `c * sqrt(ln(totalObservations + 1) / max(support, 1))` to each candidate's
  ranking key, so undersampled models get a temporary boost that decays as
  eval records accumulate. The bonus affects selection order only — reported
  expected success stays bonus-free.
- `priors` (default disabled): seeds every eligible stage model into the
  stage-aware candidate set even with zero eval records, scored by its
  registry quality prior. Empirical KNN scores blend in as evidence
  accumulates: weight `min(support / blendSamples, 1)` — zero records means
  pure prior, `blendSamples` records means pure empirical. This is how a
  brand-new registry model (e.g. a freshly released frontier model) becomes
  routable before any challenge runs produce eval data for it.
- `newModelBoost` (default off, `multiplier: 1`): models whose registry
  `releasedAt` falls within `windowDays` (default 45) get their exploration
  sampling weight multiplied by `multiplier`, decaying linearly to 1.0 at the
  window edge — a temporary thumb on the scale while a new model accumulates
  data, never a permanent one. The same window also makes the challenge
  scheduler prioritize recently released under-covered models over older
  deliberately-unused ones. Set `releasedAt` per model in the registry
  defaults in the global model registry.
  Boosted picks are marked `[recency-boosted]` in decision reasoning.

Sampling, the UCB bonus, and prior seeding all operate inside the
already-filtered candidate set (global effective model projection, capability
constraints, disabled models, DeepSeek opt-in), and a sampled stage-aware combination that would
exceed `maxCostUsd` reverts to the exploit selection. Decisions record
explore-vs-exploit attribution in `reasoning` and an `exploration` field that
is persisted to route artifacts. Zero-record candidates get cost estimates
from the pricing table instead of reporting zero cost.

### Router Coverage Targets and Diversity Report

`router.coverage` configures the diversity report
(`npx tsx tools/router-diversity-report.ts`):

```json
{
  "router": {
    "coverage": {
      "minRecordsPerModelStage": 15,
      "maxStageShare": 0.7,
      "window": 50
    }
  }
}
```

- `minRecordsPerModelStage`: eval records each model should accumulate per
  workflow stage; cells below the target are starred in the report.
- `maxStageShare`: dominance threshold — the report warns when one model
  exceeds this share of any stage over the window.
- `window`: most recent eval records used for stage-share and routing-mode
  breakdowns (coverage counts are cumulative).

The challenge scheduler also consumes per-model-per-stage counts: `new-model`
recommendations target the least-covered (model, stage) cell, and
`low-data-stage` recommendations pick the least-tested model for the starved
stage specifically.

## Challenge Selection Health

`challenge.selectionHealth` defaults on and keeps temporary state in
`.wavemill/challenge-selection-health.json`. It reserves selected challenger
models before eval records exist and temporarily opens provider/model circuits
after typed transient upstream failures. It does not edit the permanent disabled
model registry.

```json
{
  "challenge": {
    "selectionHealth": {
      "enabled": true,
      "reservation": {
        "selectionTtlSeconds": 900,
        "inflightTtlSeconds": 7200
      },
      "circuit": {
        "transientFailureThreshold": 3,
        "windowSeconds": 1800,
        "cooldownSeconds": 900
      }
    }
  }
}
```

Set `challenge.selectionHealth.enabled` to `false` to restore legacy challenge
selection behavior. Inspect current temporary state with
`npx tsx tools/challenge-selection-health.ts status --repo-dir . --json`; clear a
demonstrably stale entry with `clear --provider openrouter --model MODEL` or
clear all temporary health state with `clear --all`.

## Queue Planner Mode

The grounded planner is the only planner as of HOK-3307. It predicts each task's touch set, scores pair conflicts deterministically, and asks the LLM only to judge ordering for scored pairs (evidence required).

The `queuePlanner` config key is ignored but still accepted for backward compatibility with configs that carry it. Remove the block at your convenience.

## Local Paths Guidance

- Relative paths shared by the team can live in `.wavemill-config.json`.
- Absolute machine paths (for example `/Users/...` or `C:\\Users\\...`) should stay local-only or env-backed.

## Ready Stage Settings

`ready.watchdog` controls how mill reacts to stale or failing ready states:

- `thresholdMinutes`: stale-local-state threshold before the watchdog intervenes.
- `autoRecover`: allows local stale-state cleanup when GitHub is clean and green.
- `timeoutSeconds`: watchdog subprocess timeout per monitor tick.
- `stableFailureConsecutivePolls`: identical safe failures required before queueing remediation.
- `stableFailureEscalateAfterPolls`: identical unsafe failures required before escalating to operator attention.
- `safeRemediationCategories`: allowlist for watchdog-driven remediation, defaulting to `lint`, `type`, `test`, `build`, `migration-chain`, and `alembic`.

`ready.migrationChecks` controls automatic migration validation:

- `enabled`: master switch for automatic migration integrity checks.
- `autoDetectAlembic`: auto-enables `migration-chain-integrity` when `alembic/versions/` exists and `ready.checks` is otherwise empty.
- `baseRefresh.enabled`: fetches the PR base branch before local migration validation.
- `baseRefresh.timeoutSeconds`: timeout for that fetch.

These settings are additive and optional. Repositories that do nothing keep the defaults.

## How sync-config Interacts with Config Files

`npx tsx tools/sync-config.ts` syncs canonical fields into `.wavemill-config.json`.

- It may add missing canonical fields with canonical default values.
- It does not copy values from `.wavemill-config.local.json` into shared config.
- In `--dry-run`, it reports local-only missing fields to help you decide if a shared default should be added manually.
- If a local-only missing path appears secret-like or host-specific and overlaps a pending canonical addition, write mode aborts so you can make an explicit decision.
