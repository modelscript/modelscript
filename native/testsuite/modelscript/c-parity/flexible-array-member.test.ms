// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

@repr(C)
struct Packet {
  len: u32;
  payload: u8[...];
}

export function test_flexible_array_member(): i32 {
  arenaInit(4);
  if (sizeof(Packet) != 4) return 1;
  if (offsetof(Packet, payload) != 4) return 2;

  let n: i32 = 8;
  unsafe {
    let p = alloc(sizeof(Packet) + n) as Packet*;
    p.len = n as u32;
    for (let i: i32 = 0; i < n; i += 1) {
      p.payload[i] = (0xA0u32 + (i as u32)) as u8;
    }
    let raw = p as u8*;
    if (raw[4] != 0xA0u8) return 3;
    if (raw[11] != 0xA7u8) return 4;
    if (p.payload[0] != 0xA0u8) return 5;
    if (p.payload[7] != 0xA7u8) return 6;
  }

  return 0;
}
