#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# ModelScript Production Disaster Recovery & Restore Utility
#
# Provides an automated, fail-safe mechanism to restore the production
# database from any historical snapshot with automated pre-restore safety copies
# and health verification.

set -euo pipefail

TARGET_DIR="${TARGET_DIR:-/opt/modelscript}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${TARGET_DIR}/backups"
COMPOSE_CMD="docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production"

SKIP_CHECKSUM=false
TIMESCALE_MODE=false
ACTION=""
while [ "$#" -gt 0 ]; do
  arg="$1"
  case "${arg}" in
    --skip-checksum)
      SKIP_CHECKSUM=true
      ;;
    --timescale)
      TIMESCALE_MODE=true
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "ERROR: --timescale requires a backup file argument (e.g. timescaledb-*.sql.gz)." >&2
        echo "Usage: $0 [list | latest | <snapshot-file> | --timescale <timescaledb-*.sql.gz>] [--skip-checksum]" >&2
        exit 1
      fi
      ACTION="$2"
      shift
      ;;
    --timescale=*)
      TIMESCALE_MODE=true
      ACTION="${arg#--timescale=}"
      if [ -z "${ACTION}" ]; then
        echo "ERROR: --timescale requires a backup file argument (e.g. timescaledb-*.sql.gz)." >&2
        echo "Usage: $0 [list | latest | <snapshot-file> | --timescale <timescaledb-*.sql.gz>] [--skip-checksum]" >&2
        exit 1
      fi
      ;;
    *)
      if [ -z "${ACTION}" ]; then
        ACTION="${arg}"
      else
        echo "ERROR: Unexpected argument: ${arg}" >&2
        echo "Usage: $0 [list | latest | <snapshot-file> | --timescale <timescaledb-*.sql.gz>] [--skip-checksum]" >&2
        exit 1
      fi
      ;;
  esac
  shift
done
ACTION="${ACTION:-list}"

cd "${TARGET_DIR}"

DEPLOY_PROFILE="${DEPLOY_PROFILE:-flagship,historian}"
PROFILE_ARGS=()
IFS=',' read -ra _RESTORE_PROFILES <<< "${DEPLOY_PROFILE}"
for _p in "${_RESTORE_PROFILES[@]}"; do
  _p="${_p#"${_p%%[![:space:]]*}"}"
  _p="${_p%"${_p##*[![:space:]]}"}"
  if [ -n "${_p}" ]; then
    PROFILE_ARGS+=(--profile "${_p}")
  fi
done

if [ "${TIMESCALE_MODE}" = "false" ] && { [ "${ACTION}" = "list" ] || [ "${ACTION}" = "--list" ] || [ "${ACTION}" = "-l" ]; }; then
  echo "================================================================================"
  echo " ModelScript Production Database Snapshots (${BACKUP_DIR})"
  echo "================================================================================"
  HAS_SQLITE=false
  HAS_TIMESCALE=false
  if [ -d "${BACKUP_DIR}" ] && [ -n "$(ls -A "${BACKUP_DIR}"/snapshot-*.db 2>/dev/null)" ]; then
    HAS_SQLITE=true
  fi
  if [ -d "${BACKUP_DIR}" ] && [ -n "$(ls -A "${BACKUP_DIR}"/timescaledb-*.sql.gz 2>/dev/null)" ]; then
    HAS_TIMESCALE=true
  fi
  if [ "${HAS_SQLITE}" = "false" ] && [ "${HAS_TIMESCALE}" = "false" ]; then
    echo "  (No snapshots found)"
    exit 0
  fi

  printf "%-40s  %-10s  %-25s  %s\n" "FILE" "SIZE" "DATE" "CHECKSUM"
  echo "--------------------------------------------------------------------------------"
  if [ "${HAS_SQLITE}" = "true" ]; then
    ls -1t "${BACKUP_DIR}"/snapshot-*.db | while read -r F; do
      FNAME="$(basename "${F}")"
      FSIZE="$(du -h "${F}" | cut -f1)"
      FDATE="$(date -u -r "${F}" '+%Y-%m-%d %H:%M:%S UTC')"
      FSHA=""
      if [ -f "${F}.sha256" ]; then
        FSHA="$(cut -c1-12 "${F}.sha256")..."
      fi
      printf "%-40s  %-10s  %-25s  %s\n" "${FNAME}" "${FSIZE}" "${FDATE}" "${FSHA}"
    done
  fi
  if [ "${HAS_TIMESCALE}" = "true" ]; then
    ls -1t "${BACKUP_DIR}"/timescaledb-*.sql.gz | while read -r F; do
      FNAME="$(basename "${F}")"
      FSIZE="$(du -h "${F}" | cut -f1)"
      FDATE="$(date -u -r "${F}" '+%Y-%m-%d %H:%M:%S UTC')"
      FSHA=""
      if [ -f "${F}.sha256" ]; then
        FSHA="$(cut -c1-12 "${F}.sha256")..."
      fi
      printf "%-40s  %-10s  %-25s  %s\n" "${FNAME}" "${FSIZE}" "${FDATE}" "${FSHA}"
    done
  fi
  echo "================================================================================"
  echo "To restore SQLite:      $0 <filename> (or '$0 latest')"
  echo "To restore TimescaleDB: $0 --timescale <timescaledb-*.sql.gz>"
  exit 0
fi

TARGET_FILE=""
if [ "${ACTION}" = "latest" ]; then
  if [ "${TIMESCALE_MODE}" = "true" ]; then
    TARGET_FILE="$(ls -1t "${BACKUP_DIR}"/timescaledb-*.sql.gz 2>/dev/null | head -n1 || true)"
  else
    TARGET_FILE="$(ls -1t "${BACKUP_DIR}"/snapshot-*.db 2>/dev/null | head -n1 || true)"
  fi
  if [ -z "${TARGET_FILE}" ]; then
    echo "ERROR: No snapshots found in ${BACKUP_DIR}"
    exit 1
  fi
  echo "==> Selected latest snapshot: $(basename "${TARGET_FILE}")"
else
  if [ -f "${BACKUP_DIR}/${ACTION}" ]; then
    TARGET_FILE="${BACKUP_DIR}/${ACTION}"
  elif [ -f "${ACTION}" ]; then
    TARGET_FILE="${ACTION}"
  else
    echo "ERROR: Snapshot file not found: ${ACTION}"
    echo "Run '$0 list' to inspect available snapshots."
    exit 1
  fi
fi

# Verify SHA-256 checksum sidecar before modifying any live container/volume state
if [ -f "${TARGET_FILE}.sha256" ]; then
  echo "==> Verifying SHA-256 checksum sidecar for $(basename "${TARGET_FILE}")..."
  EXPECTED_SHA="$(awk '{print $1}' "${TARGET_FILE}.sha256" | tr -d '[:space:]')"
  ACTUAL_SHA="$(sha256sum "${TARGET_FILE}" | awk '{print $1}')"
  if [ -z "${EXPECTED_SHA}" ] || [ "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]; then
    echo "ERROR: SHA-256 checksum verification failed for ${TARGET_FILE}!"
    echo "  Expected: ${EXPECTED_SHA}"
    echo "  Actual:   ${ACTUAL_SHA}"
    exit 1
  fi
  echo "    ✓ SHA-256 checksum verified (${ACTUAL_SHA:0:12}...)."
elif [ "${SKIP_CHECKSUM}" = "true" ]; then
  echo "⚠️  WARNING: Skipping missing SHA-256 checksum sidecar for $(basename "${TARGET_FILE}") (--skip-checksum specified)."
else
  echo "ERROR: Missing SHA-256 checksum sidecar: ${TARGET_FILE}.sha256" >&2
  echo "  Refusing to restore unverified snapshot (fail-closed)." >&2
  echo "  Pass --skip-checksum to override if integrity was verified out-of-band." >&2
  exit 1
fi

echo "==> Initiating $([ "${TIMESCALE_MODE}" = "true" ] && printf 'TimescaleDB' || printf 'database') restore from $(basename "${TARGET_FILE}")..."

# Step 1: Pre-restore safety snapshot of the currently live data
echo "    [1/5] Creating pre-restore emergency safety backup of live state..."
BACKUP_SCRIPT="${SCRIPT_DIR}/backup.sh"
if [ ! -f "${BACKUP_SCRIPT}" ] && [ -f "${TARGET_DIR}/scripts/backup.sh" ]; then
  BACKUP_SCRIPT="${TARGET_DIR}/scripts/backup.sh"
fi
if [ -f "${BACKUP_SCRIPT}" ]; then
  "${BACKUP_SCRIPT}" "pre-restore" || echo "    (Warning: live backup could not be captured, proceeding with restore)"
fi

if [ "${TIMESCALE_MODE}" = "true" ]; then
  if ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -q "^timescaledb$"; then
    echo "ERROR: timescaledb service is not running. Start the historian profile before restoring TimescaleDB." >&2
    exit 1
  fi

  API_WAS_RUNNING=false
  if ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -q "^api$"; then
    API_WAS_RUNNING=true
    echo "    [2/5] Pausing API service before TimescaleDB restore..."
    ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" stop api || true
  else
    echo "    [2/5] API service not running; proceeding directly with TimescaleDB restore..."
  fi

  echo "    [3/5] Preparing target TimescaleDB database (timescaledb_pre_restore)..."
  if ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T timescaledb sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-modelscript}" -d postgres -c "DROP DATABASE IF EXISTS \"${POSTGRES_DB:-modelscript_historian}\";" -c "CREATE DATABASE \"${POSTGRES_DB:-modelscript_historian}\";"' ; then
    echo "ERROR: Failed to recreate TimescaleDB database for restore." >&2
    exit 1
  fi
  if ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T timescaledb sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-modelscript}" -d "${POSTGRES_DB:-modelscript_historian}" -c "CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT timescaledb_pre_restore();"' ; then
    echo "ERROR: Failed to run timescaledb_pre_restore()." >&2
    exit 1
  fi

  echo "    [4/5] Streaming compressed SQL dump into TimescaleDB..."
  if ! gunzip -c "${TARGET_FILE}" | ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T timescaledb sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-modelscript}" -d "${POSTGRES_DB:-modelscript_historian}"' ; then
    echo "ERROR: TimescaleDB SQL restore failed." >&2
    exit 1
  fi
  if ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T timescaledb sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-modelscript}" -d "${POSTGRES_DB:-modelscript_historian}" -c "SELECT timescaledb_post_restore();"' ; then
    echo "ERROR: Failed to run timescaledb_post_restore()." >&2
    exit 1
  fi

  if [ "${API_WAS_RUNNING}" = "true" ]; then
    echo "    [5/5] Restarting API service and checking health..."
    ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" up -d --wait api
  else
    echo "    [5/5] TimescaleDB restore complete (API was stopped prior to restore)."
    echo "================================================================================"
    echo "✓ SUCCESS: TimescaleDB historian database restored!"
    echo "  Active snapshot: $(basename "${TARGET_FILE}")"
    echo "================================================================================"
    exit 0
  fi
else
  # Step 2: Stop API service gracefully to ensure no concurrent writes
  echo "    [2/5] Pausing API service for atomic database replacement..."
  ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" stop api || true

  # Step 3: Locate active volume mount
  echo "    [3/5] Locating api-data volume mount..."
  VOLUME_NAME="$(docker volume ls --filter "label=com.docker.compose.volume=api-data" --format '{{.Name}}' 2>/dev/null | head -n1 || true)"
  if [ -z "${VOLUME_NAME}" ]; then
    VOLUME_NAME="modelscript_api-data"
  fi
  VOLUME_PATH="$(docker volume inspect "${VOLUME_NAME}" --format '{{.Mountpoint}}' 2>/dev/null || docker volume inspect api-data --format '{{.Mountpoint}}' 2>/dev/null || true)"

  if [ -z "${VOLUME_PATH}" ] || [ ! -d "${VOLUME_PATH}" ]; then
    echo "ERROR: Could not locate api-data volume mountpoint on host."
    exit 1
  fi

  # Step 4: Atomically restore database file (and cold WAL if present; otherwise clear stale WAL/SHM)
  echo "    [4/5] Restoring database to ${VOLUME_PATH}/modelscript.db..."
  cp -p "${TARGET_FILE}" "${VOLUME_PATH}/modelscript.db"
  rm -f "${VOLUME_PATH}/modelscript.db-shm"
  if [ -f "${TARGET_FILE}-wal" ]; then
    echo "    Restoring accompanying cold-backup WAL file..."
    cp -p "${TARGET_FILE}-wal" "${VOLUME_PATH}/modelscript.db-wal"
    chmod 600 "${VOLUME_PATH}/modelscript.db-wal"
    chown 1000:1000 "${VOLUME_PATH}/modelscript.db-wal" 2>/dev/null || true
  else
    rm -f "${VOLUME_PATH}/modelscript.db-wal"
  fi
  chmod 600 "${VOLUME_PATH}/modelscript.db"
  chown 1000:1000 "${VOLUME_PATH}/modelscript.db" 2>/dev/null || true

  # Step 5: Restart API service and verify health
  echo "    [5/5] Restarting API service and checking health..."
  ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" up -d --wait api
fi

HEALTHY=false
for i in $(seq 1 15); do
  if curl --fail --silent --show-error http://127.0.0.1:3001/health/ready >/dev/null 2>&1; then
    HEALTHY=true
    break
  fi
  sleep 2
done

if [ "${HEALTHY}" = "true" ]; then
  echo "================================================================================"
  echo "✓ SUCCESS: Production database restored and verified healthy!"
  echo "  Active snapshot: $(basename "${TARGET_FILE}")"
  echo "================================================================================"
else
  echo "🚨 CRITICAL: API service failed to pass healthcheck after database restore!"
  echo "Dumping container logs:"
  ${COMPOSE_CMD} logs --tail=50 api
  exit 1
fi
