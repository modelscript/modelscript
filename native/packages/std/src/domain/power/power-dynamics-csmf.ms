// SPDX-License-Identifier: AGPL-3.0-or-later
// RMS Dynamic Block Kernels (PSS/E GENROU/ESST1A/TGOV1/PSS2A/REGCA1/GENSAL/REECA1/IEEET1/REPCA1),
// CSMF Coordinate Transforms & PLL (abc <-> dq0), 3-phase Coupled RL, & ULM Rational Convolution.

import { TAU, abs, cos, sin } from "../../core/math";
import { EmtBranchKind, EmtSolver, emtAddBranchKernel } from "./power-emt";

const TWO_PI_OVER_3: f64 = 2.0943951023931953;

// ============================================================================
// 1. RMS / Transient Stability Dynamic Block Kernels
// ============================================================================

export class GenrouState {
  hSec: f64;
  dPu: f64;
  xd: f64;
  xq: f64;
  xdp: f64;
  xqp: f64;
  xdpp: f64;
  td0p: f64;
  tq0p: f64;
  delta: f64;
  omegaPu: f64;
  eqp: f64;
  edp: f64;
  pePu: f64;
}

export function genrouStepKernel(
  g: GenrouState,
  dt: f64,
  omegaBase: f64,
  pmPu: f64,
  efdPu: f64,
  idPu: f64,
  iqPu: f64,
  vtMag: f64,
  vtAng: f64
): void {
  let dDelta: f64 = omegaBase * (g.omegaPu - 1.0);
  let pe: f64 = vtMag * (idPu * sin(g.delta - vtAng) + iqPu * cos(g.delta - vtAng));
  g.pePu = pe;
  let twoH: f64 = (2.0 * g.hSec) if g.hSec > 1.0e-6 else 2.0;
  let dOmega: f64 = (pmPu - pe - g.dPu * (g.omegaPu - 1.0)) / twoH;
  let dEqp: f64 = (efdPu - g.eqp - (g.xd - g.xdp) * idPu) / (g.td0p if g.td0p > 1.0e-6 else 1.0);
  let dEdp: f64 = (-g.edp + (g.xq - g.xqp) * iqPu) / (g.tq0p if g.tq0p > 1.0e-6 else 0.5);
  g.delta += dt * dDelta;
  g.omegaPu += dt * dOmega;
  g.eqp += dt * dEqp;
  g.edp += dt * dEdp;
}

export class Esst1aState {
  ka: f64;
  ta: f64;
  vrMin: f64;
  vrMax: f64;
  vRef: f64;
  efd: f64;
}

export function esst1aStepKernel(e: Esst1aState, dt: f64, vtMag: f64): f64 {
  let err: f64 = e.vRef - vtMag;
  let ta: f64 = e.ta if e.ta > 1.0e-6 else 0.02;
  let nextEfd: f64 = e.efd + (dt / ta) * (e.ka * err - e.efd);
  if (nextEfd > e.vrMax) nextEfd = e.vrMax;
  if (nextEfd < e.vrMin) nextEfd = e.vrMin;
  e.efd = nextEfd;
  return nextEfd;
}

export class Tgov1State {
  rDroop: f64;
  t1: f64;
  t2: f64;
  t3: f64;
  vMax: f64;
  vMin: f64;
  pRef: f64;
  valve: f64;
  pm: f64;
}

export function tgov1StepKernel(gov: Tgov1State, dt: f64, omegaPu: f64): f64 {
  let r: f64 = gov.rDroop if gov.rDroop > 1.0e-6 else 0.05;
  let u: f64 = (gov.pRef - (omegaPu - 1.0)) / r;
  let t1: f64 = gov.t1 if gov.t1 > 1.0e-6 else 0.5;
  let t3: f64 = gov.t3 if gov.t3 > 1.0e-6 else 1.0;
  let vNext: f64 = gov.valve + (dt / t1) * (u - gov.valve);
  if (vNext > gov.vMax) vNext = gov.vMax;
  if (vNext < gov.vMin) vNext = gov.vMin;
  gov.valve = vNext;
  gov.pm += (dt / t3) * (vNext - gov.pm);
  return gov.pm;
}

export function genrouInitFromPowerFlow(
  g: GenrouState,
  vmPu: f64,
  vaRad: f64,
  pGenPu: f64,
  qGenPu: f64
): f64 {
  let vt: f64 = vmPu if vmPu > 1.0e-4 else 1.0;
  let vr: f64 = vt * cos(vaRad);
  let vi: f64 = vt * sin(vaRad);
  let iRe: f64 = (pGenPu * vr + qGenPu * vi) / (vt * vt);
  let iIm: f64 = (pGenPu * vi - qGenPu * vr) / (vt * vt);
  let eqr: f64 = vr - g.xq * iIm;
  let eqi: f64 = vi + g.xq * iRe;
  let delta: f64 = vaRad;
  if (abs(eqr) > 1.0e-9) {
    let num: f64 = eqi * cos(vaRad) - eqr * sin(vaRad);
    let den: f64 = eqr * cos(vaRad) + eqi * sin(vaRad);
    if (abs(den) > 1.0e-9) delta = vaRad + (num / den);
  }
  g.delta = delta;
  g.omegaPu = 1.0;
  g.pePu = pGenPu;
  let id: f64 = iRe * sin(delta) - iIm * cos(delta);
  let iq: f64 = iRe * cos(delta) + iIm * sin(delta);
  let vq: f64 = vt * cos(delta - vaRad);
  let vd: f64 = vt * sin(delta - vaRad);
  g.eqp = vq + g.xdp * id;
  g.edp = vd - g.xqp * iq;
  return g.eqp + (g.xd - g.xdp) * id;
}

export class Pss2aState {
  ks1: f64;
  tw1: f64;
  t1: f64;
  t2: f64;
  vsMax: f64;
  vsMin: f64;
  washout: f64;
  leadLag: f64;
  vStab: f64;
}

export function pss2aStepKernel(p: Pss2aState, dt: f64, omegaPu: f64): f64 {
  let dOmega: f64 = omegaPu - 1.0;
  let tw: f64 = p.tw1 if p.tw1 > 1.0e-6 else 5.0;
  let yWash: f64 = p.ks1 * dOmega - p.washout;
  p.washout += (dt / tw) * yWash;
  let t2: f64 = p.t2 if p.t2 > 1.0e-6 else 0.05;
  let yLead: f64 = p.leadLag + (dt / t2) * (yWash - p.leadLag);
  let out: f64 = yLead + (p.t1 / t2) * (yWash - yLead);
  p.leadLag = yLead;
  if (out > p.vsMax) out = p.vsMax;
  if (out < p.vsMin) out = p.vsMin;
  p.vStab = out;
  return out;
}

export class Regca1State {
  tg: f64;
  iqrmax: f64;
  iqrmin: f64;
  ipCmd: f64;
  iqCmd: f64;
  ipOut: f64;
  iqOut: f64;
}

export function regca1StepKernel(r: Regca1State, dt: f64, vtMag: f64): void {
  let tg: f64 = r.tg if r.tg > 1.0e-6 else 0.02;
  let lvplGain: f64 = ((vtMag - 0.5) / 0.4 if vtMag > 0.5 else 0.0) if vtMag < 0.9 else 1.0;
  let ipTarget: f64 = r.ipCmd * lvplGain;
  r.ipOut += (dt / tg) * (ipTarget - r.ipOut);
  let dIq: f64 = (r.iqCmd - r.iqOut) / tg;
  if (dIq > r.iqrmax) dIq = r.iqrmax;
  if (dIq < r.iqrmin) dIq = r.iqrmin;
  r.iqOut += dt * dIq;
}

export class GensalState {
  hSec: f64;
  dPu: f64;
  xd: f64;
  xq: f64;
  xdp: f64;
  td0p: f64;
  delta: f64;
  omegaPu: f64;
  eqp: f64;
  pePu: f64;
}

export function gensalStepKernel(
  g: GensalState,
  dt: f64,
  omegaBase: f64,
  pmPu: f64,
  efdPu: f64,
  idPu: f64,
  iqPu: f64,
  vtMag: f64,
  vtAng: f64
): void {
  let dDelta: f64 = omegaBase * (g.omegaPu - 1.0);
  let pe: f64 = vtMag * (idPu * sin(g.delta - vtAng) + iqPu * cos(g.delta - vtAng));
  g.pePu = pe;
  let twoH: f64 = (2.0 * g.hSec) if g.hSec > 1.0e-6 else 2.0;
  g.delta += dt * dDelta;
  g.omegaPu += dt * ((pmPu - pe - g.dPu * (g.omegaPu - 1.0)) / twoH);
  g.eqp += dt * ((efdPu - g.eqp - (g.xd - g.xdp) * idPu) / (g.td0p if g.td0p > 1.0e-6 else 1.0));
}

export class Reeca1State {
  kpq: f64;
  kiq: f64;
  pRef: f64;
  qRef: f64;
  iqInt: f64;
  ipCmd: f64;
  iqCmd: f64;
}

export function reeca1StepKernel(r: Reeca1State, dt: f64, vtMag: f64, qMeas: f64): void {
  let qErr: f64 = r.qRef - qMeas;
  r.iqInt += dt * r.kiq * qErr;
  r.iqCmd = r.kpq * qErr + r.iqInt;
  r.ipCmd = (r.pRef / vtMag) if vtMag > 0.1 else 0.0;
}

export function rmsMachineStepSingle(
  g: GenrouState,
  e: Esst1aState,
  gov: Tgov1State,
  vm: f64,
  va: f64,
  dt: f64,
  omegaBase: f64
): void {
  let pm: f64 = tgov1StepKernel(gov, dt, g.omegaPu);
  let efd: f64 = esst1aStepKernel(e, dt, vm);
  let vq: f64 = vm * cos(g.delta - va);
  let vd: f64 = vm * sin(g.delta - va);
  let id: f64 = ((g.eqp - vq) / g.xdp) if g.xdp > 1.0e-6 else 0.0;
  let iq: f64 = ((vd - g.edp) / g.xqp) if g.xqp > 1.0e-6 else 0.0;
  genrouStepKernel(g, dt, omegaBase, pm, efd, id, iq, vm, va);
}

// ============================================================================
// 2. CSMF Control & Coordinate Transform Primitives (PLL, abc <-> dq0)
// ============================================================================

export class PllState {
  kp: f64;
  ki: f64;
  omegaNom: f64;
  integrator: f64;
  theta: f64;
  freqHz: f64;
}

export function pllStepKernel(pll: PllState, dt: f64, va: f64, vb: f64, vc: f64): f64 {
  let th: f64 = pll.theta;
  let c0: f64 = cos(th);
  let s0: f64 = sin(th);
  let c1: f64 = cos(th - TWO_PI_OVER_3);
  let s1: f64 = sin(th - TWO_PI_OVER_3);
  let c2: f64 = cos(th + TWO_PI_OVER_3);
  let s2: f64 = sin(th + TWO_PI_OVER_3);
  let vq: f64 = (2.0 / 3.0) * (-va * s0 - vb * s1 - vc * s2);
  let vd: f64 = (2.0 / 3.0) * (va * c0 + vb * c1 + vc * c2);
  let err: f64 = vq;
  pll.integrator += dt * pll.ki * err;
  let omega: f64 = pll.omegaNom + pll.kp * err + pll.integrator;
  pll.theta += dt * omega;
  if (pll.theta > TAU) pll.theta -= TAU;
  if (pll.theta < 0.0) pll.theta += TAU;
  pll.freqHz = omega / TAU;
  return vd;
}

export function abcToDq0Kernel(va: f64, vb: f64, vc: f64, theta: f64, outDq0: f64*): void {
  let s0: f64 = sin(theta);
  let c0: f64 = cos(theta);
  let s1: f64 = sin(theta - TWO_PI_OVER_3);
  let c1: f64 = cos(theta - TWO_PI_OVER_3);
  let s2: f64 = sin(theta + TWO_PI_OVER_3);
  let c2: f64 = cos(theta + TWO_PI_OVER_3);
  unsafe {
    outDq0[0] = (2.0 / 3.0) * (va * c0 + vb * c1 + vc * c2);
    outDq0[1] = (2.0 / 3.0) * (-va * s0 - vb * s1 - vc * s2);
    outDq0[2] = (1.0 / 3.0) * (va + vb + vc);
  }
}

export function dq0ToAbcKernel(vd: f64, vq: f64, v0: f64, theta: f64, outAbc: f64*): void {
  let s0: f64 = sin(theta);
  let c0: f64 = cos(theta);
  let s1: f64 = sin(theta - TWO_PI_OVER_3);
  let c1: f64 = cos(theta - TWO_PI_OVER_3);
  let s2: f64 = sin(theta + TWO_PI_OVER_3);
  let c2: f64 = cos(theta + TWO_PI_OVER_3);
  unsafe {
    outAbc[0] = vd * c0 - vq * s0 + v0;
    outAbc[1] = vd * c1 - vq * s1 + v0;
    outAbc[2] = vd * c2 - vq * s2 + v0;
  }
}

// ============================================================================
// 3. Outer Tap/Shunt Controls, 3-Phase Coupled RL, ULM Convolution, IEEET1, REPCA1
// ============================================================================

// Decoupled SoA shunt control kernel (avoids importing PowerFlowSolver from 9A).
export function emtAdjustTapsAndShuntsKernel(
  nBuses: i32,
  busType: i32*,
  vm: f64*,
  bShuntPu: f64*,
  vMinPu: f64,
  vMaxPu: f64,
  shuntStepPu: f64
): bool {
  let changed: bool = false;
  unsafe {
    for (let i: i32 = 0; i < nBuses; i += 1) {
      if (busType[i] == 2) {
        let v: f64 = vm[i];
        if (v < vMinPu) {
          bShuntPu[i] += shuntStepPu;
          changed = true;
        } else if (v > vMaxPu) {
          bShuntPu[i] -= shuntStepPu;
          changed = true;
        }
      }
    }
  }
  return changed;
}

export class UlmPoleFilter {
  alpha: f64;
  beta: f64;
  state: f64;
}

export function ulmPoleStepKernel(f: UlmPoleFilter, xIn: f64): f64 {
  let y: f64 = f.alpha * f.state + f.beta * xIn;
  f.state = y;
  return y;
}

export function emtAddCoupledRl3PhKernel(
  s: EmtSolver,
  fromA: i32,
  fromB: i32,
  fromC: i32,
  toA: i32,
  toB: i32,
  toC: i32,
  rSelf: f64,
  lSelf: f64,
  lMut: f64
): void {
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromA, toA, rSelf, lSelf, 0.0);
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromB, toB, rSelf, lSelf, 0.0);
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromC, toC, rSelf, lSelf, 0.0);
  if (abs(lMut) > 1.0e-9) {
    emtAddBranchKernel(s, EmtBranchKind.Inductor, fromA, fromB, 0.0, lMut, 0.0);
    emtAddBranchKernel(s, EmtBranchKind.Inductor, fromB, fromC, 0.0, lMut, 0.0);
  }
}

export class Ieeet1State {
  ka: f64;
  ta: f64;
  ke: f64;
  te: f64;
  vrMax: f64;
  vrMin: f64;
  vRef: f64;
  vr: f64;
  efd: f64;
}

export function ieeet1StepKernel(e: Ieeet1State, dt: f64, vtMag: f64): f64 {
  let err: f64 = e.vRef - vtMag;
  let ta: f64 = e.ta if e.ta > 1.0e-6 else 0.05;
  let te: f64 = e.te if e.te > 1.0e-6 else 0.5;
  let vrNext: f64 = e.vr + (dt / ta) * (e.ka * err - e.vr);
  if (vrNext > e.vrMax) vrNext = e.vrMax;
  if (vrNext < e.vrMin) vrNext = e.vrMin;
  e.vr = vrNext;
  e.efd += (dt / te) * (vrNext - e.ke * e.efd);
  return e.efd;
}

export class Repca1State {
  kp: f64;
  ki: f64;
  vRef: f64;
  qMax: f64;
  qMin: f64;
  qInt: f64;
  qOut: f64;
}

export function repca1StepKernel(r: Repca1State, dt: f64, vtMag: f64): f64 {
  let err: f64 = r.vRef - vtMag;
  r.qInt += dt * r.ki * err;
  let q: f64 = r.kp * err + r.qInt;
  if (q > r.qMax) q = r.qMax;
  if (q < r.qMin) q = r.qMin;
  r.qOut = q;
  return q;
}
