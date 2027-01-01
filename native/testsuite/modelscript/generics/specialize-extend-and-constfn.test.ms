// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 & 4 test: specialized `extend` blocks and const-fn expressions in const-generic type arguments.
import { Mul } from "@modelscript/std/core/ops";

function fib(n: i32): i32 {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

struct Matrix<T, const R: usize, const C: usize> {
  data: T[C][R];
}

extend<T, const R: usize, const C: usize> Matrix<T, R, C> {
  isFast4x4(): i32 {
    return 0;
  }

  get(r: i32, c: i32): T {
    return this.data[r][c];
  }

  set(r: i32, c: i32, v: T): void {
    this.data[r][c] = v;
  }

  rowCount(): i32 {
    return R as i32;
  }
}

extend Matrix<f32, 4, 4> {
  isFast4x4(): i32 {
    return 1;
  }
}

extend<T, const R: usize, const C: usize> Matrix<T, R, C> implements Mul<Matrix<T, R, C>, Matrix<T, R, C>> {
  mul(rhs: Matrix<T, R, C>): Matrix<T, R, C> {
    let out = Matrix<T, R, C> {};
    for (let r = 0; r < (R as i32); r = r + 1) {
      for (let c = 0; c < (C as i32); c = c + 1) {
        out.data[r][c] = this.data[r][c] * rhs.data[r][c];
      }
    }
    return out;
  }
}

extend Matrix<f32, 4, 4> implements Mul<Matrix<f32, 4, 4>, Matrix<f32, 4, 4>> {
  mul(rhs: Matrix<f32, 4, 4>): Matrix<f32, 4, 4> {
    let out = Matrix<f32, 4, 4> {};
    for (let r = 0; r < 4; r = r + 1) {
      for (let c = 0; c < 4; c = c + 1) {
        out.data[r][c] = this.data[r][c] * rhs.data[r][c] + (1.0 as f32);
      }
    }
    return out;
  }
}

export function test_specialize_extend_and_constfn(): i32 {
  let g = Matrix<f64, 2, 2> {};
  if (g.isFast4x4() != 0) return 1;
  if (g.rowCount() != 2) return 2;
  g.set(0, 1, 3.0);
  let g2 = Matrix<f64, 2, 2> {};
  g2.set(0, 1, 4.0);
  let gp = g * g2;
  if (gp.get(0, 1) != 12.0) return 3;

  let m4 = Matrix<f32, 4, 4> {};
  if (m4.isFast4x4() != 1) return 4;
  if (m4.rowCount() != 4) return 5;
  m4.set(1, 2, 2.0 as f32);
  let m4b = Matrix<f32, 4, 4> {};
  m4b.set(1, 2, 5.0 as f32);
  let mp = m4 * m4b;
  if (mp.get(1, 2) != (11.0 as f32)) return 6;

  let mf = Matrix<f32, fib(4), 4> {};
  if (mf.isFast4x4() != 0) return 7;
  if (mf.rowCount() != 3) return 8;
  return 0;
}
