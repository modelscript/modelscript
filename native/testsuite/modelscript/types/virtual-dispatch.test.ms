// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests closed-world virtual method dispatch, optional `override` modifier,
// upcast locals/parameters, base methods calling `this.method()`, 3-level hierarchies,
// inherited non-overridden methods, and `super(...)` constructor chaining.

class Animal {
  public weight: i32;

  constructor(weight: i32) {
    this.weight = weight;
  }

  public speak(): i32 {
    return 10;
  }

  public kindCode(): i32 {
    return 1;
  }

  public bump(delta: i32): void {
    this.weight += delta;
  }

  public info(): i32 {
    return this.speak() + this.weight;
  }

  public baseOnly(): i32 {
    return this.weight * 2;
  }

  public greet(): i32 {
    return this.weight + 100;
  }
}

class Dog extends Animal {
  public barks: i32;

  constructor(weight: i32, barks: i32) {
    super(weight);
    this.barks = barks;
  }

  public override speak(): i32 {
    return 20 + this.barks;
  }

  override kindCode(): i32 {
    return 2;
  }

  override bump(delta: i32): void {
    this.weight += delta * 2;
  }

  public override greet(): i32 {
    return super.greet() + this.barks;
  }

  public superSpeak(): i32 {
    return super.speak() + this.barks;
  }
}

class Cat extends Animal {
  public lives: i32;

  constructor(weight: i32, lives: i32) {
    super(weight);
    this.lives = lives;
  }

  // Overriding without the `override` keyword is also supported.
  public speak(): i32 {
    return 30 + this.lives;
  }

  kindCode(): i32 {
    return 3;
  }
}

class SilentBird extends Animal {
  constructor(weight: i32) {
    super(weight);
  }
}

function askSpeak(a: Animal): i32 {
  return a.speak();
}

function askInfo(a: Animal): i32 {
  return a.info();
}

function askKind(a: Animal): i32 {
  return a.kindCode();
}

export function test_virtual_2level_upcast(): i32 {
  let a0: Animal = new Animal(5);
  let a1: Animal = new Dog(5, 3);
  let a2: Animal = new Cat(4, 9);
  let a3: Animal = new SilentBird(7);

  if (a0.speak() != 10) return 1;
  if (a1.speak() != 23) return 2;
  if (a2.speak() != 39) return 3;
  if (a3.speak() != 10) return 4;

  if (askSpeak(a1) != 23) return 5;
  if (askSpeak(a2) != 39) return 6;
  if (askKind(a0) != 1 || askKind(a1) != 2 || askKind(a2) != 3 || askKind(a3) != 1) return 7;

  // Base method `info()` calls `this.speak()` -> dynamically dispatches!
  if (a0.info() != 15) return 8;
  if (a1.info() != 28) return 9;
  if (askInfo(a2) != 43) return 10;
  if (askInfo(a3) != 17) return 11;

  // Inherited non-overridden method + void override
  if (a1.baseOnly() != 10) return 12;
  a1.bump(3);
  if (a1.weight != 11) return 13;
  a2.bump(3);
  if (a2.weight != 7) return 14;
  return 0;
}

class LevelA {
  public val: i32;

  eval(x: i32): i32 {
    return this.val + x;
  }

  compute(x: i32): i32 {
    return this.eval(x) + 100;
  }
}

class LevelB extends LevelA {
  public override eval(x: i32): i32 {
    return this.val * 2 + x;
  }

  mid(x: i32): i32 {
    return this.eval(x) + 1000;
  }
}

class LevelC extends LevelB {
  public override eval(x: i32): i32 {
    return this.val * 3 + x;
  }
}

class LevelD extends LevelB {
  // Inherits LevelB.eval without overriding
}

export function test_virtual_3level_no_ctor(): i32 {
  let a1: LevelA = new LevelA();
  a1.val = 10;
  let a2: LevelA = new LevelB();
  a2.val = 10;
  let a3: LevelA = new LevelC();
  a3.val = 10;
  let a4: LevelA = new LevelD();
  a4.val = 10;

  if (a1.eval(5) != 15) return 1;
  if (a2.eval(5) != 25) return 2;
  if (a3.eval(5) != 35) return 3;
  if (a4.eval(5) != 25) return 4;

  if (a1.compute(5) != 115) return 5;
  if (a3.compute(5) != 135) return 6;
  if (a4.compute(5) != 125) return 7;

  let b1: LevelB = new LevelB();
  b1.val = 4;
  let b2: LevelB = new LevelC();
  b2.val = 4;
  let b3: LevelB = new LevelD();
  b3.val = 4;

  if (b1.mid(1) != 1009) return 8;
  if (b2.mid(1) != 1013) return 9;
  if (b3.mid(1) != 1009) return 10;
  return 0;
}

class SuperA {
  public base: i32;

  constructor(base: i32) {
    this.base = base;
  }

  public eval(x: i32): i32 {
    return this.base + x;
  }
}

class SuperB extends SuperA {
  constructor(base: i32) {
    super(base);
  }

  public override eval(x: i32): i32 {
    return super.eval(x) + 10;
  }
}

class SuperC extends SuperB {
  constructor(base: i32) {
    super(base);
  }

  public override eval(x: i32): i32 {
    return super.eval(x) + 100;
  }
}

export function test_super_method_delegation(): i32 {
  let d = new Dog(5, 4);
  if (d.superSpeak() != 14) return 1;
  if (d.greet() != 109) return 2;

  let aDog: Animal = d;
  if (aDog.greet() != 109) return 3;

  let sa: SuperA = new SuperA(7);
  let sb: SuperA = new SuperB(7);
  let sc: SuperA = new SuperC(7);
  if (sa.eval(3) != 10) return 4;
  if (sb.eval(3) != 20) return 5;
  if (sc.eval(3) != 120) return 6;
  return 0;
}

class DataNode {
  public id: i32;

  constructor(id: i32) {
    this.id = id;
  }
}

class DataLeaf extends DataNode {
  public leafVal: i32;

  constructor(id: i32, leafVal: i32) {
    super(id);
    this.leafVal = leafVal;
  }
}

class DataSubLeaf extends DataLeaf {
  public subVal: i32;

  constructor(id: i32, leafVal: i32, subVal: i32) {
    super(id, leafVal);
    this.subVal = subVal;
  }
}

class DataBranch extends DataNode {
  public count: i32;

  constructor(id: i32, count: i32) {
    super(id);
    this.count = count;
  }
}

export function test_runtime_is_checks(): i32 {
  let a0: Animal = new Animal(5);
  let a1: Animal = new Dog(5, 3);
  let a2: Animal = new Cat(4, 9);
  let aNull: Animal? = null;

  if (!(a1 is Dog)) return 1;
  if (a1 is Cat) return 2;
  if (!(a1 is Animal)) return 3;

  if (!(a2 is Cat)) return 4;
  if (a2 is Dog) return 5;
  if (!(a2 is Animal)) return 6;

  if (!(a0 is Animal)) return 7;
  if (a0 is Dog) return 8;
  if (a0 is Cat) return 9;

  if (null is Dog) return 10;
  if (aNull is Dog) return 11;
  if (aNull is Animal) return 12;

  // Data-only hierarchy (no overridden methods)
  let n0: DataNode = new DataNode(1);
  let n1: DataNode = new DataLeaf(2, 20);
  let n2: DataNode = new DataSubLeaf(3, 30, 300);
  let n3: DataNode = new DataBranch(4, 40);

  if (!(n0 is DataNode) || (n0 is DataLeaf)) return 13;
  if (!(n1 is DataLeaf) || !(n1 is DataNode) || (n1 is DataBranch)) return 14;
  if (!(n2 is DataSubLeaf) || !(n2 is DataLeaf) || !(n2 is DataNode) || (n2 is DataBranch)) return 15;
  if (!(n3 is DataBranch) || (n3 is DataLeaf) || (n3 is DataSubLeaf)) return 16;
  if (null is DataLeaf) return 17;
  return 0;
}

export function test_safe_downcast_as_qmark(): i32 {
  let a1: Animal = new Dog(5, 3);
  let a2: Animal = new Cat(4, 9);
  let aNull: Animal? = null;

  let d1 = a1 as? Dog;
  if (d1 == null) return 1;
  if (d1 != null) {
    if (d1.barks != 3) return 2;
    if (d1.speak() != 23) return 3;
  }

  let d2 = a2 as? Dog;
  if (d2 != null) return 4;

  let d3 = aNull as? Dog;
  if (d3 != null) return 5;

  let c1 = a2 as? Cat;
  if (c1 == null) return 6;
  if (c1 != null) {
    if (c1.lives != 9) return 7;
    if (c1.speak() != 39) return 8;
  }

  let n2: DataNode = new DataSubLeaf(3, 30, 300);
  let n3: DataNode = new DataBranch(4, 40);

  let leaf = n2 as? DataLeaf;
  if (leaf == null) return 9;
  if (leaf != null) {
    if (leaf.leafVal != 30) return 10;
  }

  let subLeaf = n2 as? DataSubLeaf;
  if (subLeaf == null) return 11;
  if (subLeaf != null) {
    if (subLeaf.subVal != 300) return 12;
  }

  let badLeaf = n3 as? DataLeaf;
  if (badLeaf != null) return 13;
  return 0;
}
