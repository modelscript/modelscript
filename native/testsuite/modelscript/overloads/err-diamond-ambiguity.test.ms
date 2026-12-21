// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: ambiguous overload
import { alloc } from "@modelscript/std/mem/arena";

class Animal {
  id: i32;
  constructor(id: i32) { this.id = id; }
}

class Dog extends Animal {
  constructor(id: i32) { super(id); }
}

function interact(a: Animal, b: Dog): i32 {
  return 1;
}

function interact(a: Dog, b: Animal): i32 {
  return 2;
}

function run(x: Animal, y: Animal): i32 {
  return interact(x, y);
}

export function test_err_diamond(): i32 {
  let d = new Dog(1);
  return run(d, d);
}
