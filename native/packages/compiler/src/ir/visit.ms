// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared, Stage-0-compatible, zero-allocation AST traversal helpers and canonical union-type
// normalization shared across compiler passes.
//
// Stage-0 compatibility rules observed here:
//   * No closures / function-pointer types (uses slot-based iteration instead).
//   * Every non-empty `switch` case ends with `break;` or `return;`.
//   * No `case A | B:` combined case patterns.
//   * No `hasName("literal")` — always pass `String.fromCString(...)`.
//   * Recursion depth bounded by `MAX_AST_VISIT_DEPTH` (128).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "./ast";

export const MAX_AST_VISIT_DEPTH: i32 = 128;

// Canonical child slot indices for slot-based AST traversal & rewriting.
export const AST_SLOT_LEFT: i32 = 0;
export const AST_SLOT_TYPE: i32 = 1;
export const AST_SLOT_RIGHT: i32 = 2;
export const AST_SLOT_EXTRA: i32 = 3;
export const AST_SLOT_THROWS: i32 = 4;
export const AST_SLOT_FIRST_CHILD: i32 = 5;
export const AST_SLOT_COUNT: i32 = 6;

// True when `node.extra` holds an executable expression/statement subtree
// (as opposed to a return type, type-arg list, or annotation chain).
export function nodeHasExprExtraChild(kind: i32): bool {
  switch (kind) {
    case NodeKind.If:
      return true;
    case NodeKind.ComptimeIf:
      return true;
    case NodeKind.Ternary:
      return true;
    case NodeKind.For:
      return true;
    case NodeKind.Slice:
      return true;
    case NodeKind.Comp:
      return true;
    case NodeKind.Prop:
      return true;
    default:
      return false;
  }
}

// True when `node.extra` holds any AST subtree (expr/stmt, type, type-arg list, or annotations).
export function nodeHasExtraChild(kind: i32): bool {
  if (nodeHasExprExtraChild(kind)) return true;
  switch (kind) {
    case NodeKind.GlobalLet:
      return true;
    case NodeKind.NewExpr:
      return true;
    case NodeKind.Call:
      return true;
    case NodeKind.Fn:
      return true;
    case NodeKind.Lambda:
      return true;
    case NodeKind.Struct:
      return true;
    case NodeKind.Class:
      return true;
    case NodeKind.Trait:
      return true;
    case NodeKind.Enum:
      return true;
    default:
      return false;
  }
}

// True when `node.left` holds a child AST subtree (for decls, `left` holds type params).
export function nodeHasLeftChild(kind: i32): bool {
  switch (kind) {
    case NodeKind.Int:
      return false;
    case NodeKind.Float:
      return false;
    case NodeKind.Bool:
      return false;
    case NodeKind.Str:
      return false;
    case NodeKind.Ident:
      return false;
    case NodeKind.Null:
      return false;
    case NodeKind.Break:
      return false;
    case NodeKind.Continue:
      return false;
    case NodeKind.TypeNamed:
      return false;
    case NodeKind.GlobalLet:
      return false;
    case NodeKind.Let:
      return false;
    case NodeKind.Field:
      return false;
    case NodeKind.Param:
      return false;
    case NodeKind.ArrayLit:
      return false;
    case NodeKind.NewExpr:
      return false;
    case NodeKind.Block:
      return false;
    case NodeKind.Lambda:
      return false;
    case NodeKind.Program:
      return false;
    default:
      return true;
  }
}

// True when `node.left` holds an executable expression/statement subtree (excludes decl type params).
export function nodeHasExprLeftChild(kind: i32): bool {
  if (!nodeHasLeftChild(kind)) return false;
  switch (kind) {
    case NodeKind.Fn:
      return false;
    case NodeKind.Struct:
      return false;
    case NodeKind.Class:
      return false;
    case NodeKind.Trait:
      return false;
    case NodeKind.Enum:
      return false;
    default:
      return true;
  }
}

// True when `node.right` holds a child AST subtree (covers GlobalLet, For.right step, TypeNamed.right, etc.).
export function nodeHasRightChild(kind: i32): bool {
  switch (kind) {
    case NodeKind.Int:
      return false;
    case NodeKind.Float:
      return false;
    case NodeKind.Bool:
      return false;
    case NodeKind.Str:
      return false;
    case NodeKind.Ident:
      return false;
    case NodeKind.Null:
      return false;
    case NodeKind.Break:
      return false;
    case NodeKind.Continue:
      return false;
    case NodeKind.Throw:
      return false;
    case NodeKind.Return:
      return false;
    case NodeKind.ExprStmt:
      return false;
    case NodeKind.Defer:
      return false;
    case NodeKind.DeleteStmt:
      return false;
    case NodeKind.Spread:
      return false;
    case NodeKind.ArrayLit:
      return false;
    case NodeKind.RecordLit:
      return false;
    case NodeKind.NewExpr:
      return false;
    case NodeKind.Match:
      return false;
    case NodeKind.Block:
      return false;
    case NodeKind.Program:
      return false;
    default:
      return true;
  }
}

// True when `node.right` holds an executable expression/statement subtree (excludes type/base-class slots).
export function nodeHasExprRightChild(kind: i32): bool {
  if (!nodeHasRightChild(kind)) return false;
  switch (kind) {
    case NodeKind.TypeNamed:
      return false;
    case NodeKind.Struct:
      return false;
    case NodeKind.Class:
      return false;
    case NodeKind.Trait:
      return false;
    case NodeKind.Enum:
      return false;
    default:
      return true;
  }
}

// True when `node.typeNode` holds a type AST node (or annotation/implements chain).
export function nodeHasTypeNode(kind: i32): bool {
  switch (kind) {
    case NodeKind.GlobalLet:
      return true;
    case NodeKind.Let:
      return true;
    case NodeKind.Param:
      return true;
    case NodeKind.Field:
      return true;
    case NodeKind.Cast:
      return true;
    case NodeKind.Is:
      return true;
    case NodeKind.NewExpr:
      return true;
    case NodeKind.ArrayLit:
      return true;
    case NodeKind.Try:
      return true;
    case NodeKind.Struct:
      return true;
    case NodeKind.Class:
      return true;
    case NodeKind.Trait:
      return true;
    case NodeKind.Fn:
      return true;
    case NodeKind.Newtype:
      return true;
    default:
      return false;
  }
}

// True when `node.firstChild` holds a `next`-linked child list (body, args, elements, props, type args, etc.).
export function nodeHasFirstChildList(kind: i32): bool {
  switch (kind) {
    case NodeKind.Program:
      return true;
    case NodeKind.Block:
      return true;
    case NodeKind.ArrayLit:
      return true;
    case NodeKind.RecordLit:
      return true;
    case NodeKind.NewExpr:
      return true;
    case NodeKind.For:
      return true;
    case NodeKind.Match:
      return true;
    case NodeKind.Call:
      return true;
    case NodeKind.Lambda:
      return true;
    case NodeKind.TypeNamed:
      return true;
    case NodeKind.Fn:
      return true;
    case NodeKind.Struct:
      return true;
    case NodeKind.Class:
      return true;
    case NodeKind.Trait:
      return true;
    case NodeKind.Enum:
      return true;
    case NodeKind.Prop:
      return true;
    default:
      return false;
  }
}

// Return the child node stored in `slot` for `node` (does not inspect `next`).
export function getAstSlot(node: AstNode, slot: i32): AstNode? {
  switch (slot) {
    case AST_SLOT_LEFT:
      return node.left;
    case AST_SLOT_TYPE:
      return node.typeNode;
    case AST_SLOT_RIGHT:
      return node.right;
    case AST_SLOT_EXTRA:
      return node.extra;
    case AST_SLOT_THROWS:
      return node.throwsType;
    case AST_SLOT_FIRST_CHILD:
      return node.firstChild;
    default:
      return null;
  }
}

// Write `val` into `slot` of `node`.
export function setAstSlot(node: AstNode, slot: i32, val: AstNode?): void {
  switch (slot) {
    case AST_SLOT_LEFT:
      node.left = val;
      break;
    case AST_SLOT_TYPE:
      node.typeNode = val;
      break;
    case AST_SLOT_RIGHT:
      node.right = val;
      break;
    case AST_SLOT_EXTRA:
      node.extra = val;
      break;
    case AST_SLOT_THROWS:
      node.throwsType = val;
      break;
    case AST_SLOT_FIRST_CHILD:
      node.firstChild = val;
      break;
    default:
      break;
  }
}

// True when `slot` on `node` represents a `next`-linked list rather than a single child node.
// Never follow `.next` on single-child statement/expression slots (e.g., `If.right`, `For.extra`).
export function astSlotIsChain(node: AstNode, slot: i32): bool {
  let k = node.kind;
  switch (slot) {
    case AST_SLOT_FIRST_CHILD:
      return true;
    case AST_SLOT_LEFT:
      return k == NodeKind.Fn || k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait || k == NodeKind.Enum;
    case AST_SLOT_EXTRA:
      return k == NodeKind.Call || k == NodeKind.GlobalLet || k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait || k == NodeKind.Enum;
    case AST_SLOT_TYPE:
      return k == NodeKind.Fn || k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait;
    default:
      return false;
  }
}

// True when `slot` holds a valid child subtree for `node` in full-tree traversal (types + exprs + stmts).
export function nodeVisitsSlot(node: AstNode, slot: i32): bool {
  let k = node.kind;
  switch (slot) {
    case AST_SLOT_LEFT:
      return nodeHasLeftChild(k);
    case AST_SLOT_TYPE:
      return nodeHasTypeNode(k);
    case AST_SLOT_RIGHT:
      return nodeHasRightChild(k);
    case AST_SLOT_EXTRA:
      return nodeHasExtraChild(k);
    case AST_SLOT_THROWS:
      return k == NodeKind.Fn || k == NodeKind.Lambda;
    case AST_SLOT_FIRST_CHILD:
      return nodeHasFirstChildList(k);
    default:
      return false;
  }
}

// True when `root` contains `target` anywhere in its subtree (covers all edge-case node kinds,
// including GlobalLet, ArrayLit, RecordLit, NewExpr, Prop, Spread, Ternary, Throw, For, ForIn,
// While, If, ComptimeIf, Try, Match, Defer, Lambda, Block, Slice, Comp, and TypeNamed.right).
export function astContainsNode(root: AstNode?, target: AstNode, depth: i32): bool {
  if (root == null || depth > MAX_AST_VISIT_DEPTH) return false;
  let n = root;
  if ((n as usize) == (target as usize)) return true;
  let slot = 0;
  while (slot < AST_SLOT_COUNT) {
    if (nodeVisitsSlot(n, slot)) {
      let ch = getAstSlot(n, slot);
      if (astSlotIsChain(n, slot)) {
        while (ch != null) {
          if (astContainsNode(ch, target, depth + 1)) return true;
          ch = ch.next;
        }
      } else if (ch != null) {
        if (astContainsNode(ch, target, depth + 1)) return true;
      }
    }
    slot += 1;
  }
  return false;
}

// =============================================================================
// Canonical `__union<...>` type normalization (pure, zero circular deps with passes/unions.ms).
//
// Keeps the node name `"__union"` (so `passes/throws.ms`'s `isErrorTypeCompatible` continues to
// inspect union error types) while:
//   * flattening nested `__union<...>` nodes,
//   * recursively canonicalizing compound member types (both `firstChild` type args and `right`),
//   * sorting members lexicographically by mangled key (matching `passes/unions.ms`),
//   * deduplicating identical member keys, and
//   * collapsing degenerate 1-member `__union<T>` to `T` in place (preserving `.next`).
// =============================================================================

class CanonUnionMember {
  key: String;
  ty: AstNode;
  next: CanonUnionMember?;
}

export function isAstUnionType(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  return ty.hasName(String.fromCString("__union" as usize));
}

function compareKeyViews(a: String, b: String): i32 {
  let aLen = a.len as i32;
  let bLen = b.len as i32;
  let minLen = aLen if aLen < bLen else bLen;
  let i = 0;
  while (i < minLen) {
    unsafe { let ca = a.data[i] as i32;
    let cb = b.data[i] as i32;
    if (ca < cb) return -1;
    if (ca > cb) return 1; }
    i += 1;
  }
  if (aLen < bLen) return -1;
  if (aLen > bLen) return 1;
  return 0;
}

function insertSortedUniqueCanonMember(head: CanonUnionMember?, key: String, ty: AstNode): CanonUnionMember {
  let cur = head;
  let prev: CanonUnionMember? = null;
  while (cur != null) {
    let cmp = compareKeyViews(key, cur.key);
    if (cmp == 0) {
      return head if head != null else cur;
    }
    if (cmp < 0) break;
    prev = cur;
    cur = cur.next;
  }
  let item = CanonUnionMember { key: key, ty: ty, next: cur };
  if (prev == null) return item;
  prev.next = item;
  return head if head != null else item;
}

function collectCanonUnionMembers(ty: AstNode?, head: CanonUnionMember?, depth: i32): CanonUnionMember? {
  if (ty == null || depth > MAX_AST_VISIT_DEPTH) return head;
  if (isAstUnionType(ty)) {
    let acc = head;
    let ch = ty.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      acc = collectCanonUnionMembers(ch, acc, depth + 1);
      ch = nxt;
    }
    return acc;
  }
  canonicalizeUnionTypeInPlace(ty, depth + 1);
  let key = canonicalAstTypeKey(ty);
  return insertSortedUniqueCanonMember(head, key, ty);
}

// Write the canonical mangled key for any `TypeNamed` / `Int` type AST node.
// Matches `passes/unions.ms:mangleTypeKey` and `passes/monomorph.ms:writeTypeNodeIdent`.
export function writeCanonicalAstTypeKey(buf: ByteBuffer, ty: AstNode?, depth: i32): void {
  if (ty == null) {
    buf.writeString("void" as u8*);
    return;
  }
  if (depth > MAX_AST_VISIT_DEPTH) return;
  if (isAstUnionType(ty)) {
    let members = collectCanonUnionMembers(ty, null, depth + 1);
    if (members == null) {
      buf.writeView(ty.nameView());
      return;
    }
    if (members.next == null) {
      writeCanonicalAstTypeKey(buf, members.ty, depth + 1);
      return;
    }
    buf.writeString("__Union" as u8*);
    let m: CanonUnionMember? = members;
    while (m != null) {
      buf.writeString("__" as u8*);
      buf.writeView(m.key);
      m = m.next;
    }
    return;
  }
  if (ty.kind == NodeKind.Int) {
    buf.writeDecimalI32(ty.intVal);
    return;
  }
  buf.writeView(ty.nameView());
  let ch = ty.firstChild;
  while (ch != null) {
    buf.writeString("__" as u8*);
    writeCanonicalAstTypeKey(buf, ch, depth + 1);
    ch = ch.next;
  }
  if (ty.right != null) {
    buf.writeString("_r_" as u8*);
    writeCanonicalAstTypeKey(buf, ty.right, depth + 1);
  }
}

export function canonicalAstTypeKey(ty: AstNode?): String {
  let b = new ByteBuffer(32);
  writeCanonicalAstTypeKey(b, ty, 0);
  return b.toView();
}

// Canonicalize a single `TypeNamed` node (and all nested type args / suffix types) in place.
// Preserves `ty.next` so linked type-arg chains (`Call.extra`, `TypeNamed.firstChild`) remain intact.
export function canonicalizeUnionTypeInPlace(ty: AstNode?, depth: i32): void {
  if (ty == null || ty.kind != NodeKind.TypeNamed || depth > MAX_AST_VISIT_DEPTH) return;
  if (isAstUnionType(ty)) {
    if (ty.firstChild == null) return;
    let members = collectCanonUnionMembers(ty, null, depth + 1);
    if (members == null) return;
    if (members.next == null) {
      // Degenerate 1-member union (e.g. `i32 | i32`): collapse to the single member in place.
      let only = members.ty;
      ty.namePtr = only.namePtr;
      ty.nameLen = only.nameLen;
      ty.op = only.op;
      ty.intVal = only.intVal;
      ty.intVal64 = only.intVal64;
      ty.extPtr = only.extPtr;
      ty.extLen = only.extLen;
      ty.firstChild = only.firstChild;
      ty.right = only.right;
      return;
    }
    let outHead: AstNode? = null;
    let outTail: AstNode? = null;
    let m: CanonUnionMember? = members;
    while (m != null) {
      let mn = m.ty;
      mn.next = null;
      if (outTail == null) outHead = mn;
      else outTail.next = mn;
      outTail = mn;
      m = m.next;
    }
    ty.firstChild = outHead;
    ty.right = null;
    return;
  }
  let ch = ty.firstChild;
  while (ch != null) {
    canonicalizeUnionTypeInPlace(ch, depth + 1);
    ch = ch.next;
  }
  if (ty.right != null) {
    canonicalizeUnionTypeInPlace(ty.right, depth + 1);
  }
}

function canonicalizeUnionsInSubtree(node: AstNode?, depth: i32): void {
  if (node == null || depth > MAX_AST_VISIT_DEPTH) return;
  let n = node;
  let k = n.kind;
  if (
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Ident ||
    k == NodeKind.Null ||
    k == NodeKind.Break ||
    k == NodeKind.Continue
  ) {
    return;
  }
  if (k == NodeKind.TypeNamed) {
    canonicalizeUnionTypeInPlace(n, depth);
    return;
  }
  let lch = n.left;
  if (lch != null && nodeHasLeftChild(k)) {
    if (k == NodeKind.Fn || k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait || k == NodeKind.Enum) {
      while (lch != null) {
        canonicalizeUnionsInSubtree(lch, depth + 1);
        lch = lch.next;
      }
    } else {
      canonicalizeUnionsInSubtree(lch, depth + 1);
    }
  }
  let tch = n.typeNode;
  if (tch != null && nodeHasTypeNode(k)) {
    if (k == NodeKind.Fn || k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait) {
      while (tch != null) {
        canonicalizeUnionsInSubtree(tch, depth + 1);
        tch = tch.next;
      }
    } else {
      canonicalizeUnionsInSubtree(tch, depth + 1);
    }
  }
  let rch = n.right;
  if (rch != null && nodeHasRightChild(k)) {
    canonicalizeUnionsInSubtree(rch, depth + 1);
  }
  let ech = n.extra;
  if (ech != null && nodeHasExtraChild(k)) {
    if (
      k == NodeKind.Call ||
      k == NodeKind.GlobalLet ||
      k == NodeKind.Struct ||
      k == NodeKind.Class ||
      k == NodeKind.Trait ||
      k == NodeKind.Enum
    ) {
      while (ech != null) {
        canonicalizeUnionsInSubtree(ech, depth + 1);
        ech = ech.next;
      }
    } else {
      canonicalizeUnionsInSubtree(ech, depth + 1);
    }
  }
  if ((k == NodeKind.Fn || k == NodeKind.Lambda) && n.throwsType != null) {
    canonicalizeUnionsInSubtree(n.throwsType, depth + 1);
  }
  let fch = n.firstChild;
  if (fch != null && nodeHasFirstChildList(k)) {
    while (fch != null) {
      canonicalizeUnionsInSubtree(fch, depth + 1);
      fch = fch.next;
    }
  }
}

// Canonicalize every `__union<...>` type node across the entire program AST before monomorphization.
export function canonicalizeUnionTypesInProgram(prog: AstNode): void {
  let cur = prog.firstChild;
  while (cur != null) {
    canonicalizeUnionsInSubtree(cur, 0);
    cur = cur.next;
  }
}
