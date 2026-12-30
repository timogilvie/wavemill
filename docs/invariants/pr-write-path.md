---
title: PR write path
rule: "PR title/body writes use `updatePullRequest`/`tools/update-pr.ts`, never `gh pr edit`."
guard: tools/check-pr-write-path.ts
group: ops
---

# PR write path

PR title and body writes use the REST API (`gh api --method PATCH repos/{repo}/pulls/{n}`) exclusively via `updatePullRequest()` (shared/lib/github.ts) or its CLI wrapper `tools/update-pr.ts`, never the deprecated `gh pr edit` command. The HOK-2026-12-22 incident failed all Ready attempts on a host with gh 2.45.0 because `gh pr edit` unconditionally touches a deprecated GraphQL field (`projectCards`) that was removed in later gh versions. Labels were migrated off `gh pr edit` to the REST API in PR #311 (`addLabelsToPullRequest`); this consolidates the remaining write path (body/title) using the same REST pattern. **Never use `gh pr edit` to write PR metadata** (`shared/lib/github.ts`, `shared/lib/wavemill-monitor.sh`, `shared/lib/agent-adapters.sh`). Enforced by `tools/check-pr-write-path.ts` (`tools/pr-write-path-allowlist.txt`, `// allow-pr-write-path: <reason>` for justified exceptions such as help text that documents the avoided command).
