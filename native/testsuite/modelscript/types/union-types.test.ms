// SPDX-License-Identifier: AGPL-3.0-or-later
// General union types (`A | B`, `A | B | C`, `A | B | null`), order-independence,
// implicit widening, subset-to-superset widening, `is` narrowing, and `==`/`!=`.
import { StringView } from "@modelscript/std/text/string-view";

struct Alpha {
  a: i32;
}

struct Beta {
  b: i32;
}

struct Gamma {
  g: i32;
}

struct Holder {
  item: Alpha | Beta;
}

function acceptOrderAB(x: Alpha | Beta): i32 {
  if (x is Alpha) {
    return x.a + 10;
  } else {
    return x.b + 20;
  }
}

function acceptOrderBA(x: Beta | Alpha): i32 {
  // Pass `Beta | Alpha` directly to `Alpha | Beta` (canonical order-independence)
  return acceptOrderAB(x);
}

function widenReturn(flag: bool): i32 | StringView {
  if (flag) return 42;
  return StringView.fromCString("hello" as usize);
}

function widenThree(x: Alpha | Beta): Alpha | Beta | Gamma {
  return x;
}

function inspectThree(u: Alpha | Beta | Gamma): i32 {
  if (u is Alpha) {
    return u.a;
  } else if (u is Beta) {
    return u.b * 10;
  } else if (u is Gamma) {
    return u.g * 100;
  }
  return -1;
}

function inspectNegated(u: Alpha | Beta): i32 {
  if (!(u is Alpha)) {
    return u.b + 100;
  } else {
    return u.a + 1;
  }
}

function acceptMaybeUnion(u: Alpha | Beta | null): i32 {
  if (u == null) return 0;
  if (u is Alpha) {
    return u.a + 10;
  } else {
    return u.b + 20;
  }
}

export function test_primitive_and_struct_union(): i32 {
  let u1: i32 | StringView = 10;
  let u2: i32 | StringView = StringView.fromCString("abc" as usize);

  let s1 = 0;
  if (u1 is i32) {
    s1 = u1 + 5;
  } else {
    s1 = u1.len as i32;
  }
  if (s1 != 15) return 1;

  let s2 = 0;
  if (u2 is i32) {
    s2 = u2;
  } else {
    s2 = u2.len as i32;
  }
  if (s2 != 3) return 2;

  let r1 = widenReturn(true);
  if (!(r1 is i32)) return 3;
  let r2 = widenReturn(false);
  if (!(r2 is StringView)) return 4;

  // Reassignment widening
  u1 = StringView.fromCString("xy" as usize);
  if (u1 is StringView) {
    if (u1.len != 2) return 5;
  } else {
    return 6;
  }
  return 0;
}

export function test_order_independence_and_fields(): i32 {
  let a = Alpha { a: 3 };
  let b = Beta { b: 4 };
  if (acceptOrderAB(a) != 13) return 1;
  if (acceptOrderAB(b) != 24) return 2;
  if (acceptOrderBA(a) != 13) return 3;
  if (acceptOrderBA(b) != 24) return 4;

  let h1 = Holder { item: a };
  let h2 = Holder { item: b };
  if (acceptOrderBA(h1.item) != 13) return 5;
  if (acceptOrderAB(h2.item) != 24) return 6;

  if (inspectNegated(a) != 4) return 7;
  if (inspectNegated(b) != 104) return 8;
  return 0;
}

export function test_subset_widening_and_three_members(): i32 {
  let subA: Alpha | Beta = Alpha { a: 5 };
  let subB: Alpha | Beta = Beta { b: 6 };
  let supA: Alpha | Beta | Gamma = widenThree(subA);
  let supB: Alpha | Beta | Gamma = widenThree(subB);
  let supG: Alpha | Beta | Gamma = Gamma { g: 2 };

  if (inspectThree(supA) != 5) return 1;
  if (inspectThree(supB) != 60) return 2;
  if (inspectThree(supG) != 200) return 3;
  return 0;
}

export function test_nullable_union_and_equality(): i32 {
  let n0: Alpha | Beta | null = null;
  if (n0 != null) return 1;
  if (acceptMaybeUnion(n0) != 0) return 2;
  let n1: Alpha | Beta | null = Alpha { a: 7 };
  if (n1 == null) return 3;
  if (acceptMaybeUnion(n1) != 17) return 4;
  let n2: Alpha | Beta | null = Beta { b: 9 };
  if (n2 == null) return 5;
  if (acceptMaybeUnion(n2) != 29) return 6;
  if (acceptMaybeUnion(null) != 0) return 7;
  if (acceptMaybeUnion(Alpha { a: 1 }) != 11) return 8;

  // Equality / inequality on unions (tag-aware via value-structs)
  let x1: Alpha | Beta = Alpha { a: 42 };
  let x2: Beta | Alpha = Alpha { a: 42 };
  let x3: Alpha | Beta = Alpha { a: 99 };
  let y1: Alpha | Beta = Beta { b: 42 };
  if (!(x1 == x2)) return 9;
  if (x1 != x2) return 10;
  if (x1 == x3) return 11;
  if (!(x1 != x3)) return 12;
  if (x1 == y1) return 13;
  if (!(x1 != y1)) return 14;
  return 0;
}
