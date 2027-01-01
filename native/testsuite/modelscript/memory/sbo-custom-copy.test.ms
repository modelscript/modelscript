// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-annotation custom copy lifecycle hook (`onCopy(): void`) on a value struct
// implementing Small Buffer Optimization (SBO) with a self-referential inline pointer.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

struct SmallString {
  inlineBuf: u8[24];
  len: i32;
  isInline: bool;
  ptr: u8*;

  onCopy(): void {
    if (this.isInline) {
      unsafe {
        this.ptr = &this.inlineBuf[0];
      }
    }
  }

  readByte(idx: i32): u8 {
    unsafe {
      return this.ptr[idx];
    }
  }

  inlineAddr(): usize {
    unsafe {
      return (&this.inlineBuf[0]) as usize;
    }
  }

  ptrAddr(): usize {
    return this.ptr as usize;
  }
}

function emptyInline(len: i32): SmallString {
  let s = SmallString {
    inlineBuf: [
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
    ],
    len: len,
    isInline: true,
    ptr: 0 as u8*,
  };
  unsafe {
    s.ptr = &s.inlineBuf[0];
  }
  return s;
}

let gSavedLocalPtr: usize = 0;

function makeSmallFromLocal(b0: u8, b1: u8, b2: u8): SmallString {
  let s = SmallString {
    inlineBuf: [
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0,
    ],
    len: 3,
    isInline: true,
    ptr: 0 as u8*,
  };
  s.inlineBuf[0] = b0;
  s.inlineBuf[1] = b1;
  s.inlineBuf[2] = b2;
  unsafe {
    s.ptr = &s.inlineBuf[0];
  }
  gSavedLocalPtr = s.ptrAddr();
  return s;
}

function verifyByValue(s: SmallString, callerPtr: usize, exp0: u8, exp1: u8): i32 {
  if (s.ptrAddr() == callerPtr) return 1;
  if (s.ptrAddr() != s.inlineAddr()) return 2;
  if (s.readByte(0) != exp0) return 3;
  if (s.readByte(1) != exp1) return 4;
  // Mutating the callee copy's inlineBuf must update reads via s.ptr.
  s.inlineBuf[0] = 77u8;
  if (s.readByte(0) != 77u8) return 5;
  return 0;
}

export function test_sbo_custom_copy(): i32 {
  arenaInit(4);

  // 1. Copy via `let b = a;` must run `onCopy()` and point `b.ptr` to `b.inlineBuf`.
  let a = emptyInline(3);
  a.inlineBuf[0] = 65u8; // 'A'
  a.inlineBuf[1] = 66u8; // 'B'
  a.inlineBuf[2] = 67u8; // 'C'
  if (a.ptrAddr() != a.inlineAddr()) return 1;

  let b = a;
  if (b.ptrAddr() == a.ptrAddr()) return 2;
  if (b.ptrAddr() != b.inlineAddr()) return 3;
  if (b.readByte(0) != 65u8 || b.readByte(1) != 66u8 || b.readByte(2) != 67u8) return 4;

  // 2. Mutating `a.inlineBuf[0]` must NOT change `b.readByte(0)`.
  a.inlineBuf[0] = 90u8; // 'Z'
  if (a.readByte(0) != 90u8) return 5;
  if (b.readByte(0) != 65u8) return 6;
  // Mutating `b.inlineBuf[1]` MUST change `b.readByte(1)` (not stale pointer).
  b.inlineBuf[1] = 88u8; // 'X'
  if (b.readByte(1) != 88u8) return 7;
  if (a.readByte(1) != 66u8) return 8;

  // 3. Returning a local SmallString by value preserves a valid `ptr` pointing to the returned copy's `inlineBuf`
  //    (note: shadow-stack slot reuse / NRVO may lawfully place `r` at `gSavedLocalPtr`, so assert the pointer invariant).
  let r = makeSmallFromLocal(72u8, 105u8, 33u8); // "Hi!"
  let _saved = gSavedLocalPtr;
  if (r.ptrAddr() != r.inlineAddr()) return 10;
  if (r.readByte(0) != 72u8 || r.readByte(1) != 105u8 || r.readByte(2) != 33u8) return 11;
  r.inlineBuf[0] = 74u8; // 'J'
  if (r.readByte(0) != 74u8) return 12;

  // Direct member/method access on returned SmallString.
  if (makeSmallFromLocal(80u8, 81u8, 82u8).readByte(0) != 80u8) return 13;

  // 4. Passing a SmallString by value preserves a valid `ptr` pointing to the callee's copy.
  let argRc = verifyByValue(a, a.ptrAddr(), 90u8, 66u8);
  if (argRc != 0) return 20 + argRc;
  // Callee mutation must not affect caller `a`.
  if (a.readByte(0) != 90u8) return 14;

  // Non-inline SmallString (`isInline == false`) must keep its external heap pointer unchanged.
  unsafe {
    let ext = alloc(4) as u8*;
    ext[0] = 11u8;
    ext[1] = 22u8;
    let heapStr = SmallString {
      inlineBuf: [
        0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0,
      ],
      len: 2,
      isInline: false,
      ptr: ext,
    };
    let heapCopy = heapStr;
    if (heapCopy.ptrAddr() != (ext as usize)) return 15;
    if (heapCopy.readByte(0) != 11u8 || heapCopy.readByte(1) != 22u8) return 16;
  }

  return 0;
}
