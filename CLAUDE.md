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

**Guards cap invariants (HOK-3236).** Document in `docs/invariants/<name>.md`, index it, and register `tools/check-<name>.ts` in `tools/preflight-guards.txt` via `source-guard.ts`. Guards scan tracked files, skip comments, and support `// allow-<name>: <reason>` or ratcheting allowlists.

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
- **Attempt lineage (HOK-3476)** — Construct SDK references through the attempt-identity projection. Guard: `tools/check-attempt-lineage.ts`. → [details](docs/invariants/attempt-lineage.md)
- **Bounded retry (HOK-2924)** — New relaunch paths must use this helper — never implement a private retry counter. Guard: `tools/check-retry-sentinel.ts`. → [details](docs/invariants/bounded-retry.md)
- **Install-health verdict (HOK-3315)** — Use the shared lockfile and package diff. Guard: `tools/check-install-verdict.ts`. → [details](docs/invariants/install-health-verdict.md)
- **Failure policy (HOK-3176/HOK-3513)** — Classifier branches never park; only `invalidate_ready_verdict` invalidates passed Ready; conflicts never park. Guard: `tools/check-failure-policy.ts`, `tools/check-ready-failure-policy.ts`. → [details](docs/invariants/failure-policy.md)
- **Stage-exit cause (HOK-3746)** — The exit kind and fault class derive once from the typed `exitEvidence` fact; never re-parse stamp wording, call `classifyArmFault` without `exitEvidence`, or keep a private `ArmFailureKind` list. Guard: `tools/check-stage-exit-cause.ts`. → [details](docs/invariants/stage-exit-cause.md)
- **Scope stop record (HOK-3457/3545/3694/3691)** — Refusals write `.review-scope-stop.json`; `isScopeGuardFinding` alone decides the category. Guard: `tools/check-scope-stop-record.ts`, `tools/check-scope-finding-category.ts`. → [details](docs/invariants/scope-stop-record.md)
- **Merge labels (HOK-3181/3449)** — Only `setMergeLabel` changes `wm:ready`/`wm:blocked`; never write `wm:blocked` elsewhere. Guard: `tests/check-label-write-sites.test.sh`, `tools/check-merge-block-writers.ts`. → [details](docs/invariants/merge-labels.md)
- **Handoff gate (HOK-3450)** — Never compare a handoff state outside its module. Guard: `tools/check-handoff-state.ts`. → [details](docs/invariants/handoff-gate.md)
- **Queue-state vocabulary (HOK-3453)** — Never write a `queueState` literal outside `MERGE_QUEUE_STATES`; decide lane membership through `mergeLanePosition`. Guard: `tools/check-queue-state.ts`. → [details](docs/invariants/queue-state.md)
- **Head publication (HOK-3370)** — Never instruct an agent to push or open a PR, publish a task-branch head outside the seam, or compare evidence head SHAs raw. Guard: `tools/check-head-publication.ts`. → [details](docs/invariants/head-publication.md)
- **Challenge route (HOK-3156/3506)** — Pair writers assert through this check, never diff routes privately. Finalization reads the sealed choice. Guard: `tools/check-challenge-route.ts`, `tools/check-challenge-selection-site.ts`. → [details](docs/invariants/challenge-route.md)
- **Challenge arm state (HOK-3451)** — Use the declared predicate; write via `challenge_arms_set_state`. Guard: `tools/check-challenge-arm-state.ts`. → [details](docs/invariants/challenge-arm-state.md)
- **Session capabilities (HOK-3102)** — Producer sites use the shared capability predicate, not raw integration flags. Guard: `tools/check-session-capabilities.ts`. → [details](docs/invariants/session-capabilities.md)
- **Task progress / liveness (HOK-3101)** — Decision sites use the shared primitive, never private TTL checks. Guard: `tools/check-hook-ttl.ts`, `tools/check-agent-background-work.ts`. → [details](docs/invariants/task-progress.md)
- **Stage-agent teardown (HOK-3359)** — Never kill a task window or send teardown keystrokes outside `stage_agent_teardown`. Guard: `tools/check-stage-teardown.ts`. → [details](docs/invariants/stage-teardown.md)
- **Kill-session via terminal seam (HOK-3747)** — Never call `tmux kill-session` outside terminal-backend.sh. Use `wavemill_teardown_active_stages_for_quit` + `term_kill_session` at the three session-kill sites (quit, mill startup, launch cleanup). Guard: `tools/check-kill-session.ts`. → [details](docs/invariants/kill-session.md)
- **Stage-exit settle (HOK-3602)** — Settle every stage exit before publishing its head; only authorised readers run `git status --porcelain`. Guard: `tools/check-stage-exit-settle.ts`. → [details](docs/invariants/stage-exit-settle.md)
- **Ready remediation disposition (HOK-3322)** — Never infer "remediation in flight" from running + same head or pane activity; read the disposition. Guard: `tools/check-ready-remediation-disposition.ts`. → [details](docs/invariants/ready-remediation-disposition.md)
- **Stage-agent disposition (HOK-3386)** — Use `stage_agent_disposition` for in-flight decisions; no private progress filters. Guard: `tools/check-ready-remediation-disposition.ts`, `tools/check-stage-agent-exit.ts`. → [details](docs/invariants/stage-agent-disposition.md)
- **Attention (HOK-3423)** — Inbox, attention, retry exhaustion and `.needs-attention` decisions use the escalation module, reconciler and `attention.ts`, never raw hook state. Guard: `tools/check-attention.ts`. → [details](docs/invariants/attention.md)
- **Condition-keyed markers (HOK-3172, HOK-3452)** — Declare `--expires-on`; clears live in the reconciler; read eval-failure decisions via `eval_failure_decision_current`. Guard: `tools/check-condition-markers.ts`. → [details](docs/invariants/condition-markers.md)
- **Monitor hot pass (HOK-3206)** — New slow ready-path reads are tracked jobs; new per-task PR reads try the cache first. Guard: none (see `.wavemill/context/ready-stage.md`). → [details](docs/invariants/monitor-hot-pass.md)
- **In-flight touch set (HOK-3660)** — `computeInFlightTouchSet` alone decides which files a running task owns, in every phase. Guard: `tools/check-in-flight-touch-set.ts`. → [details](docs/invariants/in-flight-touch-set.md)
- **Stage launchability (HOK-3142)** — Every router-selected model passes this predicate; no routing path returns without `finalizeDecision`. Guard: `tools/check-stage-launchability.ts`. → [details](docs/invariants/stage-launchability.md)
- **Provider identity (HOK-3143)** — Never trust requested wire id as `executedModel`; stage results carry provider-reported id and source. Guard: `tools/check-provider-identity.ts`. → [details](docs/invariants/provider-identity.md)
- **Per-stage route record (HOK-3363)** — Never replace a decided stage model without appending an override; no private route-change flag or local coder ranking. Guard: `tools/check-stage-launchability.ts`. → [details](docs/invariants/route-override-record.md)
- **Stage executor (HOK-3511)** — `resolveStageExecutor` maps models to agents/providers; `writePersistedContract` / `phase_config_write_stages` write stage blocks; recovery re-derives the agent. Guard: `tools/check-stage-executor.ts`. → [details](docs/invariants/stage-executor.md)
- **Model identity (HOK-3321)** — Never compare a model-named identifier with `===`/`!==` in challenge code. Guard: `tools/check-model-equivalence.ts`. → [details](docs/invariants/model-equivalence.md)
- **Executed-model record (HOK-3369, HOK-3498)** — No second derivation site or hand-written fallback markers outside `stage-result.ts` / the resolver. Guard: `tools/check-executed-model-resolver.ts`. → [details](docs/invariants/executed-model-resolver.md)
- **Task identity (HOK-3113..HOK-3118)** — Use shared helpers; never parse/build `_c` or write issue-ID regexes inline. Guard: `tools/check-task-identity.ts`. → [details](docs/invariants/task-identity.md)
- **Workflow-state shape (HOK-3220)** — Narrow with `Pick<TaskRecord, ...>`; a new written field goes into the schema + `TaskRecord`. Guard: `tools/check-task-record-shape.ts`. → [details](docs/invariants/workflow-state-shape.md)
- **Side-effect ledger** — _Retired 2026-11; see `docs/mill-task-ledger-design.md`._
- **Incident replay fixtures (HOK-3231)** — A PR fixing a recorded incident includes its evidence as a replay fixture. Guard: prompt rule (`tools/prompts/coding-phase.md`, both review prompts). → [details](docs/invariants/incident-replay-fixtures.md)
- **Feature flags (HOK-3235)** — No new `WAVEMILL_*` flag without its doc row in the same PR. Guard: `tools/check-feature-flags.ts`. → [details](docs/invariants/feature-flags.md)
- **Behavioural tests (HOK-3237)** — Tests assert against *behaviour*, not against the source text of `shared/lib/**` or `tools/**`. Guard: `tools/check-source-text-assertions.ts`. → [details](docs/invariants/behavioural-tests.md)
- **Operator touch (HOK-3455)** — `classifyOperatorTouch` alone decides whether a person had to act. Guard: `tools/check-human-touch.ts`. → [details](docs/invariants/operator-touch.md)
- **Settled attempt (HOK-3373)** — Never write `workflow-state.json` around the seam, Linear state outside the renderer, or `git -C` / `mkdir -p` a task path outside the resolver. Guard: `tools/check-settled-attempt.ts`. → [details](docs/invariants/settled-attempt.md)
- **Task recovery (HOK-3277)** — Decisions and claims go through `task-recovery-controller.ts`. Guard: `tools/check-task-recovery-ownership.ts`. → [details](docs/invariants/task-recovery-ownership.md)
- **Live-state invariants (HOK-3229)** — New structural invariants belong in this evaluator, never a private detector. Guard: none (evaluator rule). → [details](docs/invariants/state-invariants.md)
- **Task evidence (HOK-3475)** — Archive transcripts and Ready results via the inventory. Guard: `tools/check-task-evidence.ts`. → [details](docs/invariants/task-evidence.md)
- **Mill-owned paths (HOK-3503)** — Declare worktree outputs once; unknown paths stay dirty. Guard: `tools/check-mill-owned-paths.ts`. → [details](docs/invariants/mill-owned-paths.md)
- **Terminal release (HOK-3636, HOK-3680)** — `decideTerminalTask` releases; physical step classifies once and hands back on evidence drift. Guard: `tools/check-terminal-release-decision.ts`. → [rule](docs/invariants/terminal-release-decision.md)
- **Session ownership and cost (HOK-3077/3635)** — `recordLaunch`/`session_ownership_append` record costs; session-adapters writes files/windows. Guard: `tools/check-cost-ownership.ts`, `tools/check-session-ownership.ts`. → [details](docs/invariants/session-ownership-cost.md)
- **Inputs before approval (HOK-3253)** — Never write planning `awaiting_user` without passing this gate. Guard: journey only. → [details](docs/invariants/inputs-before-approval.md)
- **One task-packet producer (HOK-3655)** — The controller prepares the packet and post-expansion route; planner prompts only read them. Guard: `tools/check-one-task-packet-producer.ts`. → [details](docs/invariants/one-task-packet-producer.md)
- **Native loop budget** — Native coding uses the shared loop budget; whole tool batches admit before dispatch; task spend via `resolveTaskSpendRemainder` (HOK-3492). Guard: `tools/check-stage-exit-identity.ts`. → [details](docs/invariants/native-loop-budget.md)
- **Native harness deadlines (HOK-3382)** — No private harness-time deadline on a native stage. Guard: `tools/check-native-harness-deadlines.ts`. → [details](docs/invariants/native-harness-deadlines.md)
- **Output reservation (HOK-3448)** — `AdapterLimits.reservedOutputTokens` is preflight context space, not the invocation cap `AdapterInvokeOptions.maxOutputTokens`. Guard: `tools/check-output-reservation.ts`. → [details](docs/invariants/output-reservation.md)
- **Model input (HOK-3493)** — Fetch diffs via `fetchPrDiff`; use `buildBudgetedChangeInput` for prompts. Guard: `tools/check-model-input.ts`. → [details](docs/invariants/model-input.md)
- **Review result (HOK-3448)** — `claude-cli-output.ts` is the only interpreter of Claude CLI stdout; `review-engine.ts` never decides review completion from text shape. Guard: `tools/check-review-report-boundary.ts`. → [details](docs/invariants/review-result.md)
- **Claude credentials (HOK-3769)** — CLI call via `claudeCliEnv()` is the credential check; no preflight/private read; missing login is terminal. Guard: `tools/check-claude-credentials.ts`. → [details](docs/invariants/claude-credentials.md)
- **Review verdict source (HOK-3604, HOK-3690)** — The newest tool iteration at the review head owns verdict, blockers and completion. Guard: `tools/check-review-verdict-source.ts`. → [details](docs/invariants/review-verdict-source.md)
- **Review launch decision (HOK-3679)** — All review launches go through `launch_review_at_head`; a head with a tool verdict or a live reviewer never gets another. Guard: `tools/check-review-launch-decision.ts`. → [details](docs/invariants/review-launch-decision.md)
- **Review-failure dispatch (HOK-3695)** — Failed review dispatch goes through one unified path, with or without a PR. Guard: `tools/check-review-failure-dispatch.ts`. → [details](docs/invariants/review-failure-dispatch.md)
- **Release Readiness grammar (HOK-3499)** — `extractReleaseReadiness` in `task-packet-utils.ts` is the only parser; a missing field is reported, never defaulted. Guard: `tools/check-release-readiness-grammar.ts`. → [details](docs/invariants/release-readiness-grammar.md)
- **Completion gate (HOK-3514)** — Write `.coding-complete` only via the gate; the intended-file tracker decides dirty paths. Guard: `tools/check-completion-gate.ts`. → [details](docs/invariants/completion-gate.md)
- **Post-refusal phase (HOK-3601)** — Refusal persists through coding; a new coding head restores review. Guard: `tools/check-post-refusal-phase.ts`. → [details](docs/invariants/post-refusal-phase.md)
- **NativePatch (HOK-3500)** — Schema validates; never hand-parse. Guard: `tools/check-native-patch-fields.ts`. → [details](docs/invariants/native-patch-fields.md)
- **Model transport (HOK-3460)** — Model CLI transport stays in `shared/lib/model-adapters/`. Guard: `tools/check-model-transport.ts`. → [details](docs/invariants/model-transport.md)
- **Mill-code currency (HOK-3749)** — `wavemill_record_mill_code_sha` writes `millCodeSha` once per run; only I11 in `state-invariants.ts` compares the install against its base. Guard: `tools/check-mill-code-currency.ts`. → [details](docs/invariants/mill-code-currency.md)
- **Allowlist row grammar (HOK-3691)** — `parseGuardAllowlist`/`classifyAllowlistEdit` own rows. Guard: `tools/check-allowlist-row-grammar.ts`. → [details](docs/invariants/allowlist-row-grammar.md)
- **File-list parser (HOK-3782)** — `extractPredictedFiles` (`task-packet-utils.ts`) alone reads declared file lists. Guard: `tools/check-file-list-parser.ts`. → [details](docs/invariants/file-list-parser.md)
- **Launchable-issue predicate (HOK-3717)** — `isLaunchableIssue` (`workflow-classifier.ts`) alone decides if a Linear issue is launchable. Guard: `tools/check-launchable-issue.ts`. → [details](docs/invariants/launchable-issue.md)
- **Related-test budget (HOK-3687)** — `select-core.ts` alone bounds the local plan by `maxLocalCiSeconds`; runners never filter by reason. Guard: `tools/check-related-test-selector.ts`. → [details](docs/invariants/related-test-selector.md)
- **Ts-launcher (HOK-3692)** — One TS launcher. Guard: `tools/check-ts-launcher.ts`. → [details](docs/invariants/ts-launcher.md)
- **PR write path (HOK-3771)** — PR title/body writes use `updatePullRequest`/`tools/update-pr.ts`, never `gh pr edit`. Guard: `tools/check-pr-write-path.ts`. → [details](docs/invariants/pr-write-path.md)
- **Operator-command executor (HOK-3768)** — One executor per pass; `process_new_monitor_commands` before free-slots check (re-review/advance execute immediately), `process_deferred_monitor_commands` in Phase C (select/enter retry with context). Guard: `tools/check-operator-command-executor.ts`. → [details](docs/invariants/operator-command-executor.md)
- **Monitor stop contract (HOK-3774)** — INT/TERM traps must exit; the supervisor bounds the wait. Guard: `tools/check-monitor-stop-contract.ts`. → [details](docs/invariants/monitor-stop-contract.md)
- **Agent start precondition (HOK-3745)** — `sessionOpenedAt`/`agent-not-started` (never a new `INTERACTIVE_PROMPT_SIGNATURES` entry) decides whether a launch started; `agent-adapters.sh`'s two seam functions are the only Claude trust/onboarding or Codex `trust_level` writers. Guard: `tools/check-agent-start-precondition.ts`. → [details](docs/invariants/agent-start-precondition.md)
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
Hand-run and recovery tools: see `docs/operator-tools.md` (what each does, whether it writes) before writing a one-off script. `tools/check-operator-tools.ts` (preflight) fails on an unreferenced or `--help`-failing tool; self-parsing tools call `exitOnHelp` (`shared/lib/tool-runner.ts`) first.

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

`wavemill native-agent certify --provider <provider> --model <model> --phase <phase>` certifies one model; `--all --phase workflow` the full matrix. Canary refresh, auto-remediation and the `WAVEMILL_SKIP_CERTIFICATION_*` overrides are detailed in `docs/native-certification-contract.md`.

## Test Discovery

A test runs because it exists. There is no list to edit (HOK-3466); `shared/lib/test-discovery.ts` decides the suite from the file itself:

| File | Suite |
|------|-------|
| `*.test.ts` / `*.test.js` anywhere | `unit` (`node --test`, `tests/run-unit-tests.sh`) |
| `tests/**/*.test.sh` | `shell` (`tests/run-shell-suite.sh`) |
| Any `.sh` file, or an extensionless script whose first line is a bash shebang or `# shellcheck shell=bash` | syntax-checked by `tests/check-shell.sh` |

A file overrides the default with a marker: `// wavemill-test-suite: custom` (`tests/run-custom-tests.sh`), or `# wavemill-test-suite: lifecycle | standalone | none` to skip sharded runners. An unknown suite name fails discovery; `node tools/discover-tests.ts --suite <shell|unit|custom>` prints one.

All three suites delegate to sharding runners:

```bash
bash tests/run-shell-suite.sh              # all shell tests
bash tests/run-shell-suite.sh --shard 2/3  # CI shard 2 of 3
bash tests/run-unit-tests.sh               # all unit tests
bash tests/run-unit-tests.sh --shard 2/7   # CI shard 2 of 7
bash tests/run-unit-tests.sh --list        # print selection without running
bash tests/run-custom-tests.sh --shard 2/3 # custom harness CI shard 2 of 3
```

Shards use **deterministic weighted partitioning**: `tools/partition-tests.ts` (LPT over `shared/lib/test-partitioner.ts`) balances per-test medians from `tests/ci-test-weights.json`; new tests get the `defaultMs` weight. `tools/check-shard-balance.ts` enforces exactly-once assignment and the 130%-of-median rule; refresh via `npx tsx tools/ci-test-timings.ts collect` from CI artifacts (`docs/ci-test-timings.md`).

**CI job layout** (`.github/workflows/ci.yml`): `preflight`, `shell`/`unit`/`custom` (weighted shards), `smoke`, `certification` run in parallel; `shell-and-unit` aggregates into required check **"Shell and Unit Tests"** — don't rename without updating branch protection. Shard jobs upload `timing-*` artifacts for weights.

- **Golden journeys and shared fakes (HOK-3226/3770)** — Only `tests/fakes/lib.sh` starts a test tmux server, `set -m` launch, or `tests/fakes/bin/*`; only `fakes_teardown_world` kills a world. Guard: `tools/check-test-world-lifetime.ts`. → [details](docs/invariants/golden-journeys.md)

- **Tracked-repo-path writes in tests (HOK-3157)** — Tests write only to injected `mkdtemp` directories; a killed run leaves no tracked file modified. Guard: `tools/check-test-tracked-writes.ts`, `tests/lib/tracked-tree-guard.sh`. → [details](docs/invariants/test-tracked-writes.md)

- **Schema-validated test fixtures (HOK-3223)** — Tests seed state via schema builders (`buildTask`/`buildWorkflowState`, `fixture_*`), never hand-written `tasks: { ... }` literals. Guard: `tools/check-test-task-literals.ts`. → [details](docs/invariants/test-state-fixtures.md)

## Prompt Locations

Use [docs/prompt-locations.md](docs/prompt-locations.md) as the canonical registry for agent instruction locations that must be updated together.

## Hook-Based Status Tracking

Wavemill tracks agent lifecycle through a JSON status file contract at `/tmp/wavemill-${SESSION}-${ISSUE}.hook`. See [docs/hook-status-tracking.md](docs/hook-status-tracking.md).

## State Mutation

- **State locks (HOK-3403)** — All state lock ownership and reclaim decisions go through `shared/lib/state-lock.{ts,sh}` and `process-identity.{ts,sh}`. Guard: `tools/check-state-lock.ts`. → [details](docs/invariants/state-lock.md)

- **State mutation** — JSON read-modify-write updates use `state_mutate` / `mutateJsonState` (`mutateWorkflowState` for `workflow-state.json`), never a raw write. Guard: write-seam validation (`tools/validate-task-record-write.ts`, HOK-3222). → [details](docs/invariants/state-mutation.md)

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

- **Current incident disposition** — `reconcileIncidentForFiling` gates filing; `fleet-incident-correlation.ts` (HOK-3509) groups by `(endpoint, faultClass)`. Guard: `tools/check-incident-currentness.ts`. → [details](docs/invariants/incident-currentness.md)
