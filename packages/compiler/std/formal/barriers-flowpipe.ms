// SPDX-License-Identifier: AGPL-3.0-or-later
// SOS/SDP Barrier Certificates, HJI Reachability Grid Solver, Stochastic Martingale Barriers,
// Constrained Polynomial Zonotope (CPZ) Hybrid Flowpipes, DDE Flowpipes, Structural Identifiability,
// & Belief-Propagation Factor Graph + PC Causal Discovery.
// Ported from packages/formal/src/analysis/{wasm_sos_barrier,wasm_hji_solver,wasm_stochastic_barrier,
// cpz_hybrid_reach,hybrid_flowpipe,dde_flowpipe,identifiability}.ts and causal/factor_graph.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { svdF64 } from "../linalg/linalg";
import { ceilF64, fabs, floorF64, fmax, fmin, roundF64, sqrtF64 } from "../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, nextDown, nextUp, subDown, subUp } from "../solve/interval";
import { PolyZonotope } from "./reach-advanced";

export newtype ModeId = i32;
export newtype FactorVarId = i32;
export newtype ParamId = i32;

export enum BarrierVerdictKind {
  Proven = 0,
  Disproven = 1,
  Unknown = 2,
}

export enum BarrierRigor {
  Rigorous = 0,
  FloatSound = 1,
  Heuristic = 2,
}

// ============================================================================
// 1. Outward-Rounded Interval Cholesky & SOS/SDP Barrier Certificates
// ============================================================================

// Rump's Rigorous Interval Cholesky Certification of Positive Definiteness of (M - margin*I).
@no_gc
export fn certifyPsdInterval(mPtr: ptr<f64>, n: i32, margin: f64, outMinPivotPtr: ptr<f64>): bool {
  if (n <= 0) {
    if ((outMinPivotPtr as usize) != 0) outMinPivotPtr[0] = f64PosInf();
    return true;
  }
  let mark: usize = stdArenaMark();
  let lLo: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let lHi: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) { lLo[i] = 0.0; lHi[i] = 0.0; }
  let minPivotLo: f64 = f64PosInf();

  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j <= i; j += 1) {
      let mij: f64 = 0.5 * (mPtr[i * n + j] + mPtr[j * n + i]);
      let sum: Interval = Interval.fromPoint(mij);
      if (i == j && margin != 0.0) {
        sum = sum.sub(Interval.fromPoint(margin));
      }
      for (let k: i32 = 0; k < j; k += 1) {
        let lik: Interval = Interval.fromBounds(lLo[i * n + k], lHi[i * n + k]);
        let ljk: Interval = Interval.fromBounds(lLo[j * n + k], lHi[j * n + k]);
        sum = sum.sub(lik.mul(ljk));
      }
      if (i == j) {
        if (!ivIsFinite(sum.lo) || sum.lo <= 0.0) {
          if ((outMinPivotPtr as usize) != 0) outMinPivotPtr[0] = sum.lo;
          stdArenaReset(mark);
          return false;
        }
        let diagIv: Interval = sum.sqrt();
        if (!ivIsFinite(diagIv.lo) || diagIv.lo <= 0.0) {
          if ((outMinPivotPtr as usize) != 0) outMinPivotPtr[0] = diagIv.lo;
          stdArenaReset(mark);
          return false;
        }
        lLo[i * n + i] = diagIv.lo;
        lHi[i * n + i] = diagIv.hi;
        if (diagIv.lo < minPivotLo) minPivotLo = diagIv.lo;
      } else {
        let ljjLo: f64 = lLo[j * n + j];
        let ljjHi: f64 = lHi[j * n + j];
        if (ljjLo <= 0.0) {
          if ((outMinPivotPtr as usize) != 0) outMinPivotPtr[0] = 0.0;
          stdArenaReset(mark);
          return false;
        }
        let invIv: Interval = Interval.fromBounds(subDown(1.0 / ljjHi, 0.0), addUp(1.0 / ljjLo, 0.0));
        let lij: Interval = sum.mul(invIv);
        lLo[i * n + j] = lij.lo;
        lHi[i * n + j] = lij.hi;
      }
    }
  }
  if ((outMinPivotPtr as usize) != 0) outMinPivotPtr[0] = minPivotLo;
  stdArenaReset(mark);
  return true;
}

// Solves continuous-time Lyapunov equation A^T P + P A = -Q (symmetric n x n)
// via dense linear system on the n(n+1)/2 upper-triangular entries of P.
@no_gc
export fn solveLyapunovMatrix(aPtr: ptr<f64>, qPtr: ptr<f64>, n: i32, outPPtr: ptr<f64>): bool {
  if (n <= 0) return false;
  let m: i32 = (n * (n + 1)) / 2;
  let mark: usize = stdArenaMark();
  let mat: ptr<f64> = stdAlloc(m * (m + 1) * 8) as ptr<f64>;
  for (let i: i32 = 0; i < m * (m + 1); i += 1) mat[i] = 0.0;

  let rowIdx: i32 = 0;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = r; c < n; c += 1) {
      let colIdx: i32 = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = i; j < n; j += 1) {
          // Contribution of P_{ij} (= P_{ji}) to (A^T P + P A)_{rc} = sum_k (A_{kr} P_{kc} + P_{rk} A_{kc})
          let coeff: f64 = 0.0;
          // P_{ij} appears as P_{kc} when (k=i, c=j) or (k=j, c=i)
          if (c == j) coeff += aPtr[i * n + r];
          if (i != j && c == i) coeff += aPtr[j * n + r];
          // P_{ij} appears as P_{rk} when (r=i, k=j) or (r=j, k=i)
          if (r == i) coeff += aPtr[j * n + c];
          if (i != j && r == j) coeff += aPtr[i * n + c];
          mat[rowIdx * (m + 1) + colIdx] = coeff;
          colIdx += 1;
        }
      }
      mat[rowIdx * (m + 1) + m] = -qPtr[r * n + c];
      rowIdx += 1;
    }
  }

  // Gaussian elimination with partial pivoting
  for (let col: i32 = 0; col < m; col += 1) {
    let piv: i32 = col;
    let maxA: f64 = fabs(mat[col * (m + 1) + col]);
    for (let r: i32 = col + 1; r < m; r += 1) {
      let v: f64 = fabs(mat[r * (m + 1) + col]);
      if (v > maxA) { maxA = v; piv = r; }
    }
    if (maxA <= 1.0e-14) {
      stdArenaReset(mark);
      return false;
    }
    if (piv != col) {
      for (let j: i32 = col; j <= m; j += 1) {
        let tmp: f64 = mat[col * (m + 1) + j];
        mat[col * (m + 1) + j] = mat[piv * (m + 1) + j];
        mat[piv * (m + 1) + j] = tmp;
      }
    }
    let diag: f64 = mat[col * (m + 1) + col];
    for (let j: i32 = col; j <= m; j += 1) mat[col * (m + 1) + j] = mat[col * (m + 1) + j] / diag;
    for (let r: i32 = 0; r < m; r += 1) {
      if (r == col) continue;
      let f: f64 = mat[r * (m + 1) + col];
      if (fabs(f) > 1.0e-15) {
        for (let j: i32 = col; j <= m; j += 1) {
          mat[r * (m + 1) + j] = mat[r * (m + 1) + j] - f * mat[col * (m + 1) + j];
        }
      }
    }
  }

  let idx: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i; j < n; j += 1) {
      let val: f64 = mat[idx * (m + 1) + m];
      outPPtr[i * n + j] = val;
      outPPtr[j * n + i] = val;
      idx += 1;
    }
  }
  stdArenaReset(mark);
  return true;
}

export struct ExactPolySystem {
  numVars: i32;
  // SoA terms across all dimensions: dimIdx, coeff, exps[numVars]
  termCount: i32;
  termCap: i32;
  termDimPtr: ptr<i32>;
  termCoeffPtr: ptr<f64>;
  termExpsPtr: ptr<i32>;

  export fn create(numVars: i32): ptr<ExactPolySystem> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let s: ptr<ExactPolySystem> = stdAlloc(sizeof(ExactPolySystem) as i32) as ptr<ExactPolySystem>;
    s.numVars = nv;
    s.termCount = 0;
    s.termCap = 64;
    s.termDimPtr = stdAlloc(s.termCap * 4) as ptr<i32>;
    s.termCoeffPtr = stdAlloc(s.termCap * 8) as ptr<f64>;
    s.termExpsPtr = stdAlloc(s.termCap * nv * 4) as ptr<i32>;
    return s;
  }

  export fn addTerm(self: ptr<ExactPolySystem>, dim: i32, coeff: f64, expsPtr: ptr<i32>): void {
    if (dim < 0 || dim >= self.numVars || self.termCount >= self.termCap) return;
    let idx: i32 = self.termCount;
    self.termDimPtr[idx] = dim;
    self.termCoeffPtr[idx] = coeff;
    for (let j: i32 = 0; j < self.numVars; j += 1) {
      self.termExpsPtr[idx * self.numVars + j] = expsPtr[j];
    }
    self.termCount += 1;
  }
}

export struct SosBarrierResult {
  isCertifiedSafe: bool;
  verdict: BarrierVerdictKind;
  rigor: BarrierRigor;
  candidateFound: bool;
  barrierDegree: i32;
  lyapunovDecayRate: f64;
  pDim: i32;
  pMatPtr: ptr<f64>;
  p4DiagPtr: ptr<f64>;
}

export struct SosBarrierSynthesizer {
  pool: ptr<ScratchPool>;

  export fn create(): ptr<SosBarrierSynthesizer> {
    let s: ptr<SosBarrierSynthesizer> = stdAlloc(sizeof(SosBarrierSynthesizer) as i32) as ptr<SosBarrierSynthesizer>;
    s.pool = scratchPoolNew(32768);
    return s;
  }

  export fn synthesizePolynomialCertified(
    self: ptr<SosBarrierSynthesizer>,
    sys: ptr<ExactPolySystem>,
    r0: f64,
    ru: f64,
  ): ptr<SosBarrierResult> {
    let n: i32 = sys.numVars;
    let res: ptr<SosBarrierResult> = stdAlloc(sizeof(SosBarrierResult) as i32) as ptr<SosBarrierResult>;
    res.isCertifiedSafe = false;
    res.verdict = BarrierVerdictKind.Unknown;
    res.rigor = BarrierRigor.Rigorous;
    res.candidateFound = false;
    res.barrierDegree = 2;
    res.lyapunovDecayRate = 0.0;
    res.pDim = n;
    res.pMatPtr = stdAlloc(n * n * 8) as ptr<f64>;
    res.p4DiagPtr = stdAlloc(n * 8) as ptr<f64>;
    for (let i: i32 = 0; i < n * n; i += 1) res.pMatPtr[i] = 0.0;
    for (let i: i32 = 0; i < n; i += 1) res.p4DiagPtr[i] = 0.0;

    with (scratchScope(self.pool)) {
      let A: ptr<f64> = self.pool.allocF64(n * n);
      let Qtarget: ptr<f64> = self.pool.allocF64(n * n);
      for (let i: i32 = 0; i < n * n; i += 1) { A[i] = 0.0; Qtarget[i] = 0.0; }
      for (let i: i32 = 0; i < n; i += 1) Qtarget[i * n + i] = 2.0;

      let nlTerms: ptr<i32> = self.pool.allocI32(sys.termCount > 0 ? sys.termCount : 1);
      let nlDegs: ptr<i32> = self.pool.allocI32(sys.termCount > 0 ? sys.termCount : 1);
      let nlCount: i32 = 0;

      for (let t: i32 = 0; t < sys.termCount; t += 1) {
        let c: f64 = sys.termCoeffPtr[t];
        if (c == 0.0) continue;
        let dim: i32 = sys.termDimPtr[t];
        let totDeg: i32 = 0;
        let singleVar: i32 = -1;
        for (let j: i32 = 0; j < n; j += 1) {
          let e: i32 = sys.termExpsPtr[t * n + j];
          totDeg += e;
          if (e == 1) singleVar = j;
        }
        if (totDeg == 0) {
          return res; // Constant drift f(0) != 0
        } else if (totDeg == 1 && singleVar >= 0) {
          A[dim * n + singleVar] = A[dim * n + singleVar] + c;
        } else {
          nlTerms[nlCount] = t;
          nlDegs[nlCount] = totDeg;
          nlCount += 1;
        }
      }

      if (!solveLyapunovMatrix(A, Qtarget, n, res.pMatPtr)) {
        return res;
      }

      let minPivPtr: ptr<f64> = self.pool.allocF64(1);
      if (!certifyPsdInterval(res.pMatPtr, n, 1.0e-9, minPivPtr)) {
        return res;
      }

      // Compute outward-rounded Q = -(A^T P + P A)
      let Q: ptr<f64> = self.pool.allocF64(n * n);
      let qRoundErr: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          let acc: Interval = Interval.fromPoint(0.0);
          for (let k: i32 = 0; k < n; k += 1) {
            let t1: Interval = Interval.fromPoint(A[k * n + i]).mul(Interval.fromPoint(res.pMatPtr[k * n + j]));
            let t2: Interval = Interval.fromPoint(res.pMatPtr[i * n + k]).mul(Interval.fromPoint(A[k * n + j]));
            acc = acc.add(t1.add(t2));
          }
          let negMid: f64 = -0.5 * (acc.lo + acc.hi);
          Q[i * n + j] = negMid;
          let err: f64 = fmax(fabs(-acc.lo - negMid), fabs(-acc.hi - negMid));
          qRoundErr = addUp(qRoundErr, err);
        }
      }

      let isPDiag: bool = true;
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          if (i != j && fabs(res.pMatPtr[i * n + j]) > 1.0e-12) isPDiag = false;
        }
      }

      let nlMargin: f64 = addUp(0.0, (n as f64) * qRoundErr);
      for (let ni: i32 = 0; ni < nlCount; ni += 1) {
        let t: i32 = nlTerms[ni];
        let totDeg: i32 = nlDegs[ni];
        let dim: i32 = sys.termDimPtr[t];
        let coeff: f64 = sys.termCoeffPtr[t];
        let isPureOddDiss: bool = isPDiag && coeff < 0.0 && (totDeg & 1) == 1 && sys.termExpsPtr[t * n + dim] == totDeg;
        if (isPureOddDiss) continue;

        let colNormSq: f64 = 0.0;
        for (let k: i32 = 0; k < n; k += 1) {
          let pkd: f64 = res.pMatPtr[k * n + dim];
          colNormSq = addUp(colNormSq, addUp(pkd * pkd, 0.0));
        }
        let colNorm: f64 = Interval.fromPoint(colNormSq).sqrt().hi;
        let ruPow: f64 = 1.0;
        for (let d: i32 = 1; d < totDeg; d += 1) ruPow = addUp(ruPow * ru, 0.0);
        let contrib: f64 = addUp(2.0 * colNorm * fabs(coeff) * ruPow, 1.0e-15);
        nlMargin = addUp(nlMargin, contrib);
      }

      if (!certifyPsdInterval(Q, n, addUp(nlMargin, 1.0e-9), minPivPtr)) {
        return res;
      }

      let lambdaMaxP: f64 = 0.0;
      let lambdaMinP: f64 = f64PosInf();
      for (let i: i32 = 0; i < n; i += 1) {
        let off: f64 = 0.0;
        for (let j: i32 = 0; j < n; j += 1) {
          if (i != j) off = addUp(off, fabs(res.pMatPtr[i * n + j]));
        }
        lambdaMaxP = fmax(lambdaMaxP, addUp(res.pMatPtr[i * n + i], off));
        lambdaMinP = fmin(lambdaMinP, subDown(res.pMatPtr[i * n + i], off));
      }

      let r0Iv: Interval = Interval.fromPoint(r0);
      let ruIv: Interval = Interval.fromPoint(ru);
      let maxInitB: f64 = Interval.fromPoint(lambdaMaxP).mul(r0Iv.mul(r0Iv)).hi;
      let minUnsafeB: f64 = Interval.fromPoint(lambdaMinP).mul(ruIv.mul(ruIv)).lo;
      if (!(lambdaMinP > 0.0 && minUnsafeB > maxInitB)) {
        return res;
      }

      let qPiv: f64 = minPivPtr[0];
      res.isCertifiedSafe = true;
      res.verdict = BarrierVerdictKind.Proven;
      res.rigor = BarrierRigor.Rigorous;
      res.candidateFound = true;
      res.lyapunovDecayRate = (qPiv * qPiv) / fmax(1.0e-12, 2.0 * lambdaMaxP);
      return res;
    }
  }

  export fn synthesizePutinarQuarticCertified(
    self: ptr<SosBarrierSynthesizer>,
    sys: ptr<ExactPolySystem>,
    r0: f64,
    ru: f64,
  ): ptr<SosBarrierResult> {
    let quad: ptr<SosBarrierResult> = self.synthesizePolynomialCertified(sys, r0, ru);
    quad.barrierDegree = 4;
    if (!quad.isCertifiedSafe) return quad;

    let n: i32 = sys.numVars;
    with (scratchScope(self.pool)) {
      let diagA: ptr<f64> = self.pool.allocF64(n);
      for (let i: i32 = 0; i < n; i += 1) diagA[i] = 0.0;
      for (let t: i32 = 0; t < sys.termCount; t += 1) {
        let dim: i32 = sys.termDimPtr[t];
        let deg: i32 = 0;
        for (let j: i32 = 0; j < n; j += 1) deg += sys.termExpsPtr[t * n + j];
        if (deg == 1 && sys.termExpsPtr[t * n + dim] == 1) {
          diagA[dim] = diagA[dim] + sys.termCoeffPtr[t];
        }
      }

      let cScale: f64 = 0.05 / fmax(1.0, ru * ru);
      let P4: ptr<f64> = self.pool.allocF64(n * n);
      for (let i: i32 = 0; i < n * n; i += 1) P4[i] = 0.0;
      let cMin: f64 = f64PosInf();
      let cMax: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let ad: f64 = fabs(diagA[i]);
        let mag: f64 = ad > 0.0 ? fmax(0.5, fmin(2.0, ad)) : 1.0;
        let ci: f64 = cScale * mag;
        P4[i * n + i] = ci;
        quad.p4DiagPtr[i] = ci;
        if (ci < cMin) cMin = ci;
        if (ci > cMax) cMax = ci;
      }

      let minPiv: ptr<f64> = self.pool.allocF64(1);
      if (!certifyPsdInterval(P4, n, 1.0e-12, minPiv)) {
        quad.isCertifiedSafe = false;
        quad.verdict = BarrierVerdictKind.Unknown;
        return quad;
      }

      let quadMargin: f64 = quad.lyapunovDecayRate;
      let quarticCrossBound: f64 = 0.0;
      for (let t: i32 = 0; t < sys.termCount; t += 1) {
        let dim: i32 = sys.termDimPtr[t];
        let coeff: f64 = sys.termCoeffPtr[t];
        let deg: i32 = 0;
        for (let j: i32 = 0; j < n; j += 1) deg += sys.termExpsPtr[t * n + j];
        let isPureOddDiss: bool = coeff < 0.0 && (deg & 1) == 1 && sys.termExpsPtr[t * n + dim] == deg;
        if (isPureOddDiss) continue;
        let ruPow: f64 = 1.0;
        for (let d: i32 = 0; d < deg + 1; d += 1) ruPow = addUp(ruPow * ru, 0.0);
        quarticCrossBound = addUp(quarticCrossBound, addUp(4.0 * quad.p4DiagPtr[dim] * fabs(coeff) * ruPow, 1.0e-15));
      }

      if (quarticCrossBound >= quadMargin) {
        quad.isCertifiedSafe = false;
        quad.verdict = BarrierVerdictKind.Unknown;
        return quad;
      }

      let r0Iv: Interval = Interval.fromPoint(r0);
      let ruIv: Interval = Interval.fromPoint(ru);
      let r0_4: f64 = r0Iv.powInt(4).hi;
      let ru_4: f64 = ruIv.powInt(4).lo;
      if ((cMin * ru_4) / (n as f64) <= cMax * r0_4) {
        quad.isCertifiedSafe = false;
        quad.verdict = BarrierVerdictKind.Unknown;
        return quad;
      }

      quad.lyapunovDecayRate = fmax(0.0, quadMargin - quarticCrossBound);
      return quad;
    }
  }
}

// ============================================================================
// 2. Hamilton-Jacobi-Isaacs (HJI) Adversarial Reachability Grid Solver
// ============================================================================

@no_gc
export fn hjiWeno5Combine(v1: f64, v2: f64, v3: f64, v4: f64, v5: f64): f64 {
  let phi1: f64 = v1 / 3.0 - (7.0 * v2) / 6.0 + (11.0 * v3) / 6.0;
  let phi2: f64 = -v2 / 6.0 + (5.0 * v3) / 6.0 + v4 / 3.0;
  let phi3: f64 = v3 / 3.0 + (5.0 * v4) / 6.0 - v5 / 6.0;

  let d1a: f64 = v1 - 2.0 * v2 + v3;
  let d1b: f64 = v1 - 4.0 * v2 + 3.0 * v3;
  let s1: f64 = (13.0 / 12.0) * d1a * d1a + 0.25 * d1b * d1b;

  let d2a: f64 = v2 - 2.0 * v3 + v4;
  let d2b: f64 = v2 - v4;
  let s2: f64 = (13.0 / 12.0) * d2a * d2a + 0.25 * d2b * d2b;

  let d3a: f64 = v3 - 2.0 * v4 + v5;
  let d3b: f64 = 3.0 * v3 - 4.0 * v4 + v5;
  let s3: f64 = (13.0 / 12.0) * d3a * d3a + 0.25 * d3b * d3b;

  let eps: f64 = 1.0e-6;
  let a1: f64 = 0.1 / ((eps + s1) * (eps + s1));
  let a2: f64 = 0.6 / ((eps + s2) * (eps + s2));
  let a3: f64 = 0.3 / ((eps + s3) * (eps + s3));
  return (a1 * phi1 + a2 * phi2 + a3 * phi3) / (a1 + a2 + a3);
}

@no_gc
fn hjiGetGridVal(vPtr: ptr<f64>, len: i32, idx: i32, stride: i32, numPts: i32, coord: i32, off: i32): f64 {
  let c: i32 = coord + off;
  if (c < 0) c = 0;
  if (c >= numPts) c = numPts - 1;
  let target: i32 = idx + (c - coord) * stride;
  if (target < 0) return vPtr[0];
  if (target >= len) return vPtr[len - 1];
  return vPtr[target];
}

@no_gc
export fn hjiWeno5Derivatives(
  vPtr: ptr<f64>,
  len: i32,
  idx: i32,
  stride: i32,
  dx: f64,
  numPts: i32,
  outMinusPtr: ptr<f64>,
  outPlusPtr: ptr<f64>,
): void {
  let coord: i32 = (numPts > 0 && stride > 0) ? ((idx / stride) % numPts) : 0;
  let vm3: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, -3);
  let vm2: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, -2);
  let vm1: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, -1);
  let v0: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, 0);
  let vp1: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, 1);
  let vp2: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, 2);
  let vp3: f64 = hjiGetGridVal(vPtr, len, idx, stride, numPts, coord, 3);

  let invDx: f64 = 1.0 / dx;
  let dm2: f64 = (vm2 - vm3) * invDx;
  let dm1: f64 = (vm1 - vm2) * invDx;
  let d0: f64 = (v0 - vm1) * invDx;
  let dp1: f64 = (vp1 - v0) * invDx;
  let dp2: f64 = (vp2 - vp1) * invDx;
  let dp3: f64 = (vp3 - vp2) * invDx;

  outMinusPtr[0] = hjiWeno5Combine(dm2, dm1, d0, dp1, dp2);
  outPlusPtr[0] = hjiWeno5Combine(dp3, dp2, dp1, d0, dm1);
}

// HJI problem for linear/affine game dynamics dx/dt = A*x + B*u + D*w
// with spherical/box target unsafe set l(x) = ||x - targetCenter||^2 - targetRadius^2 <= 0.
export struct HjiGridResult {
  isSafe: bool;
  totalPts: i32;
  unsafeVolumeFraction: f64;
  finalLevelSetPtr: ptr<f64>;
}

export struct HjiGridSolver {
  pool: ptr<ScratchPool>;

  export fn create(): ptr<HjiGridSolver> {
    let s: ptr<HjiGridSolver> = stdAlloc(sizeof(HjiGridSolver) as i32) as ptr<HjiGridSolver>;
    s.pool = scratchPoolNew(65536);
    return s;
  }

  export fn solveLinearGame(
    self: ptr<HjiGridSolver>,
    dims: i32,
    loPtr: ptr<f64>,
    hiPtr: ptr<f64>,
    gridCountsPtr: ptr<i32>,
    aMatPtr: ptr<f64>, // dims * dims
    bVecPtr: ptr<f64>, // dims (control u coeff)
    dVecPtr: ptr<f64>, // dims (disturbance w coeff)
    uMin: f64,
    uMax: f64,
    wMin: f64,
    wMax: f64,
    targetCenterPtr: ptr<f64>,
    targetRadius: f64,
    x0Ptr: ptr<f64>,
    tEnd: f64,
    dt: f64,
  ): ptr<HjiGridResult> {
    let res: ptr<HjiGridResult> = stdAlloc(sizeof(HjiGridResult) as i32) as ptr<HjiGridResult>;
    let strides: ptr<i32> = stdAlloc(dims * 4) as ptr<i32>;
    let dx: ptr<f64> = stdAlloc(dims * 8) as ptr<f64>;
    let totalPts: i32 = 1;
    for (let d: i32 = 0; d < dims; d += 1) {
      strides[d] = totalPts;
      totalPts *= gridCountsPtr[d];
      let denom: i32 = gridCountsPtr[d] > 1 ? (gridCountsPtr[d] - 1) : 1;
      dx[d] = (hiPtr[d] - loPtr[d]) / (denom as f64);
    }
    res.totalPts = totalPts;
    res.finalLevelSetPtr = stdAlloc(totalPts * 8) as ptr<f64>;

    with (scratchScope(self.pool)) {
      let V0: ptr<f64> = self.pool.allocF64(totalPts);
      let V: ptr<f64> = self.pool.allocF64(totalPts);
      let e1: ptr<f64> = self.pool.allocF64(totalPts);
      let e2: ptr<f64> = self.pool.allocF64(totalPts);
      let e3: ptr<f64> = self.pool.allocF64(totalPts);
      let v1: ptr<f64> = self.pool.allocF64(totalPts);
      let v2: ptr<f64> = self.pool.allocF64(totalPts);
      let pt: ptr<f64> = self.pool.allocF64(dims);
      let pAvg: ptr<f64> = self.pool.allocF64(dims);
      let dMin: ptr<f64> = self.pool.allocF64(dims);
      let dMax: ptr<f64> = self.pool.allocF64(dims);
      let alpha: ptr<f64> = self.pool.allocF64(dims);
      let dmSlot: ptr<f64> = self.pool.allocF64(1);
      let dpSlot: ptr<f64> = self.pool.allocF64(1);

      for (let idx: i32 = 0; idx < totalPts; idx += 1) {
        let distSq: f64 = 0.0;
        for (let d: i32 = 0; d < dims; d += 1) {
          let coord: i32 = (idx / strides[d]) % gridCountsPtr[d];
          let xd: f64 = loPtr[d] + (coord as f64) * dx[d];
          let diff: f64 = xd - targetCenterPtr[d];
          distSq += diff * diff;
        }
        let val: f64 = distSq - targetRadius * targetRadius;
        V0[idx] = val;
        V[idx] = val;
      }

      let t: f64 = 0.0;
      let steps: i32 = 0;
      while (t < tEnd - 1.0e-10 && steps < 2000) {
        steps += 1;
        let curDt: f64 = fmin(dt, tEnd - t);

        // Stage 1
        hjiEulerStep(V, e1, totalPts, dims, loPtr, dx, strides, gridCountsPtr, aMatPtr, bVecPtr, dVecPtr, uMin, uMax, wMin, wMax, curDt, pt, pAvg, dMin, dMax, alpha, dmSlot, dpSlot);
        for (let k: i32 = 0; k < totalPts; k += 1) v1[k] = fmin(V[k], e1[k]);

        // Stage 2
        hjiEulerStep(v1, e2, totalPts, dims, loPtr, dx, strides, gridCountsPtr, aMatPtr, bVecPtr, dVecPtr, uMin, uMax, wMin, wMax, curDt, pt, pAvg, dMin, dMax, alpha, dmSlot, dpSlot);
        for (let k: i32 = 0; k < totalPts; k += 1) v2[k] = fmin(V[k], 0.75 * V[k] + 0.25 * e2[k]);

        // Stage 3
        hjiEulerStep(v2, e3, totalPts, dims, loPtr, dx, strides, gridCountsPtr, aMatPtr, bVecPtr, dVecPtr, uMin, uMax, wMin, wMax, curDt, pt, pAvg, dMin, dMax, alpha, dmSlot, dpSlot);
        for (let k: i32 = 0; k < totalPts; k += 1) {
          V[k] = fmin(fmin(V[k], V0[k]), (1.0 / 3.0) * V[k] + (2.0 / 3.0) * e3[k]);
        }
        t += curDt;
      }

      let unsafePts: i32 = 0;
      for (let i: i32 = 0; i < totalPts; i += 1) {
        res.finalLevelSetPtr[i] = V[i];
        if (V[i] <= 0.0) unsafePts += 1;
      }
      res.unsafeVolumeFraction = (unsafePts as f64) / (totalPts as f64);

      if ((x0Ptr as usize) != 0) {
        let initIdx: i32 = 0;
        for (let d: i32 = 0; d < dims; d += 1) {
          let coord: i32 = roundF64((x0Ptr[d] - loPtr[d]) / dx[d]) as i32;
          if (coord < 0) coord = 0;
          if (coord >= gridCountsPtr[d]) coord = gridCountsPtr[d] - 1;
          initIdx += coord * strides[d];
        }
        res.isSafe = V[initIdx] > 0.0;
      } else {
        res.isSafe = unsafePts == 0;
      }
      return res;
    }
  }
}

@no_gc
fn hjiEulerStep(
  stageV: ptr<f64>,
  outV: ptr<f64>,
  totalPts: i32,
  dims: i32,
  loPtr: ptr<f64>,
  dxPtr: ptr<f64>,
  strides: ptr<i32>,
  counts: ptr<i32>,
  aMat: ptr<f64>,
  bVec: ptr<f64>,
  dVec: ptr<f64>,
  uMin: f64,
  uMax: f64,
  wMin: f64,
  wMax: f64,
  stepDt: f64,
  pt: ptr<f64>,
  pAvg: ptr<f64>,
  dMin: ptr<f64>,
  dMax: ptr<f64>,
  alpha: ptr<f64>,
  dmSlot: ptr<f64>,
  dpSlot: ptr<f64>,
): void {
  for (let idx: i32 = 0; idx < totalPts; idx += 1) {
    for (let d: i32 = 0; d < dims; d += 1) {
      let coord: i32 = (idx / strides[d]) % counts[d];
      pt[d] = loPtr[d] + (coord as f64) * dxPtr[d];
      hjiWeno5Derivatives(stageV, totalPts, idx, strides[d], dxPtr[d], counts[d], dmSlot, dpSlot);
      dMin[d] = dmSlot[0];
      dMax[d] = dpSlot[0];
      pAvg[d] = 0.5 * (dmSlot[0] + dpSlot[0]);
      alpha[d] = 0.0;
    }

    let minMaxHam: f64 = f64PosInf();
    for (let ui: i32 = 0; ui < 2; ui += 1) {
      let u: f64 = ui == 0 ? uMin : uMax;
      let maxW: f64 = f64NegInf();
      for (let wi: i32 = 0; wi < 2; wi += 1) {
        let w: f64 = wi == 0 ? wMin : wMax;
        let term: f64 = 0.0;
        for (let d: i32 = 0; d < dims; d += 1) {
          let fd: f64 = bVec[d] * u + dVec[d] * w;
          for (let j: i32 = 0; j < dims; j += 1) fd += aMat[d * dims + j] * pt[j];
          let afd: f64 = fabs(fd);
          if (afd > alpha[d]) alpha[d] = afd;
          term += pAvg[d] * fd;
        }
        if (term > maxW) maxW = term;
      }
      if (maxW < minMaxHam) minMaxHam = maxW;
    }

    let diss: f64 = 0.0;
    for (let d: i32 = 0; d < dims; d += 1) {
      diss += 0.5 * alpha[d] * (dMax[d] - dMin[d]);
    }
    let dVdt: f64 = -(minMaxHam - diss);
    outV[idx] = stageV[idx] - stepDt * dVdt;
  }
}

// ============================================================================
// 3. Stochastic Martingale Barrier Certificate Verifier (Kushner-Dynkin)
// ============================================================================

export struct StochasticBarrierResult {
  isCertifiedSafe: bool;
  verdict: BarrierVerdictKind;
  rigor: BarrierRigor;
  maxFailureProbability: f64;
  lambdaMinP: f64;
  lambdaMaxP: f64;
  generatorDriftMargin: f64;
  diffusionGeneratorUpper: f64;
  barrierMatrixPtr: ptr<f64>;
}

export struct StochasticBarrierSynthesizer {
  pool: ptr<ScratchPool>;

  export fn create(): ptr<StochasticBarrierSynthesizer> {
    let s: ptr<StochasticBarrierSynthesizer> = stdAlloc(sizeof(StochasticBarrierSynthesizer) as i32) as ptr<StochasticBarrierSynthesizer>;
    s.pool = scratchPoolNew(16384);
    return s;
  }

  // Rigorous finite-horizon Kushner-Dynkin supermartingale verification:
  //   dx = (A x + r(x)) dt + sigma(x) dW_t, ||r(x)|| <= remLip * ||x||, sigma*sigma^T <= SigmaMax.
  export fn verifyFiniteHorizon(
    self: ptr<StochasticBarrierSynthesizer>,
    n: i32,
    aPtr: ptr<f64>,
    sigmaMaxPtr: ptr<f64>,
    x0Ptr: ptr<f64>,
    ru: f64,
    horizon: f64,
    riskTolerance: f64,
    remLip: f64,
    optCandidatePPtr: ptr<f64>,
  ): ptr<StochasticBarrierResult> {
    let res: ptr<StochasticBarrierResult> = stdAlloc(sizeof(StochasticBarrierResult) as i32) as ptr<StochasticBarrierResult>;
    res.barrierMatrixPtr = stdAlloc(n * n * 8) as ptr<f64>;
    res.rigor = BarrierRigor.Rigorous;

    with (scratchScope(self.pool)) {
      let P: ptr<f64> = res.barrierMatrixPtr;
      if ((optCandidatePPtr as usize) != 0) {
        for (let i: i32 = 0; i < n * n; i += 1) P[i] = optCandidatePPtr[i];
      } else {
        let Qtarget: ptr<f64> = self.pool.allocF64(n * n);
        for (let i: i32 = 0; i < n * n; i += 1) Qtarget[i] = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          let diag: f64 = fmax(1.0e-3, 2.0 * fabs(aPtr[i * n + i]));
          Qtarget[i * n + i] = diag;
        }
        if (!solveLyapunovMatrix(aPtr, Qtarget, n, P)) {
          for (let i: i32 = 0; i < n * n; i += 1) P[i] = 0.0;
          for (let i: i32 = 0; i < n; i += 1) P[i * n + i] = 1.0;
        }
      }

      // Symmetrize P
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = i + 1; j < n; j += 1) {
          let avg: f64 = 0.5 * (P[i * n + j] + P[j * n + i]);
          P[i * n + j] = avg;
          P[j * n + i] = avg;
        }
      }

      // 1. Outward-rounded Gershgorin eigenvalue bounds on P
      let lambdaMinP: f64 = f64PosInf();
      let lambdaMaxP: f64 = f64NegInf();
      for (let i: i32 = 0; i < n; i += 1) {
        let offUp: f64 = 0.0;
        for (let j: i32 = 0; j < n; j += 1) {
          if (i != j) offUp = nextUp(offUp + fabs(P[i * n + j]));
        }
        let rowLo: f64 = nextDown(P[i * n + i] - offUp);
        let rowHi: f64 = nextUp(P[i * n + i] + offUp);
        if (rowLo < lambdaMinP) lambdaMinP = rowLo;
        if (rowHi > lambdaMaxP) lambdaMaxP = rowHi;
      }

      // 2. Dissipation matrix Q = -(A^T P + P A) with outward rounding
      let qLoMat: ptr<f64> = self.pool.allocF64(n * n);
      let qOffUp: ptr<f64> = self.pool.allocF64(n);
      for (let i: i32 = 0; i < n; i += 1) {
        qOffUp[i] = 0.0;
        for (let j: i32 = 0; j < n; j += 1) {
          let sumLo: f64 = 0.0;
          let sumHi: f64 = 0.0;
          for (let k: i32 = 0; k < n; k += 1) {
            let t1: f64 = aPtr[k * n + i] * P[k * n + j];
            let t2: f64 = P[i * n + k] * aPtr[k * n + j];
            sumLo = nextDown(sumLo + nextDown(t1) + nextDown(t2));
            sumHi = nextUp(sumHi + nextUp(t1) + nextUp(t2));
          }
          let qLo: f64 = nextDown(-sumHi);
          let qHi: f64 = nextUp(-sumLo);
          qLoMat[i * n + j] = qLo;
          if (i != j) {
            qOffUp[i] = nextUp(qOffUp[i] + fmax(fabs(qLo), fabs(qHi)));
          }
        }
      }

      let lambdaMinQ: f64 = f64PosInf();
      for (let i: i32 = 0; i < n; i += 1) {
        let rMin: f64 = nextDown(qLoMat[i * n + i] - qOffUp[i]);
        if (rMin < lambdaMinQ) lambdaMinQ = rMin;
      }

      let remLipClamped: f64 = remLip > 0.0 ? remLip : 0.0;
      let remPenaltyUp: f64 = nextUp(2.0 * nextUp(remLipClamped * fmax(0.0, lambdaMaxP)));
      let driftMargin: f64 = nextDown(lambdaMinQ - remPenaltyUp);

      // 3. Upper bound on c = tr(SigmaMax * P)
      let cUp: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          cUp = nextUp(cUp + nextUp(sigmaMaxPtr[i * n + j] * P[i * n + j]));
        }
      }
      let diffUpper: f64 = fmax(0.0, cUp);

      // 4. Upper bound on B(x0) = x0^T P x0
      let bx0Up: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        for (let j: i32 = 0; j < n; j += 1) {
          bx0Up = nextUp(bx0Up + nextUp(x0Ptr[i] * P[i * n + j] * x0Ptr[j]));
        }
      }
      bx0Up = fmax(0.0, bx0Up);

      res.lambdaMinP = lambdaMinP;
      res.lambdaMaxP = lambdaMaxP;
      res.generatorDriftMargin = driftMargin;
      res.diffusionGeneratorUpper = diffUpper;

      if (!(lambdaMinP > 0.0 && driftMargin >= 0.0 && ru > 0.0 && horizon >= 0.0)) {
        res.isCertifiedSafe = false;
        res.verdict = BarrierVerdictKind.Unknown;
        res.maxFailureProbability = 1.0;
        return res;
      }

      let numUp: f64 = nextUp(bx0Up + nextUp(diffUpper * horizon));
      let denLo: f64 = nextDown(lambdaMinP * nextDown(ru * ru));
      let pMax: f64 = denLo > 0.0 ? fmin(1.0, nextUp(numUp / denLo)) : 1.0;

      res.maxFailureProbability = pMax;
      res.isCertifiedSafe = pMax <= riskTolerance;
      res.verdict = res.isCertifiedSafe ? BarrierVerdictKind.Proven : BarrierVerdictKind.Unknown;
      return res;
    }
  }
}

// ============================================================================
// 4. Constrained Polynomial Zonotopes (CPZ) & Hybrid Flowpipes
// ============================================================================

@no_gc
fn cpzBinom(n: i32, k: i32): f64 {
  if (k < 0 || k > n) return 0.0;
  if (k == 0 || k == n) return 1.0;
  let kk: i32 = k < (n - k) ? k : (n - k);
  let res: f64 = 1.0;
  for (let i: i32 = 1; i <= kk; i += 1) {
    res = (res * ((n - kk + i) as f64)) / (i as f64);
  }
  return res;
}

@no_gc
fn cpzPowF64(b: f64, e: i32): f64 {
  if (e <= 0) return 1.0;
  let acc: f64 = 1.0;
  for (let i: i32 = 0; i < e; i += 1) acc *= b;
  return acc;
}

export struct ConstrainedPolyZonotope {
  pz: ptr<PolyZonotope>;
  // Linear inequality A * alpha <= b (numIneq x numFactors)
  numIneq: i32;
  ineqCap: i32;
  aPtr: ptr<f64>;
  bPtr: ptr<f64>;
  // Linear equality C * alpha == d (numEq x numFactors)
  numEq: i32;
  eqCap: i32;
  cMatPtr: ptr<f64>;
  dPtr: ptr<f64>;
  // State bounds (dim)
  hasStateBounds: bool;
  stLoPtr: ptr<f64>;
  stHiPtr: ptr<f64>;
  isEmptyFlag: bool;

  export fn fromPolyZonotope(pz: ptr<PolyZonotope>): ptr<ConstrainedPolyZonotope> {
    let cpz: ptr<ConstrainedPolyZonotope> = stdAlloc(sizeof(ConstrainedPolyZonotope) as i32) as ptr<ConstrainedPolyZonotope>;
    cpz.pz = pz;
    cpz.numIneq = 0; cpz.ineqCap = 16;
    let p: i32 = pz.numFactors > 0 ? pz.numFactors : 1;
    cpz.aPtr = stdAlloc(cpz.ineqCap * p * 8) as ptr<f64>;
    cpz.bPtr = stdAlloc(cpz.ineqCap * 8) as ptr<f64>;
    cpz.numEq = 0; cpz.eqCap = 16;
    cpz.cMatPtr = stdAlloc(cpz.eqCap * p * 8) as ptr<f64>;
    cpz.dPtr = stdAlloc(cpz.eqCap * 8) as ptr<f64>;
    cpz.hasStateBounds = false;
    cpz.stLoPtr = stdAlloc(pz.dim * 8) as ptr<f64>;
    cpz.stHiPtr = stdAlloc(pz.dim * 8) as ptr<f64>;
    cpz.isEmptyFlag = false;
    return cpz;
  }

  export fn fromBox(loPtr: ptr<f64>, hiPtr: ptr<f64>, dim: i32): ptr<ConstrainedPolyZonotope> {
    return ConstrainedPolyZonotope.fromPolyZonotope(PolyZonotope.fromBox(loPtr, hiPtr, dim));
  }

  export fn clone(self: ptr<ConstrainedPolyZonotope>): ptr<ConstrainedPolyZonotope> {
    let n: i32 = self.pz.dim;
    let p: i32 = self.pz.numFactors;
    let pz2: ptr<PolyZonotope> = PolyZonotope.create(n, p, self.pz.numDep, self.pz.numIndep);
    for (let i: i32 = 0; i < n; i += 1) pz2.cPtr[i] = self.pz.cPtr[i];
    for (let i: i32 = 0; i < self.pz.numDep * n; i += 1) pz2.gPtr[i] = self.pz.gPtr[i];
    for (let i: i32 = 0; i < self.pz.numIndep * n; i += 1) pz2.giPtr[i] = self.pz.giPtr[i];
    for (let i: i32 = 0; i < self.pz.numDep * p; i += 1) pz2.ePtr[i] = self.pz.ePtr[i];

    let out: ptr<ConstrainedPolyZonotope> = ConstrainedPolyZonotope.fromPolyZonotope(pz2);
    out.isEmptyFlag = self.isEmptyFlag;
    for (let r: i32 = 0; r < self.numIneq; r += 1) {
      out.addLinearIneq((self.aPtr as usize + ((r * p * 8) as usize)) as ptr<f64>, self.bPtr[r]);
    }
    for (let r: i32 = 0; r < self.numEq; r += 1) {
      out.addLinearEq((self.cMatPtr as usize + ((r * p * 8) as usize)) as ptr<f64>, self.dPtr[r]);
    }
    if (self.hasStateBounds) {
      out.hasStateBounds = true;
      for (let i: i32 = 0; i < n; i += 1) {
        out.stLoPtr[i] = self.stLoPtr[i];
        out.stHiPtr[i] = self.stHiPtr[i];
      }
    }
    return out;
  }

  export fn addLinearIneq(self: ptr<ConstrainedPolyZonotope>, rowPtr: ptr<f64>, rhs: f64): void {
    let p: i32 = self.pz.numFactors;
    if (self.numIneq >= self.ineqCap) {
      let nc: i32 = self.ineqCap * 2;
      let na: ptr<f64> = stdAlloc(nc * p * 8) as ptr<f64>;
      let nb: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.numIneq * p; i += 1) na[i] = self.aPtr[i];
      for (let i: i32 = 0; i < self.numIneq; i += 1) nb[i] = self.bPtr[i];
      self.aPtr = na; self.bPtr = nb; self.ineqCap = nc;
    }
    let off: i32 = self.numIneq * p;
    for (let j: i32 = 0; j < p; j += 1) self.aPtr[off + j] = rowPtr[j];
    self.bPtr[self.numIneq] = rhs;
    self.numIneq += 1;
  }

  export fn addLinearEq(self: ptr<ConstrainedPolyZonotope>, rowPtr: ptr<f64>, rhs: f64): void {
    let p: i32 = self.pz.numFactors;
    if (self.numEq >= self.eqCap) {
      let nc: i32 = self.eqCap * 2;
      let ncm: ptr<f64> = stdAlloc(nc * p * 8) as ptr<f64>;
      let nd: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.numEq * p; i += 1) ncm[i] = self.cMatPtr[i];
      for (let i: i32 = 0; i < self.numEq; i += 1) nd[i] = self.dPtr[i];
      self.cMatPtr = ncm; self.dPtr = nd; self.eqCap = nc;
    }
    let off: i32 = self.numEq * p;
    for (let j: i32 = 0; j < p; j += 1) self.cMatPtr[off + j] = rowPtr[j];
    self.dPtr[self.numEq] = rhs;
    self.numEq += 1;
  }

  export fn linearMap(self: ptr<ConstrainedPolyZonotope>, matPtr: ptr<f64>, outDim: i32, offsetPtr: ptr<f64>): ptr<ConstrainedPolyZonotope> {
    let mappedPz: ptr<PolyZonotope> = self.pz.linearMap(matPtr, outDim, offsetPtr);
    let out: ptr<ConstrainedPolyZonotope> = ConstrainedPolyZonotope.fromPolyZonotope(mappedPz);
    out.isEmptyFlag = self.isEmptyFlag;
    let p: i32 = self.pz.numFactors;
    for (let r: i32 = 0; r < self.numIneq; r += 1) {
      out.addLinearIneq((self.aPtr as usize + ((r * p * 8) as usize)) as ptr<f64>, self.bPtr[r]);
    }
    for (let r: i32 = 0; r < self.numEq; r += 1) {
      out.addLinearEq((self.cMatPtr as usize + ((r * p * 8) as usize)) as ptr<f64>, self.dPtr[r]);
    }
    return out;
  }

  // Exact factor-domain reparameterization alpha_k = mid + rad * alpha'_k for [lo, hi] subset [-1, 1]
  export fn reparameterizeFactor(self: ptr<ConstrainedPolyZonotope>, factorIdx: i32, lo: f64, hi: f64): ptr<ConstrainedPolyZonotope> {
    if (self.isEmptyFlag || lo > hi + 1.0e-10) {
      let em: ptr<ConstrainedPolyZonotope> = self.clone();
      em.isEmptyFlag = true;
      return em;
    }
    let clo: f64 = fmax(-1.0, fmin(1.0, lo));
    let chi: f64 = fmax(clo, fmin(1.0, hi));
    let mid: f64 = 0.5 * (clo + chi);
    let rad: f64 = 0.5 * (chi - clo);
    let n: i32 = self.pz.dim;
    let p: i32 = self.pz.numFactors;

    let maxNewDep: i32 = self.pz.numDep * 6 + 8;
    let npz: ptr<PolyZonotope> = PolyZonotope.create(n, p, maxNewDep, self.pz.numIndep);
    for (let i: i32 = 0; i < n; i += 1) npz.cPtr[i] = self.pz.cPtr[i];
    for (let i: i32 = 0; i < self.pz.numIndep * n; i += 1) npz.giPtr[i] = self.pz.giPtr[i];

    let outDep: i32 = 0;
    for (let col: i32 = 0; col < self.pz.numDep; col += 1) {
      let deg: i32 = self.pz.ePtr[col * p + factorIdx];
      if (deg == 0) {
        if (outDep < maxNewDep) {
          for (let i: i32 = 0; i < n; i += 1) npz.gPtr[outDep * n + i] = self.pz.gPtr[col * n + i];
          for (let f: i32 = 0; f < p; f += 1) npz.ePtr[outDep * p + f] = self.pz.ePtr[col * p + f];
          outDep += 1;
        }
      } else {
        for (let t: i32 = 0; t <= deg; t += 1) {
          let coeff: f64 = cpzBinom(deg, t) * cpzPowF64(mid, deg - t) * cpzPowF64(rad, t);
          if (fabs(coeff) <= 1.0e-15) continue;
          let allZero: bool = t == 0;
          if (allZero) {
            for (let f: i32 = 0; f < p; f += 1) {
              if (f != factorIdx && self.pz.ePtr[col * p + f] != 0) { allZero = false; break; }
            }
          }
          if (allZero) {
            for (let i: i32 = 0; i < n; i += 1) npz.cPtr[i] = npz.cPtr[i] + coeff * self.pz.gPtr[col * n + i];
          } else if (outDep < maxNewDep) {
            for (let i: i32 = 0; i < n; i += 1) npz.gPtr[outDep * n + i] = coeff * self.pz.gPtr[col * n + i];
            for (let f: i32 = 0; f < p; f += 1) npz.ePtr[outDep * p + f] = self.pz.ePtr[col * p + f];
            npz.ePtr[outDep * p + factorIdx] = t;
            outDep += 1;
          }
        }
      }
    }
    npz.numDep = outDep;

    let out: ptr<ConstrainedPolyZonotope> = ConstrainedPolyZonotope.fromPolyZonotope(npz);
    let mark: usize = stdArenaMark();
    let rowBuf: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    for (let r: i32 = 0; r < self.numIneq; r += 1) {
      for (let f: i32 = 0; f < p; f += 1) rowBuf[f] = self.aPtr[r * p + f];
      let cf: f64 = rowBuf[factorIdx];
      rowBuf[factorIdx] = cf * rad;
      out.addLinearIneq(rowBuf, self.bPtr[r] - cf * mid);
    }
    for (let r: i32 = 0; r < self.numEq; r += 1) {
      for (let f: i32 = 0; f < p; f += 1) rowBuf[f] = self.cMatPtr[r * p + f];
      let cf: f64 = rowBuf[factorIdx];
      rowBuf[factorIdx] = cf * rad;
      out.addLinearEq(rowBuf, self.dPtr[r] - cf * mid);
    }
    stdArenaReset(mark);
    if (self.hasStateBounds) {
      out.hasStateBounds = true;
      for (let i: i32 = 0; i < n; i += 1) {
        out.stLoPtr[i] = self.stLoPtr[i];
        out.stHiPtr[i] = self.stHiPtr[i];
      }
    }
    return out;
  }

  // Factor-bound tightening via interval constraint propagation over linear rows A*alpha <= b, C*alpha == d
  export fn tightenFactorBounds(self: ptr<ConstrainedPolyZonotope>, outLoPtr: ptr<f64>, outHiPtr: ptr<f64>): bool {
    if (self.isEmptyFlag) return false;
    let p: i32 = self.pz.numFactors;
    for (let k: i32 = 0; k < p; k += 1) {
      outLoPtr[k] = -1.0;
      outHiPtr[k] = 1.0;
    }

    for (let iter: i32 = 0; iter < 8; iter += 1) {
      let changed: bool = false;
      // Inequality rows A * alpha <= b
      for (let r: i32 = 0; r < self.numIneq; r += 1) {
        let rOff: i32 = r * p;
        let rhs: f64 = self.bPtr[r];
        let minAll: f64 = 0.0;
        for (let j: i32 = 0; j < p; j += 1) {
          let c: f64 = self.aPtr[rOff + j];
          minAll += c >= 0.0 ? c * outLoPtr[j] : c * outHiPtr[j];
        }
        if (minAll > rhs + 1.0e-9) return false;

        for (let k: i32 = 0; k < p; k += 1) {
          let ak: f64 = self.aPtr[rOff + k];
          if (fabs(ak) <= 1.0e-12) continue;
          let minRest: f64 = minAll - (ak >= 0.0 ? ak * outLoPtr[k] : ak * outHiPtr[k]);
          let bound: f64 = (rhs - minRest) / ak;
          if (ak > 0.0 && bound < outHiPtr[k]) {
            outHiPtr[k] = fmin(1.0, bound);
            changed = true;
          } else if (ak < 0.0 && bound > outLoPtr[k]) {
            outLoPtr[k] = fmax(-1.0, bound);
            changed = true;
          }
          if (outLoPtr[k] > outHiPtr[k] + 1.0e-9) return false;
          if (outLoPtr[k] > outHiPtr[k]) {
            let m: f64 = 0.5 * (outLoPtr[k] + outHiPtr[k]);
            outLoPtr[k] = m; outHiPtr[k] = m;
          }
        }
      }

      // Equality rows C * alpha == d
      for (let r: i32 = 0; r < self.numEq; r += 1) {
        let rOff: i32 = r * p;
        let rhs: f64 = self.dPtr[r];
        let minAll: f64 = 0.0;
        let maxAll: f64 = 0.0;
        for (let j: i32 = 0; j < p; j += 1) {
          let c: f64 = self.cMatPtr[rOff + j];
          if (c >= 0.0) { minAll += c * outLoPtr[j]; maxAll += c * outHiPtr[j]; }
          else { minAll += c * outHiPtr[j]; maxAll += c * outLoPtr[j]; }
        }
        if (minAll > rhs + 1.0e-9 || maxAll < rhs - 1.0e-9) return false;

        for (let k: i32 = 0; k < p; k += 1) {
          let ck: f64 = self.cMatPtr[rOff + k];
          if (fabs(ck) <= 1.0e-12) continue;
          let minRest: f64 = minAll - (ck >= 0.0 ? ck * outLoPtr[k] : ck * outHiPtr[k]);
          let maxRest: f64 = maxAll - (ck >= 0.0 ? ck * outHiPtr[k] : ck * outLoPtr[k]);
          let b1: f64 = (rhs - minRest) / ck;
          let b2: f64 = (rhs - maxRest) / ck;
          let nLo: f64 = fmin(b1, b2);
          let nHi: f64 = fmax(b1, b2);
          if (nLo > outLoPtr[k]) { outLoPtr[k] = fmax(-1.0, nLo); changed = true; }
          if (nHi < outHiPtr[k]) { outHiPtr[k] = fmin(1.0, nHi); changed = true; }
          if (outLoPtr[k] > outHiPtr[k] + 1.0e-9) return false;
          if (outLoPtr[k] > outHiPtr[k]) {
            let m: f64 = 0.5 * (outLoPtr[k] + outHiPtr[k]);
            outLoPtr[k] = m; outHiPtr[k] = m;
          }
        }
      }
      if (!changed) break;
    }
    return true;
  }

  export fn intersectHalfspace(self: ptr<ConstrainedPolyZonotope>, hPtr: ptr<f64>, gamma: f64): ptr<ConstrainedPolyZonotope> {
    let out: ptr<ConstrainedPolyZonotope> = self.clone();
    if (out.isEmptyFlag) return out;
    let n: i32 = out.pz.dim;
    let p: i32 = out.pz.numFactors;

    let mark: usize = stdArenaMark();
    let linRow: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    for (let f: i32 = 0; f < p; f += 1) linRow[f] = 0.0;

    let c0: f64 = -gamma;
    for (let i: i32 = 0; i < n; i += 1) c0 += hPtr[i] * out.pz.cPtr[i];
    let nlLo: f64 = 0.0;

    for (let col: i32 = 0; col < out.pz.numDep; col += 1) {
      let proj: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) proj += hPtr[i] * out.pz.gPtr[col * n + i];
      if (fabs(proj) <= 1.0e-15) continue;
      let linIdx: i32 = -1;
      let isLin: bool = true;
      for (let f: i32 = 0; f < p; f += 1) {
        let e: i32 = out.pz.ePtr[col * p + f];
        if (e == 0) continue;
        if (e != 1 || linIdx != -1) { isLin = false; break; }
        linIdx = f;
      }
      if (isLin && linIdx >= 0) {
        linRow[linIdx] = linRow[linIdx] + proj;
      } else {
        nlLo -= fabs(proj);
      }
    }
    for (let col: i32 = 0; col < out.pz.numIndep; col += 1) {
      let proj: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) proj += hPtr[i] * out.pz.giPtr[col * n + i];
      nlLo -= fabs(proj);
    }

    out.addLinearIneq(linRow, -(c0 + nlLo));
    stdArenaReset(mark);
    return out;
  }

  export fn intersectHyperplane(self: ptr<ConstrainedPolyZonotope>, hPtr: ptr<f64>, gamma: f64): ptr<ConstrainedPolyZonotope> {
    let out: ptr<ConstrainedPolyZonotope> = self.clone();
    if (out.isEmptyFlag) return out;
    let n: i32 = out.pz.dim;
    let p: i32 = out.pz.numFactors;
    let mark: usize = stdArenaMark();
    let linRow: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    for (let f: i32 = 0; f < p; f += 1) linRow[f] = 0.0;
    let c0: f64 = -gamma;
    for (let i: i32 = 0; i < n; i += 1) c0 += hPtr[i] * out.pz.cPtr[i];
    let hasNl: bool = false;
    let nlLo: f64 = 0.0;
    let nlHi: f64 = 0.0;
    for (let col: i32 = 0; col < out.pz.numDep; col += 1) {
      let proj: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) proj += hPtr[i] * out.pz.gPtr[col * n + i];
      if (fabs(proj) <= 1.0e-15) continue;
      let linIdx: i32 = -1;
      let isLin: bool = true;
      for (let f: i32 = 0; f < p; f += 1) {
        let e: i32 = out.pz.ePtr[col * p + f];
        if (e == 0) continue;
        if (e != 1 || linIdx != -1) { isLin = false; break; }
        linIdx = f;
      }
      if (isLin && linIdx >= 0) linRow[linIdx] = linRow[linIdx] + proj;
      else { hasNl = true; nlLo -= fabs(proj); nlHi += fabs(proj); }
    }
    if (!hasNl) {
      out.addLinearEq(linRow, -c0);
    } else {
      out.addLinearIneq(linRow, -(c0 + nlLo));
      for (let f: i32 = 0; f < p; f += 1) linRow[f] = -linRow[f];
      out.addLinearIneq(linRow, c0 + nlHi);
    }
    stdArenaReset(mark);
    return out;
  }

  export fn shrinkWrap(self: ptr<ConstrainedPolyZonotope>): ptr<ConstrainedPolyZonotope> {
    if (self.isEmptyFlag) return self.clone();
    let p: i32 = self.pz.numFactors;
    let fLo: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    let fHi: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    if (!self.tightenFactorBounds(fLo, fHi)) {
      let em: ptr<ConstrainedPolyZonotope> = self.clone();
      em.isEmptyFlag = true;
      return em;
    }
    let cur: ptr<ConstrainedPolyZonotope> = self.clone();
    for (let k: i32 = 0; k < p; k += 1) {
      if (fLo[k] > -1.0 + 1.0e-12 || fHi[k] < 1.0 - 1.0e-12) {
        cur = cur.reparameterizeFactor(k, fLo[k], fHi[k]);
      }
    }
    return cur;
  }

  export fn toIntervalBox(self: ptr<ConstrainedPolyZonotope>, outLoPtr: ptr<f64>, outHiPtr: ptr<f64>): bool {
    let n: i32 = self.pz.dim;
    if (self.isEmptyFlag) return false;
    let p: i32 = self.pz.numFactors;
    let mark: usize = stdArenaMark();
    let fLo: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    let fHi: ptr<f64> = stdAlloc(p * 8) as ptr<f64>;
    if (!self.tightenFactorBounds(fLo, fHi)) {
      stdArenaReset(mark);
      return false;
    }

    // Evaluate over tightened factor intervals
    for (let i: i32 = 0; i < n; i += 1) {
      outLoPtr[i] = self.pz.cPtr[i];
      outHiPtr[i] = self.pz.cPtr[i];
    }
    for (let col: i32 = 0; col < self.pz.numDep; col += 1) {
      let monIv: Interval = Interval.fromPoint(1.0);
      for (let f: i32 = 0; f < p; f += 1) {
        let e: i32 = self.pz.ePtr[col * p + f];
        if (e > 0) monIv = monIv.mul(Interval.fromBounds(fLo[f], fHi[f]).powInt(e));
      }
      for (let i: i32 = 0; i < n; i += 1) {
        let termIv: Interval = monIv.mul(Interval.fromPoint(self.pz.gPtr[col * n + i]));
        outLoPtr[i] = outLoPtr[i] + termIv.lo;
        outHiPtr[i] = outHiPtr[i] + termIv.hi;
      }
    }
    for (let col: i32 = 0; col < self.pz.numIndep; col += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        let av: f64 = fabs(self.pz.giPtr[col * n + i]);
        outLoPtr[i] = outLoPtr[i] - av;
        outHiPtr[i] = outHiPtr[i] + av;
      }
    }
    if (self.hasStateBounds) {
      for (let i: i32 = 0; i < n; i += 1) {
        outLoPtr[i] = fmax(outLoPtr[i], self.stLoPtr[i]);
        outHiPtr[i] = fmin(outHiPtr[i], self.stHiPtr[i]);
        if (outLoPtr[i] > outHiPtr[i] + 1.0e-10) {
          stdArenaReset(mark);
          return false;
        }
      }
    }
    stdArenaReset(mark);
    return true;
  }
}

// ============================================================================
// 5. Hybrid Flowpipe Solver & Interval Newton Guard Refinement
// ============================================================================

@no_gc
export fn intervalNewtonRefinePolyGuard(
  coeffsPtr: ptr<f64>,
  deg: i32,
  initIv: Interval,
  maxIter: i32,
  tol: f64,
): Interval {
  let cur: Interval = initIv;
  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    if (cur.width() <= tol) break;
    let mid: f64 = cur.mid();

    // Evaluate g(mid) and g'(cur)
    let gMid: f64 = 0.0;
    let i: i32 = deg;
    while (i >= 0) { gMid = gMid * mid + coeffsPtr[i]; i -= 1; }

    let dCur: Interval = Interval.fromPoint(0.0);
    let j: i32 = deg;
    while (j >= 1) {
      dCur = dCur.mul(cur).add(Interval.fromPoint((j as f64) * coeffsPtr[j]));
      j -= 1;
    }

    if (dCur.lo <= 0.0 && dCur.hi >= 0.0) {
      let left: Interval = Interval.fromBounds(cur.lo, mid);
      let right: Interval = Interval.fromBounds(mid, cur.hi);
      let gL: Interval = Interval.fromPoint(0.0);
      let gR: Interval = Interval.fromPoint(0.0);
      let k: i32 = deg;
      while (k >= 0) {
        let ck: Interval = Interval.fromPoint(coeffsPtr[k]);
        gL = gL.mul(left).add(ck);
        gR = gR.mul(right).add(ck);
        k -= 1;
      }
      let lHas: bool = gL.lo <= 0.0 && gL.hi >= 0.0;
      let rHas: bool = gR.lo <= 0.0 && gR.hi >= 0.0;
      if (lHas && !rHas) cur = left;
      else if (!lHas && rHas) cur = right;
      else break;
      continue;
    }

    let quot: Interval = Interval.fromPoint(gMid).div(dCur);
    let nIv: Interval = Interval.fromPoint(mid).sub(quot);
    let inter: Interval = cur.intersect(nIv);
    if (inter.isEmpty()) break;
    cur = inter;
  }
  return cur;
}

// Matrix exponential exp(A * dt) via scaling & squaring Pade/Taylor (order 8)
@no_gc
export fn computeMatrixExpTaylor(aPtr: ptr<f64>, n: i32, dt: f64, outExpPtr: ptr<f64>): void {
  let mark: usize = stdArenaMark();
  let scaled: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let term: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let nextT: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) {
    scaled[i] = aPtr[i] * dt;
    outExpPtr[i] = 0.0;
    term[i] = 0.0;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    outExpPtr[i * n + i] = 1.0;
    term[i * n + i] = 1.0;
  }
  for (let k: i32 = 1; k <= 10; k += 1) {
    let invK: f64 = 1.0 / (k as f64);
    for (let r: i32 = 0; r < n; r += 1) {
      for (let c: i32 = 0; c < n; c += 1) {
        let s: f64 = 0.0;
        for (let m: i32 = 0; m < n; m += 1) s += term[r * n + m] * scaled[m * n + c];
        nextT[r * n + c] = s * invK;
      }
    }
    for (let i: i32 = 0; i < n * n; i += 1) {
      term[i] = nextT[i];
      outExpPtr[i] = outExpPtr[i] + term[i];
    }
  }
  stdArenaReset(mark);
}

export struct HybridFlowpipeResult {
  totalSteps: i32;
  jumpCount: i32;
  finalMode: ModeId;
  finalTime: f64;
  finalLoPtr: ptr<f64>;
  finalHiPtr: ptr<f64>;
  finalNominalPtr: ptr<f64>;
}

// Multi-mode linear/affine hybrid automaton with linear guards h^T x <= gamma and affine resets R x + rOff.
export struct HybridAutomaton {
  dim: i32;
  modeCount: i32;
  modeCap: i32;
  modeAPtr: ptr<f64>; // modeCap * dim * dim

  transCount: i32;
  transCap: i32;
  trSrcPtr: ptr<i32>;
  trDstPtr: ptr<i32>;
  trGuardHPtr: ptr<f64>;     // transCap * dim
  trGuardGammaPtr: ptr<f64>; // transCap
  trResetMatPtr: ptr<f64>;   // transCap * dim * dim
  trResetOffPtr: ptr<f64>;   // transCap * dim

  export fn create(dim: i32): ptr<HybridAutomaton> {
    let n: i32 = dim > 0 ? dim : 1;
    let h: ptr<HybridAutomaton> = stdAlloc(sizeof(HybridAutomaton) as i32) as ptr<HybridAutomaton>;
    h.dim = n;
    h.modeCount = 0; h.modeCap = 16;
    h.modeAPtr = stdAlloc(h.modeCap * n * n * 8) as ptr<f64>;
    h.transCount = 0; h.transCap = 32;
    h.trSrcPtr = stdAlloc(h.transCap * 4) as ptr<i32>;
    h.trDstPtr = stdAlloc(h.transCap * 4) as ptr<i32>;
    h.trGuardHPtr = stdAlloc(h.transCap * n * 8) as ptr<f64>;
    h.trGuardGammaPtr = stdAlloc(h.transCap * 8) as ptr<f64>;
    h.trResetMatPtr = stdAlloc(h.transCap * n * n * 8) as ptr<f64>;
    h.trResetOffPtr = stdAlloc(h.transCap * n * 8) as ptr<f64>;
    return h;
  }

  export fn addMode(self: ptr<HybridAutomaton>, aMatPtr: ptr<f64>): ModeId {
    let id: i32 = self.modeCount;
    if (id >= self.modeCap) return -1 as ModeId;
    let n2: i32 = self.dim * self.dim;
    for (let i: i32 = 0; i < n2; i += 1) self.modeAPtr[id * n2 + i] = aMatPtr[i];
    self.modeCount += 1;
    return id as ModeId;
  }

  export fn addTransition(
    self: ptr<HybridAutomaton>,
    src: ModeId,
    dst: ModeId,
    guardHPtr: ptr<f64>,
    guardGamma: f64,
    resetMatPtr: ptr<f64>,
    resetOffPtr: ptr<f64>,
  ): i32 {
    let id: i32 = self.transCount;
    if (id >= self.transCap) return -1;
    let n: i32 = self.dim;
    let n2: i32 = n * n;
    self.trSrcPtr[id] = src as i32;
    self.trDstPtr[id] = dst as i32;
    for (let i: i32 = 0; i < n; i += 1) self.trGuardHPtr[id * n + i] = guardHPtr[i];
    self.trGuardGammaPtr[id] = guardGamma;
    for (let i: i32 = 0; i < n2; i += 1) self.trResetMatPtr[id * n2 + i] = resetMatPtr[i];
    for (let i: i32 = 0; i < n; i += 1) self.trResetOffPtr[id * n + i] = resetOffPtr[i];
    self.transCount += 1;
    return id;
  }

  export fn solveCpz(
    self: ptr<HybridAutomaton>,
    initMode: ModeId,
    initLoPtr: ptr<f64>,
    initHiPtr: ptr<f64>,
    tEnd: f64,
    dt: f64,
    maxJumps: i32,
  ): ptr<HybridFlowpipeResult> {
    let n: i32 = self.dim;
    let n2: i32 = n * n;
    let res: ptr<HybridFlowpipeResult> = stdAlloc(sizeof(HybridFlowpipeResult) as i32) as ptr<HybridFlowpipeResult>;
    res.finalLoPtr = stdAlloc(n * 8) as ptr<f64>;
    res.finalHiPtr = stdAlloc(n * 8) as ptr<f64>;
    res.finalNominalPtr = stdAlloc(n * 8) as ptr<f64>;
    res.totalSteps = 0;
    res.jumpCount = 0;

    let cpz: ptr<ConstrainedPolyZonotope> = ConstrainedPolyZonotope.fromBox(initLoPtr, initHiPtr, n);
    let curMode: i32 = initMode as i32;
    let t: f64 = 0.0;

    let mark: usize = stdArenaMark();
    let expM: ptr<f64> = stdAlloc(n2 * 8) as ptr<f64>;
    let boxLo: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
    let boxHi: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

    while (t < tEnd - 1.0e-12 && res.totalSteps < 1000) {
      let curDt: f64 = fmin(dt, tEnd - t);
      computeMatrixExpTaylor((self.modeAPtr as usize + ((curMode * n2 * 8) as usize)) as ptr<f64>, n, curDt, expM);
      cpz = cpz.linearMap(expM, n, 0 as ptr<f64>);
      t += curDt;
      res.totalSteps += 1;

      if (res.jumpCount < maxJumps) {
        for (let ti: i32 = 0; ti < self.transCount; ti += 1) {
          if (self.trSrcPtr[ti] != curMode) continue;
          let gH: ptr<f64> = (self.trGuardHPtr as usize + ((ti * n * 8) as usize)) as ptr<f64>;
          let sliced: ptr<ConstrainedPolyZonotope> = cpz.intersectHalfspace(gH, self.trGuardGammaPtr[ti]);
          if (sliced.toIntervalBox(boxLo, boxHi)) {
            let rMat: ptr<f64> = (self.trResetMatPtr as usize + ((ti * n2 * 8) as usize)) as ptr<f64>;
            let rOff: ptr<f64> = (self.trResetOffPtr as usize + ((ti * n * 8) as usize)) as ptr<f64>;
            cpz = sliced.linearMap(rMat, n, rOff);
            curMode = self.trDstPtr[ti];
            res.jumpCount += 1;
            break;
          }
        }
      }
    }

    cpz.toIntervalBox(res.finalLoPtr, res.finalHiPtr);
    for (let i: i32 = 0; i < n; i += 1) {
      res.finalNominalPtr[i] = 0.5 * (res.finalLoPtr[i] + res.finalHiPtr[i]);
    }
    res.finalMode = curMode as ModeId;
    res.finalTime = t;
    stdArenaReset(mark);
    return res;
  }
}

// ============================================================================
// 6. Delay Differential Equation (DDE) Flowpipe Solver (Method of Steps)
// ============================================================================

export struct DdeFlowpipeResult {
  totalSteps: i32;
  numStates: i32;
  timesPtr: ptr<f64>;
  loPtr: ptr<f64>;      // totalSteps * numStates
  hiPtr: ptr<f64>;      // totalSteps * numStates
  nominalPtr: ptr<f64>; // totalSteps * numStates
}

export struct DdeFlowpipeSolver {
  // Linear/affine DDE: dx/dt = A0 * x(t) + A1 * x(t - tau) + bias
  export fn solveLinear(
    numStates: i32,
    delay: f64,
    a0Ptr: ptr<f64>,
    a1Ptr: ptr<f64>,
    biasPtr: ptr<f64>,
    histLoPtr: ptr<f64>,
    histHiPtr: ptr<f64>,
    histNomPtr: ptr<f64>,
    t0: f64,
    tEnd: f64,
    dt: f64,
  ): ptr<DdeFlowpipeResult> {
    let maxSteps: i32 = 1002;
    let res: ptr<DdeFlowpipeResult> = stdAlloc(sizeof(DdeFlowpipeResult) as i32) as ptr<DdeFlowpipeResult>;
    res.numStates = numStates;
    res.timesPtr = stdAlloc(maxSteps * 8) as ptr<f64>;
    res.loPtr = stdAlloc(maxSteps * numStates * 8) as ptr<f64>;
    res.hiPtr = stdAlloc(maxSteps * numStates * 8) as ptr<f64>;
    res.nominalPtr = stdAlloc(maxSteps * numStates * 8) as ptr<f64>;

    res.timesPtr[0] = t0;
    for (let i: i32 = 0; i < numStates; i += 1) {
      res.loPtr[i] = histLoPtr[i];
      res.hiPtr[i] = histHiPtr[i];
      res.nominalPtr[i] = histNomPtr[i];
    }

    let stepCount: i32 = 1;
    let curT: f64 = t0;
    let mark: usize = stdArenaMark();
    let delLo: ptr<f64> = stdAlloc(numStates * 8) as ptr<f64>;
    let delHi: ptr<f64> = stdAlloc(numStates * 8) as ptr<f64>;
    let delNom: ptr<f64> = stdAlloc(numStates * 8) as ptr<f64>;

    while (curT < tEnd - 1.0e-12 && stepCount < 1000) {
      let curDt: f64 = fmin(dt, tEnd - curT);
      let tDelayed: f64 = curT - delay;
      if (tDelayed <= t0) {
        for (let i: i32 = 0; i < numStates; i += 1) {
          delLo[i] = histLoPtr[i];
          delHi[i] = histHiPtr[i];
          delNom[i] = histNomPtr[i];
        }
      } else {
        let hIdx: i32 = 0;
        for (let k: i32 = stepCount - 1; k >= 0; k -= 1) {
          if (res.timesPtr[k] <= tDelayed) { hIdx = k; break; }
        }
        for (let i: i32 = 0; i < numStates; i += 1) {
          delLo[i] = res.loPtr[hIdx * numStates + i];
          delHi[i] = res.hiPtr[hIdx * numStates + i];
          delNom[i] = res.nominalPtr[hIdx * numStates + i];
        }
      }

      let prevOff: i32 = (stepCount - 1) * numStates;
      let nextOff: i32 = stepCount * numStates;
      for (let i: i32 = 0; i < numStates; i += 1) {
        let fNom: f64 = (biasPtr as usize) != 0 ? biasPtr[i] : 0.0;
        let fIv: Interval = Interval.fromPoint(fNom);
        for (let j: i32 = 0; j < numStates; j += 1) {
          let c0: f64 = a0Ptr[i * numStates + j];
          let c1: f64 = a1Ptr[i * numStates + j];
          fNom += c0 * res.nominalPtr[prevOff + j] + c1 * delNom[j];
          let xjIv: Interval = Interval.fromBounds(res.loPtr[prevOff + j], res.hiPtr[prevOff + j]);
          let djIv: Interval = Interval.fromBounds(delLo[j], delHi[j]);
          fIv = fIv.add(xjIv.mul(Interval.fromPoint(c0))).add(djIv.mul(Interval.fromPoint(c1)));
        }
        res.nominalPtr[nextOff + i] = res.nominalPtr[prevOff + i] + curDt * fNom;
        let nextIv: Interval = Interval.fromBounds(res.loPtr[prevOff + i], res.hiPtr[prevOff + i]).add(fIv.mul(Interval.fromPoint(curDt)));
        res.loPtr[nextOff + i] = nextIv.lo;
        res.hiPtr[nextOff + i] = nextIv.hi;
      }

      curT += curDt;
      res.timesPtr[stepCount] = curT;
      stepCount += 1;
    }

    res.totalSteps = stepCount;
    stdArenaReset(mark);
    return res;
  }
}

// ============================================================================
// 7. Structural & Local Parameter Identifiability Analysis (RK4 + Jacobi SVD)
// ============================================================================

export struct IdentifiabilityResult {
  isStructurallyIdentifiable: bool;
  numericalRank: i32;
  numParameters: i32;
  singularValuesPtr: ptr<f64>;
  conditionNumber: f64;
  collinearityIndex: f64;
  sensNormPtr: ptr<f64>;
  identifiableMaskPtr: ptr<u8>;
}

// Linear-parameterized ODE rollout dx/dt = f(x, p) with output y = C * x:
// For general linear ODE dx/dt = sum_k p_k * A_k x + b(p):
// We support parameter-modulated linear systems: A(p) = A_base + sum_{k} p_k * A_k, y = C * x.
@no_gc
fn rk4LinearParamRollout(
  numStates: i32,
  numOut: i32,
  numParams: i32,
  aBasePtr: ptr<f64>,   // n x n
  aSensPtr: ptr<f64>,   // numParams * n * n
  cOutPtr: ptr<f64>,    // numOut * n
  x0Ptr: ptr<f64>,
  pPtr: ptr<f64>,
  tEnd: f64,
  numSamples: i32,
  outTracePtr: ptr<f64>,
  workPtr: ptr<f64>,
): void {
  let dt: f64 = tEnd / (numSamples > 0 ? (numSamples as f64) : 1.0);
  let x: ptr<f64> = workPtr;
  let k1: ptr<f64> = (workPtr as usize + ((numStates * 8) as usize)) as ptr<f64>;
  let k2: ptr<f64> = (workPtr as usize + ((numStates * 16) as usize)) as ptr<f64>;
  let k3: ptr<f64> = (workPtr as usize + ((numStates * 24) as usize)) as ptr<f64>;
  let k4: ptr<f64> = (workPtr as usize + ((numStates * 32) as usize)) as ptr<f64>;
  let tmp: ptr<f64> = (workPtr as usize + ((numStates * 40) as usize)) as ptr<f64>;
  let Aeff: ptr<f64> = (workPtr as usize + ((numStates * 48) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < numStates * numStates; i += 1) {
    let v: f64 = (aBasePtr as usize) != 0 ? aBasePtr[i] : 0.0;
    for (let pk: i32 = 0; pk < numParams; pk += 1) {
      v += pPtr[pk] * aSensPtr[pk * numStates * numStates + i];
    }
    Aeff[i] = v;
  }

  for (let i: i32 = 0; i < numStates; i += 1) x[i] = x0Ptr[i];
  for (let j: i32 = 0; j < numOut; j += 1) {
    let s: f64 = 0.0;
    for (let i: i32 = 0; i < numStates; i += 1) s += cOutPtr[j * numStates + i] * x[i];
    outTracePtr[j] = s;
  }

  for (let step: i32 = 0; step < numSamples; step += 1) {
    for (let i: i32 = 0; i < numStates; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < numStates; j += 1) s += Aeff[i * numStates + j] * x[j];
      k1[i] = s;
      tmp[i] = x[i] + 0.5 * dt * k1[i];
    }
    for (let i: i32 = 0; i < numStates; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < numStates; j += 1) s += Aeff[i * numStates + j] * tmp[j];
      k2[i] = s;
    }
    for (let i: i32 = 0; i < numStates; i += 1) tmp[i] = x[i] + 0.5 * dt * k2[i];
    for (let i: i32 = 0; i < numStates; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < numStates; j += 1) s += Aeff[i * numStates + j] * tmp[j];
      k3[i] = s;
    }
    for (let i: i32 = 0; i < numStates; i += 1) tmp[i] = x[i] + dt * k3[i];
    for (let i: i32 = 0; i < numStates; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < numStates; j += 1) s += Aeff[i * numStates + j] * tmp[j];
      k4[i] = s;
    }
    for (let i: i32 = 0; i < numStates; i += 1) {
      x[i] = x[i] + (dt / 6.0) * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]);
    }
    let off: i32 = (step + 1) * numOut;
    for (let j: i32 = 0; j < numOut; j += 1) {
      let s: f64 = 0.0;
      for (let i: i32 = 0; i < numStates; i += 1) s += cOutPtr[j * numStates + i] * x[i];
      outTracePtr[off + j] = s;
    }
  }
}

export fn analyzeIdentifiability(
  numStates: i32,
  numOut: i32,
  numParams: i32,
  aBasePtr: ptr<f64>,
  aSensPtr: ptr<f64>,
  cOutPtr: ptr<f64>,
  x0Ptr: ptr<f64>,
  p0Ptr: ptr<f64>,
  tEnd: f64,
  numSamples: i32,
  rankTol: f64,
): ptr<IdentifiabilityResult> {
  let res: ptr<IdentifiabilityResult> = stdAlloc(sizeof(IdentifiabilityResult) as i32) as ptr<IdentifiabilityResult>;
  res.numParameters = numParams;
  res.singularValuesPtr = stdAlloc(numParams * 8) as ptr<f64>;
  res.sensNormPtr = stdAlloc(numParams * 8) as ptr<f64>;
  res.identifiableMaskPtr = stdAlloc(numParams) as ptr<u8>;

  let numObs: i32 = (numSamples + 1) * numOut;
  let mark: usize = stdArenaMark();
  let S: ptr<f64> = stdAlloc(numObs * numParams * 8) as ptr<f64>;
  let Snorm: ptr<f64> = stdAlloc(numObs * numParams * 8) as ptr<f64>;
  let yPlus: ptr<f64> = stdAlloc(numObs * 8) as ptr<f64>;
  let yMinus: ptr<f64> = stdAlloc(numObs * 8) as ptr<f64>;
  let pPert: ptr<f64> = stdAlloc(numParams * 8) as ptr<f64>;
  let rkWork: ptr<f64> = stdAlloc((numStates * 48 + numStates * numStates) * 8) as ptr<f64>;

  for (let j: i32 = 0; j < numParams; j += 1) {
    let eps: f64 = fmax(1.0e-6, fabs(p0Ptr[j]) * 1.0e-5);
    for (let k: i32 = 0; k < numParams; k += 1) pPert[k] = p0Ptr[k];
    pPert[j] = p0Ptr[j] + eps;
    rk4LinearParamRollout(numStates, numOut, numParams, aBasePtr, aSensPtr, cOutPtr, x0Ptr, pPert, tEnd, numSamples, yPlus, rkWork);
    pPert[j] = p0Ptr[j] - eps;
    rk4LinearParamRollout(numStates, numOut, numParams, aBasePtr, aSensPtr, cOutPtr, x0Ptr, pPert, tEnd, numSamples, yMinus, rkWork);

    let norm2: f64 = 0.0;
    for (let i: i32 = 0; i < numObs; i += 1) {
      let deriv: f64 = (yPlus[i] - yMinus[i]) / (2.0 * eps);
      S[i * numParams + j] = deriv;
      norm2 += deriv * deriv;
    }
    let cn: f64 = sqrtF64(norm2);
    res.sensNormPtr[j] = cn;
    for (let i: i32 = 0; i < numObs; i += 1) {
      Snorm[i * numParams + j] = cn > 1.0e-15 ? (S[i * numParams + j] / cn) : 0.0;
    }
  }

  let U: ptr<f64> = stdAlloc(numObs * numParams * 8) as ptr<f64>;
  let V: ptr<f64> = stdAlloc(numParams * numParams * 8) as ptr<f64>;
  let sigmaNorm: ptr<f64> = stdAlloc(numParams * 8) as ptr<f64>;

  svdF64(numObs, numParams, S, U, res.singularValuesPtr, V, 32);
  // Sort singular values descending (along with columns of V)
  for (let i: i32 = 0; i < numParams; i += 1) {
    let best: i32 = i;
    for (let j: i32 = i + 1; j < numParams; j += 1) {
      if (res.singularValuesPtr[j] > res.singularValuesPtr[best]) best = j;
    }
    if (best != i) {
      let ts: f64 = res.singularValuesPtr[i];
      res.singularValuesPtr[i] = res.singularValuesPtr[best];
      res.singularValuesPtr[best] = ts;
      for (let r: i32 = 0; r < numParams; r += 1) {
        let tv: f64 = V[r * numParams + i];
        V[r * numParams + i] = V[r * numParams + best];
        V[r * numParams + best] = tv;
      }
    }
  }

  let maxS: f64 = numParams > 0 ? res.singularValuesPtr[0] : 0.0;
  let minS: f64 = numParams > 0 ? res.singularValuesPtr[numParams - 1] : 0.0;
  let rank: i32 = 0;
  let thresh: f64 = fmax(1.0e-12, maxS * rankTol);
  for (let i: i32 = 0; i < numParams; i += 1) {
    if (res.singularValuesPtr[i] > thresh) rank += 1;
  }

  svdF64(numObs, numParams, Snorm, U, sigmaNorm, V, 32);
  let minNormS: f64 = f64PosInf();
  for (let i: i32 = 0; i < numParams; i += 1) {
    if (sigmaNorm[i] < minNormS) minNormS = sigmaNorm[i];
  }
  res.collinearityIndex = minNormS > 1.0e-15 ? (1.0 / minNormS) : f64PosInf();
  res.conditionNumber = minS > 1.0e-15 ? (maxS / minS) : f64PosInf();
  res.numericalRank = rank;
  res.isStructurallyIdentifiable = rank == numParams;

  // Re-run SVD on S to read nullspace right singular vectors V accurately
  svdF64(numObs, numParams, S, U, sigmaNorm, V, 32);
  for (let i: i32 = 0; i < numParams; i += 1) {
    let best: i32 = i;
    for (let j: i32 = i + 1; j < numParams; j += 1) {
      if (sigmaNorm[j] > sigmaNorm[best]) best = j;
    }
    if (best != i) {
      let ts: f64 = sigmaNorm[i]; sigmaNorm[i] = sigmaNorm[best]; sigmaNorm[best] = ts;
      for (let r: i32 = 0; r < numParams; r += 1) {
        let tv: f64 = V[r * numParams + i]; V[r * numParams + i] = V[r * numParams + best]; V[r * numParams + best] = tv;
      }
    }
  }

  for (let j: i32 = 0; j < numParams; j += 1) {
    let nullW: f64 = 0.0;
    for (let col: i32 = rank; col < numParams; col += 1) {
      let vw: f64 = V[j * numParams + col];
      nullW += vw * vw;
    }
    let zeroSens: bool = res.sensNormPtr[j] <= thresh;
    res.identifiableMaskPtr[j] = (!zeroSens && nullW <= 0.1) ? 1 : 0;
  }

  stdArenaReset(mark);
  return res;
}

// ============================================================================
// 8. Discrete Factor Graph (Variable Elimination) & PC Causal Discovery
// ============================================================================

export struct DiscreteFactor {
  numVars: i32;
  scopePtr: ptr<i32>;
  cardPtr: ptr<i32>;
  totalLen: i32;
  valsPtr: ptr<f64>;

  export fn create(numVars: i32, scopePtr: ptr<i32>, cardPtr: ptr<i32>, valsPtr: ptr<f64>): ptr<DiscreteFactor> {
    let f: ptr<DiscreteFactor> = stdAlloc(sizeof(DiscreteFactor) as i32) as ptr<DiscreteFactor>;
    f.numVars = numVars;
    let n: i32 = numVars > 0 ? numVars : 1;
    f.scopePtr = stdAlloc(n * 4) as ptr<i32>;
    f.cardPtr = stdAlloc(n * 4) as ptr<i32>;
    let tot: i32 = 1;
    for (let i: i32 = 0; i < numVars; i += 1) {
      f.scopePtr[i] = scopePtr[i];
      f.cardPtr[i] = cardPtr[i];
      tot *= cardPtr[i];
    }
    f.totalLen = tot;
    f.valsPtr = stdAlloc(tot * 8) as ptr<f64>;
    if ((valsPtr as usize) != 0) {
      for (let i: i32 = 0; i < tot; i += 1) f.valsPtr[i] = valsPtr[i];
    } else {
      for (let i: i32 = 0; i < tot; i += 1) f.valsPtr[i] = 0.0;
    }
    return f;
  }

  export fn hasVar(self: ptr<DiscreteFactor>, v: i32): bool {
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (self.scopePtr[i] == v) return true;
    }
    return false;
  }

  export fn multiply(self: ptr<DiscreteFactor>, other: ptr<DiscreteFactor>): ptr<DiscreteFactor> {
    let maxV: i32 = self.numVars + other.numVars;
    let scope: ptr<i32> = stdAlloc((maxV > 0 ? maxV : 1) * 4) as ptr<i32>;
    let card: ptr<i32> = stdAlloc((maxV > 0 ? maxV : 1) * 4) as ptr<i32>;
    let bMap: ptr<i32> = stdAlloc((other.numVars > 0 ? other.numVars : 1) * 4) as ptr<i32>;

    let sLen: i32 = 0;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      scope[sLen] = self.scopePtr[i];
      card[sLen] = self.cardPtr[i];
      sLen += 1;
    }
    for (let i: i32 = 0; i < other.numVars; i += 1) {
      let found: i32 = -1;
      for (let j: i32 = 0; j < sLen; j += 1) {
        if (scope[j] == other.scopePtr[i]) { found = j; break; }
      }
      if (found == -1) {
        bMap[i] = sLen;
        scope[sLen] = other.scopePtr[i];
        card[sLen] = other.cardPtr[i];
        sLen += 1;
      } else {
        bMap[i] = found;
      }
    }

    let out: ptr<DiscreteFactor> = DiscreteFactor.create(sLen, scope, card, 0 as ptr<f64>);
    let mark: usize = stdArenaMark();
    let assign: ptr<i32> = stdAlloc((sLen > 0 ? sLen : 1) * 4) as ptr<i32>;
    let aStrides: ptr<i32> = stdAlloc((self.numVars > 0 ? self.numVars : 1) * 4) as ptr<i32>;
    let bStrides: ptr<i32> = stdAlloc((other.numVars > 0 ? other.numVars : 1) * 4) as ptr<i32>;

    let s: i32 = 1;
    let k: i32 = self.numVars - 1;
    while (k >= 0) { aStrides[k] = s; s *= self.cardPtr[k]; k -= 1; }
    s = 1;
    k = other.numVars - 1;
    while (k >= 0) { bStrides[k] = s; s *= other.cardPtr[k]; k -= 1; }

    for (let idx: i32 = 0; idx < out.totalLen; idx += 1) {
      let rem: i32 = idx;
      let v: i32 = sLen - 1;
      while (v >= 0) {
        assign[v] = rem % card[v];
        rem = rem / card[v];
        v -= 1;
      }
      let aIdx: i32 = 0;
      for (let i: i32 = 0; i < self.numVars; i += 1) aIdx += assign[i] * aStrides[i];
      let bIdx: i32 = 0;
      for (let i: i32 = 0; i < other.numVars; i += 1) bIdx += assign[bMap[i]] * bStrides[i];
      out.valsPtr[idx] = self.valsPtr[aIdx] * other.valsPtr[bIdx];
    }

    stdArenaReset(mark);
    return out;
  }

  export fn marginalize(self: ptr<DiscreteFactor>, elimVar: i32): ptr<DiscreteFactor> {
    let vPos: i32 = -1;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (self.scopePtr[i] == elimVar) { vPos = i; break; }
    }
    if (vPos == -1) return self;

    let nsLen: i32 = self.numVars - 1;
    let newScope: ptr<i32> = stdAlloc((nsLen > 0 ? nsLen : 1) * 4) as ptr<i32>;
    let newCard: ptr<i32> = stdAlloc((nsLen > 0 ? nsLen : 1) * 4) as ptr<i32>;
    let p: i32 = 0;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (i != vPos) {
        newScope[p] = self.scopePtr[i];
        newCard[p] = self.cardPtr[i];
        p += 1;
      }
    }
    let out: ptr<DiscreteFactor> = DiscreteFactor.create(nsLen, newScope, newCard, 0 as ptr<f64>);
    let mark: usize = stdArenaMark();
    let nStrides: ptr<i32> = stdAlloc((nsLen > 0 ? nsLen : 1) * 4) as ptr<i32>;
    let s: i32 = 1;
    let k: i32 = nsLen - 1;
    while (k >= 0) { nStrides[k] = s; s *= newCard[k]; k -= 1; }

    for (let idx: i32 = 0; idx < self.totalLen; idx += 1) {
      let rem: i32 = idx;
      let outIdx: i32 = 0;
      let nPos: i32 = nsLen - 1;
      let i: i32 = self.numVars - 1;
      while (i >= 0) {
        let c: i32 = self.cardPtr[i];
        let val: i32 = rem % c;
        rem = rem / c;
        if (i != vPos) {
          outIdx += val * nStrides[nPos];
          nPos -= 1;
        }
        i -= 1;
      }
      out.valsPtr[outIdx] = out.valsPtr[outIdx] + self.valsPtr[idx];
    }
    stdArenaReset(mark);
    return out;
  }

  export fn reduceEvidence(self: ptr<DiscreteFactor>, evVar: i32, evState: i32): ptr<DiscreteFactor> {
    let vPos: i32 = -1;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (self.scopePtr[i] == evVar) { vPos = i; break; }
    }
    if (vPos == -1) return self;

    let nsLen: i32 = self.numVars - 1;
    let newScope: ptr<i32> = stdAlloc((nsLen > 0 ? nsLen : 1) * 4) as ptr<i32>;
    let newCard: ptr<i32> = stdAlloc((nsLen > 0 ? nsLen : 1) * 4) as ptr<i32>;
    let p: i32 = 0;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (i != vPos) {
        newScope[p] = self.scopePtr[i];
        newCard[p] = self.cardPtr[i];
        p += 1;
      }
    }
    let out: ptr<DiscreteFactor> = DiscreteFactor.create(nsLen, newScope, newCard, 0 as ptr<f64>);
    let mark: usize = stdArenaMark();
    let nStrides: ptr<i32> = stdAlloc((nsLen > 0 ? nsLen : 1) * 4) as ptr<i32>;
    let s: i32 = 1;
    let k: i32 = nsLen - 1;
    while (k >= 0) { nStrides[k] = s; s *= newCard[k]; k -= 1; }

    for (let idx: i32 = 0; idx < self.totalLen; idx += 1) {
      let rem: i32 = idx;
      let keep: bool = true;
      let outIdx: i32 = 0;
      let nPos: i32 = nsLen - 1;
      let i: i32 = self.numVars - 1;
      while (i >= 0) {
        let c: i32 = self.cardPtr[i];
        let val: i32 = rem % c;
        rem = rem / c;
        if (i == vPos) {
          if (val != evState) keep = false;
        } else {
          outIdx += val * nStrides[nPos];
          nPos -= 1;
        }
        i -= 1;
      }
      if (keep) out.valsPtr[outIdx] = self.valsPtr[idx];
    }
    stdArenaReset(mark);
    return out;
  }
}

fn arrContainsI32(arr: ptr<i32>, len: i32, val: i32): bool {
  for (let i: i32 = 0; i < len; i += 1) {
    if (arr[i] == val) return true;
  }
  return false;
}

export struct FactorGraph {
  factorCount: i32;
  factorCap: i32;
  factorsPtr: ptr<usize>;

  export fn create(): ptr<FactorGraph> {
    let fg: ptr<FactorGraph> = stdAlloc(sizeof(FactorGraph) as i32) as ptr<FactorGraph>;
    fg.factorCount = 0;
    fg.factorCap = 32;
    fg.factorsPtr = stdAlloc(fg.factorCap * (sizeof(usize) as i32)) as ptr<usize>;
    return fg;
  }

  export fn addFactor(self: ptr<FactorGraph>, f: ptr<DiscreteFactor>): void {
    if (self.factorCount < self.factorCap) {
      self.factorsPtr[self.factorCount] = f as usize;
      self.factorCount += 1;
    }
  }

  export fn queryMarginal(
    self: ptr<FactorGraph>,
    queryVar: FactorVarId,
    evVarsPtr: ptr<i32>,
    evValsPtr: ptr<i32>,
    evCount: i32,
    outProbsPtr: ptr<f64>,
  ): i32 {
    if (self.factorCount <= 0) return 0;
    let mark: usize = stdArenaMark();
    let working: ptr<usize> = stdAlloc(self.factorCount * (sizeof(usize) as i32)) as ptr<usize>;
    let wCount: i32 = self.factorCount;
    for (let i: i32 = 0; i < self.factorCount; i += 1) {
      let cur: ptr<DiscreteFactor> = self.factorsPtr[i] as ptr<DiscreteFactor>;
      for (let e: i32 = 0; e < evCount; e += 1) {
        cur = cur.reduceEvidence(evVarsPtr[e], evValsPtr[e]);
      }
      working[i] = cur as usize;
    }

    // Collect all remaining vars != queryVar
    let elimVars: ptr<i32> = stdAlloc(512) as ptr<i32>;
    let elimCount: i32 = 0;
    let qv: i32 = queryVar as i32;
    for (let fi: i32 = 0; fi < wCount; fi += 1) {
      let f: ptr<DiscreteFactor> = working[fi] as ptr<DiscreteFactor>;
      for (let k: i32 = 0; k < f.numVars; k += 1) {
        let vid: i32 = f.scopePtr[k];
        if (vid == qv) continue;
        let seen: bool = arrContainsI32(elimVars, elimCount, vid);
        if (!seen && elimCount < 128) { elimVars[elimCount] = vid; elimCount += 1; }
      }
    }

    let nextW: ptr<usize> = stdAlloc((wCount + 4) * (sizeof(usize) as i32)) as ptr<usize>;
    for (let ei: i32 = 0; ei < elimCount; ei += 1) {
      let evar: i32 = elimVars[ei];
      let prod: ptr<DiscreteFactor> = 0 as ptr<DiscreteFactor>;
      let nextCnt: i32 = 0;
      for (let fi: i32 = 0; fi < wCount; fi += 1) {
        let f: ptr<DiscreteFactor> = working[fi] as ptr<DiscreteFactor>;
        if (f.hasVar(evar)) {
          prod = (prod as usize) == 0 ? f : prod.multiply(f);
        } else {
          nextW[nextCnt] = f as usize;
          nextCnt += 1;
        }
      }
      if ((prod as usize) != 0) {
        nextW[nextCnt] = prod.marginalize(evar) as usize;
        nextCnt += 1;
      }
      for (let i: i32 = 0; i < nextCnt; i += 1) working[i] = nextW[i];
      wCount = nextCnt;
    }

    let finalF: ptr<DiscreteFactor> = working[0] as ptr<DiscreteFactor>;
    for (let fi: i32 = 1; fi < wCount; fi += 1) {
      let wf: ptr<DiscreteFactor> = working[fi] as ptr<DiscreteFactor>;
      finalF = finalF.multiply(wf);
    }

    let len: i32 = finalF.totalLen;
    let sum: f64 = 0.0;
    for (let i: i32 = 0; i < len; i += 1) {
      outProbsPtr[i] = finalF.valsPtr[i];
      sum += outProbsPtr[i];
    }
    if (sum > 0.0) {
      for (let i: i32 = 0; i < len; i += 1) outProbsPtr[i] = outProbsPtr[i] / sum;
    }
    stdArenaReset(mark);
    return len;
  }
}

export struct PcDiscoveryResult {
  numVars: i32;
  skeletonAdjPtr: ptr<u8>;  // numVars * numVars undirected skeleton
  directedAdjPtr: ptr<u8>;  // numVars * numVars directed edges (parent -> child)
  directedEdgeCount: i32;
}

export fn discoverCausalDagPc(
  nVars: i32,
  nSamples: i32,
  samplesPtr: ptr<f64>, // row-major nSamples * nVars
  corrThreshold: f64,
): ptr<PcDiscoveryResult> {
  let res: ptr<PcDiscoveryResult> = stdAlloc(sizeof(PcDiscoveryResult) as i32) as ptr<PcDiscoveryResult>;
  res.numVars = nVars;
  res.skeletonAdjPtr = stdAlloc(nVars * nVars) as ptr<u8>;
  res.directedAdjPtr = stdAlloc(nVars * nVars) as ptr<u8>;
  res.directedEdgeCount = 0;

  let mark: usize = stdArenaMark();
  let mean: ptr<f64> = stdAlloc(nVars * 8) as ptr<f64>;
  let cov: ptr<f64> = stdAlloc(nVars * nVars * 8) as ptr<f64>;
  let corr: ptr<f64> = stdAlloc(nVars * nVars * 8) as ptr<f64>;
  let sepK: ptr<i32> = stdAlloc(nVars * nVars * 4) as ptr<i32>; // -1 = none/marginal, >=0 = single separator

  for (let i: i32 = 0; i < nVars; i += 1) mean[i] = 0.0;
  for (let i: i32 = 0; i < nVars * nVars; i += 1) {
    cov[i] = 0.0; corr[i] = 0.0; sepK[i] = -2;
    res.directedAdjPtr[i] = 0;
  }
  for (let r: i32 = 0; r < nSamples; r += 1) {
    for (let i: i32 = 0; i < nVars; i += 1) {
      mean[i] = mean[i] + samplesPtr[r * nVars + i] / (nSamples as f64);
    }
  }
  for (let r: i32 = 0; r < nSamples; r += 1) {
    for (let i: i32 = 0; i < nVars; i += 1) {
      let di: f64 = samplesPtr[r * nVars + i] - mean[i];
      for (let j: i32 = i; j < nVars; j += 1) {
        let dj: f64 = samplesPtr[r * nVars + j] - mean[j];
        cov[i * nVars + j] = cov[i * nVars + j] + di * dj;
      }
    }
  }
  for (let i: i32 = 0; i < nVars; i += 1) {
    for (let j: i32 = i; j < nVars; j += 1) {
      let denom: f64 = sqrtF64(fmax(1.0e-15, cov[i * nVars + i] * cov[j * nVars + j]));
      let c: f64 = cov[i * nVars + j] / denom;
      corr[i * nVars + j] = c;
      corr[j * nVars + i] = c;
    }
  }

  for (let i: i32 = 0; i < nVars; i += 1) {
    for (let j: i32 = 0; j < nVars; j += 1) {
      res.skeletonAdjPtr[i * nVars + j] = i != j ? 1 : 0;
    }
  }

  // Order-0 marginal independence
  for (let i: i32 = 0; i < nVars; i += 1) {
    for (let j: i32 = i + 1; j < nVars; j += 1) {
      if (fabs(corr[i * nVars + j]) < corrThreshold) {
        res.skeletonAdjPtr[i * nVars + j] = 0;
        res.skeletonAdjPtr[j * nVars + i] = 0;
        sepK[i * nVars + j] = -1;
      }
    }
  }

  // Order-1 partial correlation independence given neighbor k
  for (let i: i32 = 0; i < nVars; i += 1) {
    for (let j: i32 = i + 1; j < nVars; j += 1) {
      if (res.skeletonAdjPtr[i * nVars + j] == 0) continue;
      for (let k: i32 = 0; k < nVars; k += 1) {
        if (k == i || k == j) continue;
        if (res.skeletonAdjPtr[i * nVars + k] == 0 && res.skeletonAdjPtr[j * nVars + k] == 0) continue;
        let rij: f64 = corr[i * nVars + j];
        let rik: f64 = corr[i * nVars + k];
        let rjk: f64 = corr[j * nVars + k];
        let denom: f64 = sqrtF64(fmax(1.0e-12, (1.0 - rik * rik) * (1.0 - rjk * rjk)));
        let pcorr: f64 = (rij - rik * rjk) / denom;
        if (fabs(pcorr) < corrThreshold) {
          res.skeletonAdjPtr[i * nVars + j] = 0;
          res.skeletonAdjPtr[j * nVars + i] = 0;
          sepK[i * nVars + j] = k;
          break;
        }
      }
    }
  }

  // Orient v-structures: i - k - j where i, j non-adjacent and k != sepK(i, j)
  for (let i: i32 = 0; i < nVars; i += 1) {
    for (let j: i32 = i + 1; j < nVars; j += 1) {
      if (res.skeletonAdjPtr[i * nVars + j] != 0) continue;
      let sk: i32 = sepK[i * nVars + j];
      for (let k: i32 = 0; k < nVars; k += 1) {
        if (k == i || k == j) continue;
        if (res.skeletonAdjPtr[i * nVars + k] != 0 && res.skeletonAdjPtr[j * nVars + k] != 0 && sk != k) {
          if (res.directedAdjPtr[i * nVars + k] == 0) {
            res.directedAdjPtr[i * nVars + k] = 1;
            res.directedEdgeCount += 1;
          }
          if (res.directedAdjPtr[j * nVars + k] == 0) {
            res.directedAdjPtr[j * nVars + k] = 1;
            res.directedEdgeCount += 1;
          }
        }
      }
    }
  }

  stdArenaReset(mark);
  return res;
}
