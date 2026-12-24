# HOK-3604 coding fix-up inherited the original retry count

[HOK-3670](https://linear.app/hokusai/issue/HOK-3670) records the December 13,
2026 timeline. Three initial coding stalls spent the allowance. Review
refused twice with four blockers and then one different blocker. When the
second fix-up stopped, the old budget immediately parked the task.

The replay reconstructs the two review snapshots from the timeline. It uses
placeholder findings, attempt IDs and SHA suffixes. The contract test runs the
real admission and accounting path and checks that the stop starts at 1 of 3.
