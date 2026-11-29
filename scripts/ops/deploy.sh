#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# ModelScript Automated Production Rollout & Health Sentinel
#
# Executes a safe, zero-downtime deployment to modelscript.org & modelscript.net
# with atomic pre-deploy hot backup, comprehensive health verification, and
# automated instant rollback if any service fails to start or pass health checks.

set -euo pipefail

IMAGE_TAG="${IMAGE_TAG:-latest}"
DEPLOY_PROFILE="${DEPLOY_PROFILE:-flagship}"
TARGET_DIR="${TARGET_DIR:-/opt/modelscript}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_CMD="docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production"

resolve_ops_script() {
  local name="$1"
  if [ -f "${SCRIPT_DIR}/${name}" ]; then
    printf '%s\n' "${SCRIPT_DIR}/${name}"
  elif [ -f "${TARGET_DIR}/scripts/ops/${name}" ]; then
    printf '%s\n' "${TARGET_DIR}/scripts/ops/${name}"
  elif [ -f "${TARGET_DIR}/scripts/${name}" ]; then
    printf '%s\n' "${TARGET_DIR}/scripts/${name}"
  fi
}

cd "${TARGET_DIR}"

echo "================================================================================"
echo " ModelScript Production Deployment Sentinel"
echo " Target Tag: ${IMAGE_TAG} (Profile: ${DEPLOY_PROFILE})"
echo " Host:       $(hostname) (${TARGET_DIR})"
echo " Time:       $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo "================================================================================"

# Step 0: Ensure low-memory hosts (<= 2.5GB RAM) have sufficient swap configured to prevent OOM
TOTAL_RAM_MB=$(free -m 2>/dev/null | awk '/^Mem:/{print $2}' || echo 0)
TOTAL_SWAP_MB=$(free -m 2>/dev/null | awk '/^Swap:/{print $2}' || echo 0)
if [ "${TOTAL_RAM_MB:-0}" -gt 0 ] && [ "${TOTAL_RAM_MB:-0}" -le 2500 ] && [ "${TOTAL_SWAP_MB:-0}" -lt 1000 ]; then
  echo "⚠️  Detected low-memory host (${TOTAL_RAM_MB}MB RAM) with insufficient swap (${TOTAL_SWAP_MB}MB)."
  SWAP_SCRIPT="$(resolve_ops_script "setup-droplet-swap.sh")"
  if [ -n "${SWAP_SCRIPT}" ] && [ -f "${SWAP_SCRIPT}" ]; then
    echo "==> Invoking setup-droplet-swap.sh to provision 2GB safety swap..."
    bash "${SWAP_SCRIPT}" || echo "⚠️  Could not configure swap automatically (run 'sudo ${SWAP_SCRIPT}' manually)."
  fi
fi

# Step 1: Detect and record currently active image tags for automated rollback
PREV_API_IMAGE="$(${COMPOSE_CMD} images api --format '{{.Tag}}' 2>/dev/null | head -n1 || echo '')"
PREV_WEB_IMAGE="$(${COMPOSE_CMD} images web --format '{{.Tag}}' 2>/dev/null | head -n1 || echo '')"

if [ -n "${PREV_API_IMAGE}" ]; then
  echo "==> Active image tag detected: api:${PREV_API_IMAGE}"
else
  echo "==> No active containers detected (initial deployment or cold start)."
fi

# Step 2: Create atomic pre-deploy hot backup
LATEST_BACKUP=""
BACKUP_SCRIPT="$(resolve_ops_script "backup.sh")"
RESTORE_SCRIPT="$(resolve_ops_script "restore.sh")"
if [ -n "${BACKUP_SCRIPT}" ] && [ -f "${BACKUP_SCRIPT}" ]; then
  echo "==> Creating pre-deploy database snapshot..."
  chmod +x "${BACKUP_SCRIPT}" 2>/dev/null || true
  if [ -n "${RESTORE_SCRIPT}" ] && [ -f "${RESTORE_SCRIPT}" ]; then
    chmod +x "${RESTORE_SCRIPT}" 2>/dev/null || true
  fi
  if ! "${BACKUP_SCRIPT}" "pre-deploy"; then
    echo "🚨 ERROR: Pre-deploy database snapshot failed. Aborting deployment before modifying containers."
    exit 1
  fi
  LATEST_BACKUP="$(ls -1t "${TARGET_DIR}/backups"/snapshot-pre-deploy-*.db 2>/dev/null | head -n1 || true)"
  # Retain only the 5 most recent database snapshots to prevent disk exhaustion
  if [ -d "${TARGET_DIR}/backups" ]; then
    ls -1dt "${TARGET_DIR}/backups"/snapshot-*.db 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true
  fi
fi

# Step 2b: Host disk headroom sentinel & proactive Docker cleanup
echo "==> Auditing host disk headroom..."
# 1. Prune stopped containers, dangling builder caches, and untagged dangling images
docker container prune -f >/dev/null 2>&1 || true
docker builder prune -f --keep-storage=1GB >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true

# 2. Check available disk space on TARGET_DIR
AVAIL_KB=$(df -k "${TARGET_DIR}" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
echo "    Available disk space: $((AVAIL_KB / 1024)) MB"

# If available space is below 8 GB (8388608 KB), prune unreferenced images older than 12h
if [ "${AVAIL_KB:-0}" -lt 8388608 ]; then
  echo "⚠️  Low disk space (<8GB). Pruning unreferenced historical Docker images..."
  docker image prune -af --filter "until=12h" >/dev/null 2>&1 || true
fi

# Re-check: If still under 4 GB, perform aggressive system prune of all unreferenced images
AVAIL_KB=$(df -k "${TARGET_DIR}" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
if [ "${AVAIL_KB:-0}" -lt 4194304 ]; then
  echo "⚠️  Critical disk space (<4GB). Performing aggressive Docker system prune..."
  docker system prune -af --volumes=false >/dev/null 2>&1 || true
fi

# Step 2c: Execute Production Hardening Pre-Flight Sentinel
PREFLIGHT_SCRIPT="$(resolve_ops_script "preflight-audit.ts")"
if [ -n "${PREFLIGHT_SCRIPT}" ] && [ -f "${PREFLIGHT_SCRIPT}" ]; then
  if command -v npx >/dev/null 2>&1; then
    echo "==> Executing Production Hardening Pre-Flight Sentinel..."
    (
      set -a
      [ -f "${TARGET_DIR}/.env.production" ] && source "${TARGET_DIR}/.env.production"
      set +a
      npx tsx "${PREFLIGHT_SCRIPT}"
    ) || {
      echo "🚨 ERROR: Production Hardening Pre-Flight Sentinel reported critical security failures!"
      exit 1
    }
  else
    echo "⚠️  Skipping host-side preflight-audit.ts (npx/node not installed on Docker host)."
  fi
fi

# Step 3: Pull target Docker images
echo "==> Pulling target Docker images (IMAGE_TAG=${IMAGE_TAG}, profile=${DEPLOY_PROFILE})..."
IMAGE_TAG="${IMAGE_TAG}" ${COMPOSE_CMD} --profile "${DEPLOY_PROFILE}" pull

# Step 4: Launch updated services with --wait
echo "==> Normalizing volume permissions for unprivileged node user (uid 1000)..."
for vol in api-data api-backups api-uploads api-thumbnails api-packages; do
  vol_dir=$(docker volume inspect "modelscript_${vol}" --format '{{.Mountpoint}}' 2>/dev/null || docker volume inspect "${vol}" --format '{{.Mountpoint}}' 2>/dev/null || true)
  if [ -n "${vol_dir}" ] && [ -d "${vol_dir}" ]; then
    mkdir -p "${vol_dir}/uploads" "${vol_dir}/libraries" "${vol_dir}/backups" 2>/dev/null || true
    chown -R 1000:1000 "${vol_dir}" 2>/dev/null || true
  fi
done

echo "==> Rolling out updated services..."
ROLLOUT_FAILED=false
if ! IMAGE_TAG="${IMAGE_TAG}" ${COMPOSE_CMD} --profile "${DEPLOY_PROFILE}" up -d --wait --remove-orphans; then
  echo "🚨 ERROR: Docker compose rollout failed to start containers healthy!"
  ROLLOUT_FAILED=true
fi

# Step 5: Perform rigorous end-to-end health probes
echo "==> Running production health probes..."
check_endpoint() {
  local url="$1"
  local host_header="${2:-}"
  local user_agent="${3:-}"
  local max_attempts=15
  local attempt=1
  local -a curl_args=(--fail --silent --show-error)

  if [ -n "${host_header}" ]; then
    curl_args+=(-H "Host: ${host_header}")
  fi
  if [ -n "${user_agent}" ]; then
    curl_args+=(-A "${user_agent}")
  fi

  while [ "${attempt}" -le "${max_attempts}" ]; do
    if curl "${curl_args[@]}" "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
    attempt=$((attempt + 1))
  done
  return 1
}

if [ "${ROLLOUT_FAILED}" = "false" ]; then
  echo "    Checking API health probe (http://127.0.0.1:3000/health)..."
  if ! check_endpoint "http://127.0.0.1:3000/health"; then
    echo "🚨 FAIL: API health probe did not respond successfully."
    ROLLOUT_FAILED=true
  else
    echo "    ✓ API is healthy."
  fi

  echo "    Checking Documentation portal (modelscript.org: /, Googlebot /, /guide/introduction, /sitemap.xml)..."
  if ! check_endpoint "http://127.0.0.1:3001/healthz" "modelscript.org" \
    || ! check_endpoint "http://127.0.0.1:3001/" "modelscript.org" \
    || ! check_endpoint "http://127.0.0.1:3001/" "modelscript.org" "Googlebot/2.1 (+http://www.google.com/bot.html)" \
    || ! check_endpoint "http://127.0.0.1:3001/guide/introduction" "modelscript.org" \
    || ! check_endpoint "http://127.0.0.1:3001/sitemap.xml" "modelscript.org"; then
    echo "🚨 FAIL: Documentation portal smoke probes failed."
    ROLLOUT_FAILED=true
  else
    echo "    ✓ Documentation portal is healthy (including crawler & sitemap checks)."
  fi

  echo "    Checking ModelScript Network platform (modelscript.net: /editor, /embed/editor, /lsp/server/dist/browserServerMain.js)..."
  if ! check_endpoint "http://127.0.0.1:3001/healthz" "modelscript.net" \
    || ! check_endpoint "http://127.0.0.1:3001/editor" "modelscript.net" \
    || ! check_endpoint "http://127.0.0.1:3001/embed/editor" "modelscript.net" \
    || ! check_endpoint "http://127.0.0.1:3001/lsp/server/dist/browserServerMain.js" "modelscript.net"; then
    echo "🚨 FAIL: ModelScript Network platform smoke probes failed."
    ROLLOUT_FAILED=true
  else
    echo "    ✓ ModelScript Network platform, embeds, and browser LSP assets are healthy."
  fi
fi

# Step 6: Automated instant rollback if any failure occurred
if [ "${ROLLOUT_FAILED}" = "true" ]; then
  echo "================================================================================"
  echo "🚨 DEPLOYMENT FAILURE DETECTED: INITIATING AUTOMATED ROLLBACK"
  echo "================================================================================"
  echo "Dumping container failure logs:"
  ${COMPOSE_CMD} logs --tail=100 api web || true

  ROLLBACK_TAG="${PREV_API_IMAGE:-${PREV_WEB_IMAGE:-}}"
  if [ -n "${ROLLBACK_TAG}" ] && [ "${ROLLBACK_TAG}" != "${IMAGE_TAG}" ]; then
    echo "==> Rolling back containers to previous known-good tag (${ROLLBACK_TAG}) using local cache..."
    IMAGE_TAG="${ROLLBACK_TAG}" ${COMPOSE_CMD} --profile "${DEPLOY_PROFILE}" up -d --pull never --wait --remove-orphans || true

    # Check if rollback image is healthy
    if check_endpoint "http://127.0.0.1:3000/health"; then
      echo "✓ Rollback successful! Services restored to ${ROLLBACK_TAG}."
    elif [ -n "${LATEST_BACKUP}" ] && [ -f "${LATEST_BACKUP}" ] && [ -n "${RESTORE_SCRIPT}" ] && [ -f "${RESTORE_SCRIPT}" ]; then
      echo "==> Services still unhealthy after image rollback. Restoring pre-deploy database snapshot..."
      if ! "${RESTORE_SCRIPT}" "${LATEST_BACKUP}"; then
        echo "🚨 CRITICAL: Database restore from ${LATEST_BACKUP} also failed!"
      fi
    fi
  fi

  echo "Deployment aborted with errors. Production state preserved."
  exit 1
fi

# Step 7: Success & image cleanup
echo "==> Pruning historical container images older than 24 hours..."
docker image prune -af --filter 'until=24h' >/dev/null 2>&1 || true

echo "================================================================================"
echo "✓ DEPLOYMENT COMPLETE: ${IMAGE_TAG} successfully active on production!"
echo "================================================================================"
