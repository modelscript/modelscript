// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 E2E test: auto-ZST structs (empty and recursively empty, vs @repr("C")),
// move-only `MustClose` value structs with static `Type_close(&x)` cleanup across normal,
// early-return, and `throw` paths, auto-pinned in-place stack construction, and `Slab.emplace`.
import { MustClose } from "@modelscript/std/core/closeable";
import { Slab } from "@modelscript/std/mem/slab";

let gLog: i32 = 0;

struct EmptyMarker {}

struct NestedZst {
  a: EmptyMarker;
  b: EmptyMarker;
}

@repr("C")
struct CEmpty {}

struct WithZst {
  tag: i32;
  m: EmptyMarker;
  n: NestedZst;
}

struct StrictToken implements MustClose {
  id: i32;
  open: bool;

  close(): void {
    if (this.open) {
      this.open = false;
      gLog = gLog * 10 + this.id;
    }
  }

  release(): void {
    this.close();
  }
}

struct SlabItem {
  x: i32;
  y: i32;
}

function testZstFields(): i32 {
  let e = EmptyMarker {};
  let nz = NestedZst { a: e, b: EmptyMarker {} };
  let w = WithZst { tag: 42, m: e, n: nz };
  let _ce = CEmpty {};
  return w.tag;
}

function runEarlyReturn(early: bool): i32 {
  let tok = StrictToken { id: 3, open: true };
  if (early) {
    tok.release();
    return 10;
  }
  tok.release();
  return 20;
}

function runThrowing(shouldThrow: bool): i32 throws i32 {
  let tok = StrictToken { id: 5, open: true };
  if (shouldThrow) {
    tok.release();
    throw 77;
  }
  tok.release();
  return 1;
}

function testMoveOwnership(): i32 {
  let a = StrictToken { id: 7, open: true };
  let b = a;
  b.release();
  return 1;
}

function testSlabEmplace(): i32 {
  let slab = new Slab<SlabItem>(2);
  let p1 = slab.emplace(SlabItem { x: 11, y: 31 });
  if (p1 == null) return 1;
  let v1 = p1;
  if (v1.x + v1.y != 42) return 2;

  let p2 = slab.emplacePtr();
  if (p2 == null) return 3;
  unsafe {
    let raw = p2;
    raw.x = 19;
    raw.y = 23;
    if (raw.x + raw.y != 42) return 4;
    slab.freePtr(raw);
  }
  slab.free(v1);
  slab.close();
  return 0;
}

export function test_zst_moveonly_pinned(): i32 {
  if (testZstFields() != 42) return 1;

  // Early return runs static `StrictToken_close` exactly once.
  gLog = 0;
  if (runEarlyReturn(true) != 10) return 2;
  if (gLog != 3) return 3;

  // Explicit `release()` suppresses duplicate scope-exit close.
  gLog = 0;
  if (runEarlyReturn(false) != 20) return 4;
  if (gLog != 3) return 5;

  // Throwing path runs static `StrictToken_close` exactly once.
  gLog = 0;
  let caught = 0;
  try {
    let _ = runThrowing(true);
  } catch (err) {
    caught = err;
  }
  if (caught != 77) return 6;
  if (gLog != 5) return 7;

  // Moving `a -> b` transfers ownership so close runs once (not twice).
  gLog = 0;
  if (testMoveOwnership() != 1) return 8;
  if (gLog != 7) return 9;

  // Safe `Slab.emplace` and `Slab.emplacePtr`.
  if (testSlabEmplace() != 0) return 10;

  return 0;
}
