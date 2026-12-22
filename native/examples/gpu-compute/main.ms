// SPDX-License-Identifier: AGPL-3.0-or-later
// GPU compute kernel: 1D f32 SAXPY (y[i] = a * x[i] + y[i]).
// Emit WGSL/SPIR-V with:
//   msc --emit=wgsl-mir native/examples/gpu-compute/main.ms
//   msc --emit=spirv-mir native/examples/gpu-compute/main.ms

@kernel
@workgroup_size(64, 1, 1)
export function saxpy_kernel(x: f32*, y: f32*, a: f32, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe {
      y[gid] = a * x[gid] + y[gid];
    }
  }
}
