// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests union types with polymorphic classes (`Cat | i32`), nested union flattening `A | (B | C)`,
// nullable unions `(A | B)?` with `is` / `as?`, and RC-allocated polymorphic virtual dispatch.
import { rcAlloc, rcRelease } from "@modelscript/std/mem/rc";

class Animal {
  public weight: i32;

  constructor(weight: i32) {
    this.weight = weight;
  }

  public speak(): i32 {
    return 10 + this.weight;
  }
}

class Cat extends Animal {
  public lives: i32;

  constructor(weight: i32, lives: i32) {
    super(weight);
    this.lives = lives;
  }

  public override speak(): i32 {
    return 100 + this.weight + this.lives;
  }
}

struct Alpha {
  a: i32;
}

struct Beta {
  b: i32;
}

struct Gamma {
  g: i32;
}

function acceptFlatABC(u: Alpha | Beta | Gamma): i32 {
  if (u is Alpha) {
    return u.a + 1;
  } else {
    if (u is Beta) {
      return u.b + 2;
    } else if (u is Gamma) {
      return u.g + 3;
    }
  }
  return -1;
}

function acceptNestedABC(u: Alpha | (Beta | Gamma)): i32 {
  return acceptFlatABC(u);
}

function inspectNullableUnion(u: (Alpha | Beta)?): i32 {
  if (u is Alpha) {
    return u.a + 10;
  } else {
    let maybeB = u as? Beta;
    if (maybeB != null) {
      return maybeB.b + 20;
    }
    return 0;
  }
}

export function test_union_with_polymorphic_class(): i32 {
  let c = new Cat(5, 9);
  let u1: Cat | i32 = c;
  let u2: Cat | i32 = 42;

  if (!(u1 is Cat)) return 1;
  if (u2 is Cat) return 2;

  let c1 = u1 as? Cat;
  if (c1 == null) return 3;
  if (c1.speak() != 114) return 4;

  let c2 = u2 as? Cat;
  if (c2 != null) return 5;

  let sum = 0;
  if (u1 is Cat) {
    sum += u1.speak();
  }
  if (u2 is i32) {
    u2 += 8;
    sum += u2;
  }
  if (sum != 164) return 6;
  return 0;
}

export function test_nested_union_flattening(): i32 {
  let u1: Alpha | (Beta | Gamma) = Alpha { a: 10 };
  let u2: Alpha | (Beta | Gamma) = Beta { b: 20 };
  let u3: Alpha | (Beta | Gamma) = Gamma { g: 30 };

  if (acceptNestedABC(u1) != 11) return 1;
  if (acceptNestedABC(u2) != 22) return 2;
  if (acceptNestedABC(u3) != 33) return 3;
  return 0;
}

export function test_nullable_union_is_and_as(): i32 {
  let uNull: (Alpha | Beta)? = null;
  let uA: (Alpha | Beta)? = Alpha { a: 7 };
  let uB: (Alpha | Beta)? = Beta { b: 8 };

  if (uNull is Alpha) return 1;
  if (uNull is Beta) return 2;
  if ((uNull as? Alpha) != null) return 3;
  if ((uNull as? Beta) != null) return 4;

  if (!(uA is Alpha)) return 5;
  if (uA is Beta) return 6;
  let a = uA as? Alpha;
  if (a == null || a.a != 7) return 7;
  if ((uA as? Beta) != null) return 8;

  if (inspectNullableUnion(uNull) != 0) return 9;
  if (inspectNullableUnion(uA) != 17) return 10;
  if (inspectNullableUnion(uB) != 28) return 11;
  return 0;
}

export function test_rc_alloc_polymorphic_vdispatch(): i32 {
  let c = rcAlloc(sizeof(Cat)) as Cat;
  c.weight = 4;
  c.lives = 9;
  let a: Animal = c;
  let res = a.speak();
  rcRelease(c as usize);
  if (res != 113) return 1;
  return 0;
}
