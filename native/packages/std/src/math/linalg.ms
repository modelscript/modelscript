// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixed-size `f64` linear algebra (`Vec2`, `Vec3`, `Vec4`, `Mat4`, `solve2`, `solve3`).
// `Mat4` stores elements in **row-major** order (`r0`, `r1`, `r2`, `r3` are the 4 rows).
import { sqrt } from "@modelscript/std/core/math";

const SINGULAR_EPS: f64 = 1e-12;

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export struct Vec2 {
  x: f64;
  y: f64;

  static new(x: f64, y: f64): Vec2 {
    return Vec2 { x: x, y: y };
  }

  static zero(): Vec2 {
    return Vec2 { x: 0.0, y: 0.0 };
  }

  add(other: Vec2): Vec2 {
    return Vec2 { x: this.x + other.x, y: this.y + other.y };
  }

  sub(other: Vec2): Vec2 {
    return Vec2 { x: this.x - other.x, y: this.y - other.y };
  }

  scale(s: f64): Vec2 {
    return Vec2 { x: this.x * s, y: this.y * s };
  }

  dot(other: Vec2): f64 {
    return this.x * other.x + this.y * other.y;
  }

  lengthSq(): f64 {
    return this.x * this.x + this.y * this.y;
  }

  length(): f64 {
    return sqrt(this.lengthSq());
  }

  normalize(): Vec2 {
    let l = this.length();
    if (l == 0.0) return Vec2.zero();
    let inv = 1.0 / l;
    return Vec2 { x: this.x * inv, y: this.y * inv };
  }
}

export struct Vec3 {
  x: f64;
  y: f64;
  z: f64;

  static new(x: f64, y: f64, z: f64): Vec3 {
    return Vec3 { x: x, y: y, z: z };
  }

  static zero(): Vec3 {
    return Vec3 { x: 0.0, y: 0.0, z: 0.0 };
  }

  add(other: Vec3): Vec3 {
    return Vec3 { x: this.x + other.x, y: this.y + other.y, z: this.z + other.z };
  }

  sub(other: Vec3): Vec3 {
    return Vec3 { x: this.x - other.x, y: this.y - other.y, z: this.z - other.z };
  }

  scale(s: f64): Vec3 {
    return Vec3 { x: this.x * s, y: this.y * s, z: this.z * s };
  }

  dot(other: Vec3): f64 {
    return this.x * other.x + this.y * other.y + this.z * other.z;
  }

  cross(other: Vec3): Vec3 {
    return Vec3 {
      x: this.y * other.z - this.z * other.y,
      y: this.z * other.x - this.x * other.z,
      z: this.x * other.y - this.y * other.x,
    };
  }

  lengthSq(): f64 {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }

  length(): f64 {
    return sqrt(this.lengthSq());
  }

  normalize(): Vec3 {
    let l = this.length();
    if (l == 0.0) return Vec3.zero();
    let inv = 1.0 / l;
    return Vec3 { x: this.x * inv, y: this.y * inv, z: this.z * inv };
  }
}

export struct Vec4 {
  x: f64;
  y: f64;
  z: f64;
  w: f64;

  static new(x: f64, y: f64, z: f64, w: f64): Vec4 {
    return Vec4 { x: x, y: y, z: z, w: w };
  }

  static zero(): Vec4 {
    return Vec4 { x: 0.0, y: 0.0, z: 0.0, w: 0.0 };
  }

  add(other: Vec4): Vec4 {
    return Vec4 { x: this.x + other.x, y: this.y + other.y, z: this.z + other.z, w: this.w + other.w };
  }

  sub(other: Vec4): Vec4 {
    return Vec4 { x: this.x - other.x, y: this.y - other.y, z: this.z - other.z, w: this.w - other.w };
  }

  scale(s: f64): Vec4 {
    return Vec4 { x: this.x * s, y: this.y * s, z: this.z * s, w: this.w * s };
  }

  dot(other: Vec4): f64 {
    return this.x * other.x + this.y * other.y + this.z * other.z + this.w * other.w;
  }

  lengthSq(): f64 {
    return this.x * this.x + this.y * this.y + this.z * this.z + this.w * this.w;
  }

  length(): f64 {
    return sqrt(this.lengthSq());
  }

  normalize(): Vec4 {
    let l = this.length();
    if (l == 0.0) return Vec4.zero();
    let inv = 1.0 / l;
    return Vec4 { x: this.x * inv, y: this.y * inv, z: this.z * inv, w: this.w * inv };
  }
}

function v3Get(v: Vec3, i: i32): f64 {
  if (i == 0) return v.x;
  if (i == 1) return v.y;
  return v.z;
}

function v3With(v: Vec3, i: i32, val: f64): Vec3 {
  if (i == 0) return Vec3 { x: val, y: v.y, z: v.z };
  if (i == 1) return Vec3 { x: v.x, y: val, z: v.z };
  return Vec3 { x: v.x, y: v.y, z: val };
}

function v4Get(v: Vec4, i: i32): f64 {
  if (i == 0) return v.x;
  if (i == 1) return v.y;
  if (i == 2) return v.z;
  return v.w;
}

function v4With(v: Vec4, i: i32, val: f64): Vec4 {
  if (i == 0) return Vec4 { x: val, y: v.y, z: v.z, w: v.w };
  if (i == 1) return Vec4 { x: v.x, y: val, z: v.z, w: v.w };
  if (i == 2) return Vec4 { x: v.x, y: v.y, z: val, w: v.w };
  return Vec4 { x: v.x, y: v.y, z: v.z, w: val };
}

function m4Row(m: Mat4, r: i32): Vec4 {
  if (r == 0) return m.r0;
  if (r == 1) return m.r1;
  if (r == 2) return m.r2;
  return m.r3;
}

function m4WithRow(m: Mat4, r: i32, v: Vec4): Mat4 {
  if (r == 0) return Mat4 { r0: v, r1: m.r1, r2: m.r2, r3: m.r3 };
  if (r == 1) return Mat4 { r0: m.r0, r1: v, r2: m.r2, r3: m.r3 };
  if (r == 2) return Mat4 { r0: m.r0, r1: m.r1, r2: v, r3: m.r3 };
  return Mat4 { r0: m.r0, r1: m.r1, r2: m.r2, r3: v };
}

function m4SwapRows(m: Mat4, rA: i32, rB: i32): Mat4 {
  if (rA == rB) return m;
  let a = m4Row(m, rA);
  let b = m4Row(m, rB);
  let out = m4WithRow(m, rA, b);
  return m4WithRow(out, rB, a);
}

// 4x4 matrix stored in row-major order as 4 `Vec4` rows (`r0`..`r3`).
export struct Mat4 {
  r0: Vec4;
  r1: Vec4;
  r2: Vec4;
  r3: Vec4;

  static zero(): Mat4 {
    return Mat4 {
      r0: Vec4.zero(),
      r1: Vec4.zero(),
      r2: Vec4.zero(),
      r3: Vec4.zero(),
    };
  }

  static identity(): Mat4 {
    return Mat4 {
      r0: Vec4.new(1.0, 0.0, 0.0, 0.0),
      r1: Vec4.new(0.0, 1.0, 0.0, 0.0),
      r2: Vec4.new(0.0, 0.0, 1.0, 0.0),
      r3: Vec4.new(0.0, 0.0, 0.0, 1.0),
    };
  }

  get(row: i32, col: i32): f64 {
    return v4Get(m4Row(this, row), col);
  }

  set(row: i32, col: i32, val: f64): void {
    if (row == 0) this.r0 = v4With(this.r0, col, val);
    else if (row == 1) this.r1 = v4With(this.r1, col, val);
    else if (row == 2) this.r2 = v4With(this.r2, col, val);
    else this.r3 = v4With(this.r3, col, val);
  }

  mul(other: Mat4): Mat4 {
    let out = Mat4.zero();
    for (let r = 0; r < 4; r += 1) {
      let rowVec = Vec4.zero();
      let lr = m4Row(this, r);
      for (let c = 0; c < 4; c += 1) {
        let sum =
          lr.x * v4Get(other.r0, c) +
          lr.y * v4Get(other.r1, c) +
          lr.z * v4Get(other.r2, c) +
          lr.w * v4Get(other.r3, c);
        rowVec = v4With(rowVec, c, sum);
      }
      out = m4WithRow(out, r, rowVec);
    }
    return out;
  }

  mulVec4(v: Vec4): Vec4 {
    return Vec4 {
      x: this.r0.dot(v),
      y: this.r1.dot(v),
      z: this.r2.dot(v),
      w: this.r3.dot(v),
    };
  }

  transpose(): Mat4 {
    return Mat4 {
      r0: Vec4.new(this.r0.x, this.r1.x, this.r2.x, this.r3.x),
      r1: Vec4.new(this.r0.y, this.r1.y, this.r2.y, this.r3.y),
      r2: Vec4.new(this.r0.z, this.r1.z, this.r2.z, this.r3.z),
      r3: Vec4.new(this.r0.w, this.r1.w, this.r2.w, this.r3.w),
    };
  }

  // Determinant via Gaussian elimination with partial pivoting (does not mutate `this`).
  determinant(): f64 {
    let a = Mat4 { r0: this.r0, r1: this.r1, r2: this.r2, r3: this.r3 };
    let sign = 1.0;
    for (let col = 0; col < 4; col += 1) {
      let pivotRow = col;
      let maxAbs = absF64(a.get(col, col));
      for (let r = col + 1; r < 4; r += 1) {
        let v = absF64(a.get(r, col));
        if (v > maxAbs) {
          maxAbs = v;
          pivotRow = r;
        }
      }
      if (maxAbs == 0.0) return 0.0;
      if (pivotRow != col) {
        sign = -sign;
        a = m4SwapRows(a, col, pivotRow);
      }
      let pRow = m4Row(a, col);
      let pivot = v4Get(pRow, col);
      for (let r = col + 1; r < 4; r += 1) {
        let curRow = m4Row(a, r);
        let factor = v4Get(curRow, col) / pivot;
        let nextRow = curRow.sub(pRow.scale(factor));
        a = m4WithRow(a, r, nextRow);
      }
    }
    return sign * a.r0.x * a.r1.y * a.r2.z * a.r3.w;
  }

  // Inverse via Gauss-Jordan elimination with partial pivoting; returns `null` if singular.
  inverse(): Mat4? {
    let a = Mat4 { r0: this.r0, r1: this.r1, r2: this.r2, r3: this.r3 };
    let inv = Mat4.identity();
    for (let col = 0; col < 4; col += 1) {
      let pivotRow = col;
      let maxAbs = absF64(a.get(col, col));
      for (let r = col + 1; r < 4; r += 1) {
        let v = absF64(a.get(r, col));
        if (v > maxAbs) {
          maxAbs = v;
          pivotRow = r;
        }
      }
      if (maxAbs <= SINGULAR_EPS) return null;
      if (pivotRow != col) {
        a = m4SwapRows(a, col, pivotRow);
        inv = m4SwapRows(inv, col, pivotRow);
      }
      let pA = m4Row(a, col);
      let pI = m4Row(inv, col);
      let invPivot = 1.0 / v4Get(pA, col);
      pA = pA.scale(invPivot);
      pI = pI.scale(invPivot);
      a = m4WithRow(a, col, pA);
      inv = m4WithRow(inv, col, pI);
      for (let r = 0; r < 4; r += 1) {
        if (r == col) continue;
        let curA = m4Row(a, r);
        let factor = v4Get(curA, col);
        a = m4WithRow(a, r, curA.sub(pA.scale(factor)));
        inv = m4WithRow(inv, r, m4Row(inv, r).sub(pI.scale(factor)));
      }
    }
    return inv;
  }

  // Solves `this * x = rhs` via Gaussian elimination with partial pivoting; returns `null` if singular.
  solve4(rhs: Vec4): Vec4? {
    let a = Mat4 { r0: this.r0, r1: this.r1, r2: this.r2, r3: this.r3 };
    let b = rhs;
    for (let col = 0; col < 4; col += 1) {
      let pivotRow = col;
      let maxAbs = absF64(a.get(col, col));
      for (let r = col + 1; r < 4; r += 1) {
        let v = absF64(a.get(r, col));
        if (v > maxAbs) {
          maxAbs = v;
          pivotRow = r;
        }
      }
      if (maxAbs <= SINGULAR_EPS) return null;
      if (pivotRow != col) {
        a = m4SwapRows(a, col, pivotRow);
        let t1 = v4Get(b, col);
        let t2 = v4Get(b, pivotRow);
        b = v4With(b, col, t2);
        b = v4With(b, pivotRow, t1);
      }
      let pRow = m4Row(a, col);
      let pB = v4Get(b, col);
      let pivot = v4Get(pRow, col);
      for (let r = col + 1; r < 4; r += 1) {
        let curRow = m4Row(a, r);
        let factor = v4Get(curRow, col) / pivot;
        a = m4WithRow(a, r, curRow.sub(pRow.scale(factor)));
        b = v4With(b, r, v4Get(b, r) - factor * pB);
      }
    }
    let x = Vec4.zero();
    let r = 3;
    while (r >= 0) {
      let rowVec = m4Row(a, r);
      let sum = v4Get(b, r);
      for (let c = r + 1; c < 4; c += 1) {
        sum = sum - v4Get(rowVec, c) * v4Get(x, c);
      }
      x = v4With(x, r, sum / v4Get(rowVec, r));
      r -= 1;
    }
    return x;
  }
}

// Solves the 2x2 linear system with rows `row0`, `row1` and right-hand side `rhs`.
// Returns `null` if the system is singular.
export function solve2(row0: Vec2, row1: Vec2, rhs: Vec2): Vec2? {
  let det = row0.x * row1.y - row0.y * row1.x;
  if (absF64(det) <= SINGULAR_EPS) return null;
  let invDet = 1.0 / det;
  return Vec2 {
    x: (rhs.x * row1.y - row0.y * rhs.y) * invDet,
    y: (row0.x * rhs.y - rhs.x * row1.x) * invDet,
  };
}

function m3Row(r0: Vec3, r1: Vec3, r2: Vec3, idx: i32): Vec3 {
  if (idx == 0) return r0;
  if (idx == 1) return r1;
  return r2;
}

// Solves the 3x3 linear system with rows `row0`, `row1`, `row2` and right-hand side `rhs`
// via Gaussian elimination with partial pivoting. Returns `null` if singular.
export function solve3(row0: Vec3, row1: Vec3, row2: Vec3, rhs: Vec3): Vec3? {
  let r0 = row0;
  let r1 = row1;
  let r2 = row2;
  let b = rhs;
  for (let col = 0; col < 3; col += 1) {
    let pivotRow = col;
    let maxAbs = absF64(v3Get(m3Row(r0, r1, r2, col), col));
    for (let r = col + 1; r < 3; r += 1) {
      let v = absF64(v3Get(m3Row(r0, r1, r2, r), col));
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs <= SINGULAR_EPS) return null;
    if (pivotRow != col) {
      let ra = m3Row(r0, r1, r2, col);
      let rb = m3Row(r0, r1, r2, pivotRow);
      if (col == 0) r0 = rb;
      else if (col == 1) r1 = rb;
      else r2 = rb;
      if (pivotRow == 0) r0 = ra;
      else if (pivotRow == 1) r1 = ra;
      else r2 = ra;
      let t1 = v3Get(b, col);
      let t2 = v3Get(b, pivotRow);
      b = v3With(b, col, t2);
      b = v3With(b, pivotRow, t1);
    }
    let pRow = m3Row(r0, r1, r2, col);
    let pB = v3Get(b, col);
    let pivot = v3Get(pRow, col);
    for (let r = col + 1; r < 3; r += 1) {
      let curRow = m3Row(r0, r1, r2, r);
      let factor = v3Get(curRow, col) / pivot;
      let nextRow = curRow.sub(pRow.scale(factor));
      if (r == 0) r0 = nextRow;
      else if (r == 1) r1 = nextRow;
      else r2 = nextRow;
      b = v3With(b, r, v3Get(b, r) - factor * pB);
    }
  }
  let x = Vec3.zero();
  let r = 2;
  while (r >= 0) {
    let rowVec = m3Row(r0, r1, r2, r);
    let sum = v3Get(b, r);
    for (let c = r + 1; c < 3; c += 1) {
      sum = sum - v3Get(rowVec, c) * v3Get(x, c);
    }
    x = v3With(x, r, sum / v3Get(rowVec, r));
    r -= 1;
  }
  return x;
}
