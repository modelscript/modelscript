// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "./arena";

// Node kinds
export const NK_PROGRAM: i32 = 1;
export const NK_STRUCT: i32 = 2;
export const NK_FIELD: i32 = 3;
export const NK_FN: i32 = 4;
export const NK_PARAM: i32 = 5;
export const NK_GLOBAL_LET: i32 = 6;
export const NK_IMPORT: i32 = 7;
export const NK_METACLASS: i32 = 8;
export const NK_ENTITY: i32 = 9;

export const NK_TYPE_NAMED: i32 = 10;
export const NK_PROP: i32 = 11;
export const NK_SYM_BLOCK: i32 = 12;

export const NK_BLOCK: i32 = 20;
export const NK_LET: i32 = 21;
export const NK_RETURN: i32 = 22;
export const NK_IF: i32 = 23;
export const NK_WHILE: i32 = 24;
export const NK_EXPR_STMT: i32 = 25;
export const NK_BREAK: i32 = 26;
export const NK_CONTINUE: i32 = 27;

export const NK_INT: i32 = 30;
export const NK_BOOL: i32 = 31;
export const NK_STR: i32 = 32;
export const NK_IDENT: i32 = 33;
export const NK_UNARY: i32 = 34;
export const NK_BINARY: i32 = 35;
export const NK_ASSIGN: i32 = 36;
export const NK_CALL: i32 = 37;
export const NK_MEMBER: i32 = 38;
export const NK_INDEX: i32 = 39;
export const NK_CAST: i32 = 40;
export const NK_TERNARY: i32 = 41;
export const NK_FLOAT: i32 = 42;
export const NK_RECORD_LIT: i32 = 43;
export const NK_ARRAY_LIT: i32 = 44;

@unmanaged
export class AstNode {
  kind: i32;
  line: i32;
  col: i32;
  op: i32;
  intVal: i32;
  floatVal: f64;
  namePtr: usize;
  nameLen: i32;
  typeNode: usize;
  left: usize;
  right: usize;
  extra: usize;
  firstChild: usize;
  next: usize;
  resolvedType: i32;
  resolvedIdx: i32;
  extPtr: usize;
  extLen: i32;
}

export function newNode(kind: i32, line: i32, col: i32): usize {
  let ptr = alloc(80);
  let node = changetype<AstNode>(ptr);
  node.kind = kind;
  node.line = line;
  node.col = col;
  return ptr;
}

export function appendChild(parentPtr: usize, childPtr: usize): void {
  if (childPtr == 0) return;
  let parent = changetype<AstNode>(parentPtr);
  if (parent.firstChild == 0) {
    parent.firstChild = childPtr;
    return;
  }
  let cur = parent.firstChild;
  while (changetype<AstNode>(cur).next != 0) {
    cur = changetype<AstNode>(cur).next;
  }
  changetype<AstNode>(cur).next = childPtr;
}
