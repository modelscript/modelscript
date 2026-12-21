// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight timing benchmark helper (`@modelscript/std/test/bench`).
import { sortSlice } from "@modelscript/std/coll/sort";
import { sqrt } from "@modelscript/std/core/math";
import { alloc } from "@modelscript/std/mem/arena";
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { String } from "@modelscript/std/text/string";

export struct BenchResult {
  name: String;
  iterations: i64;
  totalNs: i64;
  avgNs: f64;
}

export function runBench(name: String, iterations: i64, fn: () => void): BenchResult {
  if (iterations <= (0 as i64)) {
    return BenchResult {
      name: name,
      iterations: 0 as i64,
      totalNs: 0 as i64,
      avgNs: 0.0,
    };
  }
  let start = monotonicNowNs() as i64;
  for (let i: i64 = 0 as i64; i < iterations; i += (1 as i64)) {
    fn();
  }
  let end = monotonicNowNs() as i64;
  let totalNs = (end - start) if end >= start else (0 as i64);
  let avgNs = (totalNs as f64) / (iterations as f64);
  return BenchResult {
    name: name,
    iterations: iterations,
    totalNs: totalNs,
    avgNs: avgNs,
  };
}

export struct BenchStats {
  name: String;
  iterations: i64;
  totalNs: i64;
  minNs: i64;
  maxNs: i64;
  meanNs: f64;
  opsPerSec: f64;
  medianNs: u64;
  p95Ns: u64;
  stddevNs: f64;
}

export function runBenchStats(name: String, iterations: i64, fn: () => void): BenchStats {
  if (iterations <= (0 as i64)) {
    return BenchStats {
      name: name,
      iterations: 0 as i64,
      totalNs: 0 as i64,
      minNs: 0 as i64,
      maxNs: 0 as i64,
      meanNs: 0.0,
      opsPerSec: 0.0,
      medianNs: 0u64,
      p95Ns: 0u64,
      stddevNs: 0.0,
    };
  }
  let n = iterations as isize;
  unsafe {
    let samples = alloc((n * 8) as usize) as u64*;
    let totalNs: i64 = 0 as i64;
    let minNs: i64 = 0 as i64;
    let maxNs: i64 = 0 as i64;
    for (let i: isize = 0; i < n; i += 1) {
      let t0 = monotonicNowNs() as i64;
      fn();
      let t1 = monotonicNowNs() as i64;
      let dt = (t1 - t0) if t1 >= t0 else (0 as i64);
      samples[i] = dt as u64;
      totalNs += dt;
      if (i == 0 || dt < minNs) minNs = dt;
      if (dt > maxNs) maxNs = dt;
    }
    let meanNs = (totalNs as f64) / (iterations as f64);
    let sumSqDiff = 0.0;
    for (let i: isize = 0; i < n; i += 1) {
      let d = (samples[i] as f64) - meanNs;
      sumSqDiff += d * d;
    }
    let stddevNs = sqrt(sumSqDiff / (iterations as f64));
    sortSlice<u64>(samples, n);
    let medianNs: u64 = 0u64;
    if ((n & 1) == 1) {
      medianNs = samples[n / 2];
    } else {
      let lo = samples[n / 2 - 1];
      let hi = samples[n / 2];
      medianNs = lo + (hi - lo) / 2u64;
    }
    let p95Idx: isize = ((n * 95 + 99) / 100) - 1;
    if (p95Idx < 0) p95Idx = 0;
    if (p95Idx >= n) p95Idx = n - 1;
    let p95Ns = samples[p95Idx];
    let opsPerSec = ((iterations as f64) * 1.0e9 / (totalNs as f64)) if totalNs > (0 as i64) else 0.0;
    return BenchStats {
      name: name,
      iterations: iterations,
      totalNs: totalNs,
      minNs: minNs,
      maxNs: maxNs,
      meanNs: meanNs,
      opsPerSec: opsPerSec,
      medianNs: medianNs,
      p95Ns: p95Ns,
      stddevNs: stddevNs,
    };
  }
}
