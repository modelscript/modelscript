// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S12B: End-to-end tests for compiler edge cases:
// 1. `throws ErrOne` overriding `throws ErrOne | ErrTwo` after compact-enum lowering.
// 2. Direct `return TagB { ... };` inside narrowed `if (input is TagA)` in a method returning `TagB | TagA`.
// 3. `Base` and `Sub extends Base` both annotated `@derive(Eq, Hash, Display, Clone)`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Eq, Display } from "@modelscript/std/core/ops";
import { String } from "@modelscript/std/text";

struct ErrOne {
  code: i32;
}

struct ErrTwo {
  detail: i32;
}

struct TagA {
  a: i32;
}

struct TagB {
  b: i32;
}

function readAB(u: TagA | TagB): i32 {
  if (u is TagA) return u.a + 1;
  if (u is TagB) return u.b + 100;
  return -1;
}

// --- Edge Case #1: narrowing `throws` override over compact error union ---
class RiskyBase {
  public offset: i32;

  constructor(offset: i32) {
    this.offset = offset;
  }

  public risky(x: i32): i32 throws ErrOne | ErrTwo {
    if (x == 1) throw ErrOne { code: 11 };
    if (x == 2) throw ErrTwo { detail: 22 };
    return x + this.offset;
  }
}

class NarrowThrowsSub extends RiskyBase {
  constructor(offset: i32) {
    super(offset);
  }

  public override risky(x: i32): i32 throws ErrOne {
    if (x == 1) throw ErrOne { code: 77 };
    return x * 2 + this.offset;
  }
}

class ReversedThrowsSub extends RiskyBase {
  constructor(offset: i32) {
    super(offset);
  }

  public override risky(x: i32): i32 throws ErrTwo | ErrOne {
    if (x == 1) throw ErrOne { code: 55 };
    if (x == 2) throw ErrTwo { detail: 66 };
    return x * 3 + this.offset;
  }
}

function callRisky(b: RiskyBase, x: i32): i32 throws ErrOne | ErrTwo {
  return b.risky(x);
}

export function test_narrow_throws_override(): i32 {
  let base: RiskyBase = new RiskyBase(3);
  let narrow: RiskyBase = new NarrowThrowsSub(3);
  let rev: RiskyBase = new ReversedThrowsSub(3);

  // Base normal & throw paths
  if ((callRisky(base, 5) catch -1) != 8) return 1;
  let bCode = 0;
  callRisky(base, 1) catch (e) {
    if (e is ErrOne) bCode = e.code;
  };
  if (bCode != 11) return 2;
  let bDet = 0;
  callRisky(base, 2) catch (e) {
    if (e is ErrTwo) bDet = e.detail;
  };
  if (bDet != 22) return 3;

  // Narrowed `throws ErrOne` override via virtual dispatch
  if ((callRisky(narrow, 5) catch -1) != 13) return 4;
  let nCode = 0;
  callRisky(narrow, 1) catch (e) {
    if (e is ErrOne) nCode = e.code;
  };
  if (nCode != 77) return 5;
  // x == 2 does not throw in NarrowThrowsSub
  if ((callRisky(narrow, 2) catch -1) != 7) return 6;

  // Reversed `throws ErrTwo | ErrOne` override via virtual dispatch
  if ((callRisky(rev, 5) catch -1) != 18) return 7;
  let rCode = 0;
  callRisky(rev, 1) catch (e) {
    if (e is ErrOne) rCode = e.code;
  };
  if (rCode != 55) return 8;
  let rDet = 0;
  callRisky(rev, 2) catch (e) {
    if (e is ErrTwo) rDet = e.detail;
  };
  if (rDet != 66) return 9;

  // Direct call on NarrowThrowsSub catching ErrOne
  let subDirect = new NarrowThrowsSub(4);
  let dCode = 0;
  subDirect.risky(1) catch (e) {
    dCode = e.code;
  };
  if (dCode != 77) return 10;

  return 0;
}

// --- Edge Case #2: direct `return TagB { ... }` inside narrowed `if (input is TagA)` ---
class Handler {
  public offset: i32;

  constructor(offset: i32) {
    this.offset = offset;
  }

  public handle(input: TagA | TagB): TagA | TagB {
    if (input is TagA) {
      return TagA { a: input.a + this.offset };
    }
    if (input is TagB) {
      return TagB { b: input.b + this.offset };
    }
    return TagA { a: 0 };
  }
}

class FlipHandler extends Handler {
  public scale: i32;

  constructor(offset: i32, scale: i32) {
    super(offset);
    this.scale = scale;
  }

  public override handle(input: TagB | TagA): TagB | TagA {
    if (input is TagA) {
      return TagB { b: (input.a + this.offset) * this.scale };
    }
    if (input is TagB) {
      return TagA { a: (input.b + this.offset) * this.scale };
    }
    return TagB { b: 0 };
  }
}

export function test_direct_return_union_narrowed(): i32 {
  let hBase: Handler = new Handler(3);
  let hFlip: Handler = new FlipHandler(3, 2);

  if (readAB(hBase.handle(TagA { a: 4 })) != 8) return 1;
  if (readAB(hBase.handle(TagB { b: 5 })) != 108) return 2;
  if (readAB(hFlip.handle(TagA { a: 4 })) != 114) return 3;
  if (readAB(hFlip.handle(TagB { b: 5 })) != 17) return 4;
  return 0;
}

// --- Edge Case #3: `Base` and `Sub extends Base` both `@derive(Eq, Hash, Display, Clone)` ---
@derive(Eq, Hash, Display, Clone)
class BaseRec {
  kind: i32;
}

@derive(Eq, Hash, Display, Clone)
class SubRec extends BaseRec {
  val: i32;
}

export function test_derive_both_base_and_sub(): i32 {
  arenaInit(16);

  let b1 = BaseRec { kind: 5 };
  let b2 = BaseRec { kind: 5 };
  let b3 = BaseRec { kind: 6 };

  if (!b1.equals(b2)) return 1;
  if (b1.equals(b3)) return 2;
  if (!(b1 == b2)) return 3;
  if (b1 == b3) return 4;
  if (b1.hash() != b2.hash()) return 5;
  if (!(b1.toString() == "BaseRec { kind: 5 }")) return 6;
  let bClone = b1.clone();
  bClone.kind = 9;
  if (b1.kind != 5) return 7;

  let s1 = SubRec { kind: 2, val: 10 };
  let s2 = SubRec { kind: 2, val: 10 };
  let s3 = SubRec { kind: 2, val: 11 };
  let s4 = SubRec { kind: 1, val: 10 };

  if (!s1.equals(s2)) return 8;
  if (s1.equals(s3)) return 9;
  if (s1.equals(s4)) return 10;
  if (!(s1 == s2)) return 11;
  if (s1 == s3) return 12;
  if (s1.hash() != s2.hash()) return 13;
  if (!(s1.toString() == "SubRec { kind: 2, val: 10 }")) return 14;
  let sClone = s1.clone();
  sClone.val = 99;
  if (s1.val != 10) return 15;

  // Base-typed references holding Base/Sub instances
  let bp1: BaseRec = s1;
  let bp2: BaseRec = s2;
  let bp3: BaseRec = s4;
  if (!bp1.equals(bp2)) return 16;
  if (bp1.equals(bp3)) return 17;

  return 0;
}
