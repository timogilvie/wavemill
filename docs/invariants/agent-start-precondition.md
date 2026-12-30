---
title: Agent start precondition
rule: "`sessionOpenedAt`/`agent-not-started` decides whether a launch started; `agent-adapters.sh`'s two seam functions are the only Claude trust/onboarding or Codex `trust_level` writers."
guard: tools/check-agent-start-precondition.ts
group: launch
---
# Agent start precondition (HOK-3745)

**Rule.** Two questions, each answered in exactly one place:

- *"Is the launched agent blocked before it ever started, or just mid-turn
  and slow?"* — `deriveTaskProgress` in `shared/lib/task-progress.ts` derives
  `sessionOpenedAt`: the earliest admitted agent-authored evidence (hook
  record, native session stream, owned-session transcript) at or after
  launch. When the existing stall clock fires with `sessionOpenedAt === null`
  and `agentExited === null`, it synthesizes the generic `BlockingPrompt`
  `{ id: 'agent-not-started', agent: 'generic' }` — never a new pane-text
  signature. `INTERACTIVE_PROMPT_SIGNATURES` keeps exactly one entry,
  `codex_model_retirement`, whose outcome differs (a Hokusai reroute,
  HOK-3517).
- *"Is this harness ready to start unattended in this worktree?"* —
  `shared/lib/agent-adapters.sh`'s two start-precondition functions, each
  called once per launch builder (`agent_launch_autonomous`,
  `agent_launch_interactive`), for every branch of that harness:
  `agent_claude_start_precondition_snippet` (Claude: onboarding + trust for
  cwd and the git common root) and `agent_codex_start_precondition_flags`
  (Codex: `-c 'projects."<path>".trust_level="trusted"'` for cwd and the git
  common root, plus `--dangerously-bypass-approvals-and-sandbox` and, when
  the installed CLI supports it, `--no-daemon`).

**Never:**

- add an entry to `INTERACTIVE_PROMPT_SIGNATURES` other than
  `codex_model_retirement`; an unrecognized pre-session prompt is caught by
  `sessionOpenedAt` once the stall clock fires, not by cataloging its text;
- write `~/.claude.json`'s `hasTrustDialogAccepted`, `hasCompletedProjectOnboarding`,
  `hasCompletedOnboarding` or `customApiKeyResponses` fields outside
  `agent_claude_start_precondition_snippet`;
- construct a Codex `trust_level` directive, or re-add
  `--dangerously-bypass-approvals-and-sandbox` / `--no-daemon` as a private
  flag literal, outside `agent_codex_start_precondition_flags`;
- let the stall clock, pane text, or `agent_verify_launch` decide "never
  started" on their own — they feed `sessionOpenedAt`'s inputs or confirm the
  launcher dispatched, never the started/blocked fact itself.

**Why.** Incident 2026-12-18 (HOK-3442): a Codex coder stopped at an
unrecognized "Folder access … Trust this folder?" screen. Both launch
attempts show a `pending:` session-ownership row with no `resolution` row —
Codex never opened a session — yet each was read as `agent-stalled`, retried,
and attributed as a model-path failure (`coding-exited-without-result`,
unattributed). ~60 minutes and 2 of 3 retries were lost before an operator
noticed the pane by hand. Trust/onboarding had already been patched four
times for one harness at a time (`pretrust_directory`, a `launch_task`
duplicate, the DeepSeek isolated-HOME seed, four pane-text signatures) with
no precondition for Codex at all. One structural fact — "has any
agent-authored evidence landed since launch?" — replaces every one of those
patches and generalizes to the next unknown prompt instead of needing its own
signature.

**Guard.** `tools/check-agent-start-precondition.ts` (spec:
`shared/lib/agent-start-precondition-guard.ts`), in `test:preflight`.
Allowlist: `tools/agent-start-precondition-allowlist.txt` (ratcheting).
Suppress one line with `// allow-agent-start-precondition: <reason>` (`#` in
shell). Two structural checks: a trust/onboarding or `trust_level` write in
`agent-adapters.sh` outside the two named functions, and any
`INTERACTIVE_PROMPT_SIGNATURES` `id:` literal other than
`codex_model_retirement`.

**Replay.** `tests/fixtures/incident-replay/real/hok3745-agent-not-started/`
replays the incident shape: a coding launch with a `pending:`
session-ownership row and no resolution past `stallMinutes` gives
`blockingPrompt.id = agent-not-started`, one `stage-blocking-prompt`
escalation, no failed stage result and no relaunch; after a resolution row
lands, the stage is in flight again.

**Owners.** Fact: `shared/lib/task-progress.ts` (`deriveTaskProgress`,
`sessionOpenedAt`). Seam: `shared/lib/agent-adapters.sh`
(`agent_claude_start_precondition_snippet`,
`agent_codex_start_precondition_flags`). See also
`docs/invariants/task-progress.md`, `docs/invariants/stage-agent-disposition.md`,
`docs/invariants/failure-policy.md`.
