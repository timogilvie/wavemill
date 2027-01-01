---
title: Claude credentials
rule: "CLI call via `claudeCliEnv()` is the credential check; no preflight/private read; missing login is terminal."
guard: tools/check-claude-credentials.ts
group: ops
---
# One Claude credential fact for stage tools (HOK-3769)

## Rule

**Whether a stage tool can make a headless Claude call is answered by the
real call, spawned through the transport adapter (`claudeCliEnv()` in
`shared/lib/model-adapters/claude-cli-adapter.ts`).** No stage path runs a
live-API preflight first, and no code reads `CLAUDE_CODE_OAUTH_TOKEN` or the
stored login (`~/.claude/.credentials.json`) to decide it privately.

When the real call finds no credentials, the CLI's own text ("Not logged in ·
Please run /login") is classified `auth` by the shared CLI classifier, the
review records the typed `review-cli-auth-failure` category, and the failure
policy aliases it to the terminal `claude-auth-environment-error`. The monitor
escalates once with "authenticate Claude as the mill user"; it spends no
review-infra relaunches.

## Why

Incident 2026-12-22 (cloud host): three tasks sat in review for 1-13 h. The
reviewer's `review-changes.ts` failed its `ensureClaudeAvailable` preflight
("Auth working: No") because the agent's Bash tool environment has no
`CLAUDE_CODE_OAUTH_TOKEN`, while the mill process, which does, would have
passed. The preflight's message dropped the CLI's own text ("Command
failed"), the catch recorded an untyped `review-infra` category, and the
monitor labelled it `review-infra-unknown`, retried twice and parked.

Credential sources by process are documented in `docs/cloud-host.md` step 2.

## Guard

`tools/check-claude-credentials.ts` (in `tools/preflight-guards.txt`) fails on:

- `live-api-preflight`: `ensureClaudeAvailable`, `ensureCodexAvailable`,
  `checkClaudeAvailability`, `checkCodexAvailability` or
  `claudeCliAvailabilityCommand` outside `shared/lib/llm-cli.ts`, the adapter
  and the operator's hand-run `tools/check-review-setup.ts`;
- `private-credential-read`: `CLAUDE_CODE_OAUTH_TOKEN` or
  `.claude/.credentials.json` in TypeScript or shell.

Suppress one justified line with `// allow-claude-credentials: <reason>`
(`#` in shell).
