// SPDX-License-Identifier: AGPL-3.0-or-later

@repr(C)
union EpollData {
  ptr: u8*;
  fd: i32;
  u32Val: u32;
  u64Val: u64;
}

@repr(C)
union FloatBits {
  f: f32;
  u: u32;
}

export function test_untagged_union(): i32 {
  if (sizeof(EpollData) != 8) return 1;
  if (offsetof(EpollData, ptr) != 0) return 2;
  if (offsetof(EpollData, fd) != 0) return 3;
  if (offsetof(EpollData, u32Val) != 0) return 4;
  if (offsetof(EpollData, u64Val) != 0) return 5;

  let d = EpollData { fd: 7 };
  d.u32Val = 0x1234_5678u32;
  unsafe {
    if (d.fd != 0x1234_5678) return 6;
    if (d.u32Val != 0x1234_5678u32) return 7;
  }

  if (sizeof(FloatBits) != 4) return 8;
  let fb = FloatBits { u: 0x3f80_0000u32 };
  unsafe {
    if (fb.f != 1.0f32) return 9;
  }
  fb.f = 2.0f32;
  unsafe {
    if (fb.u != 0x4000_0000u32) return 10;
  }

  return 0;
}
