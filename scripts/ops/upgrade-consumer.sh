#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# ==============================================================================
# ModelScript Consumer Upgrade & Automatic Rollback Script
# Works with both Federated Nodes (docker-compose.federated.yml) and
# Hardened Enterprise Appliances (ee/deploy/docker-compose.yml).
#
# Usage:
#   ./scripts/ops/upgrade-consumer.sh <target-tag> [compose-file] [service-name]
#
# Examples:
#   ./scripts/ops/upgrade-consumer.sh 0.2.0
#   ./scripts/ops/upgrade-consumer.sh 0.2.0 docker-compose.federated.yml api
#   ./scripts/ops/upgrade-consumer.sh 0.2.0 ee/deploy/docker-compose.yml modelscript-appliance
# ==============================================================================
set -euo pipefail
umask 077

TARGET_TAG="${1:?Usage: $0 <target-tag> [compose-file] [service-name]}"
COMPOSE_FILE="${2:-docker-compose.federated.yml}"
PRIMARY_SERVICE="${3:-}"

if [ ! -f "${COMPOSE_FILE}" ]; then
  echo "ERROR: Compose file not found: ${COMPOSE_FILE}" >&2
  exit 1
fi

if [ -z "${PRIMARY_SERVICE}" ]; then
  if grep -q "modelscript-appliance:" "${COMPOSE_FILE}"; then
    PRIMARY_SERVICE="modelscript-appliance"
  else
    PRIMARY_SERVICE="api"
  fi
fi

COMPOSE_PROFILE_ARGS=()
_RAW_PROFILES="${COMPOSE_PROFILES:-${DEPLOY_PROFILE:-}}"
if [ -z "${_RAW_PROFILES}" ] && [ "${PRIMARY_SERVICE}" = "api" ]; then
  # Preserve any active optional profiles (e.g. historian, tunnel) during federated upgrades
  _DETECTED=()
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qE '(^|[-_])timescaledb([-_][0-9]+)?$'; then
    _DETECTED+=(historian)
  fi
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qE '(^|[-_])tunnel([-_][0-9]+)?$'; then
    _DETECTED+=(tunnel)
  fi
  if [ "${#_DETECTED[@]}" -gt 0 ]; then
    _RAW_PROFILES="$(IFS=,; echo "${_DETECTED[*]}")"
  fi
fi
IFS=',' read -ra _UPGRADE_PROFILES <<< "${_RAW_PROFILES}"
for _p in "${_UPGRADE_PROFILES[@]}"; do
  _p="${_p#"${_p%%[![:space:]]*}"}"
  _p="${_p%"${_p##*[![:space:]]}"}"
  if [ -n "${_p}" ]; then
    COMPOSE_PROFILE_ARGS+=(--profile "${_p}")
  fi
done

COMPOSE_CMD="docker compose -f ${COMPOSE_FILE}"
BACKUP_DIR="./backups"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="${BACKUP_DIR}/modelscript-${TIMESTAMP}.db"

echo "================================================================================"
echo " ModelScript Consumer Upgrade"
echo "   Compose File : ${COMPOSE_FILE}"
echo "   Service      : ${PRIMARY_SERVICE}"
echo "   Target Tag   : ${TARGET_TAG}"
echo "================================================================================"

image_repo_from_ref() {
  local ref="${1%%@*}"
  if [[ "${ref##*/}" == *:* ]]; then
    printf '%s\n' "${ref%:*}"
  else
    printf '%s\n' "${ref}"
  fi
}

# 1. Capture currently running immutable container image IDs for rollback
PREV_PRIMARY_CID="$(${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" ps -q "${PRIMARY_SERVICE}" 2>/dev/null | head -n 1 || true)"
PREV_PRIMARY_IMAGE_ID=""
PREV_PRIMARY_IMAGE_REPO=""
if [ -n "${PREV_PRIMARY_CID}" ]; then
  PREV_PRIMARY_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_PRIMARY_CID}" 2>/dev/null || true)"
  PREV_PRIMARY_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "${PREV_PRIMARY_CID}" 2>/dev/null || true)"
  if [ -n "${PREV_PRIMARY_IMAGE_REF}" ]; then
    PREV_PRIMARY_IMAGE_REPO="$(image_repo_from_ref "${PREV_PRIMARY_IMAGE_REF}")"
  fi
fi

PREV_WEB_CID="$(${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" ps -q web 2>/dev/null | head -n 1 || true)"
PREV_WEB_IMAGE_ID=""
PREV_WEB_IMAGE_REPO=""
if [ "${PRIMARY_SERVICE}" != "web" ] && [ -n "${PREV_WEB_CID}" ]; then
  PREV_WEB_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_WEB_CID}" 2>/dev/null || true)"
  PREV_WEB_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "${PREV_WEB_CID}" 2>/dev/null || true)"
  if [ -n "${PREV_WEB_IMAGE_REF}" ]; then
    PREV_WEB_IMAGE_REPO="$(image_repo_from_ref "${PREV_WEB_IMAGE_REF}")"
  fi
fi

echo "==> Previous ${PRIMARY_SERVICE} image ID: ${PREV_PRIMARY_IMAGE_ID:-none (fresh install)}"

# 2. Atomic SQLite pre-upgrade backup (if container is running)
mkdir -p "${BACKUP_DIR}"
if ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -q "^${PRIMARY_SERVICE}$"; then
  echo "==> Creating atomic SQLite backup: ${BACKUP_FILE}"
  ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" exec -T "${PRIMARY_SERVICE}" node -e '
    const fs = require("node:fs");
    const Database = require("better-sqlite3");
    fs.mkdirSync("/app/apps/api/data/backups", { recursive: true });
    const db = new Database("/app/apps/api/data/modelscript.db");
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.prepare("VACUUM INTO ?").run("/app/apps/api/data/backups/" + process.argv[1]);
    } finally {
      db.close();
    }
  ' "upgrade-${TIMESTAMP}.db"
  ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" cp "${PRIMARY_SERVICE}:/app/apps/api/data/backups/upgrade-${TIMESTAMP}.db" "${BACKUP_FILE}"
  ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" exec -T "${PRIMARY_SERVICE}" rm -f "/app/apps/api/data/backups/upgrade-${TIMESTAMP}.db" >/dev/null 2>&1 || true
  if [ ! -s "${BACKUP_FILE}" ]; then
    echo "ERROR: Pre-upgrade backup failed or output file is empty: ${BACKUP_FILE}" >&2
    exit 1
  fi
  sha256sum "${BACKUP_FILE}" | awk '{print $1}' > "${BACKUP_FILE}.sha256"
  echo "✓ Backup saved to ${BACKUP_FILE} (SHA-256: $(cut -c1-12 "${BACKUP_FILE}.sha256")...)"
fi

# 3. Pull pinned target version
echo "==> Pulling IMAGE_TAG=${TARGET_TAG}..."
IMAGE_TAG="${TARGET_TAG}" ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" pull

# 4. Roll out and wait for healthchecks
echo "==> Rolling out IMAGE_TAG=${TARGET_TAG}..."
if IMAGE_TAG="${TARGET_TAG}" ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" up -d --wait --remove-orphans; then
  echo "================================================================================"
  echo "✓ Upgrade to ${TARGET_TAG} succeeded!"
  echo "================================================================================"
  exit 0
fi

# 5. Automatic rollback on failure using cached local image
echo "🚨 Upgrade to ${TARGET_TAG} failed healthcheck! Initiating automatic rollback..."
${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" logs --tail=80 "${PRIMARY_SERVICE}" || true

if [ -n "${PREV_PRIMARY_IMAGE_ID}" ] && [ -n "${PREV_PRIMARY_IMAGE_REPO}" ]; then
  ROLLBACK_TAG="rollback-${TIMESTAMP}"
  echo "==> Rolling back ${PRIMARY_SERVICE} to immutable image ID ${PREV_PRIMARY_IMAGE_ID} (tag ${ROLLBACK_TAG})..."
  if docker tag "${PREV_PRIMARY_IMAGE_ID}" "${PREV_PRIMARY_IMAGE_REPO}:${ROLLBACK_TAG}" 2>/dev/null; then
    if [ -n "${PREV_WEB_IMAGE_ID}" ] && [ -n "${PREV_WEB_IMAGE_REPO}" ] \
      && docker tag "${PREV_WEB_IMAGE_ID}" "${PREV_WEB_IMAGE_REPO}:${ROLLBACK_TAG}" 2>/dev/null; then
      IMAGE_TAG="${ROLLBACK_TAG}" ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" up -d --pull never --wait --remove-orphans || true
    else
      IMAGE_TAG="${ROLLBACK_TAG}" ${COMPOSE_CMD} "${COMPOSE_PROFILE_ARGS[@]}" up -d --pull never --wait --no-deps "${PRIMARY_SERVICE}" || true
    fi
  fi
fi

echo "Upgrade aborted. Pre-upgrade backup preserved at: ${BACKUP_FILE}" >&2
exit 1
