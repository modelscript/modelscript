// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified class-hierarchy multi-dispatch on `(this, other)` solving the Java/C++ trap:
// calling `a.collide(b)` where both have static type `Animal` and dynamic type `Dog`
// dispatches to `Dog.collide(Dog)` (the unique closest match on both `this` and `other`).
import { alloc } from "@modelscript/std/mem/arena";

class Animal {
  id: i32;
  constructor(id: i32) { this.id = id; }

  collide(other: Animal): i32 {
    return 0;
  }
}

class Dog extends Animal {
  constructor(id: i32) { super(id); }

  override collide(other: Animal): i32 {
    return 1;
  }

  collide(other: Dog): i32 {
    return 2;
  }
}

class Cat extends Animal {
  constructor(id: i32) { super(id); }

  override collide(other: Animal): i32 {
    return 3;
  }
}

export function test_class_multidispatch_this(): i32 {
  let a: Animal = new Animal(1);
  let d1: Animal = new Dog(2);
  let d2: Animal = new Dog(3);
  let c: Animal = new Cat(4);

  if (a.collide(a) != 0) return 1;
  if (a.collide(d1) != 0) return 2;
  if (d1.collide(a) != 1) return 3;
  if (d1.collide(c) != 1) return 4;
  if (d1.collide(d2) != 2) return 5;
  if (c.collide(d1) != 3) return 6;
  return 0;
}
