// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — WebAssembly Linear-Memory 3D PathFinder Detailed Router Kernel.
 *
 * Accelerates 4-layer (M1–M4) negotiated-congestion 3D A* routing in linear memory with
 * zero-copy shared views for `pinOwnerNetId`, `occCount`, `soleOwnerNet`, `historyPenalty`,
 * and reconstructed path indices.
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";

let g_cap: i32 = 0;
let g_strideX: i32 = 0;
let g_strideY: i32 = 0;
let g_planeSize: i32 = 0;
let g_numLayers: i32 = 4;
let g_gridSize: i32 = 0;

let g_pinOwnerPtr: usize = 0;
let g_occPtr: usize = 0;
let g_soleOwnerPtr: usize = 0;
let g_historyPtr: usize = 0;
let g_visitStampPtr: usize = 0;
let g_gScorePtr: usize = 0;
let g_parentPtr: usize = 0;
let g_searchGen: u32 = 0;

let g_heapCap: i32 = 0;
let g_heapLen: i32 = 0;
let g_heapIdsPtr: usize = 0;
let g_heapKeysPtr: usize = 0;

let g_pathCap: i32 = 0;
let g_pathPtr: usize = 0;

function freeGridBuffers(): void {
  if (g_pinOwnerPtr != 0) { atomicChunkFree(g_pinOwnerPtr); g_pinOwnerPtr = 0; }
  if (g_occPtr != 0) { atomicChunkFree(g_occPtr); g_occPtr = 0; }
  if (g_soleOwnerPtr != 0) { atomicChunkFree(g_soleOwnerPtr); g_soleOwnerPtr = 0; }
  if (g_historyPtr != 0) { atomicChunkFree(g_historyPtr); g_historyPtr = 0; }
  if (g_visitStampPtr != 0) { atomicChunkFree(g_visitStampPtr); g_visitStampPtr = 0; }
  if (g_gScorePtr != 0) { atomicChunkFree(g_gScorePtr); g_gScorePtr = 0; }
  if (g_parentPtr != 0) { atomicChunkFree(g_parentPtr); g_parentPtr = 0; }
  g_cap = 0;
}

function ensureHeapCap(needed: i32): bool {
  if (needed <= g_heapCap) return true;
  let nextCap = g_heapCap > 0 ? g_heapCap : 4096;
  while (nextCap < needed) nextCap <<= 1;
  const newIds = atomicChunkAlloc((nextCap as usize) << 2);
  const newKeys = atomicChunkAlloc((nextCap as usize) << 2);
  if (newIds == 0 || newKeys == 0) {
    if (newIds != 0) atomicChunkFree(newIds);
    if (newKeys != 0) atomicChunkFree(newKeys);
    return false;
  }
  if (g_heapIdsPtr != 0) {
    if (g_heapLen > 0) memory.copy(newIds, g_heapIdsPtr, (g_heapLen as usize) << 2);
    atomicChunkFree(g_heapIdsPtr);
  }
  if (g_heapKeysPtr != 0) {
    if (g_heapLen > 0) memory.copy(newKeys, g_heapKeysPtr, (g_heapLen as usize) << 2);
    atomicChunkFree(g_heapKeysPtr);
  }
  g_heapIdsPtr = newIds;
  g_heapKeysPtr = newKeys;
  g_heapCap = nextCap;
  return true;
}

function ensurePathCap(needed: i32): bool {
  if (needed <= g_pathCap) return true;
  let nextCap = g_pathCap > 0 ? g_pathCap : 2048;
  while (nextCap < needed) nextCap <<= 1;
  const newPath = atomicChunkAlloc((nextCap as usize) << 2);
  if (newPath == 0) return false;
  if (g_pathPtr != 0) atomicChunkFree(g_pathPtr);
  g_pathPtr = newPath;
  g_pathCap = nextCap;
  return true;
}

@inline
function heapPush(id: i32, key: f32): void {
  let i = g_heapLen;
  if (i >= g_heapCap) {
    if (!ensureHeapCap(i + 1)) return;
  }
  g_heapLen = i + 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    const pk = load<f32>(g_heapKeysPtr + ((p as usize) << 2));
    if (pk <= key) break;
    store<i32>(g_heapIdsPtr + ((i as usize) << 2), load<i32>(g_heapIdsPtr + ((p as usize) << 2)));
    store<f32>(g_heapKeysPtr + ((i as usize) << 2), pk);
    i = p;
  }
  store<i32>(g_heapIdsPtr + ((i as usize) << 2), id);
  store<f32>(g_heapKeysPtr + ((i as usize) << 2), key);
}

@inline
function heapPopId(): i32 {
  const topId = load<i32>(g_heapIdsPtr);
  const n = g_heapLen - 1;
  g_heapLen = n;
  if (n > 0) {
    const lastId = load<i32>(g_heapIdsPtr + ((n as usize) << 2));
    const lastKey = load<f32>(g_heapKeysPtr + ((n as usize) << 2));
    let i: i32 = 0;
    const half = n >> 1;
    while (i < half) {
      let left = (i << 1) + 1;
      const right = left + 1;
      let lk = load<f32>(g_heapKeysPtr + ((left as usize) << 2));
      if (right < n) {
        const rk = load<f32>(g_heapKeysPtr + ((right as usize) << 2));
        if (rk < lk) {
          left = right;
          lk = rk;
        }
      }
      if (lastKey <= lk) break;
      store<i32>(g_heapIdsPtr + ((i as usize) << 2), load<i32>(g_heapIdsPtr + ((left as usize) << 2)));
      store<f32>(g_heapKeysPtr + ((i as usize) << 2), lk);
      i = left;
    }
    store<i32>(g_heapIdsPtr + ((i as usize) << 2), lastId);
    store<f32>(g_heapKeysPtr + ((i as usize) << 2), lastKey);
  }
  return topId;
}

export function eda_router_init(strideX: i32, strideY: i32, numLayers: i32): i32 {
  if (strideX <= 0 || strideY <= 0 || numLayers <= 0) return 0;
  const plane = strideX * strideY;
  const total = plane * numLayers;
  if (total <= 0) return 0;

  if (total > g_cap) {
    freeGridBuffers();
    const nextCap = max(total, g_cap > 0 ? g_cap << 1 : 65536);
    g_pinOwnerPtr = atomicChunkAlloc((nextCap as usize) << 2);
    g_occPtr = atomicChunkAlloc((nextCap as usize) << 1);
    g_soleOwnerPtr = atomicChunkAlloc((nextCap as usize) << 2);
    g_historyPtr = atomicChunkAlloc((nextCap as usize) << 2);
    g_visitStampPtr = atomicChunkAlloc((nextCap as usize) << 2);
    g_gScorePtr = atomicChunkAlloc((nextCap as usize) << 2);
    g_parentPtr = atomicChunkAlloc((nextCap as usize) << 2);
    if (
      g_pinOwnerPtr == 0 ||
      g_occPtr == 0 ||
      g_soleOwnerPtr == 0 ||
      g_historyPtr == 0 ||
      g_visitStampPtr == 0 ||
      g_gScorePtr == 0 ||
      g_parentPtr == 0
    ) {
      freeGridBuffers();
      return 0;
    }
    g_cap = nextCap;
    memory.fill(g_visitStampPtr, 0, (nextCap as usize) << 2);
    g_searchGen = 0;
  }

  if (!ensureHeapCap(4096) || !ensurePathCap(2048)) {
    return 0;
  }

  g_strideX = strideX;
  g_strideY = strideY;
  g_planeSize = plane;
  g_numLayers = numLayers;
  g_gridSize = total;

  memory.fill(g_pinOwnerPtr, 0, (total as usize) << 2);
  memory.fill(g_occPtr, 0, (total as usize) << 1);
  memory.fill(g_soleOwnerPtr, 0, (total as usize) << 2);
  memory.fill(g_historyPtr, 0, (total as usize) << 2);
  return 1;
}

export function eda_router_get_pin_owner_ptr(): usize { return g_pinOwnerPtr; }
export function eda_router_get_occ_ptr(): usize { return g_occPtr; }
export function eda_router_get_sole_owner_ptr(): usize { return g_soleOwnerPtr; }
export function eda_router_get_history_ptr(): usize { return g_historyPtr; }
export function eda_router_get_path_ptr(): usize { return g_pathPtr; }

@inline
function tryRelaxNeighbor(
  nbIdx: i32,
  currIdx: i32,
  currG: f32,
  stepCost: f32,
  goalIdx: i32,
  netId: i32,
  allowCongested: i32,
  presentPenalty: f32,
  gen: u32,
  nbGx: i32,
  nbGy: i32,
  nbLz: i32,
  dstGx: i32,
  dstGy: i32,
  dstLz: i32,
  hScale: f32,
): void {
  const nbOff4 = (nbIdx as usize) << 2;
  const pOwner = load<i32>(g_pinOwnerPtr + nbOff4);
  if (nbIdx != goalIdx && pOwner != 0 && pOwner != netId) return;

  const occ = load<u16>(g_occPtr + ((nbIdx as usize) << 1)) as i32;
  const sharedOther =
    nbIdx != goalIdx && occ > 0 && !(occ == 1 && load<i32>(g_soleOwnerPtr + nbOff4) == netId);
  if (sharedOther && allowCongested == 0) return;

  const hCost: f32 = 1.0 + load<f32>(g_historyPtr + nbOff4);
  let mult: f32 = 1.0;
  if (nbIdx != goalIdx) {
    if (sharedOther) {
      mult = hCost * (1.0 + presentPenalty * (occ as f32));
    } else if (occ == 0) {
      mult = hCost;
    }
  }

  const nextG: f32 = currG + stepCost * mult;
  if (load<u32>(g_visitStampPtr + nbOff4) != gen || nextG < load<f32>(g_gScorePtr + nbOff4)) {
    store<u32>(g_visitStampPtr + nbOff4, gen);
    store<f32>(g_gScorePtr + nbOff4, nextG);
    store<i32>(g_parentPtr + nbOff4, currIdx);
    const dx = dstGx >= nbGx ? dstGx - nbGx : nbGx - dstGx;
    const dy = dstGy >= nbGy ? dstGy - nbGy : nbGy - dstGy;
    const dz = dstLz >= nbLz ? dstLz - nbLz : nbLz - dstLz;
    const h: f32 = ((dx + dy) as f32) * hScale + (dz as f32) * 3.5;
    heapPush(nbIdx, nextG + h);
  }
}

export function eda_router_astar(
  netId: i32,
  srcGx: i32,
  srcGy: i32,
  srcLz: i32,
  dstGx: i32,
  dstGy: i32,
  dstLz: i32,
  allowCongested: i32,
  presentPenalty: f32,
  boxMargin: i32,
  maxExpansions: i32,
  isEco: i32,
): i32 {
  if (g_gridSize <= 0) return -1;

  const maxGx = g_strideX - 1;
  const maxGy = g_strideY - 1;
  const minBx = max(0, min(srcGx, dstGx) - boxMargin);
  const maxBx = min(maxGx, max(srcGx, dstGx) + boxMargin);
  const minBy = max(0, min(srcGy, dstGy) - boxMargin);
  const maxBy = min(maxGy, max(srcGy, dstGy) + boxMargin);

  g_searchGen += 1;
  if (g_searchGen >= 0x7ffffff0) {
    memory.fill(g_visitStampPtr, 0, (g_gridSize as usize) << 2);
    g_searchGen = 1;
  }
  const gen = g_searchGen;
  g_heapLen = 0;

  const startIdx = srcLz * g_planeSize + srcGy * g_strideX + srcGx;
  const goalIdx = dstLz * g_planeSize + dstGy * g_strideX + dstGx;
  const hScale: f32 = allowCongested != 0 ? 1.55 : 1.35;

  const startOff4 = (startIdx as usize) << 2;
  store<u32>(g_visitStampPtr + startOff4, gen);
  store<f32>(g_gScorePtr + startOff4, 0.0);
  store<i32>(g_parentPtr + startOff4, -1);

  const mdx = dstGx >= srcGx ? dstGx - srcGx : srcGx - dstGx;
  const mdy = dstGy >= srcGy ? dstGy - srcGy : srcGy - dstGy;
  const mdz = dstLz >= srcLz ? dstLz - srcLz : srcLz - dstLz;
  heapPush(startIdx, ((mdx + mdy) as f32) * hScale + (mdz as f32) * 2.0);

  let foundIdx: i32 = -1;
  let expansions: i32 = 0;
  const strideX = g_strideX;
  const planeSize = g_planeSize;
  const numLayers = g_numLayers;

  while (g_heapLen > 0 && expansions < maxExpansions) {
    expansions += 1;
    const currIdx = heapPopId();
    if (currIdx == goalIdx) {
      foundIdx = currIdx;
      break;
    }

    const currLz = currIdx / planeSize;
    const rem = currIdx - currLz * planeSize;
    const currGy = rem / strideX;
    const currGx = rem - currGy * strideX;
    const currG = load<f32>(g_gScorePtr + ((currIdx as usize) << 2));

    const dirPenalty: f32 =
      currLz == 3 ? (isEco != 0 ? 1.4 : 3.2) : currLz == 2 ? 1.15 : 1.0;
    const horizCost: f32 = ((currLz & 1) == 0 ? 1.0 : 3.5) * dirPenalty;
    const vertCost: f32 = ((currLz & 1) == 0 ? 3.5 : 1.0) * dirPenalty;

    if (currGx + 1 <= maxBx) {
      tryRelaxNeighbor(
        currIdx + 1, currIdx, currG, horizCost, goalIdx, netId,
        allowCongested, presentPenalty, gen, currGx + 1, currGy, currLz,
        dstGx, dstGy, dstLz, hScale,
      );
    }
    if (currGx - 1 >= minBx) {
      tryRelaxNeighbor(
        currIdx - 1, currIdx, currG, horizCost, goalIdx, netId,
        allowCongested, presentPenalty, gen, currGx - 1, currGy, currLz,
        dstGx, dstGy, dstLz, hScale,
      );
    }
    if (currGy + 1 <= maxBy) {
      tryRelaxNeighbor(
        currIdx + strideX, currIdx, currG, vertCost, goalIdx, netId,
        allowCongested, presentPenalty, gen, currGx, currGy + 1, currLz,
        dstGx, dstGy, dstLz, hScale,
      );
    }
    if (currGy - 1 >= minBy) {
      tryRelaxNeighbor(
        currIdx - strideX, currIdx, currG, vertCost, goalIdx, netId,
        allowCongested, presentPenalty, gen, currGx, currGy - 1, currLz,
        dstGx, dstGy, dstLz, hScale,
      );
    }
    if (currLz + 1 < numLayers) {
      const upViaCost: f32 = currLz == 2 ? (isEco != 0 ? 8.0 : 32.0) : 4.0;
      tryRelaxNeighbor(
        currIdx + planeSize, currIdx, currG, upViaCost, goalIdx, netId,
        allowCongested, presentPenalty, gen, currGx, currGy, currLz + 1,
        dstGx, dstGy, dstLz, hScale,
      );
    }
    if (currLz - 1 >= 0) {
      tryRelaxNeighbor(
        currIdx - planeSize, currIdx, currG, 4.0, goalIdx, netId,
        allowCongested, presentPenalty, gen, currGx, currGy, currLz - 1,
        dstGx, dstGy, dstLz, hScale,
      );
    }
  }

  if (foundIdx < 0) return -1;

  // Count path length first so we write directly into g_pathPtr in forward order
  let len: i32 = 0;
  let cur = foundIdx;
  while (cur >= 0) {
    len += 1;
    cur = load<i32>(g_parentPtr + ((cur as usize) << 2));
  }
  if (!ensurePathCap(len)) return -1;

  cur = foundIdx;
  let writePos = len - 1;
  while (cur >= 0) {
    store<i32>(g_pathPtr + ((writePos as usize) << 2), cur);
    writePos -= 1;
    cur = load<i32>(g_parentPtr + ((cur as usize) << 2));
  }
  return len;
}
