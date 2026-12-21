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

// 2D/3D thread & workgroup indexing helpers (backed by native GPU builtins).
export function gpuLocalIdX(): i32 {
  return local_id_x();
}

export function gpuLocalIdY(): i32 {
  return local_id_y();
}

export function gpuLocalIdZ(): i32 {
  return local_id_z();
}

export function gpuWorkgroupIdX(): i32 {
  return workgroup_id_x();
}

export function gpuWorkgroupIdY(): i32 {
  return workgroup_id_y();
}

export function gpuWorkgroupIdZ(): i32 {
  return workgroup_id_z();
}

export function gpuNumWorkgroupsX(): i32 {
  return num_workgroups_x();
}

export function gpuNumWorkgroupsY(): i32 {
  return num_workgroups_y();
}

export function gpuNumWorkgroupsZ(): i32 {
  return num_workgroups_z();
}

export function gpuLocalLinearId2D(wgSizeX: i32): i32 {
  return local_id_y() * wgSizeX + local_id_x();
}

export function gpuLocalLinearId3D(wgSizeX: i32, wgSizeY: i32): i32 {
  return (local_id_z() * wgSizeY + local_id_y()) * wgSizeX + local_id_x();
}

export function gpuGlobalLinearId2D(width: i32): i32 {
  return thread_id_y() * width + thread_id_x();
}

export function gpuSubgroupSize(): i32 {
  return subgroup_size();
}

export function gpuSubgroupInvocationId(): i32 {
  return subgroup_invocation_id();
}

// Automatic two-level subgroup + workgroup sum reduction using hardware builtins.
// Requires uniform call across all invocations in a 1D workgroup of size `wgSize`.
export function workgroupReduceAddF32Auto(val: f32, wgSize: i32): f32 {
  let lid: i32 = local_id_x();
  let sgSize: i32 = subgroup_size();
  let laneId: i32 = subgroup_invocation_id();
  let sgId: i32 = subgroup_id();
  let numSubgroups: i32 = (wgSize + sgSize - 1) / sgSize;
  return workgroupReduceAddF32(val, lid, sgId, laneId, numSubgroups);
}
