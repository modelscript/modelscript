// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: violates '@effects(no_alloc)' (transitively allocates)
class Box {
  val: i32;
  constructor(v: i32) {
    this.val = v;
  }
}

function makeBox(v: i32): Box {
  return new Box(v);
}

@effects(no_alloc)
function forbiddenAllocCaller(x: i32): i32 {
  let b = makeBox(x);
  return b.val;
}

export function main(): i32 {
  return forbiddenAllocCaller(7);
}
