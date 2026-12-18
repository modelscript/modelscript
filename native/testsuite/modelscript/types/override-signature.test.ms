// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests valid override signatures including exact match, covariant class return,
// and covariant non-null return overriding a nullable ancestor return.
import { arenaInit } from "@modelscript/std/mem/arena";

class Item {
  public id: i32;
  constructor(id: i32) {
    this.id = id;
  }
}

class SpecialItem extends Item {
  public bonus: i32;
  constructor(id: i32, bonus: i32) {
    super(id);
    this.bonus = bonus;
  }
}

class Producer {
  public factor: i32;
  constructor(factor: i32) {
    this.factor = factor;
  }

  public makeItem(x: i32): Item {
    return new Item(x * this.factor);
  }

  public maybeItem(x: i32): Item? {
    if (x < 0) return null;
    return new Item(x);
  }
}

class SpecialProducer extends Producer {
  constructor(factor: i32) {
    super(factor);
  }

  // Covariant subclass return
  public override makeItem(x: i32): SpecialItem {
    return new SpecialItem(x * this.factor, 100);
  }

  // Covariant non-null return overriding nullable ancestor return
  public override maybeItem(x: i32): SpecialItem {
    return new SpecialItem(x + 1, 200);
  }
}

export function test_override_signatures(): i32 {
  arenaInit(4);
  let p: Producer = new SpecialProducer(3);
  let it = p.makeItem(7);
  if (it.id != 21) return 1;

  let mb = p.maybeItem(5);
  if (mb == null) return 2;
  if (mb.id != 6) return 3;

  let sp = new SpecialProducer(4);
  let sit = sp.makeItem(5);
  if (sit.id != 20 || sit.bonus != 100) return 4;
  return 0;
}
