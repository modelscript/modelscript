// SPDX-License-Identifier: AGPL-3.0-or-later
// CSR Sparse Jacobian Builder, Symbolic Differentiation, and Curtis-Powell-Reid Graph Coloring.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import { DaeModel, daeEvalExpr } from "./dae-model";
import { daeExprBin } from "./dae-builder";
import { DAE_OP_SUB } from "./dae-model";
import { daeDiffExpr } from "./diff";
import { daeExprDependsOnVar, daeFoldExpr } from "./simplify";

export class DaeCsrJac {
  nRows: i32;
  nCols: i32;
  nnz: i32;
  rowPtr: i32*;
  colIdx: i32*;
  vals: f64*;
  exprIds: i32*;
  colColors: i32*;
  numColors: i32;
}

// Greedy Curtis-Powell-Reid column coloring on CSR sparsity pattern (nRows x nCols).
// Returns number of colors used; outColor[c] in 0..(numColors-1).
export function daeColorCpr(
  nRows: i32,
  nCols: i32,
  rowPtr: i32*,
  colIdx: i32*,
  outColor: i32*
): i32 {
  if (nRows <= 0 || nCols <= 0) return 0;
  let nnz: i32 = 0;
  unsafe {
    nnz = rowPtr[nRows];
    for (let c: i32 = 0; c < nCols; c += 1) outColor[c] = -1;
  }

  let colCounts: i32* = 0 as i32*;
  let cscPtr: i32* = 0 as i32*;
  let cscRow: i32* = 0 as i32*;
  let curOff: i32* = 0 as i32*;
  let forbidden: i32* = 0 as i32*;
  let nnzSz: i32 = nnz if nnz > 0 else 1;
  unsafe {
    colCounts = allocUninit((nCols as usize) * 4usize) as i32*;
    fillBytes(colCounts as usize, 0u8, (nCols as usize) * 4usize);
    for (let k: i32 = 0; k < nnz; k += 1) {
      let c: i32 = colIdx[k];
      if (c >= 0 && c < nCols) colCounts[c] += 1;
    }

    cscPtr = allocUninit(((nCols + 1) as usize) * 4usize) as i32*;
    cscRow = allocUninit((nnzSz as usize) * 4usize) as i32*;
    curOff = allocUninit((nCols as usize) * 4usize) as i32*;
    cscPtr[0] = 0;
    for (let c: i32 = 0; c < nCols; c += 1) {
      cscPtr[c + 1] = cscPtr[c] + colCounts[c];
      curOff[c] = cscPtr[c];
    }
    for (let r: i32 = 0; r < nRows; r += 1) {
      for (let k: i32 = rowPtr[r]; k < rowPtr[r + 1]; k += 1) {
        let c: i32 = colIdx[k];
        if (c >= 0 && c < nCols) {
          cscRow[curOff[c]] = r;
          curOff[c] += 1;
        }
      }
    }

    forbidden = allocUninit((nCols as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < nCols; i += 1) forbidden[i] = -1;
  }

  let numColors: i32 = 0;
  for (let c: i32 = 0; c < nCols; c += 1) {
    let cStart: i32 = 0;
    let cEnd: i32 = 0;
    unsafe {
      cStart = cscPtr[c];
      cEnd = cscPtr[c + 1];
    }
    for (let ck: i32 = cStart; ck < cEnd; ck += 1) {
      let r: i32 = 0;
      let rStart: i32 = 0;
      let rEnd: i32 = 0;
      unsafe {
        r = cscRow[ck];
        rStart = rowPtr[r];
        rEnd = rowPtr[r + 1];
      }
      for (let rk: i32 = rStart; rk < rEnd; rk += 1) {
        unsafe {
          let c2: i32 = colIdx[rk];
          if (c2 >= 0 && c2 < nCols) {
            let col2: i32 = outColor[c2];
            if (col2 >= 0) forbidden[col2] = c;
          }
        }
      }
    }
    let chosen: i32 = 0;
    unsafe {
      while (chosen < numColors && forbidden[chosen] == c) chosen += 1;
      outColor[c] = chosen;
    }
    if (chosen >= numColors) numColors = chosen + 1;
  }
  return numColors;
}

// Scatters perturbed residual difference (fPert - fBase) * invH for `colorId` into CSR `vals`.
export function daeScatterJacColor(
  nRows: i32,
  rowPtr: i32*,
  colIdx: i32*,
  vals: f64*,
  colorId: i32,
  colColors: i32*,
  fBase: f64*,
  fPert: f64*,
  invH: f64
): void {
  unsafe {
    for (let r: i32 = 0; r < nRows; r += 1) {
      let df: f64 = (fPert[r] - fBase[r]) * invH;
      for (let k: i32 = rowPtr[r]; k < rowPtr[r + 1]; k += 1) {
        let c: i32 = colIdx[k];
        if (colColors[c] == colorId) {
          vals[k] = df;
        }
      }
    }
  }
}

// Builds CSR symbolic Jacobian of residual equations r[i] = lhs(eqIdx[i]) - rhs(eqIdx[i])
// with respect to variables varIdx[0..nCols).
export function daeBuildSymbolicJac(
  m: DaeModel,
  eqIdx: i32*,
  nRows: i32,
  varIdx: i32*,
  nCols: i32
): DaeCsrJac {
  let jac: DaeCsrJac = new DaeCsrJac();
  jac.nRows = nRows;
  jac.nCols = nCols;
  jac.nnz = 0;
  jac.numColors = 0;

  let rSz: i32 = (nRows + 1) if nRows > 0 else 1;
  let cSz: i32 = nCols if nCols > 0 else 1;
  let maxNnz: i32 = (nRows * nCols) if (nRows > 0 && nCols > 0) else 1;

  let rowPtr: i32* = 0 as i32*;
  let tmpCol: i32* = 0 as i32*;
  let tmpExp: i32* = 0 as i32*;
  let colColors: i32* = 0 as i32*;
  unsafe {
    rowPtr = allocUninit((rSz as usize) * 4usize) as i32*;
    tmpCol = allocUninit((maxNnz as usize) * 4usize) as i32*;
    tmpExp = allocUninit((maxNnz as usize) * 4usize) as i32*;
    colColors = allocUninit((cSz as usize) * 4usize) as i32*;
    rowPtr[0] = 0;
  }

  let nnz: i32 = 0;
  for (let r: i32 = 0; r < nRows; r += 1) {
    let lhs: i32 = -1;
    let rhs: i32 = -1;
    unsafe {
      let ei: i32 = eqIdx[r];
      lhs = m.eqLhs[ei];
      rhs = m.eqRhs[ei];
    }
    let resExpr: i32 = daeFoldExpr(m, daeExprBin(m, DAE_OP_SUB, lhs, rhs));
    for (let c: i32 = 0; c < nCols; c += 1) {
      let vid: i32 = 0;
      unsafe { vid = varIdx[c]; }
      if (daeExprDependsOnVar(m, resExpr, vid)) {
        let dExpr: i32 = daeDiffExpr(m, resExpr, vid);
        unsafe {
          tmpCol[nnz] = c;
          tmpExp[nnz] = dExpr;
        }
        nnz += 1;
      }
    }
    unsafe { rowPtr[r + 1] = nnz; }
  }

  let fSz: i32 = nnz if nnz > 0 else 1;
  let colIdx: i32* = 0 as i32*;
  let exprIds: i32* = 0 as i32*;
  let vals: f64* = 0 as f64*;
  unsafe {
    colIdx = allocUninit((fSz as usize) * 4usize) as i32*;
    exprIds = allocUninit((fSz as usize) * 4usize) as i32*;
    vals = allocUninit((fSz as usize) * 8usize) as f64*;
    fillBytes(vals as usize, 0u8, (fSz as usize) * 8usize);
    for (let k: i32 = 0; k < nnz; k += 1) {
      colIdx[k] = tmpCol[k];
      exprIds[k] = tmpExp[k];
    }
  }

  jac.nnz = nnz;
  jac.rowPtr = rowPtr;
  jac.colIdx = colIdx;
  jac.exprIds = exprIds;
  jac.vals = vals;
  jac.colColors = colColors;
  jac.numColors = daeColorCpr(nRows, nCols, rowPtr, colIdx, colColors);
  return jac;
}

// Builds CSR symbolic Jacobian of RHS expressions rhs(eqIdx[i]) w.r.t. varIdx[0..nCols).
export function daeBuildRhsSymbolicJac(
  m: DaeModel,
  eqIdx: i32*,
  nRows: i32,
  varIdx: i32*,
  nCols: i32
): DaeCsrJac {
  let jac: DaeCsrJac = new DaeCsrJac();
  jac.nRows = nRows;
  jac.nCols = nCols;
  jac.nnz = 0;
  jac.numColors = 0;

  let rSz: i32 = (nRows + 1) if nRows > 0 else 1;
  let cSz: i32 = nCols if nCols > 0 else 1;
  let maxNnz: i32 = (nRows * nCols) if (nRows > 0 && nCols > 0) else 1;

  let rowPtr: i32* = 0 as i32*;
  let tmpCol: i32* = 0 as i32*;
  let tmpExp: i32* = 0 as i32*;
  let colColors: i32* = 0 as i32*;
  unsafe {
    rowPtr = allocUninit((rSz as usize) * 4usize) as i32*;
    tmpCol = allocUninit((maxNnz as usize) * 4usize) as i32*;
    tmpExp = allocUninit((maxNnz as usize) * 4usize) as i32*;
    colColors = allocUninit((cSz as usize) * 4usize) as i32*;
    rowPtr[0] = 0;
  }

  let nnz: i32 = 0;
  for (let r: i32 = 0; r < nRows; r += 1) {
    let rhs: i32 = -1;
    unsafe {
      let ei: i32 = eqIdx[r];
      rhs = m.eqRhs[ei];
    }
    for (let c: i32 = 0; c < nCols; c += 1) {
      let vid: i32 = 0;
      unsafe { vid = varIdx[c]; }
      if (daeExprDependsOnVar(m, rhs, vid)) {
        let dExpr: i32 = daeDiffExpr(m, rhs, vid);
        unsafe {
          tmpCol[nnz] = c;
          tmpExp[nnz] = dExpr;
        }
        nnz += 1;
      }
    }
    unsafe { rowPtr[r + 1] = nnz; }
  }

  let fSz: i32 = nnz if nnz > 0 else 1;
  let colIdx: i32* = 0 as i32*;
  let exprIds: i32* = 0 as i32*;
  let vals: f64* = 0 as f64*;
  unsafe {
    colIdx = allocUninit((fSz as usize) * 4usize) as i32*;
    exprIds = allocUninit((fSz as usize) * 4usize) as i32*;
    vals = allocUninit((fSz as usize) * 8usize) as f64*;
    fillBytes(vals as usize, 0u8, (fSz as usize) * 8usize);
    for (let k: i32 = 0; k < nnz; k += 1) {
      colIdx[k] = tmpCol[k];
      exprIds[k] = tmpExp[k];
    }
  }

  jac.nnz = nnz;
  jac.rowPtr = rowPtr;
  jac.colIdx = colIdx;
  jac.exprIds = exprIds;
  jac.vals = vals;
  jac.colColors = colColors;
  jac.numColors = daeColorCpr(nRows, nCols, rowPtr, colIdx, colColors);
  return jac;
}

export function daeEvalSymbolicJac(
  m: DaeModel,
  jac: DaeCsrJac,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*
): void {
  for (let k: i32 = 0; k < jac.nnz; k += 1) {
    let eId: i32 = -1;
    unsafe { eId = jac.exprIds[k]; }
    let v: f64 = daeEvalExpr(m, eId, x, dx, t, prevX);
    unsafe { jac.vals[k] = v; }
  }
}

export function daeCsrToDense(jac: DaeCsrJac, outDense: f64*): void {
  let total: i32 = jac.nRows * jac.nCols;
  unsafe {
    fillBytes(outDense as usize, 0u8, (total as usize) * 8usize);
    for (let r: i32 = 0; r < jac.nRows; r += 1) {
      for (let k: i32 = jac.rowPtr[r]; k < jac.rowPtr[r + 1]; k += 1) {
        let c: i32 = jac.colIdx[k];
        outDense[r * jac.nCols + c] = jac.vals[k];
      }
    }
  }
}

export function daeCsrMatVec(jac: DaeCsrJac, x: f64*, yOut: f64*): void {
  unsafe {
    for (let r: i32 = 0; r < jac.nRows; r += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = jac.rowPtr[r]; k < jac.rowPtr[r + 1]; k += 1) {
        s += jac.vals[k] * x[jac.colIdx[k]];
      }
      yOut[r] = s;
    }
  }
}
