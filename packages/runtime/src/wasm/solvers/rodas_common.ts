// SPDX-License-Identifier: AGPL-3.0-or-later

import { luFactor } from "./matrix";

/**
 * Shared dense linear-memory micro-kernels for Rosenbrock-W DAE solvers (`RODAS4P` / `RODAS5P`).
 */

@inline
export function applyMassMatVec(outPtr: usize, vPtr: usize, mPtr: usize, n: i32): void {
  for (let i: i32 = 0; i < n; i++) {
    const mRowPtr = mPtr + (((i * n) as usize) << 3);
    let sum: f64 = 0.0;
    for (let j: i32 = 0; j < n; j++) {
      const jOff = (j as usize) << 3;
      sum += load<f64>(mRowPtr + jOff) * load<f64>(vPtr + jOff);
    }
    store<f64>(outPtr + ((i as usize) << 3), sum);
  }
}

/**
 * Assembles the Rosenbrock iteration matrix `W = invGammaH * M - J` (when `hasMass != 0`)
 * or `W = invGammaH * I - J` (when `hasMass == 0`), where `invGammaH = 1 / (gamma * h)`,
 * and computes its row-equilibrated dense LU factorization in place into `wPtr` + `pivPtr`.
 *
 * Returns 1 on success, 0 if the matrix is singular.
 */
export function rodasAssembleAndFactor(
  n: i32,
  invGammaH: f64,
  hasMass: i32,
  mPtr: usize,
  jPtr: usize,
  wPtr: usize,
  pivPtr: usize,
  scalePtr: usize,
): i32 {
  if (n <= 0) return 1;

  if (hasMass != 0) {
    const nn = n * n;
    for (let k: i32 = 0; k < nn; k++) {
      const off = (k as usize) << 3;
      store<f64>(wPtr + off, invGammaH * load<f64>(mPtr + off) - load<f64>(jPtr + off));
    }
  } else {
    for (let i: i32 = 0; i < n; i++) {
      const rowBase = i * n;
      for (let j: i32 = 0; j < n; j++) {
        const off = ((rowBase + j) as usize) << 3;
        const diag: f64 = i == j ? invGammaH : 0.0;
        store<f64>(wPtr + off, diag - load<f64>(jPtr + off));
      }
    }
  }

  return luFactor(<u32>wPtr, <u32>pivPtr, <u32>scalePtr, <u32>n) ? 1 : 0;
}
