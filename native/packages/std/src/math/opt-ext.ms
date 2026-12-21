// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended numerical optimization (`@modelscript/std/math/opt-ext`):
//   - Two-Phase Simplex LP solver with Bland's anti-cycling rule (`SimplexStatus`, `SimplexResult`, `simplexSolveLP`)
//   - NSGA-II multi-objective non-dominated Pareto sorting & crowding distance
//     (`nsga2NonDominatedSort`, `nsga2CrowdingDistance`)
import { abs, isNaN } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";

export enum SimplexStatus {
  Optimal = 0,
  Infeasible = 1,
  Unbounded = 2,
  MaxIters = 3,
  InvalidInput = 4,
}

export struct SimplexResult {
  status: SimplexStatus;
  objVal: f64;
  iters: isize;
}

const SIMPLEX_TOL: f64 = 1e-9;

function isFiniteOptExt(x: f64): bool {
  let inf = 1.0 / 0.0;
  return !isNaN(x) && abs(x) < inf;
}

// Performs elementary row operations to pivot `(pivotRow, pivotCol)` into the basis.
function simplexPivot(
  tab: f64*,
  basis: isize*,
  rows: isize,
  cols: isize,
  pivotRow: isize,
  pivotCol: isize
): void {
  unsafe {
    let pOff = pivotRow * cols;
    let piv = tab[pOff + pivotCol];
    let invPiv = 1.0 / piv;
    for (let j: isize = 0; j < cols; j += 1) {
      tab[pOff + j] *= invPiv;
    }
    tab[pOff + pivotCol] = 1.0;

    for (let i: isize = 0; i < rows; i += 1) {
      if (i == pivotRow) continue;
      let rOff = i * cols;
      let factor = tab[rOff + pivotCol];
      if (factor == 0.0) continue;
      for (let j: isize = 0; j < cols; j += 1) {
        tab[rOff + j] -= factor * tab[pOff + j];
      }
      tab[rOff + pivotCol] = 0.0;
    }
    basis[pivotRow] = pivotCol;
  }
}

// Runs simplex iterations using Bland's anti-cycling rule.
// Returns `0` = optimal, `2` = unbounded, `3` = maxIters reached.
function simplexRunBland(
  tab: f64*,
  basis: isize*,
  m: isize,
  numVars: isize,
  cols: isize,
  itersRef: isize*,
  maxIters: isize
): i32 {
  let objRow = m * cols;
  let rhsCol = cols - 1;

  unsafe {
    while (itersRef[0] < maxIters) {
      // Entering column: smallest index with reduced cost tab[m, j] < -tol.
      let enter: isize = -1;
      for (let j: isize = 0; j < numVars; j += 1) {
        if (tab[objRow + j] < -SIMPLEX_TOL) {
          enter = j;
          break;
        }
      }
      if (enter < 0) return 0; // Optimal

      // Leaving row: minimum ratio test with Bland's tie-breaker (smallest basis[i]).
      let leave: isize = -1;
      let bestRatio = 0.0;
      let bestBasicVar: isize = 0;
      for (let i: isize = 0; i < m; i += 1) {
        if (basis[i] < 0) continue; // Redundant row removed after Phase I
        let aij = tab[i * cols + enter];
        if (aij <= SIMPLEX_TOL) continue;
        let rhs = tab[i * cols + rhsCol];
        if (rhs < 0.0 && rhs >= -SIMPLEX_TOL) rhs = 0.0;
        let ratio = rhs / aij;
        if (leave < 0) {
          leave = i;
          bestRatio = ratio;
          bestBasicVar = basis[i];
        } else {
          let diff = ratio - bestRatio;
          let tieTol = 1e-12 * (1.0 + abs(bestRatio));
          if (diff < -tieTol || (abs(diff) <= tieTol && basis[i] < bestBasicVar)) {
            leave = i;
            bestRatio = ratio;
            bestBasicVar = basis[i];
          }
        }
      }
      if (leave < 0) return 2; // Unbounded

      simplexPivot(tab, basis, m + 1, cols, leave, enter);
      itersRef[0] += 1;
    }
  }
  return 3; // MaxIters
}

// Two-Phase Simplex LP Solver with Bland's anti-cycling rule.
// Maximizes `c^T x` subject to `A x <= b`, `x >= 0`, where `A` is row-major `m x n`.
// Handles negative `b_i` via Phase I artificial variables.
export function simplexSolveLP(
  c: f64*,
  a: f64*,
  b: f64*,
  m: isize,
  n: isize,
  outX: f64*,
  maxIters: isize
): SimplexResult {
  if (m <= 0 || n <= 0 || maxIters <= 0 || (c as usize) == 0 || (a as usize) == 0 || (b as usize) == 0) {
    return SimplexResult { status: SimplexStatus.InvalidInput, objVal: 0.0, iters: 0 };
  }
  unsafe {
    for (let j: isize = 0; j < n; j += 1) {
      if (!isFiniteOptExt(c[j])) {
        return SimplexResult { status: SimplexStatus.InvalidInput, objVal: 0.0, iters: 0 };
      }
    }
    for (let i: isize = 0; i < m; i += 1) {
      if (!isFiniteOptExt(b[i])) {
        return SimplexResult { status: SimplexStatus.InvalidInput, objVal: 0.0, iters: 0 };
      }
      for (let j: isize = 0; j < n; j += 1) {
        if (!isFiniteOptExt(a[i * n + j])) {
          return SimplexResult { status: SimplexStatus.InvalidInput, objVal: 0.0, iters: 0 };
        }
      }
    }

    // Count artificial variables required for rows with b[i] < 0.
    let nNonArt = n + m; // decision vars [0..n) + slacks [n..n+m)
    let nArt: isize = 0;
    for (let i: isize = 0; i < m; i += 1) {
      if (b[i] < 0.0) nArt += 1;
    }

    let totalVars = nNonArt + nArt;
    let cols = totalVars + 1;
    let rows = m + 1;
    let rhsCol = cols - 1;
    let objRow = m * cols;

    let tab = alloc(((rows * cols) as usize) * 8) as f64*;
    let basis = alloc((m as usize) * (sizeof(isize) as usize)) as isize*;
    let itersBuf = alloc(sizeof(isize) as usize) as isize*;
    for (let idx: isize = 0; idx < rows * cols; idx += 1) tab[idx] = 0.0;

    let artIdx: isize = nNonArt;
    for (let i: isize = 0; i < m; i += 1) {
      let rOff = i * cols;
      if (b[i] >= 0.0) {
        for (let j: isize = 0; j < n; j += 1) tab[rOff + j] = a[i * n + j];
        tab[rOff + n + i] = 1.0;
        tab[rOff + rhsCol] = b[i];
        basis[i] = n + i;
      } else {
        for (let j: isize = 0; j < n; j += 1) tab[rOff + j] = -a[i * n + j];
        tab[rOff + n + i] = -1.0;
        tab[rOff + artIdx] = 1.0;
        tab[rOff + rhsCol] = -b[i];
        basis[i] = artIdx;
        artIdx += 1;
      }
    }

    itersBuf[0] = 0;

    // Phase I: minimize sum of artificial variables (maximize -sum(a_k)).
    if (nArt > 0) {
      for (let k: isize = nNonArt; k < totalVars; k += 1) {
        tab[objRow + k] = 1.0;
      }
      for (let i: isize = 0; i < m; i += 1) {
        if (basis[i] >= nNonArt) {
          let rOff = i * cols;
          for (let j: isize = 0; j < cols; j += 1) {
            tab[objRow + j] -= tab[rOff + j];
          }
        }
      }

      let p1Code = simplexRunBland(tab, basis, m, totalVars, cols, itersBuf, maxIters);
      if (p1Code == 3) {
        return SimplexResult { status: SimplexStatus.MaxIters, objVal: 0.0, iters: itersBuf[0] };
      }
      // Optimal objective value of max(-sum a_k) is tab[objRow + rhsCol] <= 0.
      if (p1Code != 0 || tab[objRow + rhsCol] < -1e-7) {
        return SimplexResult { status: SimplexStatus.Infeasible, objVal: 0.0, iters: itersBuf[0] };
      }

      // Drive any remaining zero-valued artificial variables out of the basis.
      for (let i: isize = 0; i < m; i += 1) {
        if (basis[i] >= nNonArt) {
          let rOff = i * cols;
          let pivotCol: isize = -1;
          for (let j: isize = 0; j < nNonArt; j += 1) {
            if (abs(tab[rOff + j]) > SIMPLEX_TOL) {
              pivotCol = j;
              break;
            }
          }
          if (pivotCol >= 0) {
            simplexPivot(tab, basis, rows, cols, i, pivotCol);
          } else {
            basis[i] = -1; // Redundant equality constraint
          }
        }
      }
    }

    // Phase II: maximize original objective c^T x over non-artificial columns [0..nNonArt).
    for (let j: isize = 0; j < cols; j += 1) tab[objRow + j] = 0.0;
    for (let j: isize = 0; j < n; j += 1) tab[objRow + j] = -c[j];
    for (let i: isize = 0; i < m; i += 1) {
      let bv = basis[i];
      if (bv >= 0 && bv < n) {
        let cb = c[bv];
        if (cb != 0.0) {
          let rOff = i * cols;
          for (let j: isize = 0; j < cols; j += 1) {
            tab[objRow + j] += cb * tab[rOff + j];
          }
        }
      }
    }

    let p2Code = simplexRunBland(tab, basis, m, nNonArt, cols, itersBuf, maxIters);
    if (p2Code == 2) {
      return SimplexResult { status: SimplexStatus.Unbounded, objVal: 1.0 / 0.0, iters: itersBuf[0] };
    }
    if (p2Code == 3) {
      return SimplexResult { status: SimplexStatus.MaxIters, objVal: tab[objRow + rhsCol], iters: itersBuf[0] };
    }

    let objVal = 0.0;
    if ((outX as usize) != 0) {
      for (let j: isize = 0; j < n; j += 1) outX[j] = 0.0;
      for (let i: isize = 0; i < m; i += 1) {
        let bv = basis[i];
        if (bv >= 0 && bv < n) {
          let val = tab[i * cols + rhsCol];
          outX[bv] = 0.0 if (val < 0.0 && val >= -SIMPLEX_TOL) else val;
        }
      }
      for (let j: isize = 0; j < n; j += 1) objVal += c[j] * outX[j];
    } else {
      objVal = tab[objRow + rhsCol];
    }
    return SimplexResult { status: SimplexStatus.Optimal, objVal: objVal, iters: itersBuf[0] };
  }
}

// Returns true iff point `p` Pareto-dominates point `q` across `m` minimization objectives.
function dominatesMin(objs: f64*, p: isize, q: isize, m: isize): bool {
  let pOff = p * m;
  let qOff = q * m;
  let strictlyBetter = false;
  unsafe {
    for (let k: isize = 0; k < m; k += 1) {
      let pv = objs[pOff + k];
      let qv = objs[qOff + k];
      if (pv > qv) return false;
      if (pv < qv) strictlyBetter = true;
    }
  }
  return strictlyBetter;
}

// NSGA-II non-dominated Pareto front sorting for `n` points with `m` minimization objectives.
// Writes 0-based front rank (`0` = Pareto optimal) into `outRank[0..n)`.
// Returns the total number of fronts.
export function nsga2NonDominatedSort(objs: f64*, n: isize, m: isize, outRank: isize*): isize {
  if (n <= 0 || m <= 0 || (objs as usize) == 0 || (outRank as usize) == 0) return 0;
  unsafe {
    let inFront = alloc(n as usize) as u8*;
    for (let i: isize = 0; i < n; i += 1) {
      outRank[i] = -1;
      inFront[i] = 0u8;
    }

    let assigned: isize = 0;
    let front: isize = 0;
    while (assigned < n && front < n) {
      let frontCount: isize = 0;
      for (let p: isize = 0; p < n; p += 1) {
        if (outRank[p] >= 0) {
          inFront[p] = 0u8;
          continue;
        }
        let dominated = false;
        for (let q: isize = 0; q < n; q += 1) {
          if (q == p || outRank[q] >= 0) continue;
          if (dominatesMin(objs, q, p, m)) {
            dominated = true;
            break;
          }
        }
        if (!dominated) {
          inFront[p] = 1u8;
          frontCount += 1;
        } else {
          inFront[p] = 0u8;
        }
      }
      if (frontCount == 0) break;
      for (let p: isize = 0; p < n; p += 1) {
        if (inFront[p] == 1u8) {
          outRank[p] = front;
          assigned += 1;
        }
      }
      front += 1;
    }
    return front;
  }
}

function sortIndicesByObj(idx: isize*, count: isize, objs: f64*, m: isize, objIdx: isize): void {
  unsafe {
    for (let i: isize = 1; i < count; i += 1) {
      let key = idx[i];
      let keyVal = objs[key * m + objIdx];
      let j: isize = i;
      while (j > 0 && objs[idx[j - 1] * m + objIdx] > keyVal) {
        idx[j] = idx[j - 1];
        j -= 1;
      }
      idx[j] = key;
    }
  }
}

// NSGA-II normalized crowding distance within each Pareto front.
// Boundary points receive `+Infinity`. Writes results into `outCrowd[0..n)`.
export function nsga2CrowdingDistance(
  objs: f64*,
  ranks: isize*,
  n: isize,
  m: isize,
  outCrowd: f64*
): void {
  if (n <= 0 || m <= 0 || (objs as usize) == 0 || (ranks as usize) == 0 || (outCrowd as usize) == 0) {
    return;
  }
  let inf = 1.0 / 0.0;
  unsafe {
    let maxRank: isize = 0;
    for (let i: isize = 0; i < n; i += 1) {
      outCrowd[i] = 0.0;
      if (ranks[i] > maxRank) maxRank = ranks[i];
    }

    let idxBuf = alloc((n as usize) * (sizeof(isize) as usize)) as isize*;

    for (let front: isize = 0; front <= maxRank; front += 1) {
      let count: isize = 0;
      for (let i: isize = 0; i < n; i += 1) {
        if (ranks[i] == front) {
          idxBuf[count] = i;
          count += 1;
        }
      }
      if (count == 0) continue;
      if (count <= 2) {
        for (let k: isize = 0; k < count; k += 1) {
          outCrowd[idxBuf[k]] = inf;
        }
        continue;
      }
      for (let obj: isize = 0; obj < m; obj += 1) {
        sortIndicesByObj(idxBuf, count, objs, m, obj);
        let first = idxBuf[0];
        let last = idxBuf[count - 1];
        outCrowd[first] = inf;
        outCrowd[last] = inf;
        let fMin = objs[first * m + obj];
        let fMax = objs[last * m + obj];
        let span = fMax - fMin;
        if (span > 0.0 && isFiniteOptExt(span)) {
          for (let k: isize = 1; k < count - 1; k += 1) {
            let cur = idxBuf[k];
            if (outCrowd[cur] < inf) {
              let prev = idxBuf[k - 1];
              let next = idxBuf[k + 1];
              outCrowd[cur] += (objs[next * m + obj] - objs[prev * m + obj]) / span;
            }
          }
        }
      }
    }
  }
}
