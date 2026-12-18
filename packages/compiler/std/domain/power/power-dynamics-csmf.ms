// SPDX-License-Identifier: AGPL-3.0-or-later
// RMS Dynamic Block Kernels, CSMF PLL/abc-dq0, & ULM Convolution (re-exported by std/domain/power/power-systems.ms).

// Zero-GC Power Systems & Grid Simulation Kernels:
// - PowerFlowSolver: AC Newton-Raphson & DC Power Flow with SoA Y-bus (dense + CSR)
// - DcOpfSolver & AcOpfResult: Economic Dispatch, PTDF/LODF & Thermal-Constrained DC-OPF / AC-OPF
// - EmtSolver: Dommel Trapezoidal Companion-Circuit Electromagnetic Transients Solver
// - ProtectionRelay: Mho / Quadrilateral Distance Protection (Zone1/2/3) & IEEE 1584 Arc-Flash
// - ReliabilityAnalyzer: Radial Distribution FMEA & IEEE 1366 SAIFI/SAIDI/CAIDI/ENS Indices

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../../alloc/arena";
import { ScratchPool } from "../../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../../linalg/linalg";
import { csrSolveLdltF64, csrSolveLuF64 } from "../../linalg/sparse_lu";
import { CsrMatrix, csrFromDense } from "../../math/sparse-matrix";
import {
  cosF64,
  fabs,
  fmax,
  fmin,
  log10F64,
  MATH_PI,
  MATH_TWO_PI,
  powF64,
  sinF64,
  sqrtF64,
} from "../../math/elementary";
export * from "./power-flow";

// ============================================================================
// 6. RMS / Transient Stability Dynamic Block Kernels (PSS/E GENROU/ESST1A/TGOV1)
// ============================================================================

export struct GenrouState {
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

@no_gc
export function genrouStepKernel(
  g: ptr<GenrouState>,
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
  let pe: f64 = vtMag * (idPu * sinF64(g.delta - vtAng) + iqPu * cosF64(g.delta - vtAng));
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

export struct Esst1aState {
  ka: f64;
  ta: f64;
  vrMin: f64;
  vrMax: f64;
  vRef: f64;
  efd: f64;
}

@no_gc
export function esst1aStepKernel(e: ptr<Esst1aState>, dt: f64, vtMag: f64): f64 {
  let err: f64 = e.vRef - vtMag;
  let ta: f64 = e.ta if e.ta > 1.0e-6 else 0.02;
  let nextEfd: f64 = e.efd + (dt / ta) * (e.ka * err - e.efd);
  if (nextEfd > e.vrMax) nextEfd = e.vrMax;
  if (nextEfd < e.vrMin) nextEfd = e.vrMin;
  e.efd = nextEfd;
  return nextEfd;
}

export struct Tgov1State {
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

@no_gc
export function tgov1StepKernel(gov: ptr<Tgov1State>, dt: f64, omegaPu: f64): f64 {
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

@no_gc
export function genrouInitFromPowerFlow(
  g: ptr<GenrouState>,
  vmPu: f64,
  vaRad: f64,
  pGenPu: f64,
  qGenPu: f64
): f64 {
  let vt: f64 = vmPu if vmPu > 1.0e-4 else 1.0;
  let vr: f64 = vt * cosF64(vaRad);
  let vi: f64 = vt * sinF64(vaRad);
  let iRe: f64 = (pGenPu * vr + qGenPu * vi) / (vt * vt);
  let iIm: f64 = (pGenPu * vi - qGenPu * vr) / (vt * vt);
  // Internal voltage behind Xq for rotor angle delta
  let eqr: f64 = vr - g.xq * iIm;
  let eqi: f64 = vi + g.xq * iRe;
  let delta: f64 = vaRad;
  if (fabs(eqr) > 1.0e-9) {
    // Small-angle / atan approximation when atan2 isn't imported
    let num: f64 = eqi * cosF64(vaRad) - eqr * sinF64(vaRad);
    let den: f64 = eqr * cosF64(vaRad) + eqi * sinF64(vaRad);
    if (fabs(den) > 1.0e-9) delta = vaRad + (num / den);
  }
  g.delta = delta;
  g.omegaPu = 1.0;
  g.pePu = pGenPu;
  let id: f64 = iRe * sinF64(delta) - iIm * cosF64(delta);
  let iq: f64 = iRe * cosF64(delta) + iIm * sinF64(delta);
  let vq: f64 = vt * cosF64(delta - vaRad);
  let vd: f64 = vt * sinF64(delta - vaRad);
  g.eqp = vq + g.xdp * id;
  g.edp = vd - g.xqp * iq;
  return g.eqp + (g.xd - g.xdp) * id; // returns steady-state Efd0
}

export struct Pss2aState {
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

@no_gc
export function pss2aStepKernel(p: ptr<Pss2aState>, dt: f64, omegaPu: f64): f64 {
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

export struct Regca1State {
  tg: f64;
  iqrmax: f64;
  iqrmin: f64;
  ipCmd: f64;
  iqCmd: f64;
  ipOut: f64;
  iqOut: f64;
}

@no_gc
export function regca1StepKernel(r: ptr<Regca1State>, dt: f64, vtMag: f64): void {
  let tg: f64 = r.tg if r.tg > 1.0e-6 else 0.02;
  // Low-voltage active current management (LVPL)
  let lvplGain: f64 = ((vtMag - 0.5) / 0.4 if vtMag > 0.5 else 0.0) if vtMag < 0.9 else 1.0;
  let ipTarget: f64 = r.ipCmd * lvplGain;
  r.ipOut += (dt / tg) * (ipTarget - r.ipOut);
  let dIq: f64 = (r.iqCmd - r.iqOut) / tg;
  if (dIq > r.iqrmax) dIq = r.iqrmax;
  if (dIq < r.iqrmin) dIq = r.iqrmin;
  r.iqOut += dt * dIq;
}

export struct GensalState {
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

@no_gc
export function gensalStepKernel(
  g: ptr<GensalState>,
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
  let pe: f64 = vtMag * (idPu * sinF64(g.delta - vtAng) + iqPu * cosF64(g.delta - vtAng));
  g.pePu = pe;
  let twoH: f64 = (2.0 * g.hSec) if g.hSec > 1.0e-6 else 2.0;
  g.delta += dt * dDelta;
  g.omegaPu += dt * ((pmPu - pe - g.dPu * (g.omegaPu - 1.0)) / twoH);
  g.eqp += dt * ((efdPu - g.eqp - (g.xd - g.xdp) * idPu) / (g.td0p if g.td0p > 1.0e-6 else 1.0));
}

export struct Reeca1State {
  kpq: f64;
  kiq: f64;
  pRef: f64;
  qRef: f64;
  iqInt: f64;
  ipCmd: f64;
  iqCmd: f64;
}

@no_gc
export function reeca1StepKernel(r: ptr<Reeca1State>, dt: f64, vtMag: f64, qMeas: f64): void {
  let qErr: f64 = r.qRef - qMeas;
  r.iqInt += dt * r.kiq * qErr;
  r.iqCmd = r.kpq * qErr + r.iqInt;
  r.ipCmd = (r.pRef / vtMag) if vtMag > 0.1 else 0.0;
}

@no_gc
export function rmsMultiMachineStepKernel(
  nMachines: i32,
  gens: ptr<GenrouState>,
  excs: ptr<Esst1aState>,
  govs: ptr<Tgov1State>,
  vtMags: ptr<f64>,
  vtAngs: ptr<f64>,
  dt: f64,
  omegaBase: f64
): void {
  for (let i: i32 = 0; i < nMachines; i += 1) {
    let g: ptr<GenrouState> = ((gens as usize) + ((i * (sizeof(GenrouState) as i32)) as usize)) as ptr<GenrouState>;
    let e: ptr<Esst1aState> = ((excs as usize) + ((i * (sizeof(Esst1aState) as i32)) as usize)) as ptr<Esst1aState>;
    let gov: ptr<Tgov1State> = ((govs as usize) + ((i * (sizeof(Tgov1State) as i32)) as usize)) as ptr<Tgov1State>;
    let vm: f64 = vtMags[i];
    let va: f64 = vtAngs[i];
    let pm: f64 = tgov1StepKernel(gov, dt, g.omegaPu);
    let efd: f64 = esst1aStepKernel(e, dt, vm);
    let vq: f64 = vm * cosF64(g.delta - va);
    let vd: f64 = vm * sinF64(g.delta - va);
    let id: f64 = ((g.eqp - vq) / g.xdp) if g.xdp > 1.0e-6 else 0.0;
    let iq: f64 = ((vd - g.edp) / g.xqp) if g.xqp > 1.0e-6 else 0.0;
    genrouStepKernel(g, dt, omegaBase, pm, efd, id, iq, vm, va);
  }
}

// ============================================================================
// 7. CSMF Control & Coordinate Transform Primitives (PLL, abc <-> dq0)
// ============================================================================

export struct PllState {
  kp: f64;
  ki: f64;
  omegaNom: f64;
  integrator: f64;
  theta: f64;
  freqHz: f64;
}

@no_gc
export function pllStepKernel(
  pll: ptr<PllState>,
  dt: f64,
  va: f64,
  vb: f64,
  vc: f64
): f64 {
  let th: f64 = pll.theta;
  let c0: f64 = cosF64(th);
  let s0: f64 = sinF64(th);
  let c1: f64 = cosF64(th - 2.0943951023931953);
  let s1: f64 = sinF64(th - 2.0943951023931953);
  let c2: f64 = cosF64(th + 2.0943951023931953);
  let s2: f64 = sinF64(th + 2.0943951023931953);
  let vq: f64 = (2.0 / 3.0) * (-va * s0 - vb * s1 - vc * s2);
  let vd: f64 = (2.0 / 3.0) * (va * c0 + vb * c1 + vc * c2);
  let err: f64 = vq;
  pll.integrator += dt * pll.ki * err;
  let omega: f64 = pll.omegaNom + pll.kp * err + pll.integrator;
  pll.theta += dt * omega;
  if (pll.theta > MATH_TWO_PI) pll.theta -= MATH_TWO_PI;
  if (pll.theta < 0.0) pll.theta += MATH_TWO_PI;
  pll.freqHz = omega / MATH_TWO_PI;
  return vd;
}

@no_gc
export function abcToDq0Kernel(
  va: f64,
  vb: f64,
  vc: f64,
  theta: f64,
  outDq0: ptr<f64>
): void {
  let s0: f64 = sinF64(theta);
  let c0: f64 = cosF64(theta);
  let s1: f64 = sinF64(theta - 2.0943951023931953);
  let c1: f64 = cosF64(theta - 2.0943951023931953);
  let s2: f64 = sinF64(theta + 2.0943951023931953);
  let c2: f64 = cosF64(theta + 2.0943951023931953);
  outDq0[0] = (2.0 / 3.0) * (va * c0 + vb * c1 + vc * c2);
  outDq0[1] = (2.0 / 3.0) * (-va * s0 - vb * s1 - vc * s2);
  outDq0[2] = (1.0 / 3.0) * (va + vb + vc);
}

@no_gc
export function dq0ToAbcKernel(
  vd: f64,
  vq: f64,
  v0: f64,
  theta: f64,
  outAbc: ptr<f64>
): void {
  let s0: f64 = sinF64(theta);
  let c0: f64 = cosF64(theta);
  let s1: f64 = sinF64(theta - 2.0943951023931953);
  let c1: f64 = cosF64(theta - 2.0943951023931953);
  let s2: f64 = sinF64(theta + 2.0943951023931953);
  let c2: f64 = cosF64(theta + 2.0943951023931953);
  outAbc[0] = vd * c0 - vq * s0 + v0;
  outAbc[1] = vd * c1 - vq * s1 + v0;
  outAbc[2] = vd * c2 - vq * s2 + v0;
}

// ============================================================================
// 8. Outer Tap/Shunt Controls, 3-Phase Coupled RL, & ULM Rational Convolution
// ============================================================================

@no_gc
export function pfAdjustTapsAndShuntsKernel(
  pf: ptr<PowerFlowSolver>,
  vMinPu: f64,
  vMaxPu: f64,
  shuntStepPu: f64
): bool {
  let changed: bool = false;
  for (let i: i32 = 0; i < pf.nBuses; i += 1) {
    if (pf.busType[i] == 2) {
      let vm: f64 = pf.vm[i];
      if (vm < vMinPu) {
        pf.bShuntPu[i] += shuntStepPu;
        changed = true;
      } else if (vm > vMaxPu) {
        pf.bShuntPu[i] -= shuntStepPu;
        changed = true;
      }
    }
  }
  return changed;
}

export struct UlmPoleFilter {
  alpha: f64;
  beta: f64;
  state: f64;
}

@no_gc
export function ulmPoleStepKernel(f: ptr<UlmPoleFilter>, xIn: f64): f64 {
  let y: f64 = f.alpha * f.state + f.beta * xIn;
  f.state = y;
  return y;
}

@no_gc
export function emtAddCoupledRl3PhKernel(
  s: ptr<EmtSolver>,
  fromA: EmtNodeId,
  fromB: EmtNodeId,
  fromC: EmtNodeId,
  toA: EmtNodeId,
  toB: EmtNodeId,
  toC: EmtNodeId,
  rSelf: f64,
  lSelf: f64,
  lMut: f64
): void {
  // Stamp 3 phase self-RL branches and mutual coupling paths
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromA, toA, rSelf, lSelf, 0.0);
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromB, toB, rSelf, lSelf, 0.0);
  emtAddBranchKernel(s, EmtBranchKind.SeriesRl, fromC, toC, rSelf, lSelf, 0.0);
  if (fabs(lMut) > 1.0e-9) {
    emtAddBranchKernel(s, EmtBranchKind.Inductor, fromA, fromB, 0.0, lMut, 0.0);
    emtAddBranchKernel(s, EmtBranchKind.Inductor, fromB, fromC, 0.0, lMut, 0.0);
  }
}

export struct Ieeet1State {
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

@no_gc
export function ieeet1StepKernel(e: ptr<Ieeet1State>, dt: f64, vtMag: f64): f64 {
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

export struct Repca1State {
  kp: f64;
  ki: f64;
  vRef: f64;
  qMax: f64;
  qMin: f64;
  qInt: f64;
  qOut: f64;
}

@no_gc
export function repca1StepKernel(r: ptr<Repca1State>, dt: f64, vtMag: f64): f64 {
  let err: f64 = r.vRef - vtMag;
  r.qInt += dt * r.ki * err;
  let q: f64 = r.kp * err + r.qInt;
  if (q > r.qMax) q = r.qMax;
  if (q < r.qMin) q = r.qMin;
  r.qOut = q;
  return q;
}

