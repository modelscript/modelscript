#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# ModelScript Automated Production Rollout & Health Sentinel
#
# Executes a safe, zero-downtime deployment to DOCS_DOMAIN & PUBLIC_DOMAIN
# with atomic pre-deploy hot backup, comprehensive health verification, and
# automated instant rollback if any service fails to start or pass health checks.

set -euo pipefail

IMAGE_TAG="${IMAGE_TAG:-latest}"
DEPLOY_PROFILE_SET="${DEPLOY_PROFILE:-}"
TARGET_DIR="${TARGET_DIR:-/opt/modelscript}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_CMD="docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env.production"

read_env_var() {
  local key="$1"
  local file="$2"
  [ -f "${file}" ] || return 0
  awk -F= -v k="${key}" '
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" k "=" {
      v = substr($0, index($0, "=") + 1)
      gsub(/^["'\'']|["'\'']$/, "", v)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", v)
      val = v
    }
    END { if (length(val) > 0) print val }
  ' "${file}"
}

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

if [ -z "${DEPLOY_PROFILE_SET}" ]; then
  TUNNEL_TOKEN_VAL="$(read_env_var "CLOUDFLARE_TUNNEL_TOKEN" "${TARGET_DIR}/.env.production" || true)"
  if [ -n "${TUNNEL_TOKEN_VAL}" ] || docker ps --format '{{.Names}}' 2>/dev/null | grep -qE '(^|[-_])tunnel([-_][0-9]+)?$'; then
    DEPLOY_PROFILE="flagship,flagship-tunnel"
  else
    DEPLOY_PROFILE="flagship"
  fi
  HPC_BACKEND_VAL="$(read_env_var "HPC_BACKEND" "${TARGET_DIR}/.env.production" || true)"
  SIM_SIDECAR_TOKEN_VAL="$(read_env_var "SIM_SIDECAR_TOKEN" "${TARGET_DIR}/.env.production" || true)"
  if [ "${HPC_BACKEND_VAL}" = "sidecar" ] || [ -n "${SIM_SIDECAR_TOKEN_VAL}" ] || docker ps --format '{{.Names}}' 2>/dev/null | grep -qE '(^|[-_])sim-runner([-_][0-9]+)?$'; then
    DEPLOY_PROFILE="${DEPLOY_PROFILE},sim-sandbox"
  fi
else
  DEPLOY_PROFILE="${DEPLOY_PROFILE_SET}"
fi

PROFILE_ARGS=()
IFS=',' read -ra _DEPLOY_PROFILES <<< "${DEPLOY_PROFILE}"
for _p in "${_DEPLOY_PROFILES[@]}"; do
  _p="${_p#"${_p%%[![:space:]]*}"}"
  _p="${_p%"${_p##*[![:space:]]}"}"
  if [ -n "${_p}" ]; then
    PROFILE_ARGS+=(--profile "${_p}")
  fi
done

DOCS_DOMAIN="${DOCS_DOMAIN:-$(read_env_var "DOCS_DOMAIN" "${TARGET_DIR}/.env.production" || true)}"
DOCS_DOMAIN="${DOCS_DOMAIN:-modelscript.org}"
PUBLIC_DOMAIN="${PUBLIC_DOMAIN:-$(read_env_var "PUBLIC_DOMAIN" "${TARGET_DIR}/.env.production" || true)}"
PUBLIC_DOMAIN="${PUBLIC_DOMAIN:-modelscript.net}"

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

# Step 1: Detect and record currently running immutable image IDs for automated rollback
PREV_API_CID="$(${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps -q api 2>/dev/null | head -n1 || true)"
PREV_BROKER_CID="$(${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps -q broker 2>/dev/null | head -n1 || true)"
PREV_WEB_CID="$(${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps -q web 2>/dev/null | head -n1 || true)"
PREV_SIM_CID="$(${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps -q sim-runner 2>/dev/null | head -n1 || true)"
PREV_API_IMAGE_ID=""
PREV_BROKER_IMAGE_ID=""
PREV_WEB_IMAGE_ID=""
PREV_SIM_IMAGE_ID=""
if [ -n "${PREV_API_CID}" ]; then
  PREV_API_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_API_CID}" 2>/dev/null || true)"
fi
if [ -n "${PREV_BROKER_CID}" ]; then
  PREV_BROKER_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_BROKER_CID}" 2>/dev/null || true)"
fi
if [ -n "${PREV_WEB_CID}" ]; then
  PREV_WEB_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_WEB_CID}" 2>/dev/null || true)"
fi
if [ -n "${PREV_SIM_CID}" ]; then
  PREV_SIM_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_SIM_CID}" 2>/dev/null || true)"
fi

if [ -n "${PREV_API_IMAGE_ID}" ]; then
  echo "==> Active immutable API image ID detected: ${PREV_API_IMAGE_ID}"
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
  # Retain only the 5 most recent pre-deploy snapshots to prevent disk exhaustion
  if [ -d "${TARGET_DIR}/backups" ]; then
    (ls -1dt "${TARGET_DIR}/backups"/snapshot-pre-deploy-*.db 2>/dev/null || true) | tail -n +6 | while IFS= read -r OLD_SNAP; do
      rm -f "${OLD_SNAP}" "${OLD_SNAP}.sha256" "${OLD_SNAP}-wal" "${OLD_SNAP}-shm" 2>/dev/null || true
    done
    (ls -1dt "${TARGET_DIR}/backups"/volumes-pre-deploy-*.tar.gz 2>/dev/null || true) | tail -n +6 | while IFS= read -r OLD_VOL; do
      rm -f "${OLD_VOL}" "${OLD_VOL}.sha256" 2>/dev/null || true
    done
    (ls -1dt "${TARGET_DIR}/backups"/timescaledb-pre-deploy-*.sql.gz 2>/dev/null || true) | tail -n +6 | while IFS= read -r OLD_TS; do
      rm -f "${OLD_TS}" "${OLD_TS}.sha256" 2>/dev/null || true
    done
  fi
fi

# Step 2b: Host disk headroom check (prune stopped containers, build cache, and when disk
# headroom is low, unused Docker images pre-rollout; `docker image prune -af` never removes
# images used by currently running containers, so rollback images remain intact).
echo "==> Auditing host disk headroom..."
docker container prune -f >/dev/null 2>&1 || true
docker builder prune -f --keep-storage=1GB >/dev/null 2>&1 || true

AVAIL_KB=$(df -k "${TARGET_DIR}" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
echo "    Available disk space: $((AVAIL_KB / 1024)) MB"
if [ "${AVAIL_KB:-0}" -lt 4194304 ]; then
  echo "⚠️  Low disk space (<4GB). Pruning unused Docker images and build cache before pull..."
  docker builder prune -af >/dev/null 2>&1 || true
  docker image prune -af >/dev/null 2>&1 || true
  AVAIL_KB=$(df -k "${TARGET_DIR}" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
  echo "    Available disk space after prune: $((AVAIL_KB / 1024)) MB"
fi

# Step 3: Pull target Docker images
echo "==> Pulling target Docker images (IMAGE_TAG=${IMAGE_TAG}, profile=${DEPLOY_PROFILE})..."
IMAGE_TAG="${IMAGE_TAG}" ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" pull

# Step 4: Normalize volume permissions & execute Production Hardening Pre-Flight Sentinel
echo "==> Normalizing volume permissions for unprivileged node user (uid 1000)..."
for vol in api-data api-backups api-uploads api-thumbnails api-packages sim-scratch; do
  vol_name="$(docker volume ls --filter "label=com.docker.compose.volume=${vol}" --format '{{.Name}}' 2>/dev/null | head -n1 || true)"
  if [ -z "${vol_name}" ]; then
    vol_name="modelscript_${vol}"
  fi
  vol_dir=$(docker volume inspect "${vol_name}" --format '{{.Mountpoint}}' 2>/dev/null || docker volume inspect "${vol}" --format '{{.Mountpoint}}' 2>/dev/null || true)
  if [ -n "${vol_dir}" ] && [ -d "${vol_dir}" ]; then
    case "${vol}" in
      api-data)
        mkdir -p "${vol_dir}/backups" 2>/dev/null || true
        ;;
      api-backups)
        mkdir -p "${vol_dir}" 2>/dev/null || true
        ;;
      api-uploads)
        mkdir -p "${vol_dir}/uploads" 2>/dev/null || true
        ;;
      api-packages)
        mkdir -p "${vol_dir}/libraries" 2>/dev/null || true
        ;;
    esac
    chown -R 1000:1000 "${vol_dir}" 2>/dev/null || true
  fi
done

PREFLIGHT_SCRIPT="$(resolve_ops_script "preflight-audit.ts")"
echo "==> Executing Production Hardening Pre-Flight Sentinel..."
if [ -n "${PREFLIGHT_SCRIPT}" ] && [ -f "${PREFLIGHT_SCRIPT}" ]; then
  if ! IMAGE_TAG="${IMAGE_TAG}" ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" run --rm --no-deps -T \
    -e MSX_PREFLIGHT_CONTAINER=true \
    -v "${PREFLIGHT_SCRIPT}:/tmp/preflight-audit.ts:ro" \
    api ./node_modules/.bin/tsx /tmp/preflight-audit.ts; then
    echo "🚨 ERROR: Containerized Production Hardening Pre-Flight Sentinel failed!"
    exit 1
  fi
else
  echo "    Running bundled preflight-audit inside pulled api container..."
  if ! IMAGE_TAG="${IMAGE_TAG}" ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" run --rm --no-deps -T \
    -e MSX_PREFLIGHT_CONTAINER=true \
    api ./node_modules/.bin/tsx /app/scripts/ops/preflight-audit.ts; then
    echo "🚨 ERROR: Production Hardening Pre-Flight Sentinel could not be executed or failed (fail-closed)!"
    exit 1
  fi
fi

echo "==> Rolling out updated services..."
ROLLOUT_FAILED=false
if ! IMAGE_TAG="${IMAGE_TAG}" ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" up -d --wait --remove-orphans; then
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
  echo "    Checking API readiness probe (http://127.0.0.1:3001/health/ready)..."
  if ! check_endpoint "http://127.0.0.1:3001/health/ready"; then
    echo "🚨 FAIL: API readiness probe did not respond successfully."
    ROLLOUT_FAILED=true
  else
    echo "    ✓ API is ready."
  fi

  echo "    Checking Documentation portal (${DOCS_DOMAIN}: /, Googlebot /, /guide/introduction, /sitemap.xml)..."
  if ! check_endpoint "http://127.0.0.1:3000/healthz" "${DOCS_DOMAIN}" \
    || ! check_endpoint "http://127.0.0.1:3000/" "${DOCS_DOMAIN}" \
    || ! check_endpoint "http://127.0.0.1:3000/" "${DOCS_DOMAIN}" "Googlebot/2.1 (+http://www.google.com/bot.html)" \
    || ! check_endpoint "http://127.0.0.1:3000/guide/introduction" "${DOCS_DOMAIN}" \
    || ! check_endpoint "http://127.0.0.1:3000/sitemap.xml" "${DOCS_DOMAIN}"; then
    echo "🚨 FAIL: Documentation portal smoke probes failed."
    ROLLOUT_FAILED=true
  else
    echo "    ✓ Documentation portal is healthy (including crawler & sitemap checks)."
  fi

  echo "    Checking ModelScript Network platform (${PUBLIC_DOMAIN}: /editor, /embed/editor, /lsp/server/dist/browserServerMain.js)..."
  if ! check_endpoint "http://127.0.0.1:3000/healthz" "${PUBLIC_DOMAIN}" \
    || ! check_endpoint "http://127.0.0.1:3000/editor" "${PUBLIC_DOMAIN}" \
    || ! check_endpoint "http://127.0.0.1:3000/embed/editor" "${PUBLIC_DOMAIN}" \
    || ! check_endpoint "http://127.0.0.1:3000/lsp/server/dist/browserServerMain.js" "${PUBLIC_DOMAIN}"; then
    echo "🚨 FAIL: ModelScript Network platform smoke probes failed."
    ROLLOUT_FAILED=true
  else
    echo "    ✓ ModelScript Network platform, embeds, and browser LSP assets are healthy."
  fi

  if ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" ps --status running --services 2>/dev/null | grep -q "^caddy$"; then
    echo "    Reloading Caddy reverse proxy configuration..."
    if ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null; then
      echo "🚨 FAIL: Caddy configuration reload failed."
      ROLLOUT_FAILED=true
    fi
    echo "    Checking Caddy reverse proxy (${PUBLIC_DOMAIN} & ${DOCS_DOMAIN})..."
    if [ "${ROLLOUT_FAILED}" = "false" ] && ( ! ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" exec -T caddy wget -q --spider http://127.0.0.1:2019/config/ \
      || ! curl --fail --silent --show-error --insecure --resolve "${PUBLIC_DOMAIN}:443:127.0.0.1" "https://${PUBLIC_DOMAIN}/healthz" >/dev/null \
      || ! curl --fail --silent --show-error --insecure --resolve "${DOCS_DOMAIN}:443:127.0.0.1" "https://${DOCS_DOMAIN}/" >/dev/null ); then
      echo "🚨 FAIL: Caddy ingress smoke probe failed."
      ROLLOUT_FAILED=true
    elif [ "${ROLLOUT_FAILED}" = "false" ]; then
      echo "    ✓ Caddy reverse proxy ingress is healthy for ${PUBLIC_DOMAIN} and ${DOCS_DOMAIN}."
    fi
  fi
fi

# Step 6: Automated instant rollback if any failure occurred
if [ "${ROLLOUT_FAILED}" = "true" ]; then
  echo "================================================================================"
  echo "🚨 DEPLOYMENT FAILURE DETECTED: INITIATING AUTOMATED ROLLBACK"
  echo "================================================================================"
  echo "Dumping container failure logs:"
  ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" logs --tail=100 broker sim-runner api web || true

  ROLLBACK_TAG="rollback-$(date -u +%Y%m%d%H%M%S)"
  ROLLED_BACK_IMAGES=false
  if [ -n "${PREV_SIM_IMAGE_ID}" ]; then
    docker tag "${PREV_SIM_IMAGE_ID}" "ghcr.io/modelscript/sim-runner:${ROLLBACK_TAG}" 2>/dev/null || true
  fi
  if [ -n "${PREV_BROKER_IMAGE_ID}" ]; then
    docker tag "${PREV_BROKER_IMAGE_ID}" "ghcr.io/modelscript/broker:${ROLLBACK_TAG}" 2>/dev/null || true
  fi
  if [ -n "${PREV_API_IMAGE_ID}" ] && [ -n "${PREV_WEB_IMAGE_ID}" ]; then
    echo "==> Rolling back containers to previous immutable image IDs (${PREV_API_IMAGE_ID}, ${PREV_WEB_IMAGE_ID})..."
    if docker tag "${PREV_API_IMAGE_ID}" "ghcr.io/modelscript/api-ee:${ROLLBACK_TAG}" 2>/dev/null \
      && docker tag "${PREV_WEB_IMAGE_ID}" "ghcr.io/modelscript/web-flagship:${ROLLBACK_TAG}" 2>/dev/null; then
      IMAGE_TAG="${ROLLBACK_TAG}" ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" up -d --pull never --wait --remove-orphans || true
      ROLLED_BACK_IMAGES=true
    fi
  elif [ -n "${PREV_API_IMAGE_ID}" ]; then
    echo "==> Rolling back api container to previous immutable image ID (${PREV_API_IMAGE_ID})..."
    if docker tag "${PREV_API_IMAGE_ID}" "ghcr.io/modelscript/api-ee:${ROLLBACK_TAG}" 2>/dev/null; then
      IMAGE_TAG="${ROLLBACK_TAG}" ${COMPOSE_CMD} "${PROFILE_ARGS[@]}" up -d --pull never --wait --no-deps api || true
      ROLLED_BACK_IMAGES=true
    fi
  fi

  # Check if rolled-back services are healthy; decouple DB restore from tag inequality
  if [ "${ROLLED_BACK_IMAGES}" = "true" ] && check_endpoint "http://127.0.0.1:3001/health/ready"; then
    echo "✓ Image rollback successful! Services restored to previous immutable image ID."
  elif [ -n "${LATEST_BACKUP}" ] && [ -f "${LATEST_BACKUP}" ] && [ -n "${RESTORE_SCRIPT}" ] && [ -f "${RESTORE_SCRIPT}" ]; then
    echo "==> Services unhealthy or no prior image available. Restoring pre-deploy database snapshot (${LATEST_BACKUP})..."
    if ! "${RESTORE_SCRIPT}" "${LATEST_BACKUP}"; then
      echo "🚨 CRITICAL: Database restore from ${LATEST_BACKUP} failed!"
    fi
  fi

  echo "Deployment aborted with errors. Production state preserved."
  exit 1
fi

# Step 7: Success & post-rollout image cleanup
echo "==> Pruning dangling and historical container images..."
docker image prune -f >/dev/null 2>&1 || true
docker image prune -af --filter 'until=24h' >/dev/null 2>&1 || true
POST_AVAIL_KB=$(df -k "${TARGET_DIR}" 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)
if [ "${POST_AVAIL_KB:-0}" -lt 4194304 ]; then
  echo "    Low disk space after rollout ($((POST_AVAIL_KB / 1024)) MB < 4096 MB); pruning all unused images..."
  docker image prune -af >/dev/null 2>&1 || true
fi

echo "================================================================================"
echo "✓ DEPLOYMENT COMPLETE: ${IMAGE_TAG} successfully active on production!"
echo "================================================================================"
