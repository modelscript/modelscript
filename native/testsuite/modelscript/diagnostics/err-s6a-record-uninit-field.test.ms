// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: missing initializer for non-nullable field 'leaf'
class Leaf {
  v: i32;
  constructor(v: i32) {
    this.v = v;
  }
}

struct HolderRec {
  x: i32;
  leaf: Leaf;
}

export function main(): i32 {
  let r = HolderRec { x: 1 };
  return r.x;
}
