// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal zero-allocation LAPACK-class dense linear algebra kernels (row-major `f64`).
import { abs, copysign, isNaN, max, sqrt } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";

const SINGULAR_REL_TOL: f64 = 1e-14;
const RANK_REL_TOL: f64 = 1e-12;
const JACOBI_ABS_TOL: f64 = 1e-13;
const JACOBI_REL_TOL: f64 = 1e-14;
const SVD_ZERO_REL_TOL: f64 = 1e-15;
const EPS_F64: f64 = 2.220446049250313e-16;

function isFiniteF64(x: f64): bool {
  let inf = 1.0 / 0.0;
  return x == x && x > -inf && x < inf;
}

// Row-major SPD Cholesky factorization `A = L * L^T`.
// Reads the lower triangle of `a` (safe in-place when `lOut == a`) and zeroes the upper triangle of `lOut`.
// Returns `false` if `n <= 0`, inputs are non-finite, or `a` is not symmetric positive definite.
export function choleskyDecompose(a: f64*, lOut: f64*, n: isize): bool {
  unsafe {
    if (n <= 0) return false;
    for (let i: isize = 0; i < n; i += 1) {
      let rowI = i * n;
      for (let j: isize = 0; j <= i; j += 1) {
        let rowJ = j * n;
        let sum = a[rowI + j];
        if (!isFiniteF64(sum)) return false;
        for (let k: isize = 0; k < j; k += 1) {
          sum -= lOut[rowI + k] * lOut[rowJ + k];
        }
        if (i == j) {
          if (!(sum > 0.0) || !isFiniteF64(sum)) return false;
          lOut[rowI + i] = sqrt(sum);
        } else {
          let val = sum / lOut[rowJ + j];
          if (!isFiniteF64(val)) return false;
          lOut[rowI + j] = val;
        }
      }
      for (let j: isize = i + 1; j < n; j += 1) {
        lOut[rowI + j] = 0.0;
      }
    }
    return true;
  }
}

// Solve `L * L^T * x = b` given lower-triangular row-major factor `l` (`scratch` length >= `n`).
// Safe when `xOut` aliases `b`.
export function choleskySolve(l: f64*, b: f64*, xOut: f64*, scratch: f64*, n: isize): void {
  unsafe {
    if (n <= 0) return;

    // Forward substitution: L * y = b -> scratch
    for (let i: isize = 0; i < n; i += 1) {
      let rowI = i * n;
      let sum = b[i];
      for (let k: isize = 0; k < i; k += 1) {
        sum -= l[rowI + k] * scratch[k];
      }
      scratch[i] = sum / l[rowI + i];
    }

    // Backward substitution: L^T * x = y -> xOut
    let i = n - 1;
    while (i >= 0) {
      let sum = scratch[i];
      for (let k: isize = i + 1; k < n; k += 1) {
        sum -= l[k * n + i] * xOut[k];
      }
      xOut[i] = sum / l[i * n + i];
      i -= 1;
    }
  }
}

// Householder QR decomposition for `m >= n` row-major matrix `a`.
// Produces `m x m` orthogonal `qOut` and `m x n` upper-triangular `rOut` (`scratch` length >= `m`).
// Does not mutate `a`. Returns `false` if `m <= 0`, `n <= 0`, `m < n`, or inputs are non-finite.
export function qrDecompose(
  a: f64*,
  qOut: f64*,
  rOut: f64*,
  scratch: f64*,
  m: isize,
  n: isize
): bool {
  unsafe {
    if (m <= 0 || n <= 0 || m < n) return false;

    let totalR = m * n;
    for (let idx: isize = 0; idx < totalR; idx += 1) {
      let val = a[idx];
      if (!isFiniteF64(val)) return false;
      rOut[idx] = val;
    }

    let totalQ = m * m;
    for (let idx: isize = 0; idx < totalQ; idx += 1) {
      qOut[idx] = 0.0;
    }
    for (let i: isize = 0; i < m; i += 1) {
      qOut[i * m + i] = 1.0;
    }

    for (let k: isize = 0; k < n; k += 1) {
      if (k >= m - 1) break;

      let scale = 0.0;
      for (let i: isize = k; i < m; i += 1) {
        let av = abs(rOut[i * n + k]);
        if (av > scale) scale = av;
      }
      if (scale == 0.0) continue;

      let sumSq = 0.0;
      for (let i: isize = k; i < m; i += 1) {
        let xi = rOut[i * n + k] / scale;
        scratch[i] = xi;
        sumSq += xi * xi;
      }
      let normX = sqrt(sumSq);
      let x0 = scratch[k];
      let alpha = -copysign(normX, x0);
      let v0 = x0 - alpha;
      scratch[k] = v0;

      let vNormSq = v0 * v0;
      for (let i: isize = k + 1; i < m; i += 1) {
        let vi = scratch[i];
        vNormSq += vi * vi;
      }
      let beta = 2.0 / vNormSq;

      // Set column k of R directly to exact triangular form.
      rOut[k * n + k] = alpha * scale;
      for (let i: isize = k + 1; i < m; i += 1) {
        rOut[i * n + k] = 0.0;
      }

      // Apply H = I - beta * v * v^T from the left to trailing columns of R.
      for (let j: isize = k + 1; j < n; j += 1) {
        let dot = 0.0;
        for (let i: isize = k; i < m; i += 1) {
          dot += scratch[i] * rOut[i * n + j];
        }
        let s = beta * dot;
        for (let i: isize = k; i < m; i += 1) {
          rOut[i * n + j] -= s * scratch[i];
        }
      }

      // Accumulate Q = Q * H (H is symmetric).
      for (let r: isize = 0; r < m; r += 1) {
        let rowBase = r * m;
        let dot = 0.0;
        for (let i: isize = k; i < m; i += 1) {
          dot += qOut[rowBase + i] * scratch[i];
        }
        let s = beta * dot;
        for (let i: isize = k; i < m; i += 1) {
          qOut[rowBase + i] -= s * scratch[i];
        }
      }
    }

    return true;
  }
}

// Householder least-squares solver for `min ||A * x - b||_2` (`m >= n`) without forming `Q`.
// `scratch` length must be >= `m * n + m`. Does not mutate `a` or `b`.
// Returns `false` if `m <= 0`, `n <= 0`, `m < n`, inputs are non-finite, or `a` is rank-deficient.
export function qrLeastSquares(
  a: f64*,
  b: f64*,
  xOut: f64*,
  scratch: f64*,
  m: isize,
  n: isize
): bool {
  unsafe {
    if (m <= 0 || n <= 0 || m < n) return false;

    let totalR = m * n;
    let r = &scratch[0];
    let rhs = &scratch[totalR];

    let maxA = 0.0;
    for (let idx: isize = 0; idx < totalR; idx += 1) {
      let val = a[idx];
      if (!isFiniteF64(val)) return false;
      let av = abs(val);
      if (av > maxA) maxA = av;
      r[idx] = val;
    }
    if (maxA == 0.0) return false;

    for (let i: isize = 0; i < m; i += 1) {
      let val = b[i];
      if (!isFiniteF64(val)) return false;
      rhs[i] = val;
    }

    let rankTol = RANK_REL_TOL * maxA;

    for (let k: isize = 0; k < n; k += 1) {
      if (k >= m - 1) {
        if (abs(r[k * n + k]) <= rankTol) return false;
        break;
      }

      let scale = 0.0;
      for (let i: isize = k; i < m; i += 1) {
        let av = abs(r[i * n + k]);
        if (av > scale) scale = av;
      }
      if (scale <= rankTol) return false;

      let sumSq = 0.0;
      for (let i: isize = k; i < m; i += 1) {
        let xi = r[i * n + k] / scale;
        sumSq += xi * xi;
      }
      let normX = sqrt(sumSq);
      let x0 = r[k * n + k] / scale;
      let alpha = -copysign(normX, x0);
      let rDiag = alpha * scale;
      if (abs(rDiag) <= rankTol) return false;

      // Store subdiagonal Householder components in-place inside `r[k+1..m, k]`.
      let v0 = x0 - alpha;
      let vNormSq = v0 * v0;
      for (let i: isize = k + 1; i < m; i += 1) {
        let vi = r[i * n + k] / scale;
        r[i * n + k] = vi;
        vNormSq += vi * vi;
      }
      let beta = 2.0 / vNormSq;
      r[k * n + k] = rDiag;

      // Apply H_k to trailing columns of R.
      for (let j: isize = k + 1; j < n; j += 1) {
        let dot = v0 * r[k * n + j];
        for (let i: isize = k + 1; i < m; i += 1) {
          dot += r[i * n + k] * r[i * n + j];
        }
        let s = beta * dot;
        r[k * n + j] -= s * v0;
        for (let i: isize = k + 1; i < m; i += 1) {
          r[i * n + j] -= s * r[i * n + k];
        }
      }

      // Apply H_k to transformed RHS.
      let dotB = v0 * rhs[k];
      for (let i: isize = k + 1; i < m; i += 1) {
        dotB += r[i * n + k] * rhs[i];
      }
      let sb = beta * dotB;
      rhs[k] -= sb * v0;
      for (let i: isize = k + 1; i < m; i += 1) {
        rhs[i] -= sb * r[i * n + k];
      }
    }

    // Back-substitution on the upper `n x n` triangle of `r`.
    let k = n - 1;
    while (k >= 0) {
      let rowK = k * n;
      let diag = r[rowK + k];
      if (!isFiniteF64(diag) || abs(diag) <= rankTol) return false;
      let sum = rhs[k];
      for (let j: isize = k + 1; j < n; j += 1) {
        sum -= r[rowK + j] * xOut[j];
      }
      let xk = sum / diag;
      if (!isFiniteF64(xk)) return false;
      xOut[k] = xk;
      k -= 1;
    }

    return true;
  }
}

// Cyclic Jacobi symmetric eigensolver (`work` length >= `n * n`).
// Does not mutate `a`. Symmetrizes `a` into `work`, outputs eigenvalues sorted descending
// in `evalsOut` and orthonormal column eigenvectors in `evecsOut`.
// Returns `true` if off-diagonal norm converges below tolerance within `maxSweeps`.
export function jacobiEigenSym(
  a: f64*,
  evalsOut: f64*,
  evecsOut: f64*,
  work: f64*,
  n: isize,
  maxSweeps: i32
): bool {
  unsafe {
    if (n <= 0 || maxSweeps <= 0) return false;

    if (n == 1) {
      let v = a[0];
      if (!isFiniteF64(v)) return false;
      evalsOut[0] = v;
      evecsOut[0] = 1.0;
      return true;
    }

    // Copy symmetrized `a` into `work`, initialize `evecsOut = I`, and compute matrix scale.
    let frobSq = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let rowI = i * n;
      let d = a[rowI + i];
      if (!isFiniteF64(d)) return false;
      work[rowI + i] = d;
      frobSq += d * d;
      evecsOut[rowI + i] = 1.0;
      for (let j: isize = i + 1; j < n; j += 1) {
        let aij = a[rowI + j];
        let aji = a[j * n + i];
        if (!isFiniteF64(aij) || !isFiniteF64(aji)) return false;
        let sym = 0.5 * (aij + aji);
        work[rowI + j] = sym;
        work[j * n + i] = sym;
        frobSq += 2.0 * sym * sym;
        evecsOut[rowI + j] = 0.0;
        evecsOut[j * n + i] = 0.0;
      }
    }

    let tol = max(JACOBI_ABS_TOL, JACOBI_REL_TOL * sqrt(frobSq));
    let converged = false;

    for (let sweep: i32 = 0; sweep <= maxSweeps; sweep += 1) {
      let offSq = 0.0;
      for (let p: isize = 0; p < n; p += 1) {
        let rowP = p * n;
        for (let q: isize = p + 1; q < n; q += 1) {
          let apq = work[rowP + q];
          offSq += apq * apq;
        }
      }
      if (sqrt(2.0 * offSq) < tol) {
        converged = true;
        break;
      }
      if (sweep == maxSweeps) break;

      for (let p: isize = 0; p < n - 1; p += 1) {
        let rowP = p * n;
        for (let q: isize = p + 1; q < n; q += 1) {
          let rowQ = q * n;
          let apq = work[rowP + q];
          if (apq == 0.0) continue;

          let app = work[rowP + p];
          let aqq = work[rowQ + q];
          let absApq = abs(apq);
          if (absApq <= 1e-16 * (abs(app) + abs(aqq))) continue;

          let tau = (aqq - app) / (2.0 * apq);
          let absTau = abs(tau);
          let t = 0.0;
          if (absTau > 1e150) {
            t = 0.5 / tau;
          } else if (tau >= 0.0) {
            t = 1.0 / (tau + sqrt(1.0 + tau * tau));
          } else {
            t = -1.0 / (absTau + sqrt(1.0 + tau * tau));
          }
          let c = 1.0 / sqrt(1.0 + t * t);
          let s = t * c;

          work[rowP + p] = app - t * apq;
          work[rowQ + q] = aqq + t * apq;
          work[rowP + q] = 0.0;
          work[rowQ + p] = 0.0;

          for (let r: isize = 0; r < n; r += 1) {
            if (r == p || r == q) continue;
            let rowR = r * n;
            let arp = work[rowR + p];
            let arq = work[rowR + q];
            let nrp = c * arp - s * arq;
            let nrq = s * arp + c * arq;
            work[rowR + p] = nrp;
            work[rowP + r] = nrp;
            work[rowR + q] = nrq;
            work[rowQ + r] = nrq;
          }

          for (let r: isize = 0; r < n; r += 1) {
            let rowR = r * n;
            let vrp = evecsOut[rowR + p];
            let vrq = evecsOut[rowR + q];
            evecsOut[rowR + p] = c * vrp - s * vrq;
            evecsOut[rowR + q] = s * vrp + c * vrq;
          }
        }
      }
    }

    for (let i: isize = 0; i < n; i += 1) {
      evalsOut[i] = work[i * n + i];
    }

    // Sort eigenvalues descending and permute eigenvector columns to match.
    for (let i: isize = 0; i < n - 1; i += 1) {
      let best = i;
      let bestVal = evalsOut[i];
      for (let j: isize = i + 1; j < n; j += 1) {
        if (evalsOut[j] > bestVal) {
          bestVal = evalsOut[j];
          best = j;
        }
      }
      if (best != i) {
        evalsOut[best] = evalsOut[i];
        evalsOut[i] = bestVal;
        for (let r: isize = 0; r < n; r += 1) {
          let rowR = r * n;
          let tmp = evecsOut[rowR + i];
          evecsOut[rowR + i] = evecsOut[rowR + best];
          evecsOut[rowR + best] = tmp;
        }
      }
    }

    return converged;
  }
}

// Determinant of row-major `n x n` matrix `a` via LU decomposition with partial pivoting.
// `work` length must be >= `n * n`. Does not mutate `a`.
export function matDet(a: f64*, work: f64*, n: isize): f64 {
  unsafe {
    if (n <= 0) return 0.0;
    if (n == 1) return a[0];

    let total = n * n;
    for (let idx: isize = 0; idx < total; idx += 1) {
      let v = a[idx];
      if (isNaN(v)) return v;
      work[idx] = v;
    }

    let sign = 1.0;
    for (let k: isize = 0; k < n; k += 1) {
      let piv = k;
      let pivAbs = abs(work[k * n + k]);
      for (let r: isize = k + 1; r < n; r += 1) {
        let cand = abs(work[r * n + k]);
        if (isNaN(cand)) return 0.0 / 0.0;
        if (cand > pivAbs) {
          pivAbs = cand;
          piv = r;
        }
      }
      if (isNaN(pivAbs)) return 0.0 / 0.0;
      if (pivAbs == 0.0) return 0.0;

      if (piv != k) {
        let rowK = k * n;
        let rowP = piv * n;
        for (let c: isize = k; c < n; c += 1) {
          let tmp = work[rowK + c];
          work[rowK + c] = work[rowP + c];
          work[rowP + c] = tmp;
        }
        sign = -sign;
      }

      let rowK = k * n;
      let diag = work[rowK + k];
      for (let r: isize = k + 1; r < n; r += 1) {
        let rowR = r * n;
        let factor = work[rowR + k] / diag;
        for (let c: isize = k + 1; c < n; c += 1) {
          work[rowR + c] -= factor * work[rowK + c];
        }
      }
    }

    let det = sign;
    for (let k: isize = 0; k < n; k += 1) {
      det *= work[k * n + k];
    }
    return det;
  }
}

// Matrix inverse of row-major `n x n` matrix `a` via Gauss-Jordan elimination with partial pivoting.
// `work` length must be >= `n * n`. Does not mutate `a`.
// Returns `false` if `n <= 0`, inputs are non-finite, or `a` is singular.
export function matInv(a: f64*, invOut: f64*, work: f64*, n: isize): bool {
  unsafe {
    if (n <= 0) return false;

    let total = n * n;
    let maxA = 0.0;
    for (let idx: isize = 0; idx < total; idx += 1) {
      let val = a[idx];
      if (!isFiniteF64(val)) return false;
      let av = abs(val);
      if (av > maxA) maxA = av;
      work[idx] = val;
      invOut[idx] = 0.0;
    }
    if (maxA == 0.0) return false;

    for (let i: isize = 0; i < n; i += 1) {
      invOut[i * n + i] = 1.0;
    }

    let singTol = SINGULAR_REL_TOL * maxA;

    for (let k: isize = 0; k < n; k += 1) {
      let piv = k;
      let pivAbs = abs(work[k * n + k]);
      for (let r: isize = k + 1; r < n; r += 1) {
        let cand = abs(work[r * n + k]);
        if (cand > pivAbs) {
          pivAbs = cand;
          piv = r;
        }
      }
      if (!isFiniteF64(pivAbs) || pivAbs <= singTol) return false;

      let rowK = k * n;
      if (piv != k) {
        let rowP = piv * n;
        for (let c: isize = k; c < n; c += 1) {
          let tmp = work[rowK + c];
          work[rowK + c] = work[rowP + c];
          work[rowP + c] = tmp;
        }
        for (let c: isize = 0; c < n; c += 1) {
          let tmp = invOut[rowK + c];
          invOut[rowK + c] = invOut[rowP + c];
          invOut[rowP + c] = tmp;
        }
      }

      let invPivot = 1.0 / work[rowK + k];
      if (!isFiniteF64(invPivot)) return false;
      work[rowK + k] = 1.0;
      for (let c: isize = k + 1; c < n; c += 1) {
        work[rowK + c] *= invPivot;
      }
      for (let c: isize = 0; c < n; c += 1) {
        invOut[rowK + c] *= invPivot;
      }

      for (let r: isize = 0; r < n; r += 1) {
        if (r == k) continue;
        let rowR = r * n;
        let factor = work[rowR + k];
        if (factor == 0.0) continue;
        work[rowR + k] = 0.0;
        for (let c: isize = k + 1; c < n; c += 1) {
          work[rowR + c] -= factor * work[rowK + c];
        }
        for (let c: isize = 0; c < n; c += 1) {
          invOut[rowR + c] -= factor * invOut[rowK + c];
        }
      }
    }

    return true;
  }
}

// Thin SVD `A = U * Sigma * V^T` via cyclic one-sided Hestenes Jacobi rotations (`m >= n > 0`).
// Row-major buffers: `a` (`m * n`, not mutated), `uOut` (`m * n`), `sOut` (`n`),
// `vtOut` (`n * n`, holds `V` during sweeps then transposed in-place to `V^T`), `work` (`>= m`).
// Singular values are sorted descending; rank-deficient/zero columns of `U` are completed to an
// orthonormal basis via two-pass modified Gram-Schmidt so `U^T * U == I_n`.
// Returns `false` if dimensions/maxSweeps are invalid, inputs are non-finite, or sweeps fail to converge.
export function svdDecompose(
  a: f64*,
  uOut: f64*,
  sOut: f64*,
  vtOut: f64*,
  work: f64*,
  m: isize,
  n: isize,
  maxSweeps: isize
): bool {
  unsafe {
    if (m <= 0 || n <= 0 || m < n || maxSweeps <= 0) return false;

    let totalU = m * n;
    for (let idx: isize = 0; idx < totalU; idx += 1) {
      let val = a[idx];
      if (!isFiniteF64(val)) return false;
      uOut[idx] = val;
    }

    let totalV = n * n;
    for (let idx: isize = 0; idx < totalV; idx += 1) {
      vtOut[idx] = 0.0;
    }
    for (let i: isize = 0; i < n; i += 1) {
      vtOut[i * n + i] = 1.0;
    }

    // Track max initial column norm squared to skip pure rounding-noise nullspace columns.
    let maxColNorm = 0.0;
    for (let j: isize = 0; j < n; j += 1) {
      let normSq = 0.0;
      for (let r: isize = 0; r < m; r += 1) {
        let u = uOut[r * n + j];
        normSq += u * u;
      }
      if (!isFiniteF64(normSq)) return false;
      let norm = sqrt(normSq);
      if (norm > maxColNorm) maxColNorm = norm;
    }
    let noiseTol = SVD_ZERO_REL_TOL * maxColNorm;

    let converged = n == 1;
    for (let sweep: isize = 0; sweep < maxSweeps; sweep += 1) {
      if (n == 1) break;
      let sweepConverged = true;

      for (let p: isize = 0; p < n - 1; p += 1) {
        for (let q: isize = p + 1; q < n; q += 1) {
          let app = 0.0;
          let aqq = 0.0;
          let apq = 0.0;
          for (let r: isize = 0; r < m; r += 1) {
            let rowR = r * n;
            let up = uOut[rowR + p];
            let uq = uOut[rowR + q];
            app += up * up;
            aqq += uq * uq;
            apq += up * uq;
          }
          if (!isFiniteF64(app) || !isFiniteF64(aqq) || !isFiniteF64(apq)) return false;

          let normP = sqrt(app);
          let normQ = sqrt(aqq);
          if (normP <= noiseTol || normQ <= noiseTol) continue;
          if (abs(apq) <= JACOBI_REL_TOL * normP * normQ) continue;

          sweepConverged = false;
          let tau = (aqq - app) / (2.0 * apq);
          let absTau = abs(tau);
          let t = 0.0;
          if (absTau > 1e150) {
            t = 0.5 / tau;
          } else {
            t = copysign(1.0 / (absTau + sqrt(1.0 + tau * tau)), tau);
          }
          let c = 1.0 / sqrt(1.0 + t * t);
          let s = t * c;

          for (let r: isize = 0; r < m; r += 1) {
            let rowR = r * n;
            let up = uOut[rowR + p];
            let uq = uOut[rowR + q];
            uOut[rowR + p] = c * up - s * uq;
            uOut[rowR + q] = s * up + c * uq;
          }
          for (let r: isize = 0; r < n; r += 1) {
            let rowR = r * n;
            let vp = vtOut[rowR + p];
            let vq = vtOut[rowR + q];
            vtOut[rowR + p] = c * vp - s * vq;
            vtOut[rowR + q] = s * vp + c * vq;
          }
        }
      }

      if (sweepConverged) {
        converged = true;
        break;
      }
    }

    // Compute singular values from column norms of U and track maxS.
    let maxS = 0.0;
    for (let j: isize = 0; j < n; j += 1) {
      let normSq = 0.0;
      for (let r: isize = 0; r < m; r += 1) {
        let u = uOut[r * n + j];
        normSq += u * u;
      }
      if (!isFiniteF64(normSq)) return false;
      let sigma = sqrt(normSq);
      sOut[j] = sigma;
      if (sigma > maxS) maxS = sigma;
    }

    // Sort singular values descending, permuting corresponding columns of U and V.
    for (let i: isize = 0; i < n - 1; i += 1) {
      let best = i;
      let bestVal = sOut[i];
      for (let j: isize = i + 1; j < n; j += 1) {
        if (sOut[j] > bestVal) {
          bestVal = sOut[j];
          best = j;
        }
      }
      if (best != i) {
        sOut[best] = sOut[i];
        sOut[i] = bestVal;
        for (let r: isize = 0; r < m; r += 1) {
          let rowR = r * n;
          let tmp = uOut[rowR + i];
          uOut[rowR + i] = uOut[rowR + best];
          uOut[rowR + best] = tmp;
        }
        for (let r: isize = 0; r < n; r += 1) {
          let rowR = r * n;
          let tmp = vtOut[rowR + i];
          vtOut[rowR + i] = vtOut[rowR + best];
          vtOut[rowR + best] = tmp;
        }
      }
    }

    // Normalize nonzero columns of U; complete rank-deficient/zero columns via two-pass MGS.
    let colTol = SVD_ZERO_REL_TOL * maxS;
    for (let j: isize = 0; j < n; j += 1) {
      let sigma = sOut[j];
      if (maxS > 0.0 && sigma > colTol) {
        let invS = 1.0 / sigma;
        for (let r: isize = 0; r < m; r += 1) {
          uOut[r * n + j] *= invS;
        }
      } else {
        sOut[j] = 0.0;
        let bestBasis: isize = 0;
        let bestNorm = -1.0;
        let found = false;

        for (let basis: isize = 0; basis < m; basis += 1) {
          for (let r: isize = 0; r < m; r += 1) {
            work[r] = 0.0;
          }
          work[basis] = 1.0;

          for (let pass: isize = 0; pass < 2; pass += 1) {
            for (let k: isize = 0; k < j; k += 1) {
              let dot = 0.0;
              for (let r: isize = 0; r < m; r += 1) {
                dot += uOut[r * n + k] * work[r];
              }
              for (let r: isize = 0; r < m; r += 1) {
                work[r] -= dot * uOut[r * n + k];
              }
            }
          }

          let normSq = 0.0;
          for (let r: isize = 0; r < m; r += 1) {
            let w = work[r];
            normSq += w * w;
          }
          let norm = sqrt(normSq);
          if (norm > 0.5) {
            let invN = 1.0 / norm;
            for (let r: isize = 0; r < m; r += 1) {
              uOut[r * n + j] = work[r] * invN;
            }
            found = true;
            break;
          }
          if (norm > bestNorm) {
            bestNorm = norm;
            bestBasis = basis;
          }
        }

        if (!found && bestNorm > 0.0) {
          for (let r: isize = 0; r < m; r += 1) {
            work[r] = 0.0;
          }
          work[bestBasis] = 1.0;
          for (let pass: isize = 0; pass < 2; pass += 1) {
            for (let k: isize = 0; k < j; k += 1) {
              let dot = 0.0;
              for (let r: isize = 0; r < m; r += 1) {
                dot += uOut[r * n + k] * work[r];
              }
              for (let r: isize = 0; r < m; r += 1) {
                work[r] -= dot * uOut[r * n + k];
              }
            }
          }
          let invN = 1.0 / bestNorm;
          for (let r: isize = 0; r < m; r += 1) {
            uOut[r * n + j] = work[r] * invN;
          }
        }
      }
    }

    // Transpose V in-place inside `vtOut` to yield V^T.
    for (let i: isize = 0; i < n; i += 1) {
      for (let j: isize = i + 1; j < n; j += 1) {
        let idxIJ = i * n + j;
        let idxJI = j * n + i;
        let tmp = vtOut[idxIJ];
        vtOut[idxIJ] = vtOut[idxJI];
        vtOut[idxJI] = tmp;
      }
    }

    return converged;
  }
}

// Moore-Penrose pseudoinverse `A^+ = V * Sigma^+ * U^T` (`n x m`) for row-major `m x n` matrix `a` (`m >= n > 0`).
// Buffer sizes: `a` (`m * n`, not mutated), `pinvOut` (`n * m`), `uWork` (`m * n`), `sWork` (`n`),
// `vtWork` (`n * n`), `scratch` (`>= m`).
// Truncates singular values `<= rcond * sigma_max`; if `rcond < 0.0`, defaults to `max(m, n) * eps * sigma_max`.
// Returns `false` if dimensions/rcond are invalid or SVD fails.
export function matPinv(
  a: f64*,
  pinvOut: f64*,
  uWork: f64*,
  sWork: f64*,
  vtWork: f64*,
  scratch: f64*,
  m: isize,
  n: isize,
  rcond: f64
): bool {
  unsafe {
    if (m <= 0 || n <= 0 || m < n || !isFiniteF64(rcond)) return false;

    if (!svdDecompose(a, uWork, sWork, vtWork, scratch, m, n, 64)) return false;

    let sMax = sWork[0];
    let tol = 0.0;
    if (rcond < 0.0) {
      let maxDim = m if m > n else n;
      tol = (maxDim as f64) * EPS_F64 * sMax;
    } else {
      tol = rcond * sMax;
    }

    let activeRank: isize = 0;
    for (let k: isize = 0; k < n; k += 1) {
      let sk = sWork[k];
      if (sk > tol) {
        scratch[k] = 1.0 / sk;
        activeRank += 1;
      } else {
        break;
      }
    }

    for (let i: isize = 0; i < n; i += 1) {
      let outRow = i * m;
      for (let j: isize = 0; j < m; j += 1) {
        let uRow = j * n;
        let sum = 0.0;
        for (let k: isize = 0; k < activeRank; k += 1) {
          sum += vtWork[k * n + i] * scratch[k] * uWork[uRow + k];
        }
        pinvOut[outRow + j] = sum;
      }
    }

    return true;
  }
}

// High-level row-major dense `f64` matrix wrapper backed by arena-allocated contiguous storage.
// Existing free functions remain zero-allocation.
export class Matrix {
  rows: isize;
  cols: isize;
  data: f64*;

  constructor(rows: isize, cols: isize, data: f64*) {
    this.rows = rows;
    this.cols = cols;
    this.data = data;
  }

  static zeros(rows: isize, cols: isize): Matrix {
    unsafe {
      if (rows <= 0 || cols <= 0) {
        return new Matrix(0, 0, 0 as f64*);
      }
      let total = rows * cols;
      let buf = alloc((total * 8) as usize) as f64*;
      for (let i: isize = 0; i < total; i += 1) {
        buf[i] = 0.0;
      }
      return new Matrix(rows, cols, buf);
    }
  }

  static identity(n: isize): Matrix {
    unsafe {
      let m = Matrix.zeros(n, n);
      for (let i: isize = 0; i < n; i += 1) {
        m.data[i * n + i] = 1.0;
      }
      return m;
    }
  }

  static fromArray(rows: isize, cols: isize, src: f64*): Matrix {
    unsafe {
      if (rows <= 0 || cols <= 0 || (src as usize) == 0) {
        return new Matrix(0, 0, 0 as f64*);
      }
      let total = rows * cols;
      let buf = alloc((total * 8) as usize) as f64*;
      for (let i: isize = 0; i < total; i += 1) {
        buf[i] = src[i];
      }
      return new Matrix(rows, cols, buf);
    }
  }

  get(r: isize, c: isize): f64 {
    unsafe {
      return this.data[r * this.cols + c];
    }
  }

  set(r: isize, c: isize, val: f64): void {
    unsafe {
      this.data[r * this.cols + c] = val;
    }
  }

  det(): f64 {
    unsafe {
      if (this.rows <= 0 || this.rows != this.cols || (this.data as usize) == 0) {
        return 0.0 / 0.0;
      }
      let n = this.rows;
      let work = alloc((n * n * 8) as usize) as f64*;
      return matDet(this.data, work, n);
    }
  }

  inv(): Matrix? {
    unsafe {
      if (this.rows <= 0 || this.rows != this.cols || (this.data as usize) == 0) {
        return null;
      }
      let n = this.rows;
      let total = n * n;
      let invOut = alloc((total * 8) as usize) as f64*;
      let work = alloc((total * 8) as usize) as f64*;
      if (!matInv(this.data, invOut, work, n)) {
        return null;
      }
      return new Matrix(n, n, invOut);
    }
  }

  pinv(rcond: f64 = -1.0): Matrix? {
    unsafe {
      if (this.rows <= 0 || this.cols <= 0 || (this.data as usize) == 0) {
        return null;
      }
      let m = this.rows;
      let n = this.cols;
      if (m >= n) {
        let pinvOut = alloc((n * m * 8) as usize) as f64*;
        let uWork = alloc((m * n * 8) as usize) as f64*;
        let sWork = alloc((n * 8) as usize) as f64*;
        let vtWork = alloc((n * n * 8) as usize) as f64*;
        let scratch = alloc((m * 8) as usize) as f64*;
        if (!matPinv(this.data, pinvOut, uWork, sWork, vtWork, scratch, m, n, rcond)) {
          return null;
        }
        return new Matrix(n, m, pinvOut);
      }
      // Wide matrix (m < n): compute (A^T)^+ then transpose back.
      let at = alloc((n * m * 8) as usize) as f64*;
      for (let r: isize = 0; r < m; r += 1) {
        for (let c: isize = 0; c < n; c += 1) {
          at[c * m + r] = this.data[r * n + c];
        }
      }
      let atPinv = alloc((m * n * 8) as usize) as f64*;
      let uWork = alloc((n * m * 8) as usize) as f64*;
      let sWork = alloc((m * 8) as usize) as f64*;
      let vtWork = alloc((m * m * 8) as usize) as f64*;
      let scratch = alloc((n * 8) as usize) as f64*;
      if (!matPinv(at, atPinv, uWork, sWork, vtWork, scratch, n, m, rcond)) {
        return null;
      }
      let out = alloc((n * m * 8) as usize) as f64*;
      for (let r: isize = 0; r < m; r += 1) {
        for (let c: isize = 0; c < n; c += 1) {
          out[c * m + r] = atPinv[r * n + c];
        }
      }
      return new Matrix(n, m, out);
    }
  }

  cholesky(): Matrix? {
    unsafe {
      if (this.rows <= 0 || this.rows != this.cols || (this.data as usize) == 0) {
        return null;
      }
      let n = this.rows;
      let lOut = alloc((n * n * 8) as usize) as f64*;
      if (!choleskyDecompose(this.data, lOut, n)) {
        return null;
      }
      return new Matrix(n, n, lOut);
    }
  }

  mul(other: Matrix): Matrix? {
    unsafe {
      if (
        this.rows <= 0 ||
        this.cols <= 0 ||
        other.rows <= 0 ||
        other.cols <= 0 ||
        this.cols != other.rows
      ) {
        return null;
      }
      let m = this.rows;
      let kLen = this.cols;
      let n = other.cols;
      let out = Matrix.zeros(m, n);
      for (let i: isize = 0; i < m; i += 1) {
        let rowA = i * kLen;
        let rowC = i * n;
        for (let k: isize = 0; k < kLen; k += 1) {
          let aik = this.data[rowA + k];
          let rowB = k * n;
          for (let j: isize = 0; j < n; j += 1) {
            out.data[rowC + j] += aik * other.data[rowB + j];
          }
        }
      }
      return out;
    }
  }

  solve(b: Matrix): Matrix? {
    if (
      this.rows <= 0 ||
      this.rows != this.cols ||
      b.rows != this.rows ||
      b.cols <= 0 ||
      (this.data as usize) == 0 ||
      (b.data as usize) == 0
    ) {
      return null;
    }
    let invMat = this.inv();
    if (invMat == null) return null;
    return invMat.mul(b);
  }
}
