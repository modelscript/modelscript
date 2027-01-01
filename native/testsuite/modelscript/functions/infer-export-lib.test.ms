// SPDX-License-Identifier: AGPL-3.0-or-later
// Track E: Unannotated `.ms` source-module exported helpers (Julia package specialization).

export function doubleExport(x) {
  return x + x;
}

export function addExport(a, b) {
  return a + b;
}

export function test_infer_export_lib(): i32 {
  if (doubleExport(21) != 42) return 1;
  if (addExport(10, 32) != 42) return 2;
  return 0;
}
