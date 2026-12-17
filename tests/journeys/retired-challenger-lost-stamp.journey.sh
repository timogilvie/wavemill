#!/usr/bin/env bash
# Golden journey: a retired challenger whose state row lost its abort stamp
# still releases its green primary, with no operator restamp (HOK-3563).
set -euo pipefail
export JOURNEY_LOST_ABORT=1
export JOURNEY_EVAL_NO_FAULT=1
export JOURNEY_PAIR_NAME=retired-challenger-lost-stamp
source "$(dirname "$0")/challenge-pair-eval.journey.sh"
