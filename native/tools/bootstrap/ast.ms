// SPDX-License-Identifier: AGPL-3.0-or-later
import { s0Alloc } from "./arena";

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
export const NK_MACRO_FN: i32 = 13;
export const NK_ANNOTATION: i32 = 14;

export const NK_BLOCK: i32 = 20;
export const NK_LET: i32 = 21;
export const NK_RETURN: i32 = 22;
export const NK_IF: i32 = 23;
export const NK_WHILE: i32 = 24;
export const NK_EXPR_STMT: i32 = 25;
export const NK_BREAK: i32 = 26;
export const NK_CONTINUE: i32 = 27;
export const NK_FOR: i32 = 28;
export const NK_LABEL: i32 = 29;
export const NK_JUMP: i32 = 45;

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
export const NK_CLASS: i32 = 46;
export const NK_TRAIT: i32 = 47;
export const NK_IMPL: i32 = 48;
export const NK_DEFER: i32 = 49;
export const NK_ENUM: i32 = 50;
export const NK_MATCH: i32 = 51;
export const NK_WITH: i32 = 52;
export const NK_COMPTIME_IF: i32 = 53;
export const NK_NEWTYPE: i32 = 54;
export const NK_RANGE: i32 = 55;
export const NK_COMP: i32 = 56;
export const NK_FOR_IN: i32 = 57;
export const NK_OPT_MEMBER: i32 = 58;
export const NK_COALESCE: i32 = 59;
export const NK_LAMBDA: i32 = 60;
export const NK_SLICE: i32 = 61;
export const NK_SPREAD: i32 = 62;
export const NK_QUERY: i32 = 63;
export const NK_FSTR: i32 = 64;
export const NK_PREFIX: i32 = 65;
export const NK_QNAME: i32 = 66;
export const NK_PATH_REC: i32 = 67;
export const NK_PATH_INV: i32 = 68;
export const NK_IS: i32 = 69;
export const NK_THROW: i32 = 70;
export const NK_TRY: i32 = 71;
export const NK_NEW_EXPR: i32 = 72;
export const NK_DELETE_STMT: i32 = 73;

@reference
export struct AstNode {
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
  endLine: i32;
  endCol: i32;
  intVal64: i64;
  throwsType: usize;
}

export function newNode(kind: i32, line: i32, col: i32): usize {
  let ptr = s0Alloc(sizeof(AstNode));
  let node = changetype<AstNode>(ptr);
  node.kind = kind;
  node.line = line;
  node.col = col;
  node.intVal64 = 0 as i64;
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

function eq4(p: usize, a: u8, b: u8, c: u8, d: u8): bool {
  return load<u8>(p) == a && load<u8>(p + 1) == b && load<u8>(p + 2) == c && load<u8>(p + 3) == d;
}

function eq5(p: usize, a: u8, b: u8, c: u8, d: u8, e: u8): bool {
  return eq4(p, a, b, c, d) && load<u8>(p + 4) == e;
}

function eq6(p: usize, a: u8, b: u8, c: u8, d: u8, e: u8, f: u8): bool {
  return eq5(p, a, b, c, d, e) && load<u8>(p + 5) == f;
}

function eq7(p: usize, a: u8, b: u8, c: u8, d: u8, e: u8, f: u8, g: u8): bool {
  return eq6(p, a, b, c, d, e, f) && load<u8>(p + 6) == g;
}

export function isSymBlockName(ptr: usize, len: i32): bool {
  if (ptr == 0 || len <= 0) return false;
  if (len == 4 && eq4(ptr, 114, 117, 108, 101)) return true; // rule
  if (len == 5) {
    if (eq5(ptr, 114, 117, 108, 101, 115)) return true; // rules
    if (eq5(ptr, 116, 121, 112, 101, 115)) return true; // types
    if (eq5(ptr, 97, 120, 105, 111, 109)) return true;  // axiom
    if (eq5(ptr, 102, 97, 99, 116, 115)) return true;  // facts
    if (eq5(ptr, 113, 117, 101, 114, 121)) return true; // query
    if (eq5(ptr, 108, 101, 120, 101, 114)) return true; // lexer
  }
  if (len == 6) {
    if (eq6(ptr, 97, 120, 105, 111, 109, 115)) return true;  // axioms
    if (eq6(ptr, 98, 117, 110, 100, 108, 101)) return true;  // bundle
    if (eq6(ptr, 101, 120, 116, 114, 97, 115)) return true;  // extras
  }
  if (len == 7) {
    if (eq7(ptr, 114, 101, 113, 117, 105, 114, 101)) return true; // require
    if (eq7(ptr, 112, 114, 111, 99, 101, 115, 115)) return true;  // process
  }
  if (len == 8 && eq7(ptr, 101, 113, 117, 97, 116, 105, 111) && load<u8>(ptr + 7) == 110) return true; // equation
  return false;
}
