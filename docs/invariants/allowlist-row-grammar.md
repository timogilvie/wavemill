# Allowlist row grammar

`parseGuardAllowlist` in `tools/lib/source-guard.ts` is the only parser of allowlist rows. Use `classifyAllowlistEdit` from the same module to classify row changes; only removed rows and lowered counts are ratchet shrinks. Do not add private allowlist row parsers or classifiers.
