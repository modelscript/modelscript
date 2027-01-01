// SPDX-License-Identifier: AGPL-3.0-or-later
// Rank-specialized zero-allocation broadcast kernel helpers for 1D/2D raw pointers
// and strided `NdView1` / `NdView2` buffers (`.=`, `.+=`, `.-=`, `.*=`, `./=`).
import { NdView1, NdView2 } from "../math/ndview";

export const BC_OP_ASSIGN: i32 = 0;
export const BC_OP_ADD: i32 = 1;
export const BC_OP_SUB: i32 = 2;
export const BC_OP_MUL: i32 = 3;
export const BC_OP_DIV: i32 = 4;

function bcEvalBin(op: i32, a: f64, b: f64): f64 {
  if (op == BC_OP_ADD) return a + b;
  if (op == BC_OP_SUB) return a - b;
  if (op == BC_OP_MUL) return a * b;
  if (op == BC_OP_DIV) return a / b;
  return b;
}

function bcApplyAssign(assignOp: i32, dst: f64, val: f64): f64 {
  if (assignOp == BC_OP_ADD) return dst + val;
  if (assignOp == BC_OP_SUB) return dst - val;
  if (assignOp == BC_OP_MUL) return dst * val;
  if (assignOp == BC_OP_DIV) return dst / val;
  return val;
}

function bcEffectiveStride(len: isize, stride: isize): isize {
  return 0 if len == 1 else stride;
}

// Broadcast-assign a scalar into contiguous `dst[0..dstLen]`.
export function broadcastAssignScalar(dst: f64*, dstLen: isize, val: f64, assignOp: i32): bool {
  unsafe {
    if (dstLen < 0 || (dstLen > 0 && (dst as usize) == 0)) return false;
    if (assignOp == BC_OP_ASSIGN) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] = val;
      }
      return true;
    }
    if (assignOp == BC_OP_ADD) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] += val;
      }
      return true;
    }
    if (assignOp == BC_OP_SUB) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] -= val;
      }
      return true;
    }
    if (assignOp == BC_OP_MUL) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] *= val;
      }
      return true;
    }
    if (assignOp == BC_OP_DIV) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] /= val;
      }
      return true;
    }
    return false;
  }
}

// Zero-allocation contiguous 1D broadcast assignment (`srcLen == dstLen` or `srcLen == 1`).
export function broadcastAssign(
  dst: f64*,
  dstLen: isize,
  src: f64*,
  srcLen: isize,
  assignOp: i32
): bool {
  unsafe {
    if (dstLen < 0 || (dstLen > 0 && ((dst as usize) == 0 || (src as usize) == 0))) return false;
    if (dstLen == 0) return true;
    if (srcLen == 1) {
      return broadcastAssignScalar(dst, dstLen, src[0], assignOp);
    }
    if (srcLen != dstLen) return false;
    if (assignOp == BC_OP_ASSIGN) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] = src[i];
      }
      return true;
    }
    if (assignOp == BC_OP_ADD) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] += src[i];
      }
      return true;
    }
    if (assignOp == BC_OP_SUB) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] -= src[i];
      }
      return true;
    }
    if (assignOp == BC_OP_MUL) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] *= src[i];
      }
      return true;
    }
    if (assignOp == BC_OP_DIV) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        dst[i] /= src[i];
      }
      return true;
    }
    return false;
  }
}

// Zero-allocation strided 1D broadcast assignment (`srcLen == dstLen` or `srcLen == 1`).
export function broadcastAssignStrided1d(
  dst: f64*,
  dstLen: isize,
  dstStride: isize,
  src: f64*,
  srcLen: isize,
  srcStride: isize,
  assignOp: i32
): bool {
  unsafe {
    if (dstLen < 0 || (dstLen > 0 && ((dst as usize) == 0 || (src as usize) == 0))) return false;
    if (dstLen == 0) return true;
    if (srcLen != dstLen && srcLen != 1) return false;
    let sStep = bcEffectiveStride(srcLen, srcStride);
    for (let i: isize = 0; i < dstLen; i += 1) {
      let di = i * dstStride;
      dst[di] = bcApplyAssign(assignOp, dst[di], src[i * sStep]);
    }
    return true;
  }
}

// Zero-allocation rank-1 fused binary broadcast kernel: `dst .= a <binOp> b` (or `.+=`, etc.).
export function broadcast1d(
  dst: f64*,
  dstLen: isize,
  dstStride: isize,
  a: f64*,
  aLen: isize,
  aStride: isize,
  b: f64*,
  bLen: isize,
  bStride: isize,
  binOp: i32,
  assignOp: i32
): bool {
  unsafe {
    if (dstLen < 0) return false;
    if (dstLen == 0) return true;
    if ((dst as usize) == 0 || (a as usize) == 0 || (b as usize) == 0) return false;
    if ((aLen != dstLen && aLen != 1) || (bLen != dstLen && bLen != 1)) return false;

    if (dstStride == 1 && aStride == 1 && bStride == 1 && aLen == dstLen && bLen == dstLen) {
      for (let i: isize = 0; i < dstLen; i += 1) {
        let v = bcEvalBin(binOp, a[i], b[i]);
        dst[i] = bcApplyAssign(assignOp, dst[i], v);
      }
      return true;
    }

    let aStep = bcEffectiveStride(aLen, aStride);
    let bStep = bcEffectiveStride(bLen, bStride);
    for (let i: isize = 0; i < dstLen; i += 1) {
      let di = i * dstStride;
      let v = bcEvalBin(binOp, a[i * aStep], b[i * bStep]);
      dst[di] = bcApplyAssign(assignOp, dst[di], v);
    }
    return true;
  }
}

// Zero-allocation rank-2 fused binary broadcast kernel: `dst .= a <binOp> b` (or `.+=`, etc.).
// Each operand axis must equal the destination axis or `1` (NumPy/Julia broadcasting).
export function broadcast2d(
  dst: f64*,
  dstRows: isize,
  dstCols: isize,
  dstRS: isize,
  dstCS: isize,
  a: f64*,
  aRows: isize,
  aCols: isize,
  aRS: isize,
  aCS: isize,
  b: f64*,
  bRows: isize,
  bCols: isize,
  bRS: isize,
  bCS: isize,
  binOp: i32,
  assignOp: i32
): bool {
  unsafe {
    if (dstRows < 0 || dstCols < 0) return false;
    if (dstRows == 0 || dstCols == 0) return true;
    if ((dst as usize) == 0 || (a as usize) == 0 || (b as usize) == 0) return false;
    if (aRows != dstRows && aRows != 1) return false;
    if (aCols != dstCols && aCols != 1) return false;
    if (bRows != dstRows && bRows != 1) return false;
    if (bCols != dstCols && bCols != 1) return false;

    let aStepR = bcEffectiveStride(aRows, aRS);
    let aStepC = bcEffectiveStride(aCols, aCS);
    let bStepR = bcEffectiveStride(bRows, bRS);
    let bStepC = bcEffectiveStride(bCols, bCS);

    for (let r: isize = 0; r < dstRows; r += 1) {
      let dRow = r * dstRS;
      let aRow = r * aStepR;
      let bRow = r * bStepR;
      for (let c: isize = 0; c < dstCols; c += 1) {
        let di = dRow + c * dstCS;
        let v = bcEvalBin(binOp, a[aRow + c * aStepC], b[bRow + c * bStepC]);
        dst[di] = bcApplyAssign(assignOp, dst[di], v);
      }
    }
    return true;
  }
}

export function broadcastAssignView1(dst: NdView1<f64>, src: NdView1<f64>, assignOp: i32): bool {
  unsafe {
    return broadcastAssignStrided1d(
      &dst.data[dst.offset],
      dst.len,
      dst.stride,
      &src.data[src.offset],
      src.len,
      src.stride,
      assignOp
    );
  }
}

export function broadcastAssignView2(dst: NdView2<f64>, src: NdView2<f64>, assignOp: i32): bool {
  unsafe {
    if (dst.rows < 0 || dst.cols < 0) return false;
    if (dst.rows == 0 || dst.cols == 0) return true;
    if (src.rows != dst.rows && src.rows != 1) return false;
    if (src.cols != dst.cols && src.cols != 1) return false;

    let sStepR = bcEffectiveStride(src.rows, src.rowStride);
    let sStepC = bcEffectiveStride(src.cols, src.colStride);
    for (let r: isize = 0; r < dst.rows; r += 1) {
      let dRow = dst.offset + r * dst.rowStride;
      let sRow = src.offset + r * sStepR;
      for (let c: isize = 0; c < dst.cols; c += 1) {
        let di = dRow + c * dst.colStride;
        dst.data[di] = bcApplyAssign(assignOp, dst.data[di], src.data[sRow + c * sStepC]);
      }
    }
    return true;
  }
}

export function broadcastBinaryView1(
  dst: NdView1<f64>,
  a: NdView1<f64>,
  b: NdView1<f64>,
  binOp: i32,
  assignOp: i32
): bool {
  unsafe {
    return broadcast1d(
      &dst.data[dst.offset],
      dst.len,
      dst.stride,
      &a.data[a.offset],
      a.len,
      a.stride,
      &b.data[b.offset],
      b.len,
      b.stride,
      binOp,
      assignOp
    );
  }
}

export function broadcastBinaryView2(
  dst: NdView2<f64>,
  a: NdView2<f64>,
  b: NdView2<f64>,
  binOp: i32,
  assignOp: i32
): bool {
  unsafe {
    return broadcast2d(
      &dst.data[dst.offset],
      dst.rows,
      dst.cols,
      dst.rowStride,
      dst.colStride,
      &a.data[a.offset],
      a.rows,
      a.cols,
      a.rowStride,
      a.colStride,
      &b.data[b.offset],
      b.rows,
      b.cols,
      b.rowStride,
      b.colStride,
      binOp,
      assignOp
    );
  }
}
