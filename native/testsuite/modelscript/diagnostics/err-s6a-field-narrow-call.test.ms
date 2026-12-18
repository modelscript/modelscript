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

function mutate(h: Holder): void {
  h.p = null;
}

export function main(): i32 {
  let obj = new Holder(new Leaf(7));
  if (obj.p != null) {
    mutate(obj);
    return obj.p.x;
  }
  return 0;
}
