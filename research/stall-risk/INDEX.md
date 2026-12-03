# Stall Risk research evidence

This directory preserves the analysis artifacts from November 2026. Raw transcripts remain in the private owner-only archive outside Dropbox at `~/.local/share/wavemill/research/hok3477-historical-recovery`; they are not included here. Source paths and hashes in the manifests describe the original captures and may refer to locations that are no longer available.

- Root-level manifests, cohort evidence, canonical audit, session identities, label packet and review, inventory, and `feasibility-report.txt` are the v1 pass from 2026-11-12, before the shared-discovery fix (PR #1851).
- `extraction-v2/` is the same-day v2 rerun using the discovery fix.
- `historical-recovery/` is the 2026-11-12 v3 pass recovering compressed Codex rollouts and rotated backups. Its `label-validation/` directory records the 2026-11-13 independent review and boundary verification of the same frozen 40 cases.
- `readiness/` is the earlier ten-sample discovery-fix check referenced by the correction in `feasibility-report.txt`. It predates the November 16 stop and HOK-3476; it is not the post-deployment ten-run chain check below.
- `opentraces/` is the supplemental-corpus audit already merged in PR #1852.

`historical-recovery/label-validation/adjudication.csv` is frozen exactly as Tim left it on 2026-11-16. This preservation pass changed no label, reason, or score and did not rerun extraction. The next substantive step belongs to [HOK-3510](https://linear.app/hokusai/issue/HOK-3510/stall-risk-rerun-the-frozen-feasibility-gate-once-enough-labelable), which is parked until all three conditions in that issue are true:

1. “HOK-3476 (attempt lineage) is live. HOK-3475 (evidence retention) is already Done.”
2. “The next ten consecutive launched runs reconstruct the full chain: launch → first 20 tools → each automatic recovery decision → explicit Ready, rescue, failure or planned endpoint → cost, fault, model and route → archived evidence after cleanup.”
3. “A weekly count of labelable episodes and positives gives an estimated date for reaching the 200 / 40 / 15-per-class screens.”

On 2026-12-02, HOK-3476 merge commit `44bd7268926ca86688fbc06ce7b2ba7c3b3acd3f` (dated 2026-11-28) was verified as an ancestor of `auto/integration` at `f3b5baf97c20706d28a6f410744cf4dc59f62c3c`, but not of `main` at `943435771f6e3591084a83395ad7942cb20223fc`. This establishes its presence in the integration checkout, not in a running monitor bundle; runtime deployment remains to be verified. The post-deployment ten-run check and weekly screen-date estimate were not established in this pass.

[HOK-3474](https://linear.app/hokusai/issue/HOK-3474/define-stall-risk-labels-and-preregister-the-offline-evaluation-gates) is marked Done. Its 2026-11-12 preregistration states: “Decide by 2026-12-02. If still unrun then: Dismiss”. Its recorded data-readiness finding was inconclusive and the stall/retry lift test was not run. This index records the date and status without making a new gate decision.
