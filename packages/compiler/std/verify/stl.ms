// SPDX-License-Identifier: AGPL-3.0-or-later
// Signal Temporal Logic (STL) Quantitative Robustness Monitor for Simulation Trajectories.

import { stdAlloc } from "../alloc/arena";
import { fmax, fmin } from "../math/elementary";

export enum StlSign {
  Violated = -1,
  Boundary = 0,
  Satisfied = 1,
}

export function stlClassify(robustness: f64): StlSign {
  if (robustness > 0.0) return StlSign.Satisfied;
  if (robustness < 0.0) return StlSign.Violated;
  return StlSign.Boundary;
}

export struct StlSignal {
  timesPtr: ptr<f64>;
  robPtr: ptr<f64>;
  count: i32;

  fromBuffers(timesPtr: ptr<f64>, robPtr: ptr<f64>, len: i32): ptr<StlSignal> {
    let p: usize = stdAlloc(sizeof(StlSignal) as i32);
    let s: ptr<StlSignal> = p as ptr<StlSignal>;
    s.timesPtr = timesPtr;
    s.robPtr = robPtr;
    s.count = len if len > 0 else 0;
    return s;
  }

  len(): i32 {
    return this.count if (this as usize) != (0usize) else 0;
  }

  always(tStart: f64, tEnd: f64): f64 {
    if ((this as usize) == (0usize)) return 0.0;
    return stlAlways(this.timesPtr, this.robPtr, this.count, tStart, tEnd);
  }

  eventually(tStart: f64, tEnd: f64): f64 {
    if ((this as usize) == (0usize)) return 0.0;
    return stlEventually(this.timesPtr, this.robPtr, this.count, tStart, tEnd);
  }

  classifyAlways(tStart: f64, tEnd: f64): StlSign {
    return stlClassify(this.always(tStart, tEnd));
  }

  classifyEventually(tStart: f64, tEnd: f64): StlSign {
    return stlClassify(this.eventually(tStart, tEnd));
  }
}

// Signal value > threshold robustness: val - thresh
export function stlGt(val: f64, thresh: f64): f64 {
  return val - thresh;
}

// Signal value < threshold robustness: thresh - val
export function stlLt(val: f64, thresh: f64): f64 {
  return thresh - val;
}

export function stlNot(r: f64): f64 {
  return -r;
}

export function stlAnd(a: f64, b: f64): f64 {
  return fmin(a, b);
}

export function stlOr(a: f64, b: f64): f64 {
  return fmax(a, b);
}

// Globally G_[tStart, tEnd] (rob[i] >= 0) over sampled trajectory (tPtr, robPtr, len).
export function stlAlways(tPtr: ptr<f64>, robPtr: ptr<f64>, len: i32, tStart: f64, tEnd: f64): f64 {
  let minRob: f64 = 1e30;
  let found: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let t: f64 = tPtr[i];
    if (t >= tStart && t <= tEnd) {
      if (!found || robPtr[i] < minRob) minRob = robPtr[i];
      found = true;
    }
  }
  return minRob if found else 0.0;
}

// Eventually F_[tStart, tEnd] (rob[i] >= 0) over sampled trajectory (tPtr, robPtr, len).
export function stlEventually(tPtr: ptr<f64>, robPtr: ptr<f64>, len: i32, tStart: f64, tEnd: f64): f64 {
  let maxRob: f64 = -1e30;
  let found: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let t: f64 = tPtr[i];
    if (t >= tStart && t <= tEnd) {
      if (!found || robPtr[i] > maxRob) maxRob = robPtr[i];
      found = true;
    }
  }
  return maxRob if found else 0.0;
}
