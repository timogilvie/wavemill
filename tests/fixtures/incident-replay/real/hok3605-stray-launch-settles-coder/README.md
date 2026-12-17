# HOK-3605 replay: stray stub launches

Sanitized replay of the HOK-3517 evidence: the live coding attempt launched at
21:25:25 UTC, followed by inherited-environment stub launches at 21:37:11 and
21:37:36. The final anonymous `launcher` exit belongs to neither the live
attempt nor a stamped attempt. The fixture is consumed by
`stage-attempt-anchor-incident-replay.test.ts` through the production launch
selector and task-progress exit reader.
