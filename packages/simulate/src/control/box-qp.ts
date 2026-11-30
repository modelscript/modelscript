// SPDX-License-Identifier: AGPL-3.0-or-later

import { getSimulateWasmSync } from "../wasm/simulate-wasm.js";

function clampBox(val: number, lb: Float64Array | null, ub: Float64Array | null, idx: number): number {
  let res = val;
  if (lb && res < lb[idx]!) res = lb[idx]!;
  if (ub && res > ub[idx]!) res = ub[idx]!;
  return res;
}

function evalQpObjective(H: Float64Array, g: Float64Array, x: Float64Array, n: number): number {
  let obj = 0;
  for (let i = 0; i < n; i++) {
    let hx = 0;
    const rowOff = i * n;
    for (let j = 0; j < n; j++) hx += H[rowOff + j]! * x[j]!;
    obj += x[i]! * (0.5 * hx + g[i]!);
  }
  return obj;
}

function solveReducedCholesky(
  H: Float64Array,
  grad: Float64Array,
  freeIdx: number[],
  n: number,
  outDir: Float64Array,
): boolean {
  const m = freeIdx.length;
  const L = new Float64Array(m * m);
  for (let a = 0; a < m; a++) {
    const ia = freeIdx[a]!;
    for (let b = 0; b <= a; b++) {
      const ib = freeIdx[b]!;
      let sum = 0.5 * (H[ia * n + ib]! + H[ib * n + ia]!);
      for (let k = 0; k < b; k++) sum -= L[a * m + k]! * L[b * m + k]!;
      if (!Number.isFinite(sum)) return false;
      if (a === b) {
        if (sum > 1e-12) {
          L[a * m + a] = Math.sqrt(sum);
        } else {
          const aii = Math.abs(H[ia * n + ia]!);
          if (sum < -1e-6 * Math.max(1, aii)) return false;
          L[a * m + a] = 1e-6;
        }
      } else {
        const lbb = L[b * m + b]!;
        L[a * m + b] = lbb > 1e-12 ? sum / lbb : 0;
      }
    }
  }

  const sol = new Float64Array(m);
  for (let a = 0; a < m; a++) {
    let sum = -grad[freeIdx[a]!]!;
    for (let k = 0; k < a; k++) sum -= L[a * m + k]! * sol[k]!;
    sol[a] = sum / L[a * m + a]!;
  }
  for (let a = m - 1; a >= 0; a--) {
    let sum = sol[a]!;
    for (let k = a + 1; k < m; k++) sum -= L[k * m + a]! * sol[k]!;
    sol[a] = sum / L[a * m + a]!;
  }

  outDir.fill(0);
  let slope = 0;
  for (let a = 0; a < m; a++) {
    const ia = freeIdx[a]!;
    slope += grad[ia]! * sol[a]!;
    outDir[ia] = sol[a]!;
  }
  return Number.isFinite(slope) && slope < 0;
}

function solveBoxQpTS(
  H: Float64Array,
  g: Float64Array,
  lb: Float64Array | null,
  ub: Float64Array | null,
  x0: Float64Array | null,
  n: number,
  maxIter: number,
  tol: number,
): Float64Array | null {
  if (n <= 0) return null;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = clampBox(x0 ? x0[i]! : 0, lb, ub, i);
  }

  const grad = new Float64Array(n);
  const d = new Float64Array(n);
  const xCand = new Float64Array(n);

  for (let iter = 0; iter <= maxIter; iter++) {
    let fCur = 0;
    for (let i = 0; i < n; i++) {
      let hx = 0;
      const rowOff = i * n;
      for (let j = 0; j < n; j++) hx += H[rowOff + j]! * x[j]!;
      const gi = g[i]!;
      grad[i] = hx + gi;
      fCur += x[i]! * (0.5 * hx + gi);
    }

    let pgNorm = 0;
    const freeIdx: number[] = [];
    for (let i = 0; i < n; i++) {
      const xi = x[i]!;
      const gi = grad[i]!;
      const lo = lb ? lb[i]! : -Infinity;
      const hi = ub ? ub[i]! : Infinity;
      if (lo >= hi) continue;

      const atLo = lb !== null && xi <= lo + 1e-12;
      const atHi = ub !== null && xi >= hi - 1e-12;
      let pg = gi;
      if (atLo && gi > 0) pg = 0;
      else if (atHi && gi < 0) pg = 0;
      const absPg = Math.abs(pg);
      if (absPg > pgNorm) pgNorm = absPg;
      if (!(atLo && gi > 0) && !(atHi && gi < 0)) freeIdx.push(i);
    }

    if (pgNorm <= tol) return x;
    if (iter === maxIter || freeIdx.length === 0) break;

    if (!solveReducedCholesky(H, grad, freeIdx, n, d)) {
      d.fill(0);
      for (const ia of freeIdx) d[ia] = -grad[ia]!;
    }

    let accepted = false;
    let alpha = 1.0;
    for (let ls = 0; ls < 16; ls++) {
      let linearTerm = 0;
      for (let i = 0; i < n; i++) {
        const xc = clampBox(x[i]! + alpha * d[i]!, lb, ub, i);
        xCand[i] = xc;
        linearTerm += grad[i]! * (xc - x[i]!);
      }
      const fCand = evalQpObjective(H, g, xCand, n);
      if (fCand <= fCur + 1e-4 * linearTerm + 1e-15 * (1 + Math.abs(fCur))) {
        x.set(xCand);
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }

    if (!accepted) {
      let gFreeNorm2 = 0;
      let gHg = 0;
      for (const ia of freeIdx) {
        const ga = grad[ia]!;
        gFreeNorm2 += ga * ga;
        let hga = 0;
        for (const ib of freeIdx) hga += H[ia * n + ib]! * grad[ib]!;
        gHg += ga * hga;
      }
      let alphaCauchy = gHg > 1e-15 ? gFreeNorm2 / gHg : 1.0;
      for (let ls = 0; ls < 16; ls++) {
        for (let i = 0; i < n; i++) {
          xCand[i] = clampBox(x[i]! - alphaCauchy * grad[i]!, lb, ub, i);
        }
        const fCand = evalQpObjective(H, g, xCand, n);
        if (fCand < fCur - 1e-16) {
          x.set(xCand);
          accepted = true;
          break;
        }
        alphaCauchy *= 0.5;
      }
      if (!accepted) break;
    }
  }

  return null;
}

/**
 * Solves the box-constrained QP `min 0.5 x^T H x + g^T x  s.t.  lb <= x <= ub`
 * using `simulate.wasm`'s `ctrl_solve_box_qp` with automatic TypeScript fallback.
 */
export function solveBoxQp(
  H: Float64Array,
  g: Float64Array,
  lb: Float64Array | null,
  ub: Float64Array | null,
  x0: Float64Array | null,
  n: number,
  maxIter = 100,
  tol = 1e-8,
): Float64Array | null {
  if (n <= 0) return null;

  const w = getSimulateWasmSync();
  if (w) {
    const hPtr = w.alloc(n * n * 8);
    const gPtr = w.alloc(n * 8);
    const lbPtr = lb ? w.alloc(n * 8) : 0;
    const ubPtr = ub ? w.alloc(n * 8) : 0;
    const x0Ptr = x0 ? w.alloc(n * 8) : 0;
    const outXPtr = w.alloc(n * 8);
    try {
      new Float64Array(w.memory.buffer, hPtr, n * n).set(H);
      new Float64Array(w.memory.buffer, gPtr, n).set(g);
      if (lb && lbPtr) new Float64Array(w.memory.buffer, lbPtr, n).set(lb);
      if (ub && ubPtr) new Float64Array(w.memory.buffer, ubPtr, n).set(ub);
      if (x0 && x0Ptr) new Float64Array(w.memory.buffer, x0Ptr, n).set(x0);

      const iters = w.ctrl_solve_box_qp(hPtr, gPtr, lbPtr, ubPtr, x0Ptr, n, maxIter, tol, outXPtr);
      if (iters >= 0) {
        const out = new Float64Array(n);
        out.set(new Float64Array(w.memory.buffer, outXPtr, n));
        return out;
      }
    } finally {
      w.free(hPtr);
      w.free(gPtr);
      if (lbPtr) w.free(lbPtr);
      if (ubPtr) w.free(ubPtr);
      if (x0Ptr) w.free(x0Ptr);
      w.free(outXPtr);
    }
  }

  return solveBoxQpTS(H, g, lb, ub, x0, n, maxIter, tol);
}
