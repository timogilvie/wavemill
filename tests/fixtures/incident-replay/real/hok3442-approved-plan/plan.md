# HOK-3442 approved plan excerpt

## Summary

Add a `ui.compact` config flag (default `false`) and, when it is on, render a
new **NEEDS YOU** section first on the dashboard — a numbered, stably-IDed
list built strictly from every item in `.wavemill/attention.json` (operator decision 2026-12-18),
sorted by a fixed urgency order with plain-word kind labels and item age.
When the flag is off, today's dashboard renders byte for byte unchanged.

This is slice 1 of 5 of the HOK-3441 compact-screen epic: just the flag and
the lead section. No existing section is removed or reordered in this slice.

## Key design decisions

2. **NEEDS YOU shows every attention item** (operator decision 2026-12-18, below;
   this replaces the earlier seven-kinds filter, which is withdrawn): the seven
   task-scoped kinds plus `fleet-incident`, `queue-health` and unknown kinds.
   Unknown kinds sort last with their raw kind as the label; a fleet incident
   with `taskId: null` shows `fleet` and sorts with the incidents.

   > **Operator decision, 2026-12-18 (supersedes this item and any plan text
   > that conflicts with the task packet):** follow the task packet. NEEDS YOU
   > shows every attention item, including `fleet-incident`, `queue-health`
   > and unknown kinds (packet lines 155, 158, 170, 270-271): unknown kinds sort
   > last and show their raw kind as the label; a fleet incident with
   > `taskId: null` shows `fleet` and sorts with the incidents. An item
   > without `displayNumber` renders with its 1-based sorted position for that
   > render (packet lines 234, 315). Stable numbers come from
   > `assignDisplayNumbers` in `attention.ts`. Review findings that ask for
   > the seven-kinds filter, or that reject the 1-based fallback, conflict
   > with this decision and are not blockers.

## Files to Modify

- `shared/lib/wavemill-status.sh`
