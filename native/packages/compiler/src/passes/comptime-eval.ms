// SPDX-License-Identifier: AGPL-3.0-or-later
// Purity-Based Compile-Time Evaluation Pass (`passes/comptime-eval.ms`).
//
// Evaluates `const` global initializers (`NodeKind.GlobalLet` with `intVal == 1`),
// `const` local initializers (`NodeKind.Let` with `intVal == 1`), and pure
// const-generic type arguments by interpreting pure ModelScript AST functions
// under a strict step budget and call depth cap.
//
// Successfully evaluated initializers are replaced in-place with concrete
// constant literal AST nodes (`NodeKind.Int`, `NodeKind.Float`, `NodeKind.Bool`,
// or `NodeKind.ArrayLit` of constant literals) so they bake directly into
// `.rodata` / constant data segments. Non-pure or over-budget expressions are
// left untouched without crashing.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_ASYNC,
  DECL_FLAG_DECLARE,
  DECL_FLAG_GENERATOR,
  DECL_FLAG_UNSAFE,
  NodeKind,
  appendChild,
  newNode,
} from "../ir/ast";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
} from "../ir/types";
import {
  TK_AMP,
  TK_AMPEQ,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_CARETEQ,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PIPEEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHLEQ,
  TK_SHR,
  TK_SHREQ,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_TILDE,
} from "../parse/tokens";

const MAX_AST_VISIT_DEPTH: i32 = 128;
const MAX_CALL_DEPTH: i32 = 64;
const MAX_EVAL_STEPS: i32 = 250000;
const MAX_ARRAY_ELEMS: i32 = 4096;
const MAX_CONST_PASSES: i32 = 4;

const CT_BUCKET_COUNT: i32 = 1024;
const CT_BUCKET_MASK: u32 = 1023;

const VAL_NONE: i32 = 0;
const VAL_INT: i32 = 1;
const VAL_FLOAT: i32 = 2;
const VAL_BOOL: i32 = 3;
const VAL_ARRAY: i32 = 4;
const VAL_STR: i32 = 5;

const FLOW_NONE: i32 = 0;
const FLOW_RETURN: i32 = 1;
const FLOW_BREAK: i32 = 2;
const FLOW_CONTINUE: i32 = 3;
const FLOW_ERROR: i32 = 4;

const SPEC_NONE: i32 = 0;
const SPEC_INT: i32 = 1;
const SPEC_FLOAT: i32 = 2;
const SPEC_BOOL: i32 = 3;

function isFiniteF64(v: f64): bool {
  return v == v && (v - v) == 0.0;
}

function fnv1aCtBytes(ptr: usize, len: i32): u32 {
  let h: u32 = 2166136261u32;
  unsafe {
    let p = ptr as u8*;
    let i = 0;
    while (i < len) {
      h = (h ^ (p[i] as u32)) * 16777619u32;
      i += 1;
    }
  }
  return h;
}

function applyIntWidth(v: i64, width: i32, isUnsigned: i32): i64 {
  if (width == 8) {
    if (isUnsigned != 0) return v & (255 as i64);
    return (v as i8) as i64;
  }
  if (width == 16) {
    if (isUnsigned != 0) return v & (65535 as i64);
    return (v as i16) as i64;
  }
  if (width == 32) {
    if (isUnsigned != 0) return v & (4294967295 as i64);
    return (v as i32) as i64;
  }
  return v;
}

function isPtrTypeNode(ty: AstNode?): bool {
  if (ty == null) return false;
  if (ty.kind != NodeKind.TypeNamed) return false;
  return ty.hasName(String.fromCString("ptr" as usize));
}

function isImpureBuiltinCallName(name: String): bool {
  switch (name) {
    case "print":
    case "println":
    case "eprint":
    case "eprintln":
    case "printLine":
    case "printErrorView":
    case "write":
    case "read":
    case "writeFile":
    case "readFile":
    case "readFileToStringView":
    case "alloc":
    case "allocUninit":
    case "allocAligned":
    case "allocInPool":
    case "allocInPoolUninit":
    case "scratchAlloc":
    case "scratchAllocUninit":
    case "scratchAllocPool":
    case "scratchAllocPoolUninit":
    case "scratchMark":
    case "scratchReset":
    case "scratchMarkPool":
    case "scratchResetPool":
    case "rcAlloc":
    case "poolAlloc":
    case "malloc":
    case "free":
    case "atomicLoad":
    case "atomicStore":
    case "atomicCas":
    case "atomicCAS":
    case "atomicCasWeak":
    case "atomicCASWeak":
    case "atomicAdd":
    case "atomicSub":
    case "atomicAnd":
    case "atomicOr":
    case "atomicXor":
    case "atomicMin":
    case "atomicMax":
    case "atomicExchange":
    case "atomicWait32":
    case "atomicWait64":
    case "atomicNotify":
    case "fence":
    case "volatileLoad":
    case "volatileStore":
    case "load":
    case "store":
    case "load8":
    case "load16":
    case "load32":
    case "load64":
    case "store8":
    case "store16":
    case "store32":
    case "store64":
    case "ioBarrier":
    case "inb":
    case "outb":
    case "inw":
    case "outw":
    case "inl":
    case "outl":
    case "cli":
    case "sti":
    case "hlt":
    case "rdtsc":
    case "rdmsr":
    case "wrmsr":
    case "readCr2":
    case "readCr3":
    case "writeCr3":
    case "invlpg":
    case "lidt":
    case "lgdt":
    case "ltr":
    case "setBasepri":
    case "intTrigger":
    case "syscall":
    case "sleep":
    case "sleepMs":
    case "futexWait":
    case "palSleep":
    case "palWait":
    case "palLock":
    case "threadSpawn":
    case "threadJoin":
    case "threadYield":
    case "threadId":
    case "embedBytes":
    case "callPtr":
    case "callIndirect1":
    case "callIndirectRange":
    case "__stackAlloc":
    case "__trap":
    case "mem_zeroize":
    case "Heap_allocate":
    case "Arena_allocate":
    case "Mutex_lock":
    case "RwLock_lockRead":
    case "RwLock_lockWrite":
    case "Condvar_wait":
    case "Semaphore_acquire":
      return true;
    default:
      return false;
  }
}

class TypeSpec {
  kind: i32;
  bitWidth: i32;
  isUnsigned: i32;

  constructor() {
    this.kind = SPEC_NONE;
    this.bitWidth = 32;
    this.isUnsigned = 0;
  }
}

function readTypeSpecFromNode(ty: AstNode?, out: TypeSpec): void {
  out.kind = SPEC_NONE;
  out.bitWidth = 32;
  out.isUnsigned = 0;
  if (ty == null || (ty.kind != NodeKind.TypeNamed && ty.kind != NodeKind.Ident)) return;
  if (ty.firstChild != null) return;
  let nv = ty.nameView();
  if (nv.equals(String.fromCString("i8" as usize))) { out.kind = SPEC_INT; out.bitWidth = 8; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("u8" as usize))) { out.kind = SPEC_INT; out.bitWidth = 8; out.isUnsigned = 1; return; }
  if (nv.equals(String.fromCString("i16" as usize))) { out.kind = SPEC_INT; out.bitWidth = 16; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("u16" as usize))) { out.kind = SPEC_INT; out.bitWidth = 16; out.isUnsigned = 1; return; }
  if (nv.equals(String.fromCString("i32" as usize))) { out.kind = SPEC_INT; out.bitWidth = 32; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("u32" as usize))) { out.kind = SPEC_INT; out.bitWidth = 32; out.isUnsigned = 1; return; }
  if (nv.equals(String.fromCString("i64" as usize))) { out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("u64" as usize))) { out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 1; return; }
  if (nv.equals(String.fromCString("isize" as usize))) { out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("usize" as usize))) { out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 1; return; }
  if (nv.equals(String.fromCString("f32" as usize))) { out.kind = SPEC_FLOAT; out.bitWidth = 32; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("f64" as usize))) { out.kind = SPEC_FLOAT; out.bitWidth = 64; out.isUnsigned = 0; return; }
  if (nv.equals(String.fromCString("bool" as usize))) { out.kind = SPEC_BOOL; out.bitWidth = 1; out.isUnsigned = 1; return; }
}

function readTypeSpecFromTypeId(tyId: i32, out: TypeSpec): void {
  out.kind = SPEC_NONE;
  out.bitWidth = 32;
  out.isUnsigned = 0;
  switch (tyId) {
    case TY_I8: out.kind = SPEC_INT; out.bitWidth = 8; out.isUnsigned = 0; break;
    case TY_U8: out.kind = SPEC_INT; out.bitWidth = 8; out.isUnsigned = 1; break;
    case TY_I16: out.kind = SPEC_INT; out.bitWidth = 16; out.isUnsigned = 0; break;
    case TY_U16: out.kind = SPEC_INT; out.bitWidth = 16; out.isUnsigned = 1; break;
    case TY_I32: out.kind = SPEC_INT; out.bitWidth = 32; out.isUnsigned = 0; break;
    case TY_U32: out.kind = SPEC_INT; out.bitWidth = 32; out.isUnsigned = 1; break;
    case TY_I64: out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 0; break;
    case TY_U64: out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 1; break;
    case TY_USIZE: out.kind = SPEC_INT; out.bitWidth = 64; out.isUnsigned = 1; break;
    case TY_F32: out.kind = SPEC_FLOAT; out.bitWidth = 32; out.isUnsigned = 0; break;
    case TY_F64: out.kind = SPEC_FLOAT; out.bitWidth = 64; out.isUnsigned = 0; break;
    case TY_BOOL: out.kind = SPEC_BOOL; out.bitWidth = 1; out.isUnsigned = 1; break;
    default: break;
  }
}

function arrayElemTypeNode(ty: AstNode?): AstNode? {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return null;
  // Array types may appear as `T[N]` (`firstChild` = elem type) or `array<T, N>`.
  let fc = ty.firstChild;
  if (fc != null) return fc;
  return null;
}

class CtArray {
  len: i32;
  elemKinds: i32*;
  elemI64s: i64*;
  elemF64s: f64*;
  elemUnsigned: i32*;
  elemWidths: i32*;

  constructor(len: i32) {
    this.len = len;
    unsafe {
      let n = len if len > 0 else 1;
      this.elemKinds = alloc((n as usize) * 4) as i32*;
      this.elemI64s = alloc((n as usize) * 8) as i64*;
      this.elemF64s = alloc((n as usize) * 8) as f64*;
      this.elemUnsigned = alloc((n as usize) * 4) as i32*;
      this.elemWidths = alloc((n as usize) * 4) as i32*;
      let i = 0;
      while (i < n) {
        this.elemKinds[i] = VAL_NONE;
        this.elemI64s[i] = 0 as i64;
        this.elemF64s[i] = 0.0;
        this.elemUnsigned[i] = 0;
        this.elemWidths[i] = 32;
        i += 1;
      }
    }
  }
}

class CtVal {
  kind: i32;
  i64Val: i64;
  f64Val: f64;
  boolVal: i32;
  bitWidth: i32;
  isUnsigned: i32;
  arr: CtArray?;
  strPtr: usize;
  strLen: i32;

  constructor() {
    this.kind = VAL_NONE;
    this.i64Val = 0 as i64;
    this.f64Val = 0.0;
    this.boolVal = 0;
    this.bitWidth = 32;
    this.isUnsigned = 0;
    this.arr = null;
    this.strPtr = 0;
    this.strLen = 0;
  }

  public clear(): void {
    this.kind = VAL_NONE;
    this.i64Val = 0 as i64;
    this.f64Val = 0.0;
    this.boolVal = 0;
    this.bitWidth = 32;
    this.isUnsigned = 0;
    this.arr = null;
    this.strPtr = 0;
    this.strLen = 0;
  }

  public copyFrom(src: CtVal): void {
    this.kind = src.kind;
    this.i64Val = src.i64Val;
    this.f64Val = src.f64Val;
    this.boolVal = src.boolVal;
    this.bitWidth = src.bitWidth;
    this.isUnsigned = src.isUnsigned;
    this.arr = src.arr;
    this.strPtr = src.strPtr;
    this.strLen = src.strLen;
  }

  public setInt(v: i64, width: i32, isUnsigned: i32): void {
    this.clear();
    this.kind = VAL_INT;
    this.bitWidth = width;
    this.isUnsigned = isUnsigned;
    this.i64Val = applyIntWidth(v, width, isUnsigned);
  }

  public setFloat(v: f64, width: i32): void {
    this.clear();
    this.kind = VAL_FLOAT;
    this.bitWidth = width;
    this.f64Val = v;
  }

  public setBool(b: bool): void {
    this.clear();
    this.kind = VAL_BOOL;
    this.bitWidth = 1;
    this.isUnsigned = 1;
    this.boolVal = 1 if b else 0;
  }

  public setArray(a: CtArray): void {
    this.clear();
    this.kind = VAL_ARRAY;
    this.arr = a;
  }

  public setStr(ptr: usize, len: i32): void {
    this.clear();
    this.kind = VAL_STR;
    this.strPtr = ptr;
    this.strLen = len;
  }
}

function coerceValToSpec(v: CtVal, spec: TypeSpec): bool {
  if (spec.kind == SPEC_NONE) return true;
  if (spec.kind == SPEC_INT) {
    if (v.kind == VAL_INT) {
      v.bitWidth = spec.bitWidth;
      v.isUnsigned = spec.isUnsigned;
      v.i64Val = applyIntWidth(v.i64Val, spec.bitWidth, spec.isUnsigned);
      return true;
    }
    if (v.kind == VAL_FLOAT) {
      if (!isFiniteF64(v.f64Val)) return false;
      let iv = v.f64Val as i64;
      v.setInt(iv, spec.bitWidth, spec.isUnsigned);
      return true;
    }
    if (v.kind == VAL_BOOL) {
      v.setInt(1 as i64 if v.boolVal != 0 else 0 as i64, spec.bitWidth, spec.isUnsigned);
      return true;
    }
    return false;
  }
  if (spec.kind == SPEC_FLOAT) {
    if (v.kind == VAL_FLOAT) {
      v.bitWidth = spec.bitWidth;
      if (spec.bitWidth == 32) v.f64Val = (v.f64Val as f32) as f64;
      return true;
    }
    if (v.kind == VAL_INT) {
      let fv: f64 = 0.0;
      if (v.isUnsigned != 0) {
        fv = (v.i64Val as u64) as f64;
      } else {
        fv = v.i64Val as f64;
      }
      if (spec.bitWidth == 32) fv = (fv as f32) as f64;
      v.setFloat(fv, spec.bitWidth);
      return true;
    }
    return false;
  }
  if (spec.kind == SPEC_BOOL) {
    if (v.kind == VAL_BOOL) return true;
    if (v.kind == VAL_INT) {
      v.setBool(v.i64Val != (0 as i64));
      return true;
    }
    return false;
  }
  return false;
}

class CtBinding {
  namePtr: usize;
  nameLen: i32;
  val: CtVal;
  isConst: i32;
  next: CtBinding?;
  hashNext: CtBinding?;

  constructor(namePtr: usize, nameLen: i32, val: CtVal, isConst: i32, next: CtBinding?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.val = val;
    this.isConst = isConst;
    this.next = next;
    this.hashNext = null;
  }
}

class CtFnEdge {
  callee: CtFnEntry;
  next: CtFnEdge?;

  constructor(callee: CtFnEntry, next: CtFnEdge?) {
    this.callee = callee;
    this.next = next;
  }
}

class CtFnEntry {
  fnNode: AstNode;
  directPure: i32;
  isPure: i32;
  edgesHead: CtFnEdge?;
  hashNext: CtFnEntry?;
  next: CtFnEntry?;

  constructor(fnNode: AstNode) {
    this.fnNode = fnNode;
    this.directPure = 1;
    this.isPure = 1;
    this.edgesHead = null;
    this.hashNext = null;
    this.next = null;
  }
}

class CtGlobalName {
  namePtr: usize;
  nameLen: i32;
  isConst: i32;
  next: CtGlobalName?;

  constructor(namePtr: usize, nameLen: i32, isConst: i32, next: CtGlobalName?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.isConst = isConst;
    this.next = next;
  }
}

function isSimpleConstLiteral(node: AstNode?): bool {
  if (node == null) return false;
  let k = node.kind;
  if (k == NodeKind.Int || k == NodeKind.Float || k == NodeKind.Bool || k == NodeKind.Str) {
    return true;
  }
  if (k == NodeKind.ArrayLit && node.op == 0) {
    let elem = node.firstChild;
    while (elem != null) {
      let ek = elem.kind;
      if (ek != NodeKind.Int && ek != NodeKind.Float && ek != NodeKind.Bool && ek != NodeKind.Str) {
        return false;
      }
      elem = elem.next;
    }
    return true;
  }
  return false;
}

export function makeConstStrNode(ptr: usize, len: i32, line: i32, col: i32): AstNode {
  let safeLen = len if len >= 0 else 0;
  let copyBuf = alloc((safeLen + 1) as usize);
  if (safeLen > 0 && ptr != 0) {
    copyBytes(copyBuf, ptr, safeLen as usize);
  }
  unsafe {
    (copyBuf as u8*)[safeLen] = 0 as u8;
  }
  let n = newNode(NodeKind.Str, line, col);
  n.namePtr = copyBuf;
  n.nameLen = safeLen;
  return n;
}

export function writeDecimalI64Buf(buf: ByteBuffer, val: i64): void {
  if (val == (0 as i64)) {
    buf.writeByte(48);
    return;
  }
  let v = val;
  if (v < (0 as i64)) {
    buf.writeByte(45);
    if (v == ((-9223372036854775807 as i64) - (1 as i64))) {
      buf.writeString("9223372036854775808" as u8*);
      return;
    }
    v = -v;
  }
  let tmp = alloc(24);
  let n = 0;
  unsafe {
    let tp = tmp as u8*;
    while (v > (0 as i64)) {
      tp[n] = ((48 as i64) + (v % (10 as i64))) as u8;
      v = v / (10 as i64);
      n += 1;
    }
    while (n > 0) {
      n -= 1;
      buf.writeByte(tp[n] as i32);
    }
  }
}

function formatTypeNodeInto(buf: ByteBuffer, ty: AstNode?, depth: i32): void {
  if (ty == null || depth > 24) return;
  let k = ty.kind;
  if (k == NodeKind.Int) {
    let iv = ty.intVal64 if (ty.intVal64 != (0 as i64) || ty.intVal == 0) else (ty.intVal as i64);
    writeDecimalI64Buf(buf, iv);
    return;
  }
  if (k == NodeKind.Ident || k == NodeKind.Str) {
    if (ty.nameLen > 0) {
      unsafe { buf.writeBytes(ty.namePtr as u8*, ty.nameLen); }
    }
    return;
  }
  if (k != NodeKind.TypeNamed) {
    if (ty.nameLen > 0) {
      unsafe { buf.writeBytes(ty.namePtr as u8*, ty.nameLen); }
    }
    return;
  }
  let nm = ty.nameView();
  if (nm.equals(String.fromCString("__array" as usize))) {
    formatTypeNodeInto(buf, ty.firstChild, depth + 1);
    buf.writeByte(91);
    if (ty.right != null) {
      formatTypeNodeInto(buf, ty.right, depth + 1);
    }
    buf.writeByte(93);
    return;
  }
  if (nm.equals(String.fromCString("ptr" as usize))) {
    formatTypeNodeInto(buf, ty.firstChild, depth + 1);
    buf.writeByte(42);
    return;
  }
  if (nm.equals(String.fromCString("ro_ptr" as usize))) {
    buf.writeString("readonly " as u8*);
    formatTypeNodeInto(buf, ty.firstChild, depth + 1);
    buf.writeByte(42);
    return;
  }
  if (nm.equals(String.fromCString("opt" as usize))) {
    formatTypeNodeInto(buf, ty.firstChild, depth + 1);
    buf.writeByte(63);
    return;
  }
  if (nm.equals(String.fromCString("Slice" as usize))) {
    formatTypeNodeInto(buf, ty.firstChild, depth + 1);
    buf.writeString("[]" as u8*);
    return;
  }
  if (nm.equals(String.fromCString("Tuple" as usize))) {
    buf.writeByte(40);
    let ch = ty.firstChild;
    let first = true;
    while (ch != null) {
      if (!first) buf.writeString(", " as u8*);
      formatTypeNodeInto(buf, ch, depth + 1);
      first = false;
      ch = ch.next;
    }
    buf.writeByte(41);
    return;
  }
  if (nm.equals(String.fromCString("Fn" as usize))) {
    buf.writeByte(40);
    let ch = ty.firstChild;
    let first = true;
    while (ch != null) {
      if (!first) buf.writeString(", " as u8*);
      formatTypeNodeInto(buf, ch, depth + 1);
      first = false;
      ch = ch.next;
    }
    buf.writeString(") => " as u8*);
    formatTypeNodeInto(buf, ty.right, depth + 1);
    return;
  }
  if (ty.extLen > 0) {
    unsafe { buf.writeBytes(ty.extPtr as u8*, ty.extLen); }
    buf.writeByte(46);
  }
  if (ty.nameLen > 0) {
    unsafe { buf.writeBytes(ty.namePtr as u8*, ty.nameLen); }
  }
  let arg = ty.firstChild;
  if (arg != null) {
    buf.writeByte(60);
    let firstArg = true;
    while (arg != null) {
      if (!firstArg) buf.writeString(", " as u8*);
      formatTypeNodeInto(buf, arg, depth + 1);
      firstArg = false;
      arg = arg.next;
    }
    buf.writeByte(62);
  }
}

export function formatTypeNodeText(ty: AstNode?): String {
  let buf = new ByteBuffer(64);
  formatTypeNodeInto(buf, ty, 0);
  return buf.toView();
}

export function computeTypeRank(ty: AstNode?): i32 {
  if (ty == null) return 0;
  let cur: AstNode? = ty;
  let arrDepth = 0;
  while (cur != null && cur.kind == NodeKind.TypeNamed && cur.hasName(String.fromCString("__array" as usize))) {
    arrDepth += 1;
    cur = cur.firstChild;
  }
  if (arrDepth > 0) return arrDepth;
  if (ty.kind != NodeKind.TypeNamed) return 0;
  let nm = ty.nameView();
  if (nm.equals(String.fromCString("Slice" as usize)) || nm.equals(String.fromCString("fam" as usize))) {
    let elemRank = computeTypeRank(ty.firstChild);
    return 1 + elemRank;
  }
  if (
    nm.equals(String.fromCString("Vector" as usize)) ||
    nm.equals(String.fromCString("Array" as usize)) ||
    nm.equals(String.fromCString("Vec" as usize)) ||
    nm.equals(String.fromCString("StaticVec" as usize))
  ) {
    let elemRank = computeTypeRank(ty.firstChild);
    return 1 + elemRank;
  }
  if (
    nm.equals(String.fromCString("Matrix" as usize)) ||
    nm.equals(String.fromCString("StaticMatrix" as usize)) ||
    nm.equals(String.fromCString("Mat" as usize)) ||
    nm.equals(String.fromCString("Tensor2D" as usize))
  ) {
    return 2;
  }
  if (nm.equals(String.fromCString("Tensor1D" as usize))) return 1;
  if (nm.equals(String.fromCString("Tensor3D" as usize))) return 3;
  if (nm.equals(String.fromCString("Tensor4D" as usize))) return 4;
  if (nm.equals(String.fromCString("Tensor" as usize))) {
    let a0 = ty.firstChild;
    let a1 = a0.next if a0 != null else null;
    if (a1 != null && a1.kind == NodeKind.Int) {
      let r = a1.intVal;
      if (a1.next == null) return r;
      // Tensor<T, D0, D1, ...> — count integer dimension args.
      let count = 0;
      let da: AstNode? = a1;
      while (da != null && da.kind == NodeKind.Int) {
        count += 1;
        da = da.next;
      }
      return count;
    }
    return 0;
  }
  return 0;
}

export function computeTypeShape(ty: AstNode?, outDims: i32*, maxDims: i32): i32 {
  if (ty == null) return 0;
  let count = 0;
  let cur: AstNode? = ty;
  while (cur != null && cur.kind == NodeKind.TypeNamed && cur.hasName(String.fromCString("__array" as usize))) {
    let lenNode = cur.right;
    if (lenNode == null || lenNode.kind != NodeKind.Int) return -1;
    if (count < maxDims) {
      unsafe { outDims[count] = lenNode.intVal; }
    }
    count += 1;
    cur = cur.firstChild;
  }
  if (count > 0) return count;
  if (ty.kind != NodeKind.TypeNamed) return 0;
  let nm = ty.nameView();
  if (
    nm.equals(String.fromCString("Matrix" as usize)) ||
    nm.equals(String.fromCString("StaticMatrix" as usize)) ||
    nm.equals(String.fromCString("Mat" as usize)) ||
    nm.equals(String.fromCString("Array" as usize)) ||
    nm.equals(String.fromCString("Vec" as usize)) ||
    nm.equals(String.fromCString("StaticVec" as usize)) ||
    nm.equals(String.fromCString("Tensor" as usize))
  ) {
    let a0 = ty.firstChild;
    let da: AstNode? = a0.next if a0 != null else null;
    while (da != null) {
      if (da.kind != NodeKind.Int) return -1;
      if (count < maxDims) {
        unsafe { outDims[count] = da.intVal; }
      }
      count += 1;
      da = da.next;
    }
    return count;
  }
  return 0;
}

export function computeTypeUnit(ty: AstNode?): String {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return String.new(0, 0);
  let nm = ty.nameView();
  if (
    nm.equals(String.fromCString("Quantity" as usize)) ||
    nm.equals(String.fromCString("Unit" as usize)) ||
    nm.equals(String.fromCString("Dim" as usize))
  ) {
    let a0 = ty.firstChild;
    let a1 = a0.next if a0 != null else null;
    if (a1 != null) return formatTypeNodeText(a1);
    if (a0 != null) return formatTypeNodeText(a0);
    return String.new(0, 0);
  }
  if (
    (nm.equals(String.fromCString("f64" as usize)) ||
      nm.equals(String.fromCString("f32" as usize)) ||
      nm.equals(String.fromCString("i32" as usize)) ||
      nm.equals(String.fromCString("i64" as usize))) &&
    ty.firstChild != null
  ) {
    return formatTypeNodeText(ty.firstChild);
  }
  return String.new(0, 0);
}

export function evalTypeMetaQueryCall(callNode: AstNode?): AstNode? {
  if (callNode == null || callNode.kind != NodeKind.Call) return null;
  let callee = callNode.left;
  if (callee == null || callee.kind != NodeKind.Ident || callee.nameLen <= 0) return null;
  let tyArg = callNode.extra;
  if (tyArg == null) return null;
  // Require 0 runtime arguments.
  if (callNode.firstChild != null) return null;
  let ln = callNode.line;
  let cl = callNode.col;
  let cname = callee.nameView();
  if (cname.equals(String.fromCString("typeOf" as usize))) {
    let txt = formatTypeNodeText(tyArg);
    let sn = makeConstStrNode(txt.data as usize, txt.len as i32, ln, cl);
    sn.fileId = callNode.fileId;
    return sn;
  }
  if (cname.equals(String.fromCString("rankOf" as usize))) {
    let r = computeTypeRank(tyArg);
    let rn = newNode(NodeKind.Int, ln, cl);
    rn.fileId = callNode.fileId;
    rn.intVal = r;
    rn.intVal64 = r as i64;
    return rn;
  }
  if (cname.equals(String.fromCString("shapeOf" as usize))) {
    let dims = 0 as i32*;
    unsafe { dims = alloc(64) as i32*; }
    let rank = computeTypeShape(tyArg, dims, 16);
    if (rank < 0) rank = 0;
    let arrN = newNode(NodeKind.ArrayLit, ln, cl);
    arrN.fileId = callNode.fileId;
    arrN.op = 0;
    arrN.intVal = rank;
    let i = 0;
    unsafe {
      while (i < rank && i < 16) {
        let dn = newNode(NodeKind.Int, ln, cl);
        dn.fileId = callNode.fileId;
        dn.intVal = dims[i];
        dn.intVal64 = dims[i] as i64;
        appendChild(arrN, dn);
        i += 1;
      }
    }
    return arrN;
  }
  if (cname.equals(String.fromCString("unitOf" as usize))) {
    let unitTxt = computeTypeUnit(tyArg);
    let un = makeConstStrNode(unitTxt.data as usize, unitTxt.len as i32, ln, cl);
    un.fileId = callNode.fileId;
    return un;
  }
  return null;
}

function isPureStringBuiltinName(name: String): bool {
  return (
    name.equals(String.fromCString("strLen" as usize)) ||
    name.equals(String.fromCString("strAt" as usize)) ||
    name.equals(String.fromCString("strSlice" as usize)) ||
    name.equals(String.fromCString("strEq" as usize)) ||
    name.equals(String.fromCString("strConcat" as usize)) ||
    name.equals(String.fromCString("strFind" as usize)) ||
    name.equals(String.fromCString("strSplitCount" as usize)) ||
    name.equals(String.fromCString("strSplitAt" as usize)) ||
    name.equals(String.fromCString("intToStr" as usize))
  );
}

function isTypeMetaQueryName(name: String): bool {
  return (
    name.equals(String.fromCString("typeOf" as usize)) ||
    name.equals(String.fromCString("rankOf" as usize)) ||
    name.equals(String.fromCString("shapeOf" as usize)) ||
    name.equals(String.fromCString("unitOf" as usize))
  );
}

export function ctConcatBytes(pA: usize, lA: i32, pB: usize, lB: i32): usize {
  let lenA = lA if lA > 0 else 0;
  let lenB = lB if lB > 0 else 0;
  let total = lenA + lenB;
  let buf = alloc((total + 1) as usize);
  if (lenA > 0 && pA != 0) copyBytes(buf, pA, lenA as usize);
  if (lenB > 0 && pB != 0) copyBytes(buf + (lenA as usize), pB, lenB as usize);
  unsafe { (buf as u8*)[total] = 0 as u8; }
  return buf;
}

export function ctStrFindByte(ptr: usize, len: i32, target: i32): i32 {
  if (len <= 0 || ptr == 0) return -1;
  unsafe {
    let p = ptr as u8*;
    let i = 0;
    while (i < len) {
      if ((p[i] as i32) == target) return i;
      i += 1;
    }
  }
  return -1;
}

export function ctStrSplitCount(ptr: usize, len: i32, delim: i32): i32 {
  if (len == 0) return 1;
  let count = 1;
  unsafe {
    let p = ptr as u8*;
    let i = 0;
    while (i < len) {
      if ((p[i] as i32) == delim) count += 1;
      i += 1;
    }
  }
  return count;
}

export function ctStrSplitAt(ptr: usize, len: i32, delim: i32, partIdx: i32, outPtr: usize*, outLen: i32*): bool {
  if (partIdx < 0) return false;
  let curPart = 0;
  let start = 0;
  let i = 0;
  unsafe {
    let p = ptr as u8*;
    while (i <= len) {
      if (i == len || (p[i] as i32) == delim) {
        if (curPart == partIdx) {
          let subLen = i - start;
          let buf = alloc((subLen + 1) as usize);
          if (subLen > 0 && ptr != 0) copyBytes(buf, ptr + (start as usize), subLen as usize);
          (buf as u8*)[subLen] = 0 as u8;
          outPtr[0] = buf;
          outLen[0] = subLen;
          return true;
        }
        curPart += 1;
        start = i + 1;
      }
      i += 1;
    }
  }
  return false;
}

function materializeVal(v: CtVal, line: i32, col: i32): AstNode? {
  if (v.kind == VAL_INT) {
    let n = newNode(NodeKind.Int, line, col);
    let normalized = applyIntWidth(v.i64Val, v.bitWidth, v.isUnsigned);
    n.intVal = normalized as i32;
    n.intVal64 = normalized;
    return n;
  }
  if (v.kind == VAL_FLOAT) {
    if (!isFiniteF64(v.f64Val)) return null;
    let n = newNode(NodeKind.Float, line, col);
    n.setFloatVal(v.f64Val);
    return n;
  }
  if (v.kind == VAL_BOOL) {
    let n = newNode(NodeKind.Bool, line, col);
    n.intVal = 1 if v.boolVal != 0 else 0;
    return n;
  }
  if (v.kind == VAL_STR) {
    return makeConstStrNode(v.strPtr, v.strLen, line, col);
  }
  if (v.kind == VAL_ARRAY && v.arr != null) {
    let arr = v.arr;
    if (arr.len < 0 || arr.len > MAX_ARRAY_ELEMS) return null;
    let arrNode = newNode(NodeKind.ArrayLit, line, col);
    arrNode.op = 0;
    arrNode.intVal = arr.len;
    let i = 0;
    unsafe {
      while (i < arr.len) {
        let ek = arr.elemKinds[i];
        let elemNode: AstNode? = null;
        if (ek == VAL_INT) {
          let en = newNode(NodeKind.Int, line, col);
          let ev = applyIntWidth(arr.elemI64s[i], arr.elemWidths[i], arr.elemUnsigned[i]);
          en.intVal = ev as i32;
          en.intVal64 = ev;
          elemNode = en;
        } else if (ek == VAL_FLOAT) {
          let fv = arr.elemF64s[i];
          if (!isFiniteF64(fv)) return null;
          let en = newNode(NodeKind.Float, line, col);
          en.setFloatVal(fv);
          elemNode = en;
        } else if (ek == VAL_BOOL) {
          let en = newNode(NodeKind.Bool, line, col);
          en.intVal = 1 if arr.elemI64s[i] != (0 as i64) else 0;
          elemNode = en;
        } else {
          return null;
        }
        appendChild(arrNode, elemNode);
        i += 1;
      }
    }
    return arrNode;
  }
  return null;
}

class ComptimeEvaluator {
  private prog: AstNode;
  private fnsHead: CtFnEntry?;
  private fnsTail: CtFnEntry?;
  private fnBuckets: usize*;
  private globalNamesHead: CtGlobalName?;
  private constGlobalsHead: CtBinding?;
  private constGlobalBuckets: usize*;
  private steps: i32;
  private callDepth: i32;
  private flow: i32;
  private retVal: CtVal;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.fnsHead = null;
    this.fnsTail = null;
    unsafe {
      let buckets = alloc((CT_BUCKET_COUNT as usize) * 8) as usize*;
      let i = 0;
      while (i < CT_BUCKET_COUNT) {
        buckets[i] = 0;
        i += 1;
      }
      this.fnBuckets = buckets;
      let cgBuckets = alloc((CT_BUCKET_COUNT as usize) * 8) as usize*;
      let j = 0;
      while (j < CT_BUCKET_COUNT) {
        cgBuckets[j] = 0;
        j += 1;
      }
      this.constGlobalBuckets = cgBuckets;
    }
    this.globalNamesHead = null;
    this.constGlobalsHead = null;
    this.steps = 0;
    this.callDepth = 0;
    this.flow = FLOW_NONE;
    this.retVal = new CtVal();
  }

  private addFn(fnNode: AstNode): CtFnEntry {
    let entry = new CtFnEntry(fnNode);
    let tail = this.fnsTail;
    if (tail == null) this.fnsHead = entry;
    else tail.next = entry;
    this.fnsTail = entry;
    let slot = (fnv1aCtBytes(fnNode.namePtr, fnNode.nameLen) & CT_BUCKET_MASK) as i32;
    unsafe {
      let prev = this.fnBuckets[slot];
      if (prev != 0) entry.hashNext = prev as CtFnEntry;
      this.fnBuckets[slot] = entry as usize;
    }
    return entry;
  }

  private findFn(ptr: usize, len: i32): CtFnEntry? {
    if (len <= 0) return null;
    let slot = (fnv1aCtBytes(ptr, len) & CT_BUCKET_MASK) as i32;
    let cur: CtFnEntry? = null;
    unsafe {
      let p = this.fnBuckets[slot];
      if (p != 0) cur = p as CtFnEntry;
    }
    while (cur != null) {
      let fn = cur.fnNode;
      if (fn.nameLen == len && bytesSliceEqual(fn.namePtr, len, ptr, len)) {
        return cur;
      }
      cur = cur.hashNext;
    }
    return null;
  }

  private findGlobalMeta(ptr: usize, len: i32): CtGlobalName? {
    let cur = this.globalNamesHead;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private findBinding(head: CtBinding?, ptr: usize, len: i32): CtBinding? {
    let cur = head;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private hasLocalName(localsHead: CtBinding?, ptr: usize, len: i32): bool {
    return this.findBinding(localsHead, ptr, len) != null;
  }

  private findConstGlobal(ptr: usize, len: i32): CtBinding? {
    if (len <= 0) return null;
    let slot = (fnv1aCtBytes(ptr, len) & CT_BUCKET_MASK) as i32;
    let cur: CtBinding? = null;
    unsafe {
      let p = this.constGlobalBuckets[slot];
      if (p != 0) cur = p as CtBinding;
    }
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return cur;
      cur = cur.hashNext;
    }
    return null;
  }

  private addConstGlobal(ptr: usize, len: i32, val: CtVal): void {
    let existing = this.findConstGlobal(ptr, len);
    if (existing != null) {
      existing.val.copyFrom(val);
      return;
    }
    let copied = new CtVal();
    copied.copyFrom(val);
    let b = new CtBinding(ptr, len, copied, 1, this.constGlobalsHead);
    this.constGlobalsHead = b;
    if (len > 0) {
      let slot = (fnv1aCtBytes(ptr, len) & CT_BUCKET_MASK) as i32;
      unsafe {
        let prev = this.constGlobalBuckets[slot];
        b.hashNext = (prev as CtBinding) if prev != 0 else null;
        this.constGlobalBuckets[slot] = b as usize;
      }
    }
  }

  private collectDecls(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.nameLen > 0) {
        // Only register functions defined in this program (skip @external / declare).
        let isDecl = (cur.op & DECL_FLAG_DECLARE) != 0;
        let isAsync = (cur.op & DECL_FLAG_ASYNC) != 0;
        let isGen = (cur.op & DECL_FLAG_GENERATOR) != 0;
        let isUnsafe = (cur.op & DECL_FLAG_UNSAFE) != 0;
        if (!isDecl && cur.fnBody() != null && !isAsync && !isGen && !isUnsafe) {
          this.addFn(cur);
        }
      } else if (cur.kind == NodeKind.GlobalLet && cur.nameLen > 0) {
        this.globalNamesHead = new CtGlobalName(cur.namePtr, cur.nameLen, 1 if cur.intVal == 1 else 0, this.globalNamesHead);
      }
      cur = cur.next;
    }
  }

  private checkPureLhs(lhs: AstNode?, entry: CtFnEntry, localsHead: CtBinding?, depth: i32): void {
    if (lhs == null || depth > 32) {
      entry.directPure = 0;
      return;
    }
    switch (lhs.kind) {
      case NodeKind.Ident: {
        if (!this.hasLocalName(localsHead, lhs.namePtr, lhs.nameLen)) {
          let gm = this.findGlobalMeta(lhs.namePtr, lhs.nameLen);
          if (gm != null) {
            // Mutating any global variable is impure.
            entry.directPure = 0;
          }
        }
        break;
      }
      case NodeKind.Index: {
        this.checkPureLhs(lhs.left, entry, localsHead, depth + 1);
        break;
      }
      default: {
        entry.directPure = 0;
        break;
      }
    }
  }

  private scanPureNode(node: AstNode?, entry: CtFnEntry, localsHead: CtBinding?, depth: i32): void {
    if (node == null || entry.directPure == 0) return;
    if (depth > MAX_AST_VISIT_DEPTH) {
      entry.directPure = 0;
      return;
    }
    let k = node.kind;
    switch (k) {
      case NodeKind.Block: {
        let saved = localsHead;
        let ch = node.firstChild;
        while (ch != null) {
          this.scanPureNode(ch, entry, localsHead, depth + 1);
          if (ch.kind == NodeKind.Let && ch.nameLen > 0) {
            localsHead = new CtBinding(ch.namePtr, ch.nameLen, new CtVal(), 1 if ch.intVal == 1 else 0, localsHead);
          }
          if (entry.directPure == 0) break;
          ch = ch.next;
        }
        localsHead = saved;
        break;
      }
      case NodeKind.Let: {
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Return: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.ExprStmt: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.If: {
        this.scanPureNode(node.ifCond(), entry, localsHead, depth + 1);
        this.scanPureNode(node.ifThen(), entry, localsHead, depth + 1);
        this.scanPureNode(node.ifElse(), entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.While: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.For: {
        let savedFor = localsHead;
        let fInit = node.forInit();
        if (fInit != null) {
          this.scanPureNode(fInit, entry, localsHead, depth + 1);
          if (fInit.kind == NodeKind.Let && fInit.nameLen > 0) {
            localsHead = new CtBinding(fInit.namePtr, fInit.nameLen, new CtVal(), 0, localsHead);
          }
        }
        this.scanPureNode(node.forCond(), entry, localsHead, depth + 1);
        this.scanPureNode(node.forStep(), entry, localsHead, depth + 1);
        this.scanPureNode(node.forBody(), entry, localsHead, depth + 1);
        localsHead = savedFor;
        break;
      }
      case NodeKind.ForIn: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        let savedIn = localsHead;
        if (node.nameLen > 0) {
          localsHead = new CtBinding(node.namePtr, node.nameLen, new CtVal(), 1, localsHead);
        }
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        localsHead = savedIn;
        break;
      }
      case NodeKind.Break:
      case NodeKind.Continue:
      case NodeKind.Int:
      case NodeKind.Float:
      case NodeKind.Bool:
      case NodeKind.Str:
      case NodeKind.Ident: {
        if (k == NodeKind.Ident && !this.hasLocalName(localsHead, node.namePtr, node.nameLen)) {
          let gm = this.findGlobalMeta(node.namePtr, node.nameLen);
          if (gm != null && gm.isConst == 0) {
            // Reading a mutable global is impure.
            entry.directPure = 0;
          }
        }
        break;
      }
      case NodeKind.Unary: {
        if (node.op == TK_STAR) {
          entry.directPure = 0;
          break;
        }
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Binary:
      case NodeKind.Range: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Ternary: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        this.scanPureNode(node.extra, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Cast: {
        if (isPtrTypeNode(node.typeNode)) {
          entry.directPure = 0;
          break;
        }
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Assign: {
        this.checkPureLhs(node.left, entry, localsHead, 0);
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Index: {
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.Member: {
        if (!node.hasName(String.fromCString("len" as usize))) {
          entry.directPure = 0;
          break;
        }
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        break;
      }
      case NodeKind.ArrayLit: {
        let elem = node.firstChild;
        while (elem != null) {
          this.scanPureNode(elem, entry, localsHead, depth + 1);
          if (entry.directPure == 0) break;
          elem = elem.next;
        }
        break;
      }
      case NodeKind.Comp: {
        this.scanPureNode(node.right, entry, localsHead, depth + 1);
        let savedComp = localsHead;
        if (node.nameLen > 0) {
          localsHead = new CtBinding(node.namePtr, node.nameLen, new CtVal(), 1, localsHead);
        }
        this.scanPureNode(node.extra, entry, localsHead, depth + 1);
        this.scanPureNode(node.left, entry, localsHead, depth + 1);
        localsHead = savedComp;
        break;
      }
      case NodeKind.Call: {
        let callee = node.left;
        if (callee == null || callee.kind != NodeKind.Ident) {
          entry.directPure = 0;
          break;
        }
        let cName = callee.nameView();
        if (isImpureBuiltinCallName(cName)) {
          entry.directPure = 0;
          break;
        }
        if (isPureStringBuiltinName(cName) || isTypeMetaQueryName(cName)) {
          let argP = node.firstChild;
          while (argP != null) {
            this.scanPureNode(argP, entry, localsHead, depth + 1);
            if (entry.directPure == 0) break;
            argP = argP.next;
          }
          break;
        }
        let target = this.findFn(callee.namePtr, callee.nameLen);
        if (target == null) {
          // Unknown/external callee cannot be proven pure.
          entry.directPure = 0;
          break;
        }
        if (target != entry) {
          entry.edgesHead = new CtFnEdge(target, entry.edgesHead);
        }
        let arg = node.firstChild;
        while (arg != null) {
          this.scanPureNode(arg, entry, localsHead, depth + 1);
          if (entry.directPure == 0) break;
          arg = arg.next;
        }
        break;
      }
      default: {
        // Reject Throw, Try, Await, Yield, InlineAsm, NewExpr, DeleteStmt, SyncStmt, Defer, etc.
        entry.directPure = 0;
        break;
      }
    }
  }

  private computePurity(): void {
    // Pass 1: direct purity scan in deterministic declaration order.
    let fe = this.fnsHead;
    while (fe != null) {
      let cur = fe;
      let fnNode = cur.fnNode;
      let paramLocals: CtBinding? = null;
      let param = fnNode.firstChild;
      while (param != null) {
        if (param.kind == NodeKind.Param && param.nameLen > 0) {
          paramLocals = new CtBinding(param.namePtr, param.nameLen, new CtVal(), 0, paramLocals);
        }
        param = param.next;
      }
      this.scanPureNode(fnNode.fnBody(), cur, paramLocals, 0);
      cur.isPure = cur.directPure;
      fe = cur.next;
    }

    // Pass 2: fixed-point transitive impurity propagation.
    let changed = true;
    while (changed) {
      changed = false;
      fe = this.fnsHead;
      while (fe != null) {
        let cur = fe;
        if (cur.isPure != 0) {
          let edge = cur.edgesHead;
          while (edge != null) {
            if (edge.callee.isPure == 0) {
              cur.isPure = 0;
              changed = true;
              break;
            }
            edge = edge.next;
          }
        }
        fe = cur.next;
      }
    }
  }

  private tick(): bool {
    this.steps += 1;
    if (this.steps > MAX_EVAL_STEPS) {
      this.flow = FLOW_ERROR;
      return false;
    }
    return true;
  }

  private evalBinaryOp(op: i32, lv: CtVal, rv: CtVal, out: CtVal): bool {
    if (lv.kind == VAL_BOOL && rv.kind == VAL_BOOL) {
      if (op == TK_EQEQ) { out.setBool(lv.boolVal == rv.boolVal); return true; }
      if (op == TK_NEQ) { out.setBool(lv.boolVal != rv.boolVal); return true; }
      return false;
    }
    if (lv.kind == VAL_STR && rv.kind == VAL_STR) {
      if (op == TK_PLUS) {
        let joined = ctConcatBytes(lv.strPtr, lv.strLen, rv.strPtr, rv.strLen);
        out.setStr(joined, lv.strLen + rv.strLen);
        return true;
      }
      if (op == TK_EQEQ) {
        out.setBool(lv.strLen == rv.strLen && bytesSliceEqual(lv.strPtr, lv.strLen, rv.strPtr, rv.strLen));
        return true;
      }
      if (op == TK_NEQ) {
        out.setBool(lv.strLen != rv.strLen || !bytesSliceEqual(lv.strPtr, lv.strLen, rv.strPtr, rv.strLen));
        return true;
      }
      return false;
    }
    if (lv.kind == VAL_FLOAT || rv.kind == VAL_FLOAT) {
      let a: f64 = 0.0;
      let b: f64 = 0.0;
      let w: i32 = 64;
      if (lv.kind == VAL_FLOAT) { a = lv.f64Val; w = lv.bitWidth; }
      else if (lv.kind == VAL_INT) { a = ((lv.i64Val as u64) as f64) if lv.isUnsigned != 0 else (lv.i64Val as f64); }
      else return false;
      if (rv.kind == VAL_FLOAT) { b = rv.f64Val; if (rv.bitWidth > w) w = rv.bitWidth; }
      else if (rv.kind == VAL_INT) { b = ((rv.i64Val as u64) as f64) if rv.isUnsigned != 0 else (rv.i64Val as f64); }
      else return false;
      switch (op) {
        case TK_PLUS: { out.setFloat(a + b, w); return isFiniteF64(out.f64Val); }
        case TK_MINUS: { out.setFloat(a - b, w); return isFiniteF64(out.f64Val); }
        case TK_STAR: { out.setFloat(a * b, w); return isFiniteF64(out.f64Val); }
        case TK_SLASH: {
          if (b == 0.0) return false;
          out.setFloat(a / b, w);
          return isFiniteF64(out.f64Val);
        }
        case TK_EQEQ: { out.setBool(a == b); return true; }
        case TK_NEQ: { out.setBool(a != b); return true; }
        case TK_LT: { out.setBool(a < b); return true; }
        case TK_LTE: { out.setBool(a <= b); return true; }
        case TK_GT: { out.setBool(a > b); return true; }
        case TK_GTE: { out.setBool(a >= b); return true; }
        default: return false;
      }
    }
    if (lv.kind != VAL_INT || rv.kind != VAL_INT) return false;
    let w = lv.bitWidth if lv.bitWidth >= rv.bitWidth else rv.bitWidth;
    if (w < 8) w = 32;
    let isUns = 1 if (lv.isUnsigned != 0 || rv.isUnsigned != 0) else 0;
    let a = applyIntWidth(lv.i64Val, w, isUns);
    let b = applyIntWidth(rv.i64Val, w, isUns);
    let shMask = (63 as i64) if w == 64 else (31 as i64);
    let sh = (b & shMask) as i32;
    switch (op) {
      case TK_PLUS: { out.setInt(a + b, w, isUns); return true; }
      case TK_MINUS: { out.setInt(a - b, w, isUns); return true; }
      case TK_STAR: { out.setInt(a * b, w, isUns); return true; }
      case TK_SLASH: {
        if (b == (0 as i64)) return false;
        if (isUns != 0) {
          let res = ((a as u64) / (b as u64)) as i64;
          out.setInt(res, w, 1);
          return true;
        }
        if (w == 32 && a == (-2147483648 as i64) && b == (-1 as i64)) return false;
        if (w == 64 && a == (-9223372036854775807 as i64) - (1 as i64) && b == (-1 as i64)) return false;
        out.setInt(a / b, w, 0);
        return true;
      }
      case TK_PERCENT: {
        if (b == (0 as i64)) return false;
        if (isUns != 0) {
          let res = ((a as u64) % (b as u64)) as i64;
          out.setInt(res, w, 1);
          return true;
        }
        if (w == 32 && a == (-2147483648 as i64) && b == (-1 as i64)) return false;
        if (w == 64 && a == (-9223372036854775807 as i64) - (1 as i64) && b == (-1 as i64)) return false;
        out.setInt(a % b, w, 0);
        return true;
      }
      case TK_AMP: { out.setInt(a & b, w, isUns); return true; }
      case TK_PIPE: { out.setInt(a | b, w, isUns); return true; }
      case TK_CARET: { out.setInt(a ^ b, w, isUns); return true; }
      case TK_SHL: {
        out.setInt(a << (sh as i64), w, isUns);
        return true;
      }
      case TK_SHR: {
        if (isUns != 0) {
          let ua = applyIntWidth(a, w, 1) as u64;
          let res = (ua >> (sh as u64)) as i64;
          out.setInt(res, w, 1);
          return true;
        }
        out.setInt(a >> (sh as i64), w, 0);
        return true;
      }
      case TK_EQEQ: { out.setBool(a == b); return true; }
      case TK_NEQ: { out.setBool(a != b); return true; }
      case TK_LT: {
        if (isUns != 0) out.setBool((a as u64) < (b as u64));
        else out.setBool(a < b);
        return true;
      }
      case TK_LTE: {
        if (isUns != 0) out.setBool((a as u64) <= (b as u64));
        else out.setBool(a <= b);
        return true;
      }
      case TK_GT: {
        if (isUns != 0) out.setBool((a as u64) > (b as u64));
        else out.setBool(a > b);
        return true;
      }
      case TK_GTE: {
        if (isUns != 0) out.setBool((a as u64) >= (b as u64));
        else out.setBool(a >= b);
        return true;
      }
      default:
        return false;
    }
  }

  private assignOpToBinOp(op: i32): i32 {
    switch (op) {
      case TK_PLUSEQ: return TK_PLUS;
      case TK_MINUSEQ: return TK_MINUS;
      case TK_STAREQ: return TK_STAR;
      case TK_SLASHEQ: return TK_SLASH;
      case TK_PERCENTEQ: return TK_PERCENT;
      case TK_AMPEQ: return TK_AMP;
      case TK_PIPEEQ: return TK_PIPE;
      case TK_CARETEQ: return TK_CARET;
      case TK_SHLEQ: return TK_SHL;
      case TK_SHREQ: return TK_SHR;
      default: return 0;
    }
  }

  private evalExpr(expr: AstNode?, localsHead: CtBinding?, out: CtVal): bool {
    if (expr == null) return false;
    if (this.flow != FLOW_NONE) return false;
    if (!this.tick()) return false;
    switch (expr.kind) {
      case NodeKind.Int: {
        let v = expr.intVal64 if (expr.intVal64 != (0 as i64) || expr.intVal == 0) else (expr.intVal as i64);
        let spec = new TypeSpec();
        readTypeSpecFromTypeId(expr.resolvedType, spec);
        if (spec.kind == SPEC_INT) {
          out.setInt(v, spec.bitWidth, spec.isUnsigned);
        } else if (v > (2147483647 as i64) || v < (-2147483648 as i64)) {
          if (v >= (0 as i64) && v <= (4294967295 as i64)) {
            out.setInt(v, 32, 1);
          } else {
            out.setInt(v, 64, 0);
          }
        } else {
          out.setInt(v, 32, 0);
        }
        return true;
      }
      case NodeKind.Float: {
        let fv = expr.getFloatVal();
        if (!isFiniteF64(fv)) { this.flow = FLOW_ERROR; return false; }
        let w = 32 if expr.resolvedType == TY_F32 else 64;
        out.setFloat(fv, w);
        return true;
      }
      case NodeKind.Bool: {
        out.setBool(expr.intVal != 0);
        return true;
      }
      case NodeKind.Str: {
        out.setStr(expr.namePtr, expr.nameLen);
        return true;
      }
      case NodeKind.Ident: {
        let loc = this.findBinding(localsHead, expr.namePtr, expr.nameLen);
        if (loc != null) {
          out.copyFrom(loc.val);
          return true;
        }
        let cg = this.findConstGlobal(expr.namePtr, expr.nameLen);
        if (cg != null) {
          out.copyFrom(cg.val);
          return true;
        }
        return false;
      }
      case NodeKind.Unary: {
        let inner = new CtVal();
        if (!this.evalExpr(expr.left, localsHead, inner)) return false;
        switch (expr.op) {
          case TK_MINUS: {
            if (inner.kind == VAL_INT) {
              out.setInt(-inner.i64Val, inner.bitWidth, inner.isUnsigned);
              return true;
            }
            if (inner.kind == VAL_FLOAT) {
              out.setFloat(-inner.f64Val, inner.bitWidth);
              return isFiniteF64(out.f64Val);
            }
            return false;
          }
          case TK_PLUS: {
            out.copyFrom(inner);
            return inner.kind == VAL_INT || inner.kind == VAL_FLOAT;
          }
          case TK_BANG: {
            if (inner.kind != VAL_BOOL) return false;
            out.setBool(inner.boolVal == 0);
            return true;
          }
          case TK_TILDE: {
            if (inner.kind != VAL_INT) return false;
            out.setInt(~inner.i64Val, inner.bitWidth, inner.isUnsigned);
            return true;
          }
          default:
            return false;
        }
      }
      case NodeKind.Binary: {
        // Short-circuit logical operators.
        if (expr.op == TK_ANDAND) {
          let lv = new CtVal();
          if (!this.evalExpr(expr.left, localsHead, lv) || lv.kind != VAL_BOOL) return false;
          if (lv.boolVal == 0) {
            out.setBool(false);
            return true;
          }
          let rv = new CtVal();
          if (!this.evalExpr(expr.right, localsHead, rv) || rv.kind != VAL_BOOL) return false;
          out.setBool(rv.boolVal != 0);
          return true;
        }
        if (expr.op == TK_OROR) {
          let lv = new CtVal();
          if (!this.evalExpr(expr.left, localsHead, lv) || lv.kind != VAL_BOOL) return false;
          if (lv.boolVal != 0) {
            out.setBool(true);
            return true;
          }
          let rv = new CtVal();
          if (!this.evalExpr(expr.right, localsHead, rv) || rv.kind != VAL_BOOL) return false;
          out.setBool(rv.boolVal != 0);
          return true;
        }
        let lv = new CtVal();
        let rv = new CtVal();
        if (!this.evalExpr(expr.left, localsHead, lv)) return false;
        if (!this.evalExpr(expr.right, localsHead, rv)) return false;
        return this.evalBinaryOp(expr.op, lv, rv, out);
      }
      case NodeKind.Ternary: {
        let cond = new CtVal();
        if (!this.evalExpr(expr.left, localsHead, cond) || cond.kind != VAL_BOOL) return false;
        if (cond.boolVal != 0) return this.evalExpr(expr.right, localsHead, out);
        return this.evalExpr(expr.extra, localsHead, out);
      }
      case NodeKind.Cast: {
        if (isPtrTypeNode(expr.typeNode)) return false;
        let inner = new CtVal();
        if (!this.evalExpr(expr.left, localsHead, inner)) return false;
        let spec = new TypeSpec();
        readTypeSpecFromNode(expr.typeNode, spec);
        if (spec.kind == SPEC_NONE) return false;
        if (!coerceValToSpec(inner, spec)) return false;
        out.copyFrom(inner);
        return true;
      }
      case NodeKind.ArrayLit: {
        let count = 0;
        let elem = expr.firstChild;
        while (elem != null) {
          count += 1;
          if (count > MAX_ARRAY_ELEMS) return false;
          elem = elem.next;
        }
        let arr = new CtArray(count);
        let idx = 0;
        let ev = new CtVal();
        elem = expr.firstChild;
        unsafe {
          while (elem != null) {
            if (!this.evalExpr(elem, localsHead, ev)) return false;
            if (ev.kind == VAL_INT) {
              arr.elemKinds[idx] = VAL_INT;
              arr.elemI64s[idx] = ev.i64Val;
              arr.elemUnsigned[idx] = ev.isUnsigned;
              arr.elemWidths[idx] = ev.bitWidth;
            } else if (ev.kind == VAL_FLOAT) {
              arr.elemKinds[idx] = VAL_FLOAT;
              arr.elemF64s[idx] = ev.f64Val;
            } else if (ev.kind == VAL_BOOL) {
              arr.elemKinds[idx] = VAL_BOOL;
              arr.elemI64s[idx] = 1 as i64 if ev.boolVal != 0 else 0 as i64;
            } else {
              return false;
            }
            idx += 1;
            elem = elem.next;
          }
        }
        out.setArray(arr);
        return true;
      }
      case NodeKind.Comp: {
        // List comprehension: `[expr for x in lo..hi]` / `[expr for x in lo..=hi]`.
        let rng = expr.right;
        if (rng == null || rng.kind != NodeKind.Range) return false;
        let loV = new CtVal();
        let hiV = new CtVal();
        if (!this.evalExpr(rng.left, localsHead, loV) || loV.kind != VAL_INT) return false;
        if (!this.evalExpr(rng.right, localsHead, hiV) || hiV.kind != VAL_INT) return false;
        let lo = loV.i64Val;
        let hi = hiV.i64Val;
        let endV = (hi + (1 as i64)) if rng.op != 0 else hi;
        if (endV < lo) endV = lo;
        let count64 = endV - lo;
        if (count64 > (MAX_ARRAY_ELEMS as i64)) return false;
        let arr = new CtArray(count64 as i32);
        let outIdx = 0;
        let iv = lo;
        let ev = new CtVal();
        let iterVal = new CtVal();
        let iterBind = new CtBinding(expr.namePtr, expr.nameLen, iterVal, 1, localsHead);
        unsafe {
          while (iv < endV) {
            if (!this.tick()) return false;
            iterVal.setInt(iv, 32, 0);
            let keep = true;
            if (expr.extra != null) {
              let fv = new CtVal();
              if (!this.evalExpr(expr.extra, iterBind, fv) || fv.kind != VAL_BOOL) return false;
              keep = fv.boolVal != 0;
            }
            if (keep) {
              if (!this.evalExpr(expr.left, iterBind, ev)) return false;
              if (ev.kind == VAL_INT) {
                arr.elemKinds[outIdx] = VAL_INT;
                arr.elemI64s[outIdx] = ev.i64Val;
                arr.elemUnsigned[outIdx] = ev.isUnsigned;
                arr.elemWidths[outIdx] = ev.bitWidth;
              } else if (ev.kind == VAL_FLOAT) {
                arr.elemKinds[outIdx] = VAL_FLOAT;
                arr.elemF64s[outIdx] = ev.f64Val;
              } else if (ev.kind == VAL_BOOL) {
                arr.elemKinds[outIdx] = VAL_BOOL;
                arr.elemI64s[outIdx] = 1 as i64 if ev.boolVal != 0 else 0 as i64;
              } else {
                return false;
              }
              outIdx += 1;
            }
            iv += (1 as i64);
          }
        }
        arr.len = outIdx;
        out.setArray(arr);
        return true;
      }
      case NodeKind.Index: {
        let baseV = new CtVal();
        let idxV = new CtVal();
        if (!this.evalExpr(expr.left, localsHead, baseV)) return false;
        if (!this.evalExpr(expr.right, localsHead, idxV) || idxV.kind != VAL_INT) return false;
        if (baseV.kind == VAL_ARRAY && baseV.arr != null) {
          let arr = baseV.arr;
          let idx = idxV.i64Val as i32;
          if (idxV.i64Val < (0 as i64) || idx < 0 || idx >= arr.len) return false;
          unsafe {
            let ek = arr.elemKinds[idx];
            if (ek == VAL_INT) {
              out.setInt(arr.elemI64s[idx], arr.elemWidths[idx], arr.elemUnsigned[idx]);
              return true;
            }
            if (ek == VAL_FLOAT) {
              out.setFloat(arr.elemF64s[idx], 64);
              return true;
            }
            if (ek == VAL_BOOL) {
              out.setBool(arr.elemI64s[idx] != (0 as i64));
              return true;
            }
          }
          return false;
        }
        if (baseV.kind == VAL_STR) {
          let idx = idxV.i64Val as i32;
          if (idxV.i64Val < (0 as i64) || idx < 0 || idx >= baseV.strLen) return false;
          unsafe {
            let ch = (baseV.strPtr as u8*)[idx] as i64;
            out.setInt(ch, 8, 1);
            return true;
          }
        }
        return false;
      }
      case NodeKind.Member: {
        if (!expr.hasName(String.fromCString("len" as usize))) return false;
        let baseV = new CtVal();
        if (!this.evalExpr(expr.left, localsHead, baseV)) return false;
        if (baseV.kind == VAL_ARRAY && baseV.arr != null) {
          out.setInt(baseV.arr.len as i64, 32, 0);
          return true;
        }
        if (baseV.kind == VAL_STR) {
          out.setInt(baseV.strLen as i64, 32, 0);
          return true;
        }
        return false;
      }
      case NodeKind.Assign: {
        return this.evalAssign(expr, localsHead, out);
      }
      case NodeKind.Call: {
        let callee = expr.left;
        if (callee == null || callee.kind != NodeKind.Ident) return false;
        let cName = callee.nameView();
        if (isTypeMetaQueryName(cName)) {
          let metaNode = evalTypeMetaQueryCall(expr);
          if (metaNode == null) return false;
          return this.evalExpr(metaNode, localsHead, out);
        }
        if (isPureStringBuiltinName(cName)) {
          return this.evalPureStringBuiltin(cName, expr.firstChild, localsHead, out);
        }
        let fnEntry = this.findFn(callee.namePtr, callee.nameLen);
        if (fnEntry == null || fnEntry.isPure == 0) return false;
        return this.evalCall(fnEntry, expr.firstChild, localsHead, out);
      }
      default:
        return false;
    }
  }

  private evalPureStringBuiltin(name: String, argsHead: AstNode?, localsHead: CtBinding?, out: CtVal): bool {
    let a0 = argsHead;
    let a1 = a0.next if a0 != null else null;
    let a2 = a1.next if a1 != null else null;
    if (name.equals(String.fromCString("strLen" as usize))) {
      if (a0 == null || a1 != null) return false;
      let sv = new CtVal();
      if (!this.evalExpr(a0, localsHead, sv) || sv.kind != VAL_STR) return false;
      out.setInt(sv.strLen as i64, 32, 0);
      return true;
    }
    if (name.equals(String.fromCString("strAt" as usize))) {
      if (a0 == null || a1 == null || a2 != null) return false;
      let sv = new CtVal();
      let iv = new CtVal();
      if (!this.evalExpr(a0, localsHead, sv) || sv.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, iv) || iv.kind != VAL_INT) return false;
      let idx = iv.i64Val as i32;
      if (idx < 0 || idx >= sv.strLen) return false;
      unsafe { out.setInt(((sv.strPtr as u8*)[idx]) as i64, 8, 1); }
      return true;
    }
    if (name.equals(String.fromCString("strSlice" as usize))) {
      if (a0 == null || a1 == null || a2 == null || a2.next != null) return false;
      let sv = new CtVal();
      let stV = new CtVal();
      let enV = new CtVal();
      if (!this.evalExpr(a0, localsHead, sv) || sv.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, stV) || stV.kind != VAL_INT) return false;
      if (!this.evalExpr(a2, localsHead, enV) || enV.kind != VAL_INT) return false;
      let lo = stV.i64Val as i32;
      let hi = enV.i64Val as i32;
      if (lo < 0) lo = 0;
      if (hi > sv.strLen) hi = sv.strLen;
      if (hi < lo) hi = lo;
      let subLen = hi - lo;
      let buf = alloc((subLen + 1) as usize);
      if (subLen > 0 && sv.strPtr != 0) copyBytes(buf, sv.strPtr + (lo as usize), subLen as usize);
      unsafe { (buf as u8*)[subLen] = 0 as u8; }
      out.setStr(buf, subLen);
      return true;
    }
    if (name.equals(String.fromCString("strEq" as usize))) {
      if (a0 == null || a1 == null || a2 != null) return false;
      let sA = new CtVal();
      let sB = new CtVal();
      if (!this.evalExpr(a0, localsHead, sA) || sA.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, sB) || sB.kind != VAL_STR) return false;
      out.setBool(sA.strLen == sB.strLen && bytesSliceEqual(sA.strPtr, sA.strLen, sB.strPtr, sB.strLen));
      return true;
    }
    if (name.equals(String.fromCString("strConcat" as usize))) {
      if (a0 == null || a1 == null || a2 != null) return false;
      let sA = new CtVal();
      let sB = new CtVal();
      if (!this.evalExpr(a0, localsHead, sA) || sA.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, sB) || sB.kind != VAL_STR) return false;
      let joined = ctConcatBytes(sA.strPtr, sA.strLen, sB.strPtr, sB.strLen);
      out.setStr(joined, sA.strLen + sB.strLen);
      return true;
    }
    if (name.equals(String.fromCString("strFind" as usize))) {
      if (a0 == null || a1 == null || a2 != null) return false;
      let sv = new CtVal();
      let chV = new CtVal();
      if (!this.evalExpr(a0, localsHead, sv) || sv.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, chV)) return false;
      let target = 0;
      if (chV.kind == VAL_INT) target = chV.i64Val as i32;
      else if (chV.kind == VAL_STR && chV.strLen > 0) unsafe { target = ((chV.strPtr as u8*)[0]) as i32; }
      else return false;
      out.setInt(ctStrFindByte(sv.strPtr, sv.strLen, target) as i64, 32, 0);
      return true;
    }
    if (name.equals(String.fromCString("strSplitCount" as usize))) {
      if (a0 == null || a1 == null || a2 != null) return false;
      let sv = new CtVal();
      let dv = new CtVal();
      if (!this.evalExpr(a0, localsHead, sv) || sv.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, dv)) return false;
      let delim = 0;
      if (dv.kind == VAL_INT) delim = dv.i64Val as i32;
      else if (dv.kind == VAL_STR && dv.strLen > 0) unsafe { delim = ((dv.strPtr as u8*)[0]) as i32; }
      else return false;
      out.setInt(ctStrSplitCount(sv.strPtr, sv.strLen, delim) as i64, 32, 0);
      return true;
    }
    if (name.equals(String.fromCString("strSplitAt" as usize))) {
      if (a0 == null || a1 == null || a2 == null || a2.next != null) return false;
      let sv = new CtVal();
      let dv = new CtVal();
      let iv = new CtVal();
      if (!this.evalExpr(a0, localsHead, sv) || sv.kind != VAL_STR) return false;
      if (!this.evalExpr(a1, localsHead, dv)) return false;
      if (!this.evalExpr(a2, localsHead, iv) || iv.kind != VAL_INT) return false;
      let delim = 0;
      if (dv.kind == VAL_INT) delim = dv.i64Val as i32;
      else if (dv.kind == VAL_STR && dv.strLen > 0) unsafe { delim = ((dv.strPtr as u8*)[0]) as i32; }
      else return false;
      let outPtrBuf: usize* = 0 as usize*;
      let outLenBuf: i32* = 0 as i32*;
      unsafe {
        outPtrBuf = alloc(8) as usize*;
        outLenBuf = alloc(4) as i32*;
      }
      if (!ctStrSplitAt(sv.strPtr, sv.strLen, delim, iv.i64Val as i32, outPtrBuf, outLenBuf)) return false;
      unsafe { out.setStr(outPtrBuf[0], outLenBuf[0]); }
      return true;
    }
    if (name.equals(String.fromCString("intToStr" as usize))) {
      if (a0 == null || a1 != null) return false;
      let iv = new CtVal();
      if (!this.evalExpr(a0, localsHead, iv) || iv.kind != VAL_INT) return false;
      let buf = new ByteBuffer(24);
      writeDecimalI64Buf(buf, iv.i64Val);
      let v = buf.toView();
      let len = v.len as i32;
      let raw = alloc((len + 1) as usize);
      if (len > 0) copyBytes(raw, v.data as usize, len as usize);
      unsafe { (raw as u8*)[len] = 0 as u8; }
      out.setStr(raw, len);
      return true;
    }
    return false;
  }

  private evalAssign(expr: AstNode, localsHead: CtBinding?, out: CtVal): bool {
    let lhs = expr.left;
    if (lhs == null) return false;
    let binOp = 0 if expr.op == TK_EQ else this.assignOpToBinOp(expr.op);
    if (expr.op != TK_EQ && binOp == 0) return false;

    let rhsV = new CtVal();
    if (!this.evalExpr(expr.right, localsHead, rhsV)) return false;

    if (lhs.kind == NodeKind.Ident) {
      let loc = this.findBinding(localsHead, lhs.namePtr, lhs.nameLen);
      if (loc == null || loc.isConst != 0) return false;
      if (expr.op == TK_EQ) {
        let targetSpec = new TypeSpec();
        if (loc.val.kind == VAL_INT) {
          targetSpec.kind = SPEC_INT;
          targetSpec.bitWidth = loc.val.bitWidth;
          targetSpec.isUnsigned = loc.val.isUnsigned;
          if (!coerceValToSpec(rhsV, targetSpec)) return false;
        } else if (loc.val.kind == VAL_FLOAT) {
          targetSpec.kind = SPEC_FLOAT;
          targetSpec.bitWidth = loc.val.bitWidth;
          if (!coerceValToSpec(rhsV, targetSpec)) return false;
        }
        loc.val.copyFrom(rhsV);
        out.copyFrom(rhsV);
        return true;
      }
      let combined = new CtVal();
      if (!this.evalBinaryOp(binOp, loc.val, rhsV, combined)) return false;
      if (loc.val.kind == VAL_INT && combined.kind == VAL_INT) {
        combined.bitWidth = loc.val.bitWidth;
        combined.isUnsigned = loc.val.isUnsigned;
        combined.i64Val = applyIntWidth(combined.i64Val, loc.val.bitWidth, loc.val.isUnsigned);
      }
      loc.val.copyFrom(combined);
      out.copyFrom(combined);
      return true;
    }

    if (lhs.kind == NodeKind.Index) {
      let baseNode = lhs.left;
      if (baseNode == null || baseNode.kind != NodeKind.Ident) return false;
      let loc = this.findBinding(localsHead, baseNode.namePtr, baseNode.nameLen);
      if (loc == null || loc.val.kind != VAL_ARRAY || loc.val.arr == null) return false;
      let idxV = new CtVal();
      if (!this.evalExpr(lhs.right, localsHead, idxV) || idxV.kind != VAL_INT) return false;
      let arr = loc.val.arr!;
      let idx = idxV.i64Val as i32;
      if (idxV.i64Val < (0 as i64) || idx < 0 || idx >= arr.len) return false;

      let finalV = new CtVal();
      if (expr.op == TK_EQ) {
        finalV.copyFrom(rhsV);
      } else {
        let curElem = new CtVal();
        unsafe {
          let ek = arr.elemKinds[idx];
          if (ek == VAL_INT) curElem.setInt(arr.elemI64s[idx], arr.elemWidths[idx], arr.elemUnsigned[idx]);
          else if (ek == VAL_FLOAT) curElem.setFloat(arr.elemF64s[idx], 64);
          else if (ek == VAL_BOOL) curElem.setBool(arr.elemI64s[idx] != (0 as i64));
          else return false;
        }
        if (!this.evalBinaryOp(binOp, curElem, rhsV, finalV)) return false;
      }

      unsafe {
        if (finalV.kind == VAL_INT) {
          arr.elemKinds[idx] = VAL_INT;
          arr.elemI64s[idx] = finalV.i64Val;
          arr.elemUnsigned[idx] = finalV.isUnsigned;
          arr.elemWidths[idx] = finalV.bitWidth;
        } else if (finalV.kind == VAL_FLOAT) {
          arr.elemKinds[idx] = VAL_FLOAT;
          arr.elemF64s[idx] = finalV.f64Val;
        } else if (finalV.kind == VAL_BOOL) {
          arr.elemKinds[idx] = VAL_BOOL;
          arr.elemI64s[idx] = 1 as i64 if finalV.boolVal != 0 else 0 as i64;
        } else {
          return false;
        }
      }
      out.copyFrom(finalV);
      return true;
    }

    return false;
  }

  private evalCall(fnEntry: CtFnEntry, argsHead: AstNode?, callerLocals: CtBinding?, out: CtVal): bool {
    if (this.callDepth >= MAX_CALL_DEPTH) {
      this.flow = FLOW_ERROR;
      return false;
    }
    let fnNode = fnEntry.fnNode;
    let body = fnNode.fnBody();
    if (body == null) return false;

    let calleeLocals: CtBinding? = null;
    let param = fnNode.firstChild;
    let arg = argsHead;
    while (param != null) {
      if (param.kind == NodeKind.Param) {
        if (arg == null) return false;
        let av = new CtVal();
        if (!this.evalExpr(arg, callerLocals, av)) return false;
        let pSpec = new TypeSpec();
        readTypeSpecFromNode(param.typeNode, pSpec);
        if (pSpec.kind != SPEC_NONE && !coerceValToSpec(av, pSpec)) return false;
        calleeLocals = new CtBinding(param.namePtr, param.nameLen, av, 0, calleeLocals);
        arg = arg.next;
      }
      param = param.next;
    }
    if (arg != null) return false;

    this.callDepth += 1;
    let savedFlow = this.flow;
    let savedRet = new CtVal();
    savedRet.copyFrom(this.retVal);
    this.flow = FLOW_NONE;
    this.retVal.clear();

    this.execStmt(body, calleeLocals);

    let resFlow = this.flow;
    let resVal = new CtVal();
    resVal.copyFrom(this.retVal);
    this.flow = savedFlow;
    this.retVal.copyFrom(savedRet);
    this.callDepth -= 1;

    if (resFlow == FLOW_ERROR) {
      this.flow = FLOW_ERROR;
      return false;
    }
    if (resFlow == FLOW_RETURN) {
      let rSpec = new TypeSpec();
      readTypeSpecFromNode(fnNode.fnRetType(), rSpec);
      if (rSpec.kind != SPEC_NONE && !coerceValToSpec(resVal, rSpec)) return false;
      out.copyFrom(resVal);
      return true;
    }
    return false;
  }

  private execBlock(blk: AstNode, localsHead: CtBinding?): void {
    let curLocals = localsHead;
    let ch = blk.firstChild;
    while (ch != null) {
      if (this.flow != FLOW_NONE) break;
      if (ch.kind == NodeKind.Let) {
        let lv = new CtVal();
        if (!this.evalExpr(ch.right, curLocals, lv)) {
          this.flow = FLOW_ERROR;
          break;
        }
        let spec = new TypeSpec();
        readTypeSpecFromNode(ch.typeNode, spec);
        if (spec.kind != SPEC_NONE && !coerceValToSpec(lv, spec)) {
          this.flow = FLOW_ERROR;
          break;
        }
        if (lv.kind == VAL_ARRAY && lv.arr != null && ch.typeNode != null) {
          let elemSpec = new TypeSpec();
          readTypeSpecFromNode(arrayElemTypeNode(ch.typeNode), elemSpec);
          if (elemSpec.kind == SPEC_INT) {
            let a = lv.arr!;
            let k = 0;
            unsafe {
              while (k < a.len) {
                if (a.elemKinds[k] == VAL_INT) {
                  a.elemWidths[k] = elemSpec.bitWidth;
                  a.elemUnsigned[k] = elemSpec.isUnsigned;
                  a.elemI64s[k] = applyIntWidth(a.elemI64s[k], elemSpec.bitWidth, elemSpec.isUnsigned);
                }
                k += 1;
              }
            }
          }
        }
        curLocals = new CtBinding(ch.namePtr, ch.nameLen, lv, 1 if ch.intVal == 1 else 0, curLocals);
      } else {
        this.execStmt(ch, curLocals);
      }
      ch = ch.next;
    }
  }

  private execStmt(stmt: AstNode?, localsHead: CtBinding?): void {
    if (stmt == null || this.flow != FLOW_NONE) return;
    if (!this.tick()) return;
    switch (stmt.kind) {
      case NodeKind.Block: {
        this.execBlock(stmt, localsHead);
        break;
      }
      case NodeKind.Return: {
        if (stmt.left == null) {
          this.retVal.clear();
          this.flow = FLOW_RETURN;
          break;
        }
        let rv = new CtVal();
        if (!this.evalExpr(stmt.left, localsHead, rv)) {
          this.flow = FLOW_ERROR;
          break;
        }
        this.retVal.copyFrom(rv);
        this.flow = FLOW_RETURN;
        break;
      }
      case NodeKind.ExprStmt: {
        let tmp = new CtVal();
        if (!this.evalExpr(stmt.left, localsHead, tmp)) {
          this.flow = FLOW_ERROR;
        }
        break;
      }
      case NodeKind.Assign: {
        let tmpA = new CtVal();
        if (!this.evalAssign(stmt, localsHead, tmpA)) {
          this.flow = FLOW_ERROR;
        }
        break;
      }
      case NodeKind.If: {
        let cond = new CtVal();
        if (!this.evalExpr(stmt.ifCond(), localsHead, cond) || cond.kind != VAL_BOOL) {
          this.flow = FLOW_ERROR;
          break;
        }
        if (cond.boolVal != 0) {
          this.execStmt(stmt.ifThen(), localsHead);
        } else if (stmt.ifElse() != null) {
          this.execStmt(stmt.ifElse(), localsHead);
        }
        break;
      }
      case NodeKind.While: {
        while (this.flow == FLOW_NONE) {
          if (!this.tick()) break;
          let cond = new CtVal();
          if (!this.evalExpr(stmt.left, localsHead, cond) || cond.kind != VAL_BOOL) {
            this.flow = FLOW_ERROR;
            break;
          }
          if (cond.boolVal == 0) break;
          this.execStmt(stmt.right, localsHead);
          if (this.flow == FLOW_BREAK) {
            this.flow = FLOW_NONE;
            break;
          }
          if (this.flow == FLOW_CONTINUE) {
            this.flow = FLOW_NONE;
          }
        }
        break;
      }
      case NodeKind.For: {
        let curLocals = localsHead;
        let fInit = stmt.forInit();
        if (fInit != null) {
          if (fInit.kind == NodeKind.Let) {
            let lv = new CtVal();
            if (!this.evalExpr(fInit.right, curLocals, lv)) {
              this.flow = FLOW_ERROR;
              break;
            }
            let spec = new TypeSpec();
            readTypeSpecFromNode(fInit.typeNode, spec);
            if (spec.kind != SPEC_NONE && !coerceValToSpec(lv, spec)) {
              this.flow = FLOW_ERROR;
              break;
            }
            curLocals = new CtBinding(fInit.namePtr, fInit.nameLen, lv, 0, curLocals);
          } else {
            this.execStmt(fInit, curLocals);
            if (this.flow != FLOW_NONE) break;
          }
        }
        while (this.flow == FLOW_NONE) {
          if (!this.tick()) break;
          let fCond = stmt.forCond();
          if (fCond != null) {
            let cv = new CtVal();
            if (!this.evalExpr(fCond, curLocals, cv) || cv.kind != VAL_BOOL) {
              this.flow = FLOW_ERROR;
              break;
            }
            if (cv.boolVal == 0) break;
          }
          this.execStmt(stmt.forBody(), curLocals);
          if (this.flow == FLOW_BREAK) {
            this.flow = FLOW_NONE;
            break;
          }
          if (this.flow == FLOW_CONTINUE) {
            this.flow = FLOW_NONE;
          }
          if (this.flow == FLOW_NONE && stmt.forStep() != null) {
            let stepTmp = new CtVal();
            if (!this.evalExpr(stmt.forStep(), curLocals, stepTmp)) {
              this.flow = FLOW_ERROR;
              break;
            }
          }
        }
        break;
      }
      case NodeKind.ForIn: {
        let iterExpr = stmt.left;
        if (iterExpr == null) { this.flow = FLOW_ERROR; break; }
        if (iterExpr.kind == NodeKind.Range) {
          let loV = new CtVal();
          let hiV = new CtVal();
          if (!this.evalExpr(iterExpr.left, localsHead, loV) || loV.kind != VAL_INT) { this.flow = FLOW_ERROR; break; }
          if (!this.evalExpr(iterExpr.right, localsHead, hiV) || hiV.kind != VAL_INT) { this.flow = FLOW_ERROR; break; }
          let endV = (hiV.i64Val + (1 as i64)) if iterExpr.op != 0 else hiV.i64Val;
          let iv = loV.i64Val;
          let loopVal = new CtVal();
          let loopBind = new CtBinding(stmt.namePtr, stmt.nameLen, loopVal, 1, localsHead);
          while (iv < endV && this.flow == FLOW_NONE) {
            if (!this.tick()) break;
            loopVal.setInt(iv, 32, 0);
            this.execStmt(stmt.right, loopBind);
            if (this.flow == FLOW_BREAK) {
              this.flow = FLOW_NONE;
              break;
            }
            if (this.flow == FLOW_CONTINUE) {
              this.flow = FLOW_NONE;
            }
            iv += (1 as i64);
          }
          break;
        }
        let arrV = new CtVal();
        if (!this.evalExpr(iterExpr, localsHead, arrV) || arrV.kind != VAL_ARRAY || arrV.arr == null) {
          this.flow = FLOW_ERROR;
          break;
        }
        let arr = arrV.arr;
        let idx = 0;
        let loopVal = new CtVal();
        let loopBind = new CtBinding(stmt.namePtr, stmt.nameLen, loopVal, 1, localsHead);
        while (idx < arr.len && this.flow == FLOW_NONE) {
          if (!this.tick()) break;
          unsafe {
            let ek = arr.elemKinds[idx];
            if (ek == VAL_INT) loopVal.setInt(arr.elemI64s[idx], arr.elemWidths[idx], arr.elemUnsigned[idx]);
            else if (ek == VAL_FLOAT) loopVal.setFloat(arr.elemF64s[idx], 64);
            else if (ek == VAL_BOOL) loopVal.setBool(arr.elemI64s[idx] != (0 as i64));
            else { this.flow = FLOW_ERROR; break; }
          }
          this.execStmt(stmt.right, loopBind);
          if (this.flow == FLOW_BREAK) {
            this.flow = FLOW_NONE;
            break;
          }
          if (this.flow == FLOW_CONTINUE) {
            this.flow = FLOW_NONE;
          }
          idx += 1;
        }
        break;
      }
      case NodeKind.Break: {
        this.flow = FLOW_BREAK;
        break;
      }
      case NodeKind.Continue: {
        this.flow = FLOW_CONTINUE;
        break;
      }
      default: {
        this.flow = FLOW_ERROR;
        break;
      }
    }
  }

  public tryEvalExpr(expr: AstNode?, localsHead: CtBinding?, expectedTy: AstNode?): AstNode? {
    if (expr == null) return null;
    this.steps = 0;
    this.callDepth = 0;
    this.flow = FLOW_NONE;
    this.retVal.clear();
    let out = new CtVal();
    if (!this.evalExpr(expr, localsHead, out) || this.flow != FLOW_NONE) {
      return null;
    }
    if (expectedTy != null) {
      let spec = new TypeSpec();
      readTypeSpecFromNode(expectedTy, spec);
      if (spec.kind != SPEC_NONE) {
        if (!coerceValToSpec(out, spec)) return null;
      } else if (out.kind == VAL_ARRAY && out.arr != null) {
        let elemSpec = new TypeSpec();
        readTypeSpecFromNode(arrayElemTypeNode(expectedTy), elemSpec);
        if (elemSpec.kind == SPEC_INT) {
          let a = out.arr!;
          let i = 0;
          unsafe {
            while (i < a.len) {
              if (a.elemKinds[i] == VAL_INT) {
                a.elemWidths[i] = elemSpec.bitWidth;
                a.elemUnsigned[i] = elemSpec.isUnsigned;
                a.elemI64s[i] = applyIntWidth(a.elemI64s[i], elemSpec.bitWidth, elemSpec.isUnsigned);
              }
              i += 1;
            }
          }
        }
      }
    }
    return materializeVal(out, expr.line, expr.col);
  }

  private collectExistingConstGlobals(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.GlobalLet && d.intVal == 1 && d.right != null && d.nameLen > 0 && isSimpleConstLiteral(d.right)) {
        if (this.findConstGlobal(d.namePtr, d.nameLen) == null) {
          let litVal = new CtVal();
          this.steps = 0;
          this.flow = FLOW_NONE;
          if (this.evalExpr(d.right, null, litVal) && this.flow == FLOW_NONE) {
            let gSpec = new TypeSpec();
            readTypeSpecFromNode(d.typeNode, gSpec);
            if (gSpec.kind != SPEC_NONE) coerceValToSpec(litVal, gSpec);
            this.addConstGlobal(d.namePtr, d.nameLen, litVal);
          }
        }
      }
      cur = d.next;
    }
  }

  private evalConstGlobalsPass(): void {
    let pass = 0;
    while (pass < MAX_CONST_PASSES) {
      let changed = false;
      let cur = this.prog.firstChild;
      while (cur != null) {
        let d = cur;
        if (d.kind == NodeKind.GlobalLet && d.intVal == 1 && d.right != null && d.nameLen > 0) {
          let rhs = d.right;
          if (isSimpleConstLiteral(rhs)) {
            if (this.findConstGlobal(d.namePtr, d.nameLen) == null) {
              let litVal = new CtVal();
              this.steps = 0;
              this.flow = FLOW_NONE;
              if (this.evalExpr(rhs, null, litVal) && this.flow == FLOW_NONE) {
                let gSpec = new TypeSpec();
                readTypeSpecFromNode(d.typeNode, gSpec);
                if (gSpec.kind != SPEC_NONE) coerceValToSpec(litVal, gSpec);
                this.addConstGlobal(d.namePtr, d.nameLen, litVal);
              }
            }
          } else {
            let folded = this.tryEvalExpr(rhs, null, d.typeNode);
            if (folded != null) {
              d.right = folded;
              let savedVal = new CtVal();
              this.steps = 0;
              this.flow = FLOW_NONE;
              if (this.evalExpr(folded, null, savedVal) && this.flow == FLOW_NONE) {
                let gSpec2 = new TypeSpec();
                readTypeSpecFromNode(d.typeNode, gSpec2);
                if (gSpec2.kind != SPEC_NONE) coerceValToSpec(savedVal, gSpec2);
                this.addConstGlobal(d.namePtr, d.nameLen, savedVal);
              }
              changed = true;
            }
          }
        }
        cur = d.next;
      }
      if (!changed) break;
      pass += 1;
    }
  }

  private evalLocalConstsInNode(node: AstNode?, constLocals: CtBinding?, depth: i32): void {
    if (node == null || depth > MAX_AST_VISIT_DEPTH) return;
    switch (node.kind) {
      case NodeKind.Block: {
        let curLocals = constLocals;
        let ch = node.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.Let && ch.intVal == 1 && ch.right != null) {
            let rhs = ch.right;
            if (!isSimpleConstLiteral(rhs)) {
              let folded = this.tryEvalExpr(rhs, curLocals, ch.typeNode);
              if (folded != null) {
                ch.right = folded;
                rhs = folded;
              }
            }
            if (isSimpleConstLiteral(rhs) && ch.nameLen > 0) {
              let lv = new CtVal();
              this.steps = 0;
              this.flow = FLOW_NONE;
              if (this.evalExpr(rhs, curLocals, lv) && this.flow == FLOW_NONE) {
                let spec = new TypeSpec();
                readTypeSpecFromNode(ch.typeNode, spec);
                if (spec.kind != SPEC_NONE) coerceValToSpec(lv, spec);
                curLocals = new CtBinding(ch.namePtr, ch.nameLen, lv, 1, curLocals);
              }
            }
          } else {
            this.evalLocalConstsInNode(ch, curLocals, depth + 1);
          }
          ch = ch.next;
        }
        break;
      }
      case NodeKind.TypeNamed: {
        // Fold pure const-generic type argument expressions (never fold bare Ident type names).
        let arg = node.firstChild;
        let prev: AstNode? = null;
        while (arg != null) {
          let ak = arg.kind;
          if (ak == NodeKind.Binary || ak == NodeKind.Unary || ak == NodeKind.Ternary || ak == NodeKind.Call) {
            let folded = this.tryEvalExpr(arg, constLocals, null);
            if (folded != null && (folded.kind == NodeKind.Int || folded.kind == NodeKind.Bool)) {
              folded.next = arg.next;
              if (prev == null) node.firstChild = folded;
              else prev.next = folded;
              arg = folded;
            }
          }
          prev = arg;
          arg = arg.next;
        }
        break;
      }
      case NodeKind.If: {
        this.evalLocalConstsInNode(node.ifCond(), constLocals, depth + 1);
        this.evalLocalConstsInNode(node.ifThen(), constLocals, depth + 1);
        this.evalLocalConstsInNode(node.ifElse(), constLocals, depth + 1);
        break;
      }
      case NodeKind.While: {
        this.evalLocalConstsInNode(node.left, constLocals, depth + 1);
        this.evalLocalConstsInNode(node.right, constLocals, depth + 1);
        break;
      }
      case NodeKind.For: {
        this.evalLocalConstsInNode(node.forInit(), constLocals, depth + 1);
        this.evalLocalConstsInNode(node.forCond(), constLocals, depth + 1);
        this.evalLocalConstsInNode(node.forStep(), constLocals, depth + 1);
        this.evalLocalConstsInNode(node.forBody(), constLocals, depth + 1);
        break;
      }
      case NodeKind.ForIn: {
        this.evalLocalConstsInNode(node.left, constLocals, depth + 1);
        this.evalLocalConstsInNode(node.right, constLocals, depth + 1);
        break;
      }
      case NodeKind.Return: {
        this.evalLocalConstsInNode(node.left, constLocals, depth + 1);
        break;
      }
      case NodeKind.ExprStmt: {
        this.evalLocalConstsInNode(node.left, constLocals, depth + 1);
        break;
      }
      case NodeKind.Let: {
        this.evalLocalConstsInNode(node.typeNode, constLocals, depth + 1);
        this.evalLocalConstsInNode(node.right, constLocals, depth + 1);
        break;
      }
      case NodeKind.Call: {
        if (node.extra != null) {
          let ta: AstNode? = node.extra;
          let prevTa: AstNode? = null;
          while (ta != null) {
            let tk = ta.kind;
            if (tk == NodeKind.Binary || tk == NodeKind.Unary || tk == NodeKind.Ternary || tk == NodeKind.Call) {
              let folded = this.tryEvalExpr(ta, constLocals, null);
              if (folded != null && (folded.kind == NodeKind.Int || folded.kind == NodeKind.Bool)) {
                folded.next = ta.next;
                if (prevTa == null) node.extra = folded;
                else prevTa.next = folded;
                ta = folded;
              }
            }
            prevTa = ta;
            ta = ta.next;
          }
        }
        this.evalLocalConstsInNode(node.left, constLocals, depth + 1);
        let arg = node.firstChild;
        while (arg != null) {
          this.evalLocalConstsInNode(arg, constLocals, depth + 1);
          arg = arg.next;
        }
        break;
      }
      default:
        break;
    }
  }

  public prepareReadOnly(): void {
    this.collectDecls();
    this.computePurity();
    this.collectExistingConstGlobals();
  }

  public run(): void {
    this.collectDecls();
    this.computePurity();
    this.evalConstGlobalsPass();
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_DECLARE) == 0 && cur.fnBody() != null) {
        this.evalLocalConstsInNode(cur.fnBody(), null, 0);
      }
      cur = cur.next;
    }
  }
}

export function comptimeEvalProgram(prog: AstNode): void {
  let ev = new ComptimeEvaluator(prog);
  ev.run();
}

export function evalConstExprNode(prog: AstNode, expr: AstNode?): AstNode? {
  if (expr == null) return null;
  if (isSimpleConstLiteral(expr)) return expr;
  let ev = new ComptimeEvaluator(prog);
  ev.prepareReadOnly();
  return ev.tryEvalExpr(expr, null, null);
}
