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

> **Invariant index** — generated from `docs/invariants/*.md` at stage launch.
> To regenerate: `npx tsx tools/generate-invariant-index.ts`
> Source: `.wavemill/context/invariant-index.md`

@.wavemill/context/invariant-index.md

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
