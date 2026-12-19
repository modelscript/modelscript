// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1B: Devirtualization for class hierarchies and interface locals,
// including reassignment, branch merge, loop invalidation, and parameter aliasing.

class Base {
  public offset: i32;

  constructor(offset: i32) {
    this.offset = offset;
  }

  public val(): i32 {
    return this.offset;
  }

  public add(x: i32): i32 {
    return this.val() + x;
  }
}

class SubA extends Base {
  constructor(offset: i32) {
    super(offset);
  }

  public override val(): i32 {
    return this.offset + 10;
  }
}

class SubB extends Base {
  constructor(offset: i32) {
    super(offset);
  }

  public override val(): i32 {
    return this.offset + 20;
  }
}

class SubA2 extends SubA {
  constructor(offset: i32) {
    super(offset);
  }
}

interface Op {
  apply(x: i32): i32;
}

class Adder implements Op {
  k: i32;
  apply(x: i32): i32 {
    return x + this.k;
  }
}

struct MulOp implements Op {
  k: i32;
  apply(x: i32): i32 {
    return x * this.k;
  }
}

function callBaseParam(b: Base): i32 {
  // Copy into a local: `b` is a parameter so `y` must NOT devirtualize to `Base_val`.
  let y: Base = b;
  return y.val();
}

function branchClass(flag: bool): i32 {
  let x: Base = new SubA(1);
  if (flag) {
    x = new SubB(1);
  }
  return x.val();
}

function loopClass(iters: i32): i32 {
  let x: Base = new SubA(0);
  let sum = 0;
  for (let i = 0; i < iters; i += 1) {
    sum += x.val();
    x = new SubB(0);
  }
  return sum;
}

function pickOp(useMul: bool): Op {
  if (useMul) return MulOp { k: 4 };
  return Adder { k: 4 };
}

function branchIface(flag: bool): i32 {
  let s: Op = Adder { k: 10 };
  if (flag) {
    s = MulOp { k: 10 };
  }
  return s.apply(5);
}

function loopIface(iters: i32): i32 {
  let s: Op = Adder { k: 3 };
  let sum = 0;
  for (let i = 0; i < iters; i += 1) {
    sum += s.apply(2);
    s = MulOp { k: 3 };
  }
  return sum;
}

function runDynOp(s: Op, x: i32): i32 {
  return s.apply(x);
}

export function test_class_devirt_and_reassignment(): i32 {
  // Direct single concrete subclass local
  let a: Base = new SubA(5);
  if (a.val() != 15) return 1;
  if (a.add(3) != 18) return 2;

  // Inherited override via 3-level hierarchy
  let a2: Base = new SubA2(5);
  if (a2.val() != 15) return 3;

  // Straight-line reassignment must NOT stay devirtualized to SubA
  let x: Base = new SubA(1);
  if (x.val() != 11) return 4;
  x = new SubB(1);
  if (x.val() != 21) return 5;
  if (x.add(4) != 25) return 6;

  // Branch reassignment must NOT stay devirtualized to SubA
  if (branchClass(false) != 11) return 7;
  if (branchClass(true) != 21) return 8;

  // Loop reassignment: iter 0 -> 10 (SubA), iter 1 -> 20 (SubB), iter 2 -> 20 (SubB)
  if (loopClass(3) != 50) return 9;

  // Parameter copied to Base local must still dispatch dynamically
  if (callBaseParam(new SubA(2)) != 12) return 10;
  if (callBaseParam(new SubB(2)) != 22) return 11;
  if (callBaseParam(new Base(2)) != 2) return 12;
  return 0;
}

export function test_interface_devirt_and_reassignment(): i32 {
  // Class implementor local devirtualization
  let s: Op = Adder { k: 10 };
  if (s.apply(5) != 15) return 1;
  // Local `s` itself must still be a valid fat `Op__dyn` when passed out
  if (runDynOp(s, 7) != 17) return 2;

  // Value struct implementor local devirtualization
  let m: Op = MulOp { k: 3 };
  if (m.apply(5) != 15) return 3;
  if (runDynOp(m, 6) != 18) return 4;

  // Reassignment must NOT stay devirtualized to Adder
  s = MulOp { k: 2 };
  if (s.apply(5) != 10) return 5;

  // Branch reassignment
  if (branchIface(false) != 15) return 6;
  if (branchIface(true) != 50) return 7;

  // Loop reassignment: iter 0 -> 5 (Adder), iter 1 -> 6 (MulOp), iter 2 -> 6 (MulOp)
  if (loopIface(3) != 17) return 8;

  // Unknown initializer stays dynamic
  let u: Op = pickOp(true);
  if (u.apply(5) != 20) return 9;
  let u2: Op = pickOp(false);
  if (u2.apply(5) != 9) return 10;
  return 0;
}
