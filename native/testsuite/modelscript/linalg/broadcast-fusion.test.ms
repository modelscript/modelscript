// SPDX-License-Identifier: AGPL-3.0-or-later
// Track B: Generalized zero-allocation broadcast fusion (.=, .+=, .-=, .*=, ./=)
// and rank-specialized std/tensor/broadcast kernels.
import { abs, sin } from "@modelscript/std/core/math";
import { alloc, arenaAllocatedBytes } from "@modelscript/std/mem/arena";
import { Matrix } from "@modelscript/std/math/matrix";
import { NdView1, NdView2 } from "@modelscript/std/math/ndview";
import {
  BC_OP_ADD,
  BC_OP_ASSIGN,
  BC_OP_DIV,
  BC_OP_MUL,
  BC_OP_SUB,
  broadcast1d,
  broadcast2d,
  broadcastAssign,
  broadcastAssignScalar,
  broadcastBinaryView1,
  broadcastBinaryView2,
} from "@modelscript/std/tensor/broadcast";

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_broadcast1d_and_assign_zero_alloc(): i32 {
  let n: isize = 8;
  unsafe {
    let a = alloc((n * 8) as usize) as f64*;
    let b = alloc((n * 8) as usize) as f64*;
    let y = alloc((n * 8) as usize) as f64*;
    let s = alloc(8) as f64*;
    s[0] = 3.0;
    for (let i: isize = 0; i < n; i += 1) {
      a[i] = (i as f64) + 1.0;
      b[i] = (i as f64) * 2.0;
      y[i] = 0.0;
    }

    let m0 = arenaAllocatedBytes();
    if (!broadcast1d(y, n, 1, a, n, 1, b, n, 1, BC_OP_ADD, BC_OP_ASSIGN)) return 1;
    if (!broadcast1d(y, n, 1, a, n, 1, s, 1, 1, BC_OP_MUL, BC_OP_ADD)) return 2;
    if (!broadcastAssign(y, n, a, n, BC_OP_SUB)) return 3;
    if (!broadcastAssignScalar(y, n, 2.0, BC_OP_MUL)) return 4;
    if (!broadcastAssignScalar(y, n, 4.0, BC_OP_DIV)) return 5;
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 6;

    // ((a + b) + 3*a - a) * 2 / 4 = (3*a + b) / 2
    for (let i: isize = 0; i < n; i += 1) {
      let want = (3.0 * a[i] + b[i]) / 2.0;
      if (!approxEq(y[i], want, 1e-12)) return 7;
    }

    let va = NdView1<f64>.fromPtr(a, n);
    let vb = NdView1<f64>.fromPtr(b, n);
    let vy = NdView1<f64>.fromPtr(y, n);
    let m2 = arenaAllocatedBytes();
    if (!broadcastBinaryView1(vy, va, vb, BC_OP_MUL, BC_OP_ASSIGN)) return 8;
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 9;
    if (!approxEq(vy.get(3), a[3] * b[3], 1e-12)) return 10;
  }
  return 0;
}

export function test_broadcast2d_zero_alloc(): i32 {
  let rows: isize = 2;
  let cols: isize = 3;
  unsafe {
    let a = alloc((rows * cols * 8) as usize) as f64*;
    let rowVec = alloc((cols * 8) as usize) as f64*;
    let colVec = alloc((rows * 8) as usize) as f64*;
    let out = alloc((rows * cols * 8) as usize) as f64*;
    for (let i: isize = 0; i < rows * cols; i += 1) {
      a[i] = (i as f64) + 1.0;
      out[i] = 0.0;
    }
    rowVec[0] = 10.0;
    rowVec[1] = 20.0;
    rowVec[2] = 30.0;
    colVec[0] = 2.0;
    colVec[1] = 3.0;

    let m0 = arenaAllocatedBytes();
    // out .= a .+ rowVec(1, 3)
    if (!broadcast2d(out, rows, cols, cols, 1, a, rows, cols, cols, 1, rowVec, 1, cols, cols, 1, BC_OP_ADD, BC_OP_ASSIGN)) return 1;
    // out .*= colVec(2, 1) (via broadcast2d with a=out, b=colVec)
    if (!broadcast2d(out, rows, cols, cols, 1, out, rows, cols, cols, 1, colVec, rows, 1, 1, 1, BC_OP_MUL, BC_OP_ASSIGN)) return 2;
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 3;

    // Row 0: (1+10)*2=22, (2+20)*2=44, (3+30)*2=66
    // Row 1: (4+10)*3=42, (5+20)*3=75, (6+30)*3=108
    if (!approxEq(out[0], 22.0, 1e-12) || !approxEq(out[2], 66.0, 1e-12)) return 4;
    if (!approxEq(out[3], 42.0, 1e-12) || !approxEq(out[5], 108.0, 1e-12)) return 5;

    let va = NdView2<f64>.fromRowMajor(a, rows, cols);
    let vb = NdView2<f64>.fromRowMajor(rowVec, 1, cols);
    let vo = NdView2<f64>.fromRowMajor(out, rows, cols);
    let m2 = arenaAllocatedBytes();
    if (!broadcastBinaryView2(vo, va, vb, BC_OP_ADD, BC_OP_ASSIGN)) return 6;
    let m3 = arenaAllocatedBytes();
    if (m3 != m2) return 7;
    if (!approxEq(vo.get(1, 2), 36.0, 1e-12)) return 8;
  }
  return 0;
}

export function test_fused_broadcast_assign_matrix(): i32 {
  let A = [1.0, 2.0; 3.0, 4.0];
  let B = [10.0, 20.0; 30.0, 40.0];
  let Y = Matrix.zeros(2, 2);

  let m0 = arenaAllocatedBytes();
  Y .= A .+ B .* 2.0;
  Y .+= 1.0;
  Y .-= 0.5;
  Y .*= 2.0;
  Y ./= 4.0;
  let m1 = arenaAllocatedBytes();
  if (m1 != m0) return 1;

  // ((a + 2*b) + 1 - 0.5) * 2 / 4 = (a + 2*b + 0.5) / 2
  if (!approxEq(Y.get(0, 0), (1.0 + 20.0 + 0.5) / 2.0, 1e-12)) return 2;
  if (!approxEq(Y.get(0, 1), (2.0 + 40.0 + 0.5) / 2.0, 1e-12)) return 3;
  if (!approxEq(Y.get(1, 0), (3.0 + 60.0 + 0.5) / 2.0, 1e-12)) return 4;
  if (!approxEq(Y.get(1, 1), (4.0 + 80.0 + 0.5) / 2.0, 1e-12)) return 5;

  // Scalar call fused inside broadcast assign:
  let m2 = arenaAllocatedBytes();
  Y .= sin.(A);
  let m3 = arenaAllocatedBytes();
  if (m3 != m2) return 6;
  if (!approxEq(Y.get(0, 0), sin(1.0), 1e-12)) return 7;
  if (!approxEq(Y.get(1, 1), sin(4.0), 1e-12)) return 8;
  return 0;
}

export function test_fused_broadcast_assign_ndview1(): i32 {
  let n: isize = 6;
  unsafe {
    let ab = alloc((n * 8) as usize) as f64*;
    let bb = alloc((n * 8) as usize) as f64*;
    let yb = alloc((n * 8) as usize) as f64*;
    for (let i: isize = 0; i < n; i += 1) {
      ab[i] = (i as f64) + 1.0;
      bb[i] = (i as f64) * 3.0;
      yb[i] = 0.0;
    }
    let a = NdView1<f64>.fromPtr(ab, n);
    let b = NdView1<f64>.fromPtr(bb, n);
    let y = NdView1<f64>.fromPtr(yb, n);

    let m0 = arenaAllocatedBytes();
    y .= a .+ b .* 2.0;
    y .+= a;
    y .*= 0.5;
    let m1 = arenaAllocatedBytes();
    if (m1 != m0) return 1;

    for (let i: isize = 0; i < n; i += 1) {
      let want = (ab[i] + bb[i] * 2.0 + ab[i]) * 0.5;
      if (!approxEq(y.get(i), want, 1e-12)) return 2;
    }
  }
  return 0;
}
