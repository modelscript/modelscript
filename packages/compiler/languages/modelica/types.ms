// SPDX-License-Identifier: AGPL-3.0-or-later
// Semantic ModelScript handles, flags, enums, and CST structs for Modelica.

import { scratchAlloc, sliceEq } from "../../stage0/arena";
import { CstArena, CstNode } from "../../dsl/linear-cst";

// Distinct handle type aliases (zero-overhead over i32, preventing handle mixups at API boundaries)
export type CstId = i32;
export type ClassId = i32;
export type ExprId = i32;
export type VarId = i32;
export type PathId = i32;
export type NameId = i32;
export type PortId = i32;
export type RuleKind = i32;
export type TokKind = i32;
export type ClassFlags = i32;
export type CompFlags = i32;
export type ModFlags = i32;

export const CST_NONE: CstId = -1;
export const CLASS_NONE: ClassId = -1;
export const EXPR_NONE: ExprId = -1;
export const VAR_NONE: VarId = -1;
export const PATH_NONE: PathId = -1;
export const NAME_NONE: NameId = -1;
export const PORT_NONE: PortId = -1;

// GLR multi-char operator token kinds (registered in glr-tables.ms)
export const GLR_OP_DOT_PLUS: TokKind = 500;  // .+
export const GLR_OP_DOT_MINUS: TokKind = 501; // .-
export const GLR_OP_DOT_STAR: TokKind = 502;  // .*
export const GLR_OP_DOT_SLASH: TokKind = 503; // ./
export const GLR_OP_DOT_POW: TokKind = 504;   // .^
export const GLR_OP_EQEQ: TokKind = 505;      // ==
export const GLR_OP_NEQ: TokKind = 506;       // <>
export const GLR_OP_LE: TokKind = 507;        // <=
export const GLR_OP_GE: TokKind = 508;        // >=
export const GLR_OP_ASSIGN: TokKind = 509;    // :=

export enum MoArrayMode {
  Auto,
  Scalarize,
  Preserve
}

export enum StmtBranchKind {
  IfMain,
  ElseIf,
  ElseBranch
}

export struct StrSlice {
  ptr: usize;
  len: i32;

  isEmpty(): bool {
    return this.len <= 0 || this.ptr == 0;
  }

  eq(other: StrSlice): bool {
    return this.len == other.len && sliceEq(this.ptr, this.len, other.ptr, other.len);
  }

  eqLit(lit: ptr<u8>, litLen: i32): bool {
    return this.len == litLen && sliceEq(this.ptr, this.len, lit as usize, litLen);
  }
}

export struct CallInfo {
  callee: CstId;
  argCont: CstId;
  isCall: bool;

  hasArgs(): bool {
    return this.isCall && this.argCont >= 0;
  }
}

export struct UnpackedArg {
  valid: bool;
  modFlags: ModFlags;
  redeclType: CstId;
  targetName: CstId;
  subMod: CstId;
  valCst: CstId;
  constrainingClause: CstId;
  isBreak: bool;
}

export struct ClassSections {
  elLists: ptr<CstId>;
  elProt: ptr<CompFlags>;
  elCount: i32;
  eqSecs: ptr<CstId>;
  eqInit: ptr<i32>;
  eqCount: i32;
  algSecs: ptr<CstId>;
  algInit: ptr<i32>;
  algCount: i32;
  extClauses: ptr<CstId>;
  extCount: i32;
}

@inline
export function strSlice(ptr: usize, len: i32): StrSlice {
  let s: StrSlice = scratchAlloc(sizeof(StrSlice)) as StrSlice;
  s.ptr = ptr;
  s.len = len;
  return s;
}

@inline
export function cstNode(arena: CstArena, id: CstId): CstNode {
  return (arena.nodesPtr + ((id * 28) as usize)) as CstNode;
}

@inline
export function moCstKind(arena: CstArena, id: CstId): i32 {
  if (id < 0) return -1;
  return cstNode(arena, id).kind;
}

@inline
export function cstStart(arena: CstArena, id: CstId): i32 {
  if (id < 0) return 0;
  return cstNode(arena, id).start;
}

@inline
export function cstEnd(arena: CstArena, id: CstId): i32 {
  if (id < 0) return 0;
  return cstNode(arena, id).end;
}

@inline
export function cstField(arena: CstArena, id: CstId): i32 {
  if (id < 0) return 0;
  return cstNode(arena, id).fieldId;
}

@inline
export function cstFirstChild(arena: CstArena, id: CstId): CstId {
  if (id < 0) return CST_NONE;
  return cstNode(arena, id).firstChild;
}

@inline
export function cstLastChild(arena: CstArena, id: CstId): CstId {
  if (id < 0) return CST_NONE;
  return cstNode(arena, id).lastChild;
}

@inline
export function cstNextSibling(arena: CstArena, id: CstId): CstId {
  if (id < 0) return CST_NONE;
  return cstNode(arena, id).nextSibling;
}

@inline
export function cstTextPtr(arena: CstArena, id: CstId): usize {
  if (id < 0) return arena.srcPtr;
  let n: CstNode = cstNode(arena, id);
  return arena.srcPtr + (n.start as usize);
}

@inline
export function cstTextLen(arena: CstArena, id: CstId): i32 {
  if (id < 0) return 0;
  let n: CstNode = cstNode(arena, id);
  let l: i32 = n.end - n.start;
  return l if l > 0 else 0;
}
