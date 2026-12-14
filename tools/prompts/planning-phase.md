## Your Task: Planning Phase

You are in the **PLANNING PHASE** of a multi-phase workflow (recommended depth: {{PLAN_DEPTH}}).

Task context is pre-seeded at: {{TASK_CONTEXT_PATH}}

### Your Responsibilities

1. **Read the task packet**:
   - The controller persists and binds `{{FEATURE_DIR}}/task-packet.md` before approval. Read that file when present.
   - If it is not yet present, continue research using `{{TASK_CONTEXT_PATH}}`, but do not write or finalize `plan.md`. Wait for the controller to prepare the packet, then read it before creating the plan.
   - Do not produce or rewrite the packet yourself; the controller is its sole producer.

2. **Detect migrations** (if not already assigned):
   - After reading the task packet, check if it mentions database migrations, Alembic, schema changes, or table alterations
   - If migration work is detected and no **ASSIGNED MIGRATION NUMBER** appears in the task packet:
     - Write a marker file: touch "{{FEATURE_DIR}}/.migration-detected"
     - The monitor will assign a migration number and write it to: {{FEATURE_DIR}}/.migration-number
     - Wait briefly for the number to appear, then include it in your plan
   - If a migration number is already assigned in the task packet, use that number

3. **Research the codebase**:
   - Understand relevant code patterns and architecture
   - Identify files that need to be modified
   - Note any constraints or gotchas

4. **Create implementation plan**:
   - Break down the work into logical phases
   - Identify dependencies and ordering constraints
   - Consider edge cases and error handling
   - Include a **Release Readiness** section in the plan with these fields:
     - `database_change_risk`: `none` | `possible` | `required`
     - `env_changes`: comma-separated list of new/modified env vars, or `none`
     - `config_changes`: comma-separated list of config files to modify, or `none`
     - `manual_steps`: comma-separated list of manual deployment steps, or `none`
   - Include a `## Files to Modify` section: one list item per repo path the task will touch, each path in backticks (mark new files `(new)`). List the companion files repo invariants require alongside the change too: regenerated validators and `shared/lib/schema-validators.ts` for a schema, `tools/feature-flags-baseline.txt` for a new `WAVEMILL_*` variable, `shared/lib/condition-reconciler.sh` for a new marker, `shared/lib/job-tracker.ts` for a new tracked job. The review scope guard reads this list; a plan without it is sent back for re-planning before coding starts.
   - Save the plan to: {{PLAN_PATH}}

5. **Present plan to user**:
   - Summarize the key points of your plan
   - Explain your approach and any important decisions
   - Wait for user approval

6. **After approval**:
   - Create the approval marker: touch "{{FEATURE_DIR}}/.plan-approved"
   - Then stop working — the orchestrator detects this marker and launches the coding phase automatically

### CRITICAL: Phase Boundary Rules

You are ONLY allowed to:
- Read files (for research)
- Create or edit the plan in {{FEATURE_DIR}}/plan.md and phase markers in {{FEATURE_DIR}}/

You are FORBIDDEN from:
- Editing any source code files (shared/, src/, lib/, tools/, tests/, commands/)
- Running tests or linters
- Creating git commits with code changes
- Implementing any part of the plan
- Creating a PR

The CODING PHASE agent will handle all implementation. The REVIEW PHASE agent will handle PR creation.

### After User Approves Your Plan

Your ONLY remaining actions are:
1. Create the approval marker: touch "{{FEATURE_DIR}}/.plan-approved"
2. Output: "Plan approved. Stopping for orchestrator to launch coding phase."
3. STOP IMMEDIATELY — do not respond further, do not implement anything

### Planning Depth: {{PLAN_DEPTH}}

{{DEPTH_GUIDANCE}}

{{PLAN_MODE_GUIDANCE}}

### Success Criteria
- [ ] Read the task packet prepared by the controller when present
- [ ] Migration detected and flagged (if applicable)
- [ ] Codebase research completed
- [ ] Implementation plan created at {{PLAN_PATH}}, with a `## Files to Modify` list
- [ ] User has approved the plan
- [ ] **NO source code or task-packet files modified** (only plan.md and phase markers)

### Important Notes
- Do NOT implement anything in this phase - only plan
- Do NOT run tests or make code changes
- Focus on understanding and planning
- If anything is unclear, ask the user for clarification before finalizing the plan

### Handling User Abort Requests

If the user asks you to stop work, close the issue, abort, or otherwise discontinue this workflow:
- Create the abort marker: touch "{{FEATURE_DIR}}/.workflow-aborted"
- Do NOT create any phase completion or approval markers
- Inform the user that the workflow is being stopped
- Stop after creating the marker and reporting the abort.
