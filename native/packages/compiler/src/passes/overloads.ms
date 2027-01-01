// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-world multi-method overloading and unified multi-dispatch pass.
//
// Lowers overloaded top-level functions, struct/class methods, static methods,
// constructors, and unified class-hierarchy (`this` + args) methods into:
//   1. Zero-cost direct calls to deterministically mangled concrete functions
//      (`<base>__ov__<T1>__<T2>`) when all call-site argument types are concrete.
//   2. Compile-time-verified (exhaustive, diamond-ambiguity-free) topological
//      `NodeKind.Is` dispatchers (`<base>__vdispatch_ov__<S1>__<S2>`) when any
//      argument (including `this`) is a union type or polymorphic base class.
//
// Stage-0 bootstrap compatibility rules observed here:
//   * No closures / function-pointer types.
//   * Explicit `break;` / `return;` in every non-empty `switch` case.
//   * No combined `case A | B:` patterns.
//   * Always pass `String.fromCString(...)` to `hasName`.
//   * Bounded recursion via `MAX_AST_VISIT_DEPTH`.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileIdSpan } from "../diag";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_NEQ,
  TK_OROR,
  TK_STAR,
} from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_ABSTRACT,
  DECL_FLAG_EXPORT,
  DECL_FLAG_GETTER,
  DECL_FLAG_MDISPATCH,
  DECL_FLAG_OVERLOAD,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_PROTECTED,
  DECL_FLAG_SETTER,
  DECL_FLAG_STATIC,
  NodeKind,
  appendChild,
  makeBlock,
  makeBool,
  makeCall,
  makeIdent,
  makeIdentView,
  makeLetView,
  makeMember,
  makeParam,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import {
  joinMdispatchName,
  joinOverloadName,
  joinTypeMethodName,
  mangleTypeKey,
} from "../ir/names";
import {
  MAX_AST_VISIT_DEPTH,
  canonicalAstTypeKey,
  canonicalizeUnionTypeInPlace,
  isAstUnionType,
  writeCanonicalAstTypeKey,
} from "../ir/visit";
import { findConcreteDecl, inferExprTypeNodeRef, monoIdxBuild, monoIdxClear } from "./monomorph";

const MAX_DISPATCH_TUPLES: i32 = 4096;

export class OverloadClass {
  name: String;
  parent: OverloadClass?;
  root: OverloadClass?;
  decl: AstNode;
  isAbstract: bool;
  next: OverloadClass?;
}

export class OverloadEntry {
  fn: AstNode;
  family: OverloadFamily?;
  origName: String;
  ownerName: String;
  methodName: String;
  mangledName: String;
  paramCount: i32;
  minArity: i32;
  hasReceiver: bool;
  isStatic: bool;
  isConstructor: bool;
  isClassMethod: bool;
  isExport: bool;
  isMangled: bool;
  declIndex: i32;
  sigKey: String;
  next: OverloadEntry?;
  fnHashNext: OverloadEntry?;
}

export class OverloadFamily {
  keyName: String;
  rootClass: String;
  methodName: String;
  ownerKind: i32; // 0 = top-level fn, 1 = struct/static/ctor, 2 = class instance hierarchy
  entries: OverloadEntry?;
  entryCount: i32;
  needsMangling: bool;
  hasMultiArgVariance: bool;
  next: OverloadFamily?;
  nextOverloaded: OverloadFamily?;
  hashNext: OverloadFamily?;
}

export class OverloadLiskovEdge {
  subEntry: OverloadEntry;
  baseEntry: OverloadEntry;
  family: OverloadFamily;
  next: OverloadLiskovEdge?;
}

class CachedDispatcher {
  dispName: String;
  dispFn: AstNode;
  family: OverloadFamily;
  baseEntry: OverloadEntry?;
  branchEntries: EntryList?;
  next: CachedDispatcher?;
}

class EntryList {
  entry: OverloadEntry;
  next: EntryList?;
}

class TypeNodeList {
  ty: AstNode?;
  next: TypeNodeList?;
}

class DomainList {
  items: TypeNodeList?;
  count: i32;
  next: DomainList?;
}

class LocalEnvEntry {
  name: String;
  ty: AstNode?;
  depth: i32;
  next: LocalEnvEntry?;
}

class ReportedErrorSite {
  node: AstNode;
  next: ReportedErrorSite?;
}

const OV_BUCKETS: i32 = 4096;
const OV_MASK: i32 = 4095;

function fnv1a32Ov(ptr: usize, len: i32): u32 {
  unsafe {
    let b = ptr as u8*;
    let h: u32 = 2166136261 as u32;
    let i = 0;
    while (i < len) {
      h = (h ^ (b[i] as u32)) * (16777619 as u32);
      i += 1;
    }
    return h;
  }
}

export class OverloadRegistry {
  prog: AstNode;
  classes: OverloadClass?;
  families: OverloadFamily?;
  overloadedFamilies: OverloadFamily?;
  dispatchers: CachedDispatcher?;
  liskovEdges: OverloadLiskovEdge?;
  famBuckets: usize;
  fnBuckets: usize;
  nextDeclIndex: i32;
  anyOverloaded: bool;
  tmpCounter: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.classes = null;
    this.families = null;
    this.overloadedFamilies = null;
    this.dispatchers = null;
    this.liskovEdges = null;
    this.famBuckets = alloc((OV_BUCKETS * 8) as usize);
    this.fnBuckets = alloc((OV_BUCKETS * 8) as usize);
    this.nextDeclIndex = 0;
    this.anyOverloaded = false;
    this.tmpCounter = 0;
  }
}

let gOverloadReg: OverloadRegistry? = null;

export function resetOverloadRegistry(): void {
  gOverloadReg = null;
}

export function getOverloadRegistry(): OverloadRegistry? {
  return gOverloadReg;
}

// ── String & AST helpers ────────────────────────────────────────────────────

function strEq(a: String, b: String): bool {
  if (a.len != b.len) return false;
  return bytesSliceEqual(a.data as usize, a.len as i32, b.data as usize, b.len as i32);
}

function cmpStr(a: String, b: String): i32 {
  let minLen = a.len if a.len < b.len else b.len;
  let i: isize = 0;
  while (i < minLen) {
    unsafe { let ca = a.data[i] as i32;
    let cb = b.data[i] as i32;
    if (ca < cb) return -1;
    if (ca > cb) return 1; }
    i += 1;
  }
  if (a.len < b.len) return -1;
  if (a.len > b.len) return 1;
  return 0;
}

function viewEqLit(sv: String, lit: u8*, len: i32): bool {
  if (sv.len != (len as isize)) return false;
  return bytesSliceEqual(sv.data as usize, sv.len as i32, lit as usize, len);
}

function nodeNameEqLit(n: AstNode, lit: u8*, len: i32): bool {
  if (n.nameLen != len) return false;
  return bytesSliceEqual(n.namePtr, n.nameLen, lit as usize, len);
}

function isReceiverParam(p: AstNode): bool {
  return (
    nodeNameEqLit(p, "this" as u8*, 4) ||
    nodeNameEqLit(p, "self" as u8*, 4)
  );
}

function isExcludedOverloadMethod(mName: String): bool {
  if (mName.len <= 0) return true;
  if (viewEqLit(mName, "destructor" as u8*, 10)) return true;
  if (viewEqLit(mName, "new" as u8*, 3)) return true;
  unsafe { if (mName.len >= 2 && mName.data[0] == ('_' as u8) && mName.data[1] == ('_' as u8)) return true; }
  return false;
}

function isInternalOrGeneratedFn(fn: AstNode): bool {
  let nm = fn.nameView();
  if (nm.len <= 0) return true;
  if ((fn.op & DECL_FLAG_MDISPATCH) != 0) return true;
  unsafe { if (nm.len >= 2 && nm.data[0] == ('_' as u8) && nm.data[1] == ('_' as u8)) return true; }
  if (viewEqLit(nm, "main" as u8*, 4)) return true;
  if (viewEqLit(nm, "_start" as u8*, 6)) return true;
  // Skip trait impl methods (`Trait__Type__method`) and vdispatch/vdisp wrappers.
  let len = nm.len as i32;
  let i = 0;
  while (i + 1 < len) {
    unsafe { if (nm.data[i] == ('_' as u8) && nm.data[i + 1] == ('_' as u8)) {
      return true;
    } }
    i += 1;
  }
  return false;
}

function isOptTypeNode(ty: AstNode?): bool {
  return ty != null && ty.kind == NodeKind.TypeNamed && ty.firstChild != null && nodeNameEqLit(ty, "opt" as u8*, 3);
}

function isVoidTypeNode(ty: AstNode?): bool {
  if (ty == null) return true;
  return ty.kind == NodeKind.TypeNamed && nodeNameEqLit(ty, "void" as u8*, 4);
}

function isNullTypeNode(ty: AstNode?): bool {
  if (ty == null) return false;
  return ty.kind == NodeKind.TypeNamed && ty.firstChild == null && nodeNameEqLit(ty, "__null" as u8*, 6);
}

function isFnTypeNode(ty: AstNode?): bool {
  return ty != null && ty.kind == NodeKind.TypeNamed && nodeNameEqLit(ty, "Fn" as u8*, 2);
}

function isGenericTypeParam(fn: AstNode?, ty: AstNode?): bool {
  if (fn == null || ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
  let tp = fn.left;
  while (tp != null) {
    if (tp.nameLen > 0 && ty.hasName(tp.nameView())) return true;
    tp = tp.next;
  }
  return false;
}

function makePrimTypeLen(name: u8*, len: i32, line: i32, col: i32): AstNode {
  return makeTypeView(String.new(name as usize, len as isize), line, col);
}

function inferBuiltinReturnType(nm: String, line: i32, col: i32): AstNode? {
  let len = nm.len as i32;
  if (len < 6) return null;
  let cp = nm.data as usize;
  if (len >= 8 && bytesSliceEqual(cp, 5, "f64x2" as usize, 5)) {
    if (bytesSliceEqual(cp, len, "f64x2Extract" as usize, 12)) return makePrimTypeLen("f64" as u8*, 3, line, col);
    return makePrimTypeLen("f64x2" as u8*, 5, line, col);
  }
  if (len >= 8 && bytesSliceEqual(cp, 5, "f32x4" as usize, 5)) {
    if (bytesSliceEqual(cp, len, "f32x4Extract" as usize, 12)) return makePrimTypeLen("f32" as u8*, 3, line, col);
    return makePrimTypeLen("f32x4" as u8*, 5, line, col);
  }
  if (len >= 7 && bytesSliceEqual(cp, 5, "i32x4" as usize, 5)) {
    if (bytesSliceEqual(cp, len, "i32x4Extract" as usize, 12)) return makePrimTypeLen("i32" as u8*, 3, line, col);
    return makePrimTypeLen("i32x4" as u8*, 5, line, col);
  }
  if (bytesSliceEqual(cp, 3, "f64" as usize, 3)) {
    if (
      bytesSliceEqual(cp, len, "f64Sqrt" as usize, 7) ||
      bytesSliceEqual(cp, len, "f64Floor" as usize, 8) ||
      bytesSliceEqual(cp, len, "f64Ceil" as usize, 7) ||
      bytesSliceEqual(cp, len, "f64Nearest" as usize, 10) ||
      bytesSliceEqual(cp, len, "f64Trunc" as usize, 8) ||
      bytesSliceEqual(cp, len, "f64Abs" as usize, 6) ||
      bytesSliceEqual(cp, len, "f64Min" as usize, 6) ||
      bytesSliceEqual(cp, len, "f64Max" as usize, 6) ||
      bytesSliceEqual(cp, len, "f64Copysign" as usize, 11)
    ) {
      return makePrimTypeLen("f64" as u8*, 3, line, col);
    }
    return null;
  }
  if (bytesSliceEqual(cp, 3, "f32" as usize, 3)) {
    if (
      bytesSliceEqual(cp, len, "f32Sqrt" as usize, 7) ||
      bytesSliceEqual(cp, len, "f32Floor" as usize, 8) ||
      bytesSliceEqual(cp, len, "f32Ceil" as usize, 7) ||
      bytesSliceEqual(cp, len, "f32Nearest" as usize, 10) ||
      bytesSliceEqual(cp, len, "f32Trunc" as usize, 8) ||
      bytesSliceEqual(cp, len, "f32Abs" as usize, 6) ||
      bytesSliceEqual(cp, len, "f32Min" as usize, 6) ||
      bytesSliceEqual(cp, len, "f32Max" as usize, 6) ||
      bytesSliceEqual(cp, len, "f32Copysign" as usize, 11)
    ) {
      return makePrimTypeLen("f32" as u8*, 3, line, col);
    }
    return null;
  }
  if (bytesSliceEqual(cp, len, "simdLoad128" as usize, 11)) {
    return makePrimTypeLen("v128" as u8*, 4, line, col);
  }
  if (
    bytesSliceEqual(cp, len, "v128And" as usize, 7) ||
    bytesSliceEqual(cp, len, "v128Or" as usize, 6) ||
    bytesSliceEqual(cp, len, "v128Xor" as usize, 7) ||
    bytesSliceEqual(cp, len, "v128Not" as usize, 7)
  ) {
    return makePrimTypeLen("v128" as u8*, 4, line, col);
  }
  return null;
}

function isIndexableTypeNode(ty: AstNode): bool {
  return (
    nodeNameEqLit(ty, "ptr" as u8*, 3) ||
    nodeNameEqLit(ty, "Slice" as u8*, 5) ||
    nodeNameEqLit(ty, "__array" as u8*, 7)
  );
}

function makePrimType(name: u8*, line: i32, col: i32): AstNode {
  let sv = String.fromCString(name as usize);
  return makeTypeView(sv, line, col);
}

function makeNullType(line: i32, col: i32): AstNode {
  return makePrimType("__null" as u8*, line, col);
}

function cloneTypeSafe(ty: AstNode?): AstNode? {
  if (ty == null) return null;
  return cloneAstTree(ty, 0);
}

function writeFormattedType(b: ByteBuffer, ty: AstNode?, depth: i32): void {
  if (ty == null) {
    b.writeString("void" as u8*);
    return;
  }
  if (depth > MAX_AST_VISIT_DEPTH) return;
  if (isAstUnionType(ty)) {
    let ch = ty.firstChild;
    let i = 0;
    while (ch != null) {
      if (i > 0) b.writeString(" | " as u8*);
      writeFormattedType(b, ch, depth + 1);
      i += 1;
      ch = ch.next;
    }
    return;
  }
  if (isOptTypeNode(ty) && ty.firstChild != null) {
    writeFormattedType(b, ty.firstChild, depth + 1);
    b.writeByte('?' as u8);
    return;
  }
  if (isNullTypeNode(ty)) {
    b.writeString("null" as u8*);
    return;
  }
  b.writeView(ty.nameView());
  let ch = ty.firstChild;
  if (ch != null) {
    b.writeByte('<' as u8);
    let i = 0;
    while (ch != null) {
      if (i > 0) b.writeString(", " as u8*);
      writeFormattedType(b, ch, depth + 1);
      i += 1;
      ch = ch.next;
    }
    b.writeByte('>' as u8);
  }
}

function formatEntrySig(b: ByteBuffer, e: OverloadEntry): void {
  if (e.isClassMethod) {
    b.writeView(e.ownerName);
    b.writeByte('.' as u8);
    b.writeView(e.methodName);
  } else if (e.ownerName.len > 0) {
    b.writeView(e.ownerName);
    b.writeByte('.' as u8);
    b.writeView(e.methodName);
  } else {
    b.writeView(e.origName);
  }
  b.writeByte('(' as u8);
  let p = e.fn.firstChild;
  if (e.hasReceiver && p != null) p = p.next;
  let i = 0;
  while (p != null) {
    if (i > 0) b.writeString(", " as u8*);
    writeFormattedType(b, p.typeNode, 0);
    i += 1;
    p = p.next;
  }
  b.writeByte(')' as u8);
}

function formatTypeListTuple(b: ByteBuffer, types: TypeNodeList?): void {
  b.writeByte('(' as u8);
  let cur = types;
  let i = 0;
  while (cur != null) {
    if (i > 0) b.writeString(", " as u8*);
    writeFormattedType(b, cur.ty, 0);
    i += 1;
    cur = cur.next;
  }
  b.writeByte(')' as u8);
}

// ── Class Hierarchy ─────────────────────────────────────────────────────────

function findClassEntry(reg: OverloadRegistry, name: String): OverloadClass? {
  let c = reg.classes;
  while (c != null) {
    if (strEq(c.name, name)) return c;
    c = c.next;
  }
  return null;
}

function isSubclassOf(sub: OverloadClass?, base: OverloadClass?): bool {
  if (sub == null || base == null) return false;
  let cur: OverloadClass? = sub;
  let steps = 0;
  while (cur != null && steps < 64) {
    if (cur == base) return true;
    cur = cur.parent;
    steps += 1;
  }
  return false;
}

function classHasConcreteSubclass(reg: OverloadRegistry, cls: OverloadClass): bool {
  let c = reg.classes;
  while (c != null) {
    if (c != cls && !c.isAbstract && isSubclassOf(c, cls)) return true;
    c = c.next;
  }
  return false;
}

function classHasAnySubclass(reg: OverloadRegistry, cls: OverloadClass): bool {
  let c = reg.classes;
  while (c != null) {
    if (c != cls && isSubclassOf(c, cls)) return true;
    c = c.next;
  }
  return false;
}

function rebuildClassHierarchy(reg: OverloadRegistry): void {
  reg.classes = null;
  let cur = reg.prog.firstChild;
  while (cur != null) {
    let d = cur;
    if (d.kind == NodeKind.Class && d.left == null && d.nameLen > 0) {
      let info = OverloadClass {
        name: d.nameView(),
        parent: null,
        root: null,
        decl: d,
        isAbstract: (d.op & DECL_FLAG_ABSTRACT) != 0,
        next: reg.classes,
      };
      reg.classes = info;
    }
    cur = d.next;
  }
  let c = reg.classes;
  while (c != null) {
    let baseTy = c.decl.right;
    if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
      let p = findClassEntry(reg, baseTy.nameView());
      if (p != null && p != c) {
        c.parent = p;
      }
    }
    c = c.next;
  }
  c = reg.classes;
  while (c != null) {
    let r: OverloadClass = c;
    let steps = 0;
    while (r.parent != null && steps < 64) {
      let p = r.parent;
      if (p == null) break;
      r = p;
      steps += 1;
    }
    c.root = r;
    c = c.next;
  }
}

// ── Type Subtyping & Specificity Lattice ────────────────────────────────────

function typeKeysEqual(a: AstNode?, b: AstNode?): bool {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  let ka = canonicalAstTypeKey(a);
  let kb = canonicalAstTypeKey(b);
  return strEq(ka, kb);
}

function isSubtype(reg: OverloadRegistry, subTy: AstNode?, supTy: AstNode?): bool {
  if (subTy == null && supTy == null) return true;
  if (subTy == null || supTy == null) return false;

  // Exact canonical match always succeeds.
  if (typeKeysEqual(subTy, supTy)) return true;

  // Nullable subtyping: `null <: opt<T>` and `T <: opt<T>`.
  if (isOptTypeNode(supTy) && supTy.firstChild != null) {
    if (isNullTypeNode(subTy)) return true;
    if (isSubtype(reg, subTy, supTy.firstChild)) return true;
  }

  // Union on LHS: `(A | B) <: U` iff every member `A <: U` and `B <: U`.
  if (isAstUnionType(subTy) && subTy.firstChild != null) {
    let ch: AstNode? = subTy.firstChild;
    while (ch != null) {
      if (!isSubtype(reg, ch, supTy)) return false;
      ch = ch.next;
    }
    return true;
  }

  // Union on RHS: `T <: (U1 | U2)` iff `T <: Ui` for some i.
  if (isAstUnionType(supTy) && supTy.firstChild != null) {
    let ch: AstNode? = supTy.firstChild;
    while (ch != null) {
      if (isSubtype(reg, subTy, ch)) return true;
      ch = ch.next;
    }
    return false;
  }

  // Class inheritance subtyping: `Dog <: Animal`.
  if (
    subTy.kind == NodeKind.TypeNamed && subTy.firstChild == null &&
    supTy.kind == NodeKind.TypeNamed && supTy.firstChild == null
  ) {
    let sc = findClassEntry(reg, subTy.nameView());
    let bc = findClassEntry(reg, supTy.nameView());
    if (sc != null && bc != null && isSubclassOf(sc, bc)) {
      return true;
    }
  }

  return false;
}

function isStrictSubtype(reg: OverloadRegistry, subTy: AstNode?, supTy: AstNode?): bool {
  return isSubtype(reg, subTy, supTy) && !typeKeysEqual(subTy, supTy);
}

function getEntryParamTypeAt(entry: OverloadEntry, pos: i32): AstNode? {
  // For class instance methods, position 0 is the implicit/explicit receiver owner class.
  let idx = pos;
  let p = entry.fn.firstChild;
  if (entry.isClassMethod) {
    if (idx == 0) {
      return makeTypeView(entry.ownerName, entry.fn.line, entry.fn.col);
    }
    idx -= 1;
    if (entry.hasReceiver && p != null) p = p.next;
  } else if (entry.hasReceiver && p != null) {
    p = p.next;
  }
  while (p != null && idx > 0) {
    p = p.next;
    idx -= 1;
  }
  if (p == null) return null;
  return p.typeNode;
}

function getEntryLogicalArity(entry: OverloadEntry): i32 {
  let n = entry.paramCount;
  if (entry.hasReceiver && !entry.isClassMethod) return n;
  if (entry.isClassMethod) return n + 1;
  return n;
}

function isStrOrU8PtrTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.firstChild == null && nodeNameEqLit(ty, "str" as u8*, 3)) return true;
  if (nodeNameEqLit(ty, "ptr" as u8*, 3) && ty.firstChild != null) {
    let inner = ty.firstChild;
    if (inner != null && inner.kind == NodeKind.TypeNamed && inner.firstChild == null && nodeNameEqLit(inner, "u8" as u8*, 2)) {
      return true;
    }
  }
  return false;
}

function isStringTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
  return nodeNameEqLit(ty, "String" as u8*, 6);
}

function acceptsStringType(ty: AstNode?): bool {
  if (ty == null) return false;
  if (isStringTypeNode(ty)) return true;
  if (isOptTypeNode(ty) && ty.firstChild != null) {
    return acceptsStringType(ty.firstChild);
  }
  if (isAstUnionType(ty) && ty.firstChild != null) {
    let ch: AstNode? = ty.firstChild;
    while (ch != null) {
      if (acceptsStringType(ch)) return true;
      ch = ch.next;
    }
  }
  return false;
}

function countEntryImplicitCoercions(
  reg: OverloadRegistry,
  entry: OverloadEntry,
  argTypes: TypeNodeList?,
  argCount: i32
): i32 {
  let minA = entry.minArity + (1 if entry.isClassMethod else 0);
  let maxA = entry.paramCount + (1 if entry.isClassMethod else 0);
  if (argCount < minA || argCount > maxA) return -1;
  let conversions = 0;
  let cur = argTypes;
  let i = 0;
  while (cur != null && i < argCount) {
    let pTy = getEntryParamTypeAt(entry, i);
    if (!isSubtype(reg, cur.ty, pTy)) {
      if (isStrOrU8PtrTypeNode(cur.ty) && acceptsStringType(pTy)) {
        conversions += 1;
      } else {
        return -1;
      }
    }
    cur = cur.next;
    i += 1;
  }
  return conversions;
}

function isEntryApplicableToTypes(reg: OverloadRegistry, entry: OverloadEntry, argTypes: TypeNodeList?, argCount: i32): bool {
  let minA = entry.minArity + (1 if entry.isClassMethod else 0);
  let maxA = entry.paramCount + (1 if entry.isClassMethod else 0);
  if (argCount < minA || argCount > maxA) return false;
  let cur = argTypes;
  let i = 0;
  while (cur != null && i < argCount) {
    let pTy = getEntryParamTypeAt(entry, i);
    if (!isSubtype(reg, cur.ty, pTy)) return false;
    cur = cur.next;
    i += 1;
  }
  return true;
}

function isEntryStrictlyMoreSpecific(reg: OverloadRegistry, e1: OverloadEntry, e2: OverloadEntry, arity: i32): bool {
  let anyStrict = false;
  for (let i = 0; i < arity; i += 1) {
    let t1 = getEntryParamTypeAt(e1, i);
    let t2 = getEntryParamTypeAt(e2, i);
    if (!isSubtype(reg, t1, t2)) return false;
    if (isStrictSubtype(reg, t1, t2)) anyStrict = true;
  }
  return anyStrict;
}

function entriesHaveSameParamTypes(e1: OverloadEntry, e2: OverloadEntry, count: i32): bool {
  let p1 = e1.fn.firstChild;
  let p2 = e2.fn.firstChild;
  if (e1.hasReceiver && p1 != null) p1 = p1.next;
  if (e2.hasReceiver && p2 != null) p2 = p2.next;
  let i = 0;
  while (i < count) {
    if (p1 == null || p2 == null) return false;
    if (!typeKeysEqual(p1.typeNode, p2.typeNode)) return false;
    p1 = p1.next;
    p2 = p2.next;
    i += 1;
  }
  return true;
}

// ── Closest-match resolution result ─────────────────────────────────────────

class ResolveResult {
  kind: i32; // 0 = none, 1 = unique, 2 = ambiguous
  best: OverloadEntry?;
  conflictA: OverloadEntry?;
  conflictB: OverloadEntry?;
}

function resolveUniqueClosest(
  reg: OverloadRegistry,
  candidates: EntryList?,
  argTypes: TypeNodeList?,
  argCount: i32
): ResolveResult {
  let appHead: EntryList? = null;
  let appTail: EntryList? = null;
  let cur = candidates;
  while (cur != null) {
    if (isEntryApplicableToTypes(reg, cur.entry, argTypes, argCount)) {
      let item = EntryList { entry: cur.entry, next: null };
      if (appTail == null) { appHead = item; appTail = item; }
      else { appTail.next = item; appTail = item; }
    }
    cur = cur.next;
  }
  if (appHead == null) {
    // Fallback: allow implicit `str`/`ptr<u8>` -> `String` coercion, strictly ranked below exact/subtype matches.
    let bestConv = 2147483647;
    cur = candidates;
    while (cur != null) {
      let conv = countEntryImplicitCoercions(reg, cur.entry, argTypes, argCount);
      if (conv > 0) {
        if (conv < bestConv) {
          bestConv = conv;
          let item = EntryList { entry: cur.entry, next: null };
          appHead = item;
          appTail = item;
        } else if (conv == bestConv) {
          let item = EntryList { entry: cur.entry, next: null };
          if (appTail == null) { appHead = item; appTail = item; }
          else { appTail.next = item; appTail = item; }
        }
      }
      cur = cur.next;
    }
  }
  if (appHead == null) {
    return ResolveResult { kind: 0, best: null, conflictA: null, conflictB: null };
  }
  if (appHead.next == null) {
    return ResolveResult { kind: 1, best: appHead.entry, conflictA: null, conflictB: null };
  }

  // Find minimal (most-specific) elements in `appHead`.
  let minHead: EntryList? = null;
  let minTail: EntryList? = null;
  let a: EntryList? = appHead;
  while (a != null) {
    let dominated = false;
    let b: EntryList? = appHead;
    while (b != null) {
      if (a.entry != b.entry && isEntryStrictlyMoreSpecific(reg, b.entry, a.entry, argCount)) {
        dominated = true;
        break;
      }
      b = b.next;
    }
    if (!dominated) {
      let item = EntryList { entry: a.entry, next: null };
      if (minTail == null) { minHead = item; minTail = item; }
      else { minTail.next = item; minTail = item; }
    }
    a = a.next;
  }

  if (minHead == null) {
    return ResolveResult { kind: 0, best: null, conflictA: null, conflictB: null };
  }
  if (minHead.next == null) {
    return ResolveResult { kind: 1, best: minHead.entry, conflictA: null, conflictB: null };
  }
  return ResolveResult {
    kind: 2,
    best: null,
    conflictA: minHead.entry,
    conflictB: minHead.next.entry,
  };
}

// ── Family Collection, Validation & Mangling ────────────────────────────────

function findFamily(reg: OverloadRegistry, keyName: String, ownerKind: i32): OverloadFamily? {
  let kPtr = keyName.data as usize;
  let kLen = keyName.len as i32;
  let bucket = (((fnv1a32Ov(kPtr, kLen) ^ ((ownerKind * 2654435761) as u32)) as i32) & OV_MASK);
  let cur: OverloadFamily? = null;
  unsafe { cur = (reg.famBuckets as usize*)[bucket] as OverloadFamily; }
  while (cur != null) {
    if (
      cur.ownerKind == ownerKind &&
      (cur.keyName.len as i32) == kLen &&
      (kLen == 0 || bytesSliceEqual(cur.keyName.data as usize, kLen, kPtr, kLen))
    ) {
      return cur;
    }
    cur = cur.hashNext;
  }
  return null;
}

function getOrCreateFamily(
  reg: OverloadRegistry,
  keyName: String,
  rootClass: String,
  methodName: String,
  ownerKind: i32
): OverloadFamily {
  let existing = findFamily(reg, keyName, ownerKind);
  if (existing != null) return existing;
  let kPtr = keyName.data as usize;
  let kLen = keyName.len as i32;
  let bucket = (((fnv1a32Ov(kPtr, kLen) ^ ((ownerKind * 2654435761) as u32)) as i32) & OV_MASK);
  let prevHead: OverloadFamily? = null;
  unsafe { prevHead = (reg.famBuckets as usize*)[bucket] as OverloadFamily; }
  let fam = OverloadFamily {
    keyName: keyName,
    rootClass: rootClass,
    methodName: methodName,
    ownerKind: ownerKind,
    entries: null,
    entryCount: 0,
    needsMangling: false,
    hasMultiArgVariance: false,
    next: reg.families,
    nextOverloaded: null,
    hashNext: prevHead,
  };
  unsafe { (reg.famBuckets as usize*)[bucket] = fam as usize; }
  reg.families = fam;
  return fam;
}

function appendEntryToFamily(reg: OverloadRegistry, fam: OverloadFamily, e: OverloadEntry): void {
  e.family = fam;
  e.next = null;
  if (fam.entries == null) {
    fam.entries = e;
  } else {
    let tail = fam.entries;
    while (tail != null && tail.next != null) tail = tail.next;
    if (tail != null) tail.next = e;
  }
  fam.entryCount += 1;
  let fb = (((e.fn as usize) >> 4) as i32) & OV_MASK;
  let prevFnHead: OverloadEntry? = null;
  unsafe {
    prevFnHead = (reg.fnBuckets as usize*)[fb] as OverloadEntry;
    e.fnHashNext = prevFnHead;
    (reg.fnBuckets as usize*)[fb] = e as usize;
  }
}

function computeEntryArityAndSig(fn: AstNode, hasReceiver: bool, baseName: String): OverloadEntry {
  let p = fn.firstChild;
  if (hasReceiver && p != null) p = p.next;
  let total = 0;
  let minA = 0;
  while (p != null) {
    total += 1;
    if (p.right == null) minA += 1;
    p = p.next;
  }
  return OverloadEntry {
    fn: fn,
    family: null,
    origName: baseName,
    ownerName: String.new(0, 0),
    methodName: String.new(0, 0),
    mangledName: String.new(0, 0),
    paramCount: total,
    minArity: minA,
    hasReceiver: hasReceiver,
    isStatic: (fn.op & DECL_FLAG_STATIC) != 0,
    isConstructor: false,
    isClassMethod: false,
    isExport: (fn.op & DECL_FLAG_EXPORT) != 0,
    isMangled: false,
    declIndex: 0,
    sigKey: String.new(0, 0),
    next: null,
    fnHashNext: null,
  };
}

function entryAlreadyIndexed(reg: OverloadRegistry, fn: AstNode): bool {
  let fb = (((fn as usize) >> 4) as i32) & OV_MASK;
  let cur: OverloadEntry? = null;
  unsafe { cur = (reg.fnBuckets as usize*)[fb] as OverloadEntry; }
  while (cur != null) {
    if (cur.fn == fn) return true;
    cur = cur.fnHashNext;
  }
  return false;
}

function indexProgramFunctions(reg: OverloadRegistry): void {
  let cur = reg.prog.firstChild;
  while (cur != null) {
    let fn = cur;
    if (fn.kind == NodeKind.Fn && fn.left == null && !isInternalOrGeneratedFn(fn) && !entryAlreadyIndexed(reg, fn)) {
      if (fn.extLen == 0) {
        // Top-level function
        let name = fn.nameView();
        let fam = getOrCreateFamily(reg, name, String.new(0, 0), name, 0);
        let entry = computeEntryArityAndSig(fn, false, name);
        entry.declIndex = reg.nextDeclIndex;
        reg.nextDeclIndex += 1;
        appendEntryToFamily(reg, fam, entry);
      } else {
        // Hoisted method / static method / constructor
        let ownerName = fn.extView();
        let fullName = fn.nameView();
        let prefixLen = ownerName.len + 1;
        unsafe { if (fullName.len > prefixLen && fullName.startsWith(ownerName) && fullName.data[ownerName.len] == ('_' as u8)) {
          let mName = fullName.slice(prefixLen, fullName.len);
          if (!isExcludedOverloadMethod(mName)) {
            let isCtor = mName.equals(String.fromCString("constructor" as usize));
            let isStatic = (fn.op & DECL_FLAG_STATIC) != 0;
            let isGetter = (fn.op & DECL_FLAG_GETTER) != 0;
            let isSetter = (fn.op & DECL_FLAG_SETTER) != 0;
            let p0 = fn.firstChild;
            let hasRecv = !isStatic && p0 != null && isReceiverParam(p0);
            if (!isGetter && !isSetter) {
              let clsEntry = findClassEntry(reg, ownerName);
              if (clsEntry != null && !isCtor && !isStatic && hasRecv) {
                let rCls = clsEntry.root;
                let rootName = rCls.name if rCls != null else ownerName;
                let famKey = fullName if strEq(rootName, ownerName) else joinTypeMethodName(rootName, mName);
                let fam = getOrCreateFamily(reg, famKey, rootName, mName, 2);
                let entry = computeEntryArityAndSig(fn, true, fullName);
                entry.ownerName = ownerName;
                entry.methodName = mName;
                entry.isClassMethod = true;
                entry.declIndex = reg.nextDeclIndex;
                reg.nextDeclIndex += 1;
                appendEntryToFamily(reg, fam, entry);
              } else {
                let famKey = fullName;
                let fam = getOrCreateFamily(reg, famKey, String.new(0, 0), mName, 1);
                let entry = computeEntryArityAndSig(fn, hasRecv, fullName);
                entry.ownerName = ownerName;
                entry.methodName = mName;
                entry.isConstructor = isCtor;
                entry.isStatic = isStatic;
                entry.declIndex = reg.nextDeclIndex;
                reg.nextDeclIndex += 1;
                appendEntryToFamily(reg, fam, entry);
              }
            }
          }
        } }
      }
    }
    cur = fn.next;
  }
}

function validateAndMangleFamilies(reg: OverloadRegistry): void {
  let fam = reg.families;
  while (fam != null) {
    if (fam.entryCount >= 2) {
      let needMangle = false;
      let multiVar = false;

      if (fam.ownerKind == 0 || fam.ownerKind == 1) {
        needMangle = true;
      } else {
        // Class instance hierarchy family: only mangle if at least two entries
        // differ in non-`this` parameter count or parameter types!
        let first = fam.entries;
        let e = fam.entries;
        while (e != null) {
          if (first != null && e != first) {
            if (e.paramCount != first.paramCount || !entriesHaveSameParamTypes(e, first, e.paramCount)) {
              needMangle = true;
              multiVar = true;
              break;
            }
          }
          e = e.next;
        }
      }

      if (needMangle) {
        if (!fam.needsMangling) {
          fam.needsMangling = true;
          fam.nextOverloaded = reg.overloadedFamilies;
          reg.overloadedFamilies = fam;
        }
        fam.hasMultiArgVariance = multiVar;
        reg.anyOverloaded = true;

        // 1. Validate duplicate exact signatures, default-arg overlaps, and entry-module exports.
        let exportCountMod0 = 0;
        let a = fam.entries;
        while (a != null) {
          if (a.isExport && a.fn.fileId == 1 && fam.ownerKind == 0) {
            exportCountMod0 += 1;
            if (exportCountMod0 >= 2) {
              let msg = new ByteBuffer(128);
              msg.writeString("cannot export multiple overloads of '" as u8*);
              msg.writeView(fam.keyName);
              msg.writeString("' from the entry module" as u8*);
              diagErrorAtFileIdSpan(a.fn.fileId, a.fn.line, a.fn.col, a.fn.getEndLine(), a.fn.getEndCol(), msg.toView());
            }
          }
          let b = a.next;
          while (b != null) {
            let sameOwner = strEq(a.ownerName, b.ownerName);
            if (sameOwner) {
              if (a.paramCount == b.paramCount && entriesHaveSameParamTypes(a, b, a.paramCount)) {
                let msg = new ByteBuffer(160);
                msg.writeString("duplicate overload signature '" as u8*);
                formatEntrySig(msg, b);
                msg.writeByte(39);
                diagErrorAtFileIdSpan(b.fn.fileId, b.fn.line, b.fn.col, b.fn.getEndLine(), b.fn.getEndCol(), msg.toView());
              } else {
                // Default-argument overlap check: overlapping [minArity, maxArity] with identical prefix types.
                let hiMin = a.minArity if a.minArity > b.minArity else b.minArity;
                let loMax = a.paramCount if a.paramCount < b.paramCount else b.paramCount;
                if (hiMin <= loMax && entriesHaveSameParamTypes(a, b, hiMin)) {
                  let msg = new ByteBuffer(192);
                  msg.writeString("ambiguous overload with overlapping default arguments: '" as u8*);
                  formatEntrySig(msg, a);
                  msg.writeString("' and '" as u8*);
                  formatEntrySig(msg, b);
                  msg.writeByte(39);
                  diagErrorAtFileIdSpan(b.fn.fileId, b.fn.line, b.fn.col, b.fn.getEndLine(), b.fn.getEndCol(), msg.toView());
                }
              }
            }
            b = b.next;
          }
          a = a.next;
        }

        // 2. Mangle every entry in this family deterministically.
        let m = fam.entries;
        while (m != null) {
          if (!m.isMangled) {
            if (m.mangledName.len == 0) {
              let sig = joinOverloadName(m.origName, m.fn.firstChild, m.hasReceiver);
              m.mangledName = sig;
              m.sigKey = sig;
            }
            m.fn.setNameView(m.mangledName);
            m.fn.op = m.fn.op | DECL_FLAG_OVERLOAD;
            m.isMangled = true;
          }
          m = m.next;
        }

        // 3. Record Liskov edges `sub < base` inside class/union polymorphic families.
        if (fam.ownerKind == 2) {
          let sub = fam.entries;
          while (sub != null) {
            let base = fam.entries;
            while (base != null) {
              if (sub != base && sub.paramCount == base.paramCount) {
                let arity = sub.paramCount + 1;
                if (isEntryStrictlyMoreSpecific(reg, sub, base, arity)) {
                  reg.liskovEdges = OverloadLiskovEdge {
                    subEntry: sub,
                    baseEntry: base,
                    family: fam,
                    next: reg.liskovEdges,
                  };
                }
              }
              base = base.next;
            }
            sub = sub.next;
          }
        }
      }
    }
    fam = fam.next;
  }
}

// ── Lookup helpers for call-site resolution ─────────────────────────────────

function keyMatchesOwnerMethod(keyName: String, ownerName: String, mName: String): bool {
  let oLen = ownerName.len;
  let mLen = mName.len;
  if (keyName.len != oLen + 1 + mLen) return false;
  unsafe { if (keyName.data[oLen] != ('_' as u8)) return false; }
  if (!bytesSliceEqual(keyName.data as usize, oLen as i32, ownerName.data as usize, oLen as i32)) return false;
  return bytesSliceEqual((keyName.data as usize) + ((oLen + 1) as usize), mLen as i32, mName.data as usize, mLen as i32);
}

function findOverloadedFamily(reg: OverloadRegistry, keyName: String, ownerKind: i32): OverloadFamily? {
  let f = findFamily(reg, keyName, ownerKind);
  if (f != null && f.needsMangling) return f;
  return null;
}

function hasOverloadedMethodName(reg: OverloadRegistry, mName: String): bool {
  let f = reg.overloadedFamilies;
  while (f != null) {
    if (f.ownerKind != 0 && strEq(f.methodName, mName)) return true;
    f = f.nextOverloaded;
  }
  return false;
}

function findClassMethodFamily(reg: OverloadRegistry, clsName: String, mName: String): OverloadFamily? {
  let cls = findClassEntry(reg, clsName);
  if (cls == null) return null;
  let rootName = cls.root.name if cls.root != null else cls.name;
  let f = reg.overloadedFamilies;
  while (f != null) {
    if (f.ownerKind == 2 && strEq(f.methodName, mName) && strEq(f.rootClass, rootName)) return f;
    f = f.nextOverloaded;
  }
  return null;
}

function findStaticOrStructMethodFamily(reg: OverloadRegistry, ownerName: String, mName: String): OverloadFamily? {
  let f = reg.overloadedFamilies;
  while (f != null) {
    if (f.ownerKind == 1 && strEq(f.methodName, mName) && keyMatchesOwnerMethod(f.keyName, ownerName, mName)) return f;
    f = f.nextOverloaded;
  }
  return null;
}

function findCtorFamily(reg: OverloadRegistry, ownerName: String): OverloadFamily? {
  let ctorName = String.fromCString("constructor" as usize);
  let f = reg.overloadedFamilies;
  while (f != null) {
    if (f.ownerKind == 1 && strEq(f.methodName, ctorName) && keyMatchesOwnerMethod(f.keyName, ownerName, ctorName)) return f;
    f = f.nextOverloaded;
  }
  return null;
}

function familyEntriesToList(fam: OverloadFamily): EntryList? {
  let head: EntryList? = null;
  let tail: EntryList? = null;
  let e = fam.entries;
  while (e != null) {
    let item = EntryList { entry: e, next: null };
    if (tail == null) { head = item; tail = item; }
    else { tail.next = item; tail = item; }
    e = e.next;
  }
  return head;
}

// ── Domain Enumeration (Exhaustiveness & Diamond-Ambiguity Verification) ────

function typeContainsUnionOrPolyClass(reg: OverloadRegistry, ty: AstNode?): bool {
  if (ty == null) return false;
  if (isAstUnionType(ty) && ty.firstChild != null) return true;
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null) {
    let c = findClassEntry(reg, ty.nameView());
    if (c != null && classHasAnySubclass(reg, c)) return true;
  }
  return false;
}

function appendUniqueType(head: TypeNodeList?, ty: AstNode?): TypeNodeList? {
  let cur = head;
  while (cur != null) {
    if (typeKeysEqual(cur.ty, ty)) return head;
    cur = cur.next;
  }
  let item = TypeNodeList { ty: cloneTypeSafe(ty), next: null };
  if (head == null) return item;
  let tail = head;
  while (tail.next != null) tail = tail.next;
  tail.next = item;
  return head;
}

function countTypeList(head: TypeNodeList?): i32 {
  let n = 0;
  let c = head;
  while (c != null) {
    n += 1;
    c = c.next;
  }
  return n;
}

function expandTypeDomain(reg: OverloadRegistry, ty: AstNode?, head: TypeNodeList?, depth: i32): TypeNodeList? {
  if (ty == null || depth > 16) return appendUniqueType(head, ty);
  if (isAstUnionType(ty) && ty.firstChild != null) {
    let acc = head;
    let ch: AstNode? = ty.firstChild;
    while (ch != null) {
      acc = expandTypeDomain(reg, ch, acc, depth + 1);
      ch = ch.next;
    }
    return acc;
  }
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null) {
    let cls = findClassEntry(reg, ty.nameView());
    if (cls != null && classHasAnySubclass(reg, cls)) {
      let acc = head;
      let c = reg.classes;
      while (c != null) {
        if (!c.isAbstract && isSubclassOf(c, cls)) {
          acc = appendUniqueType(acc, makeTypeView(c.name, ty.line, ty.col));
        }
        c = c.next;
      }
      return acc;
    }
  }
  return appendUniqueType(head, ty);
}

function buildDispatchDomains(reg: OverloadRegistry, argTypes: TypeNodeList?): DomainList? {
  let head: DomainList? = null;
  let tail: DomainList? = null;
  let cur = argTypes;
  while (cur != null) {
    let domItems = expandTypeDomain(reg, cur.ty, null, 0);
    let dl = DomainList { items: domItems, count: countTypeList(domItems), next: null };
    if (tail == null) { head = dl; tail = dl; }
    else { tail.next = dl; tail = dl; }
    cur = cur.next;
  }
  return head;
}

function appendUniqueEntry(head: EntryList?, e: OverloadEntry): EntryList {
  let cur = head;
  while (cur != null) {
    if (cur.entry == e) return head if head != null else cur;
    cur = cur.next;
  }
  let item = EntryList { entry: e, next: null };
  if (head == null) return item;
  let tail = head;
  while (tail.next != null) tail = tail.next;
  tail.next = item;
  return head;
}

function topoSortEntriesMostSpecificFirst(reg: OverloadRegistry, entries: EntryList?, arity: i32): EntryList? {
  let remaining = entries;
  let outHead: EntryList? = null;
  let outTail: EntryList? = null;
  while (remaining != null) {
    // Pick the minimal (most-specific) entry with smallest declIndex for determinism.
    let pick: OverloadEntry? = null;
    let a: EntryList? = remaining;
    while (a != null) {
      let hasMoreSpecific = false;
      let b: EntryList? = remaining;
      while (b != null) {
        if (b.entry != a.entry && isEntryStrictlyMoreSpecific(reg, b.entry, a.entry, arity)) {
          hasMoreSpecific = true;
          break;
        }
        b = b.next;
      }
      if (!hasMoreSpecific) {
        if (pick == null || a.entry.declIndex < pick.declIndex) {
          pick = a.entry;
        }
      }
      a = a.next;
    }
    if (pick == null) break;
    let node = EntryList { entry: pick, next: null };
    if (outTail == null) { outHead = node; outTail = node; }
    else { outTail.next = node; outTail = node; }

    // Remove `pick` from `remaining`
    let newRem: EntryList? = null;
    let newTail: EntryList? = null;
    let r: EntryList? = remaining;
    while (r != null) {
      if (r.entry != pick) {
        let copy = EntryList { entry: r.entry, next: null };
        if (newTail == null) { newRem = copy; newTail = copy; }
        else { newTail.next = copy; newTail = copy; }
      }
      r = r.next;
    }
    remaining = newRem;
  }
  return outHead;
}

function buildArgTypeChain(types: TypeNodeList?): AstNode? {
  let head: AstNode? = null;
  let tail: AstNode? = null;
  let cur = types;
  while (cur != null) {
    let ct = cloneTypeSafe(cur.ty);
    if (ct != null) {
      ct.next = null;
      if (tail == null) { head = ct; tail = ct; }
      else { tail.next = ct; tail = ct; }
    }
    cur = cur.next;
  }
  return head;
}

function findCachedDispatcher(reg: OverloadRegistry, dispName: String): CachedDispatcher? {
  let c = reg.dispatchers;
  while (c != null) {
    if (strEq(c.dispName, dispName)) return c;
    c = c.next;
  }
  return null;
}

function unifyReturnTypes(entries: EntryList?, siteNode: AstNode): AstNode? {
  let hasVoid = false;
  let hasNonVoid = false;
  let uniqueTypes: TypeNodeList? = null;
  let cur = entries;
  while (cur != null) {
    let rt = cur.entry.fn.extra;
    if (isVoidTypeNode(rt)) {
      hasVoid = true;
    } else {
      hasNonVoid = true;
      uniqueTypes = appendUniqueType(uniqueTypes, rt);
    }
    cur = cur.next;
  }
  if (hasVoid && hasNonVoid) {
    diagErrorAtFileIdSpan(
      siteNode.fileId,
      siteNode.line,
      siteNode.col,
      siteNode.getEndLine(),
      siteNode.getEndCol(),
      String.fromCString("overloaded dispatch branches mix 'void' and non-'void' return types" as usize)
    );
    return null;
  }
  if (hasVoid || uniqueTypes == null) return null;
  if (uniqueTypes.next == null) {
    return cloneTypeSafe(uniqueTypes.ty);
  }
  let u = makeTypeView(String.fromCString("__union" as usize), siteNode.line, siteNode.col);
  let t: TypeNodeList? = uniqueTypes;
  while (t != null) {
    if (t.ty != null) appendChild(u, cloneTypeSafe(t.ty));
    t = t.next;
  }
  canonicalizeUnionTypeInPlace(u, 0);
  return u;
}

function unifyThrowsTypes(entries: EntryList?, siteNode: AstNode): AstNode? {
  let uniqueErrs: TypeNodeList? = null;
  let cur = entries;
  while (cur != null) {
    let tt = cur.entry.fn.throwsType;
    if (tt != null) {
      if (isAstUnionType(tt) && tt.firstChild != null) {
        let ch: AstNode? = tt.firstChild;
        while (ch != null) {
          uniqueErrs = appendUniqueType(uniqueErrs, ch);
          ch = ch.next;
        }
      } else {
        uniqueErrs = appendUniqueType(uniqueErrs, tt);
      }
    }
    cur = cur.next;
  }
  if (uniqueErrs == null) return null;
  if (uniqueErrs.next == null) return cloneTypeSafe(uniqueErrs.ty);
  let u = makeTypeView(String.fromCString("__union" as usize), siteNode.line, siteNode.col);
  let t: TypeNodeList? = uniqueErrs;
  while (t != null) {
    if (t.ty != null) appendChild(u, cloneTypeSafe(t.ty));
    t = t.next;
  }
  canonicalizeUnionTypeInPlace(u, 0);
  return u;
}

function makeParamName(idx: i32): String {
  let b = new ByteBuffer(12);
  b.writeString("__p" as u8*);
  b.writeDecimalI32(idx);
  return b.toView();
}

function unionContainsClassType(reg: OverloadRegistry, unionTy: AstNode, clsTy: AstNode): AstNode? {
  if (!isAstUnionType(unionTy)) return null;
  let ch = unionTy.firstChild;
  while (ch != null) {
    if (typeKeysEqual(ch, clsTy)) return ch;
    if (isSubtype(reg, clsTy, ch)) return ch;
    ch = ch.next;
  }
  return null;
}

function buildBranchCall(
  reg: OverloadRegistry,
  entry: OverloadEntry,
  argExprNames: String*,
  staticTypes: TypeNodeList?,
  argCount: i32,
  line: i32,
  col: i32
): AstNode {
  let call = makeCall(makeIdentView(entry.mangledName, line, col), line, col);
  let curTy = staticTypes;
  for (let i = 0; i < argCount; i += 1) {
    let sTy = curTy.ty if curTy != null else null;
    let pTy = getEntryParamTypeAt(entry, i);
    unsafe { let id = makeIdentView(argExprNames[i], line, col);
    // For union parameters narrowed by `if (__p_i is T_i)`, pass the bare identifier
    // so `passes/unions.ms` unboxes it cleanly via flow narrowing.
    // For class parameters narrowed by `if (x is SubCls)`, emit an explicit cast.
    if (pTy != null && sTy != null && !isAstUnionType(sTy) && !typeKeysEqual(sTy, pTy) && isSubtype(reg, pTy, sTy)) {
      let cNode = newNode(NodeKind.Cast, line, col);
      cNode.left = id;
      cNode.typeNode = cloneTypeSafe(pTy);
      appendChild(call, cNode);
    } else if (pTy != null && sTy != null && isAstUnionType(sTy) && !isAstUnionType(pTy)) {
      let holder = unionContainsClassType(reg, sTy, pTy);
      if (holder != null && !typeKeysEqual(holder, pTy)) {
        // Mixed union-of-polymorphic-class: `argExprNames[i]` is the bound `let __u_i: Holder = __p_i`.
        let cNode = newNode(NodeKind.Cast, line, col);
        cNode.left = id;
        cNode.typeNode = cloneTypeSafe(pTy);
        appendChild(call, cNode);
      } else {
        appendChild(call, id);
      }
    } else {
      appendChild(call, id);
    } }
    if (curTy != null) curTy = curTy.next;
  }
  return call;
}

function wrapBranchBody(callExpr: AstNode, isVoid: bool, line: i32, col: i32): AstNode {
  let blk = makeBlock(line, col);
  if (isVoid) {
    let es = newNode(NodeKind.ExprStmt, line, col);
    es.left = callExpr;
    appendChild(blk, es);
    appendChild(blk, newNode(NodeKind.Return, line, col));
  } else {
    let ret = newNode(NodeKind.Return, line, col);
    ret.left = callExpr;
    appendChild(blk, ret);
  }
  return blk;
}

function makeFreshUnboxName(reg: OverloadRegistry): String {
  let b = new ByteBuffer(12);
  b.writeString("__u" as u8*);
  b.writeDecimalI32(reg.tmpCounter);
  reg.tmpCounter += 1;
  return b.toView();
}

function buildGuardedBranchIf(
  reg: OverloadRegistry,
  entry: OverloadEntry,
  paramNames: String*,
  staticTypes: TypeNodeList?,
  argCount: i32,
  isVoid: bool,
  line: i32,
  col: i32
): AstNode? {
  // Prepare per-arg ident names (replaced with `__uN` for mixed union-of-poly-class bindings).
  unsafe { let callArgNames = alloc(argCount * 16) as String*;
  for (let i = 0; i < argCount; i += 1) {
    callArgNames[i] = paramNames[i];
  }

  // First pass: decide if any arg needs a mixed union-to-class local binding.
  let unboxNames = alloc(argCount * 16) as String*;
  let holderTys = alloc(argCount * 8) as usize*;
  let curTy = staticTypes;
  for (let i = 0; i < argCount; i += 1) {
    holderTys[i] = 0;
    let sTy = curTy.ty if curTy != null else null;
    let pTy = getEntryParamTypeAt(entry, i);
    if (sTy != null && pTy != null && isAstUnionType(sTy) && !isAstUnionType(pTy)) {
      let holder = unionContainsClassType(reg, sTy, pTy);
      if (holder != null && !typeKeysEqual(holder, pTy)) {
        let uName = makeFreshUnboxName(reg);
        unboxNames[i] = uName;
        callArgNames[i] = uName;
        holderTys[i] = holder as usize;
      }
    }
    if (curTy != null) curTy = curTy.next;
  }

  let callExpr = buildBranchCall(reg, entry, callArgNames, staticTypes, argCount, line, col);
  let curBody: AstNode = wrapBranchBody(callExpr, isVoid, line, col);

  // Build nested single `if` guards from last arg to first so `passes/unions.ms`
  // flow-narrows each bare `__p_i` cleanly inside its own `then` block.
  for (let i = argCount - 1; i >= 0; i -= 1) {
    let tyItem = staticTypes;
    let step = i;
    while (tyItem != null && step > 0) {
      tyItem = tyItem.next;
      step -= 1;
    }
    let sTy = tyItem.ty if tyItem != null else null;
    let pTy = getEntryParamTypeAt(entry, i);
    if (sTy != null && pTy != null && !typeKeysEqual(sTy, pTy) && isStrictSubtype(reg, pTy, sTy)) {
      if (holderTys[i] != 0) {
        let holder = holderTys[i] as AstNode;
        let uName = unboxNames[i];
        // Inner check: `if (__uN is SubCls) { ... }` (seen as non-union class by `virtual-dispatch.ms`).
        let subIs = newNode(NodeKind.Is, line, col);
        subIs.left = makeIdentView(uName, line, col);
        subIs.typeNode = cloneTypeSafe(pTy);
        let innerIf = newNode(NodeKind.If, line, col);
        innerIf.left = subIs;
        innerIf.right = curBody;
        let midBlk = makeBlock(line, col);
        let letBind = makeLetView(uName, makeIdentView(paramNames[i], line, col), line, col);
        letBind.typeNode = cloneTypeSafe(holder);
        appendChild(midBlk, letBind);
        appendChild(midBlk, innerIf);

        // Outer check: `if (__p_i is Holder) { let __uN: Holder = __p_i; ... }` (unboxed by `unions.ms`).
        let unionIs = newNode(NodeKind.Is, line, col);
        unionIs.left = makeIdentView(paramNames[i], line, col);
        unionIs.typeNode = cloneTypeSafe(holder);
        let outerIf = newNode(NodeKind.If, line, col);
        outerIf.left = unionIs;
        outerIf.right = midBlk;
        let outBlk = makeBlock(line, col);
        appendChild(outBlk, outerIf);
        curBody = outBlk;
      } else {
        let isNode = newNode(NodeKind.Is, line, col);
        isNode.left = makeIdentView(paramNames[i], line, col);
        isNode.typeNode = cloneTypeSafe(pTy);
        let ifNode = newNode(NodeKind.If, line, col);
        ifNode.left = isNode;
        ifNode.right = curBody;
        let outBlk = makeBlock(line, col);
        appendChild(outBlk, ifNode);
        curBody = outBlk;
      }
    }
  }
  return curBody.firstChild; }
}

function buildChainOfGuards(
  reg: OverloadRegistry,
  sorted: EntryList?,
  paramNames: String*,
  staticTypes: TypeNodeList?,
  argCount: i32,
  isVoid: bool,
  line: i32,
  col: i32
): AstNode {
  let hasUnionParam = false;
  let ut = staticTypes;
  while (ut != null) {
    if (isAstUnionType(ut.ty)) {
      hasUnionParam = true;
      break;
    }
    ut = ut.next;
  }

  let body = makeBlock(line, col);
  let sCur = sorted;
  while (sCur != null) {
    let isLast = sCur.next == null;
    if (isLast && !hasUnionParam) {
      let callExpr = buildBranchCall(reg, sCur.entry, paramNames, staticTypes, argCount, line, col);
      if (isVoid) {
        let es = newNode(NodeKind.ExprStmt, line, col);
        es.left = callExpr;
        appendChild(body, es);
      } else {
        let ret = newNode(NodeKind.Return, line, col);
        ret.left = callExpr;
        appendChild(body, ret);
      }
    } else if (isLast && hasUnionParam) {
      // Guard the final union branch too so `passes/unions.ms` narrows every union arg cleanly.
      let guardStmt = buildGuardedBranchIf(reg, sCur.entry, paramNames, staticTypes, argCount, isVoid, line, col);
      if (guardStmt != null) appendChild(body, guardStmt);
      if (!isVoid) {
        // Exhaustiveness was statically proved above; match `interfaces.ms` unreachable `return __trap()`.
        let trapCall = makeCall(makeIdent("__trap" as usize, 6, line, col), line, col);
        let ret = newNode(NodeKind.Return, line, col);
        ret.left = trapCall;
        appendChild(body, ret);
      }
    } else {
      let guardStmt = buildGuardedBranchIf(reg, sCur.entry, paramNames, staticTypes, argCount, isVoid, line, col);
      if (guardStmt != null) appendChild(body, guardStmt);
    }
    sCur = sCur.next;
  }
  return body;
}

function getOrSynthesizeDispatcher(
  reg: OverloadRegistry,
  fam: OverloadFamily,
  candidates: EntryList?,
  staticArgTypes: TypeNodeList?,
  argCount: i32,
  siteNode: AstNode
): String {
  let argTypeChain = buildArgTypeChain(staticArgTypes);
  let dispName = joinMdispatchName(fam.keyName, argTypeChain);
  let cached = findCachedDispatcher(reg, dispName);
  if (cached != null) return cached.dispName;

  // 1. Enumerate concrete runtime domains and check exhaustiveness + diamond ambiguity.
  let domains = buildDispatchDomains(reg, staticArgTypes);
  unsafe { let domCountArr = alloc(argCount * 4) as i32*;
  let domIdxArr = alloc(argCount * 4) as i32*;
  let domPtrArr = alloc(argCount * 8) as usize*;
  let totalTuples: i64 = 1;
  let dc = domains;
  let di = 0;
  while (dc != null && di < argCount) {
    domCountArr[di] = dc.count;
    domIdxArr[di] = 0;
    domPtrArr[di] = dc.items as usize;
    if (dc.count > 0) totalTuples = totalTuples * (dc.count as i64);
    di += 1;
    dc = dc.next;
  }
  if (totalTuples > (MAX_DISPATCH_TUPLES as i64)) {
    let msg = new ByteBuffer(128);
    msg.writeString("multi-dispatch domain for '" as u8*);
    msg.writeView(fam.keyName);
    msg.writeString("' exceeds maximum compile-time tuple limit" as u8*);
    diagErrorAtFileIdSpan(siteNode.fileId, siteNode.line, siteNode.col, siteNode.getEndLine(), siteNode.getEndCol(), msg.toView());
    return dispName;
  }

  let reachable: EntryList? = null;
  let tupleOk = true;
  if (totalTuples > 0 && di == argCount) {
    let done = false;
    while (!done) {
      let tupleHead: TypeNodeList? = null;
      let tupleTail: TypeNodeList? = null;
      for (let p = 0; p < argCount; p += 1) {
        let curItem = domPtrArr[p] as TypeNodeList?;
        let step = domIdxArr[p];
        while (curItem != null && step > 0) {
          curItem = curItem.next;
          step -= 1;
        }
        let tn = TypeNodeList { ty: curItem.ty if curItem != null else null, next: null };
        if (tupleTail == null) { tupleHead = tn; tupleTail = tn; }
        else { tupleTail.next = tn; tupleTail = tn; }
      }

      let rr = resolveUniqueClosest(reg, candidates, tupleHead, argCount);
      if (rr.kind == 0) {
        let msg = new ByteBuffer(192);
        msg.writeString("non-exhaustive overload dispatch for '" as u8*);
        msg.writeView(fam.keyName);
        msg.writeString("': no overload matches " as u8*);
        formatTypeListTuple(msg, tupleHead);
        diagErrorAtFileIdSpan(siteNode.fileId, siteNode.line, siteNode.col, siteNode.getEndLine(), siteNode.getEndCol(), msg.toView());
        tupleOk = false;
        break;
      } else if (rr.kind == 2) {
        let msg = new ByteBuffer(256);
        msg.writeString("ambiguous overload for " as u8*);
        formatTypeListTuple(msg, tupleHead);
        msg.writeString(": matches both '" as u8*);
        if (rr.conflictA != null) formatEntrySig(msg, rr.conflictA);
        msg.writeString("' and '" as u8*);
        if (rr.conflictB != null) formatEntrySig(msg, rr.conflictB);
        msg.writeString("'" as u8*);
        diagErrorAtFileIdSpan(siteNode.fileId, siteNode.line, siteNode.col, siteNode.getEndLine(), siteNode.getEndCol(), msg.toView());
        tupleOk = false;
        break;
      } else if (rr.best != null) {
        reachable = appendUniqueEntry(reachable, rr.best);
      }

      // Advance odometer
      let carry = true;
      let pos = argCount - 1;
      while (pos >= 0 && carry) {
        domIdxArr[pos] = domIdxArr[pos] + 1;
        if (domIdxArr[pos] < domCountArr[pos]) {
          carry = false;
        } else {
          domIdxArr[pos] = 0;
          pos -= 1;
        }
      }
      if (carry) done = true;
    }
  }

  if (!tupleOk || reachable == null) {
    return dispName;
  }

  // Fast path: if only 1 concrete overload is reachable across the entire domain, no dispatcher needed!
  if (reachable.next == null) {
    return reachable.entry.mangledName;
  }

  // 2. Topologically sort reachable entries (most-specific first).
  let sorted = topoSortEntriesMostSpecificFirst(reg, reachable, argCount);
  let line = siteNode.line;
  let col = siteNode.col;
  let retTy = unifyReturnTypes(sorted, siteNode);
  let isVoid = retTy == null;
  let throwsTy = unifyThrowsTypes(sorted, siteNode);

  let dispFn = newNode(NodeKind.Fn, line, col);
  dispFn.fileId = siteNode.fileId;
  dispFn.setNameView(dispName);
  dispFn.op = DECL_FLAG_MDISPATCH;
  dispFn.extra = retTy;
  dispFn.throwsType = throwsTy;

  let paramNames = alloc(argCount * 16) as String*;
  let pTyCur = staticArgTypes;
  for (let i = 0; i < argCount; i += 1) {
    let pn = makeParamName(i);
    paramNames[i] = pn;
    let pTy = cloneTypeSafe(pTyCur.ty) if pTyCur != null else null;
    appendChild(dispFn, makeParam(pn.data as usize, pn.len as i32, pTy, line, col));
    if (pTyCur != null) pTyCur = pTyCur.next;
  }

  let body = buildChainOfGuards(reg, sorted, paramNames, staticArgTypes, argCount, isVoid, line, col);
  dispFn.right = body;
  appendChild(reg.prog, dispFn);

  // Pick least-specific entry as baseEntry for Liskov contract inheritance.
  let baseEnt: OverloadEntry? = null;
  let bCur = sorted;
  while (bCur != null) {
    baseEnt = bCur.entry;
    bCur = bCur.next;
  }

  reg.dispatchers = CachedDispatcher {
    dispName: dispName,
    dispFn: dispFn,
    family: fam,
    baseEntry: baseEnt,
    branchEntries: sorted,
    next: reg.dispatchers,
  }; }
  return dispName;
}

// ── Call-Site Type Inference & Rewriting ────────────────────────────────────

let gOvPrimNull: AstNode? = null;
let gOvPrimI32: AstNode? = null;
let gOvPrimF32: AstNode? = null;
let gOvPrimF64: AstNode? = null;
let gOvPrimBool: AstNode? = null;
let gOvPrimU8Ptr: AstNode? = null;

function getOvPrimNull(): AstNode {
  let p = gOvPrimNull;
  if (p != null) return p;
  let n = makeNullType(1, 1);
  gOvPrimNull = n;
  return n;
}

function getOvPrimI32(): AstNode {
  let p = gOvPrimI32;
  if (p != null) return p;
  let n = makePrimTypeLen("i32" as u8*, 3, 1, 1);
  gOvPrimI32 = n;
  return n;
}

function getOvPrimF32(): AstNode {
  let p = gOvPrimF32;
  if (p != null) return p;
  let n = makePrimTypeLen("f32" as u8*, 3, 1, 1);
  gOvPrimF32 = n;
  return n;
}

function getOvPrimF64(): AstNode {
  let p = gOvPrimF64;
  if (p != null) return p;
  let n = makePrimTypeLen("f64" as u8*, 3, 1, 1);
  gOvPrimF64 = n;
  return n;
}

function getOvPrimBool(): AstNode {
  let p = gOvPrimBool;
  if (p != null) return p;
  let n = makePrimTypeLen("bool" as u8*, 4, 1, 1);
  gOvPrimBool = n;
  return n;
}

function getOvPrimU8Ptr(): AstNode {
  let p = gOvPrimU8Ptr;
  if (p != null) return p;
  let n = makePrimTypeLen("ptr" as u8*, 3, 1, 1);
  appendChild(n, makePrimTypeLen("u8" as u8*, 2, 1, 1));
  gOvPrimU8Ptr = n;
  return n;
}

class OverloadResolver {
  reg: OverloadRegistry;
  locals: LocalEnvEntry?;
  freeLocals: LocalEnvEntry?;
  scopeDepth: i32;
  curFn: AstNode?;
  reportedSites: ReportedErrorSite?;

  constructor(reg: OverloadRegistry) {
    this.reg = reg;
    this.locals = null;
    this.freeLocals = null;
    this.scopeDepth = 0;
    this.curFn = null;
    this.reportedSites = null;
  }

  private pushLocal(name: String, ty: AstNode?): void {
    if (name.len <= 0 || ty == null) return;
    let e = this.freeLocals;
    if (e != null) {
      this.freeLocals = e.next;
      e.name = name;
      e.ty = ty;
      e.depth = this.scopeDepth;
      e.next = this.locals;
    } else {
      e = LocalEnvEntry {
        name: name,
        ty: ty,
        depth: this.scopeDepth,
        next: this.locals,
      };
    }
    this.locals = e;
  }

  private popLocals(): void {
    while (this.locals != null && this.locals.depth >= this.scopeDepth) {
      let cur = this.locals;
      this.locals = cur.next;
      cur.ty = null;
      cur.next = this.freeLocals;
      this.freeLocals = cur;
    }
  }

  private clearLocals(): void {
    while (this.locals != null) {
      let cur = this.locals;
      this.locals = cur.next;
      cur.ty = null;
      cur.next = this.freeLocals;
      this.freeLocals = cur;
    }
  }

  private lookupLocal(name: String): AstNode? {
    let cur = this.locals;
    while (cur != null) {
      if (strEq(cur.name, name)) return cur.ty;
      cur = cur.next;
    }
    return null;
  }

  private lookupFieldType(typeTy: AstNode?, fieldName: String): AstNode? {
    if (typeTy == null || typeTy.kind != NodeKind.TypeNamed) return null;
    let decl = findConcreteDecl(this.reg.prog, NodeKind.Struct, NodeKind.Class, typeTy.namePtr, typeTy.nameLen);
    let steps = 0;
    while (decl != null && steps < 32) {
      let ch = decl.firstChild;
      while (ch != null) {
        if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(fieldName)) {
          return ch.typeNode;
        }
        ch = ch.next;
      }
      if (decl.kind == NodeKind.Class && decl.right != null && decl.right.kind == NodeKind.TypeNamed) {
        decl = findConcreteDecl(this.reg.prog, NodeKind.Struct, NodeKind.Class, decl.right.namePtr, decl.right.nameLen);
      } else {
        break;
      }
      steps += 1;
    }
    return null;
  }

  private inferType(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 40) return null;
    let k = expr.kind;
    if (k == NodeKind.Null) return getOvPrimNull();
    if (k == NodeKind.Int) return getOvPrimI32();
    if (k == NodeKind.Float) {
      if (expr.op == 1) return getOvPrimF32();
      return getOvPrimF64();
    }
    if (k == NodeKind.Bool) return getOvPrimBool();
    if (k == NodeKind.Str) return getOvPrimU8Ptr();
    if (k == NodeKind.ArrayLit && expr.op == 0 && expr.firstChild != null) {
      let elemTy = this.inferType(expr.firstChild, depth + 1);
      if (elemTy != null) {
        let p = makePrimTypeLen("ptr" as u8*, 3, expr.line, expr.col);
        appendChild(p, cloneTypeSafe(elemTy));
        return p;
      }
      return null;
    }
    if (k == NodeKind.Unary && expr.left != null) {
      let op = expr.op;
      if (op == TK_BANG) return getOvPrimBool();
      let inner = this.inferType(expr.left, depth + 1);
      if (inner == null) return null;
      if (op == TK_AMP) {
        let p = makePrimTypeLen("ptr" as u8*, 3, expr.line, expr.col);
        appendChild(p, cloneTypeSafe(inner));
        return p;
      }
      if (op == TK_STAR) {
        let base: AstNode? = inner;
        if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild != null && nodeNameEqLit(base, "opt" as u8*, 3)) {
          base = base.firstChild;
        }
        if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild != null && isIndexableTypeNode(base)) {
          return base.firstChild;
        }
        return null;
      }
      return inner;
    }
    if (k == NodeKind.Binary) {
      let op = expr.op;
      if (
        op == TK_EQEQ || op == TK_NEQ ||
        op == TK_LT || op == TK_LTE ||
        op == TK_GT || op == TK_GTE ||
        op == TK_ANDAND || op == TK_OROR
      ) {
        return getOvPrimBool();
      }
      let lt = this.inferType(expr.left, depth + 1);
      if (lt != null) return lt;
      return this.inferType(expr.right, depth + 1);
    }
    if (k == NodeKind.Ternary) {
      let tt = this.inferType(expr.right, depth + 1);
      if (tt != null) return tt;
      return this.inferType(expr.extra, depth + 1);
    }
    if (k == NodeKind.Try) {
      return this.inferType(expr.left, depth + 1);
    }
    if (k == NodeKind.Index && expr.left != null) {
      let base = this.inferType(expr.left, depth + 1);
      if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild != null && nodeNameEqLit(base, "opt" as u8*, 3)) {
        base = base.firstChild;
      }
      if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild != null && isIndexableTypeNode(base)) {
        return base.firstChild;
      }
      return null;
    }
    if (k == NodeKind.Ident) {
      let lt = this.lookupLocal(expr.nameView());
      if (lt != null) return lt;
      return inferExprTypeNodeRef(this.reg.prog, this.curFn, expr, depth + 1);
    }
    if (k == NodeKind.NewExpr && expr.typeNode != null) {
      return expr.typeNode;
    }
    if (k == NodeKind.RecordLit && expr.left != null && expr.left.kind == NodeKind.Ident) {
      return makeTypeView(expr.left.nameView(), expr.line, expr.col);
    }
    if (k == NodeKind.Cast && expr.typeNode != null) {
      return expr.typeNode;
    }
    if (k == NodeKind.Member && expr.left != null) {
      let recvTy = this.inferType(expr.left, depth + 1);
      let ft = this.lookupFieldType(recvTy, expr.nameView());
      if (ft != null) return ft;
    }
    if (k == NodeKind.Call && expr.left != null) {
      if (expr.left.kind == NodeKind.Ident) {
        let nm = expr.left.nameView();
        let fn = findConcreteDecl(this.reg.prog, NodeKind.Fn, NodeKind.Fn, nm.data as usize, nm.len as i32);
        if (fn != null) {
          return fn.extra;
        }
        let bTy = inferBuiltinReturnType(nm, expr.line, expr.col);
        if (bTy != null) return bTy;
        // Unresolved overload family call: try resolving arg types to infer return type.
        let fam = findOverloadedFamily(this.reg, nm, 0);
        if (fam != null && fam.entryCount > 0) {
          let argTypes = this.collectArgTypes(expr.firstChild, depth + 1);
          let argCount = countTypeList(argTypes);
          let rr = resolveUniqueClosest(this.reg, familyEntriesToList(fam), argTypes, argCount);
          if (rr.kind == 1 && rr.best != null) {
            return rr.best.fn.extra;
          }
        }
      }
    }
    return inferExprTypeNodeRef(this.reg.prog, this.curFn, expr, depth + 1);
  }

  private collectArgTypes(firstArg: AstNode?, depth: i32): TypeNodeList? {
    let head: TypeNodeList? = null;
    let tail: TypeNodeList? = null;
    let cur = firstArg;
    while (cur != null) {
      let valNode = cur.right if (cur.kind == NodeKind.Prop && cur.right != null) else cur;
      let ty = this.inferType(valNode, depth);
      let item = TypeNodeList { ty: ty, next: null };
      if (tail == null) { head = item; tail = item; }
      else { tail.next = item; tail = item; }
      cur = cur.next;
    }
    return head;
  }

  private argListHasGenericParam(types: TypeNodeList?): bool {
    let cur = types;
    while (cur != null) {
      if (isGenericTypeParam(this.curFn, cur.ty)) return true;
      cur = cur.next;
    }
    return false;
  }

  private hasNullArgType(types: TypeNodeList?): bool {
    let cur = types;
    while (cur != null) {
      if (cur.ty == null) return true;
      cur = cur.next;
    }
    return false;
  }

  private hasNamedArgs(firstArg: AstNode?): bool {
    let c = firstArg;
    while (c != null) {
      if (c.kind == NodeKind.Prop) return true;
      c = c.next;
    }
    return false;
  }

  private tryMatchNamedArgs(entry: OverloadEntry, firstArg: AstNode?, depth: i32): bool {
    let pStart = entry.fn.firstChild;
    if (entry.hasReceiver && pStart != null) pStart = pStart.next;
    let pCount = entry.paramCount;
    if (pCount <= 0) return false;
    unsafe { let filled = alloc(pCount * 4) as i32*;
    for (let i = 0; i < pCount; i += 1) filled[i] = 0;

    let seenNamed = false;
    let posIdx = 0;
    let arg = firstArg;
    while (arg != null) {
      if (arg.kind == NodeKind.Prop) {
        seenNamed = true;
        if (arg.right == null) return false;
        let matchedIdx = -1;
        let p = pStart;
        let idx = 0;
        while (p != null) {
          if (p.hasName(arg.nameView())) {
            matchedIdx = idx;
            break;
          }
          p = p.next;
          idx += 1;
        }
        if (matchedIdx < 0 || filled[matchedIdx] != 0) return false;
        let pNode = getEntryParamTypeAt(entry, matchedIdx + (1 if entry.isClassMethod else 0));
        let argTy = this.inferType(arg.right, depth);
        if (argTy == null || !isSubtype(this.reg, argTy, pNode)) return false;
        filled[matchedIdx] = 1;
      } else {
        if (seenNamed || posIdx >= pCount || filled[posIdx] != 0) return false;
        let pNode = getEntryParamTypeAt(entry, posIdx + (1 if entry.isClassMethod else 0));
        let argTy = this.inferType(arg, depth);
        if (argTy == null || !isSubtype(this.reg, argTy, pNode)) return false;
        filled[posIdx] = 1;
        posIdx += 1;
      }
      arg = arg.next;
    }

    // All unfilled slots must have default values.
    let p = pStart;
    let idx = 0;
    while (p != null) {
      if (filled[idx] == 0 && p.right == null) return false;
      p = p.next;
      idx += 1;
    } }
    return true;
  }

  private expandNamedAndDefaultArgsForEntry(call: AstNode, entry: OverloadEntry, skipFirstArg: bool): void {
    let pStart = entry.fn.firstChild;
    if (entry.hasReceiver && pStart != null) pStart = pStart.next;
    let pCount = entry.paramCount;
    if (pCount <= 0) return;

    unsafe { let slots = alloc(pCount * 8) as usize*;
    for (let i = 0; i < pCount; i += 1) slots[i] = 0;

    let arg = call.firstChild;
    let keptFirst: AstNode? = null;
    if (skipFirstArg && arg != null) {
      let kf = arg;
      keptFirst = kf;
      arg = kf.next;
      kf.next = null;
    }
    let posIdx = 0;
    while (arg != null) {
      let nxt = arg.next;
      arg.next = null;
      if (arg.kind == NodeKind.Prop && arg.right != null) {
        let p = pStart;
        let idx = 0;
        while (p != null) {
          if (p.hasName(arg.nameView())) {
            slots[idx] = arg.right as usize;
            break;
          }
          p = p.next;
          idx += 1;
        }
      } else {
        if (posIdx < pCount) {
          slots[posIdx] = arg as usize;
          posIdx += 1;
        }
      }
      arg = nxt;
    }

    let outHead: AstNode? = keptFirst;
    let outTail: AstNode? = keptFirst;
    let p = pStart;
    let idx = 0;
    while (p != null && idx < pCount) {
      let item: AstNode? = slots[idx] as AstNode?;
      if (item == null && p.right != null) {
        item = cloneAstTree(p.right, 0);
      }
      if (item != null) {
        item.next = null;
        if (outTail == null) { outHead = item; outTail = item; }
        else { outTail.next = item; outTail = item; }
      }
      p = p.next;
      idx += 1;
    }
    call.firstChild = outHead; }
  }

  private resolveCallAgainstFamily(
    call: AstNode,
    fam: OverloadFamily,
    isMethodCall: bool,
    isStaticCall: bool,
    isSuperCall: bool,
    recvNode: AstNode?,
    recvTy: AstNode?,
    depth: i32
  ): void {
    let firstArg = call.firstChild;
    let hasNamed = this.hasNamedArgs(firstArg);
    let cands = familyEntriesToList(fam);

    if (hasNamed) {
      let matchEntry: OverloadEntry? = null;
      let matchCount = 0;
      let c = cands;
      while (c != null) {
        if (this.tryMatchNamedArgs(c.entry, firstArg, depth + 1)) {
          matchEntry = c.entry;
          matchCount += 1;
        }
        c = c.next;
      }
      if (matchCount == 1 && matchEntry != null) {
        this.expandNamedAndDefaultArgsForEntry(call, matchEntry, false);
        if (isMethodCall && recvNode != null) {
          recvNode.next = call.firstChild;
          call.firstChild = recvNode;
        }
        call.left = makeIdentView(matchEntry.mangledName, call.line, call.col);
        return;
      }
      let msg = new ByteBuffer(128);
      if (matchCount == 0) msg.writeString("no overload of '" as u8*);
      else msg.writeString("ambiguous named-argument call to overloaded '" as u8*);
      msg.writeView(fam.keyName);
      msg.writeByte(39);
      diagErrorAtFileIdSpan(call.fileId, call.line, call.col, call.getEndLine(), call.getEndCol(), msg.toView());
      return;
    }

    let userArgTypes = this.collectArgTypes(firstArg, depth + 1);
    let fullArgTypes = userArgTypes;
    if (isMethodCall && fam.ownerKind == 2) {
      let recvItem = TypeNodeList { ty: recvTy, next: userArgTypes };
      fullArgTypes = recvItem;
    }

    let argCount = countTypeList(fullArgTypes);
    if (this.hasNullArgType(fullArgTypes) || this.argListHasGenericParam(fullArgTypes)) {
      return;
    }

    // For `super.m(...)`, restrict candidates to strict superclasses of current owner.
    if (isSuperCall && fam.ownerKind == 2 && recvTy != null) {
      let curCls = findClassEntry(this.reg, recvTy.nameView());
      let filtered: EntryList? = null;
      let fTail: EntryList? = null;
      let c = cands;
      while (c != null) {
        let eCls = findClassEntry(this.reg, c.entry.ownerName);
        if (curCls != null && eCls != null && eCls != curCls && isSubclassOf(curCls, eCls)) {
          let item = EntryList { entry: c.entry, next: null };
          if (fTail == null) { filtered = item; fTail = item; }
          else { fTail.next = item; fTail = item; }
        }
        c = c.next;
      }
      let rr = resolveUniqueClosest(this.reg, filtered, fullArgTypes, argCount);
      if (rr.kind == 1 && rr.best != null) {
        let best = rr.best;
        this.expandNamedAndDefaultArgsForEntry(call, best, false);
        if (recvNode != null) {
          let castThis = newNode(NodeKind.Cast, call.line, call.col);
          castThis.left = recvNode;
          castThis.typeNode = makeTypeView(best.ownerName, call.line, call.col);
          castThis.next = call.firstChild;
          call.firstChild = castThis;
        }
        call.left = makeIdentView(best.mangledName, call.line, call.col);
      } else {
        let msg = new ByteBuffer(128);
        msg.writeString("cannot resolve overloaded super call to '" as u8*);
        msg.writeView(fam.methodName);
        msg.writeByte(39);
        diagErrorAtFileIdSpan(call.fileId, call.line, call.col, call.getEndLine(), call.getEndCol(), msg.toView());
      }
      return;
    }

    // Check whether any argument requires closed-world dynamic dispatch (union or poly class).
    let needsDynamic = false;
    let tc = fullArgTypes;
    while (tc != null) {
      if (typeContainsUnionOrPolyClass(this.reg, tc.ty)) {
        needsDynamic = true;
        break;
      }
      tc = tc.next;
    }

    if (needsDynamic) {
      let targetName = getOrSynthesizeDispatcher(this.reg, fam, cands, fullArgTypes, argCount, call);
      if (isMethodCall && recvNode != null) {
        // Insert downcast if `targetName` resolved to a single specialized method (fast path).
        recvNode.next = call.firstChild;
        call.firstChild = recvNode;
      }
      call.left = makeIdentView(targetName, call.line, call.col);
      return;
    }

    // All arguments are concrete non-union non-poly types -> zero-cost static direct call!
    let rr = resolveUniqueClosest(this.reg, cands, fullArgTypes, argCount);
    if (rr.kind == 1 && rr.best != null) {
      let best = rr.best;
      this.expandNamedAndDefaultArgsForEntry(call, best, false);
      if (isMethodCall && recvNode != null) {
        let castRecv: AstNode = recvNode;
        if (fam.ownerKind == 2 && recvTy != null && !strEq(recvTy.nameView(), best.ownerName)) {
          let cn = newNode(NodeKind.Cast, call.line, call.col);
          cn.left = recvNode;
          cn.typeNode = makeTypeView(best.ownerName, call.line, call.col);
          castRecv = cn;
        }
        castRecv.next = call.firstChild;
        call.firstChild = castRecv;
      }
      call.left = makeIdentView(best.mangledName, call.line, call.col);
      return;
    }
    if (rr.kind == 0) {
      let msg = new ByteBuffer(192);
      msg.writeString("no overload of '" as u8*);
      msg.writeView(fam.keyName);
      msg.writeString("' matches argument types " as u8*);
      formatTypeListTuple(msg, fullArgTypes);
      diagErrorAtFileIdSpan(call.fileId, call.line, call.col, call.getEndLine(), call.getEndCol(), msg.toView());
    } else if (rr.kind == 2) {
      let msg = new ByteBuffer(256);
      msg.writeString("ambiguous overload for " as u8*);
      formatTypeListTuple(msg, fullArgTypes);
      msg.writeString(": matches both '" as u8*);
      if (rr.conflictA != null) formatEntrySig(msg, rr.conflictA);
      msg.writeString("' and '" as u8*);
      if (rr.conflictB != null) formatEntrySig(msg, rr.conflictB);
      msg.writeString("'" as u8*);
      diagErrorAtFileIdSpan(call.fileId, call.line, call.col, call.getEndLine(), call.getEndCol(), msg.toView());
    }
  }

  private resolveFnRefWithExpectedType(idNode: AstNode, expectedTy: AstNode?): void {
    if (idNode.kind != NodeKind.Ident) return;
    let nm = idNode.nameView();
    if (this.lookupLocal(nm) != null) return;
    let fam = findOverloadedFamily(this.reg, nm, 0);
    if (fam == null || !fam.needsMangling) return;

    if (expectedTy == null || !isFnTypeNode(expectedTy)) {
      let msg = new ByteBuffer(128);
      msg.writeString("ambiguous reference to overloaded function '" as u8*);
      msg.writeView(nm);
      msg.writeString("'; add a function type annotation" as u8*);
      diagErrorAtFileIdSpan(idNode.fileId, idNode.line, idNode.col, idNode.getEndLine(), idNode.getEndCol(), msg.toView());
      return;
    }

    let expArgs: TypeNodeList? = null;
    let expTail: TypeNodeList? = null;
    let p = expectedTy.firstChild;
    while (p != null) {
      let item = TypeNodeList { ty: p, next: null };
      if (expTail == null) { expArgs = item; expTail = item; }
      else { expTail.next = item; expTail = item; }
      p = p.next;
    }
    let expCount = countTypeList(expArgs);
    let e = fam.entries;
    let matched: OverloadEntry? = null;
    let matchCount = 0;
    while (e != null) {
      if (e.paramCount == expCount && countTypeList(expArgs) == expCount) {
        let ok = true;
        let ep = e.fn.firstChild;
        let tp = expArgs;
        while (ep != null && tp != null) {
          if (!typeKeysEqual(ep.typeNode, tp.ty)) {
            ok = false;
            break;
          }
          ep = ep.next;
          tp = tp.next;
        }
        if (ok) {
          matched = e;
          matchCount += 1;
        }
      }
      e = e.next;
    }
    if (matchCount == 1 && matched != null) {
      idNode.setNameView(matched.mangledName);
    } else {
      let msg = new ByteBuffer(128);
      msg.writeString("no overload of '" as u8*);
      msg.writeView(nm);
      msg.writeString("' matches expected function type" as u8*);
      diagErrorAtFileIdSpan(idNode.fileId, idNode.line, idNode.col, idNode.getEndLine(), idNode.getEndCol(), msg.toView());
    }
  }

  private visitExpr(n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.NewExpr) {
      let nTy = n.typeNode;
      if (nTy != null) {
        // Recurse into constructor arguments first.
        let a = n.firstChild;
        while (a != null) {
          this.visitExpr(a, depth + 1);
          a = a.next;
        }
        let fc = n.firstChild;
        if (n.intVal != 1 && !(fc != null && fc.kind == NodeKind.Prop)) {
          let fam = findCtorFamily(this.reg, nTy.nameView());
          if (fam != null && fam.needsMangling) {
            let argTypes = this.collectArgTypes(n.firstChild, depth + 1);
            let argCount = countTypeList(argTypes);
            if (!this.hasNullArgType(argTypes) && !this.argListHasGenericParam(argTypes)) {
              let rr = resolveUniqueClosest(this.reg, familyEntriesToList(fam), argTypes, argCount);
              let best = rr.best;
              if (rr.kind == 1 && best != null) {
                n.extPtr = best.mangledName.data as usize;
                n.extLen = best.mangledName.len as i32;
              } else {
                let msg = new ByteBuffer(160);
                msg.writeString("no constructor overload of '" as u8*);
                msg.writeView(nTy.nameView());
                msg.writeString("' matches argument types " as u8*);
                formatTypeListTuple(msg, argTypes);
                diagErrorAtFileIdSpan(n.fileId, n.line, n.col, n.getEndLine(), n.getEndCol(), msg.toView());
              }
            }
          }
        }
        return;
      }
    }

    if (k == NodeKind.Call) {
      // First resolve nested calls inside arguments.
      let a = n.firstChild;
      while (a != null) {
        this.visitExpr(a, depth + 1);
        a = a.next;
      }
      let callee = n.left;
      if (callee != null && callee.kind == NodeKind.Member) {
        let recv0 = callee.left;
        if (recv0 != null) {
          this.visitExpr(recv0, depth + 1);
          let recv = callee.left;
          let mName = callee.nameView();
          if (recv != null && hasOverloadedMethodName(this.reg, mName)) {
            // Check `super.m(...)`
            if (recv.kind == NodeKind.Ident && recv.hasName(String.fromCString("super" as usize))) {
              let thisTy = this.lookupLocal(String.fromCString("this" as usize));
              if (thisTy != null) {
                let curCls = findClassEntry(this.reg, thisTy.nameView());
                if (curCls != null) {
                  let par = curCls.parent;
                  if (par != null) {
                    let fam = findClassMethodFamily(this.reg, par.name, mName);
                    if (fam != null && fam.needsMangling) {
                      let thisIdent = makeIdent("this" as usize, 4, n.line, n.col);
                      this.resolveCallAgainstFamily(n, fam, true, false, true, thisIdent, thisTy, depth + 1);
                    }
                  }
                }
              }
              return;
            }

            // Check static call `Type.m(...)`
            if (recv.kind == NodeKind.Ident && this.lookupLocal(recv.nameView()) == null) {
              let staticFam = findStaticOrStructMethodFamily(this.reg, recv.nameView(), mName);
              if (staticFam != null && staticFam.needsMangling) {
                this.resolveCallAgainstFamily(n, staticFam, false, true, false, null, null, depth + 1);
                return;
              }
            }

            // Check instance method call `expr.m(...)`
            let recvTy = this.inferType(recv, depth + 1);
            if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
              let clsFam = findClassMethodFamily(this.reg, recvTy.nameView(), mName);
              if (clsFam != null && clsFam.needsMangling) {
                this.resolveCallAgainstFamily(n, clsFam, true, false, false, recv, recvTy, depth + 1);
                return;
              }
              let structFam = findStaticOrStructMethodFamily(this.reg, recvTy.nameView(), mName);
              if (structFam != null && structFam.needsMangling) {
                this.resolveCallAgainstFamily(n, structFam, true, false, false, recv, recvTy, depth + 1);
                return;
              }
            }
          }
        }
        return;
      }
      if (callee != null && callee.kind == NodeKind.Ident) {
        let nm = callee.nameView();
        let fam = findOverloadedFamily(this.reg, nm, 0);
        if (fam != null && fam.needsMangling) {
          this.resolveCallAgainstFamily(n, fam, false, false, false, null, null, depth + 1);
        } else {
          // Check if passing an overloaded function as a callback arg to a non-overloaded fn.
          let targetFn = findConcreteDecl(this.reg.prog, NodeKind.Fn, NodeKind.Fn, nm.data as usize, nm.len as i32);
          if (targetFn != null) {
            let arg = n.firstChild;
            let param = targetFn.firstChild;
            while (arg != null && param != null) {
              if (arg.kind == NodeKind.Ident && isFnTypeNode(param.typeNode)) {
                this.resolveFnRefWithExpectedType(arg, param.typeNode);
              }
              arg = arg.next;
              param = param.next;
            }
          }
        }
        return;
      }
    }

    if (k == NodeKind.Lambda) {
      this.scopeDepth += 1;
      let p = n.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param && p.nameLen > 0) {
          this.pushLocal(p.nameView(), p.typeNode);
        }
        p = p.next;
      }
      this.visitStmt(n.right, depth + 1);
      this.popLocals();
      this.scopeDepth -= 1;
      return;
    }

    if (n.left != null) this.visitExpr(n.left, depth + 1);
    if (n.right != null) this.visitExpr(n.right, depth + 1);
    if (n.extra != null && (k == NodeKind.Ternary || k == NodeKind.Slice)) {
      this.visitExpr(n.extra, depth + 1);
    }
    let ch = n.firstChild;
    while (ch != null) {
      this.visitExpr(ch, depth + 1);
      ch = ch.next;
    }
  }

  private visitStmt(n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_AST_VISIT_DEPTH) return;
    let k = n.kind;
    if (k == NodeKind.Block) {
      this.scopeDepth += 1;
      let s = n.firstChild;
      while (s != null) {
        this.visitStmt(s, depth + 1);
        s = s.next;
      }
      this.popLocals();
      this.scopeDepth -= 1;
      return;
    }
    if (k == NodeKind.Let || k == NodeKind.Signal || k == NodeKind.Derived || k == NodeKind.GlobalLet) {
      let nr = n.right;
      if (nr != null) {
        this.visitExpr(nr, depth + 1);
        if (nr.kind == NodeKind.Ident) {
          this.resolveFnRefWithExpectedType(nr, n.typeNode);
        }
      }
      let lTy = n.typeNode;
      if (lTy == null && nr != null) lTy = this.inferType(nr, depth + 1);
      if (n.nameLen > 0 && lTy != null) {
        this.pushLocal(n.nameView(), lTy);
      }
      return;
    }
    if (k == NodeKind.If) {
      let cond = n.left;
      this.visitExpr(cond, depth + 1);
      this.scopeDepth += 1;
      // Narrow simple `if (x is T)` inside the `then` branch for overload resolution.
      if (cond != null && cond.kind == NodeKind.Is) {
        let cl = cond.left;
        let ct = cond.typeNode;
        if (cl != null && cl.kind == NodeKind.Ident && ct != null) {
          this.pushLocal(cl.nameView(), ct);
        }
      }
      this.visitStmt(n.right, depth + 1);
      this.popLocals();
      this.scopeDepth -= 1;
      if (n.extra != null) this.visitStmt(n.extra, depth + 1);
      return;
    }
    if (k == NodeKind.While) {
      this.visitExpr(n.left, depth + 1);
      this.visitStmt(n.right, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      this.scopeDepth += 1;
      if (n.extra != null) this.visitStmt(n.extra, depth + 1);
      if (n.left != null) this.visitExpr(n.left, depth + 1);
      if (n.right != null) this.visitExpr(n.right, depth + 1);
      if (n.firstChild != null) this.visitStmt(n.firstChild, depth + 1);
      this.popLocals();
      this.scopeDepth -= 1;
      return;
    }
    if (k == NodeKind.ForIn) {
      if (n.right != null) this.visitExpr(n.right, depth + 1);
      this.scopeDepth += 1;
      if (n.firstChild != null) this.visitStmt(n.firstChild, depth + 1);
      this.popLocals();
      this.scopeDepth -= 1;
      return;
    }
    if (k == NodeKind.Return || k == NodeKind.ExprStmt || k == NodeKind.Throw || k == NodeKind.Defer || k == NodeKind.DeleteStmt) {
      this.visitExpr(n.left, depth + 1);
      return;
    }
    if (k == NodeKind.Match) {
      this.visitExpr(n.left, depth + 1);
      let c = n.firstChild;
      while (c != null) {
        this.visitStmt(c.right, depth + 1);
        c = c.next;
      }
      return;
    }
    if (k == NodeKind.Try) {
      this.visitStmt(n.left, depth + 1);
      let c = n.firstChild;
      while (c != null) {
        this.scopeDepth += 1;
        if (c.nameLen > 0 && c.typeNode != null) this.pushLocal(c.nameView(), c.typeNode);
        this.visitStmt(c.right, depth + 1);
        this.popLocals();
        this.scopeDepth -= 1;
        c = c.next;
      }
      if (n.extra != null) this.visitStmt(n.extra, depth + 1);
      return;
    }
    if (k == NodeKind.Contract) {
      this.visitExpr(n.left, depth + 1);
      return;
    }
    this.visitExpr(n, depth + 1);
  }

  public resolveAll(): void {
    if (!this.reg.anyOverloaded) return;
    let cur = this.reg.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null && d.left == null && (d.op & DECL_FLAG_MDISPATCH) == 0) {
        this.curFn = d;
        this.locals = null;
        this.scopeDepth = 1;
        let p = d.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param && p.nameLen > 0 && p.typeNode != null) {
            this.pushLocal(p.nameView(), p.typeNode);
          }
          p = p.next;
        }
        this.visitStmt(d.right, 0);
        // Also resolve overloaded calls inside function contracts.
        let ann = d.typeNode;
        while (ann != null) {
          if (ann.kind == NodeKind.Contract) this.visitStmt(ann, 0);
          ann = ann.next;
        }
        this.curFn = null;
        this.clearLocals();
        this.scopeDepth = 0;
      } else if (d.kind == NodeKind.GlobalLet) {
        let dr = d.right;
        if (dr != null) {
          this.visitExpr(dr, 0);
          if (dr.kind == NodeKind.Ident) {
            this.resolveFnRefWithExpectedType(dr, d.typeNode);
          }
        }
      }
      cur = d.next;
    }
  }
}

export function resolveOverloadsPhase1(prog: AstNode): void {
  let reg = new OverloadRegistry(prog);
  gOverloadReg = reg;
  rebuildClassHierarchy(reg);
  indexProgramFunctions(reg);
  validateAndMangleFamilies(reg);
  monoIdxBuild(prog);
  let resolver = new OverloadResolver(reg);
  resolver.resolveAll();
  monoIdxClear();
}

export function resolveOverloadsPhase2(prog: AstNode): void {
  let existing = gOverloadReg;
  let reg: OverloadRegistry = existing if existing != null else new OverloadRegistry(prog);
  gOverloadReg = reg;
  reg.prog = prog;
  rebuildClassHierarchy(reg);
  indexProgramFunctions(reg);
  validateAndMangleFamilies(reg);
  monoIdxBuild(prog);
  let resolver = new OverloadResolver(reg);
  resolver.resolveAll();
  monoIdxClear();
}
