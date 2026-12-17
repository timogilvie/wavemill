# HOK-3679 duplicate review launch replay

On 2026-12-14 a local `ready-fail-remediate` run at `681ce76b` reviewed head
`82ef77f` twice. Review 2 recorded verdict `ready` at 18:24:29, after the
monitor had taken its per-pass review-gate snapshot. The snapshot's stand-in
answer said "no evidence, infrastructure failure", so the review handler
launched review 3 at the same head at 18:25:11.

`tests/review-launch-needed.test.sh` replays it: it takes the real batch
snapshot, writes the verdict, then runs the review handler's and the Ready
gate's own functions for the rest of that pass and for the next one.
