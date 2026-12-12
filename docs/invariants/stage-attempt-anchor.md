---
title: Stage attempt anchor
---

# Stage attempt anchor

A stage's immutable bound `attemptRef` is the only identity for launch selection
and exit evidence. Rows without that exact task, run and stage-attempt reference
remain evidence but cannot decide disposition, progress or stage cost. Exit
matching does not use a time window. Task write directories are resolved from
the launcher's explicit issue through `task-worktree-resolver`; inherited
feature-directory paths never select a destination. Guard:
`tools/check-stage-attempt-anchor.ts`.
