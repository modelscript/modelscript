// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --wasm-gc
// Verifies native WasmGC `0x4e` rec-group + `0x5f` struct types + `0xfb 0x00` (`struct.new`),
// `0xfb 0x02` (`struct.get`), `0xfb 0x05` (`struct.set`), and `0xd0` (`ref.null`) running
// natively on Node's WasmGC engine with zero linear-memory struct allocations.

class GcPoint {
  x: i32;
  y: i32;
}

class GcLink {
  val: i32;
  next: GcLink?;
}

export function test_wasm_gc_native_structs(): i32 {
  // 1. Allocate WasmGC struct (`struct.new`), read fields (`struct.get`), mutate (`struct.set`)
  let p = GcPoint { x: 10, y: 20 };
  if (p.x != 10 || p.y != 20) return 1;
  p.x = 42;
  p.y = 58;
  if (p.x + p.y != 100) return 2;

  // 2. Self-referential / cyclic WasmGC structs (`rec` group `0x4e` + `(ref null $t)`)
  let a = GcLink { val: 7, next: null };
  let b = GcLink { val: 35, next: a };
  a.next = b;

  let bNext = b.next;
  if (b.val != 35) return 3;
  // Traverse cycle: a -> b -> a -> val (using native WasmGC `ref.is_null` + `ref.eq` + `struct.get`)
  let aNext = a.next;
  if (aNext == null || bNext == null) return 6;
  if (aNext != b || bNext != a) return 7;
  if (aNext.val != 35) return 4;
  if (bNext.val != 7) return 5;
  return 0;
}
