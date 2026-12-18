// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Use of moved value
// Verifies moving an outer `own` value inside a `while` loop without re-initializing,
// passing the same `own` value twice in a single call `pair(h, h)`, and moving into literals.

class Handle {
  id: i32;
  constructor(id: i32) {
    this.id = id;
  }
}

struct Holder {
  h: own Handle;
}

function consume(h: own Handle): i32 {
  return h.id;
}

function pair(a: own Handle, b: own Handle): i32 {
  return a.id + b.id;
}

function loopMove(): i32 {
  let h: own Handle = new Handle(1);
  let i = 0;
  let total = 0;
  while (i < 3) {
    total += consume(h);
    i += 1;
  }
  return total;
}

function dupArgMove(): i32 {
  let h: own Handle = new Handle(2);
  return pair(h, h);
}

function recordLitMove(): i32 {
  let h: own Handle = new Handle(3);
  let box = Holder { h: h };
  return box.h.id + h.id;
}

function forLoopMove(): i32 {
  let h: own Handle = new Handle(4);
  let total = 0;
  for (let i = 0; i < 3; i += 1) {
    total += consume(h);
  }
  return total;
}

function arrayLitMove(): i32 {
  let h: own Handle = new Handle(5);
  let arr = [h, h];
  return (arr as i32);
}

export function main(): i32 {
  return loopMove() + dupArgMove() + recordLitMove() + forLoopMove() + arrayLitMove();
}
