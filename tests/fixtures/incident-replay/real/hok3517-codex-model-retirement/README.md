# HOK-3517 incident evidence

`incident.json` is a sanitized reconstruction of the 2026-11-25 review and
coding retirement-chooser incident. The raw prompt is deliberately omitted:
the fixture records only its observed lifecycle, typed failure, and the fact
that no model migration was authorized. `incident-replay-harness.test.ts`
executes this nested fixture explicitly; the golden journey covers live pane
detection and bounded recovery.
