// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Unknown type 'km'
// Verifies scaled/prefixed units (e.g., `km`) are rejected in unit type annotations.

export function main(): i32 {
  let bad: f64<km> = 1.0 km;
  return (bad as f64) as i32;
}
