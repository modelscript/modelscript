// SPDX-License-Identifier: AGPL-3.0-or-later
// Zig @Vector-style 4-lane SIMD f64 value type with SROA register scalarization & operator overloading.

export struct Vec4f64 {
  v0: f64;
  v1: f64;
  v2: f64;
  v3: f64;
}

export function vec4New(v0: f64, v1: f64, v2: f64, v3: f64): Vec4f64 {
  return Vec4f64 { v0: v0, v1: v1, v2: v2, v3: v3 };
}

export function vec4Splat(s: f64): Vec4f64 {
  return Vec4f64 { v0: s, v1: s, v2: s, v3: s };
}

export function vec4Add(a: Vec4f64, b: Vec4f64): Vec4f64 {
  return Vec4f64 { v0: a.v0 + b.v0, v1: a.v1 + b.v1, v2: a.v2 + b.v2, v3: a.v3 + b.v3 };
}

export function vec4Sub(a: Vec4f64, b: Vec4f64): Vec4f64 {
  return Vec4f64 { v0: a.v0 - b.v0, v1: a.v1 - b.v1, v2: a.v2 - b.v2, v3: a.v3 - b.v3 };
}

export function vec4Mul(a: Vec4f64, b: Vec4f64): Vec4f64 {
  return Vec4f64 { v0: a.v0 * b.v0, v1: a.v1 * b.v1, v2: a.v2 * b.v2, v3: a.v3 * b.v3 };
}

export function vec4Fma(a: Vec4f64, b: Vec4f64, c: Vec4f64): Vec4f64 {
  return Vec4f64 {
    v0: a.v0 * b.v0 + c.v0,
    v1: a.v1 * b.v1 + c.v1,
    v2: a.v2 * b.v2 + c.v2,
    v3: a.v3 * b.v3 + c.v3,
  };
}

export function vec4Hsum(a: Vec4f64): f64 {
  return (a.v0 + a.v1) + (a.v2 + a.v3);
}

export function vec4Dot(a: Vec4f64, b: Vec4f64): f64 {
  return (a.v0 * b.v0 + a.v1 * b.v1) + (a.v2 * b.v2 + a.v3 * b.v3);
}

export function Vec4f64__opAdd(a: Vec4f64, b: Vec4f64): Vec4f64 { return vec4Add(a, b); }
export function Vec4f64__opSub(a: Vec4f64, b: Vec4f64): Vec4f64 { return vec4Sub(a, b); }
export function Vec4f64__opMul(a: Vec4f64, b: Vec4f64): Vec4f64 { return vec4Mul(a, b); }

// ============================================================================
// Portable SIMD Width Queries
// ============================================================================

export function simdWidthF32(): i32 { return 4; }
export function simdWidthF64(): i32 { return 4; }

// ============================================================================
// 4-lane SIMD f32 value type (maps to SSE/NEON/WASM v128/WGSL vec4<f32>)
// ============================================================================

export struct Vec4f32 {
  v0: f32;
  v1: f32;
  v2: f32;
  v3: f32;
}

export function vec4f32New(v0: f32, v1: f32, v2: f32, v3: f32): Vec4f32 {
  return Vec4f32 { v0: v0, v1: v1, v2: v2, v3: v3 };
}

export function vec4f32Splat(s: f32): Vec4f32 {
  return Vec4f32 { v0: s, v1: s, v2: s, v3: s };
}

export function vec4f32Load(p: ptr<f32>, off: i32): Vec4f32 {
  return Vec4f32 { v0: p[off], v1: p[off + 1], v2: p[off + 2], v3: p[off + 3] };
}

export function vec4f32Store(p: ptr<f32>, off: i32, a: Vec4f32): void {
  p[off] = a.v0;
  p[off + 1] = a.v1;
  p[off + 2] = a.v2;
  p[off + 3] = a.v3;
}

export function vec4f32Add(a: Vec4f32, b: Vec4f32): Vec4f32 {
  return Vec4f32 { v0: a.v0 + b.v0, v1: a.v1 + b.v1, v2: a.v2 + b.v2, v3: a.v3 + b.v3 };
}

export function vec4f32Sub(a: Vec4f32, b: Vec4f32): Vec4f32 {
  return Vec4f32 { v0: a.v0 - b.v0, v1: a.v1 - b.v1, v2: a.v2 - b.v2, v3: a.v3 - b.v3 };
}

export function vec4f32Mul(a: Vec4f32, b: Vec4f32): Vec4f32 {
  return Vec4f32 { v0: a.v0 * b.v0, v1: a.v1 * b.v1, v2: a.v2 * b.v2, v3: a.v3 * b.v3 };
}

export function vec4f32Fma(a: Vec4f32, b: Vec4f32, c: Vec4f32): Vec4f32 {
  return Vec4f32 {
    v0: a.v0 * b.v0 + c.v0,
    v1: a.v1 * b.v1 + c.v1,
    v2: a.v2 * b.v2 + c.v2,
    v3: a.v3 * b.v3 + c.v3,
  };
}

export function vec4f32Max(a: Vec4f32, b: Vec4f32): Vec4f32 {
  return Vec4f32 {
    v0: a.v0 if a.v0 > b.v0 else b.v0,
    v1: a.v1 if a.v1 > b.v1 else b.v1,
    v2: a.v2 if a.v2 > b.v2 else b.v2,
    v3: a.v3 if a.v3 > b.v3 else b.v3,
  };
}

export function vec4f32Min(a: Vec4f32, b: Vec4f32): Vec4f32 {
  return Vec4f32 {
    v0: a.v0 if a.v0 < b.v0 else b.v0,
    v1: a.v1 if a.v1 < b.v1 else b.v1,
    v2: a.v2 if a.v2 < b.v2 else b.v2,
    v3: a.v3 if a.v3 < b.v3 else b.v3,
  };
}

export function vec4f32Hsum(a: Vec4f32): f32 {
  return (a.v0 + a.v1) + (a.v2 + a.v3);
}

export function vec4f32Hmax(a: Vec4f32): f32 {
  let m0: f32 = a.v0 if a.v0 > a.v1 else a.v1;
  let m1: f32 = a.v2 if a.v2 > a.v3 else a.v3;
  return m0 if m0 > m1 else m1;
}

export function vec4f32Dot(a: Vec4f32, b: Vec4f32): f32 {
  return (a.v0 * b.v0 + a.v1 * b.v1) + (a.v2 * b.v2 + a.v3 * b.v3);
}

export function Vec4f32__opAdd(a: Vec4f32, b: Vec4f32): Vec4f32 { return vec4f32Add(a, b); }
export function Vec4f32__opSub(a: Vec4f32, b: Vec4f32): Vec4f32 { return vec4f32Sub(a, b); }
export function Vec4f32__opMul(a: Vec4f32, b: Vec4f32): Vec4f32 { return vec4f32Mul(a, b); }

// ============================================================================
// 8-lane SIMD f32 value type (maps to AVX2 / dual NEON / subgroup lanes)
// ============================================================================

export struct Vec8f32 {
  v0: f32; v1: f32; v2: f32; v3: f32;
  v4: f32; v5: f32; v6: f32; v7: f32;
}

export function vec8f32Splat(s: f32): Vec8f32 {
  return Vec8f32 { v0: s, v1: s, v2: s, v3: s, v4: s, v5: s, v6: s, v7: s };
}

export function vec8f32Load(p: ptr<f32>, off: i32): Vec8f32 {
  return Vec8f32 {
    v0: p[off], v1: p[off + 1], v2: p[off + 2], v3: p[off + 3],
    v4: p[off + 4], v5: p[off + 5], v6: p[off + 6], v7: p[off + 7],
  };
}

export function vec8f32Store(p: ptr<f32>, off: i32, a: Vec8f32): void {
  p[off] = a.v0; p[off + 1] = a.v1; p[off + 2] = a.v2; p[off + 3] = a.v3;
  p[off + 4] = a.v4; p[off + 5] = a.v5; p[off + 6] = a.v6; p[off + 7] = a.v7;
}

export function vec8f32Add(a: Vec8f32, b: Vec8f32): Vec8f32 {
  return Vec8f32 {
    v0: a.v0 + b.v0, v1: a.v1 + b.v1, v2: a.v2 + b.v2, v3: a.v3 + b.v3,
    v4: a.v4 + b.v4, v5: a.v5 + b.v5, v6: a.v6 + b.v6, v7: a.v7 + b.v7,
  };
}

export function vec8f32Sub(a: Vec8f32, b: Vec8f32): Vec8f32 {
  return Vec8f32 {
    v0: a.v0 - b.v0, v1: a.v1 - b.v1, v2: a.v2 - b.v2, v3: a.v3 - b.v3,
    v4: a.v4 - b.v4, v5: a.v5 - b.v5, v6: a.v6 - b.v6, v7: a.v7 - b.v7,
  };
}

export function vec8f32Mul(a: Vec8f32, b: Vec8f32): Vec8f32 {
  return Vec8f32 {
    v0: a.v0 * b.v0, v1: a.v1 * b.v1, v2: a.v2 * b.v2, v3: a.v3 * b.v3,
    v4: a.v4 * b.v4, v5: a.v5 * b.v5, v6: a.v6 * b.v6, v7: a.v7 * b.v7,
  };
}

export function vec8f32Fma(a: Vec8f32, b: Vec8f32, c: Vec8f32): Vec8f32 {
  return Vec8f32 {
    v0: a.v0 * b.v0 + c.v0, v1: a.v1 * b.v1 + c.v1, v2: a.v2 * b.v2 + c.v2, v3: a.v3 * b.v3 + c.v3,
    v4: a.v4 * b.v4 + c.v4, v5: a.v5 * b.v5 + c.v5, v6: a.v6 * b.v6 + c.v6, v7: a.v7 * b.v7 + c.v7,
  };
}

export function vec8f32Hsum(a: Vec8f32): f32 {
  return ((a.v0 + a.v1) + (a.v2 + a.v3)) + ((a.v4 + a.v5) + (a.v6 + a.v7));
}

export function vec8f32Dot(a: Vec8f32, b: Vec8f32): f32 {
  return (
    ((a.v0 * b.v0 + a.v1 * b.v1) + (a.v2 * b.v2 + a.v3 * b.v3)) +
    ((a.v4 * b.v4 + a.v5 * b.v5) + (a.v6 * b.v6 + a.v7 * b.v7))
  );
}

export function Vec8f32__opAdd(a: Vec8f32, b: Vec8f32): Vec8f32 { return vec8f32Add(a, b); }
export function Vec8f32__opSub(a: Vec8f32, b: Vec8f32): Vec8f32 { return vec8f32Sub(a, b); }
export function Vec8f32__opMul(a: Vec8f32, b: Vec8f32): Vec8f32 { return vec8f32Mul(a, b); }

// Portable register-blocked 4-wide SIMD GEMM microkernel: C[M, N] = A[M, K] @ B[K, N]
export function simdGemmF32(a: ptr<f32>, b: ptr<f32>, c: ptr<f32>, m: i32, n: i32, k: i32): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    let cRow: i32 = i * n;
    let j: i32 = 0;
    while (j + 4 <= n) {
      let acc: Vec4f32 = vec4f32Splat(0.0f32);
      for (let p: i32 = 0; p < k; p += 1) {
        let av: Vec4f32 = vec4f32Splat(a[aRow + p]);
        let bv: Vec4f32 = vec4f32Load(b, p * n + j);
        acc = vec4f32Fma(av, bv, acc);
      }
      vec4f32Store(c, cRow + j, acc);
      j += 4;
    }
    while (j < n) {
      let sum: f32 = 0.0f32;
      for (let p: i32 = 0; p < k; p += 1) {
        sum = sum + a[aRow + p] * b[p * n + j];
      }
      c[cRow + j] = sum;
      j += 1;
    }
  }
}
