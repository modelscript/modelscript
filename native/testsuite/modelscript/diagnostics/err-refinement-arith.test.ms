// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Refinement predicate violated for 'Percent'
// Verifies refinement arithmetic constant folding and rejection of scaled unit annotations (`f64<km>`).

type Percent = i32 where self >= 0 && self <= 100;

class Gauge {
  val: Percent;

  set(v: Percent): void {
    this.val = v;
  }

  static make(v: Percent): Gauge {
    return Gauge { val: v };
  }
}

export function main(): i32 {
  let p: Percent = 80 + 80;
  let g = Gauge.make(999);
  g.set(999);
  let bad: f64<km> = 1.0 km;
  return p + g.val + ((bad as f64) as i32);
}
