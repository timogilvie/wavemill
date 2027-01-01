---
title: Output reservation
rule: "`AdapterLimits.reservedOutputTokens` is preflight context space, not the invocation cap `AdapterInvokeOptions.maxOutputTokens`."
guard: tools/check-output-reservation.ts
group: coding
---

# Output reservation

`model-adapters/transport-adapter.ts` — `AdapterLimits.reservedOutputTokens` is context space for input preflight, distinct from the explicit invocation cap `AdapterInvokeOptions.maxOutputTokens`. CLI review uses the adapter's model-aware output contract; it never imports the native concise-JSON ceiling or forwards a reservation as a cap. `AdapterInvokeResult` carries the final message text as the only review report; the transport delivers no tool report (HOK-3800). Enforced by `tools/check-output-reservation.ts`.
