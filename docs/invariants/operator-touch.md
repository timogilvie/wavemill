---
title: Operator touch
rule: "`classifyOperatorTouch` alone decides whether a person had to act."
guard: tools/check-human-touch.ts
group: ops
---

# Operator touch

`human-touch-guard.ts` `HUMAN_TOUCH_GUARD` / `tools/check-human-touch.ts` - The one operator-touch classifier invariant (HOK-3455): every decision about whether a person had to act is made by `classifyOperatorTouch` in `shared/lib/operator-intervention.ts`. `session-adapters.ts` is the single transcript user-message decoder; `intervention-detector.ts` attributes commits from `head-move-record.ts` and owned-session windows. The guard forbids retired secondary filters, private automation checks, secondary pattern tables, provenance checks outside the classifier, transcript-message readers outside `session-adapters.ts`, and trailer/author-text commit attribution in the attribution consumers. `tools/human-touch-allowlist.txt` is the ratchet. The guard runs in `test:preflight`.

Harness provenance is decoded once in `session-adapters.ts` as the neutral `headless` fact. The guard also forbids reading Claude `entrypoint`, Codex `originator`, or Claude `queued_command` outside that decoder when deciding whether a person acted.
