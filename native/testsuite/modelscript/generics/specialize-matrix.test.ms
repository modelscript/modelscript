// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic specialization: concrete `Matrix<f32, 4, 4>` overrides general `Matrix<T, const R: usize, const C: usize>`.

struct Matrix<T, const R: usize, const C: usize> {
  data: T[C][R];

  isFast4x4(): i32 {
    return 0;
  }

  get(r: i32, c: i32): T {
    return this.data[r][c];
  }

  set(r: i32, c: i32, v: T): void {
    this.data[r][c] = v;
  }
}

struct Matrix<f32, 4, 4> {
  data: f32[4][4];

  isFast4x4(): i32 {
    return 1;
  }

  get(r: i32, c: i32): f32 {
    return this.data[r][c];
  }

  set(r: i32, c: i32, v: f32): void {
    this.data[r][c] = v;
  }
}

struct Point {
  x: i32;
  y: i32;
  z: i32;
}

function sumFields<T>(p: T): i32 {
  let acc: i32 = 0;
  for (f in fieldsOf<T>()) {
    acc = acc + f.get(p);
  }
  return acc;
}

function countFieldNames<T>(): i32 {
  let n: i32 = 0;
  for (f in fieldsOf<T>()) {
    if (f.name != "") n += 1;
  }
  return n;
}

function zeroFields<T>(p: T*): void {
  for (f in fieldsOf<T>()) {
    f.set(p, 0);
  }
}

export function test_specialize_matrix(): i32 {
  let g = Matrix<f64, 2, 2> {};
  if (g.isFast4x4() != 0) return 1;
  g.set(0, 1, 3.5);
  if (g.get(0, 1) != 3.5) return 2;

  let m4 = Matrix<f32, 4, 4> {};
  if (m4.isFast4x4() != 1) return 3;
  m4.set(2, 3, 7.0 as f32);
  if (m4.get(2, 3) != (7.0 as f32)) return 4;

  let p = Point { x: 10, y: 20, z: 30 };
  if (sumFields<Point>(p) != 60) return 5;
  if (countFieldNames<Point>() != 3) return 6;
  unsafe { zeroFields<Point>(p as Point*); }
  if (sumFields<Point>(p) != 0) return 7;
  return 0;
}
