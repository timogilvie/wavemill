# Codex long-session attribution journey fixture (HOK-3635)

Provenance: hand-authored. Shaped on the 2026-12-08 weekly loop review evidence
(`.wavemill/weekly-reviews/evidence/2026-12-08-codex-session-window/`), whose
week data is replayed in `tests/fixtures/codex-session-window/`.

- `fake-agent/coding` — a Codex coder (fake `bin/codex` with
  `FAKE_CODEX_ROLLOUT=1`) commits 4 h 05 m after its launch row and ends its
  rollout a minute later.
- `hokusai-script.json` — routes coding to a Codex model, planning and review
  to Claude.
- `attribution-check.ts` — after the reap, scores the coder's commit with
  `detectManualEdits` over the archived evidence, then again with the live
  Codex rollouts removed.
