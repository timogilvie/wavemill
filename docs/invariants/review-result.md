---
title: Review result
rule: "The contract JSON parsed by `parseNativeReviewResponse` is the only review report; Claude review calls deny `ReportFindings`, and `claude-cli-output.ts` reads only the result envelope."
guard: tools/check-review-report-boundary.ts
group: review
---

# Review result

**One review report (HOK-3448, HOK-3800).** The reviewer's final message carries the contract JSON (`verdict`, `codeReviewFindings`, `blocker` / `warning` severities), and `parseNativeReviewResponse` in `review-engine.ts` is the only reader of it. Claude, Codex and native reviews share that one channel.

- **No second channel.** The Claude CLI's built-in `ReportFindings` tool has a schema the CLI vendor owns (`important` / `pre_existing` / `nit`), which no contract severity satisfies. Every Claude review call passes `cliFlags: [...CLAUDE_REVIEW_CLI_FLAGS]` (`--disallowedTools ReportFindings`), so the reviewer is never offered the tool, and no module reads a tool call as a report.
- **One stdout interpreter.** `model-adapters/claude-cli-output.ts` is the only interpreter of Claude CLI stdout. It reads the result envelope — text, `is_error`, session binding, executed model, usage and cost — and never a `tool_use` or `tool_result` block.
- **Unparseable output.** Output that `parseNativeReviewResponse` cannot read gets the single strict retry in `runReviewWithRetry`, then bounded review recovery (HOK-3169). Its `review-malformed-response` category is a `model-fault`: the only report reader is the reviewer's own output.
- **Recorded tool list.** `tests/fixtures/claude-cli/cli-built-in-tools.json` is a recorded copy of the real CLI's built-in tools, with and without the deny flag. `claude-cli-output.test.ts` checks the denied name against it, so a renamed or added reporting tool is noticed; re-record it when the CLI changes.

Enforced by `tools/check-review-report-boundary.ts`: it fails on any reader of a review tool report (the deleted `structuredReport` / `toolReport` family, or a `tool_use` / `tool_result` scan in `model-adapters/` or `review-engine.ts`), on the `ReportFindings` name outside `claude-cli-output.ts`, and on a `callLLM` call or `cliFlags` in `review-engine.ts` without `CLAUDE_REVIEW_CLI_FLAGS`.
