// SPDX-License-Identifier: AGPL-3.0-or-later
import { Add, Div, Eq, Mul, Neg, Ord, Rem, Sub } from "@modelscript/std/core/ops";

struct Vec2 implements Add<Vec2, Vec2>, Sub<Vec2, Vec2>, Mul<i32, Vec2>, Div<i32, Vec2>, Rem<i32, Vec2>, Neg<Vec2>, Eq<Vec2>, Ord<Vec2> {
  x: i32;
  y: i32;
  tag: i32;

  add(rhs: Vec2): Vec2 {
    return Vec2 { x: this.x + rhs.x, y: this.y + rhs.y, tag: 0 };
  }

  sub(rhs: Vec2): Vec2 {
    return Vec2 { x: this.x - rhs.x, y: this.y - rhs.y, tag: 0 };
  }

  mul(scale: i32): Vec2 {
    return Vec2 { x: this.x * scale, y: this.y * scale, tag: 0 };
  }

  div(divisor: i32): Vec2 {
    return Vec2 { x: this.x / divisor, y: this.y / divisor, tag: 0 };
  }

  rem(modulus: i32): Vec2 {
    return Vec2 { x: this.x % modulus, y: this.y % modulus, tag: 0 };
  }

  neg(): Vec2 {
    return Vec2 { x: -this.x, y: -this.y, tag: this.tag };
  }

  // Custom equality ignores `tag` to verify `Eq.equals` is invoked instead of structural equality.
  equals(other: Vec2): bool {
    return this.x == other.x && this.y == other.y;
  }

  compare(other: Vec2): i32 {
    let lhsNorm = this.x * this.x + this.y * this.y;
    let rhsNorm = other.x * other.x + other.y * other.y;
    return lhsNorm - rhsNorm;
  }
}

class Score implements Add<Score, Score>, Sub<Score, Score>, Neg<Score>, Eq<Score>, Ord<Score> {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  add(rhs: Score): Score {
    return new Score(this.val + rhs.val);
  }

  sub(rhs: Score): Score {
    return new Score(this.val - rhs.val);
  }

  neg(): Score {
    return new Score(-this.val);
  }

  equals(other: Score): bool {
    return this.val == other.val;
  }

  compare(other: Score): i32 {
    return this.val - other.val;
  }
}

export function test_struct_operator_interfaces(): i32 {
  let a = Vec2 { x: 10, y: 20, tag: 1 };
  let b = Vec2 { x: 3, y: 4, tag: 2 };

  let sum = a + b;
  if (sum.x != 13 || sum.y != 24) return 1;

  let diff = a - b;
  if (diff.x != 7 || diff.y != 16) return 2;

  let scaled = b * 3;
  if (scaled.x != 9 || scaled.y != 12) return 3;

  let quot = a / 2;
  if (quot.x != 5 || quot.y != 10) return 4;

  let rem = a % 6;
  if (rem.x != 4 || rem.y != 2) return 5;

  let neg = -b;
  if (neg.x != -3 || neg.y != -4) return 6;

  // Custom Eq ignores `tag`
  let aSame = Vec2 { x: 10, y: 20, tag: 99 };
  if (!(a == aSame)) return 7;
  if (a != aSame) return 8;
  if (a == b) return 9;
  if (!(a != b)) return 10;

  // Ord comparisons
  if (!(b < a)) return 11;
  if (!(b <= a)) return 12;
  if (!(a <= aSame)) return 13;
  if (!(a > b)) return 14;
  if (!(a >= b)) return 15;
  if (!(a >= aSame)) return 16;
  if (a < b) return 17;
  if (b > a) return 18;

  return 0;
}

export function test_class_operator_interfaces(): i32 {
  let s1 = new Score(15);
  let s2 = new Score(10);
  let s3 = new Score(15);

  let sSum = s1 + s2;
  if (sSum.val != 25) return 1;

  let sDiff = s1 - s2;
  if (sDiff.val != 5) return 2;

  let sNeg = -s2;
  if (sNeg.val != -10) return 3;

  // Class Eq (distinct object references with equal value)
  if (!(s1 == s3)) return 4;
  if (s1 != s3) return 5;
  if (s1 == s2) return 6;
  if (!(s1 != s2)) return 7;

  // Class Ord
  if (!(s2 < s1)) return 8;
  if (!(s2 <= s1)) return 9;
  if (!(s1 <= s3)) return 10;
  if (!(s1 > s2)) return 11;
  if (!(s1 >= s2)) return 12;
  if (!(s1 >= s3)) return 13;

  return 0;
}
