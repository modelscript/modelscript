#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later

# scripts/ci/run-act.sh - Run GitHub Actions locally using act
set -eo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
BOLD='\033[1m'
NC='\033[0m'

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

RAW_ARGS=("$@")
ARGS=()

# 1. Check if a known event name is specified.
# If only options (like -j lint or -j test) are provided, default the event to 'pull_request'.
KNOWN_EVENTS=("pull_request" "pull_request_target" "push" "workflow_dispatch" "schedule" "release" "issues" "create" "delete")
HAS_EVENT=false
for arg in "${RAW_ARGS[@]}"; do
  for evt in "${KNOWN_EVENTS[@]}"; do
    if [ "$arg" = "$evt" ]; then
      HAS_EVENT=true
      break 2
    fi
  done
done

if [ "$HAS_EVENT" = false ]; then
  ARGS+=("pull_request")
fi
ARGS+=("${RAW_ARGS[@]}")

# Ensure act artifact cache directory exists for upload-artifact@v4
ACT_ARTIFACTS_DIR="${REPO_ROOT}/.cache/act-artifacts"
mkdir -p "$ACT_ARTIFACTS_DIR"

ACT_DEFAULT_OPTS=()

# 2. Enable local artifact server if not specified so actions/upload-artifact@v4 works
HAS_ARTIFACT_SERVER=false
for arg in "${ARGS[@]}"; do
  if [[ "$arg" == *"--artifact-server-path"* ]]; then
    HAS_ARTIFACT_SERVER=true
    break
  fi
done
if [ "$HAS_ARTIFACT_SERVER" = false ]; then
  ACT_DEFAULT_OPTS+=("--artifact-server-path" "$ACT_ARTIFACTS_DIR")
fi

# 2b. Cap concurrent jobs by default so 12+ matrix jobs don't stampede act's local artifactcache server
HAS_CONCURRENT_JOBS=false
for arg in "${ARGS[@]}"; do
  if [[ "$arg" == "--concurrent-jobs"* ]]; then
    HAS_CONCURRENT_JOBS=true
    break
  fi
done
if [ "$HAS_CONCURRENT_JOBS" = false ]; then
  ACT_DEFAULT_OPTS+=("--concurrent-jobs" "${ACT_CONCURRENT_JOBS:-2}")
fi

# 3. Provide a mock pull_request event payload if event file is not explicitly provided
HAS_EVENT_FILE=false
for arg in "${ARGS[@]}"; do
  if [[ "$arg" == "-e" ]] || [[ "$arg" == *"--eventpath"* ]]; then
    HAS_EVENT_FILE=true
    break
  fi
done
if [ "$HAS_EVENT_FILE" = false ]; then
  EVENT_FILE="${REPO_ROOT}/.github/act-event.json"
  ACT_DEFAULT_OPTS+=("-e" "$EVENT_FILE")
fi

# 4. Default to .github/workflows/ci.yml if no workflow file is explicitly specified
HAS_WORKFLOW=false
WORKFLOW_PATH="${REPO_ROOT}/.github/workflows/ci.yml"
for i in "${!ARGS[@]}"; do
  arg="${ARGS[$i]}"
  if [[ "$arg" == "-W" ]] || [[ "$arg" == "--workflows" ]]; then
    HAS_WORKFLOW=true
    if [ -n "${ARGS[$((i + 1))]:-}" ] && [ -f "${ARGS[$((i + 1))]}" ]; then
      WORKFLOW_PATH="${ARGS[$((i + 1))]}"
    fi
    break
  elif [[ "$arg" == --workflows=* ]]; then
    HAS_WORKFLOW=true
    candidate="${arg#--workflows=}"
    if [ -f "$candidate" ]; then
      WORKFLOW_PATH="$candidate"
    fi
    break
  fi
done
if [ "$HAS_WORKFLOW" = false ]; then
  ACT_DEFAULT_OPTS+=("-W" "$WORKFLOW_PATH")
fi

# 5. Compatibility shim for actions/upload-artifact@v7+ against act's local artifact server.
# act <= 0.2.99 rejects CreateArtifactRequest.mime_type (proto field 6), so strip data.mime_type
# in a local compat copy under .cache/act-compat/ without modifying the pinned workflow file.
HAS_UPLOAD_LOCAL_REPO=false
for arg in "${ARGS[@]}"; do
  if [[ "$arg" == *"actions/upload-artifact"* ]]; then
    HAS_UPLOAD_LOCAL_REPO=true
    break
  fi
done

if [ "$HAS_UPLOAD_LOCAL_REPO" = false ]; then
  UPLOAD_REFS=()
  if [ -f "$WORKFLOW_PATH" ]; then
    mapfile -t UPLOAD_REFS < <(grep -oE 'actions/upload-artifact@[^[:space:]"'\''#]+' "$WORKFLOW_PATH" | sed 's/^actions\/upload-artifact@//' | sort -u)
  fi
  if [ ${#UPLOAD_REFS[@]} -eq 0 ]; then
    UPLOAD_REFS=("cf430e030ddbb5b0abf93d22962f4752f3646cd9")
  fi

  ACT_ACTION_CACHE="${XDG_CACHE_HOME:-${HOME}/.cache}/act"
  for UPLOAD_REF in "${UPLOAD_REFS[@]}"; do
    COMPAT_DIR="${REPO_ROOT}/.cache/act-compat/actions-upload-artifact@${UPLOAD_REF}"
    UPLOAD_JS="${COMPAT_DIR}/dist/upload/index.js"
    if [ ! -f "$UPLOAD_JS" ]; then
      mkdir -p "$COMPAT_DIR"
      CACHE_SRC="${ACT_ACTION_CACHE}/actions-upload-artifact@${UPLOAD_REF}"
      if [ -f "${CACHE_SRC}/dist/upload/index.js" ]; then
        cp -a "${CACHE_SRC}/." "${COMPAT_DIR}/"
      else
        git -C "$COMPAT_DIR" init -q
        git -C "$COMPAT_DIR" fetch -q --depth 1 https://github.com/actions/upload-artifact "$UPLOAD_REF"
        git -C "$COMPAT_DIR" checkout -q FETCH_HEAD
      fi
    fi

    if [ ! -f "$UPLOAD_JS" ]; then
      echo -e "${RED}${BOLD}[ERROR]${NC} Failed to prepare actions/upload-artifact@${UPLOAD_REF} compat copy at ${COMPAT_DIR}." >&2
      exit 1
    fi

    node -e 'const fs=require("fs"),p=process.argv[1];let s=fs.readFileSync(p,"utf8");let changed=false;if(!s.includes("delete data.mime_type")){const t="const data = artifact_CreateArtifactRequest.toJson(request, {\n            useProtoFieldName: true,\n            emitDefaultValues: false,\n        });";if(!s.includes(t)){console.error("CreateArtifactRequest.toJson pattern not found in "+p);process.exit(1);}s=s.replace(t,t+"\n        if (data && typeof data === \"object\") delete data.mime_type;");changed=true;}if(!s.includes("pair.indexOf(\"=\")")){const q="const [name, value] = pair.split(\"=\", 2);";if(!s.includes(q)){console.error("simpleParseQueryParams pattern not found in "+p);process.exit(1);}s=s.replace(q,"const eqIdx = pair.indexOf(\"=\"); const name = eqIdx === -1 ? pair : pair.slice(0, eqIdx); const value = eqIdx === -1 ? undefined : pair.slice(eqIdx + 1);");changed=true;}if(changed)fs.writeFileSync(p,s);' "$UPLOAD_JS"

    if ! grep -q 'delete data.mime_type' "$UPLOAD_JS" || ! grep -q 'pair.indexOf("=")' "$UPLOAD_JS"; then
      echo -e "${RED}${BOLD}[ERROR]${NC} Failed to verify act compatibility patches in ${UPLOAD_JS}." >&2
      exit 1
    fi

    ACT_DEFAULT_OPTS+=("--local-repository" "actions/upload-artifact@${UPLOAD_REF}=${COMPAT_DIR}")
  done
fi

# 6. Compatibility shim for actions/setup-node@v7+ against act's artifactcache server.
# act lowercases stored cache keys (node-cache-linux-x64-...), whereas setup-node's cache-save
# checks `primaryKey === state` case-sensitively and re-uploads 396 MB on every job.
HAS_SETUP_NODE_LOCAL_REPO=false
for arg in "${ARGS[@]}"; do
  if [[ "$arg" == *"actions/setup-node"* ]]; then
    HAS_SETUP_NODE_LOCAL_REPO=true
    break
  fi
done

if [ "$HAS_SETUP_NODE_LOCAL_REPO" = false ]; then
  SETUP_NODE_REFS=()
  SETUP_NODE_SOURCES=()
  [ -f "$WORKFLOW_PATH" ] && SETUP_NODE_SOURCES+=("$WORKFLOW_PATH")
  [ -f "${REPO_ROOT}/.github/actions/setup-workspace/action.yml" ] && SETUP_NODE_SOURCES+=("${REPO_ROOT}/.github/actions/setup-workspace/action.yml")
  if [ ${#SETUP_NODE_SOURCES[@]} -gt 0 ]; then
    mapfile -t SETUP_NODE_REFS < <(grep -hoE 'actions/setup-node@[^[:space:]"'\''#]+' "${SETUP_NODE_SOURCES[@]}" | sed 's/^actions\/setup-node@//' | sort -u)
  fi
  if [ ${#SETUP_NODE_REFS[@]} -eq 0 ]; then
    SETUP_NODE_REFS=("949feb2413d6458794dcd2491c4babbbce0c15c1")
  fi

  ACT_ACTION_CACHE="${XDG_CACHE_HOME:-${HOME}/.cache}/act"
  for SETUP_NODE_REF in "${SETUP_NODE_REFS[@]}"; do
    SN_COMPAT_DIR="${REPO_ROOT}/.cache/act-compat/actions-setup-node@${SETUP_NODE_REF}"
    SN_CACHE_SAVE_JS="${SN_COMPAT_DIR}/dist/cache-save/index.js"
    if [ ! -f "$SN_CACHE_SAVE_JS" ]; then
      mkdir -p "$SN_COMPAT_DIR"
      SN_CACHE_SRC="${ACT_ACTION_CACHE}/actions-setup-node@${SETUP_NODE_REF}"
      if [ -f "${SN_CACHE_SRC}/dist/cache-save/index.js" ]; then
        cp -a "${SN_CACHE_SRC}/." "${SN_COMPAT_DIR}/"
      else
        git -C "$SN_COMPAT_DIR" init -q
        git -C "$SN_COMPAT_DIR" fetch -q --depth 1 https://github.com/actions/setup-node "$SETUP_NODE_REF"
        git -C "$SN_COMPAT_DIR" checkout -q FETCH_HEAD
      fi
    fi

    if [ ! -f "$SN_CACHE_SAVE_JS" ]; then
      echo -e "${RED}${BOLD}[ERROR]${NC} Failed to prepare actions/setup-node@${SETUP_NODE_REF} compat copy at ${SN_COMPAT_DIR}." >&2
      exit 1
    fi

    node -e 'const fs=require("fs"),p=process.argv[1];let s=fs.readFileSync(p,"utf8");if(!s.includes("primaryKey.toLowerCase() === state.toLowerCase()")){const t="if (primaryKey === state)";if(!s.includes(t)){console.error("primaryKey === state pattern not found in "+p);process.exit(1);}s=s.replace(t,"if (typeof primaryKey === \"string\" && typeof state === \"string\" && primaryKey.toLowerCase() === state.toLowerCase())");fs.writeFileSync(p,s);}' "$SN_CACHE_SAVE_JS"

    if ! grep -q 'primaryKey.toLowerCase() === state.toLowerCase()' "$SN_CACHE_SAVE_JS"; then
      echo -e "${RED}${BOLD}[ERROR]${NC} Failed to verify act compatibility patch in ${SN_CACHE_SAVE_JS}." >&2
      exit 1
    fi

    ACT_DEFAULT_OPTS+=("--local-repository" "actions/setup-node@${SETUP_NODE_REF}=${SN_COMPAT_DIR}")
  done
fi

FINAL_ARGS=("${ACT_DEFAULT_OPTS[@]}" "${ARGS[@]}")

# Execute via available runner
if command -v act >/dev/null 2>&1; then
  echo -e "${BLUE}${BOLD}[ACT]${NC} Running host binary 'act'..."
  exec act "${FINAL_ARGS[@]}"
elif command -v gh >/dev/null 2>&1 && gh extension list 2>/dev/null | grep -q "nektos/gh-act"; then
  echo -e "${BLUE}${BOLD}[ACT]${NC} Running via 'gh act' extension..."
  exec gh act "${FINAL_ARGS[@]}"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  echo -e "${YELLOW}${BOLD}[ACT]${NC} 'act' host binary not detected. Attempting to run via Docker..."
  echo -e "${YELLOW}${BOLD}[TIP]${NC} To run natively without Docker: ${BOLD}gh extension install nektos/gh-act${NC}\n"

  DOCKER_FLAGS=("--rm")
  if [ -t 0 ] && [ -t 1 ]; then
    DOCKER_FLAGS+=("-it")
  fi

  if docker run "${DOCKER_FLAGS[@]}" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$PWD:$PWD" \
    -w "$PWD" \
    nektos/act:latest "${FINAL_ARGS[@]}"; then
    exit 0
  fi
fi

echo -e "\n${RED}${BOLD}[ERROR]${NC} Could not execute 'act'."
echo -e "Please install 'act' using one of the following methods:"
echo -e "  1) ${BOLD}gh extension install nektos/gh-act${NC} (Recommended)"
echo -e "  2) ${BOLD}curl -fsSL https://raw.githubusercontent.com/nektos/act/master/install.sh | sudo bash -s -- -b /usr/local/bin${NC}"
echo -e "  3) Use the native local runner instead: ${BOLD}npm run ci:local${NC}"
exit 1
