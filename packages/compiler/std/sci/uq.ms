// SPDX-License-Identifier: AGPL-3.0-or-later
// Uncertainty Quantification & Global Sensitivity:
// - Sample Mean & Variance
// - Jansen First-Order Sobol Sensitivity Index Estimator
// - Unscented Transform Mean & Covariance

import { stdAlloc } from "../alloc/arena";
import { sqrtF64 } from "../math/elementary";

export enum UqMethod {
  MonteCarlo = 0,
  SobolJansen = 1,
  UnscentedTransform = 2
}

export struct UqSummary {
  method: UqMethod;
  sampleCount: i32;
  mean: f64;
  variance: f64;
  stdDev: f64;
  sobolS1: f64;
}

export struct UqAnalyzer {
  method: UqMethod;
  count: i32;
  mean: f64;
  m2: f64;
  sobolIndex: f64;

  fn create(method: UqMethod): ptr<UqAnalyzer> {
    let a: ptr<UqAnalyzer> = stdAlloc(sizeof(UqAnalyzer) as i32) as ptr<UqAnalyzer>;
    a.method = method;
    a.count = 0;
    a.mean = 0.0;
    a.m2 = 0.0;
    a.sobolIndex = 0.0;
    return a;
  }

  fn reset(self: ptr<UqAnalyzer>): void {
    self.count = 0;
    self.mean = 0.0;
    self.m2 = 0.0;
    self.sobolIndex = 0.0;
  }

  fn pushSample(self: ptr<UqAnalyzer>, val: f64): void {
    self.count += 1;
    let delta: f64 = val - self.mean;
    self.mean += delta / (self.count as f64);
    let delta2: f64 = val - self.mean;
    self.m2 += delta * delta2;
  }

  fn computeMeanVar(self: ptr<UqAnalyzer>, vals: ptr<f64>, n: i32): UqSummary {
    self.reset();
    for (let i: i32 = 0; i < n; i += 1) {
      self.pushSample(vals[i]);
    }
    return self.summary();
  }

  fn computeSobolFirstOrder(
    self: ptr<UqAnalyzer>,
    yA: ptr<f64>,
    yB: ptr<f64>,
    yABi: ptr<f64>,
    n: i32
  ): f64 {
    let s: f64 = uqSobolFirstOrder(yA, yB, yABi, n);
    self.sobolIndex = s;
    return s;
  }

  fn summary(self: ptr<UqAnalyzer>): UqSummary {
    let variance: f64 = self.count > 1 ? (self.m2 / ((self.count - 1) as f64)) : 0.0;
    return UqSummary {
      method: self.method,
      sampleCount: self.count,
      mean: self.mean,
      variance: variance,
      stdDev: sqrtF64(variance > 0.0 ? variance : 0.0),
      sobolS1: self.sobolIndex,
    };
  }
}

@no_gc
export fn uqMeanVar(vals: ptr<f64>, n: i32, outMean: ptr<f64>, outVar: ptr<f64>): void {
  if (n <= 0) {
    outMean[0] = 0.0;
    outVar[0] = 0.0;
    return;
  }
  let sum: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) sum += vals[i];
  let mean: f64 = sum / (n as f64);
  let vSum: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let d: f64 = vals[i] - mean;
    vSum += d * d;
  }
  outMean[0] = mean;
  outVar[0] = n > 1 ? (vSum / ((n - 1) as f64)) : 0.0;
}

// Jansen (1999) First-Order Sobol Sensitivity Index S_i = 1 - (1/(2N) * sum((yB - yAB_i)^2)) / Var(Y).
export fn uqSobolFirstOrder(yA: ptr<f64>, yB: ptr<f64>, yABi: ptr<f64>, n: i32): f64 {
  if (n <= 1) return 0.0;
  let meanPtr: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let varPtr: ptr<f64> = stdAlloc(8) as ptr<f64>;
  uqMeanVar(yA, n, meanPtr, varPtr);
  let totalVar: f64 = varPtr[0];
  if (totalVar <= 1e-18) return 0.0;

  let diffSq: f64 = 0.0;
  for (let k: i32 = 0; k < n; k += 1) {
    let d: f64 = yB[k] - yABi[k];
    diffSq += d * d;
  }
  let s: f64 = 1.0 - (diffSq / (2.0 * (n as f64))) / totalVar;
  if (s < 0.0) return 0.0;
  if (s > 1.0) return 1.0;
  return s;
}
