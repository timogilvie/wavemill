# Scope finding category (HOK-3694)

A finding owned by the review scope guard uses `REVIEW_SCOPE_VIOLATION_CATEGORY` (`scope-violation`) and is recognized only through `isScopeGuardFinding` from `shared/lib/review-scope-guard.ts`. The legacy `review-scope` category remains for warning findings that say scope could not be verified.

`openReviewBlockers` applies the predicate to tool-recorded iterations and gate findings. Scope findings do not become review blocker obligations because the scope guard re-checks them at every head. Review result writes reconcile each newly supplied resolution against the `priorBlockers` the write will persist. That list is mill-owned: the seam settles it from `.review-blocker-obligations.json`, or keeps the stored list when there is no ledger, so a caller cannot clear or swap obligations by supplying its own. An unknown id, invalid status/evidence or duplicate is rejected immediately; an obligation with no resolution yet is left to the ready gate. The ready gate continues to require complete, unique coverage.

Use the exported category and predicate wherever scope ownership is decided. Do not hardcode `scope-violation` or create blocker findings with `category: 'review-scope'` outside the guard. Shell and reviewer-prompt mirrors are ratcheted in `tools/scope-finding-category-allowlist.txt`.

Implementation: `shared/lib/review-scope-guard.ts`, `shared/lib/review-blocker-obligations.ts`, `shared/lib/stage-result.ts`, and `shared/lib/review-gate-remediation.ts`.

Related issues: HOK-3654, HOK-3604, HOK-3547, HOK-3457, HOK-3691.
