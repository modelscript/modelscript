// SPDX-License-Identifier: AGPL-3.0-or-later
// GPU Subgroup & Workgroup Collective Primitives (zero generics).
// Lowers to native WGSL/SPIR-V GroupNonUniform & WorkgroupBarrier instructions
// on GPU backends, with single-lane fallback on CPU/WASM backends.

export function subgroupReduceAddF32(val: f32): f32 {
  return subgroup_reduce_add_f32(val);
}

export function subgroupShuffleF32(val: f32, lane: i32): f32 {
  return subgroup_shuffle_f32(val, lane);
}

export function subgroupBallotPred(pred: bool): i32 {
  return subgroup_ballot(pred);
}

// Two-level subgroup + workgroup sum reduction over shared workgroup memory.
// Requires uniform call across all invocations in the workgroup.
export function workgroupReduceAddF32(
  val: f32,
  localId: i32,
  sgId: i32,
  laneId: i32,
  numSubgroups: i32
): f32 {
  let sgSum: f32 = subgroup_reduce_add_f32(val);
  if (laneId == 0) {
    workgroupStoreF32(sgId, sgSum);
  }
  workgroup_barrier();
  let acc: f32 = 0.0 as f32;
  if (localId == 0) {
    for (let i = 0; i < numSubgroups; i += 1) {
      acc = acc + workgroupLoadF32(i);
    }
    workgroupStoreF32(0, acc);
  }
  workgroup_barrier();
  return workgroupLoadF32(0);
}

// Hillis-Steele shared-memory inclusive prefix sum (all barriers uniform).
export function workgroupInclusiveScanAddF32(
  val: f32,
  localId: i32,
  wgSize: i32
): f32 {
  workgroupStoreF32(localId, val);
  workgroup_barrier();
  let cur: f32 = val;
  let offset = 1;
  while (offset < wgSize) {
    let addend: f32 = 0.0 as f32;
    if (localId >= offset) {
      addend = workgroupLoadF32(localId - offset);
    }
    workgroup_barrier();
    cur = cur + addend;
    workgroupStoreF32(localId, cur);
    workgroup_barrier();
    offset = offset * 2;
  }
  return cur;
}
