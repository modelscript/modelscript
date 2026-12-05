#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later

# scripts/ci/ci-local.sh - Compatibility wrapper delegating to scripts/ci/run-ci.mjs
set -eo pipefail

MODE="pr"
STAGES=()
BASE_REF=""
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --quick)
      MODE="pr"
      STAGES=("hygiene" "lint" "test")
      shift
      ;;
    --lint)
      STAGES+=("hygiene" "lint")
      shift
      ;;
    --test)
      STAGES+=("test")
      shift
      ;;
    --build)
      STAGES+=("build")
      shift
      ;;
    --full)
      MODE="full"
      shift
      ;;
    --all)
      MODE="full"
      shift
      ;;
    --base=*)
      BASE_REF="${1#*=}"
      shift
      ;;
    --base)
      BASE_REF="$2"
      shift 2
      ;;
    --clean|--skip-e2e|--dry-run)
      EXTRA_ARGS+=("$1")
      shift
      ;;
    -h|--help)
      exec node scripts/ci/run-ci.mjs --help
      ;;
    *)
      echo "[ci-local] Ignoring unknown option '$1'." >&2
      shift
      ;;
  esac
done

CMD_ARGS=(--mode="$MODE")
if [[ ${#STAGES[@]} -gt 0 ]]; then
  STAGE_CSV=$(IFS=,; echo "${STAGES[*]}")
  CMD_ARGS+=(--stage="$STAGE_CSV")
fi
if [[ -n "$BASE_REF" ]]; then
  CMD_ARGS+=(--base="$BASE_REF")
fi

exec node scripts/ci/run-ci.mjs "${CMD_ARGS[@]}" "${EXTRA_ARGS[@]}"
