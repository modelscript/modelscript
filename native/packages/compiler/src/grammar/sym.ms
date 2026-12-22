// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared reified symbolic-AST structs and relocation helpers for DSL modules.
import { bytesSliceEqual, cStringLength } from "@modelscript/std/mem/bytes";

export struct SymbolicBlockHeader {
  entPtr: usize;
  entLen: i32;
  blkPtr: usize;
  blkLen: i32;
  firstExpr: usize;
  exprCount: i32;
}

export struct SymbolicAnnotationEntry {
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

export class SymbolicNode {
  kind: i32;
  op: i32;
  resolvedType: i32;
  intVal: i32;
  floatVal: f64;
  namePtr: usize;
  nameLen: i32;
  leftPtr: usize;
  rightPtr: usize;
  next: SymbolicNode?;
}

export function reloc(ptr: usize, delta: usize): usize {
  return ptr + delta if ptr != 0 else 0;
}

export function relocNode(node: SymbolicNode?, delta: usize): SymbolicNode? {
  if (node == null) return null;
  if (delta == 0) return node;
  unsafe { return ((node as usize) + delta) as SymbolicNode; }
}

export function relocNodePtr(ptr: usize, delta: usize): SymbolicNode? {
  if (ptr == 0) return null;
  unsafe { return (ptr + delta) as SymbolicNode; }
}

export function symStrEq(p1: usize, l1: i32, p2: usize, l2: i32): bool {
  return bytesSliceEqual(p1, l1, p2, l2);
}

export function symLitEq(ptr: usize, len: i32, s: usize): bool {
  return bytesSliceEqual(ptr, len, s, cStringLength(s));
}
