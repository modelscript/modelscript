// SPDX-License-Identifier: AGPL-3.0-or-later
// Track E: Cross-module specialization of imported unannotated `export function` helpers.
import { doubleExport, addExport } from "./infer-export-lib.test";

function approxEq(a: f64, b: f64, tol: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= tol;
}

export function test_infer_cross_module(): i32 {
  if (doubleExport(11) != 22) return 1;
  if (!approxEq(doubleExport(3.5), 7.0, 1.0e-9)) return 2;

  if (addExport(4, 5) != 9) return 3;
  if (!approxEq(addExport(1.5, 2.25), 3.75, 1.0e-9)) return 4;

  let d: f64<m> = 6.0 m;
  let doubled: f64<m> = doubleExport(d);
  let summed: f64<m> = addExport(d, doubled);
  if (!approxEq(summed as f64, 18.0, 1.0e-9)) return 5;

  return 0;
}
