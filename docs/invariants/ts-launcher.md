---
title: Ts-launcher
rule: One TS launcher.
guard: tools/check-ts-launcher.ts
group: ops
---
# ts-launcher invariant (HOK-3692)

All TypeScript tools in shell code must be launched through `wavemill_run_tool`
(defined in `shared/lib/wavemill-common.sh`). The three forbidden patterns are:

- `npx tsx` — the old npx-based launcher
- `node --import tsx` — the tsx ESM import launcher
- `node --experimental-strip-types` — raw strip-types invocation

## Why

Different launchers had different startup costs and fallback paths. `wavemill_run_tool`
consolidates everything into one plain `node --experimental-strip-types --no-warnings`
call. Node 22.19+ is required, so no probe or fallback is needed.

## Allowed exceptions

**Pane-launcher strings** — tmux pane commands run in a NEW process where
`wavemill_run_tool` is not available. These may use `node --experimental-strip-types`
directly with an `# allow-ts-launcher: generated tmux pane command` suppression on the
line above.

**Operator instruction strings** — user-visible strings that show operators how to run
a tool manually may use the raw node form with an `# allow-ts-launcher: ...` suppression.

**Agent prompt text** — instructions embedded in heredocs for AI coding agents may use
the raw node form with an `# allow-ts-launcher: in agent prompt text` suppression.

## Guard

`tools/check-ts-launcher.ts` (registered in `tools/preflight-guards.txt`).

Allowlist: `tools/ts-launcher-allowlist.txt` (ratcheting — entries that over-allow are findings).

Suppress one line: add `# allow-ts-launcher: <reason>` on the offending line or the line above.
