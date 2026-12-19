// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S9C: Verifies shared AST visitor edge cases (`GlobalLet`, `Ternary`, `For.right`),
// canonical union ordering across `monomorphProgram` (`Box<A | B>` == `Box<B | A>`),
// virtual method overrides taking/returning reversed union types and generic union containers,
// and intact pass ordering between `lowerVirtualDispatch`, `lowerThrows`, and `lowerUnions`.

struct TagA {
  a: i32;
}

struct TagB {
  b: i32;
}

struct ErrOne {
  code: i32;
}

struct ErrTwo {
  detail: i32;
}

struct Box<T> {
  value: T;
}

function makeBox<T>(v: T): Box<T> {
  return Box<T> { value: v };
}

function readAB(u: TagA | TagB): i32 {
  if (u is TagA) return u.a + 1;
  if (u is TagB) return u.b + 100;
  return -1;
}

function readBA(u: TagB | TagA): i32 {
  return readAB(u);
}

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

  public boxWrap(input: TagA | TagB): Box<TagA | TagB> {
    return makeBox<TagA | TagB>(this.handle(input));
  }

  public nextStep(i: i32): i32 {
    return i + 1;
  }

  public risky(x: i32): i32 throws ErrOne | ErrTwo {
    if (x == 1) throw ErrOne { code: 11 };
    if (x == 2) throw ErrTwo { detail: 22 };
    return x + this.offset;
  }
}

class DoubleHandler extends Handler {
  public scale: i32;

  constructor(offset: i32, scale: i32) {
    super(offset);
    this.scale = scale;
  }

  // Reversed union parameter & return order must unify with base `TagA | TagB`.
  public override handle(input: TagB | TagA): TagB | TagA {
    if (input is TagA) {
      let val = (input.a + this.offset) * this.scale;
      let res: TagB | TagA = TagB { b: val };
      return res;
    }
    if (input is TagB) {
      let val = (input.b + this.offset) * this.scale;
      let res: TagB | TagA = TagA { a: val };
      return res;
    }
    return TagB { b: 0 };
  }

  // Reversed union inside generic container return type must unify with `Box<TagA | TagB>`.
  public override boxWrap(input: TagB | TagA): Box<TagB | TagA> {
    let res: TagB | TagA = this.handle(input);
    return Box<TagB | TagA> { value: res };
  }

  public override nextStep(i: i32): i32 {
    return i + 2;
  }

  // Reversed multi-error union override (`ErrTwo | ErrOne` over `ErrOne | ErrTwo`).
  public override risky(x: i32): i32 throws ErrTwo | ErrOne {
    if (x == 1) throw ErrOne { code: 33 };
    if (x == 2) throw ErrTwo { detail: 44 };
    return x * this.scale + this.offset;
  }
}

class SafeHandler extends Handler {
  constructor(offset: i32) {
    super(offset);
  }

  // Non-throwing override of multi-error union `throws` base method.
  public override risky(x: i32): i32 {
    return x * 10 + this.offset;
  }
}

// `GlobalLet` edge case: canonical union & generic container initializers at module scope
// (exercises pre-monomorph union canonicalization and `GlobalLet` inference in `monomorph.ms`).
let gUnion: TagA | TagB = TagA { a: 7 };
let gBox: Box<TagB | TagA> = makeBox(gUnion);

function acceptBoxAB(b: Box<TagA | TagB>): i32 {
  return readBA(b.value);
}

function advanceViaDispatch(h: Handler, i: i32): i32 {
  return h.nextStep(i);
}

export function test_virtual_union_override_reversed_order(): i32 {
  let base: Handler = new Handler(3);
  let sub: Handler = new DoubleHandler(3, 2);

  let r1 = base.handle(TagA { a: 4 });
  if (readAB(r1) != 8) return 1;

  let r2 = base.handle(TagB { b: 5 });
  if (readAB(r2) != 108) return 2;

  // DoubleHandler flips TagA -> TagB and scales by 2.
  let r3 = sub.handle(TagA { a: 4 });
  if (readAB(r3) != 114) return 3;

  let r4 = sub.handle(TagB { b: 5 });
  if (readAB(r4) != 17) return 4;

  // Nested generic container over reversed union order.
  let b1 = base.boxWrap(TagA { a: 2 });
  if (acceptBoxAB(b1) != 6) return 5;

  let b2 = sub.boxWrap(TagA { a: 2 });
  if (acceptBoxAB(b2) != 110) return 6;

  return 0;
}

export function test_generic_box_canonical_union(): i32 {
  let bAB: Box<TagA | TagB> = Box<TagA | TagB> { value: TagA { a: 10 } };
  let bBA: Box<TagB | TagA> = bAB;
  let bNested: Box<TagA | (TagB | TagA)> = bBA;

  if (acceptBoxAB(bAB) != 11) return 1;
  if (acceptBoxAB(bBA) != 11) return 2;
  if (acceptBoxAB(bNested) != 11) return 3;

  // Module-scope `GlobalLet` union & generic box assigned and read via reversed union signature.
  let tmpU: TagA | TagB = TagA { a: 7 };
  gUnion = tmpU;
  gBox = makeBox(gUnion);
  if (acceptBoxAB(gBox) != 8) return 4;
  return 0;
}

export function test_ternary_and_for_right_dispatch(): i32 {
  let hBase: Handler = new Handler(1);
  let hSub: Handler = new DoubleHandler(1, 3);

  // `Ternary` expression selecting virtual dispatch call and `is` check.
  let flag = true;
  let tRes = readAB(hSub.handle(TagA { a: 2 }) if flag else hBase.handle(TagA { a: 2 }));
  if (tRes != 109) return 1;

  let tFalse = readAB(hSub.handle(TagA { a: 2 }) if !flag else hBase.handle(TagA { a: 2 }));
  if (tFalse != 4) return 2;

  // `For.right` step expression invoking virtual dispatch (`+1` vs `+2`).
  let baseCount = 0;
  for (let i = 0; i < 6; i = advanceViaDispatch(hBase, i)) {
    baseCount += 1;
  }
  if (baseCount != 6) return 3;

  let subCount = 0;
  for (let j = 0; j < 6; j = advanceViaDispatch(hSub, j)) {
    subCount += 1;
  }
  if (subCount != 3) return 4;

  return 0;
}

function callRisky(h: Handler, x: i32): i32 {
  try {
    return h.risky(x);
  } catch (e) {
    if (e is ErrOne) return -e.code;
    if (e is ErrTwo) return -e.detail;
    return -999;
  }
}

export function test_virtual_throws_union_order(): i32 {
  let hBase: Handler = new Handler(5);
  let hSub: Handler = new DoubleHandler(5, 3);
  let hSafe: Handler = new SafeHandler(5);

  if (callRisky(hBase, 4) != 9) return 1;
  if (callRisky(hBase, 1) != -11) return 2;
  if (callRisky(hBase, 2) != -22) return 3;

  if (callRisky(hSub, 4) != 17) return 4;
  if (callRisky(hSub, 1) != -33) return 5;
  if (callRisky(hSub, 2) != -44) return 6;

  if (callRisky(hSafe, 1) != 15) return 7;
  if (callRisky(hSafe, 2) != 25) return 8;
  return 0;
}
