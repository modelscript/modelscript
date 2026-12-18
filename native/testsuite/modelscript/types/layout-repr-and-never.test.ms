// SPDX-License-Identifier: AGPL-3.0-or-later
import { panic } from "@modelscript/std/core/panic";

@repr(packed)
struct PackedDesc {
  tag: u8;
  addr: i32;
  flags: u16;
}

@repr(align(16))
struct Aligned16 {
  val: i32;
}

@repr(packed, align(16))
struct PackedAligned16 {
  tag: u8;
  addr: i32;
  flags: u16;
}

static_assert(sizeof(PackedDesc) == 7);
static_assert(alignof(PackedDesc) == 1);
static_assert(offsetof(PackedDesc, tag) == 0);
static_assert(offsetof(PackedDesc, addr) == 1);
static_assert(offsetof(PackedDesc, flags) == 5);
static_assert(sizeof(Aligned16) == 16);
static_assert(alignof(Aligned16) == 16);
static_assert(sizeof(PackedAligned16) == 16);
static_assert(alignof(PackedAligned16) == 16);
static_assert(offsetof(PackedAligned16, addr) == 1);

function fail(): never {
  panic("boom");
}

function unwrapPositive(x: i32): i32 {
  if (x > 0) {
    return x;
  } else {
    fail();
  }
}

function exprNever(x: i32): i32 {
  let v: i32 = x + 10 if x > 0 else fail();
  return v;
}

export function test_layout_repr_and_never(): i32 {
  static_assert(sizeof(PackedDesc) == 7, "PackedDesc must be 7 bytes");
  static_assert(offsetof(PackedDesc, addr) == 1);

  if (sizeof(PackedDesc) != 7) return 1;
  if (alignof(PackedDesc) != 1) return 2;
  if (offsetof(PackedDesc, tag) != 0) return 3;
  if (offsetof(PackedDesc, addr) != 1) return 4;
  if (offsetof(PackedDesc, flags) != 5) return 5;

  if (sizeof(Aligned16) != 16) return 6;
  if (alignof(Aligned16) != 16) return 7;

  if (sizeof(PackedAligned16) != 16) return 8;
  if (alignof(PackedAligned16) != 16) return 9;
  if (offsetof(PackedAligned16, flags) != 5) return 10;

  if (alignof(u8) != 1) return 11;
  if (alignof(u16) != 2) return 12;
  if (alignof(i32) != 4) return 13;
  if (alignof(i64) != 8) return 14;
  if (alignof(usize) != sizeof(usize)) return 15;

  if (unwrapPositive(42) != 42) return 16;
  if (exprNever(5) != 15) return 17;
  return 0;
}
