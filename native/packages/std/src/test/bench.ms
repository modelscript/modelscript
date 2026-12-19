// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight timing benchmark helper (`@modelscript/std/test/bench`).
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { StringView } from "@modelscript/std/text/string-view";

export struct BenchResult {
  name: StringView;
  iterations: i64;
  totalNs: i64;
  avgNs: f64;
}

export function runBench(name: StringView, iterations: i64, fn: () => void): BenchResult {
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
