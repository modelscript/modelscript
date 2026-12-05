#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Build SUNDIALS + SuiteSparse KLU to WebAssembly via Emscripten.
#
# Prerequisites:
#   - Emscripten SDK (emsdk) installed and activated
#   - cmake, make available on PATH
#
# This script:
#   1. Downloads & builds SuiteSparse (SuiteSparse_config, AMD, COLAMD, BTF, KLU)
#   2. Downloads SUNDIALS v7.2.0 and compiles cvodes, idas, kinsol with KLU enabled
#   3. Compiles src/wasm/sundials_wasm.c against these libraries
#   4. Emits sundials.wasm + sundials.js into src/wasm/ (and dist/wasm/ if present)
#
# Usage:
#   bash scripts/build-sundials.sh

set -euo pipefail

SUNDIALS_VERSION="7.2.0"
SUNDIALS_URL="https://github.com/LLNL/sundials/releases/download/v${SUNDIALS_VERSION}/sundials-${SUNDIALS_VERSION}.tar.gz"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$PACKAGE_DIR/src/solvers"
BUILD_DIR="$PACKAGE_DIR/.build/sundials"
WASM_DIR="$PACKAGE_DIR/src/wasm"

# Verify Emscripten is available
if ! command -v emcc &>/dev/null; then
  echo "ERROR: emcc not found. Please install and activate the Emscripten SDK."
  echo "  https://emscripten.org/docs/getting_started/downloads.html"
  exit 1
fi

echo "=== Building SUNDIALS ${SUNDIALS_VERSION} for WebAssembly ==="

# ── Step 1: Download & Build SuiteSparse (KLU) ──
SUITESPARSE_VERSION="5.13.0"
SUITESPARSE_URL="https://github.com/DrTimothyAldenDavis/SuiteSparse/archive/refs/tags/v${SUITESPARSE_VERSION}.tar.gz"

mkdir -p "$BUILD_DIR"
if [ ! -f "$BUILD_DIR/SuiteSparse-${SUITESPARSE_VERSION}.tar.gz" ]; then
  echo "Downloading SuiteSparse ${SUITESPARSE_VERSION}..."
  curl -C - --retry 5 --retry-delay 2 -L -o "$BUILD_DIR/SuiteSparse-${SUITESPARSE_VERSION}.tar.gz" "$SUITESPARSE_URL"
fi

if [ ! -d "$BUILD_DIR/SuiteSparse-${SUITESPARSE_VERSION}" ]; then
  echo "Extracting SuiteSparse..."
  tar -xzf "$BUILD_DIR/SuiteSparse-${SUITESPARSE_VERSION}.tar.gz" -C "$BUILD_DIR"
fi

SUITESPARSE_SRC="$BUILD_DIR/SuiteSparse-${SUITESPARSE_VERSION}"

echo "Building SuiteSparse static libraries for WASM..."
for lib in SuiteSparse_config AMD COLAMD BTF KLU; do
  if [ ! -f "$SUITESPARSE_SRC/$lib/Lib/lib${lib,,}.a" ] && [ ! -f "$SUITESPARSE_SRC/$lib/Lib/lib${lib}.a" ] && [ ! -f "$SUITESPARSE_SRC/$lib/libsuitesparseconfig.a" ]; then
    echo "  -> Building $lib..."
    emmake make -C "$SUITESPARSE_SRC/$lib" static CC=emcc CXX=em++ AR=emar RANLIB=emranlib -j"$(nproc)"
  fi
done

# Prepare SuiteSparse install structure for SUNDIALS
SUITESPARSE_INSTALL="$BUILD_DIR/suitesparse_install"
mkdir -p "$SUITESPARSE_INSTALL/include" "$SUITESPARSE_INSTALL/lib"
find "$SUITESPARSE_SRC" -name "*.h" -exec cp {} "$SUITESPARSE_INSTALL/include" \;
find "$SUITESPARSE_SRC" -name "*.a" -exec cp {} "$SUITESPARSE_INSTALL/lib" \;

# ── Step 2: Download SUNDIALS ──
mkdir -p "$BUILD_DIR"
if [ ! -f "$BUILD_DIR/sundials-${SUNDIALS_VERSION}.tar.gz" ]; then
  echo "Downloading SUNDIALS ${SUNDIALS_VERSION}..."
  curl -C - --retry 5 --retry-delay 2 -L -o "$BUILD_DIR/sundials-${SUNDIALS_VERSION}.tar.gz" "$SUNDIALS_URL"
fi

if [ ! -d "$BUILD_DIR/sundials-${SUNDIALS_VERSION}" ]; then
  echo "Extracting..."
  tar -xzf "$BUILD_DIR/sundials-${SUNDIALS_VERSION}.tar.gz" -C "$BUILD_DIR"
fi

SUNDIALS_SRC="$BUILD_DIR/sundials-${SUNDIALS_VERSION}"
SUNDIALS_BUILD="$BUILD_DIR/build"
SUNDIALS_INSTALL="$BUILD_DIR/install"

# ── Step 3: Configure and build SUNDIALS with Emscripten ──
echo "Configuring SUNDIALS with Emscripten..."
mkdir -p "$SUNDIALS_BUILD"

emcmake cmake -S "$SUNDIALS_SRC" -B "$SUNDIALS_BUILD" \
  -DCMAKE_INSTALL_PREFIX="$SUNDIALS_INSTALL" \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DBUILD_STATIC_LIBS=ON \
  -DSUNDIALS_BUILD_WITH_MONITORING=OFF \
  -DEXAMPLES_ENABLE=OFF \
  -DBUILD_CVODES=ON \
  -DBUILD_IDAS=ON \
  -DBUILD_KINSOL=ON \
  -DBUILD_ARKODE=OFF \
  -DBUILD_CPODES=OFF \
  -DBUILD_TESTING=OFF \
  -DSUNDIALS_PRECISION=double \
  -DSUNDIALS_INDEX_SIZE=32 \
  -DENABLE_KLU=ON \
  -DKLU_INCLUDE_DIR="$SUITESPARSE_INSTALL/include" \
  -DKLU_LIBRARY_DIR="$SUITESPARSE_INSTALL/lib" \
  -DKLU_LIBRARY="$SUITESPARSE_INSTALL/lib/libklu.a" \
  -DAMD_LIBRARY="$SUITESPARSE_INSTALL/lib/libamd.a" \
  -DCOLAMD_LIBRARY="$SUITESPARSE_INSTALL/lib/libcolamd.a" \
  -DBTF_LIBRARY="$SUITESPARSE_INSTALL/lib/libbtf.a" \
  -DSUITESPARSECONFIG_LIBRARY="$SUITESPARSE_INSTALL/lib/libsuitesparseconfig.a"

echo "Building SUNDIALS..."
emmake make -C "$SUNDIALS_BUILD" -j"$(nproc)" install

# ── Step 4: Compile WASM entry point ──
echo "Compiling SUNDIALS WASM module..."
mkdir -p "$WASM_DIR"

# Compile src/wasm/sundials_wasm.c with Emscripten
emcc -O2 \
  -I"$SUNDIALS_INSTALL/include" \
  -I"$SUITESPARSE_INSTALL/include" \
  -I"$SRC_DIR" \
  "$WASM_DIR/sundials_wasm.c" \
  -L"$SUNDIALS_INSTALL/lib" \
  -lsundials_cvodes \
  -lsundials_idas \
  -lsundials_kinsol \
  -lsundials_nvecserial \
  -lsundials_sunmatrixsparse \
  -lsundials_sunmatrixdense \
  -lsundials_sunmatrixband \
  -lsundials_sunlinsoldense \
  -lsundials_sunlinsolband \
  -lsundials_sunlinsolklu \
  -lsundials_sunlinsolspgmr \
  -lsundials_core \
  -L"$SUITESPARSE_INSTALL/lib" -lklu -lamd -lcolamd -lbtf -lsuitesparseconfig \
  -lm \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s EXPORTED_FUNCTIONS='["_sundials_cvode_wasm","_sundials_kinsol_wasm","_cvode_init","_cvode_init_advanced","_cvode_step","_cvode_reinit","_cvode_free","_cvode_get_linear_solver_type","_malloc","_free"]' \
  -s EXPORTED_RUNTIME_METHODS='["addFunction","removeFunction","ccall","cwrap","HEAPF64","HEAPU8","HEAP32","wasmMemory"]' \
  -s ALLOW_TABLE_GROWTH=1 \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s INITIAL_MEMORY=16777216 \
  -s STACK_SIZE=1048576 \
  -o "$WASM_DIR/sundials.js"

# Ensure SPDX license header is present on generated JS glue
{
  printf '// SPDX-License-Identifier: AGPL-3.0-or-later\n'
  cat "$WASM_DIR/sundials.js"
} > "$WASM_DIR/sundials.js.tmp" && mv "$WASM_DIR/sundials.js.tmp" "$WASM_DIR/sundials.js"

SIM_DIST_DIR="$PACKAGE_DIR/dist/wasm"
if [ -d "$SIM_DIST_DIR" ]; then
  cp "$WASM_DIR/sundials.js" "$WASM_DIR/sundials.wasm" "$SIM_DIST_DIR/"
fi

echo "=== SUNDIALS WASM build complete ==="
echo "  Output: $WASM_DIR/sundials.js + sundials.wasm"
ls -lh "$WASM_DIR"/sundials.*
