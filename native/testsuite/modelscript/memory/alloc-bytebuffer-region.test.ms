// SPDX-License-Identifier: AGPL-3.0-or-later
// M1: Tests automatic scratch backing for non-escaping `new ByteBuffer(...)` (both header and data buffer)
// and zero-copy specialization of static factory methods (`Builder.make(...)`).
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

class LabelFactory {
  static make(n: i32): String {
    unsafe {
      let out = alloc(16) as u8*;
      out[0] = (65 + (n % 26)) as u8;
      out[1] = 0u8;
      return String.fromBytes(out, 1);
    }
  }
}

@alloc(NoRetain)
function firstByte(v: String): i32 {
  let out: i32 = 0;
  unsafe { out = (v.data[0] as i32) if v.len > 0 else 0; }
  return out;
}

export function test_bytebuffer_zero_arena_loop(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let acc = 0;
  for (let i = 0; i < 1000; i += 1) {
    let b = new ByteBuffer(32);
    b.writeString("item-" as u8*);
    b.writeDecimalI32(i);
    b.writeString("-payload-to-trigger-ensure-growth" as u8*);
    acc += b.len as i32;
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 1; // 0 arena bytes across 1000 ByteBuffers including ensure() growth!
  if (acc <= 0) return 2;
  return 0;
}

export function test_static_factory_zero_copy_scratch(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  let sum = 0;
  for (let i = 0; i < 500; i += 1) {
    let lbl = LabelFactory.make(i);
    sum += firstByte(lbl);
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 1;
  if (sum <= 0) return 2;
  return 0;
}
