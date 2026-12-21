// SPDX-License-Identifier: AGPL-3.0-or-later
// Const generics (`const N: usize` / `const N: i32`) and inline fixed-size arrays (`data: T[N]`).

struct FixedBuf<T, const N: usize> {
  data: T[N];
  len: i32;

  capacity(): usize {
    return N;
  }

  push(v: T): bool {
    if ((this.len as usize) >= N) return false;
    this.data[this.len] = v;
    this.len += 1;
    return true;
  }

  get(i: i32): T {
    return this.data[i];
  }
}

function sumRange<const N: i32>(): i32 {
  let acc = 0;
  for (let i = 0; i < N; i += 1) {
    acc += i;
  }
  return acc;
}

export function test_const_generic_sizeof_and_inline_layout(): i32 {
  if (sizeof(FixedBuf<i32, 4>) != 20) return 1;
  if (sizeof(FixedBuf<f64, 3>) != 32) return 2;
  static_assert(sizeof(FixedBuf<i32, 4>) == 20);
  static_assert(sizeof(FixedBuf<f64, 3>) == 32);

  let bi = FixedBuf<i32, 4> { len: 0 };
  if (bi.capacity() != 4) return 3;
  if ((bi.data as usize) != (bi as usize)) return 4;
  if (!bi.push(10)) return 5;
  if (!bi.push(20)) return 6;
  if (!bi.push(30)) return 7;
  if (!bi.push(40)) return 8;
  if (bi.push(50)) return 9;
  if (bi.len != 4) return 10;
  if (bi.get(0) != 10 || bi.get(1) != 20 || bi.get(2) != 30 || bi.get(3) != 40) return 11;

  // Verify inline contiguous storage directly in memory
  unsafe {
    let raw = (bi as usize) as i32*;
    if (raw[0] != 10 || raw[1] != 20 || raw[2] != 30 || raw[3] != 40 || raw[4] != 4) return 12;
  }

  // Direct external write & read on inline array field
  bi.data[2] = 99;
  if (bi.get(2) != 99) return 13;

  return 0;
}

export function test_const_generic_f64_buf(): i32 {
  let bf = FixedBuf<f64, 3> { len: 0 };
  if (bf.capacity() != 3) return 1;
  if (!bf.push(1.5)) return 2;
  if (!bf.push(2.25)) return 3;
  if (!bf.push(3.75)) return 4;
  if (bf.push(4.0)) return 5;
  if (bf.len != 3) return 6;
  if (bf.get(0) != 1.5 || bf.get(1) != 2.25 || bf.get(2) != 3.75) return 7;
  if (bf.get(0) + bf.get(1) + bf.get(2) != 7.5) return 8;
  return 0;
}

export function test_const_generic_free_fn(): i32 {
  if (sumRange<5>() != 10) return 1;
  if (sumRange<10>() != 45) return 2;
  if (sumRange<0>() != 0) return 3;
  return 0;
}

function stepFixedBuf(seed: i32): i32 {
  let b = FixedBuf<i32, 4> { len: 0 };
  b.push(seed);
  b.push(seed + 1);
  b.push(seed + 2);
  b.push(seed + 3);
  return b.get(0) + b.get(1) + b.get(2) + b.get(3);
}

export function test_const_generic_zero_heap_growth(): i32 {
  let beforePages = memory.grow(0);
  let total = 0;
  for (let i = 0; i < 20000; i += 1) {
    total += stepFixedBuf(i);
  }
  let afterPages = memory.grow(0);
  if (afterPages != beforePages) return 1;
  if (total == 0) return 2;
  return 0;
}
