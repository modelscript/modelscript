// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave C E2E test: 6-rung unified auto-memory ladder (no `--memory=...` flag, zero annotations).
// Covers loop-local non-escaping allocations (0 persistent arena growth), unique-owner reassignment,
// and acyclic shared references.
import {
  alloc,
  arenaAllocatedBytes,
  arenaInit,
  scratchMarkPool,
} from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

class Node {
  value: i32;
  next: Node?;

  constructor(value: i32, next: Node? = null) {
    this.value = value;
    this.next = next;
  }
}

struct Vec3 {
  x: i32;
  y: i32;
  z: i32;
}

function dot(a: Vec3, b: Vec3): i32 {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function sumShared(a: Node, b: Node): i32 {
  let acc = 0;
  let cur: Node? = a;
  while (cur != null) {
    acc += cur.value;
    cur = cur.next;
  }
  cur = b;
  while (cur != null) {
    acc += cur.value;
    cur = cur.next;
  }
  return acc;
}

export function test_wave_c_auto_memory_ladder(): i32 {
  arenaInit(4);

  // Rung 1: SROA / inline struct value computations.
  let v = dot(Vec3 { x: 1, y: 2, z: 3 }, Vec3 { x: 4, y: 5, z: 6 });
  if (v != 32) return 1;

  // Rung 2: loop-local non-escaping allocations have 0 persistent arena growth.
  let arenaBefore = arenaAllocatedBytes();
  let m0Start = scratchMarkPool(0);
  let m1Start = scratchMarkPool(1);
  let checksum = 0;

  for (let i: i32 = 0; i < 2000; i += 1) {
    let b = new ByteBuffer(2048);
    b.writeString("item=" as u8*);
    b.writeDecimalI32(i);
    unsafe {
      let tmp = alloc(8192) as u8*;
      tmp[0] = (i & 255) as u8;
      checksum += (b.len as i32) + (tmp[0] as i32);
    }
  }

  if (arenaAllocatedBytes() != arenaBefore) return 2;
  if (scratchMarkPool(0) != m0Start) return 3;
  if (scratchMarkPool(1) != m1Start) return 4;
  if (checksum <= 0) return 5;

  // Rung 3: unique-owner local reassignment preserves latest value.
  let owned = new Node(0);
  for (let i: i32 = 1; i <= 100; i += 1) {
    owned = new Node(i);
  }
  if (owned.value != 100) return 6;

  // Rung 4: acyclic shared reference graph (tail shared by two heads).
  let sharedTail = new Node(10);
  let left = new Node(2, sharedTail);
  let right = new Node(5, sharedTail);
  // (2 + 10) + (5 + 10) = 27
  if (sumShared(left, right) != 27) return 7;

  return 0;
}
