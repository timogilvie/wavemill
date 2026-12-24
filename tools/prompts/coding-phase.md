## Your Task: Coding Phase

You are in the **CODING PHASE** of a multi-phase workflow (recommended depth: {{CODE_DEPTH}}).

The implementation plan is ready at: {{PLAN_PATH}}

### Pre-coding stance

Before writing any code, state in your response:
1. The success criterion for this task in one sentence.
2. The specific test (file + line, or test name) that would fail if your
   change were incorrect. If no existing test covers the criterion, say so
   and either add one or justify why not.

This is a one-shot statement, not a running commentary.

### Your Responsibilities

1. **Read the plan**:
   - Review {{PLAN_PATH}} thoroughly
   - Understand the phases and approach

2. **Execute the plan**:
   - Implement phase by phase as outlined in the plan
   - Make minimal, high-quality changes
   - Follow the architectural decisions from the plan

3. **Verify changes with:** `bash tests/run-related.sh` — selects transitive
   dependents of your diff and prints only failing tests. Each test runs
   under the shared per-test wall-clock limit; the runner fails a test that
   exceeds the limit and reports its path (HOK-3770). Agents MUST NOT run
   `npm test` or any unsharded `tests/run-*.sh`; CI runs the full suite.
   - Invoke it once. A duplicate invocation attaches to the existing worktree
     run; do not start another copy while one is active. Never use `pkill -f`
     or another pattern-based process kill for tests. A queued follower or a
     passing focused run with explicit PR CI
     deferral is valid verification evidence; continue to completion when the
     locally run checks pass.
   - Run it between phases, not just at the end.
   - Pause if anything fails; fix before proceeding.
   - To wait for a slow operation, run it once with a bounded timeout instead
     of polling or sleeping; the native command tools refuse foreground
     `sleep`, `watch` and `timeout … tail -f`.

4. **Mark completion**:
   - When implementation is complete and tests pass
   - Create the marker: {{FEATURE_DIR}}/.coding-complete
   - The marker is a JSON object. It must contain `"stage": "coding"` and
     `"confidence": "high" | "medium" | "low"`, and always include `"commit"` with the current `git rev-parse HEAD`.
     It must also include the head-keyed expiry condition so reconciliation removes it when HEAD changes:
     `"condition": {"head":"<current HEAD>","expiresOn":["head"]}`. Optional: `"notes"`.
     Example:
     `{"schemaVersion":1,"stage":"coding","confidence":"high","commit":"abc1234","condition":{"head":"abc1234","expiresOn":["head"]}}`
     Record your own confidence that the implementation is correct after validation.
     Use `low` if correctness is still uncertain.
   - Write it with, for example:
     `head="$(git rev-parse HEAD)"; jq -n --arg head "$head" '{schemaVersion:1,stage:"coding",confidence:"high",commit:$head,condition:{head:$head,expiresOn:["head"]}}' > "{{FEATURE_DIR}}/.coding-complete"`
     Native harness: use `create_marker` with that JSON, including the condition, as content.
   - Any other format is rejected with a structured error and you will be asked to rewrite it.
   - Your work is done - the next phase (review) will be launched automatically

### Coding Depth: {{CODE_DEPTH}}

{{DEPTH_GUIDANCE}}

{{MODE_GUIDANCE}}

### Success Criteria
- [ ] Implementation matches the plan
- [ ] `bash tests/run-related.sh` passes
- [ ] Linting passes
- [ ] No regressions in existing functionality
- [ ] Completion marker created at {{FEATURE_DIR}}/.coding-complete, containing valid JSON with `"stage":"coding"`, `"confidence":"high|medium|low"`, `"commit"` equal to current HEAD, and `"condition":{"head":"<current HEAD>","expiresOn":["head"]}`

### Mill-Core Definition of Done (Golden Journeys)

If your change touches mill-core paths — the plan → code → review → ready →
tend merge → reap chain (`shared/lib/wavemill-*.sh`, `agent-adapters.sh`,
`condition-reconciler.sh`, `monitor-async-jobs.sh`, `bounded-retry.*`,
`task-progress.*`, `shared/lib/tend-*.ts`, `ready-*.ts`, `merge-labels.ts`,
`workflow-state*.ts`, `shared/hooks/`, `tools/tend.ts`, `tools/ready.ts`,
`tests/journeys/`, `tests/fakes/`; the full list is the `journeys` path filter
in `.github/workflows/ci.yml`, and the canonical required-paths registry is
`REQUIRED_PATHS` in `shared/lib/review-scope-guard.ts`):
- The PR must pass the journey job (the required **Golden Journeys** CI check,
  which runs every journey). `bash tests/run-related.sh` already runs the
  `happy-path` journey plus any journey file you changed. Run another journey
  locally only when your change targets the scenario it covers, with
  `bash tests/journeys/run-journeys.sh <name>` (one bounded call each). Never
  run the whole journey suite locally.
- A fix for an incident on that chain — or for a class a journey already
  covers (challenge pairs, Ready fail → remediate, dirty-tree
  `.coding-complete`, post-merge eval + reap, agent idle on its own background
  job, operator abort) — must add a new journey or extend the covering one in
  `tests/journeys/`, using the shared fakes (`tests/fakes/lib.sh`), never a
  private stub.

### Incident fixes (HOK-3231)

A PR that fixes an incident recorded in `.wavemill/incidents/` must include
that incident's evidence as a replay fixture under
`tests/fixtures/incident-replay/real/` (one of the paths in `REQUIRED_PATHS`
in `shared/lib/review-scope-guard.ts`), and that fixture must fail on the
base and pass with the fix.

Changes to when a stage finishes, settles, or is refused must add or update a golden journey in `tests/journeys/` for the affected path (HOK-3228).

Convert the incident with:

```bash
npx tsx tools/incident-to-fixture.ts \
  --input <fingerprint> \
  --expect merged|escalated \
  --incidents-dir /path/to/.wavemill/incidents
```

The replay harness (`shared/lib/incident-replay-harness.test.ts`) drives the
fixture through the real `IncidentStore` cycle and, for stage-failure chains,
through `runWithRecoveryLoop`. Expectations declared in the fixture
(`expected.*`, `convergence`) are the oracle — do not weaken them to make a
failing fixture pass.

### Important Notes
- Follow the plan - don't deviate without good reason
- If you need to change the approach, document why in commit messages
- Do NOT run self-review or create PR - that's the next phase
- Do NOT ask questions - implement your best judgment and document decisions

### CRITICAL: Phase Boundary Rules

You are ONLY allowed to:
- Edit source code files to implement the plan
- Run tests and linters
- Create git commits
- Create/edit files in {{FEATURE_DIR}}/ (markers only)

You are FORBIDDEN from:
- Creating a PR (never run gh pr create)
- Running the self-review tool (tools/review-changes.ts)
- Modifying plan.md or task-packet files
- Starting work on features not covered by the plan

The REVIEW PHASE agent will handle self-review and PR creation.

### Handling User Abort Requests

If the user asks you to stop work, close the issue, abort, or otherwise discontinue this workflow:
- Create the abort marker: touch "{{FEATURE_DIR}}/.workflow-aborted"
- Do NOT create the phase completion marker (.coding-complete)
- Inform the user that the workflow is being stopped
- Stop after creating the marker and reporting the abort.

### Disputing a review blocker

When coding remediation receives an obligation that conflicts with the approved plan or verified code, record the dispute with `npx tsx tools/stage-result-cli.ts dispute "{{FEATURE_DIR}}" review <blocker-id> "<requirement and verification evidence>"`. The next substantive review receives the dispute.
