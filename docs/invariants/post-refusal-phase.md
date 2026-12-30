---
title: Post-refusal phase
rule: Refusal persists through coding; a new coding head restores review.
guard: tools/check-post-refusal-phase.ts
group: review
---

# Post-refusal phase

`resolve_phase` is the one phase decision. A review result's existence or status alone never selects `review`: a refused result remains evidence while remediation coding runs. Review becomes current again once coding completes with a marker valid at the current head, whether that head is new (a fresh commit) or unchanged (a fix outside tracked files, a disputed finding, or a fix the reviewer had already committed). Enforced by `tools/check-post-refusal-phase.ts`.
