// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: nullable
class Leaf {
  x: i32;
  constructor(x: i32) {
    this.x = x;
  }
}

class Holder {
  p: Leaf?;
  constructor(p: Leaf?) {
    this.p = p;
  }
}

export function main(): i32 {
  let a = new Holder(new Leaf(7));
  let b = a;
  if (a.p != null) {
    b.p = null;
    return a.p.x;
  }
  return 0;
}
