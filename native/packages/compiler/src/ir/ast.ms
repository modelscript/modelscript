// SPDX-License-Identifier: AGPL-3.0-or-later
// AST node kinds, declaration flag constants, AstNode struct, and shared node-construction helpers.
import { alloc, pool2Alloc, pool2AllocatedBytes, pool2Init, pool2Reset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";

let gAstPoolEnabled: bool = false;
let gAstBindingGen: i32 = 0;
let gAstBindLog: usize = 0;
let gAstBindLogCount: i32 = 0;
let gAstBindLogCap: i32 = 0;
let gAstBindEpoch: i32 = 0;
let gProgAppendParent: AstNode? = null;
let gProgAppendTail: AstNode? = null;

export function getAstBindingGen(): i32 {
  return gAstBindingGen;
}

export function getAstBindLog(): usize {
  return gAstBindLog;
}

export function getAstBindLogCount(): i32 {
  return gAstBindLogCount;
}

export function getAstBindEpoch(): i32 {
  return gAstBindEpoch;
}

export function invalidateAppendChildCache(): void {
  gProgAppendParent = null;
  gProgAppendTail = null;
}

function astLogBinding(nodePtr: usize): void {
  if (nodePtr == 0) return;
  if (gAstBindLogCount > 0 && gAstBindLog != 0) {
    unsafe {
      if ((gAstBindLog as usize*)[gAstBindLogCount - 1] == nodePtr) return;
    }
  }
  if (gAstBindLogCount >= gAstBindLogCap) {
    let newCap = (gAstBindLogCap * 2) if gAstBindLogCap > 0 else 1024;
    let newBuf = alloc((newCap as usize) * (sizeof(usize) as usize));
    if (gAstBindLogCount > 0 && gAstBindLog != 0) {
      unsafe {
        let src = gAstBindLog as usize*;
        let dst = newBuf as usize*;
        let i = 0;
        while (i < gAstBindLogCount) {
          dst[i] = src[i];
          i += 1;
        }
      }
    }
    gAstBindLog = newBuf;
    gAstBindLogCap = newCap;
  }
  unsafe {
    (gAstBindLog as usize*)[gAstBindLogCount] = nodePtr;
  }
  gAstBindLogCount += 1;
}

export function bumpAstBindingGen(): void {
  gAstBindingGen += 1;
  gAstBindEpoch += 1;
  gAstBindLogCount = 0;
}

export function astPoolInit(): void {
  pool2Init(32);
  gAstPoolEnabled = true;
}

export function astPoolReset(): void {
  gAstBindingGen += 1;
  gAstBindEpoch += 1;
  gAstBindLogCount = 0;
  gProgAppendParent = null;
  gProgAppendTail = null;
  if (gAstPoolEnabled) {
    pool2Reset();
  }
}

export function astPoolAllocatedBytes(): usize {
  return pool2AllocatedBytes();
}

let gAstBitBuf: usize = 0;

function ensureAstBitBuf(): usize {
  if (gAstBitBuf == 0) gAstBitBuf = alloc(8);
  return gAstBitBuf;
}

export function astF64ToBits(v: f64): i64 {
  let buf = ensureAstBitBuf();
  unsafe { (buf as f64*)[0] = v;
  return (buf as i64*)[0]; }
}

export function astBitsToF64(bits: i64): f64 {
  let buf = ensureAstBitBuf();
  unsafe { (buf as i64*)[0] = bits;
  return (buf as f64*)[0]; }
}

export const DECL_FLAG_EXPORT: i32 = 1;
export const DECL_FLAG_DECLARE: i32 = 2;
export const DECL_FLAG_SSA: i32 = 8;
export const DECL_FLAG_PRIVATE: i32 = 32;
export const DECL_FLAG_PROTECTED: i32 = 64;
export const DECL_FLAG_STATIC: i32 = 128;
export const DECL_FLAG_OVERRIDE: i32 = 256;
export const DECL_FLAG_RETHROWS: i32 = 512;
export const DECL_FLAG_ASYNC: i32 = 1024;
export const DECL_FLAG_GETTER: i32 = 2048;
export const DECL_FLAG_SETTER: i32 = 4096;
export const DECL_FLAG_CALLABLE: i32 = 8192;
export const DECL_FLAG_READONLY: i32 = 16384;
export const DECL_FLAG_ABSTRACT: i32 = 32768;
export const DECL_FLAG_RC_MANAGED: i32 = 65536;
export const DECL_FLAG_OVERLOAD: i32 = 131072;
export const DECL_FLAG_MDISPATCH: i32 = 262144;
export const DECL_FLAG_UNSAFE: i32 = 524288;
export const DECL_FLAG_GENERATOR: i32 = 1048576;
export const DECL_FLAG_UNION_OVERLAY: i32 = 2097152;
export const DECL_FLAG_UNTAGGED_UNION: i32 = 4194304;
export const DECL_FLAG_VARIADIC: i32 = 8388608;
export const DECL_FLAG_INFERRED_PARAMS: i32 = 16777216;
export const PARAM_FLAG_NOALIAS: i32 = 1;
export const PARAM_FLAG_PACK: i32 = 2;
export const TYPE_PARAM_FLAG_CONST: i32 = 1;
export const TYPE_PARAM_FLAG_PACK: i32 = 2;
export const TYPE_ARG_FLAG_PACK: i32 = 4;

// `NodeKind.ForIn.op` bit flag (avoid colliding with legacy destructuring values 1/2).
export const FOR_FLAG_AWAIT: i32 = 4;

// `NodeKind.Block.op` bit flags (avoid colliding with legacy exact values 1/2/3).
export const BLOCK_FLAG_UNSAFE: i32 = 8;
export const BLOCK_FLAG_THREADED: i32 = 16;

// `NodeKind.Cast.op` bit flags.
export const CAST_FLAG_SAFE: i32 = 1;
export const CAST_FLAG_USER: i32 = 2;

// `NodeKind.Index.op` bit flags (avoid colliding with legacy exact value 4 = in-bounds/optional).
export const INDEX_FLAG_USER: i32 = 8;

// `NodeKind.Contract.op` kinds.
export const CONTRACT_REQUIRE: i32 = 0;
export const CONTRACT_ENSURE: i32 = 1;
export const CONTRACT_INVARIANT: i32 = 2;
export const CONTRACT_DECREASES: i32 = 3;
export const CONTRACT_IMPLEMENTS: i32 = 4;

// `NodeKind.Let.op` flags (bits 1..2 destructure, 4/8/16 alloc/raii, 32 using).
export const LET_FLAG_DESTRUCTURE_MASK: i32 = 3;
export const LET_FLAG_OWNED_MASK: i32 = 12;
export const LET_FLAG_HEAP_OWNED: i32 = 4;
export const LET_FLAG_RC_OWNED: i32 = 8;
export const LET_FLAG_ESCAPES: i32 = 16;
export const LET_FLAG_USING: i32 = 32;

// Node kinds
export enum NodeKind {
  Program = 1,
  Struct = 2,
  Field = 3,
  Fn = 4,
  Param = 5,
  GlobalLet = 6,
  Import = 7,
  Metaclass = 8,
  Entity = 9,
  TypeNamed = 10,
  Prop = 11,
  SymBlock = 12,
  MacroFn = 13,
  Annotation = 14,
  Block = 20,
  Let = 21,
  Return = 22,
  If = 23,
  While = 24,
  ExprStmt = 25,
  Break = 26,
  Continue = 27,
  For = 28,
  Label = 29,
  Jump = 45,
  Int = 30,
  Bool = 31,
  Str = 32,
  Ident = 33,
  Unary = 34,
  Binary = 35,
  Assign = 36,
  Call = 37,
  Member = 38,
  Index = 39,
  Cast = 40,
  Ternary = 41,
  Float = 42,
  RecordLit = 43,
  ArrayLit = 44,
  Class = 46,
  Trait = 47,
  Impl = 48,
  Defer = 49,
  Enum = 50,
  Match = 51,
  With = 52,
  ComptimeIf = 53,
  Newtype = 54,
  Range = 55,
  Comp = 56,
  ForIn = 57,
  OptMember = 58,
  Coalesce = 59,
  Lambda = 60,
  Slice = 61,
  Spread = 62,
  Query = 63,
  Fstr = 64,
  Prefix = 65,
  Qname = 66,
  PathRec = 67,
  PathInv = 68,
  Is = 69,
  Throw = 70,
  Try = 71,
  NewExpr = 72,
  DeleteStmt = 73,
  Null = 74,
  Mmio = 75,
  MmioReg = 76,
  MmioField = 77,
  Contract = 78,
  Signal = 79,
  Derived = 80,
  Effect = 81,
  Await = 82,
  Template = 83,
  Yield = 84,
  SyncStmt = 85,
  InlineAsm = 86,
  AsmOperand = 87,
  MatrixLit = 88,
  QuoteSplice = 89,
  Prime = 90,
}

export class AstNode {
  intVal64: i64;
  kind: i32;
  line: i32;
  col: i32;
  op: i32;
  intVal: i32;
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  left: AstNode?;
  right: AstNode?;
  extra: AstNode?;
  firstChild: AstNode?;
  next: AstNode?;
  resolvedType: i32;
  resolvedIdx: i32;
  extPtr: usize;
  extLen: i32;
  endSpan: i32;
  fileId: i32;
  throwsType: AstNode?;

  // Compact union/bitfield accessors (floatVal shares intVal64 bits; endLine/endCol pack into endSpan).
  getFloatVal(): f64 { return astBitsToF64(this.intVal64); }
  setFloatVal(v: f64): void { this.intVal64 = astF64ToBits(v); }
  getEndLine(): i32 { return this.endSpan & 0xfffff; }
  getEndCol(): i32 { return (this.endSpan >> 20) & 0xfff; }
  setEndSpan(el: i32, ec: i32): void {
    let l = el if el >= 0 else 0;
    let c = ec if ec >= 0 else 0;
    if (l > 0xfffff) l = 0xfffff;
    if (c > 0xfff) c = 0xfff;
    this.endSpan = l | (c << 20);
  }

  // Named role accessors (zero-cost readability wrappers over compact AstNode slots).
  nameView(): String { return String.new(this.namePtr, this.nameLen as isize); }
  setNameView(name: String): void { this.namePtr = name.data as usize; this.nameLen = name.len as i32; }
  extView(): String { return String.new(this.extPtr, this.extLen as isize); }
  hasName(name: String): bool { return this.nameLen == (name.len as i32) && bytesSliceEqual(this.namePtr, this.nameLen, name.data as usize, name.len as i32); }
  isExport(): bool { return (this.op & DECL_FLAG_EXPORT) != 0; }
  isDeclare(): bool { return (this.op & DECL_FLAG_DECLARE) != 0; }
  isStatic(): bool { return (this.op & DECL_FLAG_STATIC) != 0; }
  isPrivate(): bool { return (this.op & DECL_FLAG_PRIVATE) != 0; }
  isProtected(): bool { return (this.op & DECL_FLAG_PROTECTED) != 0; }
  isOverride(): bool { return (this.op & DECL_FLAG_OVERRIDE) != 0; }
  isRethrows(): bool { return (this.op & DECL_FLAG_RETHROWS) != 0; }
  isAsync(): bool { return (this.op & DECL_FLAG_ASYNC) != 0; }
  isUnsafe(): bool { return (this.op & DECL_FLAG_UNSAFE) != 0; }
  isGetter(): bool { return (this.op & DECL_FLAG_GETTER) != 0; }
  isSetter(): bool { return (this.op & DECL_FLAG_SETTER) != 0; }
  isLetDestructure(): bool { return (this.op & LET_FLAG_DESTRUCTURE_MASK) != 0; }
  isLetOwned(): bool { return (this.op & LET_FLAG_OWNED_MASK) != 0; }
  isLetHeapOwned(): bool { return (this.op & LET_FLAG_HEAP_OWNED) != 0; }
  isLetRcOwned(): bool { return (this.op & LET_FLAG_RC_OWNED) != 0; }
  isLetEscapes(): bool { return (this.op & LET_FLAG_ESCAPES) != 0; }
  isLetUsing(): bool { return (this.op & LET_FLAG_USING) != 0; }
  isBlockUnsafe(): bool { return (this.op & BLOCK_FLAG_UNSAFE) != 0; }
  isCastSafe(): bool { return (this.op & CAST_FLAG_SAFE) != 0; }
  isCastUser(): bool { return (this.op & CAST_FLAG_USER) != 0; }
  isIndexUser(): bool { return (this.op & INDEX_FLAG_USER) != 0; }
  fnTypeParams(): AstNode? { return this.left; }
  fnRetType(): AstNode? { return this.extra; }
  fnBody(): AstNode? { return this.right; }
  ifCond(): AstNode? { return this.left; }
  ifThen(): AstNode? { return this.right; }
  ifElse(): AstNode? { return this.extra; }
  forInit(): AstNode? { return this.extra; }
  forCond(): AstNode? { return this.left; }
  forStep(): AstNode? { return this.right; }
  forBody(): AstNode? { return this.firstChild; }
}

export function newNode(kind: i32, line: i32, col: i32): AstNode {
  let isBind = kind == NodeKind.Let || kind == NodeKind.Param || kind == NodeKind.Try;
  if (isBind) {
    gAstBindingGen += 1;
  }
  if (gAstPoolEnabled) {
    unsafe { let n = pool2Alloc(sizeof(AstNode) as usize) as AstNode;
    n.kind = kind;
    n.line = line;
    n.col = col;
    if (isBind) astLogBinding(n as usize);
    return n; }
  }
  let n2 = AstNode { kind: kind, line: line, col: col };
  if (isBind) astLogBinding(n2 as usize);
  return n2;
}

export function nodeNameView(node: AstNode): String {
  return String.new(node.namePtr, node.nameLen);
}

export function makeIdentView(name: String, line: i32, col: i32): AstNode {
  return makeIdent(name.data as usize, name.len as i32, line, col);
}

export function makeTypeView(name: String, line: i32, col: i32): AstNode {
  return makeType(name.data as usize, name.len as i32, line, col);
}

export function makeLetView(name: String, initNode: AstNode?, line: i32, col: i32): AstNode {
  return makeLet(name.data as usize, name.len as i32, initNode, line, col);
}

export function makeIdent(namePtr: usize, nameLen: i32, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Ident, line, col);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return n;
}

export function makeType(namePtr: usize, nameLen: i32, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.TypeNamed, line, col);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return n;
}

export function makeParam(namePtr: usize, nameLen: i32, tyNode: AstNode?, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Param, line, col);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  n.typeNode = tyNode;
  return n;
}

export function makeMember(baseNode: AstNode?, namePtr: usize, nameLen: i32, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Member, line, col);
  n.left = baseNode;
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return n;
}

export function makeInt(value: i32, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Int, line, col);
  n.intVal = value;
  n.intVal64 = value as i64;
  return n;
}

export function makeBool(val: i32, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Bool, line, col);
  n.intVal = val;
  return n;
}

export function makeLet(namePtr: usize, nameLen: i32, initNode: AstNode?, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Let, line, col);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  n.right = initNode;
  return n;
}

export function makeProp(namePtr: usize, nameLen: i32, valNode: AstNode?, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Prop, line, col);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  n.right = valNode;
  return n;
}

export function makeField(namePtr: usize, nameLen: i32, tyNode: AstNode?, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Field, line, col);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  n.typeNode = tyNode;
  return n;
}

export function makeCall(calleeNode: AstNode?, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Call, line, col);
  n.left = calleeNode;
  return n;
}

export function makeBlock(line: i32, col: i32): AstNode {
  return newNode(NodeKind.Block, line, col);
}

export function appendChild(parentNode: AstNode?, childNode: AstNode?): void {
  if (parentNode == null || childNode == null) return;
  let ck = childNode.kind;
  if (ck == NodeKind.Let || ck == NodeKind.Param || ck == NodeKind.Try) {
    gAstBindingGen += 1;
    astLogBinding(childNode as usize);
  }
  let parent = parentNode;
  let fc = parent.firstChild;
  if (fc == null) {
    parent.firstChild = childNode;
    if (parent.kind == NodeKind.Program) {
      let tail: AstNode = childNode;
      while (true) {
        let nxt = tail.next;
        if (nxt == null) break;
        tail = nxt;
      }
      gProgAppendParent = parent;
      gProgAppendTail = tail;
    }
    return;
  }
  if (parent.kind == NodeKind.Program) {
    let cur: AstNode = fc;
    let cachedTail = gProgAppendTail;
    if (gProgAppendParent == parent && cachedTail != null) {
      cur = cachedTail;
    }
    while (true) {
      let nxt = cur.next;
      if (nxt == null) break;
      cur = nxt;
    }
    cur.next = childNode;
    let endTail: AstNode = childNode;
    while (true) {
      let nxt2 = endTail.next;
      if (nxt2 == null) break;
      endTail = nxt2;
    }
    gProgAppendParent = parent;
    gProgAppendTail = endTail;
    return;
  }
  let cur: AstNode = fc;
  while (true) {
    let nxt = cur.next;
    if (nxt == null) break;
    cur = nxt;
  }
  cur.next = childNode;
}
