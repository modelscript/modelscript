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
