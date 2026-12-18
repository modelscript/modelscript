// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 PSCAD EMT Fidelity Kernels:
// - Phasor-domain complex nodal steady-state initialization (`emtInitSteadyStateKernel`)
// - CSMF control-block DAG evaluator (`CsmfGraph`, PI, Lead-Lag, Timed Fault, Limiter, etc.)
// - Nonlinear MOV surge arrester Newton-Raphson Norton linearization (`EmtMovState`, `emtStampMovNewton`)
// - 2-slope saturable transformer core flux tracking & inductance switching (`EmtSatCoreState`, `emtStampSatCore`)

import { ScratchPool } from "../../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../../linalg/linalg";
import {
  cosF64,
  fabs,
  fmax,
  fmin,
  MATH_TWO_PI,
  powF64,
  sinF64,
} from "../../math/elementary";
import { EmtSolver, emtFactorSystemKernel } from "./power-systems";

// ============================================================================
// 1. Phasor-Domain Complex Nodal Steady-State Initialization
// ============================================================================

@no_gc
function stampComplexY2x2(mat: ptr<f64>, n: i32, r: i32, c: i32, g: f64, b: f64): void {
  let n2: i32 = 2 * n;
  mat[r * n2 + c] += g;
  mat[r * n2 + (n + c)] -= b;
  mat[(n + r) * n2 + c] += b;
  mat[(n + r) * n2 + (n + c)] += g;
}

@no_gc
function stampComplexTwoTerm(mat: ptr<f64>, n: i32, f: i32, t: i32, g: f64, b: f64): void {
  if (f >= 0 && f < n) {
    stampComplexY2x2(mat, n, f, f, g, b);
    if (t >= 0 && t < n) stampComplexY2x2(mat, n, f, t, -g, -b);
  }
  if (t >= 0 && t < n) {
    stampComplexY2x2(mat, n, t, t, g, b);
    if (f >= 0 && f < n) stampComplexY2x2(mat, n, t, f, -g, -b);
  }
}

@no_gc
function stampDcTwoTerm(mat: ptr<f64>, n: i32, f: i32, t: i32, g: f64): void {
  if (f >= 0 && f < n) {
    mat[f * n + f] += g;
    if (t >= 0 && t < n) mat[f * n + t] -= g;
  }
  if (t >= 0 && t < n) {
    mat[t * n + t] += g;
    if (f >= 0 && f < n) mat[t * n + f] -= g;
  }
}

@no_gc
function computeBergeronPhasorY(
  zc: f64,
  rLoss: f64,
  gc: f64,
  omega: f64,
  tauSec: f64,
  outGSelf: ptr<f64>,
  outBSelf: ptr<f64>,
  outGMut: ptr<f64>,
  outBMut: ptr<f64>
): void {
  let kLoss: f64 = (zc - 0.25 * rLoss) / (zc + 0.25 * rLoss);
  let theta: f64 = omega * tauSec;
  let zRe: f64 = cosF64(theta);
  let zIm: f64 = -sinF64(theta);
  let z2Re: f64 = zRe * zRe - zIm * zIm;
  let z2Im: f64 = 2.0 * zRe * zIm;
  let k2: f64 = kLoss * kLoss;
  let dRe: f64 = 1.0 - k2 * z2Re;
  let dIm: f64 = -k2 * z2Im;
  let dNorm: f64 = dRe * dRe + dIm * dIm;
  if (dNorm > 1.0e-12) {
    let numSRe: f64 = gc * (1.0 + kLoss * z2Re);
    let numSIm: f64 = gc * (kLoss * z2Im);
    outGSelf[0] = (numSRe * dRe + numSIm * dIm) / dNorm;
    outBSelf[0] = (numSIm * dRe - numSRe * dIm) / dNorm;
    let numMRe: f64 = -gc * (1.0 + kLoss) * zRe;
    let numMIm: f64 = -gc * (1.0 + kLoss) * zIm;
    outGMut[0] = (numMRe * dRe + numMIm * dIm) / dNorm;
    outBMut[0] = (numMIm * dRe - numMRe * dIm) / dNorm;
  } else {
    let rSer: f64 = rLoss if rLoss > 1.0e-6 else 1.0e-3;
    let xSer: f64 = omega * zc * tauSec;
    let dS: f64 = rSer * rSer + xSer * xSer;
    let gS: f64 = (rSer / dS) if dS > 1.0e-15 else 1.0e4;
    let bS: f64 = (-xSer / dS) if dS > 1.0e-15 else 0.0;
    outGSelf[0] = gS;
    outBSelf[0] = bS;
    outGMut[0] = -gS;
    outBMut[0] = -bS;
  }
}

export function emtInitSteadyStateKernel(s: ptr<EmtSolver>, pool: ptr<ScratchPool>, freqHz: f64): bool {
  if ((s as usize) == 0 || (pool as usize) == 0 || s.nNodes <= 0) return false;
  let n: i32 = s.nNodes;
  let n2: i32 = 2 * n;
  let dt: f64 = s.dt;

  let fUse: f64 = freqHz;
  if (fUse <= 1.0e-6) {
    for (let k: i32 = 0; k < s.nSources; k += 1) {
      if (s.srcKind[k] == 1 && s.srcFreqHz[k] > 1.0e-6) {
        fUse = s.srcFreqHz[k];
        break;
      }
    }
    if (fUse <= 1.0e-6) fUse = 60.0;
  }
  let omega: f64 = MATH_TWO_PI * fUse;

  let ok: bool = true;
  with (pool.scope()) {
    let mat: ptr<f64> = pool.allocF64(n2 * n2);
    let rhs: ptr<f64> = pool.allocF64(n2);
    let sol: ptr<f64> = pool.allocF64(n2);
    let piv: ptr<i32> = pool.allocI32(n2);
    let yBuf: ptr<f64> = pool.allocF64(4);

    for (let i: i32 = 0; i < n2 * n2; i += 1) mat[i] = 0.0;
    for (let i: i32 = 0; i < n2; i += 1) {
      rhs[i] = 0.0;
      sol[i] = 0.0;
    }

    // Stamp passive branches in phasor domain: Y(j*omega) = G + j*B
    for (let b: i32 = 0; b < s.nBranches; b += 1) {
      let f: i32 = s.brFrom[b];
      let t: i32 = s.brTo[b];
      let kind: i32 = s.brKind[b];
      if (kind == 0) {
        let g: f64 = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 1.0e6;
        stampComplexTwoTerm(mat, n, f, t, g, 0.0);
      } else if (kind == 6) {
        let rSw: f64 = s.brR[b] if s.brClosed[b] != 0 else s.brROff[b];
        let g: f64 = (1.0 / rSw) if rSw > 1.0e-12 else 1.0e6;
        stampComplexTwoTerm(mat, n, f, t, g, 0.0);
      } else if (kind == 1 || kind == 3) {
        let rr: f64 = 0.0 if kind == 1 else s.brR[b];
        let x: f64 = omega * s.brL[b];
        let denom: f64 = rr * rr + x * x;
        let g: f64 = (rr / denom) if denom > 1.0e-15 else 1.0e6;
        let bb: f64 = (-x / denom) if denom > 1.0e-15 else 0.0;
        stampComplexTwoTerm(mat, n, f, t, g, bb);
      } else if (kind == 2) {
        stampComplexTwoTerm(mat, n, f, t, 0.0, omega * s.brC[b]);
      } else if (kind == 4) {
        let rr: f64 = s.brR[b];
        let xL: f64 = omega * s.brL[b];
        let xC: f64 = (1.0 / (omega * s.brC[b])) if s.brC[b] > 0.0 else 0.0;
        let x: f64 = xL - xC;
        let denom: f64 = rr * rr + x * x;
        let g: f64 = (rr / denom) if denom > 1.0e-15 else 1.0e6;
        let bb: f64 = (-x / denom) if denom > 1.0e-15 else 0.0;
        stampComplexTwoTerm(mat, n, f, t, g, bb);
      } else if (kind == 5) {
        let gR: f64 = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 0.0;
        let bL: f64 = (-1.0 / (omega * s.brL[b])) if s.brL[b] > 1.0e-15 else 0.0;
        let bC: f64 = (omega * s.brC[b]) if s.brC[b] > 0.0 else 0.0;
        stampComplexTwoTerm(mat, n, f, t, gR, bL + bC);
      } else if (kind == 7) {
        let tauSec: f64 = (s.brTauSteps[b] as f64) * dt;
        computeBergeronPhasorY(
          s.brZc[b], s.brR[b], s.brGTotal[b], omega, tauSec,
          yBuf,
          ((yBuf as usize) + 8) as ptr<f64>,
          ((yBuf as usize) + 16) as ptr<f64>,
          ((yBuf as usize) + 24) as ptr<f64>
        );
        let gS: f64 = yBuf[0];
        let bS: f64 = yBuf[1];
        let gM: f64 = yBuf[2];
        let bM: f64 = yBuf[3];
        if (f >= 0 && f < n) {
          stampComplexY2x2(mat, n, f, f, gS, bS);
          if (t >= 0 && t < n) stampComplexY2x2(mat, n, f, t, gM, bM);
        }
        if (t >= 0 && t < n) {
          stampComplexY2x2(mat, n, t, t, gS, bS);
          if (f >= 0 && f < n) stampComplexY2x2(mat, n, t, f, gM, bM);
        }
      }
    }

    // Stamp all source Norton internal conductances and AC phasor current injections
    let hasDc: bool = false;
    for (let k: i32 = 0; k < s.nSources; k += 1) {
      let node: i32 = s.srcNode[k];
      if (node < 0 || node >= n) continue;
      let gInt: f64 = s.srcGInt[k];
      stampComplexY2x2(mat, n, node, node, gInt, 0.0);
      if (s.srcKind[k] == 1) {
        let amp: f64 = s.srcAmp[k];
        let phi: f64 = s.srcPhaseRad[k];
        rhs[node] += gInt * amp * cosF64(phi);
        rhs[n + node] += gInt * amp * sinF64(phi);
      } else if (s.srcKind[k] == 0) {
        hasDc = true;
      }
    }

    // Small diagonal regularization for isolated nodes
    for (let i: i32 = 0; i < n; i += 1) {
      let gDiag: f64 = mat[i * n2 + i];
      let bDiag: f64 = mat[(n + i) * n2 + i];
      if (fabs(gDiag) < 1.0e-12 && fabs(bDiag) < 1.0e-12) {
        stampComplexY2x2(mat, n, i, i, 1.0e-9, 0.0);
      }
    }

    if (!luFactorF64(n2, mat, piv)) {
      ok = false;
    } else {
      luSolveF64(n2, mat, piv, rhs, sol);

      // Optional DC superposition if DC sources are present
      let dcSol: ptr<f64> = pool.allocF64(n);
      for (let i: i32 = 0; i < n; i += 1) dcSol[i] = 0.0;
      if (hasDc) {
        let dcMat: ptr<f64> = pool.allocF64(n * n);
        let dcRhs: ptr<f64> = pool.allocF64(n);
        let dcPiv: ptr<i32> = pool.allocI32(n);
        for (let i: i32 = 0; i < n * n; i += 1) dcMat[i] = 0.0;
        for (let i: i32 = 0; i < n; i += 1) dcRhs[i] = 0.0;
        for (let b: i32 = 0; b < s.nBranches; b += 1) {
          let f: i32 = s.brFrom[b];
          let t: i32 = s.brTo[b];
          let kind: i32 = s.brKind[b];
          let gDc: f64 = 0.0;
          if (kind == 0) gDc = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 1.0e6;
          else if (kind == 6) {
            let rSw: f64 = s.brR[b] if s.brClosed[b] != 0 else s.brROff[b];
            gDc = (1.0 / rSw) if rSw > 1.0e-12 else 1.0e6;
          } else if (kind == 1) gDc = 1.0e6;
          else if (kind == 3) gDc = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 1.0e6;
          else if (kind == 5) {
            let gR: f64 = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 0.0;
            let gL: f64 = 1.0e6 if s.brL[b] > 1.0e-15 else 0.0;
            gDc = gR + gL;
          } else if (kind == 7) {
            gDc = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 1.0e4;
          }
          if (gDc > 0.0) stampDcTwoTerm(dcMat, n, f, t, gDc);
        }
        for (let k: i32 = 0; k < s.nSources; k += 1) {
          let node: i32 = s.srcNode[k];
          if (node < 0 || node >= n) continue;
          dcMat[node * n + node] += s.srcGInt[k];
          if (s.srcKind[k] == 0) dcRhs[node] += s.srcGInt[k] * s.srcAmp[k];
        }
        for (let i: i32 = 0; i < n; i += 1) {
          if (fabs(dcMat[i * n + i]) < 1.0e-12) dcMat[i * n + i] += 1.0e-9;
        }
        if (luFactorF64(n, dcMat, dcPiv)) {
          luSolveF64(n, dcMat, dcPiv, dcRhs, dcSol);
        }
      }

      // Populate EmtSolver node voltages at t = 0: v(0) = Re(V_ac) + V_dc
      for (let i: i32 = 0; i < n; i += 1) {
        let v0: f64 = sol[i] + dcSol[i];
        s.vNode[i] = v0;
        s.vPrev[i] = v0;
      }

      // Populate branch currents and Dommel history currents at t = 0
      for (let b: i32 = 0; b < s.nBranches; b += 1) {
        let f: i32 = s.brFrom[b];
        let t: i32 = s.brTo[b];
        let vfRe: f64 = sol[f] if (f >= 0 && f < n) else 0.0;
        let vfIm: f64 = sol[n + f] if (f >= 0 && f < n) else 0.0;
        let vtRe: f64 = sol[t] if (t >= 0 && t < n) else 0.0;
        let vtIm: f64 = sol[n + t] if (t >= 0 && t < n) else 0.0;
        let vfDc: f64 = dcSol[f] if (f >= 0 && f < n) else 0.0;
        let vtDc: f64 = dcSol[t] if (t >= 0 && t < n) else 0.0;
        let dvRe: f64 = vfRe - vtRe;
        let dvIm: f64 = vfIm - vtIm;
        let dvDc: f64 = vfDc - vtDc;
        let dv0: f64 = dvRe + dvDc;
        let kind: i32 = s.brKind[b];

        if (kind == 0 || kind == 6) {
          s.brCurrent[b] = s.brGTotal[b] * dv0;
        } else if (kind == 1 || kind == 3) {
          let rr: f64 = 0.0 if kind == 1 else s.brR[b];
          let x: f64 = omega * s.brL[b];
          let denom: f64 = rr * rr + x * x;
          let g: f64 = (rr / denom) if denom > 1.0e-15 else 1.0e6;
          let bb: f64 = (-x / denom) if denom > 1.0e-15 else 0.0;
          let iAcRe: f64 = g * dvRe - bb * dvIm;
          let gDc: f64 = 1.0e6 if kind == 1 else ((1.0 / rr) if rr > 1.0e-12 else 1.0e6);
          let i0: f64 = iAcRe + gDc * dvDc;
          s.brCurrent[b] = i0;
          s.brIHistL[b] = s.brAlphaL[b] * i0 + s.brGL[b] * dv0;
        } else if (kind == 2) {
          let bb: f64 = omega * s.brC[b];
          let i0: f64 = -bb * dvIm;
          s.brCurrent[b] = i0;
          s.brIHistC[b] = -(s.brGC[b] * dv0 + i0);
        } else if (kind == 4) {
          let rr: f64 = s.brR[b];
          let cVal: f64 = s.brC[b];
          let xL: f64 = omega * s.brL[b];
          let xC: f64 = (1.0 / (omega * cVal)) if cVal > 0.0 else 0.0;
          let x: f64 = xL - xC;
          let denom: f64 = rr * rr + x * x;
          let g: f64 = (rr / denom) if denom > 1.0e-15 else 1.0e6;
          let bb: f64 = (-x / denom) if denom > 1.0e-15 else 0.0;
          let iAcRe: f64 = g * dvRe - bb * dvIm;
          let iAcIm: f64 = g * dvIm + bb * dvRe;
          let vCap0: f64 = (iAcIm / (omega * cVal) + dvDc) if cVal > 0.0 else 0.0;
          s.brVCap[b] = vCap0;
          s.brIPrev[b] = iAcRe;
          s.brCurrent[b] = iAcRe;
          let halfDtOverC: f64 = dt / (2.0 * cVal) if cVal > 0.0 else 0.0;
          let lTerm: f64 = (2.0 * s.brL[b]) / dt - rr - halfDtOverC;
          s.brIHistL[b] = s.brGTotal[b] * (dv0 - 2.0 * vCap0 + lTerm * iAcRe);
        } else if (kind == 5) {
          let gR: f64 = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 0.0;
          let bL: f64 = (-1.0 / (omega * s.brL[b])) if s.brL[b] > 1.0e-15 else 0.0;
          let bC: f64 = (omega * s.brC[b]) if s.brC[b] > 0.0 else 0.0;
          let iR0: f64 = gR * dv0;
          let iL0: f64 = -bL * dvIm + (1.0e6 * dvDc if s.brL[b] > 1.0e-15 else 0.0);
          let iC0: f64 = -bC * dvIm;
          s.brCurrent[b] = iR0 + iL0 + iC0;
          s.brIHistL[b] = iL0 + s.brGL[b] * dv0;
          s.brIHistC[b] = -(s.brGC[b] * dv0 + iC0);
        } else if (kind == 7) {
          let tauSteps: i32 = s.brTauSteps[b] if s.brTauSteps[b] < 256 else 255;
          if (tauSteps < 1) tauSteps = 1;
          let tauSec: f64 = (tauSteps as f64) * dt;
          let gc: f64 = s.brGTotal[b];
          let zc: f64 = s.brZc[b];
          let rLoss: f64 = s.brR[b];
          let kLoss: f64 = (zc - 0.25 * rLoss) / (zc + 0.25 * rLoss);
          computeBergeronPhasorY(
            zc, rLoss, gc, omega, tauSec,
            yBuf,
            ((yBuf as usize) + 8) as ptr<f64>,
            ((yBuf as usize) + 16) as ptr<f64>,
            ((yBuf as usize) + 24) as ptr<f64>
          );
          let gS: f64 = yBuf[0];
          let bS: f64 = yBuf[1];
          let gM: f64 = yBuf[2];
          let bM: f64 = yBuf[3];
          let iFRe: f64 = (gS * vfRe - bS * vfIm) + (gM * vtRe - bM * vtIm);
          let iFIm: f64 = (gS * vfIm + bS * vfRe) + (gM * vtIm + bM * vtRe);
          let iTRe: f64 = (gS * vtRe - bS * vtIm) + (gM * vfRe - bM * vfIm);
          let iTIm: f64 = (gS * vtIm + bS * vtRe) + (gM * vfIm + bM * vfRe);
          let gDcLine: f64 = (1.0 / rLoss) if rLoss > 1.0e-12 else 1.0e4;
          let iFDc: f64 = gDcLine * dvDc;
          let iTDc: f64 = -iFDc;

          // Outgoing traveling wave phasors: W = -gc * V - kLoss * I
          let wFRe: f64 = -gc * vfRe - kLoss * iFRe;
          let wFIm: f64 = -gc * vfIm - kLoss * iFIm;
          let wTRe: f64 = -gc * vtRe - kLoss * iTRe;
          let wTIm: f64 = -gc * vtIm - kLoss * iTIm;
          let wFDc: f64 = -gc * vfDc - kLoss * iFDc;
          let wTDc: f64 = -gc * vtDc - kLoss * iTDc;

          s.brCurrent[b] = iFRe + iFDc;
          s.brHistHead[b] = 0;
          if ((s.brHistRingFrom as usize) != 0 && (s.brHistRingTo as usize) != 0) {
            let baseOff: i32 = b * 256;
            for (let m: i32 = 0; m < tauSteps; m += 1) {
              let tk: f64 = ((m + 1 - tauSteps) as f64) * dt;
              let ang: f64 = omega * tk;
              let cA: f64 = cosF64(ang);
              let sA: f64 = sinF64(ang);
              s.brHistRingFrom[baseOff + m] = (wFRe * cA - wFIm * sA) + wFDc;
              s.brHistRingTo[baseOff + m] = (wTRe * cA - wTIm * sA) + wTDc;
            }
            s.brIHistFrom[b] = s.brHistRingTo[baseOff];
            s.brIHistTo[b] = s.brHistRingFrom[baseOff];
          }
        }
      }
    }
  }
  if (!ok) return false;
  if (!s.factored) {
    return emtFactorSystemKernel(s);
  }
  return true;
}

// ============================================================================
// 2. CSMF Control-Block DAG Evaluator
// ============================================================================

export enum CsmfBlockKind {
  CSMF_CONST = 0,
  CSMF_GAIN = 1,
  CSMF_SUM = 2,
  CSMF_PI = 3,
  CSMF_LEAD_LAG = 4,
  CSMF_COMPARATOR = 5,
  CSMF_SELECTOR = 6,
  CSMF_TIMED_FAULT = 7,
  CSMF_LIMITER = 8
}

export struct CsmfGraph {
  nBlocks: i32;
  capBlocks: i32;
  kind: ptr<i32>;
  p0: ptr<f64>;
  p1: ptr<f64>;
  p2: ptr<f64>;
  p3: ptr<f64>;
  in0: ptr<i32>;
  in1: ptr<i32>;
  in2: ptr<i32>;
  out: ptr<f64>;
  prevOut: ptr<f64>;
  state0: ptr<f64>;
  state1: ptr<f64>;
  initialized: ptr<i32>;
  topoOrder: ptr<i32>;
  topoRank: ptr<i32>;
  inDegWork: ptr<i32>;
  queueWork: ptr<i32>;
  topoDirty: i32;
}

export function csmfGraphNew(pool: ptr<ScratchPool>, capBlocks: i32): ptr<CsmfGraph> {
  let g: ptr<CsmfGraph> = pool.allocBytes(sizeof(CsmfGraph) as i32) as ptr<CsmfGraph>;
  let cap: i32 = capBlocks if capBlocks > 0 else 64;
  g.nBlocks = 0;
  g.capBlocks = cap;
  g.kind = pool.allocI32(cap);
  g.p0 = pool.allocF64(cap);
  g.p1 = pool.allocF64(cap);
  g.p2 = pool.allocF64(cap);
  g.p3 = pool.allocF64(cap);
  g.in0 = pool.allocI32(cap);
  g.in1 = pool.allocI32(cap);
  g.in2 = pool.allocI32(cap);
  g.out = pool.allocF64(cap);
  g.prevOut = pool.allocF64(cap);
  g.state0 = pool.allocF64(cap);
  g.state1 = pool.allocF64(cap);
  g.initialized = pool.allocI32(cap);
  g.topoOrder = pool.allocI32(cap);
  g.topoRank = pool.allocI32(cap);
  g.inDegWork = pool.allocI32(cap);
  g.queueWork = pool.allocI32(cap);
  g.topoDirty = 1;
  for (let i: i32 = 0; i < cap; i += 1) {
    g.in0[i] = -1;
    g.in1[i] = -1;
    g.in2[i] = -1;
    g.out[i] = 0.0;
    g.prevOut[i] = 0.0;
    g.state0[i] = 0.0;
    g.state1[i] = 0.0;
    g.initialized[i] = 0;
    g.topoOrder[i] = i;
    g.topoRank[i] = i;
  }
  return g;
}

@no_gc
function csmfKindToInt(kind: CsmfBlockKind): i32 {
  let k: i32 = 0;
  switch (kind) {
    CSMF_CONST => { k = 0; },
    CSMF_GAIN => { k = 1; },
    CSMF_SUM => { k = 2; },
    CSMF_PI => { k = 3; },
    CSMF_LEAD_LAG => { k = 4; },
    CSMF_COMPARATOR => { k = 5; },
    CSMF_SELECTOR => { k = 6; },
    CSMF_TIMED_FAULT => { k = 7; },
    CSMF_LIMITER => { k = 8; }
  }
  return k;
}

@no_gc
export function csmfAddBlock(
  g: ptr<CsmfGraph>,
  kind: CsmfBlockKind,
  p0: f64,
  p1: f64,
  p2: f64,
  p3: f64
): i32 {
  if ((g as usize) == 0 || g.nBlocks >= g.capBlocks) return -1;
  let id: i32 = g.nBlocks;
  g.nBlocks = id + 1;
  let kInt: i32 = csmfKindToInt(kind);
  g.kind[id] = kInt;
  g.p0[id] = p0;
  g.p1[id] = p1;
  g.p2[id] = p2;
  g.p3[id] = p3;
  g.in0[id] = -1;
  g.in1[id] = -1;
  g.in2[id] = -1;
  g.out[id] = p0 if kInt == 0 else 0.0;
  g.prevOut[id] = g.out[id];
  g.state0[id] = 0.0;
  g.state1[id] = 0.0;
  g.initialized[id] = 0;
  g.topoDirty = 1;
  return id;
}

@no_gc
export function csmfConnect(g: ptr<CsmfGraph>, srcBlock: i32, dstBlock: i32, dstPort: i32): bool {
  if ((g as usize) == 0) return false;
  if (srcBlock < 0 || srcBlock >= g.nBlocks || dstBlock < 0 || dstBlock >= g.nBlocks) return false;
  if (dstPort == 0) g.in0[dstBlock] = srcBlock;
  else if (dstPort == 1) g.in1[dstBlock] = srcBlock;
  else if (dstPort == 2) g.in2[dstBlock] = srcBlock;
  else return false;
  g.topoDirty = 1;
  return true;
}

@no_gc
function csmfTopoSort(g: ptr<CsmfGraph>): void {
  let n: i32 = g.nBlocks;
  let inDeg: ptr<i32> = g.inDegWork;
  let emitted: ptr<i32> = g.queueWork;

  for (let i: i32 = 0; i < n; i += 1) {
    emitted[i] = 0;
    let deg: i32 = 0;
    let a: i32 = g.in0[i];
    let b: i32 = g.in1[i];
    let c: i32 = g.in2[i];
    if (a >= 0 && a < n && a != i) deg += 1;
    if (b >= 0 && b < n && b != i && b != a) deg += 1;
    if (c >= 0 && c < n && c != i && c != a && c != b) deg += 1;
    inDeg[i] = deg;
  }

  let emitCnt: i32 = 0;
  while (emitCnt < n) {
    let pick: i32 = -1;
    for (let i: i32 = 0; i < n; i += 1) {
      if (emitted[i] == 0 && inDeg[i] <= 0) {
        pick = i;
        break;
      }
    }
    if (pick < 0) {
      // Break feedback cycle deterministically: prefer stateful block (PI=3 or LEAD_LAG=4)
      for (let i: i32 = 0; i < n; i += 1) {
        if (emitted[i] == 0 && (g.kind[i] == 3 || g.kind[i] == 4)) {
          pick = i;
          break;
        }
      }
      if (pick < 0) {
        for (let i: i32 = 0; i < n; i += 1) {
          if (emitted[i] == 0) {
            pick = i;
            break;
          }
        }
      }
    }
    emitted[pick] = 1;
    g.topoOrder[emitCnt] = pick;
    g.topoRank[pick] = emitCnt;
    emitCnt += 1;

    for (let j: i32 = 0; j < n; j += 1) {
      if (emitted[j] != 0) continue;
      let a: i32 = g.in0[j];
      let b: i32 = g.in1[j];
      let c: i32 = g.in2[j];
      if (a == pick || b == pick || c == pick) {
        inDeg[j] -= 1;
      }
    }
  }
  g.topoDirty = 0;
}

@no_gc
function csmfReadInput(g: ptr<CsmfGraph>, srcId: i32, dstRank: i32): f64 {
  if (srcId < 0 || srcId >= g.nBlocks) return 0.0;
  if (g.topoRank[srcId] < dstRank) return g.out[srcId];
  return g.prevOut[srcId];
}

@no_gc
export function csmfStep(g: ptr<CsmfGraph>, t: f64, dt: f64): void {
  if ((g as usize) == 0 || g.nBlocks <= 0) return;
  let n: i32 = g.nBlocks;
  let safeDt: f64 = dt if dt > 1.0e-12 else 5.0e-5;
  if (g.topoDirty != 0) {
    csmfTopoSort(g);
  }
  for (let i: i32 = 0; i < n; i += 1) {
    g.prevOut[i] = g.out[i];
  }

  for (let rank: i32 = 0; rank < n; rank += 1) {
    let bi: i32 = g.topoOrder[rank];
    let k: i32 = g.kind[bi];
    let p0: f64 = g.p0[bi];
    let p1: f64 = g.p1[bi];
    let p2: f64 = g.p2[bi];
    let p3: f64 = g.p3[bi];
    let u0: f64 = csmfReadInput(g, g.in0[bi], rank);
    let u1: f64 = csmfReadInput(g, g.in1[bi], rank);
    let u2: f64 = csmfReadInput(g, g.in2[bi], rank);
    let val: f64 = 0.0;

    if (k == 0) {
      // CSMF_CONST
      val = p0;
    } else if (k == 1) {
      // CSMF_GAIN
      val = p0 * u0;
    } else if (k == 2) {
      // CSMF_SUM: weighted sum p0*u0 + p1*u1 + p2*u2 (defaults to all +1 if all weights are 0)
      if (p0 == 0.0 && p1 == 0.0 && p2 == 0.0) {
        val = u0 + u1 + u2;
      } else {
        val = p0 * u0 + p1 * u1 + p2 * u2;
      }
    } else if (k == 3) {
      // CSMF_PI: p0=Kp, p1=Ki, p2=lo, p3=hi (clamped with anti-windup when p3 > p2)
      let prevI: f64 = g.state0[bi];
      let candI: f64 = prevI + p1 * u0 * safeDt;
      let rawOut: f64 = p0 * u0 + candI;
      if (p3 > p2) {
        let clamped: f64 = fmax(p2, fmin(p3, rawOut));
        if (rawOut == clamped || (rawOut > p3 && u0 < 0.0) || (rawOut < p2 && u0 > 0.0)) {
          g.state0[bi] = candI;
        }
        val = clamped;
      } else {
        g.state0[bi] = candI;
        val = rawOut;
      }
    } else if (k == 4) {
      // CSMF_LEAD_LAG: G * (1 + T1*s) / (1 + T2*s), p0=G, p1=T1, p2=T2
      let gain: f64 = p0;
      let t1: f64 = p1 if p1 > 0.0 else 0.0;
      let t2: f64 = p2 if p2 > 0.0 else 0.0;
      let x1: f64 = g.state0[bi] if g.initialized[bi] != 0 else u0;
      let y1: f64 = g.state1[bi] if g.initialized[bi] != 0 else (gain * u0);
      if (t2 <= 1.0e-12) {
        val = gain * (u0 + (t1 * (u0 - x1)) / safeDt);
      } else {
        let den: f64 = 2.0 * t2 + safeDt;
        val = ((2.0 * t2 - safeDt) / den) * y1 + (gain * ((2.0 * t1 + safeDt) * u0 - (2.0 * t1 - safeDt) * x1)) / den;
      }
      g.state0[bi] = u0;
      g.state1[bi] = val;
      g.initialized[bi] = 1;
    } else if (k == 5) {
      // CSMF_COMPARATOR: u0 vs thresh (u1 if connected else p0); p1=lo, p2=hi (default 1.0 if p1==p2==0), p3=op
      let thresh: f64 = u1 if g.in1[bi] >= 0 else p0;
      let lo: f64 = p1;
      let hi: f64 = 1.0 if (p1 == 0.0 && p2 == 0.0) else p2;
      let op: i32 = p3 as i32;
      let cond: bool = false;
      if (op == 1) cond = u0 >= thresh;
      else if (op == 2) cond = u0 < thresh;
      else if (op == 3) cond = u0 <= thresh;
      else if (op == 4) cond = u0 == thresh;
      else cond = u0 > thresh;
      val = hi if cond else lo;
    } else if (k == 6) {
      // CSMF_SELECTOR: sel = (in2 connected ? u2 : p0); sel > 0.5 ? u1 : u0
      let sel: f64 = u2 if g.in2[bi] >= 0 else p0;
      val = u1 if sel > 0.5 else u0;
    } else if (k == 7) {
      // CSMF_TIMED_FAULT: returns 1.0 when t >= p0 && t < p0 + p1
      val = 1.0 if (t >= p0 && t < (p0 + p1)) else 0.0;
    } else if (k == 8) {
      // CSMF_LIMITER: clamp u0 to [p0, p1]
      val = fmax(p0, fmin(p1, u0)) if p1 >= p0 else u0;
    }
    g.out[bi] = val;
  }
}

// ============================================================================
// 3. Nonlinear MOV Surge Arrester Newton-Raphson Norton Linearization
// ============================================================================

export struct EmtMovState {
  nodeA: i32;
  nodeB: i32;
  vRef: f64;
  iRef: f64;
  alpha: f64;
  lastI: f64;
}

@no_gc
export function emtStampMovNewton(
  s: ptr<EmtSolver>,
  mov: ptr<EmtMovState>,
  vGuess: f64,
  gOut: ptr<f64>,
  iHistOut: ptr<f64>
): f64 {
  if ((mov as usize) == 0) return 0.0;
  let vRef: f64 = mov.vRef if mov.vRef > 1.0 else 100000.0;
  let iRef: f64 = mov.iRef if mov.iRef > 0.0 else 100.0;
  let alpha: f64 = mov.alpha if mov.alpha > 1.0 else 20.0;
  let gLeak: f64 = 1.0e-9;

  let vAbs: f64 = fabs(vGuess);
  let sgn: f64 = 1.0 if vGuess >= 0.0 else -1.0;
  let iMag: f64 = 0.0;
  let gTan: f64 = gLeak;

  if (vAbs <= 2.0 * vRef) {
    let ratio: f64 = vAbs / vRef;
    let iPow: f64 = iRef * powF64(ratio, alpha);
    iMag = iPow + gLeak * vAbs;
    if (vAbs > 1.0e-6) {
      gTan = (alpha * iPow) / vAbs + gLeak;
    }
  } else {
    // Smooth C1 linear clamping continuation above 2*vRef
    let i2: f64 = iRef * powF64(2.0, alpha);
    let g2: f64 = (alpha * i2) / (2.0 * vRef) + gLeak;
    iMag = i2 + g2 * (vAbs - 2.0 * vRef) + gLeak * (2.0 * vRef);
    gTan = g2;
  }

  let iVal: f64 = sgn * iMag;
  let iHist: f64 = iVal - gTan * vGuess;
  mov.lastI = iVal;

  if ((gOut as usize) != 0) gOut[0] = gTan;
  if ((iHistOut as usize) != 0) iHistOut[0] = iHist;

  if ((s as usize) != 0 && (s.rhsBuf as usize) != 0) {
    let a: i32 = mov.nodeA;
    let b: i32 = mov.nodeB;
    if (a >= 0 && a < s.nNodes) s.rhsBuf[a] -= iHist;
    if (b >= 0 && b < s.nNodes) s.rhsBuf[b] += iHist;
  }

  return iVal;
}

// ============================================================================
// 4. 2-Slope Saturable Transformer Core Flux Tracking & Inductance Switching
// ============================================================================

export struct EmtSatCoreState {
  brIdx: i32;
  fluxKnee: f64;
  lUnsat: f64;
  lSat: f64;
  fluxWb: f64;
  saturated: i32;
}

@no_gc
export function emtStampSatCore(s: ptr<EmtSolver>, core: ptr<EmtSatCoreState>, dt: f64): bool {
  if ((s as usize) == 0 || (core as usize) == 0) return false;
  let b: i32 = core.brIdx;
  if (b < 0 || b >= s.nBranches) return false;

  let n: i32 = s.nNodes;
  let f: i32 = s.brFrom[b];
  let t: i32 = s.brTo[b];
  let vf: f64 = s.vNode[f] if (f >= 0 && f < n) else 0.0;
  let vt: f64 = s.vNode[t] if (t >= 0 && t < n) else 0.0;
  let vNow: f64 = vf - vt;
  let vfPrev: f64 = s.vPrev[f] if (f >= 0 && f < n) else 0.0;
  let vtPrev: f64 = s.vPrev[t] if (t >= 0 && t < n) else 0.0;
  let vPrev: f64 = vfPrev - vtPrev;

  let useDt: f64 = dt if dt > 1.0e-12 else s.dt;
  core.fluxWb += 0.5 * useDt * (vPrev + vNow);

  let knee: f64 = core.fluxKnee if core.fluxKnee > 1.0e-9 else 1.0;
  let wantSat: i32 = 1 if fabs(core.fluxWb) > knee else 0;
  let lTarget: f64 = core.lSat if wantSat != 0 else core.lUnsat;
  if (lTarget <= 1.0e-12) lTarget = 1.0e-6;

  if (wantSat != core.saturated || fabs(s.brL[b] - lTarget) > 1.0e-12 * lTarget) {
    core.saturated = wantSat;
    s.brL[b] = lTarget;
    let kind: i32 = s.brKind[b];
    if (kind == 1 || kind == 3) {
      let rr: f64 = 0.0 if kind == 1 else s.brR[b];
      let denom: f64 = 2.0 * lTarget + rr * s.dt;
      let gL: f64 = (s.dt / denom) if denom > 1.0e-15 else ((1.0 / rr) if rr > 1.0e-12 else 1.0e6);
      let alphaL: f64 = ((2.0 * lTarget - rr * s.dt) / denom) if denom > 1.0e-15 else 1.0;
      s.brGL[b] = gL;
      s.brAlphaL[b] = alphaL;
      s.brGTotal[b] = gL;
      s.brIHistL[b] = alphaL * s.brCurrent[b] + gL * vNow;
    } else if (kind == 4) {
      let cVal: f64 = s.brC[b];
      let zEq: f64 = s.brR[b] + (2.0 * lTarget) / s.dt + (s.dt / (2.0 * cVal) if cVal > 0.0 else 0.0);
      let gTot: f64 = (1.0 / zEq) if zEq > 1.0e-15 else 1.0e6;
      s.brGL[b] = gTot;
      s.brGTotal[b] = gTot;
    } else if (kind == 5) {
      let gR: f64 = (1.0 / s.brR[b]) if s.brR[b] > 1.0e-12 else 0.0;
      let gL: f64 = (s.dt / (2.0 * lTarget)) if lTarget > 1.0e-15 else 0.0;
      let gC: f64 = ((2.0 * s.brC[b]) / s.dt) if s.brC[b] > 0.0 else 0.0;
      s.brGL[b] = gL;
      s.brGTotal[b] = gR + gL + gC;
    }
    s.factored = false;
  }
  return true;
}
