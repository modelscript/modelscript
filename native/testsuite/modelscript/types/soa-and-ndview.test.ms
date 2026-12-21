// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2D: SoA columnar containers and zero-alloc strided NdView1/2/3 + @effects(no_alloc) kernels.
import { alloc, arenaAllocatedBytes } from "@modelscript/std/mem/arena";
import { Column, SoA2, SoA3, SoA4 } from "@modelscript/std/coll/soa";
import { NdView1, NdView2, NdView3, nd1Dot, nd1Axpy, nd2Matmul } from "@modelscript/std/math";

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export function test_soa_containers(): i32 {
  let col = new Column<i32>(4);
  if (!col.isEmpty()) return 1;
  for (let i: isize = 0; i < 12; i += 1) {
    col.push((i * 3) as i32);
  }
  if (col.len != 12) return 2;
  let cs = col.asSlice();
  if (cs.len != 12 || cs[0] != 0 || cs[5] != 15 || cs[11] != 33) return 3;
  col.set(2, 99);
  if (col.get(2) != 99) return 4;
  col.clear();
  if (!col.isEmpty()) return 5;

  let s2 = new SoA2<i32, f64>(4);
  for (let i: isize = 0; i < 10; i += 1) {
    s2.push(i as i32, (i as f64) * 1.5);
  }
  if (s2.len != 10 || s2.isEmpty()) return 10;
  let c20 = s2.col0Slice();
  let c21 = s2.col1Slice();
  if (c20.len != 10 || c21.len != 10) return 11;
  // Verify contiguous column stride in memory (no interleaving).
  if ((((&s2.col0[1]) as usize) - ((&s2.col0[0]) as usize)) != (sizeof(i32) as usize)) return 12;
  if ((((&s2.col1[1]) as usize) - ((&s2.col1[0]) as usize)) != (sizeof(f64) as usize)) return 13;
  if (c20[7] != 7 || absF64(c21[7] - 10.5) > 1e-12) return 14;

  let s3 = new SoA3<i32, f64, i32>(4);
  for (let i: isize = 0; i < 9; i += 1) {
    s3.push(i as i32, (i as f64) + 0.25, (i * 10) as i32);
  }
  if (s3.col0Slice()[8] != 8 || absF64(s3.col1Slice()[8] - 8.25) > 1e-12 || s3.col2Slice()[8] != 80) return 20;

  let s4 = new SoA4<f64, f64, f64, i32>(2);
  for (let i: isize = 0; i < 11; i += 1) {
    let fi = i as f64;
    s4.push(fi, fi * 2.0, fi * 3.0, (i + 100) as i32);
  }
  if (s4.len != 11) return 30;
  let x = s4.col0Slice();
  let y = s4.col1Slice();
  let z = s4.col2Slice();
  let id = s4.col3Slice();
  if (absF64(x[10] - 10.0) > 1e-12 || absF64(y[10] - 20.0) > 1e-12 || absF64(z[10] - 30.0) > 1e-12 || id[10] != 110) return 31;

  // Heap-backed SoA2 frees cleanly via destructor.
  let hs = SoA2<i32, f64>.withHeap(4);
  for (let i: isize = 0; i < 12; i += 1) {
    hs.push(i as i32, i as f64);
  }
  if (hs.col0Slice()[11] != 11 || absF64(hs.col1Slice()[11] - 11.0) > 1e-12) return 40;
  hs.free();

  return 0;
}

@effects(no_alloc)
function runNdViewKernels(aPtr: f64*, bPtr: f64*, mAPtr: f64*, mBPtr: f64*, mOutPtr: f64*, t3Ptr: f64*): i32 {
  // NdView1 slicing, reverse, contiguity
  let va = NdView1<f64>.fromPtr(aPtr, 7);
  let vb = NdView1<f64>.fromPtr(bPtr, 7);
  if (!va.isContiguous()) return 1;
  let even = va.slice(0, 7, 2);
  if (even.len != 4 || even.isContiguous()) return 2;
  if (even.get(0) != 1.0 || even.get(1) != 3.0 || even.get(2) != 5.0 || even.get(3) != 7.0) return 3;
  let rev = va.reverse();
  if (rev.len != 7 || rev.get(0) != 7.0 || rev.get(6) != 1.0) return 4;

  // nd1Dot (contiguous fast path, odd length 7)
  let dotFull = nd1Dot(va, vb);
  // a = [1,2,3,4,5,6,7], b = [2,3,4,5,6,7,8]
  // dot = 2 + 6 + 12 + 20 + 30 + 42 + 56 = 168
  if (dotFull != 168.0) return 5;

  // nd1Dot (strided path)
  let dotEven = nd1Dot(even, vb.slice(0, 7, 2));
  // 1*2 + 3*4 + 5*6 + 7*8 = 2 + 12 + 30 + 56 = 100
  if (dotEven != 100.0) return 6;

  // nd1Axpy: y = y + 2.0 * x
  nd1Axpy(2.0, va, vb);
  if (vb.get(0) != 4.0 || vb.get(6) != 22.0) return 7;

  // NdView2 row, col, O(1) transpose, subview, matmul
  let mA = NdView2<f64>.fromRowMajor(mAPtr, 2, 3);
  let mB = NdView2<f64>.fromRowMajor(mBPtr, 3, 2);
  let mOut = NdView2<f64>.fromRowMajor(mOutPtr, 2, 2);
  if (!mA.isContiguous()) return 10;
  let mAT = mA.transpose();
  if (mAT.rows != 3 || mAT.cols != 2 || mAT.isContiguous()) return 11;
  if (mAT.get(2, 1) != mA.get(1, 2)) return 12;
  let r1 = mA.row(1);
  let c1 = mA.col(1);
  if (r1.len != 3 || r1.get(0) != 4.0 || r1.get(2) != 6.0) return 13;
  if (c1.len != 2 || c1.get(0) != 2.0 || c1.get(1) != 5.0) return 14;
  let sub = mA.subview(0, 2, 1, 3);
  if (sub.rows != 2 || sub.cols != 2 || sub.get(0, 0) != 2.0 || sub.get(1, 1) != 6.0) return 15;

  nd2Matmul(mA, mB, mOut);
  // mA = [[1,2,3],[4,5,6]], mB = [[7,8],[9,10],[11,12]]
  // out = [[58,64],[139,154]]
  if (mOut.get(0, 0) != 58.0 || mOut.get(0, 1) != 64.0) return 16;
  if (mOut.get(1, 0) != 139.0 || mOut.get(1, 1) != 154.0) return 17;

  // NdView3 sliceDepth & transposeLastTwo
  let v3 = NdView3<f64>.fromRowMajor(t3Ptr, 2, 2, 3);
  let d1 = v3.sliceDepth(1);
  if (d1.get(0, 2) != 8.0 || d1.get(1, 0) != 9.0) return 20;
  let v3T = v3.transposeLastTwo();
  if (v3T.rows != 3 || v3T.cols != 2) return 21;
  if (v3T.get(1, 2, 0) != 8.0 || v3T.get(1, 0, 1) != 9.0) return 22;

  return 0;
}

export function test_ndview_no_alloc(): i32 {
  unsafe {
    let aPtr = alloc(7 * 8) as f64*;
    let bPtr = alloc(7 * 8) as f64*;
    for (let i: isize = 0; i < 7; i += 1) {
      aPtr[i] = (i + 1) as f64;
      bPtr[i] = (i + 2) as f64;
    }
    let mAPtr = alloc(6 * 8) as f64*;
    let mBPtr = alloc(6 * 8) as f64*;
    let mOutPtr = alloc(4 * 8) as f64*;
    mAPtr[0] = 1.0; mAPtr[1] = 2.0; mAPtr[2] = 3.0;
    mAPtr[3] = 4.0; mAPtr[4] = 5.0; mAPtr[5] = 6.0;
    mBPtr[0] = 7.0; mBPtr[1] = 8.0;
    mBPtr[2] = 9.0; mBPtr[3] = 10.0;
    mBPtr[4] = 11.0; mBPtr[5] = 12.0;

    let t3Ptr = alloc(12 * 8) as f64*;
    for (let i: isize = 0; i < 12; i += 1) {
      t3Ptr[i] = i as f64;
    }

    let m0 = arenaAllocatedBytes();
    let rc = runNdViewKernels(aPtr, bPtr, mAPtr, mBPtr, mOutPtr, t3Ptr);
    let m1 = arenaAllocatedBytes();
    if (rc != 0) return rc;
    if (m1 != m0) return 99;
  }
  return 0;
}
