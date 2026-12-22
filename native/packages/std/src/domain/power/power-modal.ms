// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Small-Signal Stability & Modal Analysis Kernels (Phase 3):
// - Schur-complement DAE state matrix reduction: A = f_x - f_y * g_y^-1 * g_x
// - Real Upper-Hessenberg Householder reduction + Francis double-shift QR eigensolver
// - Complex shifted inverse iteration for left/right eigenvectors & participation factors

import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { TAU, abs, cos, isFinite, max, sin, sqrt } from "../../core/math";
import { pfLuFactorF64, pfLuSolveF64 } from "./power-flow";

// ============================================================================
// Exported Result Types
// ============================================================================

export class ModalAnalysisResult {
  nStates: i32;
  nModes: i32;
  minDampingRatio: f64;
  unstableCount: i32;
  modeRe: f64*;
  modeIm: f64*;
  modeFreqHz: f64*;
  modeDampingRatio: f64*;
  modeDominantState: i32*;
  modeMaxParticipation: f64*;
  participation: f64*;
}

// ============================================================================
// 1. Schur-Complement State Matrix Reduction: A = f_x - f_y * g_y^-1 * g_x
// ============================================================================

@alloc(ManualScratch)
export function modalReduceStateMatrix(
  nX: i32,
  nY: i32,
  fx: f64*,
  fy: f64*,
  gx: f64*,
  gy: f64*,
  aOut: f64*
): bool {
  if (nX <= 0 || nY < 0 || (fx as usize) == 0 || (aOut as usize) == 0) {
    return false;
  }
  unsafe {
    if (nY == 0) {
      let total: i32 = nX * nX;
      for (let i: i32 = 0; i < total; i += 1) {
        aOut[i] = fx[i];
      }
      return true;
    }
    if ((fy as usize) == 0 || (gx as usize) == 0 || (gy as usize) == 0) {
      return false;
    }

    let savedPos: usize = scratchMark();
    let nYU: usize = nY as usize;
    let gyLu: f64* = scratchAlloc(nYU * nYU * 8) as f64*;
    let piv: i32* = scratchAlloc(nYU * 4) as i32*;
    let rhsCol: f64* = scratchAlloc(nYU * 8) as f64*;
    let zCol: f64* = scratchAlloc(nYU * 8) as f64*;

    let nY2: i32 = nY * nY;
    for (let i: i32 = 0; i < nY2; i += 1) {
      gyLu[i] = gy[i];
    }

    if (!pfLuFactorF64(nY, gyLu, piv)) {
      scratchReset(savedPos);
      return false;
    }

    // Solve g_y * Z[:, j] = g_x[:, j] for each column j and accumulate aOut = f_x - f_y * Z
    for (let j: i32 = 0; j < nX; j += 1) {
      for (let r: i32 = 0; r < nY; r += 1) {
        rhsCol[r] = gx[r * nX + j];
      }
      pfLuSolveF64(nY, gyLu, piv, rhsCol, zCol);
      for (let i: i32 = 0; i < nX; i += 1) {
        let fyOff: i32 = i * nY;
        let dot: f64 = 0.0;
        for (let r: i32 = 0; r < nY; r += 1) {
          dot += fy[fyOff + r] * zCol[r];
        }
        aOut[i * nX + j] = fx[i * nX + j] - dot;
      }
    }

    scratchReset(savedPos);
  }
  return true;
}

// ============================================================================
// 2. Upper-Hessenberg Householder Reduction + Francis Double-Shift QR
// ============================================================================

@alloc(ManualScratch)
export function modalComputeEigenvalues(
  aMat: f64*,
  n: i32,
  reOut: f64*,
  imOut: f64*
): i32 {
  if (n <= 0 || (aMat as usize) == 0 || (reOut as usize) == 0 || (imOut as usize) == 0) {
    return 0;
  }
  unsafe {
    if (n == 1) {
      reOut[0] = aMat[0];
      imOut[0] = 0.0;
      return 1;
    }

    let savedPos: usize = scratchMark();
    let nU: usize = n as usize;
    let n2: i32 = n * n;
    let h: f64* = scratchAlloc(nU * nU * 8) as f64*;
    let v: f64* = scratchAlloc(nU * 8) as f64*;

    let normH: f64 = 0.0;
    for (let i: i32 = 0; i < n2; i += 1) {
      let val: f64 = aMat[i];
      h[i] = val;
      let av: f64 = abs(val);
      if (av > normH) normH = av;
    }

    // Householder reduction to upper Hessenberg form
    for (let k: i32 = 0; k < n - 2; k += 1) {
      let scale: f64 = 0.0;
      for (let i: i32 = k + 1; i < n; i += 1) {
        scale += abs(h[i * n + k]);
      }
      if (scale == 0.0) continue;

      let normSq: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        v[i] = 0.0;
      }
      for (let i: i32 = k + 1; i < n; i += 1) {
        let vi: f64 = h[i * n + k] / scale;
        v[i] = vi;
        normSq += vi * vi;
      }
      let g: f64 = sqrt(normSq);
      if (v[k + 1] >= 0.0) g = -g;
      let beta: f64 = normSq - v[k + 1] * g;
      if (beta <= 0.0) continue;
      v[k + 1] = v[k + 1] - g;

      // Left reflection: H <- (I - v v^T / beta) H
      for (let j: i32 = k; j < n; j += 1) {
        let dot: f64 = 0.0;
        for (let i: i32 = k + 1; i < n; i += 1) {
          dot += v[i] * h[i * n + j];
        }
        dot = dot / beta;
        for (let i: i32 = k + 1; i < n; i += 1) {
          h[i * n + j] = h[i * n + j] - dot * v[i];
        }
      }

      // Right reflection: H <- H (I - v v^T / beta)
      for (let i: i32 = 0; i < n; i += 1) {
        let dot: f64 = 0.0;
        for (let j: i32 = k + 1; j < n; j += 1) {
          dot += h[i * n + j] * v[j];
        }
        dot = dot / beta;
        for (let j: i32 = k + 1; j < n; j += 1) {
          h[i * n + j] = h[i * n + j] - dot * v[j];
        }
      }
    }

    // Francis double-shift QR iteration with 3x3 Householder bulge chasing
    let eps: f64 = 2.220446049250313e-16;
    let count: i32 = 0;
    let m: i32 = n - 1;
    let iter: i32 = 0;
    let stallIter: i32 = 0;
    let maxIter: i32 = 120 * n;

    while (m >= 0 && iter < maxIter) {
      if (m == 0) {
        reOut[count] = h[0];
        imOut[count] = 0.0;
        count += 1;
        break;
      }

      let l: i32 = m;
      while (l > 0) {
        let hDiag: f64 = abs(h[(l - 1) * n + (l - 1)]) + abs(h[l * n + l]);
        let scaleD: f64 = hDiag if hDiag > 0.0 else (normH if normH > 0.0 else 1.0);
        if (abs(h[l * n + (l - 1)]) <= 1.0e-12 * scaleD) {
          h[l * n + (l - 1)] = 0.0;
          break;
        }
        l -= 1;
      }

      if (l == m) {
        reOut[count] = h[m * n + m];
        imOut[count] = 0.0;
        count += 1;
        m -= 1;
        stallIter = 0;
        continue;
      }

      if (l == m - 1) {
        let a: f64 = h[(m - 1) * n + (m - 1)];
        let b: f64 = h[(m - 1) * n + m];
        let c: f64 = h[m * n + (m - 1)];
        let d: f64 = h[m * n + m];
        let tr: f64 = a + d;
        let det: f64 = a * d - b * c;
        let disc: f64 = tr * tr - 4.0 * det;
        if (disc < 0.0) {
          let imPart: f64 = 0.5 * sqrt(-disc);
          reOut[count] = 0.5 * tr;
          imOut[count] = imPart;
          count += 1;
          reOut[count] = 0.5 * tr;
          imOut[count] = -imPart;
          count += 1;
        } else {
          let sqrtDisc: f64 = sqrt(disc);
          reOut[count] = 0.5 * (tr + sqrtDisc);
          imOut[count] = 0.0;
          count += 1;
          reOut[count] = 0.5 * (tr - sqrtDisc);
          imOut[count] = 0.0;
          count += 1;
        }
        m -= 2;
        stallIter = 0;
        continue;
      }

      iter += 1;
      stallIter += 1;

      let a: f64 = h[(m - 1) * n + (m - 1)];
      let b: f64 = h[(m - 1) * n + m];
      let c: f64 = h[m * n + (m - 1)];
      let d: f64 = h[m * n + m];
      let s: f64 = a + d;
      let t: f64 = a * d - b * c;

      // Ad-hoc Wilkinson exceptional shift every 10 stalled steps to break symmetric cycles
      if (stallIter % 10 == 0) {
        let wScale: f64 = abs(c) + (abs(h[(m - 1) * n + (m - 2)]) if m >= 2 else 0.0);
        let sd: f64 = d + 0.75 * wScale;
        s = 2.0 * sd;
        t = sd * sd + 0.4375 * wScale * wScale;
      }

      let k0: i32 = m - 2;
      let x: f64 = 0.0;
      let y: f64 = 0.0;
      let z: f64 = 0.0;
      while (k0 >= l) {
        let hkk: f64 = h[k0 * n + k0];
        let hk1k1: f64 = h[(k0 + 1) * n + (k0 + 1)];
        let hk1k: f64 = h[(k0 + 1) * n + k0];
        let hkk1: f64 = h[k0 * n + (k0 + 1)];
        let hk2k1: f64 = h[(k0 + 2) * n + (k0 + 1)];
        x = hkk * (hkk - s) + t + hkk1 * hk1k;
        y = hk1k * (hkk + hk1k1 - s);
        z = hk1k * hk2k1;
        if (k0 == l) break;
        let hk1: f64 = h[k0 * n + (k0 - 1)];
        let rhsSmall: f64 = abs(x) * (abs(h[(k0 - 1) * n + (k0 - 1)]) + abs(hkk) + abs(hk1k1));
        let lhsSmall: f64 = abs(hk1) * (abs(y) + abs(z));
        if (rhsSmall > 0.0 && lhsSmall <= eps * rhsSmall) break;
        k0 -= 1;
      }

      for (let k: i32 = k0; k < m; k += 1) {
        let len3: bool = k < m - 1;
        let scVal: f64 = abs(x) + abs(y) + (abs(z) if len3 else 0.0);
        if (scVal > 0.0) {
          let xs: f64 = x / scVal;
          let ys: f64 = y / scVal;
          let zs: f64 = (z / scVal) if len3 else 0.0;
          let norm: f64 = sqrt(xs * xs + ys * ys + zs * zs);
          if (xs < 0.0) norm = -norm;
          let v0: f64 = xs + norm;
          let u1: f64 = ys / v0;
          let u2: f64 = (zs / v0) if len3 else 0.0;
          let tau: f64 = v0 / norm;

          if (k > k0) {
            h[k * n + (k - 1)] = -scVal * norm;
            h[(k + 1) * n + (k - 1)] = 0.0;
            if (len3) h[(k + 2) * n + (k - 1)] = 0.0;
          } else if (k0 > l) {
            h[k * n + (k - 1)] = h[k * n + (k - 1)] * (1.0 - tau);
          }

          for (let j: i32 = k; j < n; j += 1) {
            let r0: f64 = h[k * n + j];
            let r1: f64 = h[(k + 1) * n + j];
            let dot: f64 = (r0 + u1 * r1 + u2 * h[(k + 2) * n + j]) if len3 else (r0 + u1 * r1);
            let td: f64 = tau * dot;
            h[k * n + j] = r0 - td;
            h[(k + 1) * n + j] = r1 - td * u1;
            if (len3) h[(k + 2) * n + j] = h[(k + 2) * n + j] - td * u2;
          }

          let rowEnd: i32 = m if m < (k + 3) else (k + 3);
          for (let i: i32 = 0; i <= rowEnd; i += 1) {
            let c0: f64 = h[i * n + k];
            let c1: f64 = h[i * n + (k + 1)];
            let dot: f64 = (c0 + u1 * c1 + u2 * h[i * n + (k + 2)]) if len3 else (c0 + u1 * c1);
            let td: f64 = tau * dot;
            h[i * n + k] = c0 - td;
            h[i * n + (k + 1)] = c1 - td * u1;
            if (len3) h[i * n + (k + 2)] = h[i * n + (k + 2)] - td * u2;
          }
        } else if (k > k0) {
          h[k * n + (k - 1)] = 0.0;
          h[(k + 1) * n + (k - 1)] = 0.0;
          if (len3) h[(k + 2) * n + (k - 1)] = 0.0;
        }

        if (k + 1 < m) {
          x = h[(k + 1) * n + k];
          y = h[(k + 2) * n + k];
          z = h[(k + 3) * n + k] if (k + 3 <= m) else 0.0;
        }
      }
    }

    // Sort eigenvalues descending by real part, then ascending by |im| (positive im first)
    for (let i: i32 = 0; i < count - 1; i += 1) {
      let best: i32 = i;
      for (let j: i32 = i + 1; j < count; j += 1) {
        let dRe: f64 = reOut[j] - reOut[best];
        let swap: bool = false;
        if (dRe > 1.0e-12) {
          swap = true;
        } else if (abs(dRe) <= 1.0e-12) {
          let aIm: f64 = abs(imOut[j]);
          let bIm: f64 = abs(imOut[best]);
          if (aIm < bIm - 1.0e-12) {
            swap = true;
          } else if (abs(aIm - bIm) <= 1.0e-12 && imOut[j] > imOut[best]) {
            swap = true;
          }
        }
        if (swap) best = j;
      }
      if (best != i) {
        let tr: f64 = reOut[i]; reOut[i] = reOut[best]; reOut[best] = tr;
        let ti: f64 = imOut[i]; imOut[i] = imOut[best]; imOut[best] = ti;
      }
    }

    scratchReset(savedPos);
    return count;
  }
}

// ============================================================================
// 3. Complex Shifted Inverse Iteration for Right & Left Eigenvectors
// ============================================================================

@alloc(ManualScratch)
function computeModalEigenvector(
  aMat: f64*,
  n: i32,
  lambdaRe: f64,
  lambdaIm: f64,
  transpose: bool,
  outRe: f64*,
  outIm: f64*
): void {
  unsafe {
    let savedPos: usize = scratchMark();
    let nU: usize = n as usize;
    let luRe: f64* = scratchAlloc(nU * nU * 8) as f64*;
    let luIm: f64* = scratchAlloc(nU * nU * 8) as f64*;
    let piv: i32* = scratchAlloc(nU * 4) as i32*;
    let yRe: f64* = scratchAlloc(nU * 8) as f64*;
    let yIm: f64* = scratchAlloc(nU * 8) as f64*;

    let magLambda: f64 = sqrt(lambdaRe * lambdaRe + lambdaIm * lambdaIm);
    let shiftRe: f64 = lambdaRe + 1.0e-6 * max(1.0, magLambda);
    let shiftIm: f64 = -lambdaIm if transpose else lambdaIm;

    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        luRe[i * n + j] = aMat[j * n + i] if transpose else aMat[i * n + j];
        luIm[i * n + j] = 0.0;
      }
      luRe[i * n + i] -= shiftRe;
      luIm[i * n + i] = -shiftIm;
      piv[i] = i;
    }

    for (let k: i32 = 0; k < n; k += 1) {
      let pRow: i32 = k;
      let d0Re: f64 = luRe[k * n + k];
      let d0Im: f64 = luIm[k * n + k];
      let pMag2: f64 = d0Re * d0Re + d0Im * d0Im;
      for (let i: i32 = k + 1; i < n; i += 1) {
        let cRe: f64 = luRe[i * n + k];
        let cIm: f64 = luIm[i * n + k];
        let m2: f64 = cRe * cRe + cIm * cIm;
        if (m2 > pMag2) {
          pMag2 = m2;
          pRow = i;
        }
      }
      if (pRow != k) {
        for (let j: i32 = 0; j < n; j += 1) {
          let tRe: f64 = luRe[k * n + j];
          let tIm: f64 = luIm[k * n + j];
          luRe[k * n + j] = luRe[pRow * n + j];
          luIm[k * n + j] = luIm[pRow * n + j];
          luRe[pRow * n + j] = tRe;
          luIm[pRow * n + j] = tIm;
        }
        let tp: i32 = piv[k];
        piv[k] = piv[pRow];
        piv[pRow] = tp;
      }

      let diagRe: f64 = luRe[k * n + k];
      let diagIm: f64 = luIm[k * n + k];
      let diagMag2: f64 = diagRe * diagRe + diagIm * diagIm;
      if (diagMag2 < 1.0e-26) {
        diagRe += 1.0e-12;
        luRe[k * n + k] = diagRe;
        diagMag2 = diagRe * diagRe + diagIm * diagIm;
      }

      for (let i: i32 = k + 1; i < n; i += 1) {
        let aRe: f64 = luRe[i * n + k];
        let aIm: f64 = luIm[i * n + k];
        let fRe: f64 = (aRe * diagRe + aIm * diagIm) / diagMag2;
        let fIm: f64 = (aIm * diagRe - aRe * diagIm) / diagMag2;
        luRe[i * n + k] = fRe;
        luIm[i * n + k] = fIm;
        for (let j: i32 = k + 1; j < n; j += 1) {
          let uRe: f64 = luRe[k * n + j];
          let uIm: f64 = luIm[k * n + j];
          luRe[i * n + j] -= fRe * uRe - fIm * uIm;
          luIm[i * n + j] -= fRe * uIm + fIm * uRe;
        }
      }
    }

    let isRealMode: bool = abs(lambdaIm) <= 1.0e-12;
    let initNormSq: f64 = 0.0;
    for (let k: i32 = 0; k < n; k += 1) {
      let kf: f64 = (k + 1) as f64;
      let vr: f64 = sin(kf * 1.618033988749895);
      let vi: f64 = 0.0 if isRealMode else (cos(kf * 0.618033988749895) * 0.25);
      outRe[k] = vr;
      outIm[k] = vi;
      initNormSq += vr * vr + vi * vi;
    }
    let initNorm: f64 = sqrt(initNormSq);
    if (initNorm <= 1.0e-15) initNorm = 1.0;
    for (let k: i32 = 0; k < n; k += 1) {
      outRe[k] /= initNorm;
      outIm[k] /= initNorm;
    }

    for (let iter: i32 = 0; iter < 6; iter += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        let pi: i32 = piv[i];
        yRe[i] = outRe[pi];
        yIm[i] = outIm[pi];
      }
      for (let i: i32 = 0; i < n; i += 1) {
        let sRe: f64 = yRe[i];
        let sIm: f64 = yIm[i];
        for (let j: i32 = 0; j < i; j += 1) {
          let lRe: f64 = luRe[i * n + j];
          let lIm: f64 = luIm[i * n + j];
          sRe -= lRe * yRe[j] - lIm * yIm[j];
          sIm -= lRe * yIm[j] + lIm * yRe[j];
        }
        yRe[i] = sRe;
        yIm[i] = sIm;
      }
      let i: i32 = n - 1;
      while (i >= 0) {
        let sRe: f64 = yRe[i];
        let sIm: f64 = yIm[i];
        for (let j: i32 = i + 1; j < n; j += 1) {
          let uRe: f64 = luRe[i * n + j];
          let uIm: f64 = luIm[i * n + j];
          sRe -= uRe * yRe[j] - uIm * yIm[j];
          sIm -= uRe * yIm[j] + uIm * yRe[j];
        }
        let dRe: f64 = luRe[i * n + i];
        let dIm: f64 = luIm[i * n + i];
        let dMag2: f64 = dRe * dRe + dIm * dIm;
        if (dMag2 < 1.0e-30) dMag2 = 1.0e-30;
        yRe[i] = (sRe * dRe + sIm * dIm) / dMag2;
        yIm[i] = (sIm * dRe - sRe * dIm) / dMag2;
        i -= 1;
      }

      let normSq: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        normSq += yRe[k] * yRe[k] + yIm[k] * yIm[k];
      }
      let norm: f64 = sqrt(normSq);
      if (!isFinite(norm) || norm <= 1.0e-15) break;
      for (let k: i32 = 0; k < n; k += 1) {
        outRe[k] = yRe[k] / norm;
        outIm[k] = yIm[k] / norm;
      }
    }

    scratchReset(savedPos);
  }
}

// ============================================================================
// 4. Full Modal Analysis Driver (Eigenvalues, Damping, Freq, Participation)
// ============================================================================

@alloc(ManualScratch)
export function modalAnalyzeMatrix(aMat: f64*, n: i32): ModalAnalysisResult {
  let res: ModalAnalysisResult = new ModalAnalysisResult();
  res.nStates = 0;
  res.nModes = 0;
  res.minDampingRatio = 1.0;
  res.unstableCount = 0;
  if ((aMat as usize) == 0 || n <= 0) {
    return res;
  }

  unsafe {
    let nU: usize = n as usize;
    res.modeRe = alloc(nU * 8) as f64*;
    res.modeIm = alloc(nU * 8) as f64*;
    res.modeFreqHz = alloc(nU * 8) as f64*;
    res.modeDampingRatio = alloc(nU * 8) as f64*;
    res.modeDominantState = alloc(nU * 4) as i32*;
    res.modeMaxParticipation = alloc(nU * 8) as f64*;
    res.participation = alloc(nU * nU * 8) as f64*;

    let savedPos: usize = scratchMark();
    let reAll: f64* = scratchAlloc(nU * 8) as f64*;
    let imAll: f64* = scratchAlloc(nU * 8) as f64*;
    let visited: i32* = scratchAlloc(nU * 4) as i32*;
    let mRe: f64* = scratchAlloc(nU * 8) as f64*;
    let mIm: f64* = scratchAlloc(nU * 8) as f64*;
    let rRe: f64* = scratchAlloc(nU * 8) as f64*;
    let rIm: f64* = scratchAlloc(nU * 8) as f64*;
    let lRe: f64* = scratchAlloc(nU * 8) as f64*;
    let lIm: f64* = scratchAlloc(nU * 8) as f64*;
    let rawPart: f64* = scratchAlloc(nU * 8) as f64*;

    let eigCount: i32 = modalComputeEigenvalues(aMat, n, reAll, imAll);

    // Group complex conjugate pairs into physical oscillatory modes
    for (let i: i32 = 0; i < eigCount; i += 1) visited[i] = 0;
    let nModes: i32 = 0;
    for (let i: i32 = 0; i < eigCount; i += 1) {
      if (visited[i] != 0) continue;
      visited[i] = 1;
      let r0: f64 = reAll[i];
      let i0: f64 = imAll[i];
      let isOsc: bool = abs(i0) > 1.0e-8;
      if (isOsc) {
        let tolRe: f64 = 1.0e-5 * (1.0 + abs(r0));
        let tolIm: f64 = 1.0e-5 * (1.0 + abs(i0));
        for (let j: i32 = i + 1; j < eigCount; j += 1) {
          if (visited[j] == 0) {
            if (abs(reAll[j] - r0) <= tolRe && abs(imAll[j] + i0) <= tolIm) {
              visited[j] = 1;
              break;
            }
          }
        }
      }
      mRe[nModes] = r0;
      mIm[nModes] = abs(i0) if isOsc else 0.0;
      nModes += 1;
    }

    let minDampingRatio: f64 = 1.0;
    let sawNonZero: bool = false;
    let unstableCount: i32 = 0;

    for (let m: i32 = 0; m < nModes; m += 1) {
      let re: f64 = mRe[m];
      let im: f64 = mIm[m];
      let wn: f64 = sqrt(re * re + im * im);
      let freqHz: f64 = abs(im) / TAU;
      let zeta: f64 = (-re / wn) if wn > 1.0e-5 else 1.0;

      if (wn >= 1.0e-5) {
        if (re > 1.0e-6) {
          unstableCount += 1;
        }
        if (!sawNonZero || zeta < minDampingRatio) {
          minDampingRatio = zeta;
          sawNonZero = true;
        }
      }

      computeModalEigenvector(aMat, n, re, im, false, rRe, rIm);
      computeModalEigenvector(aMat, n, re, im, true, lRe, lIm);

      let sumPart: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        let vr: f64 = rRe[k];
        let vi: f64 = rIm[k];
        let wr: f64 = lRe[k];
        let wi: f64 = lIm[k];
        let prodRe: f64 = wr * vr + wi * vi;
        let prodIm: f64 = wr * vi - wi * vr;
        let mag: f64 = sqrt(prodRe * prodRe + prodIm * prodIm);
        let raw: f64 = mag if isFinite(mag) else 0.0;
        rawPart[k] = raw;
        sumPart += raw;
      }

      let maxP: f64 = -1.0;
      let domState: i32 = 0;
      for (let k: i32 = 0; k < n; k += 1) {
        let pVal: f64 = (rawPart[k] / sumPart) if sumPart > 1.0e-15 else (1.0 / (n as f64));
        res.participation[k * nModes + m] = pVal;
        if (pVal > maxP) {
          maxP = pVal;
          domState = k;
        }
      }

      res.modeRe[m] = re;
      res.modeIm[m] = im;
      res.modeFreqHz[m] = freqHz;
      res.modeDampingRatio[m] = zeta;
      res.modeDominantState[m] = domState;
      res.modeMaxParticipation[m] = maxP;
    }

    res.nStates = n;
    res.nModes = nModes;
    res.minDampingRatio = minDampingRatio;
    res.unstableCount = unstableCount;

    scratchReset(savedPos);
  }
  return res;
}
