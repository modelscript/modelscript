// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable GPU workgroup collective primitives (WGSL & SPIR-V compute kernels).
// Uses the compiler's 256-float workgroup shared memory buffer `_ms_wg` via
// `workgroupStoreF32`, `workgroupLoadF32`, and `workgroup_barrier()`.

// Workgroup tree sum reduction across `blockSize` lanes (`blockSize <= 256`).
// Stores each lane's `val` into `_ms_wg[0..blockSize-1]`, reduces in log2(blockSize)
// steps with uniform `workgroup_barrier()`, and broadcasts `_ms_wg[0]` to all lanes.
export function wgReduceAddF32(lid: i32, val: f32, blockSize: i32): f32 {
  if (blockSize <= 0) {
    return 0.0f32;
  }
  if (lid >= 0) {
    if (lid < blockSize) {
      workgroupStoreF32(lid, val);
    }
  }
  workgroup_barrier();

  for (let active: i32 = blockSize; active > 1; active = (active + 1) / 2) {
    let half: i32 = (active + 1) / 2;
    if (lid >= 0) {
      if (lid < half) {
        if ((lid + half) < active) {
          let sum: f32 = workgroupLoadF32(lid) + workgroupLoadF32(lid + half);
          workgroupStoreF32(lid, sum);
        }
      }
    }
    workgroup_barrier();
  }
  return workgroupLoadF32(0);
}

// Hillis-Steele workgroup inclusive prefix sum for `blockSize <= 128`.
// Ping-pongs between `_ms_wg[0..127]` and `_ms_wg[128..255]` so there are zero
// read-after-write hazards across `workgroup_barrier()`.
export function wgScanInclusiveF32(lid: i32, val: f32, blockSize: i32): f32 {
  if (blockSize <= 0) {
    return 0.0f32;
  }
  let srcOff: i32 = 0;
  let dstOff: i32 = 128;
  if (lid >= 0) {
    if (lid < blockSize) {
      workgroupStoreF32(lid, val);
    }
  }
  workgroup_barrier();

  for (let offset: i32 = 1; offset < blockSize; offset = offset * 2) {
    if (lid >= 0) {
      if (lid < blockSize) {
        let cur: f32 = workgroupLoadF32(srcOff + lid);
        if (lid >= offset) {
          cur = cur + workgroupLoadF32(srcOff + lid - offset);
        }
        workgroupStoreF32(dstOff + lid, cur);
      }
    }
    workgroup_barrier();
    let tmp: i32 = srcOff;
    srcOff = dstOff;
    dstOff = tmp;
  }

  let res: f32 = 0.0f32;
  if (lid >= 0) {
    if (lid < blockSize) {
      res = workgroupLoadF32(srcOff + lid);
    }
  }
  return res;
}

// Workgroup exclusive prefix sum for `blockSize <= 128`:
// inclusive scan minus `val`, returning `0.0` at `lid == 0`.
export function wgScanExclusiveF32(lid: i32, val: f32, blockSize: i32): f32 {
  let inc: f32 = wgScanInclusiveF32(lid, val, blockSize);
  if (lid <= 0) {
    return 0.0f32;
  }
  if (lid >= blockSize) {
    return 0.0f32;
  }
  return inc - val;
}

// Subgroup arithmetic reduction: sum `val` across all active lanes in the subgroup.
export function subgroupReduceAddF32(val: f32): f32 {
  return subgroup_reduce_add_f32(val);
}

// Subgroup shuffle: read `val` from `lane` within the current subgroup.
export function subgroupShuffleF32(val: f32, lane: i32): f32 {
  return subgroup_shuffle_f32(val, lane);
}

// Subgroup ballot: 32-bit lane bitmask of lanes where `pred != 0`.
export function subgroupBallotMask(pred: i32): i32 {
  return subgroup_ballot(pred);
}

// Two-level workgroup sum reduction using subgroup reduction + shared memory:
// 1. Reduce within each subgroup via `subgroup_reduce_add_f32(val)`.
// 2. Lane 0 of each subgroup stores its partial sum to `_ms_wg[sgId]`.
// 3. `workgroup_barrier()` -> leader (`lid == 0`) sums across subgroups -> `workgroup_barrier()`.
// 4. Broadcast `_ms_wg[0]` to all lanes.
export function wgSubgroupReduceAddF32(val: f32, lid: i32, sgId: i32, sgSize: i32, wgSize: i32): f32 {
  if (wgSize <= 0) {
    return 0.0f32;
  }
  if (sgSize <= 0) {
    return 0.0f32;
  }
  let sgSum: f32 = subgroupReduceAddF32(val);
  let numSg: i32 = (wgSize + sgSize - 1) / sgSize;
  if (lid >= 0) {
    if (lid < wgSize) {
      if ((lid % sgSize) == 0) {
        if (sgId >= 0) {
          if (sgId < numSg) {
            workgroupStoreF32(sgId, sgSum);
          }
        }
      }
    }
  }
  workgroup_barrier();

  if (lid == 0) {
    let total: f32 = 0.0f32;
    for (let i: i32 = 0; i < numSg; i = i + 1) {
      total = total + workgroupLoadF32(i);
    }
    workgroupStoreF32(0, total);
  }
  workgroup_barrier();
  return workgroupLoadF32(0);
}

// Workgroup tree max reduction across `blockSize` lanes (for online softmax / layernorm).
export function wgReduceMaxF32(lid: i32, val: f32, blockSize: i32): f32 {
  if (blockSize <= 0) {
    return 0.0f32;
  }
  if (lid >= 0 && lid < blockSize) {
    workgroupStoreF32(lid, val);
  }
  workgroup_barrier();
  for (let active: i32 = blockSize; active > 1; active = (active + 1) / 2) {
    let half: i32 = (active + 1) / 2;
    if (lid >= 0 && lid < half && (lid + half) < active) {
      let a: f32 = workgroupLoadF32(lid);
      let b: f32 = workgroupLoadF32(lid + half);
      workgroupStoreF32(lid, a if a > b else b);
    }
    workgroup_barrier();
  }
  return workgroupLoadF32(0);
}

// Workgroup tree min reduction across `blockSize` lanes.
export function wgReduceMinF32(lid: i32, val: f32, blockSize: i32): f32 {
  if (blockSize <= 0) {
    return 0.0f32;
  }
  if (lid >= 0 && lid < blockSize) {
    workgroupStoreF32(lid, val);
  }
  workgroup_barrier();
  for (let active: i32 = blockSize; active > 1; active = (active + 1) / 2) {
    let half: i32 = (active + 1) / 2;
    if (lid >= 0 && lid < half && (lid + half) < active) {
      let a: f32 = workgroupLoadF32(lid);
      let b: f32 = workgroupLoadF32(lid + half);
      workgroupStoreF32(lid, a if a < b else b);
    }
    workgroup_barrier();
  }
  return workgroupLoadF32(0);
}

// 2D shared-memory tile helpers (offset = base + ty * tileCols + tx).
export function wgTileStore2DF32(base: i32, ty: i32, tx: i32, tileCols: i32, val: f32): void {
  workgroupStoreF32(base + ty * tileCols + tx, val);
}

export function wgTileLoad2DF32(base: i32, ty: i32, tx: i32, tileCols: i32): f32 {
  return workgroupLoadF32(base + ty * tileCols + tx);
}

// ============================================================================
// Multi-Rank Collectives over flat [worldSize * count] buffers
// ============================================================================

export function allReduceSumF32(buf: ptr<f32>, worldSize: i32, count: i32): void {
  if (worldSize <= 1 || count <= 0) return;
  for (let i: i32 = 0; i < count; i += 1) {
    let sum: f32 = 0.0f32;
    for (let r: i32 = 0; r < worldSize; r += 1) {
      sum = sum + buf[r * count + i];
    }
    for (let r: i32 = 0; r < worldSize; r += 1) {
      buf[r * count + i] = sum;
    }
  }
}

export function allGatherF32(sendBuf: ptr<f32>, recvBuf: ptr<f32>, worldSize: i32, shardCount: i32): void {
  if (worldSize <= 0 || shardCount <= 0) return;
  let fullRow: i32 = worldSize * shardCount;
  for (let srcR: i32 = 0; srcR < worldSize; srcR += 1) {
    let srcOff: i32 = srcR * shardCount;
    for (let dstR: i32 = 0; dstR < worldSize; dstR += 1) {
      let dstOff: i32 = dstR * fullRow + srcR * shardCount;
      for (let i: i32 = 0; i < shardCount; i += 1) {
        recvBuf[dstOff + i] = sendBuf[srcOff + i];
      }
    }
  }
}

export function reduceScatterSumF32(sendBuf: ptr<f32>, recvBuf: ptr<f32>, worldSize: i32, shardCount: i32): void {
  if (worldSize <= 0 || shardCount <= 0) return;
  let fullRow: i32 = worldSize * shardCount;
  for (let dstR: i32 = 0; dstR < worldSize; dstR += 1) {
    let dstOff: i32 = dstR * shardCount;
    for (let i: i32 = 0; i < shardCount; i += 1) {
      let sum: f32 = 0.0f32;
      for (let srcR: i32 = 0; srcR < worldSize; srcR += 1) {
        sum = sum + sendBuf[srcR * fullRow + dstR * shardCount + i];
      }
      recvBuf[dstOff + i] = sum;
    }
  }
}

// Two-phase bandwidth-optimal Ring-AllReduce (Scatter-Reduce + AllGather)
// over a flat [worldSize * count] buffer (supports arbitrary count, including non-multiples).
export function ringAllReduceSumF32(buf: ptr<f32>, worldSize: i32, count: i32): void {
  if (worldSize <= 1 || count <= 0) return;
  let baseChunk: i32 = count / worldSize;
  let rem: i32 = count % worldSize;

  // Phase 1: Scatter-Reduce (W - 1 ring steps)
  for (let step: i32 = 0; step < worldSize - 1; step += 1) {
    for (let r: i32 = 0; r < worldSize; r += 1) {
      let sendR: i32 = (r + worldSize - 1) % worldSize;
      let chunkId: i32 = (r + worldSize - (step % worldSize) - 1) % worldSize;
      let cStart: i32 = chunkId * baseChunk + (chunkId if chunkId < rem else rem);
      let cLen: i32 = baseChunk + (1 if chunkId < rem else 0);
      let dstOff: i32 = r * count + cStart;
      let srcOff: i32 = sendR * count + cStart;
      for (let i: i32 = 0; i < cLen; i += 1) {
        buf[dstOff + i] = buf[dstOff + i] + buf[srcOff + i];
      }
    }
  }

  // Phase 2: AllGather (W - 1 ring steps)
  for (let step: i32 = 0; step < worldSize - 1; step += 1) {
    for (let r: i32 = 0; r < worldSize; r += 1) {
      let sendR: i32 = (r + worldSize - 1) % worldSize;
      let chunkId: i32 = (r + worldSize - (step % worldSize)) % worldSize;
      let cStart: i32 = chunkId * baseChunk + (chunkId if chunkId < rem else rem);
      let cLen: i32 = baseChunk + (1 if chunkId < rem else 0);
      let dstOff: i32 = r * count + cStart;
      let srcOff: i32 = sendR * count + cStart;
      for (let i: i32 = 0; i < cLen; i += 1) {
        buf[dstOff + i] = buf[srcOff + i];
      }
    }
  }
}
