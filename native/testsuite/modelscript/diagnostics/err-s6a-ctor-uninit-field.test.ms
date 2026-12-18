// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: is not initialized in constructor
class Leaf {
  v: i32;
  constructor(v: i32) {
    this.v = v;
  }
}

class Holder {
  leaf: Leaf;
  constructor(flag: bool) {
    if (flag) {
      this.leaf = new Leaf(1);
    }
  }
}

export function main(): i32 {
  let h = new Holder(true);
  return h.leaf.v;
}
