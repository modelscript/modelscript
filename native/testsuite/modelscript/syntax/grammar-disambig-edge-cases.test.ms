// SPDX-License-Identifier: AGPL-3.0-or-later
// Pass S4C regression tests: grammar disambiguation edge cases
// - `ptr as u8*[0]` unparenthesized cast-then-index vs `as u8[]` slice cast
// - `own Handle?`, `own Handle | null`, `null | own Handle` lifted out of `type_primary`
// - `x |> f(a)` pipeline call desugaring and precedence with `??`
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

let gOwnedDestroyed: i32 = 0;

class Handle {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  destructor() {
    gOwnedDestroyed += 1;
  }
}

function readOptOwn(h: own Handle?): i32 {
  if (h != null) return h.id;
  return -1;
}

function readOptOwnChain(h: own Handle?): i32 {
  return h?.id ?? -1;
}

function readUnionOwn(h: own Handle | null): i32 {
  if (h != null) return h.id;
  return -2;
}

function readRevUnionOwn(h: null | own Handle): i32 {
  if (h != null) return h.id;
  return -3;
}

function addPair(x: i32, y: i32): i32 {
  return x + y;
}

function scaleAdd(x: i32, m: i32, b: i32): i32 {
  return x * m + b;
}

function doubleVal(x: i32): i32 {
  return x * 2;
}

export function test_cast_then_index_unparenthesized(): i32 {
  arenaInit(4);
  let ptr: usize = alloc(16);
  ptr as u8*[0] = 65u8;
  ptr as u8*[1] = 66u8;
  ptr as u8*[2] = 67u8;
  let idx = 2;
  if (ptr as u8*[0] != 65u8) return 1;
  if (ptr as u8*[1] != 66u8) return 2;
  if (ptr as u8*[idx] != 67u8) return 3;

  let iptr: usize = alloc(16);
  iptr as i32*[0] = 100;
  iptr as i32*[1] = 200;
  if (iptr as i32*[0] + iptr as i32*[1] != 300) return 4;

  // Slice cast `as u8[]` still parses as Slice<u8>
  let bs: u8[] = alloc(16) as u8[];
  bs.data = ptr as u8*;
  bs.len = 3;
  if (bs[0] != 65u8 || bs[2] != 67u8) return 5;

  return 0;
}

export function test_own_nullable_types(): i32 {
  arenaInit(4);
  gOwnedDestroyed = 0;
  {
    let a: own Handle? = null;
    let b: own Handle | null = null;
    let c: null | own Handle = null;
    if (readOptOwn(a) != -1) return 1;
    if (readOptOwnChain(a) != -1) return 9;
    if (readUnionOwn(b) != -2) return 2;
    if (readRevUnionOwn(c) != -3) return 3;
  }
  if (gOwnedDestroyed != 0) return 4;

  {
    let h1: own Handle? = new Handle(17);
    if (readOptOwn(h1) != 17) return 5;
    if (readOptOwnChain(h1) != 17) return 10;
    let h2: own Handle | null = new Handle(23);
    if (readUnionOwn(h2) != 23) return 6;
    let h3: null | own Handle = new Handle(31);
    if (readRevUnionOwn(h3) != 31) return 7;
  }
  if (gOwnedDestroyed != 3) return 8;

  return 0;
}

export function test_pipeline_disambiguation(): i32 {
  let r1 = 5 |> addPair(10);
  if (r1 != 15) return 1;
  let r2 = 3 |> scaleAdd(4, 2) |> doubleVal |> addPair(1);
  if (r2 != 29) return 2;
  let optVal: i32? = null;
  let r3 = optVal ?? 7 |> addPair(3);
  if (r3 != 10) return 3;
  return 0;
}
