// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare const generics (Option 1B: `struct FixedVec<T, N: i32>`, `struct Matrix<T, R: i32, C: i32>`).

struct FixedVec<T, N: i32> {
  data: T[N];

  len(): i32 {
    return N;
  }

  get(i: i32): T {
    return this.data[i];
  }

  set(i: i32, v: T): void {
    this.data[i] = v;
  }
}

struct Matrix<T, R: i32, C: i32> {
  // Left-recursive array type: `(T[C])[R]` is R rows of C elements each.
  data: T[C][R];

  rows(): i32 {
    return R;
  }

  cols(): i32 {
    return C;
  }

  get(r: i32, c: i32): T {
    return this.data[r][c];
  }

  set(r: i32, c: i32, v: T): void {
    this.data[r][c] = v;
  }
}

function matmul<T, R: i32, K: i32, C: i32>(a: Matrix<T, R, K>, b: Matrix<T, K, C>): Matrix<T, R, C> {
  let out = Matrix<T, R, C> {};
  for (let i = 0; i < R; i += 1) {
    for (let j = 0; j < C; j += 1) {
      let sum = 0 as T;
      for (let k = 0; k < K; k += 1) {
        sum = sum + a.get(i, k) * b.get(k, j);
      }
      out.set(i, j, sum);
    }
  }
  return out;
}

function sumTo<N: i32>(): i32 {
  let acc = 0;
  for (let i = 0; i < N; i += 1) {
    acc += i;
  }
  return acc;
}

export function test_fixed_vec_bare_const_generic(): i32 {
  if (sizeof(FixedVec<i32, 4>) != 16) return 1;
  let v = FixedVec<i32, 4> {};
  if (v.len() != 4) return 2;
  v.set(0, 10);
  v.set(1, 20);
  v.set(2, 30);
  v.set(3, 40);
  if (v.get(0) + v.get(1) + v.get(2) + v.get(3) != 100) return 3;
  if (sumTo<6>() != 15) return 4;
  return 0;
}

export function test_matrix_const_generic_matmul(): i32 {
  let a = Matrix<f64, 2, 3> {};
  // Row 0: [1, 2, 3]
  a.set(0, 0, 1.0); a.set(0, 1, 2.0); a.set(0, 2, 3.0);
  // Row 1: [4, 5, 6]
  a.set(1, 0, 4.0); a.set(1, 1, 5.0); a.set(1, 2, 6.0);

  let b = Matrix<f64, 3, 2> {};
  // Row 0: [7, 8]
  b.set(0, 0, 7.0); b.set(0, 1, 8.0);
  // Row 1: [9, 10]
  b.set(1, 0, 9.0); b.set(1, 1, 10.0);
  // Row 2: [11, 12]
  b.set(2, 0, 11.0); b.set(2, 1, 12.0);

  if (a.rows() != 2 || a.cols() != 3) return 1;
  if (b.rows() != 3 || b.cols() != 2) return 2;

  let c = matmul(a, b);
  if (c.rows() != 2 || c.cols() != 2) return 3;
  // [1*7+2*9+3*11, 1*8+2*10+3*12] = [58, 64]
  // [4*7+5*9+6*11, 4*8+5*10+6*12] = [139, 154]
  if (c.get(0, 0) != 58.0) return 4;
  if (c.get(0, 1) != 64.0) return 5;
  if (c.get(1, 0) != 139.0) return 6;
  if (c.get(1, 1) != 154.0) return 7;

  return 0;
}
