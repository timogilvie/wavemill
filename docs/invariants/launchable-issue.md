---
title: Launchable-issue predicate
rule: "`isLaunchableIssue` (`workflow-classifier.ts`) alone decides if a Linear issue is launchable."
guard: tools/check-launchable-issue.ts
group: ops
---
# Launchable-Issue Predicate (HOK-3717)

## Rule

**`isLaunchableIssue` in `shared/lib/workflow-classifier.ts` is the single
source of truth for "is this Linear issue a launchable task?".**

No other module may re-derive the same classification — not by filtering on the
`Epic` label, not by checking for open child issues, and not by calling the
deleted `filter_parent_issues` shell function.

## Why

Before HOK-3717 the same filter lived in four places:

| Site | Shape |
|---|---|
| `wavemill-common.sh` `filter_parent_issues` | shell jq; checked `.children.nodes[].state.type` |
| `wavemill-mill.sh` `build_mill_queue_plan_once` | jq inside plan input massage |
| `wavemill-monitor.sh` `build_queue_plan_once` | same jq |
| `wavemill-monitor.sh` `maybe_launch_queue_inference_refresh` | same jq |

They disagreed: `filter_parent_issues` let through "all-terminal-children"
parents, while the jq blocks stripped them; epic-label issues reached some
callers but not others. HOK-3481 / HOK-3539 / HOK-3173 / HOK-3688 / HOK-3693
all trace to this divergence.

## Change

`isLaunchableIssue` runs once — at backlog emission in
`shared/lib/plan-queue-utils.ts` `emitBacklogRecords`. Every downstream
consumer receives a `BacklogRecord[]` that is already free of containers.

The `BacklogRecord` carries pre-computed `blocks` and `dependsOn` arrays; shell
consumers pass them through without re-deriving them from `relations.nodes`.

## Guard

`tools/check-launchable-issue.ts` (registered in `tools/preflight-guards.txt`)
fails when it finds:

- a call to `filter_parent_issues`
- an inline TypeScript epic-label check (`labels.*epic` or `epic.*labels`)
- an inline TypeScript child-type filter (`type === 'started'` / similar)

outside the invariant paths (`shared/lib/workflow-classifier.ts`,
`shared/lib/plan-queue-utils.ts`, `shared/lib/launchable-issue-guard.ts`).

Use `// allow-launchable-issue: <reason>` to suppress a legitimate exception.

## Suppression

```ts
// allow-launchable-issue: test fixture — not production filtering logic
const isEpic = issue.labels.some(l => l.name === 'Epic');
```
