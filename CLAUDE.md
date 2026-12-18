# Claude Configuration

## Architecture

Shared tooling for Claude and Codex workflows:

### Directory Structure
- **`shared/lib/`** - Shared helpers (Linear API, Git, GitHub) used by Claude and Codex
- **`tools/`** - TypeScript wrappers over shared helpers (used by Claude commands)
- **`commands/`** - Workflow command definitions (symlinked from `~/.claude/commands/`)
- **`claude/config.json`** - Claude-specific config (Linear projects, git prefixes, check commands)
- **`codex/`** - Codex-specific commands and state management
- **`tools/prompts/`** - Shared prompt templates for PRDs, tasks, bugs and issue expansion
- **`.wavemill/registry/`** - Append-only runtime resource registry
- **`.wavemill/manifests/`** - Per-session resource manifests

### Key Principles
1. **Single Source of Truth**: `shared/lib/` owns APIs and `tools/` owns CLIs. Install paths use `native-agent/install-paths.ts`; repo root uses `WAVEMILL_MILLED_REPO_DIR`/`REPO_DIR`. Guards: install-paths and common-guards tests.
2. **Config Schema**: Claude/Codex configs follow `claude/config.schema.json`; runtime config follows `wavemill-config.schema.json`
3. **Shared Templates**: `tools/prompts/` serves both toolchains
4. **State Separation**: Claude: `features/`, `bugs/`, `epics/`; Codex: `.codex/state/`
5. **Thin tools**: Keep wrappers under 150 lines; reusable logic belongs in `shared/lib/`.
6. **Model selection belongs to Hokusai**: Hokusai chooses stage models and tradeoffs. Report failures, cause, cost and outcome; never change coder policy. See `AGENTS.md`.

### Shared Business Logic Modules

**Guards cap invariants (HOK-3236).** Document rules in `docs/invariants/<name>.md`, index the guard, and register `tools/check-<name>.ts` in `tools/preflight-guards.txt` with `source-guard.ts`. Guards scan tracked files, skip comments, and support `// allow-<name>: <reason>` or ratcheting allowlists.

All business logic lives in `shared/lib/`, reusable across CLI tools, commands and workflows:

#### Issue Expansion
- `issue-expander.ts` - Issue parsing, context formatting, LLM expansion, drift checking
- `codebase-context-gatherer.ts` - Directory tree, git activity, subsystem search, file discovery
- `task-packet-utils.ts` - Task packet splitting, validation, format detection
- `validation-formatter.ts` - Format validation issues for display

#### Plan Decomposition
- `plan-decomposer.ts` - LLM-powered initiative decomposition, research phase
- `plan-validator.ts` - Validate plan structure and schema
- `initiative-lister.ts` - List and rank Linear initiatives
- `initiative-decomposer.ts` - Full decomposition workflow with Linear integration

#### Evaluation
- `eval-orchestrator.ts` - Evaluation workflow orchestration
- `eval-context-gatherer.ts` - Context gathering with auto-detection
- `eval-formatter.ts` - Eval record formatting
- `eval-summary-printer.ts` - One-line eval summaries
- `eval-record-builder.ts` - Enrich records with metadata
- `intervention-detector.ts` - Detect human interventions
- `operator-intervention.ts` - Read/write operator recovery artifacts
- `difficulty-analyzer.ts` - Analyze PR difficulty
- `task-context-analyzer.ts` - Analyze task characteristics
- `repo-context-analyzer.ts` - Analyze repository context
- `outcome-collectors.ts` - Collect CI, test, review outcomes

#### Utilities
- **Stage attempt anchor (HOK-3605)** — Bind launch/exit evidence to issue. Guard: `tools/check-stage-attempt-anchor.ts`. → [invariant](docs/invariants/stage-attempt-anchor.md)
- **Attempt lineage (HOK-3476)** — Construct SDK references through the attempt-identity projection. Guard: `tools/check-attempt-lineage.ts`. → [docs/invariants/attempt-lineage.md](docs/invariants/attempt-lineage.md)
- **Bounded retry (HOK-2924)** — New relaunch paths must use this helper — never implement a private retry counter. Guard: `tools/check-retry-sentinel.ts`. → [docs/invariants/bounded-retry.md](docs/invariants/bounded-retry.md)
- **Install-health verdict (HOK-3315)** — Use the shared lockfile and package diff. Guard: `tools/check-install-verdict.ts`. → [details](docs/invariants/install-health-verdict.md)
- **Failure policy (HOK-3176/HOK-3513)** — Classifier branches never park; only `invalidate_ready_verdict` invalidates passed Ready; conflicts never park. Guard: `tools/check-failure-policy.ts`, `tools/check-ready-failure-policy.ts`. → [docs/invariants/failure-policy.md](docs/invariants/failure-policy.md)
- **Scope stop record (HOK-3457, HOK-3545, HOK-3694)** — Scope-guard refusals write `.review-scope-stop.json`; only `isScopeGuardFinding` decides the scope category. Guard: `tools/check-scope-stop-record.ts`, `tools/check-scope-finding-category.ts`. → [details](docs/invariants/scope-stop-record.md)
- **Merge labels (HOK-3181, HOK-3449)** — Only `setMergeLabel` changes `wm:ready`/`wm:blocked`; never write `wm:blocked` or run `gh pr comment` elsewhere. Guard: `tests/check-label-write-sites.test.sh`, `tools/check-merge-block-writers.ts`. → [docs/invariants/merge-labels.md](docs/invariants/merge-labels.md)
- **Handoff gate (HOK-3450)** — Never compare a handoff state outside its module. Guard: `tools/check-handoff-state.ts`. → [docs/invariants/handoff-gate.md](docs/invariants/handoff-gate.md)
- **Queue-state vocabulary (HOK-3453)** — Never write a `queueState` literal outside `MERGE_QUEUE_STATES`; decide lane membership through `mergeLanePosition`. Guard: `tools/check-queue-state.ts`. → [details](docs/invariants/queue-state.md)
- **Head publication (HOK-3370)** — Never instruct an agent to push or open a PR, publish a task-branch head outside the seam, or compare evidence head SHAs raw. Guard: `tools/check-head-publication.ts`. → [docs/invariants/head-publication.md](docs/invariants/head-publication.md)
- **Challenge route (HOK-3156, HOK-3506)** — New pair writers assert through this check, never diff routes privately; finalization reads the sealed launch choice. Guard: `tools/check-challenge-route.ts`, `tools/check-challenge-selection-site.ts`. → [docs/invariants/challenge-route.md](docs/invariants/challenge-route.md)
- **Challenge arm state (HOK-3451)** — Use the declared predicate; write via `challenge_arms_set_state`. Guard: `tools/check-challenge-arm-state.ts`. → [docs/invariants/challenge-arm-state.md](docs/invariants/challenge-arm-state.md)
- **Session capabilities (HOK-3102)** — Producer sites use the shared capability predicate, not raw integration flags. Guard: `tools/check-session-capabilities.ts`. → [details](docs/invariants/session-capabilities.md)
- **Task progress / liveness (HOK-3101)** — Decision sites use the shared primitive, never private TTL checks. Guard: `tools/check-hook-ttl.ts`, `tools/check-agent-background-work.ts`. → [docs/invariants/task-progress.md](docs/invariants/task-progress.md)
- **Stage-agent teardown (HOK-3359)** — Never kill a task window or send teardown keystrokes outside `stage_agent_teardown`. Guard: `tools/check-stage-teardown.ts`. → [docs/invariants/stage-teardown.md](docs/invariants/stage-teardown.md)
- **Stage-exit settle (HOK-3602)** — Settle every stage exit before publishing its head; only authorised readers run `git status --porcelain`. Guard: `tools/check-stage-exit-settle.ts`. → [details](docs/invariants/stage-exit-settle.md)
- **Ready remediation disposition (HOK-3322)** — Never decide "remediation in flight" from running + same head or pane activity — read the disposition. Guard: `tools/check-ready-remediation-disposition.ts`. → [details](docs/invariants/ready-remediation-disposition.md)
- **Stage-agent disposition (HOK-3386)** — Use `stage_agent_disposition` for in-flight decisions; no private progress filters. Guard: `tools/check-ready-remediation-disposition.ts`, `tools/check-stage-agent-exit.ts`. → [details](docs/invariants/stage-agent-disposition.md)
- **Attention (HOK-3423)** — Inbox membership, attention, retry exhaustion and `.needs-attention` decisions use the escalation module, reconciler and `attention.ts`, never dashboard or raw hook state. Guard: `tools/check-attention.ts`. → [docs/invariants/attention.md](docs/invariants/attention.md)
- **Condition-keyed markers (HOK-3172, HOK-3452)** — Declare `--expires-on`; clears live in the reconciler; read eval-failure decisions via `eval_failure_decision_current`. Guard: `tools/check-condition-markers.ts`. → [docs/invariants/condition-markers.md](docs/invariants/condition-markers.md)
- **Monitor hot pass (HOK-3206)** — New slow ready-path reads must be a tracked job; new per-task PR reads must try the cache first. Guard: none (see `.wavemill/context/ready-stage.md`). → [details](docs/invariants/monitor-hot-pass.md)
- **In-flight touch set (HOK-3660)** — `computeInFlightTouchSet` alone decides which files a running task owns, in every phase. Guard: `tools/check-in-flight-touch-set.ts`. → [details](docs/invariants/in-flight-touch-set.md)
- **Stage launchability (HOK-3142)** — Every router-selected model must pass this predicate — never add a routing path that returns without `finalizeDecision`. Guard: `tools/check-stage-launchability.ts`. → [docs/invariants/stage-launchability.md](docs/invariants/stage-launchability.md)
- **Provider identity (HOK-3143)** — Never trust the requested wire id as `executedModel` — stage results must carry the provider-reported id and `executionEvidence.source: 'provider-response'`. Guard: `tools/check-provider-identity.ts`. → [details](docs/invariants/provider-identity.md)
- **Per-stage route record (HOK-3363)** — Never replace a decided stage model without appending an override, and never keep a private route-change flag or a local coder ranking. Guard: `tools/check-stage-launchability.ts`. → [details](docs/invariants/route-override-record.md)
- **Stage executor (HOK-3511)** — `resolveStageExecutor` maps models to agents/providers; `writePersistedContract` / `phase_config_write_stages` write stage blocks; recovery re-derives the agent. Guard: `tools/check-stage-executor.ts`. → [docs/invariants/stage-executor.md](docs/invariants/stage-executor.md)
- **Model identity (HOK-3321)** — Never compare a model-named identifier with `===`/`!==` in challenge code. Guard: `tools/check-model-equivalence.ts`. → [docs/invariants/model-equivalence.md](docs/invariants/model-equivalence.md)
- **Executed-model record (HOK-3369, HOK-3498)** — No second derivation site or hand-written fallback markers outside `stage-result.ts` / the resolver. Guard: `tools/check-executed-model-resolver.ts`. → [details](docs/invariants/executed-model-resolver.md)
- **Task identity (HOK-3113..HOK-3118)** — Use shared helpers; never parse/build `_c` or write issue-ID regexes inline. Guard: `tools/check-task-identity.ts`. → [docs/invariants/task-identity.md](docs/invariants/task-identity.md)
- **Workflow-state shape (HOK-3220)** — Narrow with `Pick<TaskRecord, ...>`; a new written field goes into the schema + `TaskRecord`. Guard: `tools/check-task-record-shape.ts`. → [docs/invariants/workflow-state-shape.md](docs/invariants/workflow-state-shape.md)
- **Side-effect ledger** — _Retired 2026-11; see `docs/mill-task-ledger-design.md`._
- **Incident replay fixtures (HOK-3231)** — A PR that fixes a recorded incident must include its evidence as a replay fixture. Guard: prompt rule (`tools/prompts/coding-phase.md`, both review prompts). → [details](docs/invariants/incident-replay-fixtures.md)
- **Feature flags (HOK-3235)** — New flag writers must add their row in the same PR as the flag — no new `WAVEMILL_*` without a doc entry. Guard: `tools/check-feature-flags.ts`. → [docs/invariants/feature-flags.md](docs/invariants/feature-flags.md)
- **Behavioural tests (HOK-3237)** — Tests assert against *behaviour*, not against the source text of `shared/lib/**` or `tools/**`. Guard: `tools/check-source-text-assertions.ts`. → [docs/invariants/behavioural-tests.md](docs/invariants/behavioural-tests.md)
- **Operator touch (HOK-3455)** — Every decision about whether a person had to act is made by `classifyOperatorTouch` in `shared/lib/operator-intervention.ts`. Guard: `tools/check-human-touch.ts`. → [docs/invariants/operator-touch.md](docs/invariants/operator-touch.md)
- **Settled attempt (HOK-3373)** — Never write `workflow-state.json` around the seam, write Linear state outside the renderer, or `git -C` / `mkdir -p` a task path outside the resolver. Guard: `tools/check-settled-attempt.ts`. → [docs/invariants/settled-attempt.md](docs/invariants/settled-attempt.md)
- **Task recovery (HOK-3277)** — Decisions and claims go through `task-recovery-controller.ts`. Guard: `tools/check-task-recovery-ownership.ts`. → [details](docs/invariants/task-recovery-ownership.md)
- **Live-state invariants (HOK-3229)** — New structural invariants belong in this evaluator — never add a private detector. Guard: none (evaluator rule). → [docs/invariants/state-invariants.md](docs/invariants/state-invariants.md)
- **Task evidence (HOK-3475)** — Archive transcripts and Ready results via the inventory. Guard: `tools/check-task-evidence.ts`. → [docs/invariants/task-evidence.md](docs/invariants/task-evidence.md)
- **Mill-owned paths (HOK-3503)** — Declare worktree outputs once; unknown paths stay dirty. Guard: `tools/check-mill-owned-paths.ts`. → [details](docs/invariants/mill-owned-paths.md)
- **Terminal release (HOK-3636)** — `decideTerminalTask` releases. Guard: `tools/check-terminal-release-decision.ts`. → [rule](docs/invariants/terminal-release-decision.md)
- **Session ownership and cost (HOK-3077, HOK-3635)** — Record launch costs only through `recordLaunch` / `session_ownership_append`; files/windows via `session-adapters.ts`; never add a private cost engine. Guard: `tools/check-cost-ownership.ts`, `tools/check-session-ownership.ts`. → [details](docs/invariants/session-ownership-cost.md)
- **Inputs before approval (HOK-3253)** — Never write planning `awaiting_user` without passing this gate. Guard: journey only. → [details](docs/invariants/inputs-before-approval.md)
- **One task-packet producer (HOK-3655)** — The controller prepares the packet and post-expansion route; planner prompts only read them. Guard: `tools/check-one-task-packet-producer.ts`. → [details](docs/invariants/one-task-packet-producer.md)
- **Native loop budget** — Native coding uses the shared loop budget; whole tool batches, invalid calls included, are admitted before dispatch. Production launches supply the task spend limit (`resolveTaskSpendRemainder`, HOK-3492). Guard: `tools/check-stage-exit-identity.ts`. → [docs/invariants/native-loop-budget.md](docs/invariants/native-loop-budget.md)
- **Native harness deadlines (HOK-3382)** — No private harness-time deadline on a native stage. Guard: `tools/check-native-harness-deadlines.ts`. → [details](docs/invariants/native-harness-deadlines.md)
- **Output reservation (HOK-3448)** — `AdapterLimits.reservedOutputTokens` is preflight context space, not the invocation cap `AdapterInvokeOptions.maxOutputTokens`. Guard: `tools/check-output-reservation.ts`. → [docs/invariants/output-reservation.md](docs/invariants/output-reservation.md)
- **Model input (HOK-3493)** — Fetch diffs via `fetchPrDiff`; use `buildBudgetedChangeInput` for prompts. Guard: `tools/check-model-input.ts`. → [docs/invariants/model-input.md](docs/invariants/model-input.md)
- **Review result (HOK-3448)** — `claude-cli-output.ts` is the only interpreter of Claude CLI stdout; `review-engine.ts` never decides review completion from text shape. Guard: `tools/check-review-report-boundary.ts`. → [docs/invariants/review-result.md](docs/invariants/review-result.md)
- **Review verdict source (HOK-3604)** — The newest tool iteration at the review head owns verdict and blocker decisions. Guard: `tools/check-review-verdict-source.ts`. → [docs/invariants/review-verdict-source.md](docs/invariants/review-verdict-source.md)
- **Review completion decision (HOK-3690)** — `decideReviewFinished` in `shared/lib/stage-result.ts` is the only site that decides whether a review stage is finished and with what verdict (settled agent + bound iteration at head → `completed`; settled + no iteration → `no-usable-verdict`). The mill, not the agent, writes `status: "completed"`. Guard: `tools/check-review-verdict-source.ts` (patterns `review-status-completion-read`, `review-complete-marker-ref`, `review-private-completed-write`). → [docs/invariants/review-verdict-source.md](docs/invariants/review-verdict-source.md)
- **Review launch decision (HOK-3679)** — All review launches go through `launch_review_at_head`; a head with a tool verdict or a live reviewer never gets another. Guard: `tools/check-review-launch-decision.ts`. → [details](docs/invariants/review-launch-decision.md)
- **Release Readiness grammar (HOK-3499)** — `extractReleaseReadiness` in `task-packet-utils.ts` is the only parser; a missing field is reported, never defaulted. Guard: `tools/check-release-readiness-grammar.ts`. → [details](docs/invariants/release-readiness-grammar.md)
- **Completion gate (HOK-3514)** — Write `.coding-complete` only via the gate; the intended-file tracker decides dirty paths. Guard: `tools/check-completion-gate.ts`. → [docs/invariants/completion-gate.md](docs/invariants/completion-gate.md)
- **Post-refusal phase (HOK-3601)** — Refusal persists through coding; a new coding head restores review. Guard: `tools/check-post-refusal-phase.ts`. → [details](docs/invariants/post-refusal-phase.md)
- **NativePatch (HOK-3500)** — Schema validates; never hand-parse. Guard: `tools/check-native-patch-fields.ts`. → [docs/invariants/native-patch-fields.md](docs/invariants/native-patch-fields.md)
- **Model transport (HOK-3460)** — Model CLI transport stays in `shared/lib/model-adapters/`. Guard: `tools/check-model-transport.ts`. → [docs/invariants/model-transport.md](docs/invariants/model-transport.md)
- Supporting utilities include prompt, CLI, string, shell, Linear, config, registry, and resource modules.

### Refactoring Pattern

Keep business logic in `shared/lib/`; CLI tools parse arguments and call it through `runTool`.

## Commands

### Linear Backlog Tool
To fetch the Linear backlog:
```bash
npx tsx tools/get-backlog.ts "Project Name"
```

### Operator Tools
Hand-run and recovery tools are listed in `docs/operator-tools.md` (what each does, whether it writes); check it before writing a one-off recovery script. `tools/check-operator-tools.ts` (preflight) fails when an unreferenced tool is unlisted or a listed tool fails `--help`; self-parsing tools call `exitOnHelp` from `shared/lib/tool-runner.ts` first.

### Workflow Commands
Available in `~/.claude/commands/`:
- `/workflow` - Full feature workflow (task selection → plan → implementation → validation → PR)
- `/plan` - Epic decomposition into sub-issues
- `/bugfix` - Bug investigation and fix workflow
- `/create-plan` - Research and create implementation plan
- `/implement-plan` - Execute plan with phase gates
- `/validate-plan` - Validate implementation against plan

### Native Certification CLI
`wavemill native-agent certifications` subcommands: `list`, `inspect`, `verify`, `report`, `certify`, `re-certify`, `reidentify`, `invalidate`, `migrate`, `prune`.

`wavemill native-agent certify --provider <provider> --model <model> --phase <phase>` certifies one model; `--all --phase workflow` the full matrix. `npx tsx tools/native-agent-certify.ts --refresh-canary-cohort` refreshes the `canaryCohort` live canaries (HOK-3062); preflight runs it once per episode unless `canaryAutoRefresh: false` and auto-remediates suite gaps, identity drift, stale artifacts and near-TTL renewal. `WAVEMILL_SKIP_CERTIFICATION_AUTO_REMEDIATE=1` requires manual certification; `WAVEMILL_SKIP_CERTIFICATION_COVERAGE_GUARD=1` is operator-only. `certifications prune` lists orphans (`--yes` removes).

## Test Discovery

A test runs because it exists. There is no list to edit (HOK-3466); `shared/lib/test-discovery.ts` decides the suite from the file itself:

| File | Suite |
|------|-------|
| `*.test.ts` / `*.test.js` anywhere | `unit` (`node --test`, `tests/run-unit-tests.sh`) |
| `tests/**/*.test.sh` | `shell` (`tests/run-shell-suite.sh`) |
| Any `.sh` file, or an extensionless script whose first line is a bash shebang or `# shellcheck shell=bash` | syntax-checked by `tests/check-shell.sh` |

A file overrides the default with a marker comment in its first lines: `// wavemill-test-suite: custom` (custom-harness `process.exit(1)` style, `tests/run-custom-tests.sh`), or `# wavemill-test-suite: lifecycle | standalone | none` to stay out of the sharded runners. An unknown suite name fails discovery; `node tools/discover-tests.ts --suite <shell|unit|custom>` prints a suite.

All three suites delegate to sharding runners:

```bash
bash tests/run-shell-suite.sh              # all shell tests
bash tests/run-shell-suite.sh --shard 2/3  # CI shard 2 of 3
bash tests/run-unit-tests.sh               # all unit tests
bash tests/run-unit-tests.sh --shard 2/7   # CI shard 2 of 7
bash tests/run-unit-tests.sh --list        # print selection without running
bash tests/run-custom-tests.sh --shard 2/3 # custom harness CI shard 2 of 3
```

Shards use **deterministic weighted partitioning**: `tools/partition-tests.ts` (LPT over `shared/lib/test-partitioner.ts`) balances by per-test medians from `tests/ci-test-weights.json`; a new test gets the `defaultMs` weight. `tools/check-shard-balance.ts` (preflight) enforces exactly-once assignment and the 130%-of-median rule; refresh via `npx tsx tools/ci-test-timings.ts collect` from ≥3 CI timing artifacts (`docs/ci-test-timings.md`).

**CI job layout** (`.github/workflows/ci.yml`): `preflight`, `shell` (×3 weighted shards), `unit` (×7 weighted shards), `custom` (×3 weighted shards), `smoke`, and `certification` run in parallel. The `shell-and-unit` job aggregates them into the single required `main` status check **"Shell and Unit Tests"** — do not rename it without updating branch protection. Shell/unit/custom jobs upload `timing-*` artifacts, feeding the weights manifest.

- **Golden journeys and shared fakes (HOK-3226)** — Never start a test tmux server, `set -m` launch or placeholder outside `tests/fakes/lib.sh`, or resolve tmux privately. Guard: `tools/check-test-world-lifetime.ts`. → [docs/invariants/golden-journeys.md](docs/invariants/golden-journeys.md)

- **Tracked-repo-path writes in tests (HOK-3157)** — Tests must write only to `mkdtemp` directories and inject the path; a killed run must not leave tracked files modified. Guard: `tools/check-test-tracked-writes.ts`, `tests/lib/tracked-tree-guard.sh`. → [docs/invariants/test-tracked-writes.md](docs/invariants/test-tracked-writes.md)

- **Schema-validated test fixtures (HOK-3223)** — Tests seed workflow state through the schema-validated builders (`buildTask`/`buildWorkflowState`, `fixture_*`), never a hand-written `tasks: { ... }` literal. Guard: `tools/check-test-task-literals.ts`. → [docs/invariants/test-state-fixtures.md](docs/invariants/test-state-fixtures.md)

## Prompt Locations

Use [docs/prompt-locations.md](docs/prompt-locations.md) as the canonical registry for agent instruction locations that must be updated together.

## Hook-Based Status Tracking

Wavemill tracks agent lifecycle through a JSON status file contract at `/tmp/wavemill-${SESSION}-${ISSUE}.hook`. See [docs/hook-status-tracking.md](docs/hook-status-tracking.md).

## State Mutation

- **State locks (HOK-3403)** — All state lock ownership and reclaim decisions go through `shared/lib/state-lock.{ts,sh}` and `process-identity.{ts,sh}`. Guard: `tools/check-state-lock.ts`. → [docs/invariants/state-lock.md](docs/invariants/state-lock.md)

- **State mutation** — All JSON state read-modify-write updates use `state_mutate` / `mutateJsonState` (and `mutateWorkflowState` for `workflow-state.json`), never a raw write. Guard: write-seam validation (`tools/validate-task-record-write.ts`, HOK-3222). → [docs/invariants/state-mutation.md](docs/invariants/state-mutation.md)

### Prompt Version Registry

Template usage is logged to `.wavemill/evals/prompt-registry.jsonl` for GEPA attribution via `loadPromptTemplate()`. See [docs/prompt-version-registry.md](docs/prompt-version-registry.md).

## Project Context

`.wavemill/project-context.md` (hot memory) and `.wavemill/context/` (cold memory) hold living documentation. See [docs/project-context-system.md](docs/project-context-system.md).

## Task Packet Structure

Task packets use a two-file format (a brief header plus detailed sections). See [docs/task-packet-structure.md](docs/task-packet-structure.md).

## Config Loading (TypeScript)

TypeScript modules load config through `shared/lib/config.ts` (`loadWavemillConfig`, typed accessors, schema validation, per-repo caching). See [docs/config-loading.md](docs/config-loading.md).

## Permission Configuration

The `permissions` section in `.wavemill-config.json` configures auto-approval for read-only commands. See [docs/permission-configuration.md](docs/permission-configuration.md).

### Current incident disposition

- **Current incident disposition** — `incident-filing-reconciler.ts` gates filing (`reconcileIncidentForFiling`); `fleet-incident-correlation.ts` (HOK-3509) groups by `(endpoint, faultClass)`. Guard: `tools/check-incident-currentness.ts`. → [docs/invariants/incident-currentness.md](docs/invariants/incident-currentness.md)
