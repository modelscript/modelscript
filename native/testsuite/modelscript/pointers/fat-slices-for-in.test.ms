// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for first-class fat slices (`T[]`), slicing syntax (`[lo..hi]`, `[..hi]`, `[lo..]`, `[lo:hi]`),
// `for (x in s)` iteration over `i32[]` and `u8[]`, struct fields, passing/returning `T[]`, and `Vector.asSlice()`.
import { Vector } from "@modelscript/std/coll/vector";

struct SliceHolder {
  nums: i32[];
  bytes: u8[];
}

function sumI32Slice(s: i32[]): i32 {
  let acc: i32 = 0;
  for (x in s) {
    acc += x;
  }
  return acc;
}

function sumU8Slice(s: u8[]): i32 {
  let acc: i32 = 0;
  for (b in s) {
    acc += b as i32;
  }
  return acc;
}

function subSliceI32(s: i32[], lo: isize, hi: isize): i32[] {
  return s[lo..hi];
}

export function test_array_and_slice_slicing(): i32 {
  let arr = [10, 20, 30, 40, 50];
  let mid: i32[] = arr[1..4];
  if (mid.len != 3) return 1;
  if (mid[0] != 20 || mid[1] != 30 || mid[2] != 40) return 2;
  if (sumI32Slice(mid) != 90) return 3;

  // Open-ended prefix and suffix slices on array and on fat slice.
  let head: i32[] = arr[..2];
  if (head.len != 2 || head[0] != 10 || head[1] != 20) return 4;

  let tail: i32[] = arr[3..];
  if (tail.len != 2 || tail[0] != 40 || tail[1] != 50) return 5;

  let sub1 = mid[1..];
  if (sub1.len != 2 || sub1[0] != 30 || sub1[1] != 40) return 6;

  let sub2 = mid[..2];
  if (sub2.len != 2 || sub2[0] != 20 || sub2[1] != 30) return 7;

  // Colon slice syntax also yields a fat slice.
  let colSub = mid[0:2];
  if (colSub.len != 2 || sumI32Slice(colSub) != 50) return 8;

  // Returning a sub-slice from a function.
  let retSub = subSliceI32(mid, 1, 3);
  if (retSub.len != 2 || retSub[0] != 30 || retSub[1] != 40) return 9;

  return 0;
}

export function test_u8_slice_for_in_and_struct_field(): i32 {
  let bs: u8[] = b"abcd";
  // 'a'=97, 'b'=98, 'c'=99, 'd'=100 => sum = 394
  if (sumU8Slice(bs) != 394) return 1;

  let sub = bs[1..3];
  if (sub.len != 2 || sub[0] != 'b' || sub[1] != 'c') return 2;
  if (sumU8Slice(sub) != 197) return 3;

  let arr = [3, 6, 9];
  let holder = SliceHolder { nums: arr[0..3], bytes: bs[..2] };
  if (holder.nums.len != 3 || sumI32Slice(holder.nums) != 18) return 4;
  if (holder.bytes.len != 2 || sumU8Slice(holder.bytes) != 195) return 5;

  return 0;
}

export function test_vector_as_slice(): i32 {
  let v: Vector<i32> = new Vector<i32>(4);
  v.push(5);
  v.push(15);
  v.push(25);
  v.push(35);

  let s: i32[] = v.asSlice();
  if (s.len != 4) return 1;
  if (s[0] != 5 || s[3] != 35) return 2;
  if (sumI32Slice(s) != 80) return 3;

  let inner = s[1..3];
  if (inner.len != 2 || sumI32Slice(inner) != 40) return 4;

  return 0;
}
