#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# ModelScript Production Database Snapshot Utility
#
# Creates an atomic, online SQLite VACUUM INTO snapshot of the production
# database, saves it with SHA-256 checksums on the host filesystem, and
# automatically prunes historical snapshots according to retention policy.

set -euo pipefail
umask 077

if [ -n "${BACKUP_S3_BUCKET:-}" ] && ! command -v aws >/dev/null 2>&1; then
  echo "ERROR: BACKUP_S3_BUCKET is configured ('${BACKUP_S3_BUCKET}'), but 'aws' CLI was not found in PATH (fail-closed)." >&2
  exit 1
fi

LABEL="${1:-manual}"
TARGET_DIR="${TARGET_DIR:-/opt/modelscript}"
BACKUP_DIR="${TARGET_DIR}/backups"
RETENTION_COUNT="${RETENTION_COUNT:-14}"

mkdir -p "${BACKUP_DIR}"
cd "${TARGET_DIR}"

DEPLOY_PROFILE="${DEPLOY_PROFILE:-flagship,historian}"
PROFILE_ARGS=()
IFS=',' read -ra _BACKUP_PROFILES <<< "${DEPLOY_PROFILE}"
for _p in "${_BACKUP_PROFILES[@]}"; do
  _p="${_p#"${_p%%[![:space:]]*}"}"
  _p="${_p%"${_p##*[![:space:]]}"}"
  if [ -n "${_p}" ]; then
    PROFILE_ARGS+=(--profile "${_p}")
  fi
done

TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
SAFE_LABEL="$(printf '%s' "${LABEL}" | tr -cd 'a-zA-Z0-9_-' | cut -c 1-24)"
FILENAME="snapshot-${SAFE_LABEL}-${TIMESTAMP}.db"
HOST_BACKUP_PATH="${BACKUP_DIR}/${FILENAME}"

echo "==> Creating production database snapshot (${FILENAME})..."

COMPOSE_CMD="docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production"

upload_backup_to_s3() {
  local local_file="$1"
  local remote_name
  remote_name="$(basename "${local_file}")"
  if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
    local s3_prefix="${BACKUP_S3_PREFIX:-database-backups}"
    echo "==> Replicating snapshot to offsite S3 storage (s3://${BACKUP_S3_BUCKET}/${s3_prefix}/${remote_name})..."
    if command -v aws >/dev/null 2>&1; then
      aws s3 cp "${local_file}" "s3://${BACKUP_S3_BUCKET}/${s3_prefix}/${remote_name}" --sse AES256 --quiet
      aws s3 cp "${local_file}.sha256" "s3://${BACKUP_S3_BUCKET}/${s3_prefix}/${remote_name}.sha256" --sse AES256 --quiet
      echo "✓ Offsite S3 replication completed successfully."
    else
      echo "ERROR: BACKUP_S3_BUCKET is configured, but 'aws' CLI is missing (fail-closed)." >&2
      exit 1
    fi
  fi
}

resolve_docker_volume_path() {
  local vol="$1"
  local vol_name=""
  vol_name="$(docker volume ls --filter "label=com.docker.compose.volume=${vol}" --format '{{.Name}}' 2>/dev/null | head -n1 || true)"
  if [ -z "${vol_name}" ]; then
    if docker volume inspect "modelscript_${vol}" >/dev/null 2>&1; then
      vol_name="modelscript_${vol}"
    elif docker volume inspect "${vol}" >/dev/null 2>&1; then
      vol_name="${vol}"
    fi
  fi
  if [ -n "${vol_name}" ]; then
    docker volume inspect "${vol_name}" --format '{{.Mountpoint}}' 2>/dev/null || true
  fi
}

SQLITE_BACKED_UP=false

# Method 1: If API container is running, perform hot atomic VACUUM INTO
if ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -q "^api$"; then
  echo "    API container is running. Executing online SQLite checkpoint and VACUUM INTO..."
  ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T api node -e '
    const fs = require("node:fs");
    const Database = require(require.resolve("better-sqlite3", { paths: ["/app/apps/api", "/app"] }));
    const backupDir = "/app/apps/api/data/backups";
    fs.mkdirSync(backupDir, { recursive: true });
    const targetPath = backupDir + "/" + process.argv[1];
    const db = new Database("/app/apps/api/data/modelscript.db");
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.prepare("VACUUM INTO ?").run(targetPath);
    } finally {
      db.close();
    }
  ' "${FILENAME}"

  # Copy snapshot from container volume to persistent host directory, then remove container temp file
  ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" cp "api:/app/apps/api/data/backups/${FILENAME}" "${HOST_BACKUP_PATH}"
  ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T api rm -f "/app/apps/api/data/backups/${FILENAME}" >/dev/null 2>&1 || true
  SQLITE_BACKED_UP=true
else
  # Method 2: Cold backup via Docker volume mount
  echo "    API container is not running. Locating api-data volume mount..."
  VOLUME_PATH="$(resolve_docker_volume_path "api-data")"

  if [ -n "${VOLUME_PATH}" ] && [ -f "${VOLUME_PATH}/modelscript.db" ]; then
    echo "    Creating copy from volume mountpoint: ${VOLUME_PATH}..."
    cp -p "${VOLUME_PATH}/modelscript.db" "${HOST_BACKUP_PATH}"
    if [ -f "${VOLUME_PATH}/modelscript.db-wal" ]; then
      cp -p "${VOLUME_PATH}/modelscript.db-wal" "${HOST_BACKUP_PATH}-wal"
    fi
    SQLITE_BACKED_UP=true
  else
    echo "    Warning: No active SQLite database found to back up (fresh deployment)."
  fi
fi

if [ "${SQLITE_BACKED_UP}" = "true" ]; then
  # Verify snapshot file exists and is non-empty
  if [ ! -s "${HOST_BACKUP_PATH}" ]; then
    echo "ERROR: Snapshot creation failed or output file is empty: ${HOST_BACKUP_PATH}"
    exit 1
  fi

  # Generate SHA-256 checksum sidecar
  sha256sum "${HOST_BACKUP_PATH}" | awk '{print $1}' > "${HOST_BACKUP_PATH}.sha256"

  FILE_SIZE="$(du -h "${HOST_BACKUP_PATH}" | cut -f1)"
  echo "✓ Snapshot created successfully: ${HOST_BACKUP_PATH} (${FILE_SIZE})"

  upload_backup_to_s3 "${HOST_BACKUP_PATH}"

  # Prune historical snapshots beyond RETENTION_COUNT
  EXISTING_COUNT="$( (ls -1t "${BACKUP_DIR}"/snapshot-*.db 2>/dev/null || true) | wc -l )"
  if [ "${EXISTING_COUNT}" -gt "${RETENTION_COUNT}" ]; then
    echo "==> Pruning historical snapshots (keeping ${RETENTION_COUNT} most recent)..."
    ls -1t "${BACKUP_DIR}"/snapshot-*.db | tail -n +$((RETENTION_COUNT + 1)) | while IFS= read -r OLD_FILE; do
      echo "    Removing obsolete backup: $(basename "${OLD_FILE}")"
      rm -f "${OLD_FILE}" "${OLD_FILE}.sha256" "${OLD_FILE}-wal" "${OLD_FILE}-shm"
    done
  fi

  echo "BACKUP_FILE=${FILENAME}"
fi

# Method 3: If TimescaleDB container is running, also back up modelscript_historian via pg_dump
if ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -q "^timescaledb$"; then
  TIMESCALE_FILENAME="timescaledb-${SAFE_LABEL}-${TIMESTAMP}.sql.gz"
  TIMESCALE_BACKUP_PATH="${BACKUP_DIR}/${TIMESCALE_FILENAME}"
  echo "==> TimescaleDB container is running. Dumping modelscript_historian (${TIMESCALE_FILENAME})..."
  if ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T timescaledb sh -c \
    'PGPASSWORD="${POSTGRES_PASSWORD:-}" pg_dump -U "${POSTGRES_USER:-modelscript}" -d "${POSTGRES_DB:-modelscript_historian}" --no-owner --no-acl' \
    | gzip -c > "${TIMESCALE_BACKUP_PATH}"; then
    rm -f "${TIMESCALE_BACKUP_PATH}"
    echo "ERROR: TimescaleDB pg_dump failed." >&2
    exit 1
  fi

  if [ ! -s "${TIMESCALE_BACKUP_PATH}" ]; then
    rm -f "${TIMESCALE_BACKUP_PATH}"
    echo "ERROR: TimescaleDB backup file is empty: ${TIMESCALE_BACKUP_PATH}" >&2
    exit 1
  fi

  sha256sum "${TIMESCALE_BACKUP_PATH}" | awk '{print $1}' > "${TIMESCALE_BACKUP_PATH}.sha256"
  TS_FILE_SIZE="$(du -h "${TIMESCALE_BACKUP_PATH}" | cut -f1)"
  echo "✓ TimescaleDB snapshot created: ${TIMESCALE_BACKUP_PATH} (${TS_FILE_SIZE})"

  upload_backup_to_s3 "${TIMESCALE_BACKUP_PATH}"

  TS_EXISTING_COUNT="$( (ls -1t "${BACKUP_DIR}"/timescaledb-*.sql.gz 2>/dev/null || true) | wc -l )"
  if [ "${TS_EXISTING_COUNT}" -gt "${RETENTION_COUNT}" ]; then
    echo "==> Pruning historical TimescaleDB snapshots (keeping ${RETENTION_COUNT} most recent)..."
    ls -1t "${BACKUP_DIR}"/timescaledb-*.sql.gz | tail -n +$((RETENTION_COUNT + 1)) | while IFS= read -r OLD_TS_FILE; do
      echo "    Removing obsolete TimescaleDB backup: $(basename "${OLD_TS_FILE}")"
      rm -f "${OLD_TS_FILE}" "${OLD_TS_FILE}.sha256"
    done
  fi

  echo "TIMESCALE_BACKUP_FILE=${TIMESCALE_FILENAME}"
fi

# Method 4: Optional backup of asset/package Docker volumes (api-uploads, api-thumbnails, api-packages)
VOLUMES_FILENAME="volumes-${SAFE_LABEL}-${TIMESTAMP}.tar.gz"
VOLUMES_BACKUP_PATH="${BACKUP_DIR}/${VOLUMES_FILENAME}"
VOLUMES_TMP_TAR="${VOLUMES_BACKUP_PATH%.gz}"
VOLUMES_FOUND=0

rm -f "${VOLUMES_TMP_TAR}"
for vol in api-uploads api-thumbnails api-packages; do
  vol_path="$(resolve_docker_volume_path "${vol}")"
  if [ -n "${vol_path}" ] && [ -d "${vol_path}" ]; then
    if [ "${VOLUMES_FOUND}" -eq 0 ]; then
      tar -cf "${VOLUMES_TMP_TAR}" --transform="s,^\.,${vol},S" -C "${vol_path}" .
    else
      tar -rf "${VOLUMES_TMP_TAR}" --transform="s,^\.,${vol},S" -C "${vol_path}" .
    fi
    VOLUMES_FOUND=$((VOLUMES_FOUND + 1))
  fi
done

if [ "${VOLUMES_FOUND}" -gt 0 ] && [ -f "${VOLUMES_TMP_TAR}" ]; then
  gzip -f "${VOLUMES_TMP_TAR}"
  if [ ! -s "${VOLUMES_BACKUP_PATH}" ]; then
    rm -f "${VOLUMES_BACKUP_PATH}"
    echo "ERROR: Volume archive creation failed or output file is empty: ${VOLUMES_BACKUP_PATH}" >&2
    exit 1
  fi

  sha256sum "${VOLUMES_BACKUP_PATH}" | awk '{print $1}' > "${VOLUMES_BACKUP_PATH}.sha256"
  VOL_FILE_SIZE="$(du -h "${VOLUMES_BACKUP_PATH}" | cut -f1)"
  echo "✓ Volume archive created: ${VOLUMES_BACKUP_PATH} (${VOL_FILE_SIZE}, ${VOLUMES_FOUND} volume(s))"

  upload_backup_to_s3 "${VOLUMES_BACKUP_PATH}"

  VOL_EXISTING_COUNT="$( (ls -1t "${BACKUP_DIR}"/volumes-*.tar.gz 2>/dev/null || true) | wc -l )"
  if [ "${VOL_EXISTING_COUNT}" -gt "${RETENTION_COUNT}" ]; then
    echo "==> Pruning historical volume archives (keeping ${RETENTION_COUNT} most recent)..."
    ls -1t "${BACKUP_DIR}"/volumes-*.tar.gz | tail -n +$((RETENTION_COUNT + 1)) | while IFS= read -r OLD_VOL_FILE; do
      echo "    Removing obsolete volume archive: $(basename "${OLD_VOL_FILE}")"
      rm -f "${OLD_VOL_FILE}" "${OLD_VOL_FILE}.sha256"
    done
  fi

  echo "VOLUMES_BACKUP_FILE=${VOLUMES_FILENAME}"
else
  rm -f "${VOLUMES_TMP_TAR}"
fi
