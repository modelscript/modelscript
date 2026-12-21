// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation strided N-dimensional views (`NdView1`, `NdView2`, `NdView3`)
// and `@effects(no_alloc)` `f64` kernels (`nd1Dot`, `nd1Axpy`, `nd2Matmul`).

export struct NdView1<T> {
  data: T*;
  offset: isize;
  len: isize;
  stride: isize;

  static fromPtr(data: T*, len: isize): NdView1<T> {
    return NdView1<T> {
      data: data,
      offset: 0,
      len: len,
      stride: 1,
    };
  }

  static fromSlice(s: T[]): NdView1<T> {
    return NdView1<T> {
      data: s.data,
      offset: 0,
      len: s.len,
      stride: 1,
    };
  }

  get(i: isize): T {
    unsafe {
      return this.data[this.offset + i * this.stride];
    }
  }

  set(i: isize, v: T): void {
    unsafe {
      this.data[this.offset + i * this.stride] = v;
    }
  }

  slice(start: isize, end: isize, step: isize): NdView1<T> {
    if (step == 0) {
      return NdView1<T> { data: this.data, offset: this.offset, len: 0, stride: this.stride };
    }
    if (step > 0) {
      let s = start;
      let e = end;
      if (s < 0) s = 0;
      if (e > this.len) e = this.len;
      if (s >= e) {
        return NdView1<T> { data: this.data, offset: this.offset, len: 0, stride: this.stride * step };
      }
      let newLen = (e - s + step - 1) / step;
      return NdView1<T> {
        data: this.data,
        offset: this.offset + s * this.stride,
        len: newLen,
        stride: this.stride * step,
      };
    }
    // Negative step: walk backwards from `start` down past `end` (exclusive).
    let s = start;
    let e = end;
    if (s >= this.len) s = this.len - 1;
    if (e < -1) e = -1;
    if (s <= e) {
      return NdView1<T> { data: this.data, offset: this.offset, len: 0, stride: this.stride * step };
    }
    let posStep = -step;
    let newLen = (s - e + posStep - 1) / posStep;
    return NdView1<T> {
      data: this.data,
      offset: this.offset + s * this.stride,
      len: newLen,
      stride: this.stride * step,
    };
  }

  reverse(): NdView1<T> {
    if (this.len <= 0) {
      return NdView1<T> { data: this.data, offset: this.offset, len: 0, stride: -this.stride };
    }
    return NdView1<T> {
      data: this.data,
      offset: this.offset + (this.len - 1) * this.stride,
      len: this.len,
      stride: -this.stride,
    };
  }

  isContiguous(): bool {
    return this.stride == 1;
  }
}

export struct NdView2<T> {
  data: T*;
  offset: isize;
  rows: isize;
  cols: isize;
  rowStride: isize;
  colStride: isize;

  static fromRowMajor(data: T*, rows: isize, cols: isize): NdView2<T> {
    return NdView2<T> {
      data: data,
      offset: 0,
      rows: rows,
      cols: cols,
      rowStride: cols,
      colStride: 1,
    };
  }

  get(r: isize, c: isize): T {
    unsafe {
      return this.data[this.offset + r * this.rowStride + c * this.colStride];
    }
  }

  set(r: isize, c: isize, v: T): void {
    unsafe {
      this.data[this.offset + r * this.rowStride + c * this.colStride] = v;
    }
  }

  row(r: isize): NdView1<T> {
    return NdView1<T> {
      data: this.data,
      offset: this.offset + r * this.rowStride,
      len: this.cols,
      stride: this.colStride,
    };
  }

  col(c: isize): NdView1<T> {
    return NdView1<T> {
      data: this.data,
      offset: this.offset + c * this.colStride,
      len: this.rows,
      stride: this.rowStride,
    };
  }

  // O(1) zero-copy transpose by swapping rows/cols and rowStride/colStride.
  transpose(): NdView2<T> {
    return NdView2<T> {
      data: this.data,
      offset: this.offset,
      rows: this.cols,
      cols: this.rows,
      rowStride: this.colStride,
      colStride: this.rowStride,
    };
  }

  subview(r0: isize, r1: isize, c0: isize, c1: isize): NdView2<T> {
    let nr = r1 - r0;
    let nc = c1 - c0;
    if (nr < 0) nr = 0;
    if (nc < 0) nc = 0;
    return NdView2<T> {
      data: this.data,
      offset: this.offset + r0 * this.rowStride + c0 * this.colStride,
      rows: nr,
      cols: nc,
      rowStride: this.rowStride,
      colStride: this.colStride,
    };
  }

  isContiguous(): bool {
    return this.colStride == 1 && this.rowStride == this.cols;
  }
}

export struct NdView3<T> {
  data: T*;
  offset: isize;
  depth: isize;
  rows: isize;
  cols: isize;
  depthStride: isize;
  rowStride: isize;
  colStride: isize;

  static fromRowMajor(data: T*, depth: isize, rows: isize, cols: isize): NdView3<T> {
    return NdView3<T> {
      data: data,
      offset: 0,
      depth: depth,
      rows: rows,
      cols: cols,
      depthStride: rows * cols,
      rowStride: cols,
      colStride: 1,
    };
  }

  get(d: isize, r: isize, c: isize): T {
    unsafe {
      return this.data[this.offset + d * this.depthStride + r * this.rowStride + c * this.colStride];
    }
  }

  set(d: isize, r: isize, c: isize, v: T): void {
    unsafe {
      this.data[this.offset + d * this.depthStride + r * this.rowStride + c * this.colStride] = v;
    }
  }

  sliceDepth(d: isize): NdView2<T> {
    return NdView2<T> {
      data: this.data,
      offset: this.offset + d * this.depthStride,
      rows: this.rows,
      cols: this.cols,
      rowStride: this.rowStride,
      colStride: this.colStride,
    };
  }

  // O(1) zero-copy swap of the last two axes (rows <-> cols).
  transposeLastTwo(): NdView3<T> {
    return NdView3<T> {
      data: this.data,
      offset: this.offset,
      depth: this.depth,
      rows: this.cols,
      cols: this.rows,
      depthStride: this.depthStride,
      rowStride: this.colStride,
      colStride: this.rowStride,
    };
  }
}

// Statically verified 1D bounds predicate and strided index helpers.
export function nd1InBounds(len: isize, i: isize): bool {
  require len >= 0;
  return i >= 0 && i < len;
}

export function nd1Index(offset: isize, i: isize, stride: isize): isize {
  require offset >= 0 && i >= 0 && stride >= 0;
  ensure result >= offset;
  let delta = i * stride;
  if (delta < 0) return offset;
  let idx = offset + delta;
  if (idx < offset) return offset;
  return idx;
}

export function nd2Index(
  offset: isize,
  r: isize,
  rowStride: isize,
  c: isize,
  colStride: isize
): isize {
  require offset >= 0 && r >= 0 && rowStride >= 0 && c >= 0 && colStride >= 0;
  ensure result >= offset;
  let rowOff = nd1Index(offset, r, rowStride);
  return nd1Index(rowOff, c, colStride);
}

export function nd1Dot(a: NdView1<f64>, b: NdView1<f64>): f64 {
  let n = a.len if a.len < b.len else b.len;
  let acc = 0.0;
  let i: isize = 0;
  if (a.isContiguous() && b.isContiguous()) {
    unsafe {
      let aPtr = a.data;
      let bPtr = b.data;
      let aOff = a.offset;
      let bOff = b.offset;
      let vAcc = f64x2Splat(0.0);
      let vecEnd = n & (-2);
      while (i < vecEnd) {
        let va = simdLoad128(&aPtr[aOff + i]);
        let vb = simdLoad128(&bPtr[bOff + i]);
        vAcc = f64x2Add(vAcc, f64x2Mul(va, vb));
        i += 2;
      }
      acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
      while (i < n) {
        acc += aPtr[aOff + i] * bPtr[bOff + i];
        i += 1;
      }
      return acc;
    }
  }
  while (i < n) {
    acc += a.get(i) * b.get(i);
    i += 1;
  }
  return acc;
}

export function nd1Axpy(alpha: f64, x: NdView1<f64>, y: NdView1<f64>): void {
  let n = x.len if x.len < y.len else y.len;
  let i: isize = 0;
  if (x.isContiguous() && y.isContiguous()) {
    unsafe {
      let xPtr = x.data;
      let yPtr = y.data;
      let xOff = x.offset;
      let yOff = y.offset;
      let vAlpha = f64x2Splat(alpha);
      let vecEnd = n & (-2);
      while (i < vecEnd) {
        let vx = simdLoad128(&xPtr[xOff + i]);
        let vy = simdLoad128(&yPtr[yOff + i]);
        simdStore128(&yPtr[yOff + i], f64x2Add(vy, f64x2Mul(vAlpha, vx)));
        i += 2;
      }
      while (i < n) {
        yPtr[yOff + i] = yPtr[yOff + i] + alpha * xPtr[xOff + i];
        i += 1;
      }
    }
    return;
  }
  while (i < n) {
    y.set(i, y.get(i) + alpha * x.get(i));
    i += 1;
  }
}

export function nd2Matmul(a: NdView2<f64>, b: NdView2<f64>, out: NdView2<f64>): void {
  let m = a.rows;
  let kLen = a.cols;
  let n = b.cols;
  if (a.colStride == 1 && b.colStride == 1 && out.colStride == 1) {
    unsafe {
      let aData = a.data;
      let bData = b.data;
      let outData = out.data;
      let aOff = a.offset;
      let bOff = b.offset;
      let oOff = out.offset;
      let aRS = a.rowStride;
      let bRS = b.rowStride;
      let oRS = out.rowStride;
      let vecEnd = n & (-2);
      let vZero = f64x2Splat(0.0);
      for (let r: isize = 0; r < m; r += 1) {
        let aRowOff = aOff + r * aRS;
        let oRowOff = oOff + r * oRS;
        let c: isize = 0;
        while (c < vecEnd) {
          simdStore128(&outData[oRowOff + c], vZero);
          c += 2;
        }
        while (c < n) {
          outData[oRowOff + c] = 0.0;
          c += 1;
        }
        for (let k: isize = 0; k < kLen; k += 1) {
          let aik = aData[aRowOff + k];
          let vAik = f64x2Splat(aik);
          let bRowOff = bOff + k * bRS;
          c = 0;
          while (c < vecEnd) {
            let vo = simdLoad128(&outData[oRowOff + c]);
            let vb = simdLoad128(&bData[bRowOff + c]);
            simdStore128(&outData[oRowOff + c], f64x2Add(vo, f64x2Mul(vAik, vb)));
            c += 2;
          }
          while (c < n) {
            outData[oRowOff + c] = outData[oRowOff + c] + aik * bData[bRowOff + c];
            c += 1;
          }
        }
      }
    }
    return;
  }
  for (let r: isize = 0; r < m; r += 1) {
    let ar = a.row(r);
    for (let c: isize = 0; c < n; c += 1) {
      let bc = b.col(c);
      let acc = 0.0;
      for (let k: isize = 0; k < kLen; k += 1) {
        acc += ar.get(k) * bc.get(k);
      }
      out.set(r, c, acc);
    }
  }
}
