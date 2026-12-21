// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 Round 2 GPU compute kernel: subgroup collectives + workgroup shared memory + barrier.

@kernel
@workgroup_size(64, 1, 1)
export function reduce_collective_kernel(src: f32*, dst: f32*, n: i32): void {
  let lid = local_id_x();
  let wg = workgroup_id_x();
  let sg = subgroup_id();
  let idx = wg * 64 + lid;
  let val: f32 = 0.0 as f32;
  if (idx < n) {
    unsafe { val = src[idx]; }
  }
  let sgSum = subgroup_reduce_add_f32(val);
  let shuf = subgroup_shuffle_f32(sgSum, 0);
  let mask = subgroup_ballot(val > (0.0 as f32));
  workgroupStoreF32(lid, shuf + (mask as f32));
  workgroup_barrier();
  let loaded = workgroupLoadF32(lid);
  if (idx < n) {
    unsafe { dst[idx] = loaded + (sg as f32); }
  }
}
