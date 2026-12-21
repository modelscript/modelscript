// SPDX-License-Identifier: AGPL-3.0-or-later

struct Mat2 {
  data: f64[4];
}

function sumMat2ByValue(m: Mat2): f64 {
  return m.data[0] + m.data[1] + m.data[2] + m.data[3];
}

function mutateMat2Copy(m: Mat2): f64 {
  m.data[0] = 99.0;
  return m.data[0] + m.data[1];
}

export function test_untyped_f64_array(): i32 {
  let a = [1.0, 2.0, 3.0, 4.0, 5.0];
  if (a[0] != 1.0) return 1;
  if (a[1] != 2.0) return 2;
  if (a[2] != 3.0) return 3;
  if (a[3] != 4.0) return 4;
  if (a[4] != 5.0) return 5;
  let sum = 0.0;
  for (let i = 0; i < 5; i += 1) {
    sum += a[i];
  }
  if (sum != 15.0) return 6;
  let diff = a[4] - a[1];
  if (diff != 3.0) return 7;
  let idx = 2;
  if (a[idx] * 2.0 != 6.0) return 8;
  return 0;
}

export function test_fixed_f64_array(): i32 {
  let b: f64[4] = [1.5, 2.5, 3.5, 4.5];
  if (b[0] != 1.5) return 1;
  if (b[1] != 2.5) return 2;
  if (b[2] != 3.5) return 3;
  if (b[3] != 4.5) return 4;
  if (b[0] + b[1] + b[2] + b[3] != 12.0) return 5;
  let sum = 0.0;
  for (let i = 0; i < 4; i += 1) {
    sum += b[i];
  }
  if (sum != 12.0) return 6;
  return 0;
}

export function test_fixed_i32_and_u8_arrays(): i32 {
  let c: i32[3] = [10, 20, 30];
  if (c[0] != 10) return 1;
  if (c[1] != 20) return 2;
  if (c[2] != 30) return 3;
  if (c[0] + c[1] + c[2] != 60) return 4;

  let bytes: u8[4] = [10, 200, 255, 7];
  if (bytes[0] != 10) return 5;
  if (bytes[1] != 200) return 6;
  if (bytes[2] != 255) return 7;
  if (bytes[3] != 7) return 8;

  let fs: f32[3] = [1.5, 2.5, 3.0];
  if (fs[0] != 1.5f32) return 9;
  if (fs[1] != 2.5f32) return 10;
  if (fs[2] != 3.0f32) return 11;

  let ls: i64[2] = [10, 20];
  if (ls[0] + ls[1] != 30i64) return 12;
  return 0;
}

export function test_struct_fixed_f64_field(): i32 {
  let m = Mat2 { data: [1.0, 2.0, 3.0, 4.0] };
  if (m.data[0] != 1.0) return 1;
  if (m.data[1] != 2.0) return 2;
  if (m.data[2] != 3.0) return 3;
  if (m.data[3] != 4.0) return 4;

  // Pass by value
  if (sumMat2ByValue(m) != 10.0) return 5;

  // Mutate a copy; original must be unchanged
  if (mutateMat2Copy(m) != 101.0) return 6;
  if (m.data[0] != 1.0) return 7;

  let m2 = m;
  m2.data[2] = 42.0;
  if (m2.data[2] != 42.0) return 8;
  if (m.data[2] != 3.0) return 9;
  return 0;
}

export function test_broadcast_f64_array_lit(): i32 {
  let a = [1.0, 2.0, 3.0, 4.0, 5.0];
  let r = a .+ a;
  unsafe {
    if (r[0] != 2.0) return 1;
    if (r[1] != 4.0) return 2;
    if (r[2] != 6.0) return 3;
    if (r[3] != 8.0) return 4;
    if (r[4] != 10.0) return 5;
  }
  return 0;
}
