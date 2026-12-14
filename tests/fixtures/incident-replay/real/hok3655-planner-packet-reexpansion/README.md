# HOK-3655 replay: planner re-expands a controller-bound packet

`incident.json` preserves the sanitized HOK-3605 timeline and the legacy
planner instruction token. The schema-validated fixture feeds
`tests/journeys/inputs-ready-before-approval.journey.sh`: its fake planner
rewrites the packet only when that token appears in the prompt it receives.

The journey binds the controller packet before approval, allows one approval,
then verifies the same packet hash at coding and zero stale plans or mismatch
logs. On the former prompt, the fake planner reproduces the packet rewrite and
the one-approval journey fails. With the controller-owned producer prompt, the
legacy command is absent and the journey reaches coding after one approval.
