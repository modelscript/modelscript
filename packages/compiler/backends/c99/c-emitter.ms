import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_read_file,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_CONTINUE,
  NK_DEFER,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_PARAM,
  NK_PROGRAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import {
  CheckContext,
  checkProgram,
  FieldInfo,
  FnInfo,
  isPtrType,
  NewtypeInfo,
  ptrElemType,
  StructInfo,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_NEWTYPE_BASE,
  TY_NEWTYPE_LIMIT,
  TY_PTR_F32,
  TY_PTR_F64,
  TY_PTR_I64,
  TY_PTR_TAG,
  TY_PTR_U8,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
} from "../../stage0/checker";
import { elaborateProgram } from "../../stage0/elaborate";
import { macroExpandProgram } from "../../src/passes/macro-expand";
import { insertSafeBoundsChecksProgram, verifyOwnershipProgramMode } from "../../src/passes/ownership";
import { loadEntryProgramGlr } from "../../src/loader";
import { constFoldProgram } from "../../src/passes/const-fold";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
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
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
  tokenize,
} from "../../stage0/lexer";
import { Buf, bufByte, bufBytes, bufI32, bufNew, bufStr } from "../../src/buf";

function newCBuf(cap: i32): usize { return bufNew(cap); }
function cByte(bPtr: usize, ch: i32): void { bufByte(bPtr, ch); }
function cBytes(bPtr: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  bufBytes(bPtr, ptr as ptr<u8>, len);
}
function cLit(bPtr: usize, s: usize): void { bufStr(bPtr, s as ptr<u8>); }
function cInt(bPtr: usize, val: i32): void { bufI32(bPtr, val); }

function cI64(bPtr: usize, val: i64): void {
  if (val == ((-9223372036854775807 as i64) - (1 as i64))) {
    cLit(bPtr, "(-9223372036854775807LL - 1LL)");
    return;
  }
  let n: i64 = val;
  if (n < (0 as i64)) {
    cByte(bPtr, 45);
    n = -n;
  }
  if (n == (0 as i64)) {
    cLit(bPtr, "0LL");
    return;
  }
  let tmp: ptr<u8> = alloc(24) as ptr<u8>;
  let k: i32 = 0;
  while (n > (0 as i64)) {
    tmp[k] = (48 + ((n % (10 as i64)) as i32)) as u8;
    k += 1;
    n = n / (10 as i64);
  }
  while (k > 0) {
    k -= 1;
    cByte(bPtr, tmp[k] as i32);
  }
  cLit(bPtr, "LL");
}

function cStrEscaped(bPtr: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  let i: i32 = 0;
  while (i < len) {
    let ch: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (ch == 10) {
      cByte(bPtr, 92);
      cByte(bPtr, 110);
      i += 1;
    } else if (ch == 13) {
      cByte(bPtr, 92);
      cByte(bPtr, 114);
      i += 1;
    } else if (ch == 9) {
      cByte(bPtr, 92);
      cByte(bPtr, 116);
      i += 1;
    } else if (ch == 92) {
      if (i + 1 < len) {
        let nxt: i32 = load<u8>(ptr + ((i + 1) as usize)) as i32;
        if (nxt == 10 || nxt == 13) {
          cByte(bPtr, 92);
          cByte(bPtr, 92);
          i += 1;
        } else {
          cByte(bPtr, 92);
          cByte(bPtr, nxt);
          i += 2;
        }
      } else {
        cByte(bPtr, 92);
        cByte(bPtr, 92);
        i += 1;
      }
    } else if (ch == 34) {
      cByte(bPtr, 92);
      cByte(bPtr, 34);
      i += 1;
    } else if (ch < 32 || ch == 127) {
      cByte(bPtr, 92);
      cByte(bPtr, 48 + ((ch >> 6) & 7));
      cByte(bPtr, 48 + ((ch >> 3) & 7));
      cByte(bPtr, 48 + (ch & 7));
      i += 1;
    } else {
      cByte(bPtr, ch);
      i += 1;
    }
  }
}

function cHex32(bPtr: usize, val: u32): void {
  cLit(bPtr, "0x");
  let shift: i32 = 28;
  while (shift >= 0) {
    let nib: i32 = ((val >> shift) & 15) as i32;
    cByte(bPtr, nib < 10 ? (48 + nib) : (87 + nib));
    shift -= 4;
  }
  cByte(bPtr, 117); // 'u'
}

function cF64(bPtr: usize, val: f64): void {
  let scratch: usize = alloc(8);
  store<f64>(scratch, val);
  let lo: u32 = load<u32>(scratch);
  let hi: u32 = load<u32>(scratch + 4);
  let sign: u32 = (hi >> (31 as u32)) & (1 as u32);
  let expBits: i32 = ((hi >> (20 as u32)) & (0x7FF as u32)) as i32;
  let hiMant: u32 = hi & (0xFFFFF as u32);
  if (expBits == 0x7FF) {
    if (hiMant != 0 || lo != 0) {
      cLit(bPtr, "(0.0/0.0)");
      return;
    }
    cLit(bPtr, sign != 0 ? "(-(__builtin_inf()))" : "(__builtin_inf())");
    return;
  }
  if (expBits == 0 && hiMant == 0 && lo == 0) {
    cLit(bPtr, sign != 0 ? "-0.0" : "0.0");
    return;
  }
  if (sign != 0) cByte(bPtr, 45);
  cLit(bPtr, expBits == 0 ? "0x0." : "0x1.");
  let sh: i32 = 16;
  while (sh >= 0) {
    let nib: i32 = ((hiMant >> (sh as u32)) & (15 as u32)) as i32;
    cByte(bPtr, nib < 10 ? (48 + nib) : (87 + nib));
    sh -= 4;
  }
  sh = 28;
  while (sh >= 0) {
    let nib: i32 = ((lo >> (sh as u32)) & (15 as u32)) as i32;
    cByte(bPtr, nib < 10 ? (48 + nib) : (87 + nib));
    sh -= 4;
  }
  cByte(bPtr, 112); // 'p'
  cInt(bPtr, expBits == 0 ? -1022 : (expBits - 1023));
}

let gCtxPtr: usize = 0;
let gCurFnRetType: i32 = TY_VOID;

struct CDeferEntry {
  stmtPtr: usize;
  blockDepth: i32;
  isErrDefer: i32;
  next: usize;
}

let gDeferHead: usize = 0;
let gBlockDepth: i32 = 0;
let gLoopDepth: i32 = 0;
let gRetTmpId: i32 = 0;

struct SavedSizeof {
  callPtr: usize;
  leftPtr: usize;
  argPtr: usize;
  next: usize;
}

let gSavedSizeofHead: usize = 0;

function collectSizeofInNode(ptr: usize, depth: i32): void {
  if (ptr == 0 || depth > 512) return;
  let n: AstNode = changetype<AstNode>(ptr);
  let k: i32 = n.kind;
  if (k == NK_TYPE_NAMED || k == NK_LABEL || k == NK_NEWTYPE || k == NK_PARAM) return;
  if (k == NK_CALL && n.left != 0 && n.firstChild != 0) {
    let cal: AstNode = changetype<AstNode>(n.left);
    if (cal.kind == NK_IDENT && cal.nameLen == 6 && sliceEq(cal.namePtr, 6, "sizeof" as usize, 6)) {
      let sp: usize = alloc(sizeof(SavedSizeof));
      let s: SavedSizeof = changetype<SavedSizeof>(sp);
      s.callPtr = ptr;
      s.leftPtr = n.left;
      s.argPtr = n.firstChild;
      s.next = gSavedSizeofHead;
      gSavedSizeofHead = sp;
    }
  }
  collectSizeofInNode(n.left, depth + 1);
  collectSizeofInNode(n.right, depth + 1);
  if (k != NK_JUMP) collectSizeofInNode(n.extra, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    collectSizeofInNode(ch, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
}

function collectSizeofInProgram(progPtr: usize): void {
  gSavedSizeofHead = 0;
  if (progPtr == 0) return;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      collectSizeofInNode(d.right, 0);
    } else if (d.kind == NK_GLOBAL_LET) {
      collectSizeofInNode(d.right, 0);
    } else if (d.kind == NK_RECORD_LIT || d.kind == NK_ARRAY_LIT || d.kind == NK_STRUCT || d.kind == NK_CLASS || d.kind == NK_ENTITY || d.kind == NK_METACLASS) {
      collectSizeofInNode(cur, 0);
    }
    cur = d.next;
  }
}

function restoreSizeofNodes(): void {
  let cur: usize = gSavedSizeofHead;
  while (cur != 0) {
    let s: SavedSizeof = changetype<SavedSizeof>(cur);
    let cNode: AstNode = changetype<AstNode>(s.callPtr);
    cNode.kind = NK_CALL;
    cNode.resolvedIdx = -99;
    cNode.left = s.leftPtr;
    cNode.firstChild = s.argPtr;
    cNode.resolvedType = TY_I32;
    cur = s.next;
  }
}

function findStructByIdC(id: i32): usize {
  if (gCtxPtr == 0) return 0;
  let cur: usize = changetype<CheckContext>(gCtxPtr).firstStruct;
  while (cur != 0) {
    let st: StructInfo = changetype<StructInfo>(cur);
    if (st.id == id) return cur;
    cur = st.next;
  }
  return 0;
}

function findStructByNameC(namePtr: usize, nameLen: i32): usize {
  if (gCtxPtr == 0 || namePtr == 0 || nameLen <= 0) return 0;
  let cur: usize = changetype<CheckContext>(gCtxPtr).firstStruct;
  while (cur != 0) {
    let st: StructInfo = changetype<StructInfo>(cur);
    if (st.nameLen == nameLen && sliceEq(st.namePtr, st.nameLen, namePtr, nameLen)) return cur;
    cur = st.next;
  }
  return 0;
}

function findNewtypeByNameC(namePtr: usize, nameLen: i32): usize {
  if (gCtxPtr == 0 || namePtr == 0 || nameLen <= 0) return 0;
  let cur: usize = changetype<CheckContext>(gCtxPtr).firstNewtype;
  while (cur != 0) {
    let nt: NewtypeInfo = changetype<NewtypeInfo>(cur);
    if (nt.nameLen == nameLen && sliceEq(nt.namePtr, nt.nameLen, namePtr, nameLen)) return cur;
    cur = nt.next;
  }
  return 0;
}

function unwrapNewtypeC(ty: i32): i32 {
  if (gCtxPtr == 0) return ty;
  let curTy: i32 = ty;
  let depth: i32 = 0;
  while (curTy >= TY_NEWTYPE_BASE && curTy < TY_NEWTYPE_LIMIT && depth < 16) {
    let id: i32 = curTy - TY_NEWTYPE_BASE;
    let cur: usize = changetype<CheckContext>(gCtxPtr).firstNewtype;
    let found: i32 = 0;
    while (cur != 0) {
      let nt: NewtypeInfo = changetype<NewtypeInfo>(cur);
      if (nt.id == id) {
        found = nt.baseType > 0 ? nt.baseType : TY_I32;
        break;
      }
      cur = nt.next;
    }
    if (found == 0 || found == curTy) break;
    curTy = found;
    depth += 1;
  }
  return curTy;
}

function findFnByNameC(namePtr: usize, nameLen: i32): usize {
  if (gCtxPtr == 0 || namePtr == 0 || nameLen <= 0) return 0;
  let cur: usize = changetype<CheckContext>(gCtxPtr).firstFn;
  while (cur != 0) {
    let fnInfo: FnInfo = changetype<FnInfo>(cur);
    if (fnInfo.nameLen == nameLen && sliceEq(fnInfo.namePtr, fnInfo.nameLen, namePtr, nameLen)) return cur;
    cur = fnInfo.next;
  }
  return 0;
}

function cStructName(bPtr: usize, st: StructInfo): void {
  cLit(bPtr, "struct ");
  if (st.nameLen > 0) {
    cBytes(bPtr, st.namePtr, st.nameLen);
  } else {
    cLit(bPtr, "_anon_");
    cInt(bPtr, st.id);
  }
}

function isCStructPtrType(ty: i32): bool {
  return ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG && findStructByIdC(ty - TY_STRUCT_BASE) != 0;
}

function isCUintptrType(ty: i32): bool {
  if (ty == TY_USIZE || ty == TY_STR || (ty >= TY_PTR_U8 && ty <= TY_PTR_F64) || ty == TY_PTR_I64 || ty == TY_PTR_F32 || ty >= TY_PTR_TAG) {
    return true;
  }
  if (ty >= TY_STRUCT_BASE && findStructByIdC(ty - TY_STRUCT_BASE) == 0) return true;
  return false;
}

function isCFieldUintptrType(ty: i32): bool {
  return ty == TY_USIZE || ty == TY_STR || (ty >= TY_PTR_U8 && ty <= TY_PTR_F64) || ty == TY_PTR_I64 || ty == TY_PTR_F32 || ty >= TY_STRUCT_BASE || ty >= TY_PTR_TAG;
}

function cType(bPtr: usize, progPtr: usize, ty: i32): void {
  if (ty == TY_VOID) { cLit(bPtr, "void"); return; }
  if (ty == TY_I8) { cLit(bPtr, "int8_t"); return; }
  if (ty == TY_U8) { cLit(bPtr, "uint8_t"); return; }
  if (ty == TY_I16) { cLit(bPtr, "int16_t"); return; }
  if (ty == TY_U16) { cLit(bPtr, "uint16_t"); return; }
  if (ty == TY_U32) { cLit(bPtr, "uint32_t"); return; }
  if (ty == TY_I64) { cLit(bPtr, "int64_t"); return; }
  if (ty == TY_U64) { cLit(bPtr, "uint64_t"); return; }
  if (ty == TY_F32) { cLit(bPtr, "float"); return; }
  if (ty == TY_F64) { cLit(bPtr, "double"); return; }
  if (ty == TY_USIZE || ty == TY_STR || (ty >= TY_PTR_U8 && ty <= TY_PTR_F64) || ty == TY_PTR_I64 || ty == TY_PTR_F32 || ty >= TY_PTR_TAG) { cLit(bPtr, "uintptr_t"); return; }
  if (ty == TY_BOOL) { cLit(bPtr, "int32_t"); return; }
  if (ty >= TY_STRUCT_BASE) {
    let stPtr: usize = findStructByIdC(ty - TY_STRUCT_BASE);
    if (stPtr != 0) {
      cStructName(bPtr, changetype<StructInfo>(stPtr));
      cByte(bPtr, 42); // '*'
      return;
    }
    cLit(bPtr, "uintptr_t");
    return;
  }
  cLit(bPtr, "int32_t");
}

function cFieldType(bPtr: usize, progPtr: usize, ty: i32): void {
  if (isCFieldUintptrType(ty)) {
    cLit(bPtr, "uintptr_t");
    return;
  }
  cType(bPtr, progPtr, ty);
}

function cSizeofType(bPtr: usize, progPtr: usize, ty: i32): void {
  let uTy: i32 = unwrapNewtypeC(ty);
  if (isCStructPtrType(uTy)) {
    let stPtr: usize = findStructByIdC(uTy - TY_STRUCT_BASE);
    cStructName(bPtr, changetype<StructInfo>(stPtr));
    return;
  }
  if (isCFieldUintptrType(uTy)) {
    cLit(bPtr, "uintptr_t");
    return;
  }
  cType(bPtr, progPtr, uTy);
}

function emitCSizeof(bPtr: usize, progPtr: usize, argPtr: usize): void {
  if (argPtr == 0) {
    cLit(bPtr, "4");
    return;
  }
  let arg: AstNode = changetype<AstNode>(argPtr);
  cLit(bPtr, "((int32_t)sizeof(");
  if (arg.kind == NK_IDENT) {
    let stPtr: usize = findStructByNameC(arg.namePtr, arg.nameLen);
    if (stPtr != 0) {
      cStructName(bPtr, changetype<StructInfo>(stPtr));
      cLit(bPtr, "))");
      return;
    }
    let ntPtr: usize = findNewtypeByNameC(arg.namePtr, arg.nameLen);
    if (ntPtr != 0) {
      cSizeofType(bPtr, progPtr, changetype<NewtypeInfo>(ntPtr).baseType);
      cLit(bPtr, "))");
      return;
    }
    if ((arg.nameLen == 5 && sliceEq(arg.namePtr, 5, "usize" as usize, 5)) ||
        (arg.nameLen == 6 && sliceEq(arg.namePtr, 6, "string" as usize, 6))) {
      cLit(bPtr, "uintptr_t))");
      return;
    }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "f64" as usize, 3)) { cLit(bPtr, "double))"); return; }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "f32" as usize, 3)) { cLit(bPtr, "float))"); return; }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "i64" as usize, 3)) { cLit(bPtr, "int64_t))"); return; }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "u64" as usize, 3)) { cLit(bPtr, "uint64_t))"); return; }
    if ((arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "i32" as usize, 3)) ||
        (arg.nameLen == 4 && sliceEq(arg.namePtr, 4, "bool" as usize, 4))) { cLit(bPtr, "int32_t))"); return; }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "u32" as usize, 3)) { cLit(bPtr, "uint32_t))"); return; }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "i16" as usize, 3)) { cLit(bPtr, "int16_t))"); return; }
    if (arg.nameLen == 3 && sliceEq(arg.namePtr, 3, "u16" as usize, 3)) { cLit(bPtr, "uint16_t))"); return; }
    if (arg.nameLen == 2 && sliceEq(arg.namePtr, 2, "i8" as usize, 2)) { cLit(bPtr, "int8_t))"); return; }
    if (arg.nameLen == 2 && sliceEq(arg.namePtr, 2, "u8" as usize, 2)) { cLit(bPtr, "uint8_t))"); return; }
  }
  cSizeofType(bPtr, progPtr, arg.resolvedType);
  cLit(bPtr, "))");
}

function emitCastForCType(bPtr: usize, progPtr: usize, targetTy: i32, exprPtr: usize): void {
  if (isCStructPtrType(targetTy)) {
    cLit(bPtr, "((");
    cType(bPtr, progPtr, targetTy);
    cLit(bPtr, ")(uintptr_t)(");
    emitCExpr(bPtr, progPtr, exprPtr);
    cLit(bPtr, "))");
    return;
  }
  if (isCUintptrType(targetTy)) {
    cLit(bPtr, "((uintptr_t)(");
    emitCExpr(bPtr, progPtr, exprPtr);
    cLit(bPtr, "))");
    return;
  }
  emitCExpr(bPtr, progPtr, exprPtr);
}

function emitCastForCFieldType(bPtr: usize, progPtr: usize, fieldTy: i32, exprPtr: usize): void {
  if (isCFieldUintptrType(fieldTy)) {
    cLit(bPtr, "((uintptr_t)(");
    emitCExpr(bPtr, progPtr, exprPtr);
    cLit(bPtr, "))");
    return;
  }
  emitCExpr(bPtr, progPtr, exprPtr);
}

function emitCBlockArgs(bPtr: usize, progPtr: usize, argHead: usize, labelPtr: usize): void {
  if (argHead == 0 || labelPtr == 0) return;
  cLit(bPtr, "{ ");
  let argPtr: usize = argHead;
  let pPtr: usize = changetype<AstNode>(labelPtr).firstChild;
  let idx: i32 = 0;
  while (argPtr != 0 && pPtr != 0) {
    let pTy: i32 = changetype<AstNode>(pPtr).resolvedType;
    cType(bPtr, progPtr, pTy);
    cLit(bPtr, " _bp");
    cInt(bPtr, idx);
    cLit(bPtr, " = ");
    emitCastForCType(bPtr, progPtr, pTy, argPtr);
    cLit(bPtr, "; ");
    idx += 1;
    argPtr = changetype<AstNode>(argPtr).next;
    pPtr = changetype<AstNode>(pPtr).next;
  }
  pPtr = changetype<AstNode>(labelPtr).firstChild;
  let k2: i32 = 0;
  while (k2 < idx && pPtr != 0) {
    let pn: AstNode = changetype<AstNode>(pPtr);
    cBytes(bPtr, pn.namePtr, pn.nameLen);
    cLit(bPtr, " = _bp");
    cInt(bPtr, k2);
    cLit(bPtr, "; ");
    k2 += 1;
    pPtr = pn.next;
  }
  cLit(bPtr, "} ");
}

function isMainName(ptr: usize, len: i32): bool {
  return (
    len == 4 &&
    load<u8>(ptr) == 109 &&
    load<u8>(ptr + 1) == 97 &&
    load<u8>(ptr + 2) == 105 &&
    load<u8>(ptr + 3) == 110
  );
}

function atomicElemTypeC(node: AstNode, ptrArg: usize, valArg: usize): i32 {
  if (node.extra != 0) return changetype<AstNode>(node.extra).resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != 0) {
    let pTy: i32 = changetype<AstNode>(ptrArg).resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != 0) return changetype<AstNode>(valArg).resolvedType;
  return TY_I32;
}

function cAtomicSuffix(ty: i32): usize {
  if (ty == TY_I64) return "_i64";
  if (ty == TY_U32) return "_u32";
  if (isPtrType(ty)) return "_usize";
  return "_i32";
}

function emitCAtomicRmwVariant(bPtr: usize, cTy: usize, suffix: usize, fnName: usize, builtinName: usize): void {
  cLit(bPtr, "static inline ");
  cLit(bPtr, cTy);
  cLit(bPtr, " ");
  cLit(bPtr, fnName);
  cLit(bPtr, "_");
  cLit(bPtr, suffix);
  cLit(bPtr, "(uintptr_t p, ");
  cLit(bPtr, cTy);
  cLit(bPtr, " v, int32_t o) { (void)o; return ");
  cLit(bPtr, builtinName);
  cLit(bPtr, "((");
  cLit(bPtr, cTy);
  cLit(bPtr, "*)p, v, __ATOMIC_SEQ_CST); }\n");
}

function emitCAtomicRmwHelpers(bPtr: usize, fnName: usize, builtinName: usize): void {
  emitCAtomicRmwVariant(bPtr, "int32_t", "i32", fnName, builtinName);
  emitCAtomicRmwVariant(bPtr, "uint32_t", "u32", fnName, builtinName);
  emitCAtomicRmwVariant(bPtr, "int64_t", "i64", fnName, builtinName);
  emitCAtomicRmwVariant(bPtr, "uintptr_t", "usize", fnName, builtinName);
}

function emitCAtomicMinMaxVariant(bPtr: usize, cTy: usize, suffix: usize, fnName: usize, cmpOp: usize): void {
  cLit(bPtr, "static inline ");
  cLit(bPtr, cTy);
  cLit(bPtr, " ");
  cLit(bPtr, fnName);
  cLit(bPtr, "_");
  cLit(bPtr, suffix);
  cLit(bPtr, "(uintptr_t p, ");
  cLit(bPtr, cTy);
  cLit(bPtr, " v, int32_t o) { (void)o; ");
  cLit(bPtr, cTy);
  cLit(bPtr, " cur = __atomic_load_n((");
  cLit(bPtr, cTy);
  cLit(bPtr, "*)p, __ATOMIC_SEQ_CST); while (v ");
  cLit(bPtr, cmpOp);
  cLit(bPtr, " cur) { if (__atomic_compare_exchange_n((");
  cLit(bPtr, cTy);
  cLit(bPtr, "*)p, &cur, v, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) break; } return cur; }\n");
}

function emitCAtomicMinMaxHelpers(bPtr: usize, fnName: usize, cmpOp: usize): void {
  emitCAtomicMinMaxVariant(bPtr, "int32_t", "i32", fnName, cmpOp);
  emitCAtomicMinMaxVariant(bPtr, "uint32_t", "u32", fnName, cmpOp);
  emitCAtomicMinMaxVariant(bPtr, "int64_t", "i64", fnName, cmpOp);
  emitCAtomicMinMaxVariant(bPtr, "uintptr_t", "usize", fnName, cmpOp);
}

function emitCExpr(bPtr: usize, progPtr: usize, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let node: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = node.kind;

  if (k == NK_INT) {
    let maxI32: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);
    let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
    if ((node.resolvedType == TY_I64 || node.resolvedType == TY_U64) &&
        ((node.intVal64 as i32) == node.intVal) &&
        (node.intVal64 > maxI32 || node.intVal64 < minI32)) {
      cI64(bPtr, node.intVal64);
      return;
    }
    cInt(bPtr, node.intVal);
    return;
  }
  if (k == NK_BOOL || k == NK_IS) { cInt(bPtr, node.intVal); return; }
  if (k == NK_FLOAT) { cF64(bPtr, node.floatVal); return; }
  if (k == NK_STR) {
    cLit(bPtr, "(uintptr_t)\"");
    cStrEscaped(bPtr, node.namePtr, node.nameLen);
    cByte(bPtr, 34);
    return;
  }
  if (k == NK_IDENT) {
    cBytes(bPtr, node.namePtr, node.nameLen);
    return;
  }
  if (k == NK_CAST) {
    if (isCStructPtrType(node.resolvedType) || isCUintptrType(node.resolvedType)) {
      emitCastForCType(bPtr, progPtr, node.resolvedType, node.left);
    } else {
      cByte(bPtr, 40); cByte(bPtr, 40);
      cType(bPtr, progPtr, node.resolvedType);
      cByte(bPtr, 41);
      emitCExpr(bPtr, progPtr, node.left);
      cByte(bPtr, 41);
    }
    return;
  }
  if (k == NK_UNARY) {
    if (node.op == TK_STAR) {
      cLit(bPtr, "(*(");
      cType(bPtr, progPtr, node.resolvedType);
      cLit(bPtr, "*)(uintptr_t)(");
      emitCExpr(bPtr, progPtr, node.left);
      cLit(bPtr, "))");
      return;
    }
    cByte(bPtr, 40);
    if (node.op == TK_MINUS) cByte(bPtr, 45);
    else if (node.op == TK_BANG) cByte(bPtr, 33);
    else if (node.op == TK_TILDE) cByte(bPtr, 126);
    emitCExpr(bPtr, progPtr, node.left);
    cByte(bPtr, 41);
    return;
  }
  if (k == NK_BINARY) {
    if (node.op == TK_PLUS && node.intVal == TY_USIZE) {
      cLit(bPtr, "((uintptr_t)(");
      emitCExpr(bPtr, progPtr, node.left);
      cLit(bPtr, ") + ");
      emitCExpr(bPtr, progPtr, node.right);
      cByte(bPtr, 41);
      return;
    }
    let op: i32 = node.op;
    if (op == TK_EQEQ || op == TK_NEQ) {
      let lt: i32 = changetype<AstNode>(node.left).resolvedType;
      let rt: i32 = changetype<AstNode>(node.right).resolvedType;
      if (isCStructPtrType(lt) || isCUintptrType(lt) || isCStructPtrType(rt) || isCUintptrType(rt)) {
        cLit(bPtr, "((uintptr_t)(");
        emitCExpr(bPtr, progPtr, node.left);
        cLit(bPtr, op == TK_EQEQ ? ") == (uintptr_t)(" : ") != (uintptr_t)(");
        emitCExpr(bPtr, progPtr, node.right);
        cLit(bPtr, "))");
        return;
      }
    }
    cByte(bPtr, 40);
    emitCExpr(bPtr, progPtr, node.left);
    if (op == TK_PLUS) cLit(bPtr, " + ");
    else if (op == TK_MINUS) cLit(bPtr, " - ");
    else if (op == TK_STAR) cLit(bPtr, " * ");
    else if (op == TK_SLASH) cLit(bPtr, " / ");
    else if (op == TK_PERCENT) cLit(bPtr, " % ");
    else if (op == TK_AMP) cLit(bPtr, " & ");
    else if (op == TK_PIPE) cLit(bPtr, " | ");
    else if (op == TK_CARET) cLit(bPtr, " ^ ");
    else if (op == TK_SHL) cLit(bPtr, " << ");
    else if (op == TK_SHR) cLit(bPtr, " >> ");
    else if (op == TK_EQEQ) cLit(bPtr, " == ");
    else if (op == TK_NEQ) cLit(bPtr, " != ");
    else if (op == TK_LT) cLit(bPtr, " < ");
    else if (op == TK_LTE) cLit(bPtr, " <= ");
    else if (op == TK_GT) cLit(bPtr, " > ");
    else if (op == TK_GTE) cLit(bPtr, " >= ");
    else if (op == TK_ANDAND) cLit(bPtr, " && ");
    else if (op == TK_OROR) cLit(bPtr, " || ");
    emitCExpr(bPtr, progPtr, node.right);
    cByte(bPtr, 41);
    return;
  }
  if (k == NK_TERNARY) {
    cByte(bPtr, 40);
    emitCExpr(bPtr, progPtr, node.left);
    cLit(bPtr, " ? ");
    emitCastForCType(bPtr, progPtr, node.resolvedType, node.right);
    cLit(bPtr, " : ");
    emitCastForCType(bPtr, progPtr, node.resolvedType, node.extra);
    cByte(bPtr, 41);
    return;
  }
  if (k == NK_MEMBER) {
    let leftTy: i32 = changetype<AstNode>(node.left).resolvedType;
    cLit(bPtr, "((");
    cType(bPtr, progPtr, leftTy);
    cLit(bPtr, ")(uintptr_t)(");
    emitCExpr(bPtr, progPtr, node.left);
    cLit(bPtr, "))->");
    cBytes(bPtr, node.namePtr, node.nameLen);
    return;
  }
  if (k == NK_INDEX) {
    cLit(bPtr, "((");
    cFieldType(bPtr, progPtr, node.resolvedType);
    cLit(bPtr, "*)(uintptr_t)(");
    emitCExpr(bPtr, progPtr, node.left);
    cLit(bPtr, "))[");
    emitCExpr(bPtr, progPtr, node.right);
    cByte(bPtr, 93); // ']'
    return;
  }
  if (k == NK_ASSIGN) {
    cByte(bPtr, 40);
    emitCExpr(bPtr, progPtr, node.left);
    if (node.op == TK_PLUSEQ) cLit(bPtr, " += ");
    else if (node.op == TK_MINUSEQ) cLit(bPtr, " -= ");
    else cLit(bPtr, " = ");
    let lhsN: AstNode = changetype<AstNode>(node.left);
    if (lhsN.kind == NK_MEMBER || lhsN.kind == NK_INDEX) {
      emitCastForCFieldType(bPtr, progPtr, lhsN.resolvedType, node.right);
    } else {
      emitCastForCType(bPtr, progPtr, lhsN.resolvedType, node.right);
    }
    cByte(bPtr, 41);
    return;
  }
  if (k == NK_RECORD_LIT) {
    if (node.resolvedType >= TY_STRUCT_BASE) {
      let stPtr: usize = findStructByIdC(node.resolvedType - TY_STRUCT_BASE);
      if (stPtr != 0) {
        let st: StructInfo = changetype<StructInfo>(stPtr);
        cLit(bPtr, "({ ");
        cStructName(bPtr, st);
        cLit(bPtr, "* _r = (");
        cStructName(bPtr, st);
        cLit(bPtr, "*)ms_alloc((int32_t)sizeof(");
        cStructName(bPtr, st);
        cLit(bPtr, ")); ");
        let pPtr: usize = node.firstChild;
        while (pPtr != 0) {
          let prop: AstNode = changetype<AstNode>(pPtr);
          if (prop.kind == NK_PROP && prop.right != 0) {
            cLit(bPtr, "_r->");
            cBytes(bPtr, prop.namePtr, prop.nameLen);
            cLit(bPtr, " = ");
            emitCastForCFieldType(bPtr, progPtr, prop.resolvedType, prop.right);
            cLit(bPtr, "; ");
          }
          pPtr = prop.next;
        }
        cLit(bPtr, "_r; })");
        return;
      }
    }
    cLit(bPtr, "0");
    return;
  }
  if (k == NK_ARRAY_LIT) {
    let elemPtr: usize = node.firstChild;
    let elemTy: i32 = elemPtr != 0 ? changetype<AstNode>(elemPtr).resolvedType : TY_I32;
    let isF64: bool = elemTy == TY_F64;
    let isI64: bool = elemTy == TY_I64 || elemTy == TY_U64;
    let isPtr: bool = isPtrType(elemTy) || elemTy == TY_STR || elemTy >= TY_STRUCT_BASE;
    let elemCount: i32 = node.intVal > 0 ? node.intVal : 1;
    if (isF64) {
      cLit(bPtr, "({ double* _a = (double*)ms_alloc(");
      cInt(bPtr, node.resolvedIdx > 0 ? node.resolvedIdx : 8);
    } else if (isI64) {
      cLit(bPtr, "({ int64_t* _a = (int64_t*)ms_alloc(");
      cInt(bPtr, elemCount * 8);
    } else if (isPtr) {
      cLit(bPtr, "({ uintptr_t* _a = (uintptr_t*)ms_alloc((int32_t)(sizeof(uintptr_t) * ");
      cInt(bPtr, elemCount);
      cByte(bPtr, 41);
    } else {
      cLit(bPtr, "({ int32_t* _a = (int32_t*)ms_alloc(");
      cInt(bPtr, node.resolvedIdx > 0 ? node.resolvedIdx : 4);
    }
    cLit(bPtr, "); ");
    let idx: i32 = 0;
    while (elemPtr != 0) {
      cLit(bPtr, "_a[");
      cInt(bPtr, idx);
      cLit(bPtr, "] = ");
      if (isPtr) {
        cLit(bPtr, "(uintptr_t)(");
        emitCExpr(bPtr, progPtr, elemPtr);
        cByte(bPtr, 41);
      } else {
        emitCExpr(bPtr, progPtr, elemPtr);
      }
      cLit(bPtr, "; ");
      idx += 1;
      elemPtr = changetype<AstNode>(elemPtr).next;
    }
    cLit(bPtr, "(uintptr_t)_a; })");
    return;
  }
  if (k == NK_CALL) {
    if (node.resolvedIdx == -99) {
      emitCSizeof(bPtr, progPtr, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -2 || node.resolvedIdx == -60) {
      // load<T>(ptr) / volatileLoad<T>(ptr)
      if (isCStructPtrType(node.resolvedType)) {
        cLit(bPtr, "((");
        cType(bPtr, progPtr, node.resolvedType);
        cLit(bPtr, ")ms_load_usize((uintptr_t)(");
        emitCExpr(bPtr, progPtr, node.firstChild);
        cLit(bPtr, ")))");
        return;
      }
      if (node.resolvedType == TY_U8) cLit(bPtr, "ms_load_u8(");
      else if (node.resolvedType == TY_I8) cLit(bPtr, "ms_load_i8(");
      else if (node.resolvedType == TY_U16) cLit(bPtr, "ms_load_u16(");
      else if (node.resolvedType == TY_I16) cLit(bPtr, "ms_load_i16(");
      else if (node.resolvedType == TY_U32) cLit(bPtr, "ms_load_u32(");
      else if (node.resolvedType == TY_I64) cLit(bPtr, "ms_load_i64(");
      else if (node.resolvedType == TY_U64) cLit(bPtr, "ms_load_u64(");
      else if (node.resolvedType == TY_F32) cLit(bPtr, "ms_load_f32(");
      else if (node.resolvedType == TY_F64) cLit(bPtr, "ms_load_f64(");
      else if (isCUintptrType(node.resolvedType)) cLit(bPtr, "ms_load_usize(");
      else cLit(bPtr, "ms_load_i32(");
      cLit(bPtr, "(uintptr_t)(");
      emitCExpr(bPtr, progPtr, node.firstChild);
      cLit(bPtr, "))");
      return;
    }
    if (node.resolvedIdx == -3 || node.resolvedIdx == -61) {
      let storeTy: i32 = node.extra != 0 ? changetype<AstNode>(node.extra).resolvedType : 1;
      if (storeTy == TY_U8) cLit(bPtr, "ms_store_u8(");
      else if (storeTy == TY_I8) cLit(bPtr, "ms_store_i8(");
      else if (storeTy == TY_U16) cLit(bPtr, "ms_store_u16(");
      else if (storeTy == TY_I16) cLit(bPtr, "ms_store_i16(");
      else if (storeTy == TY_U32) cLit(bPtr, "ms_store_u32(");
      else if (storeTy == TY_I64) cLit(bPtr, "ms_store_i64(");
      else if (storeTy == TY_U64) cLit(bPtr, "ms_store_u64(");
      else if (storeTy == TY_F32) cLit(bPtr, "ms_store_f32(");
      else if (storeTy == TY_F64) cLit(bPtr, "ms_store_f64(");
      else if (isCUintptrType(storeTy) || isCStructPtrType(storeTy)) cLit(bPtr, "ms_store_usize(");
      else cLit(bPtr, "ms_store_i32(");
      cLit(bPtr, "(uintptr_t)(");
      emitCExpr(bPtr, progPtr, node.firstChild);
      cLit(bPtr, "), ");
      if (isCUintptrType(storeTy) || isCStructPtrType(storeTy)) {
        cLit(bPtr, "(uintptr_t)(");
        emitCExpr(bPtr, progPtr, changetype<AstNode>(node.firstChild).next);
        cByte(bPtr, 41);
      } else {
        emitCExpr(bPtr, progPtr, changetype<AstNode>(node.firstChild).next);
      }
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -62) {
      cLit(bPtr, "_ms_fence(3)");
      return;
    }
    if (node.resolvedIdx == -5) {
      cLit(bPtr, "grow(");
      if (node.firstChild != 0) emitCExpr(bPtr, progPtr, node.firstChild);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -4) {
      if (isCStructPtrType(node.resolvedType) || isCUintptrType(node.resolvedType)) {
        emitCastForCType(bPtr, progPtr, node.resolvedType, node.firstChild);
      } else {
        cByte(bPtr, 40); cByte(bPtr, 40);
        cType(bPtr, progPtr, node.resolvedType);
        cByte(bPtr, 41);
        emitCExpr(bPtr, progPtr, node.firstChild);
        cByte(bPtr, 41);
      }
      return;
    }
    if (node.resolvedIdx == -20) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let elemTy: i32 = atomicElemTypeC(node, arg0, 0);
      cLit(bPtr, "_ms_atomic_load");
      cLit(bPtr, cAtomicSuffix(elemTy));
      cByte(bPtr, 40);
      emitCExpr(bPtr, progPtr, arg0);
      cLit(bPtr, ", ");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -21) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeC(node, arg0, arg1);
      cLit(bPtr, "_ms_atomic_store");
      cLit(bPtr, cAtomicSuffix(elemTy));
      cByte(bPtr, 40);
      emitCExpr(bPtr, progPtr, arg0);
      cLit(bPtr, ", ");
      emitCExpr(bPtr, progPtr, arg1);
      cLit(bPtr, ", ");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -22) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      let elemTy: i32 = atomicElemTypeC(node, arg0, arg1);
      cLit(bPtr, "_ms_cas");
      cLit(bPtr, cAtomicSuffix(elemTy));
      cByte(bPtr, 40);
      emitCExpr(bPtr, progPtr, arg0);
      cLit(bPtr, ", ");
      emitCExpr(bPtr, progPtr, arg1);
      cLit(bPtr, ", ");
      emitCExpr(bPtr, progPtr, arg2);
      cLit(bPtr, ", ");
      if (arg3 != 0) emitCExpr(bPtr, progPtr, arg3);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -23 || (node.resolvedIdx <= -45 && node.resolvedIdx >= -51 && node.firstChild != 0)) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeC(node, arg0, arg1);
      if (node.resolvedIdx == -23) cLit(bPtr, "_ms_atomic_add");
      else if (node.resolvedIdx == -45) cLit(bPtr, "_ms_atomic_xchg");
      else if (node.resolvedIdx == -46) cLit(bPtr, "_ms_atomic_and");
      else if (node.resolvedIdx == -47) cLit(bPtr, "_ms_atomic_or");
      else if (node.resolvedIdx == -48) cLit(bPtr, "_ms_atomic_xor");
      else if (node.resolvedIdx == -49) cLit(bPtr, "_ms_atomic_sub");
      else if (node.resolvedIdx == -50) cLit(bPtr, "_ms_atomic_min");
      else cLit(bPtr, "_ms_atomic_max");
      cLit(bPtr, cAtomicSuffix(elemTy));
      cByte(bPtr, 40);
      emitCExpr(bPtr, progPtr, arg0);
      cLit(bPtr, ", ");
      emitCExpr(bPtr, progPtr, arg1);
      cLit(bPtr, ", ");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -24) {
      cLit(bPtr, "_ms_fence(");
      if (node.firstChild != 0) emitCExpr(bPtr, progPtr, node.firstChild);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -25 || node.resolvedIdx == -52) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      cLit(bPtr, node.resolvedIdx == -52 ? "_ms_wait64(" : "_ms_wait32(");
      emitCExpr(bPtr, progPtr, arg0);
      cLit(bPtr, ", ");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1);
      else cByte(bPtr, 48);
      cLit(bPtr, ", ");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2);
      else cLit(bPtr, "-1");
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -26) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      cLit(bPtr, "_ms_notify(");
      emitCExpr(bPtr, progPtr, arg0);
      cLit(bPtr, ", ");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1);
      else cByte(bPtr, 49);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -27) {
      cLit(bPtr, "_ms_yield()");
      return;
    }
    if (node.resolvedIdx == -28) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      cLit(bPtr, "_ms_thread_spawn(");
      if (arg0 != 0) emitCExpr(bPtr, progPtr, arg0);
      else cLit(bPtr, "NULL");
      cLit(bPtr, ", ");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1);
      else cByte(bPtr, 48);
      cLit(bPtr, ", ");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2);
      else cByte(bPtr, 48);
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -54) {
      cLit(bPtr, "_ms_tid()");
      return;
    }
    if (node.resolvedIdx == -55) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      cLit(bPtr, "(((int32_t(*)(uintptr_t))(uintptr_t)(");
      if (arg0 != 0) emitCExpr(bPtr, progPtr, arg0);
      else cByte(bPtr, 48);
      cLit(bPtr, "))((uintptr_t)(");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1);
      else cByte(bPtr, 48);
      cLit(bPtr, ")))");
      return;
    }
    if (node.resolvedIdx == -56) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      cLit(bPtr, "(((int32_t(*)(int32_t, int32_t, uintptr_t))(uintptr_t)(");
      if (arg0 != 0) emitCExpr(bPtr, progPtr, arg0);
      else cByte(bPtr, 48);
      cLit(bPtr, "))((int32_t)(");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1);
      else cByte(bPtr, 48);
      cLit(bPtr, "), (int32_t)(");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2);
      else cByte(bPtr, 48);
      cLit(bPtr, "), (uintptr_t)(");
      if (arg3 != 0) emitCExpr(bPtr, progPtr, arg3);
      else cByte(bPtr, 48);
      cLit(bPtr, ")))");
      return;
    }
    if (node.resolvedIdx == -76) {
      let arg0: usize = node.firstChild;
      cLit(bPtr, "(uintptr_t)(");
      if (arg0 != 0) {
        let a0: AstNode = changetype<AstNode>(arg0);
        if (a0.kind == NK_IDENT && isMainName(a0.namePtr, a0.nameLen)) cLit(bPtr, "ms_main");
        else emitCExpr(bPtr, progPtr, arg0);
      } else {
        cByte(bPtr, 48);
      }
      cByte(bPtr, 41);
      return;
    }
    if (node.resolvedIdx == -30) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      cLit(bPtr, "memmove((void*)(uintptr_t)(");
      if (arg0 != 0) emitCExpr(bPtr, progPtr, arg0); else cByte(bPtr, 48);
      cLit(bPtr, "), (const void*)(uintptr_t)(");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1); else cByte(bPtr, 48);
      cLit(bPtr, "), (size_t)(");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2); else cByte(bPtr, 48);
      cLit(bPtr, "))");
      return;
    }
    if (node.resolvedIdx == -31) {
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      cLit(bPtr, "memset((void*)(uintptr_t)(");
      if (arg0 != 0) emitCExpr(bPtr, progPtr, arg0); else cByte(bPtr, 48);
      cLit(bPtr, "), (int)(");
      if (arg1 != 0) emitCExpr(bPtr, progPtr, arg1); else cByte(bPtr, 48);
      cLit(bPtr, "), (size_t)(");
      if (arg2 != 0) emitCExpr(bPtr, progPtr, arg2); else cByte(bPtr, 48);
      cLit(bPtr, "))");
      return;
    }
    if (node.resolvedIdx <= -30 && node.resolvedIdx >= -40) {
      if (node.resolvedIdx == -36 || node.resolvedIdx == -40) {
        cLit(bPtr, "(void)0");
      } else if (node.resolvedIdx == -37 || node.resolvedIdx == -38 || node.resolvedIdx == -39) {
        cLit(bPtr, "0.0f");
      } else {
        cByte(bPtr, 48);
      }
      return;
    }
    let callee: AstNode = changetype<AstNode>(node.left);
    if (callee.kind == NK_IDENT) {
      let isAllocCall: bool = callee.nameLen == 5 && sliceEq(callee.namePtr, 5, "alloc" as usize, 5);
      if (!isAllocCall && callee.nameLen > 6 && sliceEq(callee.namePtr + ((callee.nameLen - 6) as usize), 6, "_alloc" as usize, 6)) {
        isAllocCall = true;
      }
      if (isAllocCall) {
        cLit(bPtr, "ms_alloc(");
        if (node.firstChild != 0) emitCExpr(bPtr, progPtr, node.firstChild);
        else cByte(bPtr, 48);
        cByte(bPtr, 41);
        return;
      }
      let isArenaInit: bool = callee.nameLen == 9 && sliceEq(callee.namePtr, 9, "arenaInit" as usize, 9);
      if (!isArenaInit && callee.nameLen > 10 && sliceEq(callee.namePtr + ((callee.nameLen - 10) as usize), 10, "_arenaInit" as usize, 10)) {
        isArenaInit = true;
      }
      if (isArenaInit) {
        cLit(bPtr, "((void)0)");
        return;
      }
    }
    let fnPtr: usize = callee.kind == NK_IDENT ? findFnByNameC(callee.namePtr, callee.nameLen) : 0;
    let pNodePtr: usize = fnPtr != 0 && changetype<FnInfo>(fnPtr).nodePtr != 0
      ? changetype<AstNode>(changetype<FnInfo>(fnPtr).nodePtr).firstChild
      : 0;
    cBytes(bPtr, callee.namePtr, callee.nameLen);
    cByte(bPtr, 40);
    let arg: usize = node.firstChild;
    while (arg != 0) {
      if (pNodePtr != 0) {
        emitCastForCType(bPtr, progPtr, changetype<AstNode>(pNodePtr).resolvedType, arg);
        pNodePtr = changetype<AstNode>(pNodePtr).next;
      } else {
        emitCExpr(bPtr, progPtr, arg);
      }
      arg = changetype<AstNode>(arg).next;
      if (arg != 0) cLit(bPtr, ", ");
    }
    cByte(bPtr, 41);
    return;
  }
}

function needsRetHoistC(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = n.kind;
  if (k == NK_INT || k == NK_FLOAT || k == NK_BOOL || k == NK_STR) return false;
  if (k == NK_UNARY && n.op == TK_MINUS && n.left != 0 && changetype<AstNode>(n.left).kind == NK_INT) return false;
  return true;
}

function classifyReturnExprC(retExprPtr: usize): i32 {
  if (retExprPtr == 0) return 1;
  let n: AstNode = changetype<AstNode>(retExprPtr);
  if (n.kind == NK_INT || n.kind == NK_BOOL) {
    return (n.intVal == 0 && n.intVal64 == (0 as i64)) ? 1 : 2;
  }
  if (n.kind == NK_STR) return 2;
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    let inner: AstNode = changetype<AstNode>(n.left);
    if (inner.kind == NK_INT) {
      return (inner.intVal == 0 && inner.intVal64 == (0 as i64)) ? 1 : 2;
    }
  }
  return 0;
}

function hasActiveReturnDeferC(retExprPtr: usize): bool {
  let cls: i32 = classifyReturnExprC(retExprPtr);
  let cur: usize = gDeferHead;
  while (cur != 0) {
    let de: CDeferEntry = changetype<CDeferEntry>(cur);
    if (de.isErrDefer == 0 || cls != 1) return true;
    cur = de.next;
  }
  return false;
}

function hasActiveLoopDeferC(): bool {
  let cur: usize = gDeferHead;
  while (cur != 0) {
    let de: CDeferEntry = changetype<CDeferEntry>(cur);
    if (de.blockDepth <= gLoopDepth) break;
    if (de.isErrDefer == 0) return true;
    cur = de.next;
  }
  return false;
}

function emitCScopedStmt(bPtr: usize, progPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  if (node.kind == NK_DEFER) {
    if (node.op == 0 && node.left != 0) {
      cLit(bPtr, "{\n");
      emitCStmt(bPtr, progPtr, node.left);
      cLit(bPtr, "}\n");
    }
    return;
  }
  emitCStmt(bPtr, progPtr, stmtPtr);
}

function emitCStmt(bPtr: usize, progPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = node.kind;

  if (k == NK_BLOCK) {
    gBlockDepth += 1;
    cLit(bPtr, "{\n");
    let blockTerminated: bool = false;
    let cur: usize = node.firstChild;
    while (cur != 0) {
      let cn: AstNode = changetype<AstNode>(cur);
      let ck: i32 = cn.kind;
      if (ck == NK_LABEL) blockTerminated = false;
      emitCStmt(bPtr, progPtr, cur);
      if (ck == NK_RETURN || ck == NK_BREAK || ck == NK_CONTINUE) blockTerminated = true;
      cur = cn.next;
    }
    while (gDeferHead != 0) {
      let de: CDeferEntry = changetype<CDeferEntry>(gDeferHead);
      if (de.blockDepth != gBlockDepth) break;
      gDeferHead = de.next;
      if (de.isErrDefer == 0 && !blockTerminated) {
        emitCStmt(bPtr, progPtr, de.stmtPtr);
      }
    }
    gBlockDepth -= 1;
    cLit(bPtr, "}\n");
    return;
  }
  if (k == NK_DEFER) {
    if (node.left != 0) {
      let entPtr: usize = alloc(sizeof(CDeferEntry));
      let ent: CDeferEntry = changetype<CDeferEntry>(entPtr);
      ent.stmtPtr = node.left;
      ent.blockDepth = gBlockDepth;
      ent.isErrDefer = node.op;
      ent.next = gDeferHead;
      gDeferHead = entPtr;
    }
    return;
  }
  if (k == NK_LET) {
    cType(bPtr, progPtr, node.resolvedType);
    cByte(bPtr, 32);
    cBytes(bPtr, node.namePtr, node.nameLen);
    if (node.right != 0) {
      cLit(bPtr, " = ");
      emitCastForCType(bPtr, progPtr, node.resolvedType, node.right);
    }
    cLit(bPtr, ";\n");
    return;
  }
  if (k == NK_RETURN) {
    if (hasActiveReturnDeferC(node.left)) {
      let cls: i32 = classifyReturnExprC(node.left);
      let hoist: bool = node.left != 0 && gCurFnRetType != TY_VOID && (needsRetHoistC(node.left) || cls == 0);
      let tmpId: i32 = -1;
      cLit(bPtr, "{\n");
      if (hoist) {
        tmpId = gRetTmpId;
        gRetTmpId += 1;
        cType(bPtr, progPtr, gCurFnRetType);
        cLit(bPtr, " _ms_ret_");
        cInt(bPtr, tmpId);
        cLit(bPtr, " = ");
        emitCastForCType(bPtr, progPtr, gCurFnRetType, node.left);
        cLit(bPtr, ";\n");
      }
      let dc: usize = gDeferHead;
      while (dc != 0) {
        let de: CDeferEntry = changetype<CDeferEntry>(dc);
        if (de.isErrDefer == 0 || cls == 2) {
          emitCStmt(bPtr, progPtr, de.stmtPtr);
        } else if (cls == 0 && tmpId >= 0) {
          cLit(bPtr, "if (_ms_ret_");
          cInt(bPtr, tmpId);
          cLit(bPtr, " != 0) {\n");
          emitCStmt(bPtr, progPtr, de.stmtPtr);
          cLit(bPtr, "}\n");
        }
        dc = de.next;
      }
      cLit(bPtr, "return");
      if (tmpId >= 0) {
        cLit(bPtr, " _ms_ret_");
        cInt(bPtr, tmpId);
      } else if (node.left != 0) {
        cByte(bPtr, 32);
        emitCastForCType(bPtr, progPtr, gCurFnRetType, node.left);
      }
      cLit(bPtr, ";\n}\n");
      return;
    }
    cLit(bPtr, "return");
    if (node.left != 0) {
      cByte(bPtr, 32);
      emitCastForCType(bPtr, progPtr, gCurFnRetType, node.left);
    }
    cLit(bPtr, ";\n");
    return;
  }
  if (k == NK_BREAK || k == NK_CONTINUE) {
    if (hasActiveLoopDeferC()) {
      cLit(bPtr, "{\n");
      let dc: usize = gDeferHead;
      while (dc != 0) {
        let de: CDeferEntry = changetype<CDeferEntry>(dc);
        if (de.blockDepth <= gLoopDepth) break;
        if (de.isErrDefer == 0) {
          emitCStmt(bPtr, progPtr, de.stmtPtr);
        }
        dc = de.next;
      }
      cLit(bPtr, k == NK_BREAK ? "break;\n}\n" : "continue;\n}\n");
      return;
    }
    cLit(bPtr, k == NK_BREAK ? "break;\n" : "continue;\n");
    return;
  }
  if (k == NK_LABEL) {
    cBytes(bPtr, node.namePtr, node.nameLen);
    cLit(bPtr, ": ;\n");
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      cLit(bPtr, "if (");
      emitCExpr(bPtr, progPtr, node.left);
      cLit(bPtr, ") { ");
      emitCBlockArgs(bPtr, progPtr, node.firstChild, node.extra);
      cLit(bPtr, "goto ");
      cBytes(bPtr, node.namePtr, node.nameLen);
      cLit(bPtr, "; } else { ");
      if (node.right != 0 && node.typeNode != 0) {
        emitCBlockArgs(bPtr, progPtr, changetype<AstNode>(node.right).firstChild, node.typeNode);
      }
      cLit(bPtr, "goto ");
      cBytes(bPtr, node.extPtr, node.extLen);
      cLit(bPtr, "; }\n");
    } else {
      emitCBlockArgs(bPtr, progPtr, node.firstChild, node.extra);
      cLit(bPtr, "goto ");
      cBytes(bPtr, node.namePtr, node.nameLen);
      cLit(bPtr, ";\n");
    }
    return;
  }
  if (k == NK_EXPR_STMT) {
    if (node.left != 0) {
      emitCExpr(bPtr, progPtr, node.left);
      cLit(bPtr, ";\n");
    }
    return;
  }
  if (k == NK_IF) {
    cLit(bPtr, "if (");
    emitCExpr(bPtr, progPtr, node.left);
    cLit(bPtr, ") ");
    emitCScopedStmt(bPtr, progPtr, node.right);
    if (node.extra != 0) {
      cLit(bPtr, "else ");
      emitCScopedStmt(bPtr, progPtr, node.extra);
    }
    return;
  }
  if (k == NK_WHILE) {
    let savedLoopDepth: i32 = gLoopDepth;
    gLoopDepth = gBlockDepth;
    cLit(bPtr, "while (");
    emitCExpr(bPtr, progPtr, node.left);
    cLit(bPtr, ") ");
    emitCScopedStmt(bPtr, progPtr, node.right);
    gLoopDepth = savedLoopDepth;
    return;
  }
  if (k == NK_FOR) {
    let savedLoopDepth: i32 = gLoopDepth;
    gLoopDepth = gBlockDepth;
    cLit(bPtr, "for (");
    if (node.extra != 0) {
      let initN: AstNode = changetype<AstNode>(node.extra);
      if (initN.kind == NK_LET) {
        cType(bPtr, progPtr, initN.resolvedType);
        cByte(bPtr, 32);
        cBytes(bPtr, initN.namePtr, initN.nameLen);
        if (initN.right != 0) {
          cLit(bPtr, " = ");
          emitCastForCType(bPtr, progPtr, initN.resolvedType, initN.right);
        }
      } else if (initN.kind == NK_EXPR_STMT && initN.left != 0) {
        emitCExpr(bPtr, progPtr, initN.left);
      }
    }
    cLit(bPtr, "; ");
    if (node.left != 0) emitCExpr(bPtr, progPtr, node.left);
    cLit(bPtr, "; ");
    if (node.right != 0) emitCExpr(bPtr, progPtr, node.right);
    cLit(bPtr, ") ");
    if (node.firstChild != 0) emitCScopedStmt(bPtr, progPtr, node.firstChild);
    else cLit(bPtr, "{}\n");
    gLoopDepth = savedLoopDepth;
    return;
  }
}

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 99);
  let outLen: i32 = 5;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let freestanding: bool = false;
  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (al == 15 && sliceEq(argBuf, al, "--strict-memory" as usize, 15)) {
      strictMem = true;
    } else if (al == 13 && sliceEq(argBuf, al, "--safe-memory" as usize, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (al == 21 && sliceEq(argBuf, al, "--strict-memory=sound" as usize, 21)) {
      safeMem = true;
      strictMem = true;
    } else if ((al == 14 && sliceEq(argBuf, al, "--freestanding" as usize, 14)) ||
               (al == 9 && sliceEq(argBuf, al, "--no-libc" as usize, 9))) {
      freestanding = true;
    }
    ai += 1;
  }

  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  elaborateProgram(progPtr);
  macroExpandProgram(progPtr);
  collectSizeofInProgram(progPtr);
  let ctxPtr: usize = checkProgram(progPtr);
  let memErrs: i32 = verifyOwnershipProgramMode(progPtr, strictMem || safeMem, safeMem, 0);
  if ((strictMem || safeMem) && memErrs > 0) return 2;
  if (safeMem) {
    insertSafeBoundsChecksProgram(progPtr);
  }
  restoreSizeofNodes();
  constFoldProgram(progPtr);
  gCtxPtr = ctxPtr;
  let ctx: CheckContext = changetype<CheckContext>(ctxPtr);

  let bPtr: usize = newCBuf(65536);
  if (freestanding) {
    cLit(bPtr, "/* Freestanding C99 output (zero libc / POSIX dependencies) */\n");
    cLit(bPtr, "#include <stdint.h>\n#include <stdbool.h>\n#include <stddef.h>\n");
    cLit(bPtr, "#ifndef MS_ARENA_BYTES\n#define MS_ARENA_BYTES 65536\n#endif\n");
    cLit(bPtr, "static uint8_t ms_arena[MS_ARENA_BYTES];\nstatic size_t ms_arena_off = 0;\n");
    cLit(bPtr, "static inline uintptr_t ms_alloc(int32_t b) { size_t sz = (size_t)(b > 0 ? b : 8); sz = (sz + 7u) & ~7u; if (ms_arena_off + sz > MS_ARENA_BYTES) return 0; uintptr_t p = (uintptr_t)&ms_arena[ms_arena_off]; for (size_t i = 0; i < sz; i++) ms_arena[ms_arena_off + i] = 0; ms_arena_off += sz; return p; }\n");
    cLit(bPtr, "static inline int32_t grow(int32_t p) { (void)p; return -1; }\n");
    cLit(bPtr, "static inline void host_print(uintptr_t p, int32_t l) { (void)p; (void)l; }\n");
    cLit(bPtr, "static inline void host_eprint(uintptr_t p, int32_t l) { (void)p; (void)l; }\n");
    cLit(bPtr, "static inline int32_t host_arg_count(void) { return 0; }\n");
    cLit(bPtr, "static inline int32_t host_arg_get(int32_t i, uintptr_t o, int32_t m) { (void)i; (void)o; (void)m; return -1; }\n");
    cLit(bPtr, "static inline void host_exit(int32_t c) { (void)c; for (;;) {} }\n");
    cLit(bPtr, "static inline int32_t host_read_file(uintptr_t pp, int32_t pl, uintptr_t op, int32_t ml) { (void)pp; (void)pl; (void)op; (void)ml; return -1; }\n");
    cLit(bPtr, "static inline int32_t host_write_file(uintptr_t pp, int32_t pl, uintptr_t dp, int32_t dl) { (void)pp; (void)pl; (void)dp; (void)dl; return -1; }\n");
    cLit(bPtr, "static inline int32_t host_list_dir(uintptr_t dp, int32_t dl, uintptr_t op, int32_t ml) { (void)dp; (void)dl; (void)op; (void)ml; return -1; }\n");
    cLit(bPtr, "static inline int32_t host_exec(uintptr_t cp, int32_t cl, uintptr_t op, int32_t ml) { (void)cp; (void)cl; (void)op; (void)ml; return -1; }\n");
    cLit(bPtr, "static inline uint8_t ms_load_u8(uintptr_t p) { return *(const volatile uint8_t*)p; }\n");
    cLit(bPtr, "static inline int8_t ms_load_i8(uintptr_t p) { return *(const volatile int8_t*)p; }\n");
    cLit(bPtr, "static inline uint16_t ms_load_u16(uintptr_t p) { return *(const volatile uint16_t*)p; }\n");
    cLit(bPtr, "static inline int16_t ms_load_i16(uintptr_t p) { return *(const volatile int16_t*)p; }\n");
    cLit(bPtr, "static inline int32_t ms_load_i32(uintptr_t p) { return *(const volatile int32_t*)p; }\n");
    cLit(bPtr, "static inline uint32_t ms_load_u32(uintptr_t p) { return *(const volatile uint32_t*)p; }\n");
    cLit(bPtr, "static inline int64_t ms_load_i64(uintptr_t p) { return *(const volatile int64_t*)p; }\n");
    cLit(bPtr, "static inline uint64_t ms_load_u64(uintptr_t p) { return *(const volatile uint64_t*)p; }\n");
    cLit(bPtr, "static inline uintptr_t ms_load_usize(uintptr_t p) { return *(const volatile uintptr_t*)p; }\n");
    cLit(bPtr, "static inline float ms_load_f32(uintptr_t p) { return *(const volatile float*)p; }\n");
    cLit(bPtr, "static inline double ms_load_f64(uintptr_t p) { return *(const volatile double*)p; }\n");
    cLit(bPtr, "static inline void ms_store_u8(uintptr_t p, uint8_t v) { *(volatile uint8_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_i8(uintptr_t p, int8_t v) { *(volatile int8_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_u16(uintptr_t p, uint16_t v) { *(volatile uint16_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_i16(uintptr_t p, int16_t v) { *(volatile int16_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_i32(uintptr_t p, int32_t v) { *(volatile int32_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_u32(uintptr_t p, uint32_t v) { *(volatile uint32_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_i64(uintptr_t p, int64_t v) { *(volatile int64_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_u64(uintptr_t p, uint64_t v) { *(volatile uint64_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_usize(uintptr_t p, uintptr_t v) { *(volatile uintptr_t*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_f32(uintptr_t p, float v) { *(volatile float*)p = v; }\n");
    cLit(bPtr, "static inline void ms_store_f64(uintptr_t p, double v) { *(volatile double*)p = v; }\n");
    cLit(bPtr, "static inline int32_t _ms_atomic_load_i32(uintptr_t p, int32_t o) { (void)o; return __atomic_load_n((int32_t*)p, __ATOMIC_SEQ_CST); }\n");
    cLit(bPtr, "static inline void _ms_atomic_store_i32(uintptr_t p, int32_t v, int32_t o) { (void)o; __atomic_store_n((int32_t*)p, v, __ATOMIC_SEQ_CST); }\n");
    cLit(bPtr, "static inline int32_t _ms_cas_i32(uintptr_t p, int32_t e, int32_t d, int32_t o) { (void)o; __atomic_compare_exchange_n((int32_t*)p, &e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n");
    cLit(bPtr, "static inline int32_t _ms_atomic_add_i32(uintptr_t p, int32_t d, int32_t o) { (void)o; return __atomic_fetch_add((int32_t*)p, d, __ATOMIC_SEQ_CST); }\n");
    cLit(bPtr, "static inline void _ms_fence(int32_t o) { (void)o; __asm__ volatile(\"\" ::: \"memory\"); }\n");
    cLit(bPtr, "static inline double ms_f64_bits(uint32_t lo, uint32_t hi) {\n");
    cLit(bPtr, "  union { uint64_t u; double d; } cvt; cvt.u = ((uint64_t)hi << 32) | (uint64_t)lo; return cvt.d;\n}\n\n");
  } else {
  cLit(bPtr, "#ifndef _GNU_SOURCE\n#define _GNU_SOURCE\n#endif\n");
  cLit(bPtr, "#include <stdint.h>\n#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\n");
  cLit(bPtr, "#include <pthread.h>\n#include <sched.h>\n#include <time.h>\n#include <errno.h>\n");
  cLit(bPtr, "#ifdef __linux__\n#include <unistd.h>\n#include <dirent.h>\n#include <sys/mman.h>\n#include <sys/syscall.h>\n#include <linux/futex.h>\n#endif\n");
  cLit(bPtr, "static int ms_argc = 0;\nstatic char** ms_argv = NULL;\n");
  cLit(bPtr, "#ifdef __linux__\n#ifndef MAP_FIXED_NOREPLACE\n#define MAP_FIXED_NOREPLACE 0x100000\n#endif\nstatic uintptr_t _ms_alloc_cur = 0;\nstatic uintptr_t _ms_alloc_end = 0;\n");
  cLit(bPtr, "static inline uintptr_t ms_alloc(int32_t b) {\n");
  cLit(bPtr, "  size_t raw = (size_t)(b > 0 ? b : 8);\n");
  cLit(bPtr, "  size_t sz = (raw + 7u) & ~(size_t)7u;\n");
  cLit(bPtr, "  if (!_ms_alloc_cur || _ms_alloc_cur + sz > _ms_alloc_end) {\n");
  cLit(bPtr, "    size_t chunk = (size_t)256 * 1024 * 1024;\n");
  cLit(bPtr, "    if (sz > chunk) chunk = (sz + 4095u) & ~(size_t)4095u;\n");
  cLit(bPtr, "    void* m = MAP_FAILED;\n");
  cLit(bPtr, "    uintptr_t cands[4] = { 0x10000000ULL, 0x20000000ULL, 0x70000000ULL, 0x60000000ULL };\n");
  cLit(bPtr, "    for (int ci = 0; ci < 4; ci++) {\n");
  cLit(bPtr, "      void* mm = mmap((void*)cands[ci], chunk, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE, -1, 0);\n");
  cLit(bPtr, "      if (mm != MAP_FAILED && ((uintptr_t)mm + chunk) <= 0x7FFF0000ULL) { m = mm; break; }\n");
  cLit(bPtr, "      if (mm != MAP_FAILED) munmap(mm, chunk);\n");
  cLit(bPtr, "    }\n");
  cLit(bPtr, "    if (m == MAP_FAILED) m = mmap(NULL, chunk, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);\n    if (m == MAP_FAILED) return 0;\n");
  cLit(bPtr, "    _ms_alloc_cur = (uintptr_t)m;\n");
  cLit(bPtr, "    _ms_alloc_end = (uintptr_t)m + chunk;\n");
  cLit(bPtr, "  }\n");
  cLit(bPtr, "  uintptr_t p = _ms_alloc_cur;\n");
  cLit(bPtr, "  _ms_alloc_cur += sz;\n  return p;\n}\n");
  cLit(bPtr, "static uintptr_t _ms_heap_cur = 0;\nstatic uintptr_t _ms_heap_end = 0;\n");
  cLit(bPtr, "static inline int32_t grow(int32_t p) {\n");
  cLit(bPtr, "  if (!_ms_heap_cur) {\n");
  cLit(bPtr, "    size_t szs[3] = { (size_t)1024 * 1024 * 1024, (size_t)512 * 1024 * 1024, (size_t)256 * 1024 * 1024 };\n");
  cLit(bPtr, "    size_t sz = szs[0];\n");
  cLit(bPtr, "    void* mem = MAP_FAILED;\n");
  cLit(bPtr, "    uintptr_t cands[4] = { 0x30000000ULL, 0x38000000ULL, 0x20000000ULL, 0x28000000ULL };\n");
  cLit(bPtr, "    for (int si = 0; si < 3 && mem == MAP_FAILED; si++) {\n");
  cLit(bPtr, "      sz = szs[si];\n");
  cLit(bPtr, "      for (int ci = 0; ci < 4; ci++) {\n");
  cLit(bPtr, "        void* m = mmap((void*)cands[ci], sz, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE, -1, 0);\n");
  cLit(bPtr, "        if (m != MAP_FAILED && ((uintptr_t)m + sz) <= 0x7FFF0000ULL) { mem = m; break; }\n");
  cLit(bPtr, "        if (m != MAP_FAILED) munmap(m, sz);\n");
  cLit(bPtr, "      }\n");
  cLit(bPtr, "    }\n");
  cLit(bPtr, "    if (mem == MAP_FAILED) return -1;\n");
  cLit(bPtr, "    _ms_heap_cur = ((uintptr_t)mem + 65535u) & ~(uintptr_t)65535u;\n");
  cLit(bPtr, "    _ms_heap_end = (uintptr_t)mem + sz;\n  }\n");
  cLit(bPtr, "  size_t bytes = (size_t)p << 16;\n");
  cLit(bPtr, "  if (_ms_heap_cur + bytes > _ms_heap_end) return -1;\n");
  cLit(bPtr, "  int32_t prev = (int32_t)(_ms_heap_cur >> 16);\n");
  cLit(bPtr, "  _ms_heap_cur += bytes;\n  return prev;\n}\n#else\n");
  cLit(bPtr, "static inline uintptr_t ms_alloc(int32_t b) { return (uintptr_t)calloc(1, (size_t)(b > 0 ? b : 8) * 2u + 64u); }\nstatic inline int32_t grow(int32_t p) { (void)p; return -1; }\n#endif\n");
  cLit(bPtr, "static inline void host_print(uintptr_t p, int32_t l) { fwrite((const void*)p, 1, (size_t)l, stdout); }\n");
  cLit(bPtr, "static inline void host_eprint(uintptr_t p, int32_t l) { fwrite((const void*)p, 1, (size_t)l, stderr); }\n");
  cLit(bPtr, "static inline int32_t host_arg_count(void) { return ms_argc; }\n");
  cLit(bPtr, "static inline int32_t host_arg_get(int32_t i, uintptr_t o, int32_t m) { if (i < 0 || i >= ms_argc) return -1; size_t l = strlen(ms_argv[i]); if ((int32_t)l > m) l = (size_t)m; memcpy((void*)o, ms_argv[i], l); return (int32_t)l; }\n");
  cLit(bPtr, "static inline void host_exit(int32_t c) { exit(c); }\n");
  cLit(bPtr, "static inline int32_t host_read_file(uintptr_t pp, int32_t pl, uintptr_t op, int32_t ml) { char* s = (char*)malloc((size_t)pl + 1); memcpy(s, (const void*)pp, (size_t)pl); s[pl] = 0; FILE* f = fopen(s, \"rb\"); free(s); if (!f) return -1; size_t n = fread((void*)op, 1, (size_t)ml, f); fclose(f); return (int32_t)n; }\n");
  cLit(bPtr, "static inline int32_t host_write_file(uintptr_t pp, int32_t pl, uintptr_t dp, int32_t dl) { char* s = (char*)malloc((size_t)pl + 1); memcpy(s, (const void*)pp, (size_t)pl); s[pl] = 0; FILE* f = fopen(s, \"wb\"); free(s); if (!f) return -1; fwrite((const void*)dp, 1, (size_t)dl, f); fclose(f); return 0; }\n");
  cLit(bPtr, "#ifdef __linux__\nstatic inline int32_t host_list_dir(uintptr_t dp, int32_t dl, uintptr_t op, int32_t ml) { char* s = (char*)malloc((size_t)dl + 1); memcpy(s, (const void*)dp, (size_t)dl); s[dl] = 0; DIR* d = opendir(s); free(s); if (!d) return -1; int32_t off = 0; struct dirent* ent; while ((ent = readdir(d)) != NULL) { const char* n = ent->d_name; if (n[0] == '.' && (n[1] == 0 || (n[1] == '.' && n[2] == 0))) continue; int32_t l = (int32_t)strlen(n); if (off + l + 2 > ml) break; memcpy((void*)(op + (size_t)off), n, (size_t)l); off += l; if (ent->d_type == DT_DIR && off + 1 < ml) { *(uint8_t*)(op + (size_t)off) = 47; off++; } *(uint8_t*)(op + (size_t)off) = 10; off++; } closedir(d); return off; }\n#else\nstatic inline int32_t host_list_dir(uintptr_t dp, int32_t dl, uintptr_t op, int32_t ml) { (void)dp; (void)dl; (void)op; (void)ml; return -1; }\n#endif\n");
  cLit(bPtr, "#ifndef _WIN32\nstatic inline int32_t host_exec(uintptr_t cp, int32_t cl, uintptr_t op, int32_t ml) { if (cl < 0 || ml < 0) return -1; char* s = (char*)malloc((size_t)cl + 1); if (!s) return -1; if (cl > 0) memcpy(s, (const void*)cp, (size_t)cl); s[cl] = 0; FILE* f = popen(s, \"r\"); free(s); if (!f) return -1; int32_t off = 0; while (off < ml) { size_t n = fread((void*)(op + (size_t)off), 1, (size_t)(ml - off), f); if (n == 0) break; off += (int32_t)n; } pclose(f); return off; }\n#else\nstatic inline int32_t host_exec(uintptr_t cp, int32_t cl, uintptr_t op, int32_t ml) { (void)cp; (void)cl; (void)op; (void)ml; return -1; }\n#endif\n");
  cLit(bPtr, "static inline uint8_t ms_load_u8(uintptr_t p) { return *(const uint8_t*)p; }\n");
  cLit(bPtr, "static inline int8_t ms_load_i8(uintptr_t p) { return *(const int8_t*)p; }\n");
  cLit(bPtr, "static inline uint16_t ms_load_u16(uintptr_t p) { return *(const uint16_t*)p; }\n");
  cLit(bPtr, "static inline int16_t ms_load_i16(uintptr_t p) { return *(const int16_t*)p; }\n");
  cLit(bPtr, "static inline int32_t ms_load_i32(uintptr_t p) { return *(const int32_t*)p; }\n");
  cLit(bPtr, "static inline uint32_t ms_load_u32(uintptr_t p) { return *(const uint32_t*)p; }\n");
  cLit(bPtr, "static inline int64_t ms_load_i64(uintptr_t p) { return *(const int64_t*)p; }\n");
  cLit(bPtr, "static inline uint64_t ms_load_u64(uintptr_t p) { return *(const uint64_t*)p; }\n");
  cLit(bPtr, "static inline uintptr_t ms_load_usize(uintptr_t p) { return *(const uintptr_t*)p; }\n");
  cLit(bPtr, "static inline float ms_load_f32(uintptr_t p) { return *(const float*)p; }\n");
  cLit(bPtr, "static inline double ms_load_f64(uintptr_t p) { return *(const double*)p; }\n");
  cLit(bPtr, "static inline void ms_store_u8(uintptr_t p, uint8_t v) { *(uint8_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_i8(uintptr_t p, int8_t v) { *(int8_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_u16(uintptr_t p, uint16_t v) { *(uint16_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_i16(uintptr_t p, int16_t v) { *(int16_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_i32(uintptr_t p, int32_t v) { *(int32_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_u32(uintptr_t p, uint32_t v) { *(uint32_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_i64(uintptr_t p, int64_t v) { *(int64_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_u64(uintptr_t p, uint64_t v) { *(uint64_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_usize(uintptr_t p, uintptr_t v) { *(uintptr_t*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_f32(uintptr_t p, float v) { *(float*)p = v; }\n");
  cLit(bPtr, "static inline void ms_store_f64(uintptr_t p, double v) { *(double*)p = v; }\n");
  cLit(bPtr, "static inline int32_t _ms_atomic_load_i32(uintptr_t p, int32_t o) { return o == 0 ? __atomic_load_n((int32_t*)p, __ATOMIC_RELAXED) : __atomic_load_n((int32_t*)p, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline uint32_t _ms_atomic_load_u32(uintptr_t p, int32_t o) { return o == 0 ? __atomic_load_n((uint32_t*)p, __ATOMIC_RELAXED) : __atomic_load_n((uint32_t*)p, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline int64_t _ms_atomic_load_i64(uintptr_t p, int32_t o) { return o == 0 ? __atomic_load_n((int64_t*)p, __ATOMIC_RELAXED) : __atomic_load_n((int64_t*)p, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline uintptr_t _ms_atomic_load_usize(uintptr_t p, int32_t o) { return o == 0 ? __atomic_load_n((uintptr_t*)p, __ATOMIC_RELAXED) : __atomic_load_n((uintptr_t*)p, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline void _ms_atomic_store_i32(uintptr_t p, int32_t v, int32_t o) { if (o == 0) __atomic_store_n((int32_t*)p, v, __ATOMIC_RELAXED); else __atomic_store_n((int32_t*)p, v, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline void _ms_atomic_store_u32(uintptr_t p, uint32_t v, int32_t o) { if (o == 0) __atomic_store_n((uint32_t*)p, v, __ATOMIC_RELAXED); else __atomic_store_n((uint32_t*)p, v, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline void _ms_atomic_store_i64(uintptr_t p, int64_t v, int32_t o) { if (o == 0) __atomic_store_n((int64_t*)p, v, __ATOMIC_RELAXED); else __atomic_store_n((int64_t*)p, v, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline void _ms_atomic_store_usize(uintptr_t p, uintptr_t v, int32_t o) { if (o == 0) __atomic_store_n((uintptr_t*)p, v, __ATOMIC_RELAXED); else __atomic_store_n((uintptr_t*)p, v, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline int32_t _ms_cas_i32(uintptr_t p, int32_t e, int32_t d, int32_t o) { (void)o; __atomic_compare_exchange_n((int32_t*)p, &e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n");
  cLit(bPtr, "static inline uint32_t _ms_cas_u32(uintptr_t p, uint32_t e, uint32_t d, int32_t o) { (void)o; __atomic_compare_exchange_n((uint32_t*)p, &e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n");
  cLit(bPtr, "static inline int64_t _ms_cas_i64(uintptr_t p, int64_t e, int64_t d, int32_t o) { (void)o; __atomic_compare_exchange_n((int64_t*)p, &e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n");
  cLit(bPtr, "static inline uintptr_t _ms_cas_usize(uintptr_t p, uintptr_t e, uintptr_t d, int32_t o) { (void)o; __atomic_compare_exchange_n((uintptr_t*)p, &e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); return e; }\n");
  cLit(bPtr, "static inline int32_t _ms_atomic_add_i32(uintptr_t p, int32_t d, int32_t o) { (void)o; return __atomic_fetch_add((int32_t*)p, d, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline uint32_t _ms_atomic_add_u32(uintptr_t p, uint32_t d, int32_t o) { (void)o; return __atomic_fetch_add((uint32_t*)p, d, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline int64_t _ms_atomic_add_i64(uintptr_t p, int64_t d, int32_t o) { (void)o; return __atomic_fetch_add((int64_t*)p, d, __ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline uintptr_t _ms_atomic_add_usize(uintptr_t p, uintptr_t d, int32_t o) { (void)o; return __atomic_fetch_add((uintptr_t*)p, d, __ATOMIC_SEQ_CST); }\n");
  emitCAtomicRmwHelpers(bPtr, "_ms_atomic_xchg", "__atomic_exchange_n");
  emitCAtomicRmwHelpers(bPtr, "_ms_atomic_and", "__atomic_fetch_and");
  emitCAtomicRmwHelpers(bPtr, "_ms_atomic_or", "__atomic_fetch_or");
  emitCAtomicRmwHelpers(bPtr, "_ms_atomic_xor", "__atomic_fetch_xor");
  emitCAtomicRmwHelpers(bPtr, "_ms_atomic_sub", "__atomic_fetch_sub");
  emitCAtomicMinMaxHelpers(bPtr, "_ms_atomic_min", "<");
  emitCAtomicMinMaxHelpers(bPtr, "_ms_atomic_max", ">");
  cLit(bPtr, "static inline void _ms_fence(int32_t o) { (void)o; __atomic_thread_fence(__ATOMIC_SEQ_CST); }\n");
  cLit(bPtr, "static inline void _ms_yield(void) { sched_yield(); }\n");
  cLit(bPtr, "static inline int32_t _ms_tid(void) {\n#ifdef __linux__\n  return (int32_t)syscall(SYS_gettid);\n#else\n  return (int32_t)(uintptr_t)pthread_self();\n#endif\n}\n");
  cLit(bPtr, "#ifdef __linux__\n");
  cLit(bPtr, "static inline int32_t _ms_wait32(uintptr_t p, int32_t e, int64_t t) {\n");
  cLit(bPtr, "  if (__atomic_load_n((int32_t*)p, __ATOMIC_SEQ_CST) != e) return 1;\n");
  cLit(bPtr, "  struct timespec ts, *pts = NULL;\n");
  cLit(bPtr, "  if (t >= 0) { ts.tv_sec = (time_t)(t / 1000000000LL); ts.tv_nsec = (long)(t % 1000000000LL); pts = &ts; }\n");
  cLit(bPtr, "  long r = syscall(SYS_futex, (int32_t*)p, FUTEX_WAIT_PRIVATE, (uint32_t)e, pts, NULL, 0);\n");
  cLit(bPtr, "  if (r == 0) return 0;\n");
  cLit(bPtr, "  if (errno == EAGAIN) return 1;\n");
  cLit(bPtr, "  if (errno == ETIMEDOUT) return 2;\n");
  cLit(bPtr, "  return 0;\n}\n");
  cLit(bPtr, "static inline int32_t _ms_wait64(uintptr_t p, int64_t e, int64_t t) {\n");
  cLit(bPtr, "  if (__atomic_load_n((int64_t*)p, __ATOMIC_SEQ_CST) != e) return 1;\n");
  cLit(bPtr, "  struct timespec ts, *pts = NULL;\n");
  cLit(bPtr, "  if (t >= 0) { ts.tv_sec = (time_t)(t / 1000000000LL); ts.tv_nsec = (long)(t % 1000000000LL); pts = &ts; }\n");
  cLit(bPtr, "  long r = syscall(SYS_futex, (uint32_t*)p, FUTEX_WAIT_PRIVATE, (uint32_t)e, pts, NULL, 0);\n");
  cLit(bPtr, "  if (r == 0) return 0;\n");
  cLit(bPtr, "  if (errno == EAGAIN) return 1;\n");
  cLit(bPtr, "  if (errno == ETIMEDOUT) return 2;\n");
  cLit(bPtr, "  return 0;\n}\n");
  cLit(bPtr, "static inline int32_t _ms_notify(uintptr_t p, int32_t c) {\n");
  cLit(bPtr, "  int n = c < 0 ? 0x7fffffff : c;\n");
  cLit(bPtr, "  long r = syscall(SYS_futex, (int32_t*)p, FUTEX_WAKE_PRIVATE, n, NULL, NULL, 0);\n");
  cLit(bPtr, "  return r < 0 ? 0 : (int32_t)r;\n}\n");
  cLit(bPtr, "#else\n");
  cLit(bPtr, "static pthread_mutex_t _ms_futex_mu = PTHREAD_MUTEX_INITIALIZER;\n");
  cLit(bPtr, "static pthread_cond_t _ms_futex_cv = PTHREAD_COND_INITIALIZER;\n");
  cLit(bPtr, "static inline int32_t _ms_wait32(uintptr_t p, int32_t e, int64_t t) {\n");
  cLit(bPtr, "  pthread_mutex_lock(&_ms_futex_mu);\n  int32_t res = 0;\n");
  cLit(bPtr, "  if (__atomic_load_n((int32_t*)p, __ATOMIC_SEQ_CST) != e) res = 1;\n");
  cLit(bPtr, "  else if (t >= 0) {\n    struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts);\n");
  cLit(bPtr, "    ts.tv_sec += (time_t)(t / 1000000000LL); ts.tv_nsec += (long)(t % 1000000000LL);\n");
  cLit(bPtr, "    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }\n");
  cLit(bPtr, "    if (pthread_cond_timedwait(&_ms_futex_cv, &_ms_futex_mu, &ts) == ETIMEDOUT) res = 2;\n");
  cLit(bPtr, "  } else pthread_cond_wait(&_ms_futex_cv, &_ms_futex_mu);\n");
  cLit(bPtr, "  pthread_mutex_unlock(&_ms_futex_mu);\n  return res;\n}\n");
  cLit(bPtr, "static inline int32_t _ms_wait64(uintptr_t p, int64_t e, int64_t t) {\n");
  cLit(bPtr, "  pthread_mutex_lock(&_ms_futex_mu);\n  int32_t res = 0;\n");
  cLit(bPtr, "  if (__atomic_load_n((int64_t*)p, __ATOMIC_SEQ_CST) != e) res = 1;\n");
  cLit(bPtr, "  else if (t >= 0) {\n    struct timespec ts; clock_gettime(CLOCK_REALTIME, &ts);\n");
  cLit(bPtr, "    ts.tv_sec += (time_t)(t / 1000000000LL); ts.tv_nsec += (long)(t % 1000000000LL);\n");
  cLit(bPtr, "    if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }\n");
  cLit(bPtr, "    if (pthread_cond_timedwait(&_ms_futex_cv, &_ms_futex_mu, &ts) == ETIMEDOUT) res = 2;\n");
  cLit(bPtr, "  } else pthread_cond_wait(&_ms_futex_cv, &_ms_futex_mu);\n");
  cLit(bPtr, "  pthread_mutex_unlock(&_ms_futex_mu);\n  return res;\n}\n");
  cLit(bPtr, "static inline int32_t _ms_notify(uintptr_t p, int32_t c) {\n");
  cLit(bPtr, "  (void)p; pthread_mutex_lock(&_ms_futex_mu);\n");
  cLit(bPtr, "  if (c < 0 || c > 1) pthread_cond_broadcast(&_ms_futex_cv);\n");
  cLit(bPtr, "  else if (c == 1) pthread_cond_signal(&_ms_futex_cv);\n");
  cLit(bPtr, "  pthread_mutex_unlock(&_ms_futex_mu);\n  return c < 0 ? 1 : c;\n}\n");
  cLit(bPtr, "#endif\n");
  cLit(bPtr, "typedef struct { int32_t (*fn)(uintptr_t); uintptr_t arg; } _MsThreadArg;\n");
  cLit(bPtr, "static void* _ms_thread_trampoline(void* p) { _MsThreadArg a = *(_MsThreadArg*)p; free(p); a.fn(a.arg); return NULL; }\n");
  cLit(bPtr, "static inline int32_t _ms_thread_spawn(int32_t (*fn)(uintptr_t), uintptr_t stackTop, uintptr_t argPtr) {\n");
  cLit(bPtr, "  (void)stackTop;\n  _MsThreadArg* a = (_MsThreadArg*)malloc(sizeof(_MsThreadArg));\n  if (!a) return -1;\n");
  cLit(bPtr, "  a->fn = fn; a->arg = argPtr; pthread_t th;\n");
  cLit(bPtr, "  if (pthread_create(&th, NULL, _ms_thread_trampoline, a) != 0) { free(a); return -1; }\n");
  cLit(bPtr, "  pthread_detach(th);\n");
  cLit(bPtr, "  int32_t h = (int32_t)((uintptr_t)th & 0x7fffffffu);\n  return h > 0 ? h : 1;\n}\n");
  cLit(bPtr, "int32_t ms_main(void);\n");
  cLit(bPtr, "int main(int argc, char** argv) { ms_argc = argc > 1 ? argc - 1 : 0; ms_argv = argc > 1 ? argv + 1 : NULL; return ms_main(); }\n");
  cLit(bPtr, "static inline uintptr_t __ms_sym_ptr(void) { return 0; }\n");
  cLit(bPtr, "static inline int32_t __ms_sym_count(void) { return 0; }\n");
  cLit(bPtr, "static inline uintptr_t __ms_prop_ptr(void) { return 0; }\n");
  cLit(bPtr, "static inline int32_t __ms_prop_count(void) { return 0; }\n");
  cLit(bPtr, "static inline uintptr_t __ms_ann_ptr(void) { return 0; }\n");
  cLit(bPtr, "static inline int32_t __ms_ann_count(void) { return 0; }\n");
  cLit(bPtr, "static inline double ms_f64_bits(uint32_t lo, uint32_t hi) {\n");
  cLit(bPtr, "  uint64_t u = ((uint64_t)hi << 32) | (uint64_t)lo;\n");
  cLit(bPtr, "  double d; memcpy(&d, &u, 8); return d;\n}\n\n");
  }

  // Emit structs/entities (named + anonymous JSONiq records)
  let stPtr: usize = ctx.firstStruct;
  while (stPtr != 0) {
    let st: StructInfo = changetype<StructInfo>(stPtr);
    cLit(bPtr, "struct ");
    if (st.nameLen > 0) {
      cBytes(bPtr, st.namePtr, st.nameLen);
    } else {
      cLit(bPtr, "_anon_");
      cInt(bPtr, st.id);
    }
    cLit(bPtr, " {\n");
    let fPtr: usize = st.firstField;
    while (fPtr != 0) {
      let fi: FieldInfo = changetype<FieldInfo>(fPtr);
      cLit(bPtr, "  ");
      cFieldType(bPtr, progPtr, fi.typeId);
      cByte(bPtr, 32);
      cBytes(bPtr, fi.namePtr, fi.nameLen);
      cLit(bPtr, ";\n");
      fPtr = fi.next;
    }
    cLit(bPtr, "};\n\n");
    stPtr = st.next;
  }
  let cur: usize = 0;

  // Emit forward declarations
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      cType(bPtr, progPtr, d.resolvedType);
      cByte(bPtr, 32);
      if (isMainName(d.namePtr, d.nameLen)) cLit(bPtr, "ms_main");
      else cBytes(bPtr, d.namePtr, d.nameLen);
      cByte(bPtr, 40);
      let p: usize = d.firstChild;
      if (p == 0) cLit(bPtr, "void");
      while (p != 0) {
        let pn: AstNode = changetype<AstNode>(p);
        cType(bPtr, progPtr, pn.resolvedType);
        if (pn.next != 0) cLit(bPtr, ", ");
        p = pn.next;
      }
      cLit(bPtr, ");\n");
    }
    cur = d.next;
  }

  // Emit globals
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_GLOBAL_LET) {
      cLit(bPtr, "static ");
      cType(bPtr, progPtr, d.resolvedType);
      cByte(bPtr, 32);
      cBytes(bPtr, d.namePtr, d.nameLen);
      if (d.right != 0) {
        cLit(bPtr, " = ");
        emitCastForCType(bPtr, progPtr, d.resolvedType, d.right);
      }
      cLit(bPtr, ";\n");
    }
    cur = d.next;
  }

  // Emit functions
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      gCurFnRetType = d.resolvedType;
      gDeferHead = 0;
      gBlockDepth = 0;
      gLoopDepth = 0;
      gRetTmpId = 0;
      cType(bPtr, progPtr, d.resolvedType);
      cByte(bPtr, 32);
      if (isMainName(d.namePtr, d.nameLen)) cLit(bPtr, "ms_main");
      else cBytes(bPtr, d.namePtr, d.nameLen);
      cByte(bPtr, 40);
      let p: usize = d.firstChild;
      if (p == 0) cLit(bPtr, "void");
      while (p != 0) {
        let pn: AstNode = changetype<AstNode>(p);
        cType(bPtr, progPtr, pn.resolvedType);
        cByte(bPtr, 32);
        cBytes(bPtr, pn.namePtr, pn.nameLen);
        p = pn.next;
        if (p != 0) cLit(bPtr, ", ");
      }
      cLit(bPtr, ") ");
      // Pre-declare any block-parameter locals at top of function body
      let hasLblParams: bool = false;
      let sc: usize = changetype<AstNode>(d.right).firstChild;
      while (sc != 0) {
        let sn: AstNode = changetype<AstNode>(sc);
        if (sn.kind == NK_LABEL && sn.firstChild != 0) { hasLblParams = true; break; }
        sc = sn.next;
      }
      if (hasLblParams) {
        cLit(bPtr, "{\n");
        sc = changetype<AstNode>(d.right).firstChild;
        while (sc != 0) {
          let sn: AstNode = changetype<AstNode>(sc);
          if (sn.kind == NK_LABEL) {
            let lp: usize = sn.firstChild;
            while (lp != 0) {
              let lpn: AstNode = changetype<AstNode>(lp);
              cType(bPtr, progPtr, lpn.resolvedType);
              cByte(bPtr, 32);
              cBytes(bPtr, lpn.namePtr, lpn.nameLen);
              cLit(bPtr, ";\n");
              lp = lpn.next;
            }
          }
          sc = sn.next;
        }
        emitCStmt(bPtr, progPtr, d.right);
        cLit(bPtr, "}\n");
      } else {
        emitCStmt(bPtr, progPtr, d.right);
      }
      cByte(bPtr, 10);
    }
    cur = d.next;
  }

  let out: Buf = changetype<Buf>(bPtr);
  host_write_file(outPath, outLen, out.data, out.len);
  return 0;
}
