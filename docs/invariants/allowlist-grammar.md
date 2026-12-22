# Allowlist Grammar Invariant (HOK-3691)

## Rule

`parseGuardAllowlist` in `tools/lib/source-guard.ts` is the only parser for
guard allowlist rows. Consumers classify changes with
`classifyAllowlistEdit`; they must not maintain a private path/count parser.
An allowlist companion is admitted only when every changed row is removed or
lowered and each target is already in the task diff.

## Rationale

HOK-3636 showed that the source guard requires removing a stale row when a
file's last finding disappears, while review scope refused that same deletion.
HOK-3457, HOK-3545, and HOK-3632 successively improved scope-stop routing and
count lowering, but each left duplicated row semantics behind. HOK-3691
centralizes parsing and makes every ratchet shrink a required companion,
including whole-file exemptions and allowlists under `tests/`.

## Guard

`tools/check-allowlist-grammar.ts` rejects private path/count row regexes
outside `tools/lib/source-guard.ts`.
