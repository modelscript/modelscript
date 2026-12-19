// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: division by zero in entity equation/constraint
// Entity equation/constraint interval analysis detects constant zero divisor.
entity BadPlant {
  m: f64 = 0.0;
  q: f64 = 10.0;
  rate: f64 = 0.0;
  equation {
    rate = q / m;
  }
}

export function main(): i32 {
  return 0;
}
