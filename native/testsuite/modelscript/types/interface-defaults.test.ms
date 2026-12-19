// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1B: Interface default method bodies, chained defaults, overrides,
// and `extend` implementations tested both directly and via dynamic dispatch.

interface EqLike {
  eq(other: i32): bool;
  ne(other: i32): bool {
    return !this.eq(other);
  }
  diffCode(other: i32): i32 {
    if (this.ne(other)) return 10;
    return 0;
  }
}

// Value struct inheriting both `ne` and chained `diffCode`.
struct ExactVal implements EqLike {
  v: i32;
  eq(other: i32): bool {
    return this.v == other;
  }
}

// Class overriding `ne` (must keep override, never overwritten by default).
class CustomNe implements EqLike {
  v: i32;
  eq(other: i32): bool {
    return this.v == other;
  }
  ne(other: i32): bool {
    // Intentionally distinct semantics: treats `v + 1` as equivalent too.
    return this.v != other && (this.v + 1) != other;
  }
}

// Separate struct implementing `EqLike` via `extend` and inheriting defaults.
struct ExtVal {
  v: i32;
}

extend ExtVal implements EqLike {
  eq(other: i32): bool {
    return (this.v * 2) == other;
  }
}

function dynNe(d: EqLike, other: i32): bool {
  return d.ne(other);
}

function dynDiffCode(d: EqLike, other: i32): i32 {
  return d.diffCode(other);
}

export function test_default_direct_and_override(): i32 {
  let a = ExactVal { v: 7 };
  if (!a.eq(7)) return 1;
  if (a.ne(7)) return 2;
  if (!a.ne(8)) return 3;
  if (a.diffCode(7) != 0) return 4;
  if (a.diffCode(9) != 10) return 5;

  let b = CustomNe { v: 7 };
  if (!b.eq(7)) return 6;
  if (b.ne(7)) return 7;
  if (b.ne(8)) return 8;      // overridden `ne`: 7 + 1 == 8
  if (!b.ne(9)) return 9;
  if (b.diffCode(8) != 0) return 10;   // chained default calls overridden `ne`
  if (b.diffCode(9) != 10) return 11;

  let c = ExtVal { v: 4 };
  if (!c.eq(8)) return 12;
  if (c.ne(8)) return 13;
  if (!c.ne(9)) return 14;
  if (c.diffCode(9) != 10) return 15;
  return 0;
}

export function test_default_dynamic_dispatch(): i32 {
  let a = ExactVal { v: 5 };
  let b = CustomNe { v: 5 };
  let c = ExtVal { v: 5 };

  let d: EqLike = a;
  if (d.ne(5)) return 1;
  if (!d.ne(6)) return 2;
  if (dynNe(d, 5)) return 3;
  if (!dynNe(d, 6)) return 4;
  if (dynDiffCode(d, 6) != 10) return 5;

  d = b;
  if (d.ne(5)) return 6;
  if (d.ne(6)) return 7;      // overridden `ne` via vtable
  if (!d.ne(7)) return 8;
  if (dynDiffCode(d, 6) != 0) return 9;
  if (dynDiffCode(d, 7) != 10) return 10;

  d = c;
  if (d.ne(10)) return 11;
  if (!d.ne(11)) return 12;
  if (dynNe(d, 10)) return 13;
  if (dynDiffCode(d, 11) != 10) return 14;
  return 0;
}
