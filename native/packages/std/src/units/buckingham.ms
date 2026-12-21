// SPDX-License-Identifier: AGPL-3.0-or-later
// Buckingham-Pi Dimensional Analysis over SI UnitSpec Vectors (`@modelscript/std/units`).
// Ported from packages/compiler/std/units/buckingham.ms.
import { alloc } from "@modelscript/std/mem/arena";
import { UnitSpec } from "./units";

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

// Given k UnitSpec pointers, builds the 7 x k SI dimension matrix and computes
// nullspace basis vectors (dimensionless Pi groups) via RREF.
// outPiMat: (k * k) f64s, each row is one Pi group of k exponents. Returns number of Pi groups.
export function buckinghamPiGroups(unitPtrs: usize*, k: i32, outPiMat: f64*): i32 {
  if (k <= 0) return 0;
  unsafe {
    let rows: i32 = 7;
    let mat: f64* = alloc((rows * k * 8) as usize) as f64*;
    for (let c: i32 = 0; c < k; c += 1) {
      let u: UnitSpec = (unitPtrs[c] as UnitSpec);
      mat[0 * k + c] = u.m as f64;
      mat[1 * k + c] = u.kg as f64;
      mat[2 * k + c] = u.s as f64;
      mat[3 * k + c] = u.a as f64;
      mat[4 * k + c] = u.k as f64;
      mat[5 * k + c] = u.mol as f64;
      mat[6 * k + c] = u.cd as f64;
    }

    let pivCol: i32* = alloc((rows * 4) as usize) as i32*;
    let isPivCol: i32* = alloc((k * 4) as usize) as i32*;
    let rank: i32 = 0;

    for (let c: i32 = 0; c < k && rank < rows; c += 1) {
      let pivRow: i32 = -1;
      let best: f64 = 1e-12;
      for (let r: i32 = rank; r < rows; r += 1) {
        let av: f64 = absF64(mat[r * k + c]);
        if (av > best) {
          best = av;
          pivRow = r;
        }
      }
      if (pivRow < 0) continue;

      if (pivRow != rank) {
        for (let j: i32 = 0; j < k; j += 1) {
          let tmp: f64 = mat[rank * k + j];
          mat[rank * k + j] = mat[pivRow * k + j];
          mat[pivRow * k + j] = tmp;
        }
      }
      let scale: f64 = mat[rank * k + c];
      for (let j: i32 = 0; j < k; j += 1) mat[rank * k + j] /= scale;

      for (let r: i32 = 0; r < rows; r += 1) {
        if (r == rank) continue;
        let factor: f64 = mat[r * k + c];
        if (absF64(factor) > 1e-12) {
          for (let j: i32 = 0; j < k; j += 1) mat[r * k + j] -= factor * mat[rank * k + j];
        }
      }
      pivCol[rank] = c;
      isPivCol[c] = 1;
      rank += 1;
    }

    let numPi: i32 = 0;
    for (let fc: i32 = 0; fc < k; fc += 1) {
      if (isPivCol[fc] != 0) continue;
      for (let j: i32 = 0; j < k; j += 1) outPiMat[numPi * k + j] = 0.0;
      outPiMat[numPi * k + fc] = 1.0;
      for (let r: i32 = 0; r < rank; r += 1) {
        outPiMat[numPi * k + pivCol[r]] = -mat[r * k + fc];
      }
      numPi += 1;
    }
    return numPi;
  }
}
