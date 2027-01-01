---
title: Current incident disposition
rule: "`reconcileIncidentForFiling` gates filing; `fleet-incident-correlation.ts` groups by `(endpoint, faultClass)`."
guard: tools/check-incident-currentness.ts
group: task
---

# Current incident disposition

`shared/lib/incident-filing-reconciler.ts` owns read-only job currentness.
`readAuthoritativeWorkflowJobs(repoDir)` reads persisted workflow jobs and job artifacts once, preserving contradictory-source diagnostics.
`reconcileIncidentForFiling(incident, repoDir, jobs?)` returns `confirmed_active`, `recovered`, `superseded`, or `needs_inspection`.
Detection, Observer reconciliation/dashboard projection, live/shadow filing and retry draining consume that decision. Recovery requires validated result content and authoritative same-task/side/pair/PR retry timestamps; file presence is never sufficient. This API never polls jobs, spends retry budgets or changes task state.

**Settled tasks (HOK-3716).** If the incident's task (or all tasks in `knownIssueIds`) has settled as `merged`, `closed` or `aborted`, the outcome is `superseded` with `{reason:'task_settled', settledOutcome}`. The one-owner reader is `issueSettledOutcome` in `shared/lib/task-settlement.ts` — the TypeScript twin of `delivered_issue_ids` (`attempt-identity.sh`), widened from `merged` to every settled outcome and extended to the archive. It reads (in order): the live task row via `settledOutcome()`, `terminalTaskHistory.tasks[issueId].workflowOutcome`, `terminalTaskTombstones` values where `.issue === issueId` (newest wins), and the archive via `findArchivedTombstoneByIssue`. `_c` challenge ids resolve to their parent through `parseTaskId`. The reconciler, cycle and attention code never scan tombstones privately. This check runs before any other, so it applies to job-backed, fleet and non-job records alike.

**Tracker-pruned check jobs (HOK-3716).** A check-kind job (`isCheckJobKind`) that is missing from state and whose recorded failure is older than `CHECK_JOB_RETENTION_MS` (1 h) was settled and pruned by `job-tracker.ts`. The outcome is `superseded` with `{reason:'job_tracker_retention'}`. A job that keeps failing files a fresh incident from its next attempt (HOK-3508 keys incidents on the attempt), so nothing live is hidden.

**Session-wide jobs (HOK-3716).** A job that runs for the whole session has no `taskId`. A missing `taskId` is no longer broken lineage; the job is matched on `(jobId, kind)` and the existing `recovered`/`superseded` rules apply.

**Missing or contradictory lineage.** Genuinely malformed lineage produces `needs_inspection`, visible once in the inbox with `npx tsx tools/incidents.ts resolve <fingerprint>`. An operator acts on it once to clear it.

`tools/check-incident-currentness.ts` enforces the shared reader, forbids the retired presence/re-observation decisions, forbids raw `select(.lifecycle == "active")` in shell (use the attention projection), and forbids a display-side comparison against `'confirmed_active'` / `'needs_inspection'` outside the owner files (`incident-filing-reconciler.ts`, `incident-reconcile-cycle.ts`, `attention.ts` and tests). Filing-side gates that legitimately read the outcome (`root-cause-escalation.ts`, `incident-to-linear-synchronizer.ts`, `tools/observer.ts` escalation path) carry an `allow-incident-currentness: filing-side …` annotation.

## Fleet correlation (HOK-3509)

`shared/lib/fleet-incident-correlation.ts` owns the one cross-task correlation step. `correlateFleetFailures({facts, window, threshold})` groups recent per-attempt failure facts by cause key `(endpoint, faultClass)` and returns one correlation per key that reaches `threshold` distinct tasks inside `window`. `fleetCauseKey(fact)` is the only writer of that key. `buildFleetIncident(correlation)` emits the fleet record with `taskId: null`, root cause `fleet_shared_endpoint_failure` (or `remote_dependency_rate_limited` for a dependency endpoint) and the cause key, endpoint, endpoint evidence, raw fault class and `fleetFaultClass` under `metadata.fleet`. `coveredTaskCandidates(correlation, candidates)` drops the per-task candidates the fleet covers so the dashboard shows one row, not N plus one. `fleetCauseForAttempt({issueId, incidents, stage})` is the one reader a failure-row builder calls to shift attribution from the task to the endpoint — `classifyArmFault` routes `fleetCause.fleetFaultClass` through unless the kind is `cancelled`/`policy-denied`, and `buildArmReliabilityRecord` records the fingerprint and cause key on the row. The window and threshold come from `incidents.detection.{cooldownMinutes, dependencyThreshold}`; no new config keys. `reconcileIncidentCycle` runs correlation inside the one incident path when the caller supplies `failureSources` and `correlation`. `tools/check-incident-currentness.ts` forbids a private cause-key derivation (`\w*[Cc]auseKey\(`) and a hand-written fleet root-cause class outside the correlation module.
