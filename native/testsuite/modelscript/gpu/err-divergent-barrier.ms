// SPDX-License-Identifier: AGPL-3.0-or-later
// Negative GPU uniformity test: workgroup_barrier inside divergent local_id_x branch MUST be rejected.

@kernel
@workgroup_size(64, 1, 1)
export function bad_divergent_barrier(dst: f32*): void {
  let lid = local_id_x();
  if (lid < 16) {
    workgroup_barrier();
    unsafe { dst[lid] = 1.0 as f32; }
  }
}
