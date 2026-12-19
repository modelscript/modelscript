// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: const generic dimension mismatch for 'K': expected '3', got '4'

struct Matrix<T, R: i32, C: i32> {
  data: T[C][R];

  rows(): i32 {
    return R;
  }

  cols(): i32 {
    return C;
  }
}

function matmul<T, R: i32, K: i32, C: i32>(a: Matrix<T, R, K>, b: Matrix<T, K, C>): Matrix<T, R, C> {
  return Matrix<T, R, C> {};
}

export function main(): i32 {
  let a = Matrix<f64, 2, 3> {};
  let b = Matrix<f64, 4, 2> {};
  let c = matmul(a, b);
  return c.rows();
}
