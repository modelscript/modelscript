// SPDX-License-Identifier: AGPL-3.0-or-later
// Mixed union-of-polymorphic-class multi-dispatch (`Animal | Circle`).
import { alloc } from "@modelscript/std/mem/arena";

class Animal {
  id: i32;
  constructor(id: i32) { this.id = id; }
}

class Dog extends Animal {
  constructor(id: i32) { super(id); }
}

struct Circle { r: i32; }

function score(a: Animal): i32 { return 10; }
function score(d: Dog): i32 { return 20; }
function score(c: Circle): i32 { return c.r; }

function evalScore(x: Animal | Circle): i32 {
  return score(x);
}

export function test_mixed_class_union_dispatch(): i32 {
  let a: Animal = new Animal(1);
  let d: Animal = new Dog(2);
  let c = Circle { r: 7 };
  if (evalScore(a) != 10) return 1;
  if (evalScore(d) != 20) return 2;
  if (evalScore(c) != 7) return 3;
  return 0;
}
