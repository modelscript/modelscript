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
