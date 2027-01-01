// SPDX-License-Identifier: AGPL-3.0-or-later
// Track B runtime tests for std/math/matrix.ms and std/tensor/broadcast.ms kernels.
import { abs } from "@modelscript/std/core/math";
import { alloc, arenaAllocatedBytes } from "@modelscript/std/mem/arena";
import { Complex } from "@modelscript/std/math/complex";
import {
  ComplexMatrix,
  Matrix,
  SOLVE_KIND_CHOLESKY,
  SOLVE_KIND_LU,
  SOLVE_KIND_QR_LS,
  SOLVE_KIND_QR_MIN_NORM,
  TypedMatrix,
} from "@modelscript/std/math/matrix";
import { NdView1, NdView2 } from "@modelscript/std/math/ndview";
import {
  BC_OP_ADD,
  BC_OP_ASSIGN,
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

export function test_matrix_stdlib_transpose_and_concat(): i32 {
  unsafe {
    let raw = alloc(6 * 8) as f64*;
    raw[0] = 1.0; raw[1] = 2.0; raw[2] = 3.0;
    raw[3] = 4.0; raw[4] = 5.0; raw[5] = 6.0;
    let A = Matrix.fromRows(2, 3, raw);
    let At = A.T;
    let Ah = A.H;
    if ((At.data as usize) != (A.data as usize)) return 1;
    if ((Ah.data as usize) != (A.data as usize)) return 2;
    if (At.rows != 3 || At.cols != 2) return 3;
    if (!approxEq(At.get(2, 0), 3.0, 1e-12) || !approxEq(At.get(1, 1), 5.0, 1e-12)) return 4;

    At.set(2, 0, 42.0);
    if (!approxEq(A.get(0, 2), 42.0, 1e-12)) return 5;

    let tl = Matrix.identity(2);
    let tr = Matrix.zeros(2, 1);
    tr.set(0, 0, 5.0);
    tr.set(1, 0, 6.0);
    let bl = Matrix.zeros(1, 2);
    bl.set(0, 0, 7.0);
    bl.set(0, 1, 8.0);
    let br = Matrix.identity(1);
    br.set(0, 0, 9.0);
    let M = Matrix.concatBlocks(tl, tr, bl, br);
    if (M.rows != 3 || M.cols != 3) return 6;
    if (!approxEq(M.get(0, 0), 1.0, 1e-12) || !approxEq(M.get(0, 2), 5.0, 1e-12)) return 7;
    if (!approxEq(M.get(2, 1), 8.0, 1e-12) || !approxEq(M.get(2, 2), 9.0, 1e-12)) return 8;

    let Z = ComplexMatrix.zeros(2, 2);
    Z.set(0, 1, Complex { re: 3.0, im: 4.0 });
    let Zh = Z.H;
    if ((Zh.data as usize) != (Z.data as usize)) return 9;
    let e = Zh.get(1, 0);
    if (!approxEq(e.re, 3.0, 1e-12) || !approxEq(e.im, -4.0, 1e-12)) return 10;

    let ibuf = alloc(6 * 4) as i32*;
    for (let i: isize = 0; i < 6; i += 1) ibuf[i] = (i + 1) as i32;
    let tm = TypedMatrix<i32>.fromPtr(2, 3, ibuf);
    let tmt = tm.transpose();
    if (tmt.get(1, 0) != 2 || tmt.get(2, 1) != 6) return 11;
  }
  return 0;
}

export function test_matrix_stdlib_solve_dispatch(): i32 {
  unsafe {
    let kindPtr = alloc(4) as i32*;
    kindPtr[0] = 0;
    // 1. SPD Cholesky
    let spdA = Matrix.zeros(3, 3);
    spdA.set(0, 0, 4.0); spdA.set(0, 1, 1.0);
    spdA.set(1, 0, 1.0); spdA.set(1, 1, 3.0); spdA.set(1, 2, 1.0);
    spdA.set(2, 1, 1.0); spdA.set(2, 2, 2.0);
    let spdB = Matrix.zeros(3, 1);
    spdB.set(0, 0, 5.0); spdB.set(1, 0, 5.0); spdB.set(2, 0, 3.0);
    let xSpd = Matrix.solveWithKind(spdA, spdB, kindPtr);
    if (xSpd == null || kindPtr[0] != SOLVE_KIND_CHOLESKY) return 1;
    if (!approxEq(xSpd.get(0, 0), 1.0, 1e-11) || !approxEq(xSpd.get(1, 0), 1.0, 1e-11) || !approxEq(xSpd.get(2, 0), 1.0, 1e-11)) return 2;

    // 2. General square LU (multi-RHS)
    let luA = Matrix.zeros(3, 3);
    luA.set(0, 0, 2.0);  luA.set(0, 1, 1.0);  luA.set(0, 2, -1.0);
    luA.set(1, 0, -3.0); luA.set(1, 1, -1.0); luA.set(1, 2, 2.0);
    luA.set(2, 0, -2.0); luA.set(2, 1, 1.0);  luA.set(2, 2, 2.0);
    let luB = Matrix.zeros(3, 2);
    luB.set(0, 0, 8.0);   luB.set(0, 1, 1.0);
    luB.set(1, 0, -11.0); luB.set(1, 1, 0.0);
    luB.set(2, 0, -3.0);  luB.set(2, 1, 2.0);
    let xLu = Matrix.solveWithKind(luA, luB, kindPtr);
    if (xLu == null || kindPtr[0] != SOLVE_KIND_LU) return 3;
    if (!approxEq(xLu.get(0, 0), 2.0, 1e-11) || !approxEq(xLu.get(1, 0), 3.0, 1e-11) || !approxEq(xLu.get(2, 0), -1.0, 1e-11)) return 4;
    let luRes = luA.mul(xLu).sub(luB);
    for (let r: isize = 0; r < 3; r += 1) {
      for (let c: isize = 0; c < 2; c += 1) {
        if (!approxEq(luRes.get(r, c), 0.0, 1e-11)) return 5;
      }
    }

    // 3. Tall least squares QR
    let tA = Matrix.zeros(4, 2);
    tA.set(0, 0, 1.0); tA.set(0, 1, 0.0);
    tA.set(1, 0, 1.0); tA.set(1, 1, 1.0);
    tA.set(2, 0, 1.0); tA.set(2, 1, 2.0);
    tA.set(3, 0, 1.0); tA.set(3, 1, 3.0);
    let tB = Matrix.zeros(4, 1);
    tB.set(0, 0, 1.1); tB.set(1, 0, 2.9); tB.set(2, 0, 5.1); tB.set(3, 0, 6.9);
    let xLs = Matrix.solveWithKind(tA, tB, kindPtr);
    if (xLs == null || kindPtr[0] != SOLVE_KIND_QR_LS) return 6;
    let grad = tA.T.mul(tA.mul(xLs).sub(tB));
    if (!approxEq(grad.get(0, 0), 0.0, 1e-11) || !approxEq(grad.get(1, 0), 0.0, 1e-11)) return 7;

    // 4. Wide minimum-norm QR
    let wA = Matrix.zeros(2, 3);
    wA.set(0, 0, 1.0); wA.set(0, 1, 2.0); wA.set(0, 2, 0.0);
    wA.set(1, 0, 0.0); wA.set(1, 1, 1.0); wA.set(1, 2, 1.0);
    let wB = Matrix.zeros(2, 1);
    wB.set(0, 0, 5.0); wB.set(1, 0, 3.0);
    let xMn = Matrix.solveWithKind(wA, wB, kindPtr);
    if (xMn == null || kindPtr[0] != SOLVE_KIND_QR_MIN_NORM) return 8;
    if (!approxEq(xMn.get(0, 0), 2.0 / 3.0, 1e-11)) return 9;
    if (!approxEq(xMn.get(1, 0), 13.0 / 6.0, 1e-11)) return 10;
    if (!approxEq(xMn.get(2, 0), 5.0 / 6.0, 1e-11)) return 11;
  }
  return 0;
}

export function test_broadcast_kernels_zero_alloc(): i32 {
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
    if (arenaAllocatedBytes() != m0) return 5;
    for (let i: isize = 0; i < n; i += 1) {
      let want = (3.0 * a[i] + b[i]) * 2.0;
      if (!approxEq(y[i], want, 1e-12)) return 6;
    }

    let rowVec = alloc(3 * 8) as f64*;
    rowVec[0] = 10.0; rowVec[1] = 20.0; rowVec[2] = 30.0;
    let matOut = alloc(6 * 8) as f64*;
    let m1 = arenaAllocatedBytes();
    if (!broadcast2d(matOut, 2, 3, 3, 1, a, 2, 3, 3, 1, rowVec, 1, 3, 3, 1, BC_OP_ADD, BC_OP_ASSIGN)) return 7;
    if (arenaAllocatedBytes() != m1) return 8;
    if (!approxEq(matOut[0], 11.0, 1e-12) || !approxEq(matOut[5], 36.0, 1e-12)) return 9;

    let v1a = NdView1<f64>.fromPtr(a, n);
    let v1b = NdView1<f64>.fromPtr(b, n);
    let v1y = NdView1<f64>.fromPtr(y, n);
    let m2 = arenaAllocatedBytes();
    if (!broadcastBinaryView1(v1y, v1a, v1b, BC_OP_MUL, BC_OP_ASSIGN)) return 10;
    if (arenaAllocatedBytes() != m2) return 11;
    if (!approxEq(v1y.get(4), a[4] * b[4], 1e-12)) return 12;

    let v2a = NdView2<f64>.fromRowMajor(a, 2, 3);
    let v2b = NdView2<f64>.fromRowMajor(rowVec, 1, 3);
    let v2o = NdView2<f64>.fromRowMajor(matOut, 2, 3);
    let m3 = arenaAllocatedBytes();
    if (!broadcastBinaryView2(v2o, v2a, v2b, BC_OP_ADD, BC_OP_ASSIGN)) return 13;
    if (arenaAllocatedBytes() != m3) return 14;
    if (!approxEq(v2o.get(1, 1), 25.0, 1e-12)) return 15;
  }
  return 0;
}
