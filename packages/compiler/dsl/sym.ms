// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared reified symbolic-AST structs and relocation helpers for DSL modules.

export struct SymBlockHeader {
  entPtr: usize;
  entLen: i32;
  blkPtr: usize;
  blkLen: i32;
  firstExpr: usize;
  exprCount: i32;
}

export struct SymAnnEntry {
  targetKind: i32; // 1 = entity/meta, 2 = prop, 3 = sym_block, 4 = extends
  targetIdx: i32;  // propIdx or symIdx (or -1)
  entPtr: usize;
  entLen: i32;
  targetPtr: usize;
  targetLen: i32;
  annPtr: usize;
  annLen: i32;
  argPtr: usize;
  argLen: i32;
  intVal: i32;
  hasInt: i32;
}

export struct SymNode {
  kind: i32;
  op: i32;
  resolvedType: i32;
  intVal: i32;
  floatVal: f64;
  namePtr: usize;
  nameLen: i32;
  leftPtr: usize;
  rightPtr: usize;
  nextPtr: usize;
}

export function reloc(ptr: usize, delta: usize): usize {
  return ptr + delta if ptr != 0 else 0;
}

@unsafe
export function symStrEq(p1: usize, l1: i32, p2: usize, l2: i32): bool {
  if (l1 != l2) return false;
  let i: i32 = 0;
  while (i < l1) {
    if (load<u8>(p1 + (i as usize)) != load<u8>(p2 + (i as usize))) return false;
    i += 1;
  }
  return true;
}

@unsafe
export function symLitEq(ptr: usize, len: i32, s: usize): bool {
  let sl: i32 = 0;
  while (load<u8>(s + (sl as usize)) != 0) sl += 1;
  return symStrEq(ptr, len, s, sl);
}
