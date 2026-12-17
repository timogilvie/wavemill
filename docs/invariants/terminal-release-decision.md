# Terminal release decision

`decideTerminalTask` is the single authority for releasing a terminal task.
It uses the settled task outcome, local-versus-PR change identity, and
worktree dirt ownership. The classifier supplies evidence only. Terminal
cleanup archives unique commits to `refs/archive/wavemill/<issue>` and captures
residue before reap; tracked mill-owned
evidence is captured through the task evidence inventory and hash-verified
before it is discarded. Unknown PR state and unreadable worktree status fail
closed. Challenge-pair membership adds only the merged-sibling requirement.

Guard: `tools/check-terminal-release-decision.ts`.
