// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 21 regression test: synthesized field destructors for classes holding
// arena-allocated `Vector`/`HashMap` fields must not call `rcRelease` (which reads
// `[ptr - 24]` and can invoke `Heap.deallocate` on Arena memory) when the container
// class is mixed-tier (has explicit `new<Arena>` sites alongside RC sites).
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { String } from "@modelscript/std/text/string";
import { Arena, arenaInit } from "@modelscript/std/mem/arena";

let gPad: usize = 0;

class ArenaDoc {
  items: Vector<String>;
  meta: HashMap<String, i32>;

  constructor() {
    let pad = Arena.allocate(32);
    gPad = pad;
    for (let i = 0; i < 8; i += 1) {
      unsafe {
        (pad as i32*)[i] = 1;
      }
    }
    this.items = new<Arena> Vector<String>(4);
    this.meta = new<Arena> HashMap<String, i32>(8);
  }
}

function makeArenaDoc(): ArenaDoc {
  return new<Arena> ArenaDoc();
}

export function test_raii_arena_fields_no_rc_release(): i32 {
  arenaInit(4);
  let lenBefore = 0;
  {
    let d = makeArenaDoc();
    d.items.push(String.fromCString("hello" as usize));
    d.meta.put(String.fromCString("k" as usize), 42);
    lenBefore = d.items.len as i32;
    let v = d.meta.get(String.fromCString("k" as usize));
    if (v == null || v != 42) return 1;
  }
  if (lenBefore != 1) return 2;
  for (let i = 0; i < 8; i += 1) {
    unsafe {
      if ((gPad as i32*)[i] != 1) return 10 + i;
    }
  }
  return 0;
}

export function test_raii_arena_fields_local_new(): i32 {
  arenaInit(4);
  let d = new<Arena> ArenaDoc();
  d.items.push(String.fromCString("a" as usize));
  d.items.push(String.fromCString("b" as usize));
  d.meta.put(String.fromCString("x" as usize), 7);
  if (d.items.len != 2) return 1;
  let v = d.meta.get(String.fromCString("x" as usize));
  if (v == null || v != 7) return 2;
  return 0;
}
