#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

REPORT_JSON=""
FORWARD_ARGS=()
HAS_TARGET_OR_MODE=false

while [ $# -gt 0 ]; do
  arg="$1"
  case "$arg" in
    --report-json=*)
      REPORT_JSON="${arg#--report-json=}"
      shift
      ;;
    --report-json)
      if [ $# -lt 2 ]; then
        echo "Error: --report-json requires a file path argument" >&2
        exit 2
      fi
      REPORT_JSON="$2"
      shift 2
      ;;
    --all-examples)
      HAS_TARGET_OR_MODE=true
      FORWARD_ARGS+=("$arg")
      shift
      ;;
    -*)
      FORWARD_ARGS+=("$arg")
      shift
      ;;
    *)
      HAS_TARGET_OR_MODE=true
      FORWARD_ARGS+=("$arg")
      shift
      ;;
  esac
done

if [ "$HAS_TARGET_OR_MODE" = false ]; then
  CMD_ARGS=(--all-examples --require-kicad-cli ${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"})
else
  CMD_ARGS=(${FORWARD_ARGS[@]+"${FORWARD_ARGS[@]}"})
fi

if [ -n "$REPORT_JSON" ]; then
  mkdir -p "$(dirname "$REPORT_JSON")"
  npx tsx languages/kicad/tests/kicad-cli-oracle.ts "${CMD_ARGS[@]}" | tee "$REPORT_JSON"
else
  npx tsx languages/kicad/tests/kicad-cli-oracle.ts "${CMD_ARGS[@]}"
fi
