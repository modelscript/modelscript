// SPDX-License-Identifier: AGPL-3.0-or-later
// Sparse Colored Jacobian (Curtis-Powell-Reid Graph Coloring) for Large-Scale DAEs.

import { stdAlloc } from "../alloc/arena";

// Greedy Curtis-Powell-Reid column coloring on CSR sparsity pattern (n x n).
// Returns number of colors used; outColor[c] in 0..(numColors-1).
export fn sparseColorCpr(
  n: i32,
  rowPtr: ptr<i32>,
  colIdx: ptr<i32>,
  outColor: ptr<i32>
): i32 {
  if (n <= 0) return 0;
  for (let c: i32 = 0; c < n; c += 1) outColor[c] = -1;

  // Build transpose CSC (colPtr, rowIdx) to find columns sharing a row
  let colCounts: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let nnz: i32 = rowPtr[n];
  for (let k: i32 = 0; k < nnz; k += 1) colCounts[colIdx[k]] += 1;

  let cscPtr: ptr<i32> = stdAlloc((n + 1) * 4) as ptr<i32>;
  let cscRow: ptr<i32> = stdAlloc((nnz > 0 ? nnz : 1) * 4) as ptr<i32>;
  let curOff: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let c: i32 = 0; c < n; c += 1) {
    cscPtr[c + 1] = cscPtr[c] + colCounts[c];
    curOff[c] = cscPtr[c];
  }
  for (let r: i32 = 0; r < n; r += 1) {
    for (let k: i32 = rowPtr[r]; k < rowPtr[r + 1]; k += 1) {
      let c: i32 = colIdx[k];
      cscRow[curOff[c]] = r;
      curOff[c] += 1;
    }
  }

  let forbidden: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) forbidden[i] = -1;
  let numColors: i32 = 0;

  for (let c: i32 = 0; c < n; c += 1) {
    // Mark colors of any column c2 that shares a row with column c
    for (let ck: i32 = cscPtr[c]; ck < cscPtr[c + 1]; ck += 1) {
      let r: i32 = cscRow[ck];
      for (let rk: i32 = rowPtr[r]; rk < rowPtr[r + 1]; rk += 1) {
        let c2: i32 = colIdx[rk];
        let col2: i32 = outColor[c2];
        if (col2 >= 0) forbidden[col2] = c;
      }
    }
    let chosen: i32 = 0;
    while (chosen < numColors && forbidden[chosen] == c) chosen += 1;
    outColor[c] = chosen;
    if (chosen >= numColors) numColors = chosen + 1;
  }
  return numColors;
}

// Scatters a perturbed residual difference (fPert - fBase)/h for color `colorId` into CSR `vals`.
@no_gc
export fn sparseJacScatterColor(
  n: i32,
  rowPtr: ptr<i32>,
  colIdx: ptr<i32>,
  vals: ptr<f64>,
  colorId: i32,
  colColors: ptr<i32>,
  fBase: ptr<f64>,
  fPert: ptr<f64>,
  invH: f64
): void {
  for (let r: i32 = 0; r < n; r += 1) {
    let df: f64 = (fPert[r] - fBase[r]) * invH;
    for (let k: i32 = rowPtr[r]; k < rowPtr[r + 1]; k += 1) {
      if (colColors[colIdx[k]] == colorId) {
        vals[k] = df;
      }
    }
  }
}

export newtype ColorId = i32;

export enum ColoringAlgorithm {
  CprGreedy = 0,
}

export struct SparseJacBuilder {
  dim: i32;
  nnz: i32;
  rowPtr: ptr<i32>;
  colIdx: ptr<i32>;
  vals: ptr<f64>;
  colColors: ptr<i32>;
  numColors: i32;
  algo: i32;

  fn create(dim: i32, rowPtr: ptr<i32>, colIdx: ptr<i32>, vals: ptr<f64>): ptr<SparseJacBuilder> {
    let n: i32 = dim > 0 ? dim : 1;
    let p: usize = stdAlloc(sizeof(SparseJacBuilder));
    let s: ptr<SparseJacBuilder> = p as ptr<SparseJacBuilder>;
    s.dim = dim > 0 ? dim : 0;
    s.nnz = dim > 0 ? rowPtr[dim] : 0;
    s.rowPtr = rowPtr;
    s.colIdx = colIdx;
    s.vals = vals;
    s.colColors = stdAlloc(n * 4) as ptr<i32>;
    for (let i: i32 = 0; i < n; i += 1) s.colColors[i] = -1;
    s.numColors = 0;
    s.algo = ColoringAlgorithm.CprGreedy as i32;
    return s;
  }

  fn computeColoring(self: ptr<SparseJacBuilder>): i32 {
    if ((self as usize) == 0 || self.dim <= 0) return 0;
    self.numColors = sparseColorCpr(self.dim, self.rowPtr, self.colIdx, self.colColors);
    return self.numColors;
  }

  fn colorCount(self: ptr<SparseJacBuilder>): i32 {
    if ((self as usize) == 0) return 0;
    return self.numColors;
  }

  fn colorOf(self: ptr<SparseJacBuilder>, col: i32): ColorId {
    if ((self as usize) == 0 || col < 0 || col >= self.dim) return (-1) as ColorId;
    return self.colColors[col] as ColorId;
  }

  fn scatterColor(self: ptr<SparseJacBuilder>, colorId: ColorId, fBase: ptr<f64>, fPert: ptr<f64>, invH: f64): void {
    if ((self as usize) == 0 || self.dim <= 0) return;
    sparseJacScatterColor(
      self.dim,
      self.rowPtr,
      self.colIdx,
      self.vals,
      colorId as i32,
      self.colColors,
      fBase,
      fPert,
      invH
    );
  }
}
