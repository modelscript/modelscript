// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 Round 2 GPU compute kernel: 2D N x N f32 matrix multiplication.

@kernel
@workgroup_size(8, 8, 1)
export function matmul_kernel(a: f32*, b: f32*, c: f32*, n: i32): void {
  let col = thread_id_x();
  let row = thread_id_y();
  if (row < n && col < n) {
    let sum: f32 = 0.0 as f32;
    unsafe {
      for (let k = 0; k < n; k += 1) {
        sum = sum + a[row * n + k] * b[k * n + col];
      }
      c[row * n + col] = sum;
    }
  }
}
