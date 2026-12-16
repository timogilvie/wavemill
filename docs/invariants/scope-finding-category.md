# Scope finding category (HOK-3694)

A finding owned by the review scope guard uses `REVIEW_SCOPE_VIOLATION_CATEGORY` (`scope-violation`) and is recognized only through `isScopeGuardFinding` from `shared/lib/review-scope-guard.ts`. The legacy `review-scope` category remains for warning findings that say scope could not be verified.

`openReviewBlockers` applies the predicate to tool-recorded iterations and gate findings. Scope findings do not become review blocker obligations because the scope guard re-checks them at every head. Review result writes reconcile each attached resolution against `priorBlockers`; an unknown id or invalid status/evidence is rejected immediately. The ready gate continues to require complete, unique coverage.

Use the exported category and predicate wherever scope ownership is decided. Do not hardcode `scope-violation` or create blocker findings with `category: 'review-scope'` outside the guard. Shell and reviewer-prompt mirrors are ratcheted in `tools/scope-finding-category-allowlist.txt`.

Implementation: `shared/lib/review-scope-guard.ts`, `shared/lib/review-blocker-obligations.ts`, `shared/lib/stage-result.ts`, and `shared/lib/review-gate-remediation.ts`.

Related issues: HOK-3654, HOK-3604, HOK-3547, HOK-3457, HOK-3691.
