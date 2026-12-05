#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE="$ROOT/tests/fixtures/incident-replay/real/hok3586-blocked-completion-idle-codex/incident.json"
jq -e '.progress.ownedSession.idle == true and .progress.agentBackgroundLive == null and .blockedCompletion.recommendedAction == "advance_to_review"' "$FIXTURE" >/dev/null
LIFECYCLE_HARNESS_ONLY=blocked-completion bash "$ROOT/tests/lifecycle-harness.test.sh"
