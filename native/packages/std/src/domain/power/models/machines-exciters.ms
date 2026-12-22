// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E Dynamic Model Kernels: Generators, Converter-Generators, Exciters & Limiters (25 models).
// Covers:
//   Generators / Converters (10): GENCLS, GENROU, GENROE, GENSAL, GENSAE, GENTPJ, WT1G, WT2G, WT4G1, PVGU1
//   Exciters & Limiters (15): IEEET1, IEEEX1, ESAC1A, ESAC2A, ESAC3A, ESAC4A, ESAC8B,
//                             EXST1, ESST1A, ESST4B, SEXS, SCRX, MAXEX1, UEL1, VHZL1

import { abs, atan2, cos, max, min, pow, sin, sqrt } from "../../../core/math";
import { pbClamp } from "../power-blocks";

// Shared DyrModelKind integer IDs for Machines & Exciters (kept in sync with registry.ms)
export const MK_GENCLS: i32 = 1;
export const MK_GENROU: i32 = 2;
export const MK_GENROE: i32 = 3;
export const MK_GENSAL: i32 = 4;
export const MK_GENSAE: i32 = 5;
export const MK_GENTPJ: i32 = 6;
export const MK_WT1G: i32 = 7;
export const MK_WT2G: i32 = 8;
export const MK_WT4G1: i32 = 9;
export const MK_PVGU1: i32 = 10;

export const MK_IEEET1: i32 = 11;
export const MK_IEEEX1: i32 = 12;
export const MK_ESAC1A: i32 = 13;
export const MK_ESAC2A: i32 = 14;
export const MK_ESAC3A: i32 = 15;
export const MK_ESAC4A: i32 = 16;
export const MK_ESAC8B: i32 = 17;
export const MK_EXST1: i32 = 18;
export const MK_ESST1A: i32 = 19;
export const MK_ESST4B: i32 = 20;
export const MK_SEXS: i32 = 21;
export const MK_SCRX: i32 = 22;
export const MK_MAXEX1: i32 = 23;
export const MK_UEL1: i32 = 24;
export const MK_VHZL1: i32 = 25;

function pGet(params: f64*, pCount: i32, idx: i32, defVal: f64): f64 {
  if ((params as usize) == 0 || idx < 0 || idx >= pCount) return defVal;
  unsafe {
    return params[idx];
  }
}

function pPos(params: f64*, pCount: i32, idx: i32, defVal: f64, minVal: f64): f64 {
  let v: f64 = pGet(params, pCount, idx, defVal);
  return v if v > minVal else defVal;
}

// Unconditionally A-stable Backward-Euler 1st-order lag step: T*dx/dt = gain*u - x
function lagBe(x: f64, u: f64, gain: f64, t: f64, dt: f64): f64 {
  let target: f64 = gain * u;
  if (t <= 1.0e-6) return target;
  let alpha: f64 = dt / (t + dt);
  return x + alpha * (target - x);
}

// Non-windup lag step clamped to [lo, hi]
function nwLagBe(x: f64, u: f64, gain: f64, t: f64, dt: f64, lo: f64, hi: f64): f64 {
  return pbClamp(lagBe(x, u, gain, t, dt), lo, hi);
}

// Quadratic saturation function S(E) calibrated at (1.0, s10) and (1.2, s12)
function quadSat(e: f64, e1: f64, se1: f64, e2: f64, se2: f64): f64 {
  if (se1 <= 1.0e-9 && se2 <= 1.0e-9) return 0.0;
  let ae: f64 = abs(e);
  if (ae <= 0.1) return 0.0;
  let a1: f64 = sqrt(max(0.0, se1 * e1));
  let a2: f64 = sqrt(max(0.0, se2 * e2));
  let denom: f64 = a2 - a1;
  if (abs(denom) < 1.0e-9) {
    return se1 * ((ae - e1) / max(0.1, e2 - e1)) if ae > e1 else 0.0;
  }
  let aThr: f64 = (a2 * e1 - a1 * e2) / denom;
  if (ae <= aThr) return 0.0;
  let bCoeff: f64 = denom / max(0.05, e2 - e1);
  let diff: f64 = ae - aThr;
  return (bCoeff * bCoeff * diff * diff) / ae;
}

// Exponential saturation function S(E) = A * E^B
function expSat(e: f64, s10: f64, s12: f64): f64 {
  if (s10 <= 1.0e-9 || s12 <= 1.0e-9) return 0.0;
  let ae: f64 = abs(e);
  if (ae <= 0.1) return 0.0;
  let ratio: f64 = max(1.01, s12 / max(1.0e-6, s10));
  // B = ln(S12/S10) / ln(1.2), ln(1.2) = 0.1823215567939546
  let bExp: f64 = pbClamp(0.5 * (ratio - 1.0) / 0.1823215567939546, 1.0, 12.0);
  return s10 * pow(ae, bExp);
}

// IEEE Std 421.5 3-segment rectifier regulation curve F_EX(I_N)
function ieeeFex(iNorm: f64): f64 {
  if (iNorm <= 0.0) return 1.0;
  if (iNorm <= 0.433) return 1.0 - 0.577 * iNorm;
  if (iNorm < 0.75) return sqrt(max(0.0, 0.75 - iNorm * iNorm));
  if (iNorm <= 1.0) return 1.7320508075688772 * (1.0 - iNorm);
  return 0.0;
}

// ============================================================================
// 1. Synchronous & Induction / Converter Generator Kernels (10 Models)
// ============================================================================
// Common generator state layout (states[0..7]):
//   [0]=delta, [1]=omegaPu, [2]=eqp, [3]=edp, [4]=psikd, [5]=psikq, [6]=pePu, [7]=efd0

export function dyrSyncGenInitKernel(
  kind: i32,
  pCount: i32,
  params: f64*,
  states: f64*,
  vBusMag: f64,
  p0Pu: f64,
  q0Pu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  let xd: f64 = 1.8;
  let xq: f64 = 1.7;
  let xdp: f64 = 0.3;
  let xqp: f64 = 0.55;
  let xl: f64 = 0.14;
  let s10: f64 = 0.09;
  let s12: f64 = 0.38;

  if (kind == MK_GENCLS) {
    xd = 0.3; xq = 0.3; xdp = 0.3; xqp = 0.3; xl = 0.1; s10 = 0.0; s12 = 0.0;
  } else if (kind == MK_GENSAL || kind == MK_GENSAE) {
    xd = pPos(params, pCount, 5, 1.2, 0.01);
    xq = pPos(params, pCount, 6, 0.8, 0.01);
    xdp = pPos(params, pCount, 7, 0.3, 0.005);
    xqp = xq;
    xl = pPos(params, pCount, 9, 0.15, 0.0);
    s10 = pGet(params, pCount, 10, 0.08);
    s12 = pGet(params, pCount, 11, 0.32);
  } else {
    // GENROU, GENROE, GENTPJ
    xd = pPos(params, pCount, 6, 1.8, 0.01);
    xq = pPos(params, pCount, 7, 1.7, 0.01);
    xdp = pPos(params, pCount, 8, 0.3, 0.005);
    xqp = pPos(params, pCount, 9, 0.55, 0.005);
    xl = pPos(params, pCount, 11, 0.14, 0.0);
    s10 = pGet(params, pCount, 12, 0.09);
    s12 = pGet(params, pCount, 13, 0.38);
  }

  let iRe: f64 = p0Pu / vt;
  let iIm: f64 = -q0Pu / vt;
  let eqr: f64 = vt - xq * iIm;
  let eqi: f64 = xq * iRe;
  let delta0: f64 = atan2(eqi, eqr);
  let sD: f64 = sin(delta0);
  let cD: f64 = cos(delta0);
  let id0: f64 = iRe * sD - iIm * cD;
  let iq0: f64 = iRe * cD + iIm * sD;
  let vd0: f64 = vt * sD;
  let vq0: f64 = vt * cD;
  let eqp0: f64 = vq0 + xdp * id0;
  let edp0: f64 = 0.0 if (kind == MK_GENSAL || kind == MK_GENSAE) else (vd0 - xqp * iq0);
  let psikd0: f64 = eqp0 - max(0.0, xdp - xl) * id0;
  let psikq0: f64 = ((xq - xl) * iq0) if (kind == MK_GENSAL || kind == MK_GENSAE) else (edp0 + max(0.0, xqp - xl) * iq0);
  let satVal: f64 = expSat(eqp0, s10, s12) if (kind == MK_GENROE || kind == MK_GENSAE) else quadSat(eqp0, 1.0, s10, 1.2, s12);
  let efd0: f64 = eqp0 + (xd - xdp) * id0 + satVal * eqp0;

  unsafe {
    states[0] = delta0;
    states[1] = 1.0;
    states[2] = eqp0;
    states[3] = edp0;
    states[4] = psikd0;
    states[5] = psikq0;
    states[6] = p0Pu;
    states[7] = efd0;
  }
  return p0Pu;
}

export function dyrSyncGenStepKernel(
  kind: i32,
  pCount: i32,
  params: f64*,
  states: f64*,
  dt: f64,
  vBusMag: f64,
  pmPu: f64,
  efdPu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  let omegaBase: f64 = 376.99111843077515;
  let delta: f64 = 0.0;
  let omegaPu: f64 = 1.0;
  let eqp: f64 = 0.0;
  let edp: f64 = 0.0;
  let psikd: f64 = 0.0;
  let psikq: f64 = 0.0;
  unsafe {
    delta = states[0];
    omegaPu = states[1];
    eqp = states[2];
    edp = states[3];
    psikd = states[4];
    psikq = states[5];
  }

  if (kind == MK_GENCLS) {
    let h: f64 = pPos(params, pCount, 0, 3.5, 0.05);
    let d: f64 = pGet(params, pCount, 1, 1.0);
    let xdp: f64 = 0.3;
    let vd: f64 = vt * sin(delta);
    let vq: f64 = vt * cos(delta);
    let id: f64 = (eqp - vq) / xdp;
    let iq: f64 = (vd - edp) / xdp;
    let pe: f64 = vd * id + vq * iq;
    let twoH: f64 = 2.0 * h;
    let dOmega: f64 = (pmPu - pe - d * (omegaPu - 1.0)) / twoH;
    let nextOmega: f64 = omegaPu + dt * dOmega;
    unsafe {
      states[0] = delta + dt * omegaBase * (nextOmega - 1.0);
      states[1] = nextOmega;
      states[6] = pe;
    }
    return pe;
  }

  let isSalient: bool = (kind == MK_GENSAL || kind == MK_GENSAE);
  let isExp: bool = (kind == MK_GENROE || kind == MK_GENSAE);
  let td0p: f64 = pPos(params, pCount, 0, 5.0, 0.02) if isSalient else pPos(params, pCount, 0, 6.5, 0.02);
  let td0pp: f64 = pPos(params, pCount, 1, 0.04, 0.002) if isSalient else pPos(params, pCount, 1, 0.035, 0.002);
  let tq0p: f64 = 1.0 if isSalient else pPos(params, pCount, 2, 1.0, 0.02);
  let tq0pp: f64 = pPos(params, pCount, 2, 0.06, 0.002) if isSalient else pPos(params, pCount, 3, 0.05, 0.002);
  let h: f64 = pPos(params, pCount, 3, 3.8, 0.05) if isSalient else pPos(params, pCount, 4, 4.0, 0.05);
  let d: f64 = pGet(params, pCount, 4, 1.0) if isSalient else pGet(params, pCount, 5, 2.0);
  let xd: f64 = pPos(params, pCount, 5, 1.2, 0.01) if isSalient else pPos(params, pCount, 6, 1.8, 0.01);
  let xq: f64 = pPos(params, pCount, 6, 0.8, 0.01) if isSalient else pPos(params, pCount, 7, 1.7, 0.01);
  let xdp: f64 = pPos(params, pCount, 7, 0.3, 0.005) if isSalient else pPos(params, pCount, 8, 0.3, 0.005);
  let xqp: f64 = xq if isSalient else pPos(params, pCount, 9, 0.55, 0.005);
  let xdpp: f64 = pPos(params, pCount, 8, 0.22, 0.005) if isSalient else pPos(params, pCount, 10, 0.2, 0.005);
  let xl: f64 = pPos(params, pCount, 9, 0.15, 0.0) if isSalient else pPos(params, pCount, 11, 0.14, 0.0);
  let s10: f64 = pGet(params, pCount, 10, 0.08) if isSalient else pGet(params, pCount, 12, 0.09);
  let s12: f64 = pGet(params, pCount, 11, 0.32) if isSalient else pGet(params, pCount, 13, 0.38);
  let kis: f64 = max(0.0, pGet(params, pCount, 14, 0.05)) if (kind == MK_GENTPJ) else 0.0;

  let vd: f64 = vt * sin(delta);
  let vq: f64 = vt * cos(delta);
  let denomD: f64 = max(1.0e-3, xdp - xl);
  let kd1: f64 = (xdpp - xl) / denomD;
  let kd2: f64 = (xdp - xdpp) / denomD;
  let psippd: f64 = kd1 * eqp + kd2 * psikd;

  let denomQ: f64 = max(1.0e-3, xqp - xl);
  let kq1: f64 = (xdpp - xl) / denomQ;
  let kq2: f64 = (xqp - xdpp) / denomQ;
  let psippq: f64 = psikq if isSalient else (kq1 * edp + kq2 * psikq);

  let id: f64 = (psippd - vq) / xdpp;
  let iq: f64 = (vd - psippq) / xdpp;
  let te: f64 = psippd * iq + psippq * id;

  let psiAg: f64 = sqrt(vq * vq + vd * vd) + kis * sqrt(id * id + iq * iq);
  let satF: f64 = expSat(psiAg, s10, s12) if isExp else quadSat(psiAg, 1.0, s10, 1.2, s12);

  let kdCoeff: f64 = (xdp - xdpp) / (denomD * denomD);
  let idEff: f64 = id - kdCoeff * (psikd - eqp + denomD * id);
  let targetEqp: f64 = efdPu - (xd - xdp) * idEff - satF * eqp;
  let nextEqp: f64 = eqp + (dt / (td0p + dt)) * (targetEqp - eqp);

  let targetPsikd: f64 = eqp - denomD * id;
  let nextPsikd: f64 = lagBe(psikd, targetPsikd, 1.0, td0pp, dt);

  let nextEdp: f64 = edp;
  let nextPsikq: f64 = psikq;
  if (isSalient) {
    let targetPsikq: f64 = (xq - xdpp) * iq;
    nextPsikq = lagBe(psikq, targetPsikq, 1.0, tq0pp, dt);
  } else {
    let kqCoeff: f64 = (xqp - xdpp) / (denomQ * denomQ);
    let iqEff: f64 = iq + kqCoeff * (psikq - edp - denomQ * iq);
    let satQ: f64 = satF * ((xq - xl) / max(0.1, xd - xl)) * edp;
    let targetEdp: f64 = (xq - xqp) * iqEff - satQ;
    nextEdp = edp + (dt / (tq0p + dt)) * (targetEdp - edp);
    let targetPsikq: f64 = edp + denomQ * iq;
    nextPsikq = lagBe(psikq, targetPsikq, 1.0, tq0pp, dt);
  }

  let twoH: f64 = 2.0 * h;
  let nextOmega: f64 = omegaPu + dt * ((pmPu - te - d * (omegaPu - 1.0)) / twoH);
  unsafe {
    states[0] = delta + dt * omegaBase * (nextOmega - 1.0);
    states[1] = pbClamp(nextOmega, 0.5, 1.5);
    states[2] = nextEqp;
    states[3] = nextEdp;
    states[4] = nextPsikd;
    states[5] = nextPsikq;
    states[6] = te;
  }
  return te;
}

// WT1G / WT2G Induction Wind Generators (states: [0]=omegaPu, [1]=eqp, [2]=edp, [3]=pePu)
export function dyrWindIndInitKernel(
  kind: i32,
  pCount: i32,
  params: f64*,
  states: f64*,
  vBusMag: f64,
  p0Pu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  let xp: f64 = pPos(params, pCount, 4, 0.22, 0.01);
  let id0: f64 = -0.15;
  let iq0: f64 = p0Pu / vt;
  unsafe {
    states[0] = 1.01;
    states[1] = vt + xp * id0;
    states[2] = -xp * iq0;
    states[3] = p0Pu;
  }
  return p0Pu;
}

export function dyrWindIndStepKernel(
  kind: i32,
  pCount: i32,
  params: f64*,
  states: f64*,
  dt: f64,
  vBusMag: f64,
  pmPu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  let t0p: f64 = pPos(params, pCount, 0, 0.8, 0.02);
  let h: f64 = pPos(params, pCount, 2, 1.5, 0.05);
  let xOpen: f64 = pPos(params, pCount, 3, 3.2, 0.1);
  let xp: f64 = pPos(params, pCount, 4, 0.22, 0.01);
  let d: f64 = 1.5 if (kind == MK_WT2G) else 0.5;
  let omegaBase: f64 = 376.99111843077515;

  let omegaPu: f64 = 1.0;
  let eqp: f64 = 0.0;
  let edp: f64 = 0.0;
  unsafe {
    omegaPu = states[0];
    eqp = states[1];
    edp = states[2];
  }
  let slip: f64 = 1.0 - omegaPu;
  let id: f64 = (eqp - vt) / xp;
  let iq: f64 = -edp / xp;
  let pe: f64 = vt * iq;

  let dEqp: f64 = (-eqp - (xOpen - xp) * id + t0p * omegaBase * slip * edp) / t0p;
  let dEdp: f64 = (-edp + (xOpen - xp) * iq - t0p * omegaBase * slip * eqp) / t0p;
  let nextEqp: f64 = eqp + (dt / (1.0 + dt / t0p)) * dEqp;
  let nextEdp: f64 = edp + (dt / (1.0 + dt / t0p)) * dEdp;
  let nextOmega: f64 = omegaPu + dt * ((pmPu - pe - d * (omegaPu - 1.0)) / (2.0 * h));

  unsafe {
    states[0] = pbClamp(nextOmega, 0.5, 1.5);
    states[1] = nextEqp;
    states[2] = nextEdp;
    states[3] = pe;
  }
  return pe;
}

// WT4G1 / PVGU1 Full-Converter Wind/PV Generator Interfaces
// (states: [0]=ip, [1]=iq, [2]=ipCmd, [3]=iqCmd, [4]=pePu)
export function dyrConvGenInitKernel(
  pCount: i32,
  params: f64*,
  states: f64*,
  vBusMag: f64,
  p0Pu: f64,
  q0Pu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  let imax: f64 = pPos(params, pCount, 4, 1.1, 0.1);
  let ip0: f64 = pbClamp(p0Pu / vt, -imax, imax);
  let iq0: f64 = pbClamp(q0Pu / vt, -imax, imax);
  let pe0: f64 = vt * ip0;
  unsafe {
    states[0] = ip0;
    states[1] = iq0;
    states[2] = ip0;
    states[3] = iq0;
    states[4] = pe0;
  }
  return pe0;
}

export function dyrConvGenStepKernel(
  pCount: i32,
  params: f64*,
  states: f64*,
  dt: f64,
  vBusMag: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.05 else 0.05;
  let tiq: f64 = pPos(params, pCount, 0, 0.02, 0.0);
  let tp: f64 = pPos(params, pCount, 1, 0.02, 0.0);
  let lv1: f64 = pGet(params, pCount, 2, 0.8);
  let lv0: f64 = pGet(params, pCount, 3, 0.4);
  let imax: f64 = pPos(params, pCount, 4, 1.1, 0.1);

  let s0: f64 = 0.0;
  let s1: f64 = 0.0;
  let s2: f64 = 0.0;
  let s3: f64 = 0.0;
  unsafe {
    s0 = states[0];
    s1 = states[1];
    s2 = states[2];
    s3 = states[3];
  }
  let lvScale: f64 = pbClamp((vt - lv0) / max(0.05, lv1 - lv0), 0.0, 1.0);
  let ipTarget: f64 = pbClamp(s2 * lvScale, -imax, imax);
  let iqTarget: f64 = pbClamp(s3 * lvScale, -imax, imax);
  let nextIp: f64 = lagBe(s0, ipTarget, 1.0, tp, dt);
  let nextIq: f64 = lagBe(s1, iqTarget, 1.0, tiq, dt);
  let pe: f64 = vt * nextIp;
  unsafe {
    states[0] = nextIp;
    states[1] = nextIq;
    states[4] = pe;
  }
  return pe;
}

// ============================================================================
// 2. Exciters & Limiters Kernels (15 Models)
// ============================================================================
// Exciter state layout (states[0..7]):
//   [0]=vtFilt, [1]=xll1, [2]=xll2, [3]=vr, [4]=efd, [5]=vf, [6]=ve, [7]=vRef

export function dyrExciterInitKernel(
  kind: i32,
  pCount: i32,
  params: f64*,
  states: f64*,
  vBusMag: f64,
  efd0: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.1 else 1.0;
  unsafe {
    states[0] = vt;
    states[4] = efd0;
  }

  if (kind == MK_MAXEX1 || kind == MK_UEL1 || kind == MK_VHZL1) {
    unsafe {
      states[0] = efd0;
      states[1] = 0.0;
      states[2] = 0.0;
    }
    return 0.0;
  }

  if (kind == MK_SEXS || kind == MK_SCRX) {
    let k: f64 = pPos(params, pCount, 2, 100.0, 0.1);
    unsafe {
      states[1] = efd0 / k;
      states[3] = efd0;
      states[5] = 0.0;
      states[6] = efd0;
      states[7] = vt + efd0 / k;
    }
    return efd0;
  }

  if (kind == MK_IEEET1 || kind == MK_IEEEX1) {
    let isX1: bool = (kind == MK_IEEEX1);
    let ka: f64 = pPos(params, pCount, 1, 50.0, 0.1);
    let ke: f64 = pGet(params, pCount, 7 if isX1 else 5, 1.0);
    let e1: f64 = pGet(params, pCount, 12 if isX1 else 10, 2.5);
    let se1: f64 = pGet(params, pCount, 13 if isX1 else 11, 0.1);
    let e2: f64 = pGet(params, pCount, 14 if isX1 else 12, 3.5);
    let se2: f64 = pGet(params, pCount, 15 if isX1 else 13, 0.5);
    let vr0: f64 = (ke + quadSat(efd0, e1, se1, e2, se2)) * efd0;
    unsafe {
      states[1] = vr0 / ka;
      states[3] = vr0;
      states[5] = efd0;
      states[7] = vt + vr0 / ka;
    }
    return efd0;
  }

  if (kind == MK_ESAC1A || kind == MK_ESAC2A || kind == MK_ESAC3A || kind == MK_ESAC8B) {
    let ka: f64 = pPos(params, pCount, 7, 1.0, 0.1) if (kind == MK_ESAC8B) else pPos(params, pCount, 3, 200.0, 0.1);
    let kc: f64 = pGet(params, pCount, 15, 0.28) if (kind == MK_ESAC2A) else pGet(params, pCount, 12, 0.2) if (kind == MK_ESAC8B) else pGet(params, pCount, 10, 0.2);
    let kd: f64 = pGet(params, pCount, 16, 0.35) if (kind == MK_ESAC2A) else pGet(params, pCount, 13, 0.3) if (kind == MK_ESAC8B) else pGet(params, pCount, 11, 0.38);
    let ke: f64 = pGet(params, pCount, 17, 1.0) if (kind == MK_ESAC2A) else pGet(params, pCount, 11, 1.0) if (kind == MK_ESAC8B) else pGet(params, pCount, 12, 1.0);
    let e1: f64 = pGet(params, pCount, 18, 3.3) if (kind == MK_ESAC2A) else pGet(params, pCount, 14, 3.0) if (kind == MK_ESAC8B) else pGet(params, pCount, 13, 3.1);
    let se1: f64 = pGet(params, pCount, 19, 0.03) if (kind == MK_ESAC2A) else pGet(params, pCount, 15, 0.05) if (kind == MK_ESAC8B) else pGet(params, pCount, 14, 0.03);
    let e2: f64 = pGet(params, pCount, 20, 4.4) if (kind == MK_ESAC2A) else pGet(params, pCount, 16, 4.0) if (kind == MK_ESAC8B) else pGet(params, pCount, 15, 4.2);
    let se2: f64 = pGet(params, pCount, 21, 0.1) if (kind == MK_ESAC2A) else pGet(params, pCount, 17, 0.2) if (kind == MK_ESAC8B) else pGet(params, pCount, 16, 0.1);

    let kcIfd: f64 = kc * efd0;
    let ve0: f64 = efd0 + 0.577 * kcIfd;
    if (ve0 > 1.0e-6 && kcIfd / ve0 > 0.433) {
      let ve2: f64 = sqrt((efd0 * efd0 + kcIfd * kcIfd) / 0.75);
      ve0 = ve2 if (kcIfd / ve2 < 0.75) else (efd0 / 1.7320508075688772 + kcIfd);
    }
    ve0 = max(0.5, ve0);
    let vfe0: f64 = (ke + quadSat(ve0, e1, se1, e2, se2)) * ve0 + kd * efd0;
    unsafe {
      states[1] = 0.0 if (kind == MK_ESAC8B) else (vfe0 / ka);
      states[2] = (vfe0 / ka) if (kind == MK_ESAC8B) else 0.0;
      states[3] = vfe0;
      states[5] = ke * ve0 + kd * efd0;
      states[6] = ve0;
      states[7] = vt if (kind == MK_ESAC8B) else (vt + vfe0 / ka);
    }
    return efd0;
  }

  if (kind == MK_ESST4B) {
    let kpm: f64 = pPos(params, pCount, 6, 1.0, 0.05);
    let vr0: f64 = efd0 / kpm;
    unsafe {
      states[1] = vr0;
      states[2] = vr0;
      states[3] = vr0;
      states[6] = vt;
      states[7] = vt;
    }
    return efd0;
  }

  // ESAC4A, EXST1, ESST1A
  let ka: f64 = pPos(params, pCount, 7, 200.0, 0.1) if (kind == MK_ESST1A) else pPos(params, pCount, 5, 200.0, 0.1);
  unsafe {
    states[1] = efd0 / ka;
    states[2] = efd0 / ka;
    states[3] = efd0;
    states[5] = efd0;
    states[7] = vt + efd0 / ka;
  }
  return efd0;
}

export function dyrExciterStepKernel(
  kind: i32,
  pCount: i32,
  params: f64*,
  states: f64*,
  dt: f64,
  vBusMag: f64,
  omegaPu: f64,
  vsPss: f64,
  ifdPu: f64,
  qUnitPu: f64
): f64 {
  let vt: f64 = vBusMag if vBusMag > 0.05 else 0.05;

  // --- Limiters ---
  if (kind == MK_MAXEX1) {
    let ifdLim: f64 = pPos(params, pCount, 0, 2.8, 0.5);
    let kr: f64 = pPos(params, pCount, 3, 2.0, 0.01);
    let tr: f64 = pGet(params, pCount, 4, 0.05);
    let vMin: f64 = pGet(params, pCount, 5, -0.5);
    let s0: f64 = 0.0;
    unsafe { s0 = states[0]; }
    let ifdF: f64 = lagBe(s0, ifdPu, 1.0, tr, dt);
    let over: f64 = max(0.0, ifdF - ifdLim);
    let out: f64 = max(vMin, -kr * over);
    unsafe {
      states[0] = ifdF;
      states[2] = out;
    }
    return out;
  }

  if (kind == MK_UEL1) {
    let qMin0: f64 = pGet(params, pCount, 2, -0.4);
    let k1: f64 = pPos(params, pCount, 3, 2.0, 0.01);
    let k2: f64 = pGet(params, pCount, 4, 1.0);
    let vMax: f64 = pGet(params, pCount, 7, 0.5);
    let vMin: f64 = pGet(params, pCount, 8, 0.0);
    let s0: f64 = 0.0;
    unsafe { s0 = states[0]; }
    let underQ: f64 = max(0.0, qMin0 - qUnitPu);
    let xInt: f64 = pbClamp(s0 + dt * k2 * underQ, vMin, vMax);
    let out: f64 = pbClamp(xInt + k1 * underQ, vMin, vMax);
    unsafe {
      states[0] = xInt;
      states[1] = out;
    }
    return out;
  }

  if (kind == MK_VHZL1) {
    let vhzLim: f64 = pPos(params, pCount, 0, 1.1, 0.5);
    let kv: f64 = pPos(params, pCount, 1, 5.0, 0.05);
    let tv: f64 = pGet(params, pCount, 2, 0.1);
    let vMin: f64 = pGet(params, pCount, 3, -0.5);
    let s0: f64 = 0.0;
    unsafe { s0 = states[0]; }
    let vhz: f64 = vt / max(0.5, omegaPu);
    let vhzF: f64 = lagBe(s0, vhz, 1.0, tv, dt);
    let over: f64 = max(0.0, vhzF - vhzLim);
    let out: f64 = max(vMin, -kv * over);
    unsafe {
      states[0] = vhzF;
      states[1] = out;
    }
    return out;
  }

  // --- SEXS / SCRX ---
  if (kind == MK_SEXS || kind == MK_SCRX) {
    let tatb: f64 = pGet(params, pCount, 0, 0.1);
    let tb: f64 = pGet(params, pCount, 1, 10.0);
    let tc: f64 = tatb * tb;
    let k: f64 = pPos(params, pCount, 2, 100.0, 0.1);
    let te: f64 = pGet(params, pCount, 3, 0.1);
    let emin: f64 = pGet(params, pCount, 4, -4.0 if kind == MK_SCRX else 0.0);
    let emax: f64 = pGet(params, pCount, 5, 5.0);
    let isBusFed: bool = (kind == MK_SCRX) && (pGet(params, pCount, 6, 0.0) < 0.5);

    let s1: f64 = 0.0;
    let s4: f64 = 0.0;
    let s7: f64 = 1.0;
    unsafe {
      s1 = states[1];
      s4 = states[4];
      s7 = states[7];
    }
    let vErr: f64 = s7 - vt + vsPss;
    let xLag: f64 = lagBe(s1, vErr, 1.0, tb, dt);
    let vll: f64 = (xLag + (tc / tb) * (vErr - xLag)) if tb > 1.0e-6 else vErr;
    let lo: f64 = (emin * vt) if isBusFed else emin;
    let hi: f64 = (emax * vt) if isBusFed else emax;
    let efd: f64 = nwLagBe(s4, vll, k, te, dt, lo, hi);
    unsafe {
      states[1] = xLag;
      states[4] = efd;
    }
    return efd;
  }

  // --- IEEET1 / IEEEX1 ---
  if (kind == MK_IEEET1 || kind == MK_IEEEX1) {
    let isX1: bool = (kind == MK_IEEEX1);
    let tr: f64 = pGet(params, pCount, 0, 0.02);
    let ka: f64 = pPos(params, pCount, 1, 50.0, 0.1);
    let ta: f64 = pGet(params, pCount, 2, 0.05);
    let tb: f64 = pGet(params, pCount, 3, 0.0) if isX1 else 0.0;
    let tc: f64 = pGet(params, pCount, 4, 0.0) if isX1 else 0.0;
    let vrMax: f64 = pGet(params, pCount, 5 if isX1 else 3, 4.0);
    let vrMin: f64 = pGet(params, pCount, 6 if isX1 else 4, -4.0);
    let ke: f64 = pGet(params, pCount, 7 if isX1 else 5, 1.0);
    let te: f64 = pPos(params, pCount, 8 if isX1 else 6, 0.5, 0.005);
    let kf: f64 = pGet(params, pCount, 9 if isX1 else 7, 0.03);
    let tf: f64 = pPos(params, pCount, 10 if isX1 else 8, 1.0, 0.01);
    let e1: f64 = pGet(params, pCount, 12 if isX1 else 10, 2.5);
    let se1: f64 = pGet(params, pCount, 13 if isX1 else 11, 0.1);
    let e2: f64 = pGet(params, pCount, 14 if isX1 else 12, 3.5);
    let se2: f64 = pGet(params, pCount, 15 if isX1 else 13, 0.5);

    let s0: f64 = 0.0;
    let s1: f64 = 0.0;
    let s3: f64 = 0.0;
    let s4: f64 = 0.0;
    let s5: f64 = 0.0;
    let s7: f64 = 1.0;
    unsafe {
      s0 = states[0];
      s1 = states[1];
      s3 = states[3];
      s4 = states[4];
      s5 = states[5];
      s7 = states[7];
    }

    let vtF: f64 = lagBe(s0, vt, 1.0, tr, dt);
    let vfLag: f64 = lagBe(s5, s4, 1.0, tf, dt);
    let vfOut: f64 = (kf / tf) * (s4 - vfLag);

    let vErr: f64 = s7 - vtF + vsPss - vfOut;
    let xLag: f64 = lagBe(s1, vErr, 1.0, tb, dt);
    let vll: f64 = (xLag + (tc / tb) * (vErr - xLag)) if tb > 1.0e-6 else vErr;

    let vr: f64 = nwLagBe(s3, vll, ka, ta, dt, vrMin, vrMax);
    let satVal: f64 = quadSat(s4, e1, se1, e2, se2);
    let efd: f64 = s4 + (dt / (te + dt * (ke + satVal))) * (vr - (ke + satVal) * s4);
    unsafe {
      states[0] = vtF;
      states[1] = xLag;
      states[3] = vr;
      states[4] = efd;
      states[5] = vfLag;
    }
    return efd;
  }

  // --- ESAC1A / ESAC2A / ESAC3A / ESAC8B ---
  if (kind == MK_ESAC1A || kind == MK_ESAC2A || kind == MK_ESAC3A || kind == MK_ESAC8B) {
    let tr: f64 = pGet(params, pCount, 0, 0.02);
    let tb: f64 = 0.0 if (kind == MK_ESAC8B) else pGet(params, pCount, 1, 0.0);
    let tc: f64 = 0.0 if (kind == MK_ESAC8B) else pGet(params, pCount, 2, 0.0);
    let ka: f64 = pPos(params, pCount, 7, 1.0, 0.1) if (kind == MK_ESAC8B) else pPos(params, pCount, 3, 200.0, 0.1);
    let ta: f64 = pGet(params, pCount, 8, 0.02) if (kind == MK_ESAC8B) else pGet(params, pCount, 4, 0.04);
    let vrMax: f64 = pGet(params, pCount, 8, 8.0) if (kind == MK_ESAC2A) else pGet(params, pCount, 5, 8.0);
    let vrMin: f64 = pGet(params, pCount, 9, -6.0) if (kind == MK_ESAC2A) else pGet(params, pCount, 6, -6.0);
    let te: f64 = pPos(params, pCount, 10, 0.6, 0.005) if (kind == MK_ESAC2A) else pPos(params, pCount, 9, 1.0, 0.005) if (kind == MK_ESAC8B) else pPos(params, pCount, 7, 0.8, 0.005);
    let kf: f64 = pGet(params, pCount, 13, 0.03) if (kind == MK_ESAC2A) else 0.0 if (kind == MK_ESAC8B) else pGet(params, pCount, 8, 0.03);
    let tf: f64 = pPos(params, pCount, 14, 1.0, 0.01) if (kind == MK_ESAC2A) else 1.0 if (kind == MK_ESAC8B) else pPos(params, pCount, 9, 1.0, 0.01);
    let kc: f64 = pGet(params, pCount, 15, 0.28) if (kind == MK_ESAC2A) else pGet(params, pCount, 12, 0.2) if (kind == MK_ESAC8B) else pGet(params, pCount, 10, 0.2);
    let kd: f64 = pGet(params, pCount, 16, 0.35) if (kind == MK_ESAC2A) else pGet(params, pCount, 13, 0.3) if (kind == MK_ESAC8B) else pGet(params, pCount, 11, 0.38);
    let ke: f64 = pGet(params, pCount, 17, 1.0) if (kind == MK_ESAC2A) else pGet(params, pCount, 11, 1.0) if (kind == MK_ESAC8B) else pGet(params, pCount, 12, 1.0);
    let e1: f64 = pGet(params, pCount, 18, 3.3) if (kind == MK_ESAC2A) else pGet(params, pCount, 14, 3.0) if (kind == MK_ESAC8B) else pGet(params, pCount, 13, 3.1);
    let se1: f64 = pGet(params, pCount, 19, 0.03) if (kind == MK_ESAC2A) else pGet(params, pCount, 15, 0.05) if (kind == MK_ESAC8B) else pGet(params, pCount, 14, 0.03);
    let e2: f64 = pGet(params, pCount, 20, 4.4) if (kind == MK_ESAC2A) else pGet(params, pCount, 16, 4.0) if (kind == MK_ESAC8B) else pGet(params, pCount, 15, 4.2);
    let se2: f64 = pGet(params, pCount, 21, 0.1) if (kind == MK_ESAC2A) else pGet(params, pCount, 17, 0.2) if (kind == MK_ESAC8B) else pGet(params, pCount, 16, 0.1);

    let s0: f64 = 0.0;
    let s1: f64 = 0.0;
    let s2: f64 = 0.0;
    let s3: f64 = 0.0;
    let s5: f64 = 0.0;
    let vePrev: f64 = 0.0;
    let s7: f64 = 1.0;
    unsafe {
      s0 = states[0];
      s1 = states[1];
      s2 = states[2];
      s3 = states[3];
      s5 = states[5];
      vePrev = states[6];
      s7 = states[7];
    }

    let vtF: f64 = lagBe(s0, vt, 1.0, tr, dt);
    let uVf: f64 = ke * vePrev + kd * ifdPu;
    let vfLag: f64 = lagBe(s5, uVf, 1.0, tf, dt);
    let vfOut: f64 = (kf / tf) * (uVf - vfLag);

    let vErr: f64 = s7 - vtF + vsPss - vfOut;
    let avrIn: f64 = vErr;
    let nextS1: f64 = s1;
    let nextS2: f64 = s2;
    if (kind == MK_ESAC8B) {
      let kpr: f64 = pGet(params, pCount, 1, 80.0);
      let kir: f64 = pGet(params, pCount, 2, 5.0);
      let xInt: f64 = pbClamp(s2 + dt * kir * vErr, vrMin, vrMax);
      nextS2 = xInt;
      avrIn = kpr * vErr + xInt;
    } else {
      let xLag: f64 = lagBe(s1, vErr, 1.0, tb, dt);
      avrIn = (xLag + (tc / tb) * (vErr - xLag)) if tb > 1.0e-6 else vErr;
      nextS1 = xLag;
    }

    let vrRaw: f64 = nwLagBe(s3, avrIn, ka, ta, dt, vrMin, vrMax);
    let vfe: f64 = (ke + quadSat(vePrev, e1, se1, e2, se2)) * vePrev + kd * ifdPu;
    let vrEff: f64 = vrRaw;
    if (kind == MK_ESAC2A) {
      let kh: f64 = pGet(params, pCount, 12, 1.0);
      vrEff -= kh * max(0.0, vfe - 4.4);
    }
    let ve: f64 = max(0.05, vePrev + (dt / (te + dt)) * (vrEff - vfe));
    let fex: f64 = ieeeFex((kc * ifdPu) / max(0.1, ve));
    let efd: f64 = ve * fex;
    unsafe {
      states[0] = vtF;
      states[1] = nextS1;
      states[2] = nextS2;
      states[3] = vrRaw;
      states[4] = efd;
      states[5] = vfLag;
      states[6] = ve;
    }
    return efd;
  }

  // --- ESST4B ---
  if (kind == MK_ESST4B) {
    let tr: f64 = pGet(params, pCount, 0, 0.02);
    let kpr: f64 = pGet(params, pCount, 1, 10.0);
    let kir: f64 = pGet(params, pCount, 2, 10.0);
    let vrMax: f64 = pGet(params, pCount, 3, 1.0);
    let vrMin: f64 = pGet(params, pCount, 4, -0.87);
    let ta: f64 = pGet(params, pCount, 5, 0.02);
    let kpm: f64 = pPos(params, pCount, 6, 1.0, 0.05);
    let kpPot: f64 = pGet(params, pCount, 11, 5.0);
    let vbMax: f64 = pGet(params, pCount, 13, 8.0);
    let kc: f64 = pGet(params, pCount, 14, 0.1);

    let s0: f64 = 0.0;
    let s1: f64 = 0.0;
    let s4: f64 = 0.0;
    let s7: f64 = 1.0;
    unsafe {
      s0 = states[0];
      s1 = states[1];
      s4 = states[4];
      s7 = states[7];
    }
    let vtF: f64 = lagBe(s0, vt, 1.0, tr, dt);
    let vErr: f64 = s7 - vtF + vsPss;
    let xInt: f64 = pbClamp(s1 + dt * kir * vErr, vrMin, vrMax);
    let vrCmd: f64 = pbClamp(kpr * vErr + xInt, vrMin, vrMax);
    let ceiling: f64 = max(0.2, min(vbMax, kpPot * vt - kc * ifdPu));
    let efd: f64 = nwLagBe(s4, vrCmd, kpm, ta, dt, vrMin * vt, ceiling);
    unsafe {
      states[0] = vtF;
      states[1] = xInt;
      states[4] = efd;
    }
    return efd;
  }

  // --- ESAC4A / EXST1 / ESST1A ---
  let isSt1a: bool = (kind == MK_ESST1A);
  let tr: f64 = pGet(params, pCount, 0, 0.02);
  let viMax: f64 = pPos(params, pCount, 1, 0.2, 1.0e-6);
  let viMinRaw: f64 = pGet(params, pCount, 2, -0.2);
  let viMin: f64 = viMinRaw if viMinRaw < -1.0e-6 else -0.2;
  let tc: f64 = pGet(params, pCount, 3, 1.0);
  let tb: f64 = pGet(params, pCount, 4, 1.0);
  let tc1: f64 = pGet(params, pCount, 5, 0.0) if isSt1a else 0.0;
  let tb1: f64 = pGet(params, pCount, 6, 0.0) if isSt1a else 0.0;
  let ka: f64 = pPos(params, pCount, 7, 200.0, 0.1) if isSt1a else pPos(params, pCount, 5, 200.0, 0.1);
  let ta: f64 = pGet(params, pCount, 8, 0.02) if isSt1a else pGet(params, pCount, 6, 0.02);
  let vrMax: f64 = pPos(params, pCount, 11, 5.0, 1.0e-6) if isSt1a else pPos(params, pCount, 7, 5.0, 1.0e-6);
  let vrMinRaw: f64 = pGet(params, pCount, 12, -5.0) if isSt1a else pGet(params, pCount, 8, -5.0);
  let vrMin: f64 = vrMinRaw if vrMinRaw < -1.0e-6 else -5.0;
  let kc: f64 = pGet(params, pCount, 13, 0.05) if isSt1a else pGet(params, pCount, 9, 0.05);
  let kf: f64 = pGet(params, pCount, 14, 0.0) if isSt1a else (pGet(params, pCount, 10, 0.0) if kind == MK_EXST1 else 0.0);
  let tf: f64 = pPos(params, pCount, 15, 1.0, 0.01) if isSt1a else (pPos(params, pCount, 11, 1.0, 0.01) if kind == MK_EXST1 else 1.0);

  let s0: f64 = 0.0;
  let s1: f64 = 0.0;
  let s2: f64 = 0.0;
  let efdPrev: f64 = 0.0;
  let s5: f64 = 0.0;
  let s7: f64 = 1.0;
  unsafe {
    s0 = states[0];
    s1 = states[1];
    s2 = states[2];
    efdPrev = states[4];
    s5 = states[5];
    s7 = states[7];
  }

  let vtF: f64 = lagBe(s0, vt, 1.0, tr, dt);
  let vfLag: f64 = lagBe(s5, efdPrev, 1.0, tf, dt);
  let vfOut: f64 = (kf / tf) * (efdPrev - vfLag);

  let vErr: f64 = pbClamp(s7 - vtF + vsPss - vfOut, viMin, viMax);
  let x1: f64 = lagBe(s1, vErr, 1.0, tb, dt);
  let ll1: f64 = (x1 + (tc / tb) * (vErr - x1)) if tb > 1.0e-6 else vErr;
  let x2: f64 = lagBe(s2, ll1, 1.0, tb1, dt);
  let ll2: f64 = (x2 + (tc1 / tb1) * (ll1 - x2)) if tb1 > 1.0e-6 else ll1;

  let hi: f64 = vrMax if (kind == MK_ESAC4A) else max(0.2, vrMax * vt - kc * ifdPu);
  let lo: f64 = vrMin if (kind == MK_ESAC4A) else (vrMin * vt);
  let efd: f64 = nwLagBe(efdPrev, ll2, ka, ta, dt, lo, hi);
  unsafe {
    states[0] = vtF;
    states[1] = x1;
    states[2] = x2;
    states[4] = efd;
    states[5] = vfLag;
  }
  return efd;
}
