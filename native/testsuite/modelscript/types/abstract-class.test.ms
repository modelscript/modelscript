// SPDX-License-Identifier: AGPL-3.0-or-later
// Abstract base class subclassed by a concrete class.
import { arenaInit } from "@modelscript/std/mem/arena";

abstract class Shape {
  x: i32;
  constructor(x: i32) {
    this.x = x;
  }
  abstract area(): i32;
}

class Square extends Shape {
  constructor(side: i32) {
    super(side);
  }
  override area(): i32 {
    return this.x * this.x;
  }
}

export function test_abstract_subclass(): i32 {
  arenaInit(4);
  let sq = new Square(6);
  if (sq.area() != 36) return 1;
  return 0;
}
