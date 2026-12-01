#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Launch a prime-rl / verifiers multi-turn RLVR cluster backed by `msx rlvr-serve`.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"

ENV_ID="${ENV_ID:-modelscript/modelica-pid-control@1.0.0}"
BASE_MODEL="${BASE_MODEL:-Qwen/Qwen2.5-Coder-7B-Instruct}"
SERVE_HOST="${SERVE_HOST:-127.0.0.1}"
SERVE_PORT="${SERVE_PORT:-8765}"
WORKERS="${WORKERS:-4}"
GROUP_SIZE="${GROUP_SIZE:-4}"
MAX_TURNS="${MAX_TURNS:-8}"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/outputs/rlvr-prime-rl}"
DRY_RUN="${DRY_RUN:-0}"

SERVE_URL="http://${SERVE_HOST}:${SERVE_PORT}"
RECIPE_PATH="${OUT_DIR}/prime-rl.toml"
SERVE_LOG="${OUT_DIR}/msx-rlvr-serve.log"

if [[ -n "${MSX_BIN:-}" ]]; then
  MSX_CMD=("${MSX_BIN}")
elif command -v msx >/dev/null 2>&1; then
  MSX_CMD=(msx)
elif [[ -f "${REPO_ROOT}/apps/cli/dist/main.js" ]]; then
  MSX_CMD=(node "${REPO_ROOT}/apps/cli/dist/main.js")
else
  MSX_CMD=(npx tsx "${REPO_ROOT}/apps/cli/src/main.ts")
fi

export PYTHONPATH="${REPO_ROOT}/packages/rlvr-py${PYTHONPATH:+:${PYTHONPATH}}"
export MODELSCRIPT_RLVR_URL="${SERVE_URL}"

mkdir -p "${OUT_DIR}"

SERVE_PID=""
cleanup() {
  if [[ -n "${SERVE_PID}" ]] && kill -0 "${SERVE_PID}" 2>/dev/null; then
    echo "[launch-prime-rl] Stopping msx rlvr-serve (pid=${SERVE_PID})..."
    kill "${SERVE_PID}" 2>/dev/null || true
    wait "${SERVE_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

check_health() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS "${SERVE_URL}/health" >/dev/null 2>&1
  else
    python3 -c "import sys, urllib.request; urllib.request.urlopen(sys.argv[1], timeout=2).read()" "${SERVE_URL}/health" >/dev/null 2>&1
  fi
}

echo "[launch-prime-rl] Checking RLVR host isolation capabilities..."
"${MSX_CMD[@]}" rlvr isolation-check

echo "[launch-prime-rl] Starting msx rlvr-serve on ${SERVE_URL} (workers=${WORKERS})..."
"${MSX_CMD[@]}" rlvr-serve \
  --host "${SERVE_HOST}" \
  --port "${SERVE_PORT}" \
  --workers "${WORKERS}" \
  >"${SERVE_LOG}" 2>&1 &
SERVE_PID=$!

echo "[launch-prime-rl] Waiting for ${SERVE_URL}/health..."
ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "${SERVE_PID}" 2>/dev/null; then
    echo "[launch-prime-rl] ERROR: msx rlvr-serve exited early. Log:" >&2
    cat "${SERVE_LOG}" >&2 || true
    exit 1
  fi
  if check_health; then
    ready=1
    break
  fi
  sleep 0.5
done

if [[ "${ready}" -ne 1 ]]; then
  echo "[launch-prime-rl] ERROR: Timed out waiting for ${SERVE_URL}/health. Log:" >&2
  cat "${SERVE_LOG}" >&2 || true
  exit 1
fi
echo "[launch-prime-rl] Daemon healthy at ${SERVE_URL}"

echo "[launch-prime-rl] Exporting prime-rl recipe to ${RECIPE_PATH}..."
"${MSX_CMD[@]}" rlvr export-recipe \
  --format prime-rl \
  --env-id "${ENV_ID}" \
  --model "${BASE_MODEL}" \
  --serve-url "${SERVE_URL}" \
  --group-size "${GROUP_SIZE}" \
  --max-turns "${MAX_TURNS}" \
  --out "${RECIPE_PATH}"

LAUNCH_CMD=(
  prime-rl
  --config "${RECIPE_PATH}"
  --output-dir "${OUT_DIR}/runs"
)

printf '[launch-prime-rl] Cluster command:'
printf ' %q' "${LAUNCH_CMD[@]}"
printf '\n'

if [[ "${DRY_RUN}" == "1" ]]; then
  echo "[launch-prime-rl] DRY_RUN=1 set; skipping cluster trainer execution."
  exit 0
fi

"${LAUNCH_CMD[@]}"
