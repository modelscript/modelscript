// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation linear CST TreeCursor ported from packages/dsl/src/codegen/runtime/parser/cursor.ts
import { alloc } from "../stage0/arena";
import { CstNode, cstNodePtr } from "./linear-cst";

export struct CstCursor {
  arenaPtr: usize;
  stackPtr: usize;
  depth: i32;
  cap: i32;
}

export function cursorNew(arenaPtr: usize, rootId: i32): usize {
  let cap: i32 = 1024;
  let cPtr: usize = alloc(sizeof(CstCursor));
  let c: CstCursor = changetype<CstCursor>(cPtr);
  c.arenaPtr = arenaPtr;
  c.stackPtr = alloc(cap * 4);
  c.cap = cap;
  c.depth = 0;
  if (rootId >= 0) {
    store<i32>(c.stackPtr, rootId);
    c.depth = 1;
  }
  return cPtr;
}

export function cursorReset(cPtr: usize, rootId: i32): void {
  let c: CstCursor = changetype<CstCursor>(cPtr);
  c.depth = 0;
  if (rootId >= 0) {
    store<i32>(c.stackPtr, rootId);
    c.depth = 1;
  }
}

export function cursorNodeId(cPtr: usize): i32 {
  let c: CstCursor = changetype<CstCursor>(cPtr);
  if (c.depth <= 0) return -1;
  return load<i32>(c.stackPtr + (((c.depth - 1) * 4) as usize));
}

export function cursorKind(cPtr: usize): i32 {
  let id: i32 = cursorNodeId(cPtr);
  if (id < 0) return -1;
  return changetype<CstNode>(cstNodePtr(changetype<CstCursor>(cPtr).arenaPtr, id)).kind;
}

export function cursorStart(cPtr: usize): i32 {
  let id: i32 = cursorNodeId(cPtr);
  if (id < 0) return -1;
  return changetype<CstNode>(cstNodePtr(changetype<CstCursor>(cPtr).arenaPtr, id)).start;
}

export function cursorEnd(cPtr: usize): i32 {
  let id: i32 = cursorNodeId(cPtr);
  if (id < 0) return -1;
  return changetype<CstNode>(cstNodePtr(changetype<CstCursor>(cPtr).arenaPtr, id)).end;
}

export function cursorGotoFirstChild(cPtr: usize): bool {
  let c: CstCursor = changetype<CstCursor>(cPtr);
  let id: i32 = cursorNodeId(cPtr);
  if (id < 0) return false;
  let fc: i32 = changetype<CstNode>(cstNodePtr(c.arenaPtr, id)).firstChild;
  if (fc < 0) return false;
  if (c.depth >= c.cap) {
    let nc: i32 = c.cap * 2;
    let ns: usize = alloc(nc * 4);
    for (let i: i32 = 0; i < c.depth; i++) {
      store<i32>(ns + ((i * 4) as usize), load<i32>(c.stackPtr + ((i * 4) as usize)));
    }
    c.stackPtr = ns;
    c.cap = nc;
  }
  store<i32>(c.stackPtr + ((c.depth * 4) as usize), fc);
  c.depth += 1;
  return true;
}

export function cursorGotoNextSibling(cPtr: usize): bool {
  let c: CstCursor = changetype<CstCursor>(cPtr);
  if (c.depth <= 1) return false;
  let id: i32 = load<i32>(c.stackPtr + (((c.depth - 1) * 4) as usize));
  let ns: i32 = changetype<CstNode>(cstNodePtr(c.arenaPtr, id)).nextSibling;
  if (ns < 0) return false;
  store<i32>(c.stackPtr + (((c.depth - 1) * 4) as usize), ns);
  return true;
}

export function cursorGotoParent(cPtr: usize): bool {
  let c: CstCursor = changetype<CstCursor>(cPtr);
  if (c.depth <= 1) return false;
  c.depth -= 1;
  return true;
}
