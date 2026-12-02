// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-throughput ECAD Linear-Memory Kernels in WebAssembly (`pcb_kernel.wasm`):
 *   - `ecad_alloc` / `ecad_free`: linear-memory heap allocation for JS callers
 *   - `ecad_astarRouteGrid`: multi-layer octilinear PCB grid A* with turn & via penalties
 *   - `ecad_zoneFillRasterize`: 2D copper zone rasterization (polygon/holes/segments/pads/thermals)
 *     with optional 4-connected BFS component labeling and seed anchoring
 */

const SQRT2: f64 = 1.4142135623730951;

const DIR_DX = StaticArray.fromArray<i32>([1, -1, 0, 0, 1, 1, -1, -1]);
const DIR_DY = StaticArray.fromArray<i32>([0, 0, 1, -1, 1, -1, 1, -1]);
const DIR_DIST = StaticArray.fromArray<f64>([1.0, 1.0, 1.0, 1.0, SQRT2, SQRT2, SQRT2, SQRT2]);

// Bitflags for `cellFlagsPtr` in `ecad_astarRouteGrid`
const ASTAR_FLAG_STATIC_BLOCKED: u8 = 1;
const ASTAR_FLAG_OWN_CENTER: u8 = 2;
const ASTAR_FLAG_OCC_BLOCKED: u8 = 4;

// Scratch buffers for A*
let astarCellCap: i32 = 0;
let gScorePtr: usize = 0;
let gScoreEpochPtr: usize = 0;
let parentCellPtr: usize = 0;
let inDirPtr: usize = 0;
let closedEpochPtr: usize = 0;
let goalMaskEpochPtr: usize = 0;
let revPathPtr: usize = 0;

let astarLayerCap: i32 = 0;
let goalZMaskPtr: usize = 0;

let heapCap: i32 = 0;
let heapIdsPtr: usize = 0;
let heapKeysPtr: usize = 0;
let heapSize: i32 = 0;

let astarEpoch: i32 = 1;

// Scratch buffers for zone-fill rasterization & BFS
let zoneSegCap: i32 = 0;
let zoneSegBBoxPtr: usize = 0;
let zonePadCap: i32 = 0;
let zonePadBBoxPtr: usize = 0;
let zoneThermalCap: i32 = 0;
let zoneThermalBBoxPtr: usize = 0;
let zoneBfsCap: i32 = 0;
let zoneQueuePtr: usize = 0;
let zoneSeedMaskPtr: usize = 0;

// ── Linear Memory Heap Exports ───────────────────────────────────────────────

export function ecad_alloc(bytes: usize): usize {
  if (bytes == 0) return 0;
  return heap.alloc(bytes);
}

export function ecad_free(ptr: usize): void {
  if (ptr != 0) {
    heap.free(ptr);
  }
}

// ── Scratch Buffer Helpers ───────────────────────────────────────────────────

@inline
function reallocZeroed(ptr: usize, oldBytes: usize, newBytes: usize): usize {
  const nextPtr = ptr == 0 ? heap.alloc(newBytes) : heap.realloc(ptr, newBytes);
  if (newBytes > oldBytes) {
    memory.fill(nextPtr + oldBytes, 0, newBytes - oldBytes);
  }
  return nextPtr;
}

function ensureAstarScratch(totalCells: i32, nz: i32): void {
  if (totalCells > astarCellCap) {
    const oldCap = astarCellCap;
    let next = oldCap == 0 ? 4096 : oldCap;
    while (next < totalCells) next <<= 1;

    const oldU8 = <usize>oldCap;
    const newU8 = <usize>next;
    const oldI32 = oldU8 << 2;
    const newI32 = newU8 << 2;
    const newF64 = newU8 << 3;

    gScorePtr = gScorePtr == 0 ? heap.alloc(newF64) : heap.realloc(gScorePtr, newF64);
    gScoreEpochPtr = reallocZeroed(gScoreEpochPtr, oldI32, newI32);
    parentCellPtr = parentCellPtr == 0 ? heap.alloc(newI32) : heap.realloc(parentCellPtr, newI32);
    inDirPtr = inDirPtr == 0 ? heap.alloc(newU8) : heap.realloc(inDirPtr, newU8);
    closedEpochPtr = reallocZeroed(closedEpochPtr, oldI32, newI32);
    goalMaskEpochPtr = reallocZeroed(goalMaskEpochPtr, oldI32, newI32);
    revPathPtr = revPathPtr == 0 ? heap.alloc(newI32) : heap.realloc(revPathPtr, newI32);
    astarCellCap = next;
  }

  if (nz > astarLayerCap) {
    let nextZ = astarLayerCap == 0 ? 16 : astarLayerCap;
    while (nextZ < nz) nextZ <<= 1;
    goalZMaskPtr = goalZMaskPtr == 0 ? heap.alloc(<usize>nextZ) : heap.realloc(goalZMaskPtr, <usize>nextZ);
    astarLayerCap = nextZ;
  }

  if (heapCap == 0) {
    heapCap = 4096;
    heapIdsPtr = heap.alloc(<usize>heapCap << 2);
    heapKeysPtr = heap.alloc(<usize>heapCap << 3);
  }
}

@inline
function ensureHeapCapacity(need: i32): void {
  if (need <= heapCap) return;
  let next = heapCap == 0 ? 4096 : heapCap;
  while (next < need) next <<= 1;
  heapIdsPtr = heapIdsPtr == 0 ? heap.alloc(<usize>next << 2) : heap.realloc(heapIdsPtr, <usize>next << 2);
  heapKeysPtr = heapKeysPtr == 0 ? heap.alloc(<usize>next << 3) : heap.realloc(heapKeysPtr, <usize>next << 3);
  heapCap = next;
}

@inline
function heapPush(id: i32, key: f64): void {
  let idx = heapSize++;
  if (heapSize > heapCap) {
    ensureHeapCapacity(heapSize);
  }
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    const pk = load<f64>(heapKeysPtr + (<usize>parent << 3));
    if (pk <= key) break;
    const pid = load<i32>(heapIdsPtr + (<usize>parent << 2));
    store<i32>(heapIdsPtr + (<usize>idx << 2), pid);
    store<f64>(heapKeysPtr + (<usize>idx << 3), pk);
    idx = parent;
  }
  store<i32>(heapIdsPtr + (<usize>idx << 2), id);
  store<f64>(heapKeysPtr + (<usize>idx << 3), key);
}

@inline
function heapPopId(): i32 {
  const topId = load<i32>(heapIdsPtr);
  const lastIdx = --heapSize;
  if (lastIdx > 0) {
    const id = load<i32>(heapIdsPtr + (<usize>lastIdx << 2));
    const key = load<f64>(heapKeysPtr + (<usize>lastIdx << 3));
    let idx = 0;
    const half = heapSize >> 1;
    while (idx < half) {
      let child = (idx << 1) + 1;
      const right = child + 1;
      let ck = load<f64>(heapKeysPtr + (<usize>child << 3));
      if (right < heapSize) {
        const rk = load<f64>(heapKeysPtr + (<usize>right << 3));
        if (rk < ck) {
          child = right;
          ck = rk;
        }
      }
      if (key <= ck) break;
      const cid = load<i32>(heapIdsPtr + (<usize>child << 2));
      store<i32>(heapIdsPtr + (<usize>idx << 2), cid);
      store<f64>(heapKeysPtr + (<usize>idx << 3), ck);
      idx = child;
    }
    store<i32>(heapIdsPtr + (<usize>idx << 2), id);
    store<f64>(heapKeysPtr + (<usize>idx << 3), key);
  }
  return topId;
}

@inline
function astarHeuristic(
  gx: i32,
  gy: i32,
  gz: i32,
  goalCenterGx: i32,
  goalCenterGy: i32,
  gridStepMm: f64,
  viaCost: f64,
): f64 {
  const dx = gx >= goalCenterGx ? gx - goalCenterGx : goalCenterGx - gx;
  const dy = gy >= goalCenterGy ? gy - goalCenterGy : goalCenterGy - gy;
  const dMin = dx < dy ? dx : dy;
  const dMax = dx > dy ? dx : dy;
  const h2d = (<f64>dMin * SQRT2 + <f64>(dMax - dMin)) * gridStepMm;
  const hVia: f64 = load<u8>(goalZMaskPtr + <usize>gz) != 0 ? 0.0 : viaCost;
  return (h2d + hVia) * 1.05;
}

// ── 1. Multi-Layer Grid A* Router ────────────────────────────────────────────

/**
 * Multi-layer octilinear (45/90 deg) A* grid router in linear memory.
 *
 * `cellFlagsPtr` (`u8[nx * ny * nz]`):
 *   - bit 0 (1): statically blocked (goal cells override)
 *   - bit 1 (2): own-net center cell (0.15x step cost multiplier)
 *   - bit 2 (4): occupancy/congestion blocked (strict non-overlap)
 * `cellCostPtr` (`f32[nx * ny * nz]` or `0`): additive congestion + history cost
 * `viaFlagsPtr` (`u8[nx * ny]` or `0`): nonzero blocks layer transition at `(x, y)`
 * `viaCostPtr` (`f32[nx * ny]` or `0`): additive via congestion + history cost at `(x, y)`
 * `outPathPtr` (`i32[outPathCap * 3]`): receives packed `[x, y, layer]` waypoints start->goal.
 *
 * Returns waypoint count (> 0) on success, `0` if unreachable, or `-pathLen` if `outPathCap` is too small.
 */
export function ecad_astarRouteGrid(
  nx: i32,
  ny: i32,
  nz: i32,
  gridStepMm: f64,
  viaCost: f64,
  bendCost: f64,
  maxExpansions: i32,
  goalCenterGx: i32,
  goalCenterGy: i32,
  cellFlagsPtr: usize,
  cellCostPtr: usize,
  viaFlagsPtr: usize,
  viaCostPtr: usize,
  startCellsPtr: usize,
  startCount: i32,
  goalCellsPtr: usize,
  goalCount: i32,
  outPathPtr: usize,
  outPathCap: i32,
): i32 {
  if (
    nx <= 0 ||
    ny <= 0 ||
    nz <= 0 ||
    startCount <= 0 ||
    goalCount <= 0 ||
    cellFlagsPtr == 0 ||
    startCellsPtr == 0 ||
    goalCellsPtr == 0 ||
    outPathPtr == 0 ||
    outPathCap <= 0
  ) {
    return 0;
  }

  const planeSize = nx * ny;
  if (planeSize <= 0) return 0;
  const totalCells = planeSize * nz;
  if (totalCells <= 0) return 0;

  ensureAstarScratch(totalCells, nz);

  let epoch = ++astarEpoch;
  if (epoch >= 0x7ffffff0) {
    epoch = 1;
    astarEpoch = 1;
    const epochBytes = <usize>totalCells << 2;
    memory.fill(gScoreEpochPtr, 0, epochBytes);
    memory.fill(closedEpochPtr, 0, epochBytes);
    memory.fill(goalMaskEpochPtr, 0, epochBytes);
  }

  memory.fill(goalZMaskPtr, 0, <usize>nz);

  for (let i = 0; i < goalCount; i++) {
    const gc = load<i32>(goalCellsPtr + (<usize>i << 2));
    if (gc >= 0 && gc < totalCells) {
      store<i32>(goalMaskEpochPtr + (<usize>gc << 2), epoch);
      const gz = gc / planeSize;
      store<u8>(goalZMaskPtr + <usize>gz, 1);
    }
  }

  heapSize = 0;
  for (let i = 0; i < startCount; i++) {
    const sc = load<i32>(startCellsPtr + (<usize>i << 2));
    if (sc < 0 || sc >= totalCells) continue;
    const scOff = <usize>sc << 2;
    store<i32>(gScoreEpochPtr + scOff, epoch);
    store<f64>(gScorePtr + (<usize>sc << 3), 0.0);
    store<i32>(parentCellPtr + scOff, -1);
    store<i8>(inDirPtr + <usize>sc, -1);
    store<i32>(closedEpochPtr + scOff, 0);

    const sz = sc / planeSize;
    const srem = sc - sz * planeSize;
    const sy = srem / nx;
    const sx = srem - sy * nx;
    heapPush(sc, astarHeuristic(sx, sy, sz, goalCenterGx, goalCenterGy, gridStepMm, viaCost));
  }

  let foundGoal: i32 = -1;
  let expansions: i32 = 0;

  while (heapSize > 0 && expansions < maxExpansions) {
    const cur = heapPopId();
    const curOff = <usize>cur << 2;
    if (load<i32>(closedEpochPtr + curOff) == epoch) continue;
    const curG = load<f64>(gScorePtr + (<usize>cur << 3));
    store<i32>(closedEpochPtr + curOff, epoch);
    expansions++;

    if (load<i32>(goalMaskEpochPtr + curOff) == epoch) {
      foundGoal = cur;
      break;
    }

    const cz = cur / planeSize;
    const crem = cur - cz * planeSize;
    const cy = crem / nx;
    const cx = crem - cy * nx;
    const cDir = <i32>load<i8>(inDirPtr + <usize>cur);
    const czBase = cz * planeSize;

    // 1. Planar 8-connected moves
    for (let d = 0; d < 8; d++) {
      const dx = unchecked(DIR_DX[d]);
      const dy = unchecked(DIR_DY[d]);
      const nxCell = cx + dx;
      const nyCell = cy + dy;
      if (nxCell < 0 || nxCell >= nx || nyCell < 0 || nyCell >= ny) continue;

      const nId = czBase + nyCell * nx + nxCell;
      const nOff = <usize>nId << 2;
      if (load<i32>(closedEpochPtr + nOff) == epoch) continue;

      const nFlags = load<u8>(cellFlagsPtr + <usize>nId);
      const isGoal = load<i32>(goalMaskEpochPtr + nOff) == epoch;
      if ((nFlags & ASTAR_FLAG_STATIC_BLOCKED) != 0 && !isGoal) continue;
      if ((nFlags & ASTAR_FLAG_OCC_BLOCKED) != 0) continue;

      // Prevent diagonal corner-cutting across blocked cells or crossing occupied halos
      if (dx != 0 && dy != 0) {
        const c1 = czBase + cy * nx + nxCell;
        const c2 = czBase + nyCell * nx + cx;
        const f1 = load<u8>(cellFlagsPtr + <usize>c1);
        const f2 = load<u8>(cellFlagsPtr + <usize>c2);
        if (!isGoal && ((f1 & ASTAR_FLAG_STATIC_BLOCKED) != 0 || (f2 & ASTAR_FLAG_STATIC_BLOCKED) != 0)) {
          continue;
        }
        if ((f1 & ASTAR_FLAG_OCC_BLOCKED) != 0 && (f2 & ASTAR_FLAG_OCC_BLOCKED) != 0) {
          continue;
        }
      }

      let stepCost = unchecked(DIR_DIST[d]) * gridStepMm;
      if ((nFlags & ASTAR_FLAG_OWN_CENTER) != 0) {
        stepCost *= 0.15;
      }

      let bendPenalty: f64 = 0.0;
      if (cDir >= 0 && cDir < 8 && cDir != d) {
        const dot = unchecked(DIR_DX[cDir]) * dx + unchecked(DIR_DY[cDir]) * dy;
        bendPenalty = dot < 0 ? bendCost * 6.0 : bendCost;
      }

      const congestionCost: f64 = cellCostPtr != 0 ? <f64>load<f32>(cellCostPtr + nOff) : 0.0;
      const candG = curG + stepCost + bendPenalty + congestionCost;
      const prevG: f64 = load<i32>(gScoreEpochPtr + nOff) == epoch ? load<f64>(gScorePtr + (<usize>nId << 3)) : Infinity;

      if (candG < prevG) {
        store<i32>(gScoreEpochPtr + nOff, epoch);
        store<f64>(gScorePtr + (<usize>nId << 3), candG);
        store<i32>(parentCellPtr + nOff, cur);
        store<i8>(inDirPtr + <usize>nId, <i8>d);
        heapPush(nId, candG + astarHeuristic(nxCell, nyCell, cz, goalCenterGx, goalCenterGy, gridStepMm, viaCost));
      }
    }

    // 2. Layer transition via moves
    if (nz > 1) {
      const cxy = cy * nx + cx;
      const viaBlocked = viaFlagsPtr != 0 ? load<u8>(viaFlagsPtr + <usize>cxy) : 0;
      if (viaBlocked == 0) {
        const viaCongestion: f64 = viaCostPtr != 0 ? <f64>load<f32>(viaCostPtr + (<usize>cxy << 2)) : 0.0;
        for (let lz = 0; lz < nz; lz++) {
          if (lz == cz) continue;
          const nId = lz * planeSize + cxy;
          const nOff = <usize>nId << 2;
          if (load<i32>(closedEpochPtr + nOff) == epoch) continue;

          const nFlags = load<u8>(cellFlagsPtr + <usize>nId);
          const isGoal = load<i32>(goalMaskEpochPtr + nOff) == epoch;
          if ((nFlags & ASTAR_FLAG_STATIC_BLOCKED) != 0 && !isGoal) continue;
          if ((nFlags & ASTAR_FLAG_OCC_BLOCKED) != 0) continue;

          const layerTraceCongestion: f64 = cellCostPtr != 0 ? <f64>load<f32>(cellCostPtr + nOff) : 0.0;
          const candG = curG + viaCost + viaCongestion + layerTraceCongestion;
          const prevG: f64 = load<i32>(gScoreEpochPtr + nOff) == epoch ? load<f64>(gScorePtr + (<usize>nId << 3)) : Infinity;

          if (candG < prevG) {
            store<i32>(gScoreEpochPtr + nOff, epoch);
            store<f64>(gScorePtr + (<usize>nId << 3), candG);
            store<i32>(parentCellPtr + nOff, cur);
            store<i8>(inDirPtr + <usize>nId, 8);
            heapPush(nId, candG + astarHeuristic(cx, cy, lz, goalCenterGx, goalCenterGy, gridStepMm, viaCost));
          }
        }
      }
    }
  }

  if (foundGoal < 0) return 0;

  let pathLen: i32 = 0;
  let c = foundGoal;
  while (c != -1 && pathLen < totalCells) {
    store<i32>(revPathPtr + (<usize>pathLen << 2), c);
    pathLen++;
    c = load<i32>(parentCellPtr + (<usize>c << 2));
  }

  if (pathLen > outPathCap) {
    return -pathLen;
  }

  for (let i = 0; i < pathLen; i++) {
    const cell = load<i32>(revPathPtr + (<usize>(pathLen - 1 - i) << 2));
    const z = cell / planeSize;
    const rem = cell - z * planeSize;
    const y = rem / nx;
    const x = rem - y * nx;
    const outOff = outPathPtr + (<usize>(i * 3) << 2);
    store<i32>(outOff, x);
    store<i32>(outOff, y, 4);
    store<i32>(outOff, z, 8);
  }

  return pathLen;
}

// ── 2. Copper Zone-Fill Rasterizer & BFS Connected-Component Labeling ────────

function ensureZoneBBoxes(segCount: i32, padCount: i32, thermalCount: i32): void {
  if (segCount > zoneSegCap) {
    let next = zoneSegCap == 0 ? 256 : zoneSegCap;
    while (next < segCount) next <<= 1;
    const bytes = <usize>(next * 4) << 3;
    zoneSegBBoxPtr = zoneSegBBoxPtr == 0 ? heap.alloc(bytes) : heap.realloc(zoneSegBBoxPtr, bytes);
    zoneSegCap = next;
  }
  if (padCount > zonePadCap) {
    let next = zonePadCap == 0 ? 256 : zonePadCap;
    while (next < padCount) next <<= 1;
    const bytes = <usize>(next * 4) << 3;
    zonePadBBoxPtr = zonePadBBoxPtr == 0 ? heap.alloc(bytes) : heap.realloc(zonePadBBoxPtr, bytes);
    zonePadCap = next;
  }
  if (thermalCount > zoneThermalCap) {
    let next = zoneThermalCap == 0 ? 128 : zoneThermalCap;
    while (next < thermalCount) next <<= 1;
    const bytes = <usize>(next * 4) << 3;
    zoneThermalBBoxPtr = zoneThermalBBoxPtr == 0 ? heap.alloc(bytes) : heap.realloc(zoneThermalBBoxPtr, bytes);
    zoneThermalCap = next;
  }
}

function ensureZoneBfs(totalCells: i32): void {
  if (totalCells <= zoneBfsCap) return;
  let next = zoneBfsCap == 0 ? 4096 : zoneBfsCap;
  while (next < totalCells) next <<= 1;
  zoneQueuePtr = zoneQueuePtr == 0 ? heap.alloc(<usize>next << 2) : heap.realloc(zoneQueuePtr, <usize>next << 2);
  zoneSeedMaskPtr = zoneSeedMaskPtr == 0 ? heap.alloc(<usize>next) : heap.realloc(zoneSeedMaskPtr, <usize>next);
  zoneBfsCap = next;
}

@inline
function pointInPolygonF64(x: f64, y: f64, vertsPtr: usize, vertCount: i32): bool {
  if (vertCount < 3) return false;
  let inside = false;
  let j = vertCount - 1;
  for (let i = 0; i < vertCount; j = i++) {
    const iOff = vertsPtr + (<usize>(i * 2) << 3);
    const jOff = vertsPtr + (<usize>(j * 2) << 3);
    const xi = load<f64>(iOff);
    const yi = load<f64>(iOff, 8);
    const xj = load<f64>(jOff);
    const yj = load<f64>(jOff, 8);
    if ((yi > y) != (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

@inline
function distSqToSegmentF64(px: f64, py: f64, ax: f64, ay: f64, dx: f64, dy: f64, lenSq: f64): f64 {
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const tRaw = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  const t = tRaw < 0.0 ? 0.0 : tRaw > 1.0 ? 1.0 : tRaw;
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

@inline
function padLocalSdfF64(lx: f64, ly: f64, hx: f64, hy: f64, r: f64, shape: i32): f64 {
  if (shape == 0) {
    // circle
    const rad = hx > hy ? hx : hy;
    return Math.hypot(lx, ly) - rad;
  }
  if (shape == 2) {
    // oval
    if (hx >= hy) {
      const rad = hy;
      const segHalf = hx - rad;
      let dx = Math.abs(lx) - segHalf;
      if (dx < 0.0) dx = 0.0;
      return Math.hypot(dx, ly) - rad;
    }
    const rad = hx;
    const segHalf = hy - rad;
    let dy = Math.abs(ly) - segHalf;
    if (dy < 0.0) dy = 0.0;
    return Math.hypot(lx, dy) - rad;
  }
  if (shape == 3) {
    // roundrect
    let ihw = hx - r;
    if (ihw < 0.0) ihw = 0.0;
    let ihh = hy - r;
    if (ihh < 0.0) ihh = 0.0;
    const dx = Math.abs(lx) - ihw;
    const dy = Math.abs(ly) - ihh;
    const ox = dx > 0.0 ? dx : 0.0;
    const oy = dy > 0.0 ? dy : 0.0;
    const maxD = dx > dy ? dx : dy;
    return Math.hypot(ox, oy) + (maxD < 0.0 ? maxD : 0.0) - r;
  }
  // rect (1), trapezoid, custom
  const dx = Math.abs(lx) - hx;
  const dy = Math.abs(ly) - hy;
  const ox = dx > 0.0 ? dx : 0.0;
  const oy = dy > 0.0 ? dy : 0.0;
  const maxD = dx > dy ? dx : dy;
  return Math.hypot(ox, oy) + (maxD < 0.0 ? maxD : 0.0);
}

@inline
function isOnThermalSpokeF64(lx: f64, ly: f64, bridgeHalfW: f64): bool {
  if (ly > 0.0 && Math.abs(lx) <= bridgeHalfW) return true;
  if (ly < 0.0 && Math.abs(lx) <= bridgeHalfW) return true;
  if (lx > 0.0 && Math.abs(ly) <= bridgeHalfW) return true;
  if (lx < 0.0 && Math.abs(ly) <= bridgeHalfW) return true;
  return false;
}

/**
 * Rasterizes a 2D copper zone onto an `(nx x ny)` grid and optionally performs
 * 4-connected BFS connected-component labeling with seed-anchor tracking.
 *
 * - `zoneVertsPtr`: `f64[zoneVertCount * 2]` boundary `[x, y, ...]`
 * - `outlineVertsPtr`: `f64[outlineVertCount * 2]` or `0` to skip board outline clip
 * - `holeVertsPtr`: `f64[]` concatenated vertices of hole/keepout/exclusion polygons
 * - `holeMetaPtr`: `f64[holeCount * 7]` -> `[vertStart, vertCount, minX, minY, maxX, maxY, clearance]`
 * - `segPtr`: `f64[segCount * 6]` -> `[ax, ay, dx, dy, lenSq, clearanceSq]`
 * - `padPtr`: `f64[padCount * 9]` -> `[cx, cy, cos, sin, hx, hy, r, clearance, shape]`
 *   where `shape`: `0=circle, 1=rect, 2=oval, 3=roundrect`
 * - `thermalPadPtr`: `f64[thermalPadCount * 10]` -> `[cx, cy, cos, sin, hx, hy, r, thermalGap, bridgeHalfW, shape]`
 * - `outMaskPtr`: `u8[nx * ny]` output occupancy mask (`1` = copper, `0` = cleared)
 * - `outCompIdsPtr`: `i32[nx * ny]` or `0` (skips BFS if `0`)
 * - `outCompCountsPtr`: `i32[nx * ny]` or `0`
 * - `outCompAnchoredPtr`: `u8[nx * ny]` or `0`
 * - `seedCellsPtr`: `i32[seedCount]` or `0`
 *
 * Returns `numComponents` if `outCompIdsPtr != 0`, otherwise returns `filledCellCount`.
 */
export function ecad_zoneFillRasterize(
  nx: i32,
  ny: i32,
  minX: f64,
  minY: f64,
  stepX: f64,
  stepY: f64,
  zoneVertsPtr: usize,
  zoneVertCount: i32,
  outlineVertsPtr: usize,
  outlineVertCount: i32,
  holeVertsPtr: usize,
  holeMetaPtr: usize,
  holeCount: i32,
  segPtr: usize,
  segCount: i32,
  padPtr: usize,
  padCount: i32,
  thermalPadPtr: usize,
  thermalPadCount: i32,
  outMaskPtr: usize,
  outCompIdsPtr: usize,
  outCompCountsPtr: usize,
  outCompAnchoredPtr: usize,
  seedCellsPtr: usize,
  seedCount: i32,
): i32 {
  if (nx <= 0 || ny <= 0 || zoneVertsPtr == 0 || zoneVertCount < 3 || outMaskPtr == 0) {
    return 0;
  }

  const totalCells = nx * ny;
  if (totalCells <= 0) return 0;

  ensureZoneBBoxes(segCount, padCount, thermalPadCount);

  // Precompute segment AABBs
  for (let s = 0; s < segCount; s++) {
    const sOff = segPtr + (<usize>(s * 6) << 3);
    const ax = load<f64>(sOff);
    const ay = load<f64>(sOff, 8);
    const dx = load<f64>(sOff, 16);
    const dy = load<f64>(sOff, 24);
    const clrSq = load<f64>(sOff, 40);
    const bx = ax + dx;
    const by = ay + dy;
    const margin = clrSq > 0.0 ? Math.sqrt(clrSq) : 0.0;
    const bOff = zoneSegBBoxPtr + (<usize>(s * 4) << 3);
    store<f64>(bOff, (ax < bx ? ax : bx) - margin);
    store<f64>(bOff, (ay < by ? ay : by) - margin, 8);
    store<f64>(bOff, (ax > bx ? ax : bx) + margin, 16);
    store<f64>(bOff, (ay > by ? ay : by) + margin, 24);
  }

  // Precompute foreign pad AABBs
  for (let p = 0; p < padCount; p++) {
    const pOff = padPtr + (<usize>(p * 9) << 3);
    const cx = load<f64>(pOff);
    const cy = load<f64>(pOff, 8);
    const hx = load<f64>(pOff, 32);
    const hy = load<f64>(pOff, 40);
    const clr = load<f64>(pOff, 56);
    const ext = Math.hypot(hx, hy) + clr;
    const bOff = zonePadBBoxPtr + (<usize>(p * 4) << 3);
    store<f64>(bOff, cx - ext);
    store<f64>(bOff, cy - ext, 8);
    store<f64>(bOff, cx + ext, 16);
    store<f64>(bOff, cy + ext, 24);
  }

  // Precompute thermal pad AABBs
  for (let p = 0; p < thermalPadCount; p++) {
    const pOff = thermalPadPtr + (<usize>(p * 10) << 3);
    const cx = load<f64>(pOff);
    const cy = load<f64>(pOff, 8);
    const hx = load<f64>(pOff, 32);
    const hy = load<f64>(pOff, 40);
    const gap = load<f64>(pOff, 56);
    const ext = Math.hypot(hx, hy) + gap;
    const bOff = zoneThermalBBoxPtr + (<usize>(p * 4) << 3);
    store<f64>(bOff, cx - ext);
    store<f64>(bOff, cy - ext, 8);
    store<f64>(bOff, cx + ext, 16);
    store<f64>(bOff, cy + ext, 24);
  }

  memory.fill(outMaskPtr, 0, <usize>totalCells);
  const clipOutline = outlineVertsPtr != 0 && outlineVertCount >= 3;
  let filledCount: i32 = 0;

  for (let r = 0; r < ny; r++) {
    const y = minY + (<f64>r + 0.5) * stepY;
    const rowOff = r * nx;
    for (let c = 0; c < nx; c++) {
      const x = minX + (<f64>c + 0.5) * stepX;

      if (!pointInPolygonF64(x, y, zoneVertsPtr, zoneVertCount)) continue;
      if (clipOutline && !pointInPolygonF64(x, y, outlineVertsPtr, outlineVertCount)) continue;

      let blocked = false;

      // Holes / keepouts / priority exclusions
      for (let h = 0; h < holeCount; h++) {
        const mOff = holeMetaPtr + (<usize>(h * 7) << 3);
        const hMinX = load<f64>(mOff, 16);
        const hMinY = load<f64>(mOff, 24);
        const hMaxX = load<f64>(mOff, 32);
        const hMaxY = load<f64>(mOff, 40);
        if (x < hMinX || x > hMaxX || y < hMinY || y > hMaxY) continue;

        const vStart = <i32>load<f64>(mOff);
        const vCount = <i32>load<f64>(mOff, 8);
        const vPtr = holeVertsPtr + (<usize>(vStart * 2) << 3);
        if (pointInPolygonF64(x, y, vPtr, vCount)) {
          blocked = true;
          break;
        }
        const hClr = load<f64>(mOff, 48);
        if (hClr > 0.0 && vCount >= 2) {
          const cSq = hClr * hClr;
          for (let ei = 0; ei < vCount; ei++) {
            const ej = ei + 1 < vCount ? ei + 1 : 0;
            const eA = vPtr + (<usize>(ei * 2) << 3);
            const eB = vPtr + (<usize>(ej * 2) << 3);
            const ax = load<f64>(eA);
            const ay = load<f64>(eA, 8);
            const dx = load<f64>(eB) - ax;
            const dy = load<f64>(eB, 8) - ay;
            const lenSq = dx * dx + dy * dy;
            if (distSqToSegmentF64(x, y, ax, ay, dx, dy, lenSq) <= cSq) {
              blocked = true;
              break;
            }
          }
          if (blocked) break;
        }
      }
      if (blocked) continue;

      // Foreign pads
      for (let p = 0; p < padCount; p++) {
        const bOff = zonePadBBoxPtr + (<usize>(p * 4) << 3);
        if (
          x < load<f64>(bOff) ||
          x > load<f64>(bOff, 16) ||
          y < load<f64>(bOff, 8) ||
          y > load<f64>(bOff, 24)
        ) {
          continue;
        }
        const pOff = padPtr + (<usize>(p * 9) << 3);
        const cx = load<f64>(pOff);
        const cy = load<f64>(pOff, 8);
        const cos = load<f64>(pOff, 16);
        const sin = load<f64>(pOff, 24);
        const hx = load<f64>(pOff, 32);
        const hy = load<f64>(pOff, 40);
        const rRad = load<f64>(pOff, 48);
        const clr = load<f64>(pOff, 56);
        const shape = <i32>load<f64>(pOff, 64);
        const dx = x - cx;
        const dy = y - cy;
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        if (padLocalSdfF64(lx, ly, hx, hy, rRad, shape) <= clr) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      // Prepared obstacle segments (traces, arcs, vias as zero-length segments)
      for (let s = 0; s < segCount; s++) {
        const bOff = zoneSegBBoxPtr + (<usize>(s * 4) << 3);
        if (
          x < load<f64>(bOff) ||
          x > load<f64>(bOff, 16) ||
          y < load<f64>(bOff, 8) ||
          y > load<f64>(bOff, 24)
        ) {
          continue;
        }
        const sOff = segPtr + (<usize>(s * 6) << 3);
        const ax = load<f64>(sOff);
        const ay = load<f64>(sOff, 8);
        const dx = load<f64>(sOff, 16);
        const dy = load<f64>(sOff, 24);
        const lenSq = load<f64>(sOff, 32);
        const clrSq = load<f64>(sOff, 40);
        if (distSqToSegmentF64(x, y, ax, ay, dx, dy, lenSq) <= clrSq) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      // Thermal-relief pads
      for (let p = 0; p < thermalPadCount; p++) {
        const bOff = zoneThermalBBoxPtr + (<usize>(p * 4) << 3);
        if (
          x < load<f64>(bOff) ||
          x > load<f64>(bOff, 16) ||
          y < load<f64>(bOff, 8) ||
          y > load<f64>(bOff, 24)
        ) {
          continue;
        }
        const pOff = thermalPadPtr + (<usize>(p * 10) << 3);
        const cx = load<f64>(pOff);
        const cy = load<f64>(pOff, 8);
        const cos = load<f64>(pOff, 16);
        const sin = load<f64>(pOff, 24);
        const hx = load<f64>(pOff, 32);
        const hy = load<f64>(pOff, 40);
        const rRad = load<f64>(pOff, 48);
        const thermalGap = load<f64>(pOff, 56);
        const bridgeHalfW = load<f64>(pOff, 64);
        const shape = <i32>load<f64>(pOff, 72);
        const dx = x - cx;
        const dy = y - cy;
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        const dist = padLocalSdfF64(lx, ly, hx, hy, rRad, shape);
        if (dist > 0.0 && dist <= thermalGap) {
          if (!isOnThermalSpokeF64(lx, ly, bridgeHalfW)) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) continue;

      store<u8>(outMaskPtr + <usize>(rowOff + c), 1);
      filledCount++;
    }
  }

  if (outCompIdsPtr == 0) {
    return filledCount;
  }

  // Optional 4-connected BFS component labeling + seed anchor detection
  ensureZoneBfs(totalCells);
  for (let i = 0; i < totalCells; i++) {
    store<i32>(outCompIdsPtr + (<usize>i << 2), -1);
  }

  const hasSeeds = seedCellsPtr != 0 && seedCount > 0;
  if (hasSeeds) {
    memory.fill(zoneSeedMaskPtr, 0, <usize>totalCells);
    for (let i = 0; i < seedCount; i++) {
      const sc = load<i32>(seedCellsPtr + (<usize>i << 2));
      if (sc >= 0 && sc < totalCells) {
        store<u8>(zoneSeedMaskPtr + <usize>sc, 1);
      }
    }
  }

  let numComponents: i32 = 0;
  for (let i = 0; i < totalCells; i++) {
    if (load<u8>(outMaskPtr + <usize>i) != 1 || load<i32>(outCompIdsPtr + (<usize>i << 2)) != -1) {
      continue;
    }
    const cid = numComponents++;
    let count: i32 = 0;
    let anchored: u8 = 0;
    let head: i32 = 0;
    let tail: i32 = 0;
    store<i32>(zoneQueuePtr, i);
    tail = 1;
    store<i32>(outCompIdsPtr + (<usize>i << 2), cid);

    while (head < tail) {
      const cur = load<i32>(zoneQueuePtr + (<usize>head << 2));
      head++;
      count++;
      if (hasSeeds && anchored == 0 && load<u8>(zoneSeedMaskPtr + <usize>cur) != 0) {
        anchored = 1;
      }

      const r = cur / nx;
      const c = cur - r * nx;

      if (c + 1 < nx) {
        const nb = cur + 1;
        if (load<u8>(outMaskPtr + <usize>nb) == 1 && load<i32>(outCompIdsPtr + (<usize>nb << 2)) == -1) {
          store<i32>(outCompIdsPtr + (<usize>nb << 2), cid);
          store<i32>(zoneQueuePtr + (<usize>tail << 2), nb);
          tail++;
        }
      }
      if (c > 0) {
        const nb = cur - 1;
        if (load<u8>(outMaskPtr + <usize>nb) == 1 && load<i32>(outCompIdsPtr + (<usize>nb << 2)) == -1) {
          store<i32>(outCompIdsPtr + (<usize>nb << 2), cid);
          store<i32>(zoneQueuePtr + (<usize>tail << 2), nb);
          tail++;
        }
      }
      if (r + 1 < ny) {
        const nb = cur + nx;
        if (load<u8>(outMaskPtr + <usize>nb) == 1 && load<i32>(outCompIdsPtr + (<usize>nb << 2)) == -1) {
          store<i32>(outCompIdsPtr + (<usize>nb << 2), cid);
          store<i32>(zoneQueuePtr + (<usize>tail << 2), nb);
          tail++;
        }
      }
      if (r > 0) {
        const nb = cur - nx;
        if (load<u8>(outMaskPtr + <usize>nb) == 1 && load<i32>(outCompIdsPtr + (<usize>nb << 2)) == -1) {
          store<i32>(outCompIdsPtr + (<usize>nb << 2), cid);
          store<i32>(zoneQueuePtr + (<usize>tail << 2), nb);
          tail++;
        }
      }
    }

    if (outCompCountsPtr != 0) {
      store<i32>(outCompCountsPtr + (<usize>cid << 2), count);
    }
    if (outCompAnchoredPtr != 0) {
      store<u8>(outCompAnchoredPtr + <usize>cid, anchored);
    }
  }

  return numComponents;
}
