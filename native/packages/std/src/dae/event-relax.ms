// SPDX-License-Identifier: AGPL-3.0-or-later
// Hybrid Zero-Crossing Detection, Event Localization & Smooth Event Relaxation.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import { abs, exp, log, tanh } from "../core/math";
import { DaeModel, daeEvalExpr } from "./dae-model";

// Smooth Heaviside step approximating (x >= 0 ? 1 : 0) with steepness k > 0.
export function daeSmoothStep(x: f64, k: f64): f64 {
  return 0.5 * (1.0 + tanh(k * x));
}

// Smooth differentiable `if cond >= 0 then a else b`.
export function daeSmoothIf(cond: f64, a: f64, b: f64, k: f64): f64 {
  let w: f64 = daeSmoothStep(cond, k);
  return w * a + (1.0 - w) * b;
}

// Smooth Log-Sum-Exp maximum with sharpness k > 0.
export function daeSmoothMax(a: f64, b: f64, k: f64): f64 {
  let hi: f64 = a if a > b else b;
  let lo: f64 = b if a > b else a;
  return hi + log(1.0 + exp(-k * (hi - lo))) / k;
}

// Smooth minimum with sharpness k > 0.
export function daeSmoothMin(a: f64, b: f64, k: f64): f64 {
  return -daeSmoothMax(-a, -b, k);
}

export class EventState {
  nZc: i32;
  prevVals: f64*;
  currVals: f64*;
  eventFlags: i32*;
  triggeredCount: i32;
  eventTime: f64;
}

export function daeEventStateNew(nZc: i32): EventState {
  let ev: EventState = new EventState();
  ev.nZc = nZc if nZc > 0 else 0;
  let sz: i32 = nZc if nZc > 0 else 1;
  unsafe {
    ev.prevVals = allocUninit((sz as usize) * 8usize) as f64*;
    ev.currVals = allocUninit((sz as usize) * 8usize) as f64*;
    ev.eventFlags = allocUninit((sz as usize) * 4usize) as i32*;
    fillBytes(ev.prevVals as usize, 0u8, (sz as usize) * 8usize);
    fillBytes(ev.currVals as usize, 0u8, (sz as usize) * 8usize);
    fillBytes(ev.eventFlags as usize, 0u8, (sz as usize) * 4usize);
  }
  ev.triggeredCount = 0;
  ev.eventTime = 0.0;
  return ev;
}

// Evaluates all zero-crossing indicator expressions registered on `m`.
export function daeEvalZeroCrossings(
  m: DaeModel,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  outVals: f64*
): i32 {
  for (let i: i32 = 0; i < m.zcCount; i += 1) {
    let eId: i32 = -1;
    unsafe { eId = m.zcExpr[i]; }
    let v: f64 = daeEvalExpr(m, eId, x, dx, t, prevX);
    unsafe { outVals[i] = v; }
  }
  return m.zcCount;
}

// Detects sign changes between prevVals and currVals (ignoring tiny jitter <= tol).
// Returns count of triggered zero-crossings; sets ev.eventFlags[i] = +1 (rising) or -1 (falling).
export function daeDetectZeroCrossings(ev: EventState, prevVals: f64*, currVals: f64*, tol: f64): i32 {
  let count: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < ev.nZc; i += 1) {
      let g0: f64 = prevVals[i];
      let g1: f64 = currVals[i];
      ev.prevVals[i] = g0;
      ev.currVals[i] = g1;
      if (g0 > tol && g1 <= 0.0) {
        ev.eventFlags[i] = -1;
        count += 1;
      } else if (g0 < -tol && g1 >= 0.0) {
        ev.eventFlags[i] = 1;
        count += 1;
      } else {
        ev.eventFlags[i] = 0;
      }
    }
  }
  ev.triggeredCount = count;
  return count;
}

// Regula-falsi / linear interpolation estimate of zero crossing time inside [t0, t1].
export function daeLocalizeEventTime(t0: f64, g0: f64, t1: f64, g1: f64): f64 {
  let denom: f64 = g1 - g0;
  if (abs(denom) < 1.0e-18) return 0.5 * (t0 + t1);
  let frac: f64 = -g0 / denom;
  if (frac < 0.0) frac = 0.0;
  if (frac > 1.0) frac = 1.0;
  return t0 + frac * (t1 - t0);
}

// Bisects zero-crossing indicator `zcIdx` on [t0, t1] using linear interpolation of state.
export function daeEventBisect(
  m: DaeModel,
  zcIdx: i32,
  t0: f64,
  t1: f64,
  x0: f64*,
  x1: f64*,
  dx0: f64*,
  dx1: f64*,
  prevX: f64*,
  tol: f64,
  maxIters: i32
): f64 {
  if (zcIdx < 0 || zcIdx >= m.zcCount) return 0.5 * (t0 + t1);
  let eId: i32 = -1;
  unsafe { eId = m.zcExpr[zcIdx]; }
  let nv: i32 = m.varCount;
  let xMid: f64* = 0 as f64*;
  let dxMid: f64* = 0 as f64*;
  unsafe {
    xMid = allocUninit((nv as usize) * 8usize) as f64*;
    dxMid = allocUninit((nv as usize) * 8usize) as f64*;
  }

  let lo: f64 = t0;
  let hi: f64 = t1;
  let dtSpan: f64 = t1 - t0;
  if (abs(dtSpan) < 1.0e-18) return t0;

  let gLo: f64 = daeEvalExpr(m, eId, x0, dx0, t0, prevX);
  let lim: i32 = maxIters if maxIters > 0 else 40;
  let effTol: f64 = tol if tol > 0.0 else 1.0e-12;

  for (let it: i32 = 0; it < lim; it += 1) {
    let tMid: f64 = 0.5 * (lo + hi);
    if (abs(hi - lo) <= effTol) return tMid;
    let s: f64 = (tMid - t0) / dtSpan;
    let oms: f64 = 1.0 - s;
    unsafe {
      for (let i: i32 = 0; i < nv; i += 1) {
        xMid[i] = oms * x0[i] + s * x1[i];
        dxMid[i] = oms * dx0[i] + s * dx1[i];
      }
    }
    let gMid: f64 = daeEvalExpr(m, eId, xMid, dxMid, tMid, prevX);
    if (abs(gMid) <= effTol) return tMid;
    if ((gLo > 0.0 && gMid > 0.0) || (gLo < 0.0 && gMid < 0.0)) {
      lo = tMid;
      gLo = gMid;
    } else {
      hi = tMid;
    }
  }
  return 0.5 * (lo + hi);
}
