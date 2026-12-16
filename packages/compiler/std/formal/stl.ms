// SPDX-License-Identifier: AGPL-3.0-or-later
// Signal Temporal Logic (STL) Quantitative Robustness Monitor for Simulation Trajectories.

import { stdAlloc } from "../alloc/arena";
import { fmax, fmin } from "../math/elementary";

export enum StlSign {
  Violated = -1,
  Boundary = 0,
  Satisfied = 1,
}

export fn stlClassify(robustness: f64): StlSign {
  if (robustness > 0.0) return StlSign.Satisfied;
  if (robustness < 0.0) return StlSign.Violated;
  return StlSign.Boundary;
}

export struct StlSignal {
  timesPtr: ptr<f64>;
  robPtr: ptr<f64>;
  count: i32;

  fn fromBuffers(timesPtr: ptr<f64>, robPtr: ptr<f64>, len: i32): ptr<StlSignal> {
    let p: usize = stdAlloc(sizeof(StlSignal) as i32);
    let s: ptr<StlSignal> = p as ptr<StlSignal>;
    s.timesPtr = timesPtr;
    s.robPtr = robPtr;
    s.count = len > 0 ? len : 0;
    return s;
  }

  fn len(self: ptr<StlSignal>): i32 {
    return (self as usize) != (0 as usize) ? self.count : 0;
  }

  fn always(self: ptr<StlSignal>, tStart: f64, tEnd: f64): f64 {
    if ((self as usize) == (0 as usize)) return 0.0;
    return stlAlways(self.timesPtr, self.robPtr, self.count, tStart, tEnd);
  }

  fn eventually(self: ptr<StlSignal>, tStart: f64, tEnd: f64): f64 {
    if ((self as usize) == (0 as usize)) return 0.0;
    return stlEventually(self.timesPtr, self.robPtr, self.count, tStart, tEnd);
  }

  fn classifyAlways(self: ptr<StlSignal>, tStart: f64, tEnd: f64): StlSign {
    return stlClassify(self.always(tStart, tEnd));
  }

  fn classifyEventually(self: ptr<StlSignal>, tStart: f64, tEnd: f64): StlSign {
    return stlClassify(self.eventually(tStart, tEnd));
  }
}

// Signal value > threshold robustness: val - thresh
export fn stlGt(val: f64, thresh: f64): f64 {
  return val - thresh;
}

// Signal value < threshold robustness: thresh - val
export fn stlLt(val: f64, thresh: f64): f64 {
  return thresh - val;
}

export fn stlNot(r: f64): f64 {
  return -r;
}

export fn stlAnd(a: f64, b: f64): f64 {
  return fmin(a, b);
}

export fn stlOr(a: f64, b: f64): f64 {
  return fmax(a, b);
}

// Globally G_[tStart, tEnd] (rob[i] >= 0) over sampled trajectory (tPtr, robPtr, len).
export fn stlAlways(tPtr: ptr<f64>, robPtr: ptr<f64>, len: i32, tStart: f64, tEnd: f64): f64 {
  let minRob: f64 = 1e30;
  let found: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let t: f64 = tPtr[i];
    if (t >= tStart && t <= tEnd) {
      if (!found || robPtr[i] < minRob) minRob = robPtr[i];
      found = true;
    }
  }
  return found ? minRob : 0.0;
}

// Eventually F_[tStart, tEnd] (rob[i] >= 0) over sampled trajectory (tPtr, robPtr, len).
export fn stlEventually(tPtr: ptr<f64>, robPtr: ptr<f64>, len: i32, tStart: f64, tEnd: f64): f64 {
  let maxRob: f64 = -1e30;
  let found: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let t: f64 = tPtr[i];
    if (t >= tStart && t <= tEnd) {
      if (!found || robPtr[i] > maxRob) maxRob = robPtr[i];
      found = true;
    }
  }
  return found ? maxRob : 0.0;
}
