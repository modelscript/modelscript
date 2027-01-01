// SPDX-License-Identifier: AGPL-3.0-or-later
// Typed HIR -> Canonical SoA Structured SSA MIR lowerer.
// Zero generics; lowers every post-check HIR NodeKind into strictly-typed
// REG_SEQ MIR with stack-slotted locals, explicit coercions, SSA block params
// for short-circuit && / || and ternaries, LocTable entries, and SHA-256 hashes.
import {
  alloc,
  scratchAlloc,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
} from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, BLOCK_FLAG_THREADED, NodeKind, PARAM_FLAG_NOALIAS } from "../ir/ast";
import { CheckContext } from "../ir/symbols";
import { getEmitBoundsCheck, getSanitizeOverflow, isFlat64 } from "../emit/config";
import { emitSymData, SymbolicDataOutput } from "../emit/symbolic";
import { evalConstI32, evalConstI64 } from "../emit/config";
import { getWasmGcNative } from "./alloc-config";
import { isNativeGcMode } from "./mir-opt/gc-lower";
import {
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_CAS,
  BUILTIN_ATOMIC_CAS_WEAK,
  BUILTIN_ATOMIC_LOAD,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_STORE,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_WAIT,
  BUILTIN_ATOMIC_WAIT64,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_CHANGETYPE,
  BUILTIN_CT_DECLASSIFY_I32,
  BUILTIN_FENCE,
  BUILTIN_FN_ADDR,
  BUILTIN_INLINE_ASM,
  BUILTIN_LOAD,
  BUILTIN_LONGJMP,
  BUILTIN_MEM_COPY,
  BUILTIN_MEM_FILL,
  BUILTIN_MEM_GROW,
  BUILTIN_MEM_ZEROIZE,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_MS_PROP_COUNT,
  BUILTIN_MS_PROP_PTR,
  BUILTIN_MS_SYM_COUNT,
  BUILTIN_MS_SYM_PTR,
  BUILTIN_SELECT_CT_I32,
  BUILTIN_SETJMP,
  BUILTIN_STORE,
  BUILTIN_SUBGROUP_BALLOT,
  BUILTIN_SUBGROUP_REDUCE_ADD_F32,
  BUILTIN_SUBGROUP_SHUFFLE_F32,
  BUILTIN_THREAD_SPAWN,
  BUILTIN_TRAP,
  BUILTIN_VA_ARG,
  BUILTIN_VA_END,
  BUILTIN_VA_START,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
  BUILTIN_WORKGROUP_BARRIER,
  FieldInfo,
  FunctionInfo,
  GlobalInfo,
  arrayElemType,
  isArrayType,
  isFamType,
  isFnType,
  isHalfFloatType,
  isInt128Type,
  isNullableType,
  isPtrType,
  isReadonlyPtr,
  isStructId,
  ptrElemType,
  StringLiteralEntry,
  StructInfo,
  TY_BF16,
  TY_BOOL,
  TY_F16,
  TY_F32,
  TY_F32X4,
  TY_F64,
  TY_F64X2,
  TY_I128,
  TY_I16,
  TY_I32,
  TY_I32X4,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_NULL,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U128,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_V128,
  TY_VOID,
  unwrapNullable,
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
import { MirFunc, MirModule } from "../ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../ir/mir-builder";
import { mirAnalyzeFunc } from "../ir/mir-cfg";
import { decodeMirFuncByIndex, MirModuleIndex } from "../ir/mir-codec";
import { computeFnBodyHash } from "../module/query-driver";
import { clearMirOptSplicedMask, setMirOptSplicedMask } from "./mir-opt/mir-opt";
import {
  AS_GENERIC,
  AS_GLOBAL,
  AS_STACK,
  AS_THREAD_LOCAL,
  AS_WORKGROUP,
  CAST_BITCAST,
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_FPTRUNC,
  CAST_INTTOPTR,
  CAST_PTRTOINT,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
  CC_DEFAULT,
  CC_KERNEL,
  EFF_ALL,
  EFF_NONE,
  IF_ATOMIC_WEAK,
  IF_CONST_TIME,
  IF_MO_ACQ_REL,
  IF_VOLATILE,
  MO_ACQ,
  MO_ACQ_REL,
  MO_REL,
  MO_RELAXED,
  MO_SEQ_CST,
  OVF_TRAP,
  LINK_EXPORT,
  LINK_IMPORT,
  LINK_INTERNAL,
  LINK_WEAK,
  CC_C,
  CC_INTERRUPT,
  CC_STDCALL,
  CC_SYSV,
  CC_WIN64,
  FN_FLAG_HIDDEN,
  FN_FLAG_NAKED,
  FN_FLAG_NORETURN,
  FN_FLAG_USED,
  FN_FLAG_VARIADIC,
  VF_CONST,
  VF_NOALIAS,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMUL,
  MIR_OP_FN_ADDR,
  MIR_OP_FNEG,
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VEC,
  REG_SEQ,
  REPR_DEFAULT,
  REPR_MMIO,
  REPR_PACKED,
  SEC_SECRET,
  SG_BALLOT,
  SG_REDUCE_ADD_F32,
  SG_SHUFFLE_F32,
  TERM_RET,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F32X4,
  TY_MIR_F64,
  TY_MIR_F64X2,
  TY_MIR_I16,
  TY_MIR_I32,
  TY_MIR_I32X4,
  TY_MIR_I64,
  TY_MIR_I64X2,
  TY_MIR_I8,
  TY_MIR_PTR_U8,
  TY_MIR_U16,
  TY_MIR_U32,
  TY_MIR_U64,
  TY_MIR_U8,
  TY_MIR_USIZE,
  TY_MIR_V128,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VEC_EXTRACT,
  VEC_LOAD_128,
  VEC_SPLAT,
  VEC_STORE_128,
} from "../ir/mir-types";

const MAX_LOOP_STACK: i32 = 64;
const MAX_LABEL_ENTRIES: i32 = 256;

function evalConstF64(node: AstNode?): f64 {
  if (node == null) return 0.0;
  let n: AstNode? = node;
  while (n != null && n.kind == NodeKind.Cast) n = n.left;
  if (n == null) return 0.0;
  if (n.kind == NodeKind.Float) return n.getFloatVal();
  if (n.kind == NodeKind.Int) {
    let iv = n.intVal64 if n.intVal64 != (0 as i64) else (n.intVal as i64);
    return iv as f64;
  }
  if (n.kind == NodeKind.Unary) {
    if (n.op == TK_MINUS) return -evalConstF64(n.left);
    if (n.op == TK_PLUS) return evalConstF64(n.left);
  }
  if (n.kind == NodeKind.Binary) {
    let l = evalConstF64(n.left);
    let r = evalConstF64(n.right);
    if (n.op == TK_PLUS) return l + r;
    if (n.op == TK_MINUS) return l - r;
    if (n.op == TK_STAR) return l * r;
    if (n.op == TK_SLASH) return l / r;
  }
  return evalConstI64(n, 0) as f64;
}

function isExplicitManagedDecl(decl: AstNode?): bool {
  if (decl == null) return false;
  return (decl.intVal & 2) != 0;
}

function hasReprC(decl: AstNode?): bool {
  if (decl == null) return false;
  let an = decl.extra;
  while (an != null) {
    if (bytesSliceEqual(an.namePtr, an.nameLen, "repr" as usize, 4)) {
      let arg = an.firstChild;
      while (arg != null) {
        if (
          (arg.kind == NodeKind.Ident || arg.kind == NodeKind.Str) &&
          arg.nameLen == 1 &&
          bytesSliceEqual(arg.namePtr, 1, "C" as usize, 1)
        ) {
          return true;
        }
        arg = arg.next;
      }
    }
    an = an.next;
  }
  return false;
}

class HirToMirLowerer {
  mod: MirModule;
  ctx: CheckContext;
  prog: AstNode;
  bld: MirBuilder;
  fn: MirFunc;

  // Symbolic metadata block addresses/counts (populated when ctx.symBlockCount > 0)
  symPtrAddr: usize;
  symCount: i32;
  propPtrAddr: usize;
  propCount: i32;
  annPtrAddr: usize;
  annCount: i32;

  // Map structId -> MirTypeId (MIR_TY_STRUCT)
  structMirTys: i32*;
  zstStructs: u8*;
  structCount: i32;

  // Map dataOffset -> canonical strId & offset for deduplicated string literals
  strOffsets: i32*;
  strCanonIds: i32*;
  strCanonOffsets: i32*;
  strOffBuckets: i32*;
  strOffNext: i32*;
  strOffMask: i32;
  strCount: i32;

  // Per-function local slot ValIds & MirTypes
  localSlotVals: i32*;
  localMirTys: i32*;
  localSlotCap: i32;
  maxLocal: i32;

  // Loop break/continue target stack
  loopLblPtr: usize*;
  loopLblLen: i32*;
  loopBreakBlk: i32*;
  loopContBlk: i32*;
  loopDepth: i32;

  // Explicit Label/Jump map
  lblPtr: usize*;
  lblLen: i32*;
  lblBlk: i32*;
  lblCount: i32;

  // Scratch arg buffer for calls/builtin
  callArgBuf: i32*;
  callArgCap: i32;
  fnByIdx: usize*;
  fnByIdxCount: i32;
  orderedStructs: usize*;
  curFnRetValSize: i32;
  curFnRetHirTy: i32;
  curFnVaPtrParamVal: i32;
  stagingFn: MirFunc;
  lastLocFileId: i32;
  lastLocLine: i32;
  lastLocCol: i32;
  lastLocId: i32;
  inThreadedSwitch: bool;

  constructor(mod: MirModule, ctx: CheckContext, prog: AstNode) {
    this.mod = mod;
    this.ctx = ctx;
    this.prog = prog;
    this.symPtrAddr = 0;
    this.symCount = 0;
    this.propPtrAddr = 0;
    this.propCount = 0;
    this.annPtrAddr = 0;
    this.annCount = 0;
    let stagingFn = new MirFunc(-1, "" as usize, 0, TY_MIR_VOID, TY_MIR_VOID, LINK_INTERNAL, CC_DEFAULT, EFF_ALL);
    this.stagingFn = stagingFn;
    this.fn = stagingFn;
    this.bld = new MirBuilder(mod, stagingFn);
    this.lastLocFileId = -1;
    this.lastLocLine = -1;
    this.lastLocCol = -1;
    this.lastLocId = 0;

    this.structCount = ctx.structCount;
    unsafe { this.structMirTys = alloc(((ctx.structCount + 1) as usize) * 4) as i32*;
    this.zstStructs = alloc((ctx.structCount + 1) as usize) as u8*;
    for (let i = 0; i <= ctx.structCount; i += 1) {
      this.structMirTys[i] = -1;
      this.zstStructs[i] = 0u8;
    } }

    this.strOffsets = 0 as i32*;
    this.strCanonIds = 0 as i32*;
    this.strCanonOffsets = 0 as i32*;
    this.strOffBuckets = 0 as i32*;
    this.strOffNext = 0 as i32*;
    this.strOffMask = 0;
    this.strCount = 0;

    this.localSlotVals = 0 as i32*;
    this.localMirTys = 0 as i32*;
    this.localSlotCap = 0;
    this.maxLocal = -1;

    unsafe { this.loopLblPtr = alloc((MAX_LOOP_STACK as usize) * sizeof(usize)) as usize*;
    this.loopLblLen = alloc((MAX_LOOP_STACK as usize) * 4) as i32*;
    this.loopBreakBlk = alloc((MAX_LOOP_STACK as usize) * 4) as i32*;
    this.loopContBlk = alloc((MAX_LOOP_STACK as usize) * 4) as i32*; }
    this.loopDepth = 0;

    unsafe { this.lblPtr = alloc((MAX_LABEL_ENTRIES as usize) * sizeof(usize)) as usize*;
    this.lblLen = alloc((MAX_LABEL_ENTRIES as usize) * 4) as i32*;
    this.lblBlk = alloc((MAX_LABEL_ENTRIES as usize) * 4) as i32*; }
    this.lblCount = 0;

    this.callArgCap = 32;
    unsafe { this.callArgBuf = alloc(32 * 4) as i32*; }
    this.fnByIdx = 0 as usize*;
    this.fnByIdxCount = 0;
    this.orderedStructs = 0 as usize*;
    this.curFnRetValSize = 0;
    this.curFnRetHirTy = TY_VOID;
    this.curFnVaPtrParamVal = -1;
    this.inThreadedSwitch = false;
  }

  private ensureCallArgCap(n: i32): void {
    if (n <= this.callArgCap) return;
    let nc = this.callArgCap * 2;
    while (nc < n) nc = nc * 2;
    unsafe { let nb = alloc((nc as usize) * 4) as i32*;
    for (let i = 0; i < this.callArgCap; i += 1) nb[i] = this.callArgBuf[i];
    this.callArgBuf = nb; }
    this.callArgCap = nc;
  }

  private isUnsignedHirType(hirTy: i32): bool {
    let t = unwrapNullable(this.ctx.unwrapNewtype(hirTy));
    return t == TY_U8 || t == TY_U16 || t == TY_U32 || t == TY_U64 || t == TY_U128 || t == TY_USIZE || t == TY_BOOL || isPtrType(t) || isStructId(t) || t == TY_STR || t == TY_NULL;
  }

  mapHirType(hirTy: i32): i32 {
    let t = unwrapNullable(this.ctx.unwrapNewtype(hirTy));
    switch (t) {
      case TY_VOID:
      case TY_NEVER:
        return TY_MIR_VOID;
      case TY_BOOL:
        return TY_MIR_BOOL;
      case TY_I8:
        return TY_MIR_I8;
      case TY_U8:
        return TY_MIR_U8;
      case TY_I16:
        return TY_MIR_I16;
      case TY_U16:
      case TY_F16:
      case TY_BF16:
        return TY_MIR_U16;
      case TY_I32:
        return TY_MIR_I32;
      case TY_U32:
        return TY_MIR_U32;
      case TY_I64:
        return TY_MIR_I64;
      case TY_U64:
        return TY_MIR_U64;
      case TY_I128:
      case TY_U128:
        return TY_MIR_I64X2;
      case TY_USIZE:
        return TY_MIR_USIZE;
      case TY_F32:
        return TY_MIR_F32;
      case TY_F64:
        return TY_MIR_F64;
      case TY_V128:
        return TY_MIR_V128;
      case TY_F32X4:
        return TY_MIR_F32X4;
      case TY_F64X2:
        return TY_MIR_F64X2;
      case TY_I32X4:
        return TY_MIR_I32X4;
      case TY_STR:
      case TY_NULL:
        return TY_MIR_PTR_U8;
      default:
        break;
    }
    if (isStructId(t)) {
      let sid = t - TY_STRUCT_BASE;
      unsafe { if (sid >= 0 && sid < this.structCount && this.structMirTys[sid] >= 0) {
        if ((getWasmGcNative() || isNativeGcMode()) && this.mod.structIsManaged[sid] != 0u8) {
          return this.mod.internGcRefType(sid);
        }
        return this.mod.internPtrType(this.structMirTys[sid], AS_GENERIC);
      } }
      return TY_MIR_PTR_U8;
    }
    if (isPtrType(t)) {
      let elem = ptrElemType(t);
      let mElem = this.mapHirType(elem);
      if (mElem == TY_MIR_VOID) mElem = TY_MIR_U8;
      return this.mod.internPtrType(mElem, AS_GENERIC);
    }
    if (isArrayType(t) || isFamType(t)) {
      return TY_MIR_PTR_U8;
    }
    if (isFnType(t)) {
      return TY_MIR_PTR_U8 if isFlat64() else TY_MIR_I32;
    }
    // Check unit-qualified floats or compound types via physical fallback.
    let phys = this.ctx.unwrapPhysicalType(t);
    if (phys != t) return this.mapHirType(phys);
    return TY_MIR_I32;
  }

  private nodeLoc(n: AstNode?): i32 {
    if (!gEmitMirLocs || n == null) return 0;
    if (n.line <= 0 && n.fileId <= 0) return 0;
    if (n.fileId == this.lastLocFileId && n.line == this.lastLocLine && n.col == this.lastLocCol) {
      return this.lastLocId;
    }
    let id = this.mod.addLoc(n.fileId, n.line, n.col, -1);
    this.lastLocFileId = n.fileId;
    this.lastLocLine = n.line;
    this.lastLocCol = n.col;
    this.lastLocId = id;
    return id;
  }

  private emitConstZero(ty: i32, locId: i32): i32 {
    if (ty == TY_MIR_VOID) return -1;
    unsafe { let k = this.mod.tyKind[ty];
    if (k == MIR_TY_BOOL) return this.bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, locId);
    if (k == MIR_TY_F32 || k == MIR_TY_F64) return this.bld.appendInst0(MIR_OP_CONST_FLOAT, ty, 0, 0, 0 as i64, locId);
    if (k == MIR_TY_PTR || k == MIR_TY_GCREF) return this.bld.appendInst0(MIR_OP_CONST_NULL, ty, 0, 0, 0 as i64, locId);
    if (k == MIR_TY_VEC) {
      let laneTy = TY_MIR_F64 if ty == TY_MIR_F64X2 else (TY_MIR_F32 if ty == TY_MIR_F32X4 else (TY_MIR_I64 if ty == TY_MIR_I64X2 else TY_MIR_I32));
      let z = this.emitConstZero(laneTy, locId);
      return this.bld.appendInst1(MIR_OP_VEC_OP, ty, 0, VEC_SPLAT, 0 as i64, locId, z);
    } }
    return this.bld.appendInst0(MIR_OP_CONST_INT, ty, 0, 0, 0 as i64, locId);
  }

  private emitCoerce(val: i32, srcTy: i32, dstTy: i32, locId: i32): i32 {
    if (dstTy == TY_MIR_VOID) return -1;
    if (val < 0 || srcTy == TY_MIR_VOID) return this.emitConstZero(dstTy, locId);
    if (this.mod.typeEquals(srcTy, dstTy)) return val;
    let mod = this.mod;
    unsafe { let sk = mod.tyKind[srcTy];
    let dk = mod.tyKind[dstTy];
    let sb = mod.tyBits[srcTy];
    let db = mod.tyBits[dstTy];
    let sSigned = mod.tyLenOrRank[srcTy] != 0;
    let dSigned = mod.tyLenOrRank[dstTy] != 0;

    if (dk == MIR_TY_GCREF) {
      if (val >= 0 && val < this.fn.valCount) {
        let defI = this.fn.valDefInst[val];
        if (defI >= 0 && (this.fn.instOp[defI] as i32) == MIR_OP_CONST_NULL) {
          return this.bld.appendInst0(MIR_OP_CONST_NULL, dstTy, 0, 0, 0 as i64, locId);
        }
      }
      if (sk == MIR_TY_GCREF) {
        return val;
      }
    }
    let castKind = CAST_BITCAST;
    if (dk == MIR_TY_BOOL) {
      if (sk == MIR_TY_F32 || sk == MIR_TY_F64) {
        let z = this.bld.appendInst0(MIR_OP_CONST_FLOAT, srcTy, 0, 0, 0 as i64, locId);
        return this.bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, val, z);
      }
      if (sk == MIR_TY_PTR || sk == MIR_TY_GCREF) {
        let nz = this.bld.appendInst0(MIR_OP_CONST_NULL, srcTy, 0, 0, 0 as i64, locId);
        return this.bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, val, nz);
      }
      let z = this.bld.appendInst0(MIR_OP_CONST_INT, srcTy, 0, 0, 0 as i64, locId);
      return this.bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, val, z);
    } else if (sk == MIR_TY_BOOL && dk == MIR_TY_INT) {
      castKind = CAST_ZEXT;
    } else if (sk == MIR_TY_INT && dk == MIR_TY_INT) {
      if (db > sb) castKind = CAST_SEXT if sSigned else CAST_ZEXT;
      else if (db < sb) castKind = CAST_TRUNC;
      else castKind = CAST_BITCAST;
    } else if (sk == MIR_TY_PTR && dk == MIR_TY_INT) {
      castKind = CAST_PTRTOINT;
    } else if ((sk == MIR_TY_INT || sk == MIR_TY_BOOL) && dk == MIR_TY_PTR) {
      castKind = CAST_INTTOPTR;
    } else if (sk == MIR_TY_PTR && dk == MIR_TY_PTR) {
      castKind = CAST_BITCAST;
    } else if (sk == MIR_TY_PTR && (dk == MIR_TY_F32 || dk == MIR_TY_F64)) {
      castKind = CAST_UITOFP;
    } else if ((sk == MIR_TY_F32 || sk == MIR_TY_F64) && dk == MIR_TY_PTR) {
      castKind = CAST_FPTOUI;
    } else if ((sk == MIR_TY_INT || sk == MIR_TY_BOOL) && (dk == MIR_TY_F32 || dk == MIR_TY_F64)) {
      castKind = CAST_SITOFP if sSigned else CAST_UITOFP;
    } else if ((sk == MIR_TY_F32 || sk == MIR_TY_F64) && dk == MIR_TY_INT) {
      castKind = CAST_FPTOSI if dSigned else CAST_FPTOUI;
    } else if (sk == MIR_TY_F32 && dk == MIR_TY_F64) {
      castKind = CAST_FPEXT;
    } else if (sk == MIR_TY_F64 && dk == MIR_TY_F32) {
      castKind = CAST_FPTRUNC;
    }
    if (dSigned && sSigned && castKind == CAST_BITCAST) {
      castKind = CAST_BITCAST;
    }
    return this.bld.appendInst1(MIR_OP_CAST, dstTy, 0, castKind, 0 as i64, locId, val); }
  }

  private emitF32BitConst(bits: u32, locId: i32): i32 {
    let iv = this.bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, bits as i64, locId);
    return this.bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_BITCAST, 0 as i64, locId, iv);
  }

  private emitBf16ToF32(u16Val: i32, locId: i32): i32 {
    let bld = this.bld;
    let u32v = this.emitCoerce(u16Val, TY_MIR_U16, TY_MIR_U32, locId);
    let c16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, locId);
    let sh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U32, 0, 0, 0 as i64, locId, u32v, c16);
    return bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_BITCAST, 0 as i64, locId, sh);
  }

  private emitF32ToBf16(f32Val: i32, locId: i32): i32 {
    let bld = this.bld;
    let bits = bld.appendInst1(MIR_OP_CAST, TY_MIR_U32, 0, CAST_BITCAST, 0 as i64, locId, f32Val);
    let c16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, locId);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 1 as i64, locId);
    let c7fff = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7fff as i64, locId);
    let cAbs = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7fffffff as i64, locId);
    let cInf = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7f800000 as i64, locId);
    let cQnan = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x0040 as i64, locId);
    let top = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, locId, bits, c16);
    let lsb = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, top, c1);
    let r0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, locId, bits, c7fff);
    let r1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, locId, r0, lsb);
    let bf32 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, locId, r1, c16);
    let abs32 = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, bits, cAbs);
    let isNan = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGT, 0 as i64, locId, abs32, cInf);
    let nanBf32 = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, top, cQnan);
    let sel32 = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, isNan, nanBf32, bf32);
    return bld.appendInst1(MIR_OP_CAST, TY_MIR_U16, 0, CAST_TRUNC, 0 as i64, locId, sel32);
  }

  private emitF16ToF32(u16Val: i32, locId: i32): i32 {
    let bld = this.bld;
    let h = this.emitCoerce(u16Val, TY_MIR_U16, TY_MIR_U32, locId);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0 as i64, locId);
    let c10 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 10 as i64, locId);
    let c13 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 13 as i64, locId);
    let c16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, locId);
    let c23 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 23 as i64, locId);
    let c31 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 31 as i64, locId);
    let c112 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 112 as i64, locId);
    let cSign = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x8000 as i64, locId);
    let cMant = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x03ff as i64, locId);
    let cInf = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7f800000 as i64, locId);
    let cQnan = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x00400000 as i64, locId);

    let s16 = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, h, cSign);
    let sign32 = bld.appendInst2(MIR_OP_SHL, TY_MIR_U32, 0, 0, 0 as i64, locId, s16, c16);
    let expSh = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, locId, h, c10);
    let exp = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, expSh, c31);
    let mant = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, h, cMant);
    let mantSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U32, 0, 0, 0 as i64, locId, mant, c13);

    // Normal: sign32 | ((exp + 112) << 23) | (mant << 13)
    let expN = bld.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, locId, exp, c112);
    let expNSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U32, 0, 0, 0 as i64, locId, expN, c23);
    let n0 = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, sign32, expNSh);
    let normBits = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, n0, mantSh);

    // Inf/NaN (exp == 31)
    let isInfNan = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, exp, c31);
    let hasMant = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, mant, c0);
    let qBit = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, hasMant, cQnan, c0);
    let i0 = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, sign32, cInf);
    let i1 = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, i0, mantSh);
    let infNanBits = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, i1, qBit);

    // Zero / subnormal (exp == 0): sign32 | bitcast(uitofp(mant) * 2^-24)
    let isZeroSub = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, exp, c0);
    let mantF = bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_UITOFP, 0 as i64, locId, mant);
    let scaleSub = this.emitF32BitConst(0x33800000 as u32, locId);
    let subF = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F32, 0, 0, 0 as i64, locId, mantF, scaleSub);
    let subU = bld.appendInst1(MIR_OP_CAST, TY_MIR_U32, 0, CAST_BITCAST, 0 as i64, locId, subF);
    let subBits = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, sign32, subU);

    let sel1 = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, isInfNan, infNanBits, normBits);
    let resBits = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, isZeroSub, subBits, sel1);
    return bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_BITCAST, 0 as i64, locId, resBits);
  }

  private emitF32ToF16(f32Val: i32, locId: i32): i32 {
    let bld = this.bld;
    let bits = bld.appendInst1(MIR_OP_CAST, TY_MIR_U32, 0, CAST_BITCAST, 0 as i64, locId, f32Val);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 1 as i64, locId);
    let c13 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 13 as i64, locId);
    let c16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, locId);
    let cSign = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x8000 as i64, locId);
    let cAbs = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7fffffff as i64, locId);
    let cOv = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x47800000 as i64, locId);
    let cInf32 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7f800000 as i64, locId);
    let cInf16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7c00 as i64, locId);
    let cNan16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x7e00 as i64, locId);
    let cMinNorm = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x38800000 as i64, locId);
    let cBias = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x38000000 as i64, locId);
    let cRnd = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0x0fff as i64, locId);

    let top = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, locId, bits, c16);
    let sign16 = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, top, cSign);
    let abs32 = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, bits, cAbs);

    // Overflow / Inf / NaN
    let isOv = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, locId, abs32, cOv);
    let isNan = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGT, 0 as i64, locId, abs32, cInf32);
    let ovMag = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, isNan, cNan16, cInf16);

    // Normal: RNE rounding
    let nSh = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, locId, abs32, c13);
    let lsb = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, locId, nSh, c1);
    let r0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, locId, abs32, cRnd);
    let r1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, locId, r0, lsb);
    let r2 = bld.appendInst2(MIR_OP_SUB, TY_MIR_U32, 0, 0, 0 as i64, locId, r1, cBias);
    let normMag = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, locId, r2, c13);

    // Subnormal / underflow: fptoui(absF * 2^24 + 0.5f)
    let isSub = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULT, 0 as i64, locId, abs32, cMinNorm);
    let absF = bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_BITCAST, 0 as i64, locId, abs32);
    let scaleUp = this.emitF32BitConst(0x4b800000 as u32, locId);
    let scaled = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F32, 0, 0, 0 as i64, locId, absF, scaleUp);
    let halfF = this.emitF32BitConst(0x3f000000 as u32, locId);
    let roundedSub = bld.appendInst2(MIR_OP_FADD, TY_MIR_F32, 0, 0, 0 as i64, locId, scaled, halfF);
    let subMag = bld.appendInst1(MIR_OP_CAST, TY_MIR_U32, 0, CAST_FPTOUI, 0 as i64, locId, roundedSub);

    let selSub = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, isSub, subMag, normMag);
    let mag16 = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U32, 0, 0, 0 as i64, locId, isOv, ovMag, selSub);
    let combined = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, locId, sign16, mag16);
    return bld.appendInst1(MIR_OP_CAST, TY_MIR_U16, 0, CAST_TRUNC, 0 as i64, locId, combined);
  }

  private extract128Lo(v: i32, locId: i32): i32 {
    let loI = this.bld.appendInst1(MIR_OP_VEC_OP, TY_MIR_I64, 0, VEC_EXTRACT, 0 as i64, locId, v);
    return this.emitCoerce(loI, TY_MIR_I64, TY_MIR_U64, locId);
  }

  private extract128Hi(v: i32, locId: i32): i32 {
    let hiI = this.bld.appendInst1(MIR_OP_VEC_OP, TY_MIR_I64, 0, VEC_EXTRACT, 1 as i64, locId, v);
    return this.emitCoerce(hiI, TY_MIR_I64, TY_MIR_U64, locId);
  }

  private pack128(lo: i32, hi: i32, locId: i32): i32 {
    let bld = this.bld;
    let loU = this.emitCoerce(lo, this.exprMirTy(lo), TY_MIR_U64, locId);
    let hiU = this.emitCoerce(hi, this.exprMirTy(hi), TY_MIR_U64, locId);
    let slot = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 1 as i64, locId);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, slot, loU);
    let hiAddr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, locId, slot);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, hiAddr, hiU);
    return bld.appendInst1(MIR_OP_VEC_OP, TY_MIR_I64X2, 0, VEC_LOAD_128, 0 as i64, locId, slot);
  }

  private emitIntTo128(val: i32, srcMir: i32, isSigned: bool, locId: i32): i32 {
    let bld = this.bld;
    if (isSigned) {
      let loI = this.emitCoerce(val, srcMir, TY_MIR_I64, locId);
      let c63 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I64, 0, 0, 63 as i64, locId);
      let hiI = bld.appendInst2(MIR_OP_ASHR, TY_MIR_I64, 0, 0, 0 as i64, locId, loI, c63);
      return this.pack128(loI, hiI, locId);
    }
    let loU = this.emitCoerce(val, srcMir, TY_MIR_U64, locId);
    let z = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0 as i64, locId);
    return this.pack128(loU, z, locId);
  }

  private emit128Add(a: i32, b: i32, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let bLo = this.extract128Lo(b, locId);
    let bHi = this.extract128Hi(b, locId);
    let rLo = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, bLo);
    let carryB = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULT, 0 as i64, locId, rLo, aLo);
    let carry = this.emitCoerce(carryB, TY_MIR_BOOL, TY_MIR_U64, locId);
    let h0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, bHi);
    let rHi = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, h0, carry);
    return this.pack128(rLo, rHi, locId);
  }

  private emit128Sub(a: i32, b: i32, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let bLo = this.extract128Lo(b, locId);
    let bHi = this.extract128Hi(b, locId);
    let rLo = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, bLo);
    let borrowB = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULT, 0 as i64, locId, aLo, bLo);
    let borrow = this.emitCoerce(borrowB, TY_MIR_BOOL, TY_MIR_U64, locId);
    let h0 = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, bHi);
    let rHi = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, h0, borrow);
    return this.pack128(rLo, rHi, locId);
  }

  private emit128Neg(a: i32, locId: i32): i32 {
    let z = this.bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0 as i64, locId);
    let z128 = this.pack128(z, z, locId);
    return this.emit128Sub(z128, a, locId);
  }

  private emit128BitNot(a: i32, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let rLo = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo);
    let rHi = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi);
    return this.pack128(rLo, rHi, locId);
  }

  private emit128Bitwise(mop: i32, a: i32, b: i32, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let bLo = this.extract128Lo(b, locId);
    let bHi = this.extract128Hi(b, locId);
    let rLo = bld.appendInst2(mop, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, bLo);
    let rHi = bld.appendInst2(mop, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, bHi);
    return this.pack128(rLo, rHi, locId);
  }

  private emit128Mul(a: i32, b: i32, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let bLo = this.extract128Lo(b, locId);
    let bHi = this.extract128Hi(b, locId);
    let c32 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 32 as i64, locId);
    let mask = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0xffffffff as i64, locId);
    let a0 = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, mask);
    let a1 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, c32);
    let b0 = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, bLo, mask);
    let b1 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, bLo, c32);
    let p00 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U64, 0, 0, 0 as i64, locId, a0, b0);
    let p01 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U64, 0, 0, 0 as i64, locId, a0, b1);
    let p10 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U64, 0, 0, 0 as i64, locId, a1, b0);
    let p11 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U64, 0, 0, 0 as i64, locId, a1, b1);
    let p00Hi = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, p00, c32);
    let p01Lo = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, p01, mask);
    let p10Lo = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, p10, mask);
    let m0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, p00Hi, p01Lo);
    let mid = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, m0, p10Lo);
    let p00Lo = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, p00, mask);
    let midLo = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, mid, c32);
    let mulLo = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, p00Lo, midLo);
    let p01Hi = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, p01, c32);
    let p10Hi = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, p10, c32);
    let midHi = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, mid, c32);
    let h0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, p11, p01Hi);
    let h1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, h0, p10Hi);
    let mulHi = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, h1, midHi);
    let c1 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, bHi);
    let c2 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, bLo);
    let rHi0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, mulHi, c1);
    let rHi = bld.appendInst2(MIR_OP_ADD, TY_MIR_U64, 0, 0, 0 as i64, locId, rHi0, c2);
    return this.pack128(mulLo, rHi, locId);
  }

  private emit128Shl(a: i32, shRaw: i32, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let shMir = this.exprMirTy(shRaw);
    let sU = this.extract128Lo(shRaw, locId) if shMir == TY_MIR_I64X2 else this.emitCoerce(shRaw, shMir, TY_MIR_U64, locId);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0 as i64, locId);
    let c64 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 64 as i64, locId);
    let c127 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 127 as i64, locId);
    let s = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, sU, c127);
    let isZ = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, s, c0);
    let isGe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, locId, s, c64);
    let invS = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, c64, s);
    let sSub = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, s, c64);
    let lo1 = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, s);
    let hi1a = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, s);
    let hi1b = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, invS);
    let hi1 = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, hi1a, hi1b);
    let hi2 = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, sSub);
    let loS = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isGe, c0, lo1);
    let hiS = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isGe, hi2, hi1);
    let rLo = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isZ, aLo, loS);
    let rHi = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isZ, aHi, hiS);
    return this.pack128(rLo, rHi, locId);
  }

  private emit128Shr(a: i32, shRaw: i32, isSigned: bool, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let aHiS = this.emitCoerce(aHi, TY_MIR_U64, TY_MIR_I64, locId);
    let shMir = this.exprMirTy(shRaw);
    let sU = this.extract128Lo(shRaw, locId) if shMir == TY_MIR_I64X2 else this.emitCoerce(shRaw, shMir, TY_MIR_U64, locId);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0 as i64, locId);
    let c63 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I64, 0, 0, 63 as i64, locId);
    let c64 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 64 as i64, locId);
    let c127 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 127 as i64, locId);
    let s = bld.appendInst2(MIR_OP_AND, TY_MIR_U64, 0, 0, 0 as i64, locId, sU, c127);
    let isZ = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, s, c0);
    let isGe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, locId, s, c64);
    let invS = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, c64, s);
    let sSub = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, s, c64);
    let lo1a = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, aLo, s);
    let lo1b = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, invS);
    let lo1 = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, lo1a, lo1b);
    let sI = this.emitCoerce(s, TY_MIR_U64, TY_MIR_I64, locId) if isSigned else s;
    let sSubI = this.emitCoerce(sSub, TY_MIR_U64, TY_MIR_I64, locId) if isSigned else sSub;
    let hi1 = bld.appendInst2(MIR_OP_ASHR, TY_MIR_I64, 0, 0, 0 as i64, locId, aHiS, sI) if isSigned else bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, s);
    let hi1U = this.emitCoerce(hi1, TY_MIR_I64, TY_MIR_U64, locId) if isSigned else hi1;
    let lo2 = bld.appendInst2(MIR_OP_ASHR, TY_MIR_I64, 0, 0, 0 as i64, locId, aHiS, sSubI) if isSigned else bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, aHi, sSub);
    let lo2U = this.emitCoerce(lo2, TY_MIR_I64, TY_MIR_U64, locId) if isSigned else lo2;
    let hi2U = this.emitCoerce(bld.appendInst2(MIR_OP_ASHR, TY_MIR_I64, 0, 0, 0 as i64, locId, aHiS, c63), TY_MIR_I64, TY_MIR_U64, locId) if isSigned else c0;
    let loS = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isGe, lo2U, lo1);
    let hiS = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isGe, hi2U, hi1U);
    let rLo = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isZ, aLo, loS);
    let rHi = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, isZ, aHi, hiS);
    return this.pack128(rLo, rHi, locId);
  }

  private emit128Cmp(op: i32, a: i32, b: i32, isSigned: bool, locId: i32): i32 {
    let bld = this.bld;
    let aLo = this.extract128Lo(a, locId);
    let aHi = this.extract128Hi(a, locId);
    let bLo = this.extract128Lo(b, locId);
    let bHi = this.extract128Hi(b, locId);
    let eqHi = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, aHi, bHi);
    let eqLo = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, aLo, bLo);
    if (op == TK_EQEQ) return bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, locId, eqHi, eqLo);
    if (op == TK_NEQ) {
      let eq = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, locId, eqHi, eqLo);
      return bld.appendInst1(MIR_OP_LNOT, TY_MIR_BOOL, 0, 0, 0 as i64, locId, eq);
    }
    let isGt = op == TK_GT || op == TK_LTE;
    let hiCc = (MIR_CC_SGT if isSigned else MIR_CC_UGT) if isGt else (MIR_CC_SLT if isSigned else MIR_CC_ULT);
    let loCc = MIR_CC_UGT if isGt else MIR_CC_ULT;
    let cmpHi = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, hiCc, 0 as i64, locId, aHi, bHi);
    let cmpLo = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, loCc, 0 as i64, locId, aLo, bLo);
    let tie = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, locId, eqHi, cmpLo);
    let strictRes = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, locId, cmpHi, tie);
    if (op == TK_LTE || op == TK_GTE) {
      return bld.appendInst1(MIR_OP_LNOT, TY_MIR_BOOL, 0, 0, 0 as i64, locId, strictRes);
    }
    return strictRes;
  }

  private emit128DivRem(a: i32, b: i32, isSigned: bool, isRem: bool, locId: i32): i32 {
    let bld = this.bld;
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0 as i64, locId);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 1 as i64, locId);
    let c63 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 63 as i64, locId);
    let aLo0 = this.extract128Lo(a, locId);
    let aHi0 = this.extract128Hi(a, locId);
    let bLo0 = this.extract128Lo(b, locId);
    let bHi0 = this.extract128Hi(b, locId);

    // Trap on divide by zero
    let bOr = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, bLo0, bHi0);
    let bZero = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, bOr, c0);
    let srcBlk = bld.curBlock;
    let trapBlk = bld.addBlock(this.fn.rootRegion);
    let goBlk = bld.addBlock(this.fn.rootRegion);
    bld.setTermBr(srcBlk, bZero, trapBlk, 0, 0, goBlk, 0, 0);
    bld.positionAtBlock(trapBlk);
    bld.setTermUnreachable(trapBlk);
    bld.positionAtBlock(goBlk);

    let aNeg = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, locId);
    let bNeg = aNeg;
    let uALo = aLo0;
    let uAHi = aHi0;
    let uBLo = bLo0;
    let uBHi = bHi0;
    if (isSigned) {
      aNeg = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, locId, aHi0, c0);
      bNeg = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, locId, bHi0, c0);
      let negA = this.emit128Neg(a, locId);
      let negB = this.emit128Neg(b, locId);
      uALo = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, aNeg, this.extract128Lo(negA, locId), aLo0);
      uAHi = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, aNeg, this.extract128Hi(negA, locId), aHi0);
      uBLo = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, bNeg, this.extract128Lo(negB, locId), bLo0);
      uBHi = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, bNeg, this.extract128Hi(negB, locId), bHi0);
    }

    let c128 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 128 as i64, locId);
    let ci0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, locId);
    let ci1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, locId);
    let preBlk = bld.curBlock;
    let hdrBlk = bld.addBlock(this.fn.rootRegion);
    let exitBlk = bld.addBlock(this.fn.rootRegion);

    let pI = bld.addBlockParam(hdrBlk, TY_MIR_I32);
    let pNLo = bld.addBlockParam(hdrBlk, TY_MIR_U64);
    let pNHi = bld.addBlockParam(hdrBlk, TY_MIR_U64);
    let pQLo = bld.addBlockParam(hdrBlk, TY_MIR_U64);
    let pQHi = bld.addBlockParam(hdrBlk, TY_MIR_U64);
    let pRLo = bld.addBlockParam(hdrBlk, TY_MIR_U64);
    let pRHi = bld.addBlockParam(hdrBlk, TY_MIR_U64);
    let initS = this.fn.pushArg(c128);
    this.fn.pushArg(uALo);
    this.fn.pushArg(uAHi);
    this.fn.pushArg(c0);
    this.fn.pushArg(c0);
    this.fn.pushArg(c0);
    this.fn.pushArg(c0);
    bld.setTermJmp(preBlk, hdrBlk, initS, 7);

    bld.positionAtBlock(hdrBlk);
    let topN = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, pNHi, c63);
    let nLoSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, pNLo, c1);
    let nHiSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, pNHi, c1);
    let nCarry = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, pNLo, c63);
    let nextNHi = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, nHiSh, nCarry);
    let rLoSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, pRLo, c1);
    let rLo1 = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, rLoSh, topN);
    let rHiSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, pRHi, c1);
    let rCarry = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, pRLo, c63);
    let rHi1 = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, rHiSh, rCarry);

    let hiGt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGT, 0 as i64, locId, rHi1, uBHi);
    let hiEq = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locId, rHi1, uBHi);
    let loGe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, locId, rLo1, uBLo);
    let tieGe = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, locId, hiEq, loGe);
    let ge = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, locId, hiGt, tieGe);

    let subLo = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, rLo1, uBLo);
    let borrowB = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULT, 0 as i64, locId, rLo1, uBLo);
    let borrow = this.emitCoerce(borrowB, TY_MIR_BOOL, TY_MIR_U64, locId);
    let subH0 = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, rHi1, uBHi);
    let subHi = bld.appendInst2(MIR_OP_SUB, TY_MIR_U64, 0, 0, 0 as i64, locId, subH0, borrow);
    let nextRLo = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, ge, subLo, rLo1);
    let nextRHi = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, ge, subHi, rHi1);
    let qBit = this.emitCoerce(ge, TY_MIR_BOOL, TY_MIR_U64, locId);
    let qLoSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, pQLo, c1);
    let nextQLo = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, qLoSh, qBit);
    let qHiSh = bld.appendInst2(MIR_OP_SHL, TY_MIR_U64, 0, 0, 0 as i64, locId, pQHi, c1);
    let qCarry = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U64, 0, 0, 0 as i64, locId, pQLo, c63);
    let nextQHi = bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, qHiSh, qCarry);
    let nextI = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, locId, pI, ci1);
    let keep = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, locId, nextI, ci0);
    let loopS = this.fn.pushArg(nextI);
    this.fn.pushArg(nLoSh);
    this.fn.pushArg(nextNHi);
    this.fn.pushArg(nextQLo);
    this.fn.pushArg(nextQHi);
    this.fn.pushArg(nextRLo);
    this.fn.pushArg(nextRHi);
    bld.setTermBr(hdrBlk, keep, hdrBlk, loopS, 7, exitBlk, 0, 0);

    bld.positionAtBlock(exitBlk);
    let rawRes = this.pack128(nextRLo, nextRHi, locId) if isRem else this.pack128(nextQLo, nextQHi, locId);
    if (!isSigned) return rawRes;
    let resNeg = aNeg if isRem else bld.appendInst2(MIR_OP_XOR, TY_MIR_BOOL, 0, 0, 0 as i64, locId, aNeg, bNeg);
    let negRes = this.emit128Neg(rawRes, locId);
    let rLo = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, resNeg, this.extract128Lo(negRes, locId), this.extract128Lo(rawRes, locId));
    let rHi = bld.appendInst3(MIR_OP_SELECT, TY_MIR_U64, 0, 0, 0 as i64, locId, resNeg, this.extract128Hi(negRes, locId), this.extract128Hi(rawRes, locId));
    return this.pack128(rLo, rHi, locId);
  }

  private emitHirCoerce(val: i32, srcHir: i32, dstHir: i32, srcMir: i32, dstMir: i32, locId: i32): i32 {
    if (dstMir == TY_MIR_VOID) return val;
    let sH = unwrapNullable(srcHir);
    let dH = unwrapNullable(dstHir);
    let s128 = isInt128Type(sH);
    let d128 = isInt128Type(dH);
    if (s128 || d128) {
      if (s128 && d128) return val;
      if (s128) {
        let lo = this.extract128Lo(val, locId);
        let hi = this.extract128Hi(val, locId);
        if (dstMir == TY_MIR_BOOL) {
          let orV = this.bld.appendInst2(MIR_OP_OR, TY_MIR_U64, 0, 0, 0 as i64, locId, lo, hi);
          let z = this.bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, 0 as i64, locId);
          return this.bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, orV, z);
        }
        unsafe { if (dstMir == TY_MIR_F32 || dstMir == TY_MIR_F64 || isHalfFloatType(dH)) {
          let hiIn = this.emitCoerce(hi, TY_MIR_U64, TY_MIR_I64, locId) if sH == TY_I128 else hi;
          let hiF = this.emitCoerce(hiIn, TY_MIR_I64 if sH == TY_I128 else TY_MIR_U64, TY_MIR_F64, locId);
          let loF = this.emitCoerce(lo, TY_MIR_U64, TY_MIR_F64, locId);
          let two64 = this.bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, 0x43f0000000000000 as i64, locId);
          let hiScaled = this.bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, locId, hiF, two64);
          let sum = this.bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, locId, hiScaled, loF);
          if (isHalfFloatType(dH)) {
            let f32v = this.emitCoerce(sum, TY_MIR_F64, TY_MIR_F32, locId);
            return this.emitF32ToF16(f32v, locId) if dH == TY_F16 else this.emitF32ToBf16(f32v, locId);
          }
          return this.emitCoerce(sum, TY_MIR_F64, dstMir, locId);
        } }
        return this.emitCoerce(lo, TY_MIR_U64, dstMir, locId);
      }
      if (isHalfFloatType(sH)) {
        let f32v = this.emitF16ToF32(val, locId) if sH == TY_F16 else this.emitBf16ToF32(val, locId);
        return this.emitIntTo128(f32v, TY_MIR_F32, dH == TY_I128, locId);
      }
      let isSignedSrc = (dH == TY_I128) if (srcMir == TY_MIR_F32 || srcMir == TY_MIR_F64) else !this.isUnsignedHirType(sH);
      return this.emitIntTo128(val, srcMir, isSignedSrc, locId);
    }
    let sHalf = isHalfFloatType(sH);
    let dHalf = isHalfFloatType(dH);
    if (!sHalf && !dHalf) return this.emitCoerce(val, srcMir, dstMir, locId);
    if (sH == dH) return val;
    if (sHalf) {
      let fv = this.emitF16ToF32(val, locId) if sH == TY_F16 else this.emitBf16ToF32(val, locId);
      if (dH == TY_F16) return this.emitF32ToF16(fv, locId);
      if (dH == TY_BF16) return this.emitF32ToBf16(fv, locId);
      return this.emitCoerce(fv, TY_MIR_F32, dstMir, locId);
    }
    let fv = this.emitCoerce(val, srcMir, TY_MIR_F32, locId);
    return this.emitF32ToF16(fv, locId) if dH == TY_F16 else this.emitF32ToBf16(fv, locId);
  }

  private findFnInfoByIdx(idx: i32): usize {
    if ((this.fnByIdx as usize) != 0 && idx >= 0 && idx < this.fnByIdxCount) {
      unsafe { return this.fnByIdx[idx]; }
    }
    let cur = this.ctx.firstFn;
    while (cur != 0) {
      unsafe {
        let fi = cur as FunctionInfo;
        if (fi.wasmIdx == idx) return cur;
        cur = fi.next;
      }
    }
    return 0;
  }

  private findStrIdByOffset(off: i32): i32 {
    if (this.strCount <= 0 || (this.strOffBuckets as usize) == 0) return -1;
    let slot = ((((off as u32) * (2654435761 as u32)) >> 16) as i32) & this.strOffMask;
    unsafe {
      let i = this.strOffBuckets[slot];
      while (i >= 0) {
        if (this.strOffsets[i] == off) return this.strCanonIds[i];
        i = this.strOffNext[i];
      }
    }
    return -1;
  }

  private findCanonStrOffset(off: i32): i32 {
    if (this.strCount <= 0 || (this.strOffBuckets as usize) == 0) return off;
    let slot = ((((off as u32) * (2654435761 as u32)) >> 16) as i32) & this.strOffMask;
    unsafe {
      let i = this.strOffBuckets[slot];
      while (i >= 0) {
        if (this.strOffsets[i] == off) return this.strCanonOffsets[i];
        i = this.strOffNext[i];
      }
    }
    return off;
  }

  private findValueStructSize(hirTy: i32): i32 {
    if (!isStructId(hirTy)) return 0;
    let targetId = hirTy - TY_STRUCT_BASE;
    if ((this.orderedStructs as usize) != 0 && targetId >= 0 && targetId < this.structCount) {
      unsafe {
        let sp = this.orderedStructs[targetId];
        if (sp == 0) return 0;
        let si = sp as StructInfo;
        return si.size if si.isValue != 0 else 0;
      }
    }
    let sc = this.ctx.firstStruct;
    while (sc != 0) {
      unsafe { let si = sc as StructInfo;
      if (si.id == targetId) {
        return si.size if si.isValue != 0 else 0;
      }
      sc = si.next; }
    }
    return 0;
  }

  private findGcFieldIdx(sIdx: i32, byteOff: i32, namePtr: usize, nameLen: i32): i32 {
    let mod = this.mod;
    if (sIdx < 0 || sIdx >= mod.structCount) return -1;
    unsafe { let fs = mod.structFieldStart[sIdx];
    let fc = mod.structFieldCount[sIdx];
    if (nameLen > 0) {
      for (let i = 0; i < fc; i += 1) {
        let fi = fs + i;
        if (mod.fieldNameLen[fi] == nameLen && bytesSliceEqual(mod.fieldNamePtr[fi], nameLen, namePtr, nameLen)) {
          return i;
        }
      }
    }
    for (let i = 0; i < fc; i += 1) {
      let fi = fs + i;
      if (mod.fieldOffset[fi] == byteOff) return i;
    } }
    return -1;
  }

  private emitJumpArgs(argHead: AstNode?, targetLabel: AstNode?, locId: i32): void {
    if (argHead == null || targetLabel == null) return;
    let n = 0;
    let cur: AstNode? = argHead;
    while (cur != null) {
      n += 1;
      cur = cur.next;
    }
    if (n <= 0) return;
    unsafe { let vals = alloc(((n + 1) as usize) * 4) as i32*;
    let bld = this.bld;
    let i = 0;
    cur = argHead;
    while (cur != null) {
      vals[i] = this.lowerExpr(cur);
      if (bld.blockIsTerminated(bld.curBlock)) return;
      i += 1;
      cur = cur.next;
    }
    let p = targetLabel.firstChild;
    let pi = 0;
    while (p != null && pi < n) {
      let lIdx = p.resolvedIdx;
      if (lIdx >= 0 && lIdx <= this.maxLocal) {
        let lTy = this.localMirTys[lIdx];
        let cv = this.emitCoerce(vals[pi], this.exprMirTy(vals[pi]), lTy, locId);
        bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[lIdx], cv);
      }
      p = p.next;
      pi += 1;
    } }
  }

  private getOrCreateLabelBlock(namePtr: usize, nameLen: i32): i32 {
    for (let i = 0; i < this.lblCount; i += 1) {
      unsafe { if (this.lblLen[i] == nameLen && bytesSliceEqual(this.lblPtr[i], nameLen, namePtr, nameLen)) {
        return this.lblBlk[i];
      } }
    }
    let prevBlk = this.bld.curBlock;
    let bid = this.bld.addBlock(this.fn.rootRegion);
    this.bld.positionAtBlock(prevBlk);
    if (this.lblCount < MAX_LABEL_ENTRIES) {
      let idx = this.lblCount;
      unsafe { this.lblPtr[idx] = namePtr;
      this.lblLen[idx] = nameLen;
      this.lblBlk[idx] = bid; }
      this.lblCount += 1;
    }
    return bid;
  }

  private findLoopTarget(namePtr: usize, nameLen: i32, isContinue: bool): i32 {
    if (nameLen > 0) {
      let i = this.loopDepth - 1;
      while (i >= 0) {
        unsafe { if (this.loopLblLen[i] == nameLen && bytesSliceEqual(this.loopLblPtr[i], nameLen, namePtr, nameLen)) {
          return this.loopContBlk[i] if isContinue else this.loopBreakBlk[i];
        } }
        i -= 1;
      }
    }
    if (this.loopDepth > 0) {
      unsafe { return this.loopContBlk[this.loopDepth - 1] if isContinue else this.loopBreakBlk[this.loopDepth - 1]; }
    }
    return -1;
  }

  private pushLoop(lblPtr: usize, lblLen: i32, breakBlk: i32, contBlk: i32): void {
    if (this.loopDepth < MAX_LOOP_STACK) {
      let i = this.loopDepth;
      unsafe { this.loopLblPtr[i] = lblPtr;
      this.loopLblLen[i] = lblLen;
      this.loopBreakBlk[i] = breakBlk;
      this.loopContBlk[i] = contBlk; }
    }
    this.loopDepth += 1;
  }

  private popLoop(): void {
    if (this.loopDepth > 0) this.loopDepth -= 1;
  }

  private scanMaxLocal(node: AstNode?): void {
    if (node == null) return;
    let k = node.kind;
    if ((k == NodeKind.Param || k == NodeKind.Let || k == NodeKind.Ident) && node.resolvedIdx >= 0) {
      if (node.resolvedIdx > this.maxLocal) this.maxLocal = node.resolvedIdx;
    }
    this.scanMaxLocal(node.left);
    this.scanMaxLocal(node.right);
    if (k != NodeKind.Cast && k != NodeKind.Ident) {
      this.scanMaxLocal(node.extra);
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanMaxLocal(ch);
      ch = ch.next;
    }
  }

  private scanLocalTypes(node: AstNode?): void {
    if (node == null) return;
    let k = node.kind;
    if ((k == NodeKind.Param || k == NodeKind.Let) && node.resolvedIdx >= 0 && node.resolvedIdx <= this.maxLocal) {
      let mt = this.mapHirType(node.resolvedType);
      unsafe { if (mt != TY_MIR_VOID) this.localMirTys[node.resolvedIdx] = mt; }
    } else if (k == NodeKind.Ident && node.resolvedIdx >= 0 && node.resolvedIdx <= this.maxLocal) {
      unsafe { if (this.localMirTys[node.resolvedIdx] == TY_MIR_VOID) {
        let mt = this.mapHirType(node.resolvedType);
        if (mt != TY_MIR_VOID) this.localMirTys[node.resolvedIdx] = mt;
      } }
    }
    this.scanLocalTypes(node.left);
    this.scanLocalTypes(node.right);
    if (k != NodeKind.Cast && k != NodeKind.Ident) {
      this.scanLocalTypes(node.extra);
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.scanLocalTypes(ch);
      ch = ch.next;
    }
  }

  private isZstHirType(hirTy: i32): bool {
    if (isNullableType(hirTy) || !isStructId(hirTy)) return false;
    let sid = hirTy - TY_STRUCT_BASE;
    if (sid < 0 || sid >= this.structCount) return false;
    unsafe { return this.zstStructs[sid] != 0u8; }
  }

  lowerModuleDecls(): void {
    let mod = this.mod;
    let ctx = this.ctx;
    let declScMark = scratchMark();
    let stgPool1Mark = scratchMarkPool(1);
    this.stagingFn.usePool1 = true;

    // 1. Register structs in canonical `st.id` order (ctx.firstStruct is prepend-ordered!).
    unsafe { let orderedStructs = scratchAlloc(((this.structCount + 1) as usize) * sizeof(usize)) as usize*;
    for (let i = 0; i <= this.structCount; i += 1) orderedStructs[i] = 0;
    let stPtr = ctx.firstStruct;
    while (stPtr != 0) {
      let st = stPtr as StructInfo;
      if (st.id >= 0 && st.id < this.structCount) {
        orderedStructs[st.id] = stPtr;
      }
      stPtr = st.next;
    }
    this.orderedStructs = orderedStructs;
    for (let i = 0; i < this.structCount; i += 1) {
      let sp = orderedStructs[i];
      if (sp == 0) {
        mod.addStruct("" as usize, 0, 0, 4, REPR_DEFAULT, 0);
        continue;
      }
      let st = sp as StructInfo;
      let repr = REPR_DEFAULT;
      if (st.isMmio != 0) repr = REPR_MMIO;
      else if (st.isPacked != 0) repr = REPR_PACKED;
      let sid = mod.addStruct(st.namePtr, st.nameLen, st.size, st.align, repr, st.isValue);
      let isManagedMir = false;
      if (st.isManaged != 0) {
        if (getWasmGcNative()) {
          isManagedMir = true;
        } else if (isNativeGcMode() && (st.nodePtr == null || st.nodePtr.fileId <= 1 || isExplicitManagedDecl(st.nodePtr))) {
          isManagedMir = true;
        }
      }
      if (isManagedMir) {
        mod.structIsManaged[sid] = 1u8;
      }
      if (sid >= 0 && sid < this.structCount) {
        this.structMirTys[sid] = mod.internStructType(sid);
      }
    }
    // Compute auto-ZST status for non-@repr("C"), non-managed, non-MMIO value structs
    // with 0 runtime fields (or recursively only non-nullable ZST struct fields).
    let zstChanged = true;
    let zstRounds = 0;
    while (zstChanged && zstRounds < 16) {
      zstChanged = false;
      zstRounds += 1;
      for (let sIdx = 0; sIdx < this.structCount; sIdx += 1) {
        if (this.zstStructs[sIdx] != 0u8) continue;
        let sp = orderedStructs[sIdx];
        if (sp == 0) continue;
        let st = sp as StructInfo;
        if (st.isValue == 0 || st.isMmio != 0 || mod.structIsManaged[sIdx] != 0u8 || st.explicitAlign > 1) continue;
        if (hasReprC(st.nodePtr)) continue;
        let allZst = true;
        let fPtr = st.firstField;
        while (fPtr != 0) {
          let f = fPtr as FieldInfo;
          if (isNullableType(f.nominalTypeId) || isNullableType(f.typeId) || isFamType(f.typeId) || !isStructId(f.typeId)) {
            allZst = false;
            break;
          }
          let fSid = f.typeId - TY_STRUCT_BASE;
          if (fSid < 0 || fSid >= this.structCount || this.zstStructs[fSid] == 0u8) {
            allZst = false;
            break;
          }
          fPtr = f.next;
        }
        if (allZst) {
          this.zstStructs[sIdx] = 1u8;
          zstChanged = true;
        }
      }
    }
    for (let sIdx = 0; sIdx < this.structCount; sIdx += 1) {
      let sp = orderedStructs[sIdx];
      if (sp == 0) continue;
      let st = sp as StructInfo;
      let isZstStruct = this.zstStructs[sIdx] != 0u8;
      let isReprC = hasReprC(st.nodePtr);
      let relayoutNativeGc = !isZstStruct && isNativeGcMode() && !getWasmGcNative() && mod.structIsManaged[sIdx] != 0u8;
      let gcCurOff = 0;
      let gcMaxAlign = 1;
      let fPtr = st.firstField;
      while (fPtr != 0) {
        let f = fPtr as FieldInfo;
        let fTy = this.mapHirType(f.typeId);
        if (fTy == TY_MIR_VOID) fTy = TY_MIR_I32;
        let fOff = f.offset;
        let fSz = f.size;
        let fIsZst = !isReprC && !isNullableType(f.nominalTypeId) && !isNullableType(f.typeId) && isStructId(f.typeId) &&
          (f.typeId - TY_STRUCT_BASE) >= 0 && (f.typeId - TY_STRUCT_BASE) < this.structCount &&
          this.zstStructs[f.typeId - TY_STRUCT_BASE] != 0u8;
        if (isZstStruct) {
          fOff = 0;
          fSz = 0;
        } else if (fIsZst) {
          fSz = 0;
          if (relayoutNativeGc) {
            fOff = gcCurOff;
          }
        } else if (relayoutNativeGc) {
          let fIsGcRef = fTy >= 0 && fTy < mod.tyCount && mod.tyKind[fTy] == MIR_TY_GCREF;
          let fAlign = 1;
          if (fIsGcRef) {
            fSz = 8;
            fAlign = 8;
          } else {
            fAlign = fSz if (fSz == 1 || fSz == 2 || fSz == 4 || fSz == 8) else (8 if fSz > 8 else 4);
            if (st.isPacked != 0) fAlign = 1;
          }
          if (st.isPacked == 0 && fAlign > gcMaxAlign) gcMaxAlign = fAlign;
          if (fAlign > 1) gcCurOff = (gcCurOff + fAlign - 1) & ~(fAlign - 1);
          fOff = gcCurOff;
          gcCurOff += fSz;
        }
        mod.addStructField(sIdx, f.namePtr, f.nameLen, fTy, fOff, fSz);
        fPtr = f.next;
      }
      if (isZstStruct) {
        mod.structAlign[sIdx] = 1;
        mod.structSize[sIdx] = 0;
      } else if (relayoutNativeGc) {
        if (gcMaxAlign < 1) gcMaxAlign = 1;
        let finalSize = gcCurOff if gcMaxAlign <= 1 else ((gcCurOff + gcMaxAlign - 1) & ~(gcMaxAlign - 1));
        if (finalSize < 8) finalSize = 8;
        mod.structAlign[sIdx] = gcMaxAlign;
        mod.structSize[sIdx] = finalSize;
      }
    } }

    // 2. Register string literals with exact deduplication
    mod.dataLen = (1024 + ctx.dataLen) if ctx.dataLen > 0 else 0;
    let sc = 0;
    let sPtr = ctx.firstStr;
    while (sPtr != 0) {
      sc += 1;
      unsafe { sPtr = (sPtr as StringLiteralEntry).next; }
    }
    this.strCount = sc;
    unsafe { this.strOffsets = alloc(((sc + 1) as usize) * 4) as i32*;
    this.strCanonIds = alloc(((sc + 1) as usize) * 4) as i32*;
    this.strCanonOffsets = alloc(((sc + 1) as usize) * 4) as i32*;
    let uniqPtr = scratchAlloc(((sc + 1) as usize) * sizeof(usize)) as usize*;
    let uniqLen = scratchAlloc(((sc + 1) as usize) * 4) as i32*;
    let uniqOff = scratchAlloc(((sc + 1) as usize) * 4) as i32*;
    let uniqNext = scratchAlloc(((sc + 1) as usize) * 4) as i32*;
    let strBuckets = 16;
    while (strBuckets < sc * 2) strBuckets = strBuckets * 2;
    let strMask = strBuckets - 1;
    let strHead = scratchAlloc((strBuckets as usize) * 4) as i32*;
    for (let bi = 0; bi < strBuckets; bi += 1) strHead[bi] = -1;
    this.strOffMask = strMask;
    this.strOffBuckets = alloc((strBuckets as usize) * 4) as i32*;
    this.strOffNext = alloc(((sc + 1) as usize) * 4) as i32*;
    for (let bi2 = 0; bi2 < strBuckets; bi2 += 1) this.strOffBuckets[bi2] = -1;
    let uniqCount = 0;
    let si = 0;
    sPtr = ctx.firstStr;
    while (sPtr != 0) {
      let se = sPtr as StringLiteralEntry;
      let h: u32 = 2166136261 as u32;
      if (se.len > 0 && se.ptr != 0) {
        let sb = se.ptr as u8*;
        let hi = 0;
        while (hi < se.len) {
          h = (h ^ (sb[hi] as u32)) * (16777619 as u32);
          hi += 1;
        }
      }
      let slot = (h as i32) & strMask;
      let dup = -1;
      let u = strHead[slot];
      while (u >= 0) {
        if (uniqLen[u] == se.len && (se.len == 0 || bytesSliceEqual(uniqPtr[u], se.len, se.ptr, se.len))) {
          dup = u;
          break;
        }
        u = uniqNext[u];
      }
      if (dup >= 0) {
        this.strOffsets[si] = se.offset;
        this.strCanonIds[si] = dup;
        this.strCanonOffsets[si] = uniqOff[dup];
      } else {
        let uid = mod.addStringWithOffset(se.ptr, se.len, se.offset);
        uniqPtr[uniqCount] = se.ptr;
        uniqLen[uniqCount] = se.len;
        uniqOff[uniqCount] = se.offset;
        uniqNext[uniqCount] = strHead[slot];
        strHead[slot] = uniqCount;
        uniqCount += 1;
        this.strOffsets[si] = se.offset;
        this.strCanonIds[si] = uid;
        this.strCanonOffsets[si] = se.offset;
        if (se.offset + se.len + 1 > mod.dataLen) mod.dataLen = se.offset + se.len + 1;
      }
      let offSlot = ((((se.offset as u32) * (2654435761 as u32)) >> 16) as i32) & strMask;
      this.strOffNext[si] = this.strOffBuckets[offSlot];
      this.strOffBuckets[offSlot] = si;
      si += 1;
      sPtr = se.next;
    } }

    // 2b. Emit symbolic metadata blocks (equations, properties, annotations) matching emit/wasm.ms layout
    if (ctx.symBlockCount > 0) {
      let curEnd = mod.dataLen;
      let prefixLen = ((curEnd - 1024 + 7) & ~7) if curEnd > 1024 else 0;
      let symBuf = new ByteBuffer(prefixLen + 1024);
      for (let zi = 0; zi < prefixLen; zi += 1) {
        symBuf.writeByte(0);
      }
      let symOut = SymbolicDataOutput { symPtrAddr: 0, propPtrAddr: 0, propCount: 0, annPtrAddr: 0, annCount: 0 };
      emitSymData(this.prog, symBuf, ctx.symBlockCount, symOut);
      let symSliceLen = (symBuf.len as i32) - prefixLen;
      if (symSliceLen > 0) {
        let symDataPtr = (symBuf.data as usize) + (prefixLen as usize);
        let symBaseOff = 1024 + prefixLen;
        mod.addStringWithOffset(symDataPtr, symSliceLen, symBaseOff);
        if (symBaseOff + symSliceLen + 1 > mod.dataLen) {
          mod.dataLen = symBaseOff + symSliceLen + 1;
        }
      }
      this.symPtrAddr = symOut.symPtrAddr;
      this.symCount = ctx.symBlockCount;
      this.propPtrAddr = symOut.propPtrAddr;
      this.propCount = symOut.propCount;
      this.annPtrAddr = symOut.annPtrAddr;
      this.annCount = symOut.annCount;
    }

    // 3. Register globals (ordered by globalIdx)
    let gCount = ctx.globalCount;
    unsafe { let gArr = scratchAlloc(((gCount + 1) as usize) * sizeof(usize)) as usize*;
    for (let i = 0; i <= gCount; i += 1) gArr[i] = 0;
    let gPtr = ctx.firstGlobal;
    while (gPtr != 0) {
      let gi = gPtr as GlobalInfo;
      if (gi.globalIdx >= 0 && gi.globalIdx < gCount) {
        gArr[gi.globalIdx] = gPtr;
      }
      gPtr = gi.next;
    }
    for (let i = 0; i < gCount; i += 1) {
      if (gArr[i] != 0) {
        let gi = gArr[i] as GlobalInfo;
        let gTy = this.mapHirType(gi.typeId);
        if (gTy == TY_MIR_VOID) gTy = TY_MIR_I32;
        let initKind = 0;
        let initBits: i64 = 0 as i64;
        let gn = gi.nodePtr;
        if (gn != null && gn.right != null) {
          let rn: AstNode? = gn.right;
          while (rn != null && rn.kind == NodeKind.Cast) rn = rn.left;
          if (gTy == TY_MIR_F64 || gTy == TY_MIR_F32) {
            initKind = 2;
            initBits = f64ToBits(evalConstF64(gn.right));
          } else if (gTy == TY_MIR_I64 || gTy == TY_MIR_U64) {
            initKind = 1;
            initBits = evalConstI64(gn.right, 0);
          } else if (rn != null && rn.kind == NodeKind.Str) {
            initKind = 1;
            initBits = this.findCanonStrOffset(rn.resolvedIdx) as i64;
          } else if (rn != null && rn.kind == NodeKind.Float) {
            initKind = 2;
            initBits = rn.intVal64;
          } else {
            initKind = 1;
            initBits = evalConstI32(gn.right, 0) as i64;
          }
        }
        let gAddrSpace = AS_GLOBAL;
        let gLink = LINK_INTERNAL;
        let gFlags = 0;
        let gSecPtr: usize = 0;
        let gSecLen = 0;
        let gLinkPtr: usize = 0;
        let gLinkLen = 0;
        if (gn != null && gn.extra != null) {
          let gan: AstNode? = gn.extra;
          while (gan != null) {
            if (gan.kind == NodeKind.Annotation) {
              if (gan.hasName(String.fromCString("shared" as usize))) {
                gAddrSpace = AS_WORKGROUP;
                let sa = gan.firstChild;
                if (sa != null && sa.kind == NodeKind.Int && sa.intVal > 0) {
                  initKind = 0;
                  initBits = sa.intVal as i64;
                } else {
                  initKind = 0;
                  initBits = 256 as i64;
                }
              } else if (gan.hasName(String.fromCString("threadLocal" as usize))) {
                gAddrSpace = AS_THREAD_LOCAL;
              } else if (gan.hasName(String.fromCString("weak" as usize))) {
                gLink = LINK_WEAK;
              } else if (gan.hasName(String.fromCString("used" as usize))) {
                gFlags = gFlags | FN_FLAG_USED;
              } else if (gan.hasName(String.fromCString("visibility" as usize)) && gan.extLen > 0) {
                if (bytesSliceEqual(gan.extPtr, gan.extLen as usize, "hidden" as usize, 6)) {
                  gFlags = gFlags | FN_FLAG_HIDDEN;
                }
              } else if (gan.hasName(String.fromCString("section" as usize)) && gan.extLen > 0) {
                gSecPtr = gan.extPtr;
                gSecLen = gan.extLen;
              } else if (gan.hasName(String.fromCString("link_name" as usize)) && gan.extLen > 0) {
                gLinkPtr = gan.extPtr;
                gLinkLen = gan.extLen;
              }
            }
            gan = gan.next;
          }
        }
        let gid = mod.addGlobal(gi.namePtr, gi.nameLen, gTy, initKind, initBits, gAddrSpace, gLink, gi.isConst);
        mod.globalFlags[gid] = gFlags;
        mod.globalSectionPtr[gid] = gSecPtr;
        mod.globalSectionLen[gid] = gSecLen;
        mod.globalLinkNamePtr[gid] = gLinkPtr;
        mod.globalLinkNameLen[gid] = gLinkLen;
      } else {
        mod.addGlobal("" as usize, 0, TY_MIR_I32, 0, 0 as i64, AS_GLOBAL, LINK_INTERNAL, 0);
      }
    } }

    // 4. Pre-register all functions in exact wasmIdx order so MIR_OP_CALL indices match 1:1.
    let totalFns = ctx.importCount + ctx.defFnCount;
    unsafe { let fnArr = scratchAlloc(((totalFns + 1) as usize) * sizeof(usize)) as usize*;
    for (let i = 0; i <= totalFns; i += 1) fnArr[i] = 0;
    let fiPtr = ctx.firstFn;
    while (fiPtr != 0) {
      let fi = fiPtr as FunctionInfo;
      if (fi.wasmIdx >= 0 && fi.wasmIdx < totalFns) {
        fnArr[fi.wasmIdx] = fiPtr;
      }
      fiPtr = fi.next;
    }
    this.fnByIdx = fnArr;
    this.fnByIdxCount = totalFns;

    for (let i = 0; i < totalFns; i += 1) {
      if (fnArr[i] == 0) {
        let placeholder = new MirFunc(i, "" as usize, 0, TY_MIR_VOID, TY_MIR_VOID, LINK_IMPORT, CC_DEFAULT, EFF_ALL);
        mod.addFunc(placeholder);
        continue;
      }
      let fi = fnArr[i] as FunctionInfo;
      let retTy = this.mapHirType(fi.retType);
      let link = LINK_IMPORT if fi.isDeclare != 0 else (LINK_EXPORT if fi.isExport != 0 else LINK_INTERNAL);
      let pStart = mod.tyExtraUsed;
      let pTypesPtr = fi.paramTypesPtr as i32*;
      for (let pi = 0; pi < fi.paramCount; pi += 1) {
        let pHir = pTypesPtr[pi] if fi.paramTypesPtr != 0 else TY_I32;
        let pMir = this.mapHirType(pHir);
        if (pMir == TY_MIR_VOID) pMir = TY_MIR_I32;
        mod.pushTypeExtra(pMir);
      }
      let fnCc = CC_DEFAULT;
      let fnFlags = 0;
      if (fi.isVariadic != 0) {
        fnFlags = fnFlags | FN_FLAG_VARIADIC;
      }
      let fnSecPtr: usize = 0;
      let fnSecLen = 0;
      let fnLinkPtr: usize = 0;
      let fnLinkLen = 0;
      let wgX = 0;
      let wgY = 0;
      let wgZ = 0;
      let fnIsSecret = false;
      let fnIsConstTime = false;
      let fnDeclNode = fi.nodePtr;
      if (fnDeclNode != null) {
        let an = fnDeclNode.typeNode;
        while (an != null) {
          if (an.kind == NodeKind.Annotation) {
            if (
              an.hasName(String.fromCString("kernel" as usize)) ||
              an.hasName(String.fromCString("gpu" as usize))
            ) {
              fnCc = CC_KERNEL;
              if (wgX == 0) { wgX = 64; wgY = 1; wgZ = 1; }
            } else if (an.hasName(String.fromCString("device" as usize))) {
              if (fnCc != CC_KERNEL) {
                wgX = -1;
              }
            } else if (an.hasName(String.fromCString("secret" as usize))) {
              fnIsSecret = true;
            } else if (an.hasName(String.fromCString("const_time" as usize))) {
              fnIsConstTime = true;
            } else if (an.hasName(String.fromCString("weak" as usize))) {
              if (link != LINK_IMPORT) link = LINK_WEAK;
            } else if (an.hasName(String.fromCString("used" as usize))) {
              fnFlags = fnFlags | FN_FLAG_USED;
            } else if (an.hasName(String.fromCString("naked" as usize))) {
              fnFlags = fnFlags | FN_FLAG_NAKED;
            } else if (an.hasName(String.fromCString("noreturn" as usize))) {
              fnFlags = fnFlags | FN_FLAG_NORETURN;
            } else if (an.hasName(String.fromCString("visibility" as usize)) && an.extLen > 0) {
              if (bytesSliceEqual(an.extPtr, an.extLen as usize, "hidden" as usize, 6)) {
                fnFlags = fnFlags | FN_FLAG_HIDDEN;
              }
            } else if (an.hasName(String.fromCString("section" as usize)) && an.extLen > 0) {
              fnSecPtr = an.extPtr;
              fnSecLen = an.extLen;
            } else if (an.hasName(String.fromCString("link_name" as usize)) && an.extLen > 0) {
              fnLinkPtr = an.extPtr;
              fnLinkLen = an.extLen;
            } else if (an.hasName(String.fromCString("calling_conv" as usize)) && an.extLen > 0) {
              if (bytesSliceEqual(an.extPtr, an.extLen as usize, "c" as usize, 1)) fnCc = CC_C;
              else if (bytesSliceEqual(an.extPtr, an.extLen as usize, "sysv" as usize, 4)) fnCc = CC_SYSV;
              else if (bytesSliceEqual(an.extPtr, an.extLen as usize, "win64" as usize, 5)) fnCc = CC_WIN64;
              else if (bytesSliceEqual(an.extPtr, an.extLen as usize, "stdcall" as usize, 7)) fnCc = CC_STDCALL;
              else if (bytesSliceEqual(an.extPtr, an.extLen as usize, "kernel" as usize, 6)) fnCc = CC_KERNEL;
              else if (bytesSliceEqual(an.extPtr, an.extLen as usize, "interrupt" as usize, 9)) fnCc = CC_INTERRUPT;
            } else if (an.hasName(String.fromCString("workgroup_size" as usize))) {
              fnCc = CC_KERNEL;
              let wa = an.firstChild;
              if (wa != null && wa.kind == NodeKind.Int && wa.intVal > 0) {
                wgX = wa.intVal;
                wgY = 1;
                wgZ = 1;
                let wb = wa.next;
                if (wb != null && wb.kind == NodeKind.Int && wb.intVal > 0) {
                  wgY = wb.intVal;
                  let wc = wb.next;
                  if (wc != null && wc.kind == NodeKind.Int && wc.intVal > 0) {
                    wgZ = wc.intVal;
                  }
                }
              } else if (wgX == 0) {
                wgX = 64; wgY = 1; wgZ = 1;
              }
            }
          }
          an = an.next;
        }
      }
      let hasHiddenVaParam = fi.isVariadic != 0 && fi.isDeclare == 0;
      if (hasHiddenVaParam) {
        mod.pushTypeExtra(TY_MIR_PTR_U8);
      }
      let mirParamCount = fi.paramCount + (1 if hasHiddenVaParam else 0);
      let sigTy = mod.internFnType(retTy, pStart, mirParamCount, fnCc, EFF_ALL);
      let mfn = new MirFunc(i, fi.namePtr, fi.nameLen, sigTy, retTy, link, fnCc, EFF_ALL);
      mfn.fnFlags = fnFlags;
      mfn.sectionPtr = fnSecPtr;
      mfn.sectionLen = fnSecLen;
      mfn.linkNamePtr = fnLinkPtr;
      mfn.linkNameLen = fnLinkLen;
      mfn.wgSizeX = wgX;
      mfn.wgSizeY = wgY;
      mfn.wgSizeZ = wgZ;
      if (fi.isDeclare != 0) {
        let mPtr = "env" as usize;
        let mLen = 3;
        let dNode = fi.nodePtr;
        if (dNode != null) {
          let an = dNode.typeNode;
          while (an != null) {
            if (
              an.kind == NodeKind.Annotation &&
              (an.hasName(String.fromCString("external" as usize)) ||
                an.hasName(String.fromCString("extern" as usize)) ||
                an.hasName(String.fromCString("import" as usize))) &&
              an.extLen > 0 &&
              (an.extPtr != dNode.extPtr || an.extLen != dNode.extLen)
            ) {
              mPtr = an.extPtr;
              mLen = an.extLen;
              break;
            }
            an = an.next;
          }
          mfn.impSymPtr = dNode.extPtr if dNode.extLen > 0 else fi.namePtr;
          mfn.impSymLen = dNode.extLen if dNode.extLen > 0 else fi.nameLen;
        } else {
          mfn.impSymPtr = fi.namePtr;
          mfn.impSymLen = fi.nameLen;
        }
        mfn.impModPtr = mPtr;
        mfn.impModLen = mLen;
      }
      if (mirParamCount > 0) {
        mfn.ensureValCapExact(mirParamCount);
        this.bld.resetFor(mfn);
        let pNodeCur = fi.nodePtr.firstChild if fi.nodePtr != null else null;
        for (let pi = 0; pi < fi.paramCount; pi += 1) {
          let pMir = mod.tyExtra[pStart + pi];
          let pVal = this.bld.addFuncParam(pMir);
          while (pNodeCur != null && pNodeCur.kind != NodeKind.Param) pNodeCur = pNodeCur.next;
          if (pNodeCur != null) {
            if ((pNodeCur.op & PARAM_FLAG_NOALIAS) != 0) mfn.orValFlags(pVal, VF_NOALIAS);
            if (isReadonlyPtr(pNodeCur.resolvedType)) mfn.orValFlags(pVal, VF_CONST);
            pNodeCur = pNodeCur.next;
          }
          if (fnIsSecret) {
            mfn.setValSecLabel(pVal, SEC_SECRET as u8);
          } else if (fnIsConstTime && !mod.isPtrType(pMir)) {
            mfn.setValSecLabel(pVal, SEC_SECRET as u8);
          }
        }
        if (hasHiddenVaParam) {
          this.bld.addFuncParam(TY_MIR_PTR_U8);
        }
      }
      mod.addFunc(mfn);
    }

    // 5. Lower function bodies (with optional incremental MIR splice from prevMod / lazy prevIdx)
    let canSplice = false;
    let prevFnCount = 0;
    let hasSymBlocks = ctx.symBlockCount > 0;
    gIncrSplicedCount = 0;
    gIncrLoweredCount = 0;
    gIncrFallbackReason = INCR_FALLBACK_NONE;
    gSplicedMaskCount = totalFns;
    if (totalFns > 0) {
      gSplicedMask = alloc(totalFns as usize) as u8*;
      gLoweredFnBodyHashes = alloc((totalFns as usize) * 8) as u64*;
      gLoweredFnBodyHashCount = totalFns;
      for (let i = 0; i < totalFns; i += 1) {
        gSplicedMask[i] = 0u8;
        gLoweredFnBodyHashes[i] = 0 as u64;
      }
    } else {
      gSplicedMask = 0 as u8*;
      gLoweredFnBodyHashes = 0 as u64*;
      gLoweredFnBodyHashCount = 0;
    }

    if (gIncrPrevMod != 0) {
      let prevMod = gIncrPrevMod as MirModule;
      prevFnCount = prevMod.fnCount;
      if (gIncrPrevIdx != 0) {
        let pIdx = gIncrPrevIdx as MirModuleIndex;
        if (pIdx.fnCount > prevFnCount) prevFnCount = pIdx.fnCount;
      }
      let checkLazySigs = (gIncrPrevIdx != 0 && prevMod.fnCount == 0);
      let compat = checkIncrementalModuleCompat(mod, prevMod, prevFnCount, totalFns, hasSymBlocks, !checkLazySigs);
      if (compat == INCR_FALLBACK_NONE) {
        // Adopt prevMod's extended type table so spliced function value/inst types remain valid.
        if (prevMod.tyCount > mod.tyCount) {
          mod.tyKind = prevMod.tyKind;
          mod.tyBits = prevMod.tyBits;
          mod.tyElem = prevMod.tyElem;
          mod.tyLenOrRank = prevMod.tyLenOrRank;
          mod.tyAddrSpace = prevMod.tyAddrSpace;
          mod.tyExtraStart = prevMod.tyExtraStart;
          mod.tyExtraCount = prevMod.tyExtraCount;
          mod.tyCount = prevMod.tyCount;
          mod.tyCap = prevMod.tyCap;
          mod.tyExtra = prevMod.tyExtra;
          mod.tyExtraUsed = prevMod.tyExtraUsed;
          mod.tyExtraCap = prevMod.tyExtraCap;
        }
        // Adopt prevMod's loc table if prefix-compatible and locations are emitted.
        if (gEmitMirLocs && prevMod.locCount > mod.locCount && checkLocPrefixCompat(mod, prevMod)) {
          mod.locFileId = prevMod.locFileId;
          mod.locLine = prevMod.locLine;
          mod.locCol = prevMod.locCol;
          mod.locInlinedFrom = prevMod.locInlinedFrom;
          mod.locCount = prevMod.locCount;
          mod.locCap = prevMod.locCap;
        }
        canSplice = true;
      } else {
        gIncrFallbackReason = compat;
      }
    } else {
      gIncrFallbackReason = INCR_FALLBACK_NO_PREV;
    }

    // Always compute per-function AST body hashes so cold compiles persist non-zero
    // hashes into MIRB2 for the very next incremental edit.
    let overlapFns = prevFnCount if prevFnCount < totalFns else totalFns;
    let dirtyOverlapMask: u8* = 0 as u8*;
    let anyDirtyOverlap = false;
    if (canSplice && overlapFns > 0) {
      dirtyOverlapMask = scratchAlloc(overlapFns as usize) as u8*;
      for (let i = 0; i < overlapFns; i += 1) {
        dirtyOverlapMask[i] = 0u8;
      }
    }
    let hasPrevHashes = (gIncrPrevFnHashes as usize) != 0;
    for (let i = 0; i < totalFns; i += 1) {
      if (fnArr[i] == 0) {
        if (canSplice && i < overlapFns) {
          dirtyOverlapMask[i] = 1u8;
          anyDirtyOverlap = true;
        }
        continue;
      }
      let fi = fnArr[i] as FunctionInfo;
      if (fi.isDeclare != 0) continue;
      let decl = fi.nodePtr;
      if (decl == null || decl.right == null) continue;

      let curHash: u64 = 0 as u64;
      if ((gIncrFnBodyHashes as usize) != 0 && i < gIncrFnHashCount) {
        curHash = gIncrFnBodyHashes[i];
      } else {
        curHash = computeFnBodyHash(decl);
      }
      if ((gLoweredFnBodyHashes as usize) != 0 && i < gLoweredFnBodyHashCount) {
        gLoweredFnBodyHashes[i] = curHash;
      }

      if (canSplice && i < overlapFns) {
        let fid = decl.fileId;
        let fileClean =
          ((gIncrDirtyMask as usize) == 0) ||
          (fid >= 0 && fid < gIncrDirtyCount && gIncrDirtyMask[fid] == 0u8);
        let hashOk = true;
        if (hasPrevHashes) {
          hashOk = i < gIncrPrevFnHashCount && curHash != (0 as u64) && gIncrPrevFnHashes[i] == curHash;
        }
        let isUnchanged = hashOk if hasPrevHashes else fileClean;
        if (!isUnchanged) {
          dirtyOverlapMask[i] = 1u8;
          anyDirtyOverlap = true;
        }
      }
    }

    // If any pre-existing function is dirty and its previous version had an inlineable
    // single-block shape, unchanged callers could carry stale inlined copies from prevMod.
    // Disable pre-optimized splicing in that case for bit-for-bit equality with --no-cache.
    if (canSplice && anyDirtyOverlap && gIncrPreOptimized) {
      let prevMod = gIncrPrevMod as MirModule;
      for (let i = 0; i < overlapFns; i += 1) {
        if (dirtyOverlapMask[i] == 0u8) continue;
        if (fnArr[i] == 0) continue;
        let fi = fnArr[i] as FunctionInfo;
        if (fi.isDeclare != 0) continue;
        let prevDirtyOpt = getPrevFuncForSplice(prevMod, gIncrPrevIdx, i);
        if (prevDirtyOpt == null) {
          canSplice = false;
          gIncrFallbackReason = INCR_FALLBACK_FN_SIG;
          break;
        }
        let prevDirtyFn = prevDirtyOpt;
        if (!mirFuncSigMatchesPrev(mod.getFunc(i), prevDirtyFn)) {
          canSplice = false;
          gIncrFallbackReason = INCR_FALLBACK_FN_SIG;
          break;
        }
        if (isPrevInlineableShape(prevDirtyFn)) {
          canSplice = false;
          break;
        }
      }
    }

    for (let i = 0; i < totalFns; i += 1) {
      if (fnArr[i] == 0) continue;
      let fi = fnArr[i] as FunctionInfo;
      if (fi.isDeclare != 0) continue;
      let decl = fi.nodePtr;
      if (decl == null || decl.right == null) continue;

      if (canSplice && i < overlapFns && dirtyOverlapMask[i] == 0u8) {
        let prevMod = gIncrPrevMod as MirModule;
        let prevFnOpt = getPrevFuncForSplice(prevMod, gIncrPrevIdx, i);
        if (prevFnOpt != null) {
          let prevFn = prevFnOpt;
          let sigOk = mirFuncSigMatchesPrev(mod.getFunc(i), prevFn);
          let locOk = prevFn.hasInstLocs == 0 || !gEmitMirLocs || prevMod.locCount <= mod.locCount;
          let calleesClean = !anyDirtyOverlap || !hasCallToAnyMask(prevFn, dirtyOverlapMask, overlapFns);
          if (prevFn.blkCount > 0 && sigOk && locOk && calleesClean) {
            prevFn.id = i;
            mod.fnPtrs[i] = prevFn as usize;
            gSplicedMask[i] = 1u8;
            gIncrSplicedCount += 1;
            continue;
          }
        }
      }

      this.lowerFunctionBody(mod.getFunc(i), fi, decl);
      gIncrLoweredCount += 1;
    } }
    if (gIncrSplicedCount > 0) {
      setMirOptSplicedMask(gSplicedMask, gSplicedMaskCount, gIncrPreOptimized);
    } else {
      clearMirOptSplicedMask();
    }

    // 6. Emit exported symbolic metadata getters after user functions so user fnIdx ordering is preserved
    if (ctx.symBlockCount > 0) {
      this.emitSymGetterFunc("__ms_sym_ptr" as usize, 12, this.symPtrAddr as i64);
      this.emitSymGetterFunc("__ms_sym_count" as usize, 14, this.symCount as i64);
      this.emitSymGetterFunc("__ms_prop_ptr" as usize, 13, this.propPtrAddr as i64);
      this.emitSymGetterFunc("__ms_prop_count" as usize, 15, this.propCount as i64);
      this.emitSymGetterFunc("__ms_ann_ptr" as usize, 12, this.annPtrAddr as i64);
      this.emitSymGetterFunc("__ms_ann_count" as usize, 14, this.annCount as i64);
    }
    this.fnByIdx = 0 as usize*;
    this.fnByIdxCount = 0;
    this.orderedStructs = 0 as usize*;
    this.stagingFn.resetPool1Backing();
    scratchResetPool(1, stgPool1Mark);
    scratchReset(declScMark);
  }

  private emitSymGetterFunc(namePtr: usize, nameLen: i32, val: i64): void {
    let mod = this.mod;
    let sigTy = mod.internFnType(TY_MIR_I32, 0, 0, CC_DEFAULT, EFF_NONE);
    let gfn = new MirFunc(mod.fnCount, namePtr, nameLen, sigTy, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
    let gb = new MirBuilder(mod, gfn);
    let rootReg = gb.addRegion(REG_SEQ, -1, EFF_NONE, UNIF_WORKGROUP, 0);
    let entryBlk = gb.addBlock(rootReg);
    let cv = gb.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, val, 0);
    gb.setTermRet(entryBlk, cv);
    mod.addFunc(gfn);
    mirAnalyzeFunc(gfn);
  }

  private lowerFunctionBody(mfn: MirFunc, fi: FunctionInfo, decl: AstNode): void {
    let stg = this.stagingFn;
    stg.resetForReuse(mfn);
    this.fn = stg;
    let bld = this.bld;
    bld.resetFor(stg);
    this.loopDepth = 0;
    this.lblCount = 0;
    this.curFnRetValSize = decl.intVal64 as i32;
    this.curFnRetHirTy = fi.retType;
    this.curFnVaPtrParamVal = (stg.paramValStart + stg.paramCount - 1) if ((mfn.fnFlags & FN_FLAG_VARIADIC) != 0 && mfn.linkage != LINK_IMPORT && stg.paramCount > 0) else -1;

    let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let entryBlk = bld.addBlock(rootReg);

    // Scan max local slot index and types across params & body.
    this.maxLocal = fi.paramCount - 1;
    let p = decl.firstChild;
    while (p != null) {
      this.scanMaxLocal(p);
      p = p.next;
    }
    this.scanMaxLocal(decl.right);

    let slotCount = this.maxLocal + 1;
    if (slotCount < 0) slotCount = 0;
    if (slotCount + 1 > this.localSlotCap) {
      let nc = this.localSlotCap * 2 if this.localSlotCap > 0 else 64;
      while (nc < slotCount + 1) nc = nc * 2;
      unsafe { this.localSlotVals = alloc((nc as usize) * 4) as i32*;
      this.localMirTys = alloc((nc as usize) * 4) as i32*; }
      this.localSlotCap = nc;
    }
    for (let i = 0; i < slotCount; i += 1) {
      unsafe { this.localSlotVals[i] = -1;
      this.localMirTys[i] = TY_MIR_VOID; }
    }
    for (let pi = 0; pi < fi.paramCount && pi < slotCount; pi += 1) {
      unsafe { this.localMirTys[pi] = stg.valTy[stg.paramValStart + pi]; }
    }
    p = decl.firstChild;
    while (p != null) {
      this.scanLocalTypes(p);
      p = p.next;
    }
    this.scanLocalTypes(decl.right);

    let fnLoc = this.nodeLoc(decl);
    for (let i = 0; i < slotCount; i += 1) {
      unsafe { let lTy = this.localMirTys[i];
      if (lTy == TY_MIR_VOID) lTy = TY_MIR_I32;
      this.localMirTys[i] = lTy;
      let slotPtrTy = this.mod.internPtrType(lTy, AS_STACK);
      let sv = bld.appendInst0(MIR_OP_STACK_SLOT, slotPtrTy, 0, 0, 0 as i64, fnLoc);
      this.localSlotVals[i] = sv; }
    }

    // Store entry params into their stack slots.
    for (let pi = 0; pi < fi.paramCount && pi < slotCount; pi += 1) {
      let pv = stg.paramValStart + pi;
      unsafe {
        let sv = this.emitCoerce(pv, stg.valTy[pv], this.localMirTys[pi], fnLoc);
        bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, fnLoc, this.localSlotVals[pi], sv);
      }
    }

    this.lowerStmt(decl.right);

    // Ensure every block has a terminator (dead merge blocks get unreachable).
    for (let bi = 0; bi < stg.blkCount; bi += 1) {
      if (!bld.blockIsTerminated(bi)) {
        if (bi == bld.curBlock && stg.retTy == TY_MIR_VOID) {
          bld.setTermRet(bi, -1);
        } else if (stg.retTy == TY_MIR_VOID) {
          bld.setTermRet(bi, -1);
        } else {
          bld.setTermUnreachable(bi);
        }
      }
    }
    mfn.copyCompactFrom(stg);
    this.fn = mfn;
    if (entryBlk < 0) return;
    mirAnalyzeFunc(mfn);
  }

  private loopCanStackAlloc(node: AstNode?, depth: i32): bool {
    if (node == null) return false;
    if (depth > 48) return true;
    let k = node.kind;
    if (
      k == NodeKind.Call ||
      k == NodeKind.NewExpr ||
      k == NodeKind.RecordLit ||
      k == NodeKind.ArrayLit ||
      k == NodeKind.Lambda ||
      k == NodeKind.Try ||
      k == NodeKind.Throw ||
      k == NodeKind.Await ||
      k == NodeKind.Defer ||
      k == NodeKind.Query ||
      k == NodeKind.Fstr ||
      k == NodeKind.Comp ||
      k == NodeKind.ForIn
    ) {
      return true;
    }
    if (k == NodeKind.Let && node.intVal > 0) return true;
    if (this.loopCanStackAlloc(node.left, depth + 1)) return true;
    if (this.loopCanStackAlloc(node.right, depth + 1)) return true;
    if (this.loopCanStackAlloc(node.extra, depth + 1)) return true;
    let ch = node.firstChild;
    while (ch != null) {
      if (this.loopCanStackAlloc(ch, depth + 1)) return true;
      ch = ch.next;
    }
    return false;
  }

  private extractSwitchConstInt(node: AstNode?, bits: i32, isUnsigned: bool, outVal: i64*): bool {
    if (node == null) return false;
    let k = node.kind;
    if (k == NodeKind.Cast) {
      let t = this.mapHirType(node.resolvedType);
      unsafe {
        if (t == TY_MIR_VOID || this.mod.tyKind[t] != MIR_TY_INT) return false;
      }
      return this.extractSwitchConstInt(node.left, bits, isUnsigned, outVal);
    }
    let neg = false;
    let lit: AstNode? = node;
    if (k == NodeKind.Unary && node.op == TK_MINUS) {
      neg = true;
      lit = node.left;
      if (lit == null || lit.kind != NodeKind.Int) return false;
    }
    if (lit == null || lit.kind != NodeKind.Int) return false;
    let lt = this.mapHirType(lit.resolvedType);
    let raw: i64 = lit.intVal64 if (lt == TY_MIR_I64 || lt == TY_MIR_U64) else (lit.intVal as i64);
    let v: i64 = ((0 as i64) - raw) if neg else raw;
    unsafe {
      if (bits == 64) outVal[0] = v;
      else if (bits == 8) outVal[0] = ((v as u8) as i64) if isUnsigned else ((v as i8) as i64);
      else if (bits == 16) outVal[0] = ((v as u16) as i64) if isUnsigned else ((v as i16) as i64);
      else outVal[0] = (v as i32) as i64;
    }
    return true;
  }

  private extractSwitchCaseCond(
    cond: AstNode?,
    bits: i32,
    isUnsigned: bool,
    swLocalPtr: i32*,
    caseVals: i64*,
    caseArms: i32*,
    caseCntPtr: i32*,
    valBuf: i64*,
    maxCases: i32,
    armIdx: i32
  ): bool {
    if (cond == null || cond.kind != NodeKind.Binary) return false;
    if (cond.op == TK_OROR) {
      if (!this.extractSwitchCaseCond(cond.left, bits, isUnsigned, swLocalPtr, caseVals, caseArms, caseCntPtr, valBuf, maxCases, armIdx)) {
        return false;
      }
      return this.extractSwitchCaseCond(cond.right, bits, isUnsigned, swLocalPtr, caseVals, caseArms, caseCntPtr, valBuf, maxCases, armIdx);
    }
    if (cond.op != TK_EQEQ) return false;
    let lhs = cond.left;
    let rhs = cond.right;
    if (lhs == null || rhs == null) return false;
    let ident: AstNode? = null;
    let cNode: AstNode? = null;
    if (lhs.kind == NodeKind.Ident) {
      ident = lhs;
      cNode = rhs;
    } else if (rhs.kind == NodeKind.Ident) {
      ident = rhs;
      cNode = lhs;
    } else {
      return false;
    }
    if (ident == null || ident.resolvedIdx < 0 || ident.resolvedIdx > this.maxLocal) return false;
    unsafe {
      if (swLocalPtr[0] < 0) swLocalPtr[0] = ident.resolvedIdx;
      else if (swLocalPtr[0] != ident.resolvedIdx) return false;
      if (caseCntPtr[0] >= maxCases) return false;
      if (!this.extractSwitchConstInt(cNode, bits, isUnsigned, valBuf)) return false;
      let cv = valBuf[0];
      let cur = caseCntPtr[0];
      // Deduplicate: first matching case wins.
      for (let k = 0; k < cur; k += 1) {
        if (caseVals[k] == cv) return true;
      }
      caseVals[cur] = cv;
      caseArms[cur] = armIdx;
      caseCntPtr[0] = cur + 1;
    }
    return true;
  }

  private tryLowerSwitchToTermSwitch(stmt: AstNode, locId: i32): bool {
    let bodyBlk = stmt.right;
    if (bodyBlk == null || bodyBlk.kind != NodeKind.Block) return false;
    let rootIf = bodyBlk.firstChild;
    if (rootIf == null || rootIf.kind != NodeKind.If || rootIf.next != null) return false;

    // Peek the scrutinee local from the leftmost condition leaf so we know its MIR type/width.
    let probe = rootIf.left;
    while (probe != null && probe.kind == NodeKind.Binary && probe.op == TK_OROR) {
      probe = probe.left;
    }
    if (probe == null || probe.kind != NodeKind.Binary || probe.op != TK_EQEQ) return false;
    let pIdent: AstNode? = null;
    if (probe.left != null && probe.left.kind == NodeKind.Ident) pIdent = probe.left;
    else if (probe.right != null && probe.right.kind == NodeKind.Ident) pIdent = probe.right;
    if (pIdent == null || pIdent.resolvedIdx < 0 || pIdent.resolvedIdx > this.maxLocal) return false;
    let swLocalIdx = pIdent.resolvedIdx;
    let scrutTy = TY_MIR_VOID;
    let bits = 0;
    let isUnsigned = false;
    unsafe {
      scrutTy = this.localMirTys[swLocalIdx];
      if (scrutTy < 0 || scrutTy >= this.mod.tyCount || this.mod.tyKind[scrutTy] != MIR_TY_INT) return false;
      bits = this.mod.tyBits[scrutTy];
      if (bits != 8 && bits != 16 && bits != 32 && bits != 64) return false;
      isUnsigned = (
        scrutTy == TY_MIR_U8 || scrutTy == TY_MIR_U16 ||
        scrutTy == TY_MIR_U32 || scrutTy == TY_MIR_U64
      );
    }

    let maxCases = 1024;
    let maxArms = 512;
    let scMark = scratchMark();
    unsafe {
      let swLocalBuf = scratchAlloc(4) as i32*;
      let caseCntBuf = scratchAlloc(4) as i32*;
      let valBuf = scratchAlloc(8) as i64*;
      let caseVals = scratchAlloc((maxCases as usize) * 8) as i64*;
      let caseArms = scratchAlloc((maxCases as usize) * 4) as i32*;
      let armBlks = scratchAlloc((maxArms as usize) * 4) as i32*;
      swLocalBuf[0] = swLocalIdx;
      caseCntBuf[0] = 0;

      let armStmts = scratchAlloc((maxArms as usize) * sizeof(usize)) as usize*;
      let armCnt = 0;
      let defStmt: AstNode? = null;
      let curIf: AstNode? = rootIf;
      let ok = true;
      while (curIf != null && curIf.kind == NodeKind.If) {
        if (armCnt >= maxArms) { ok = false; break; }
        if (!this.extractSwitchCaseCond(curIf.left, bits, isUnsigned, swLocalBuf, caseVals, caseArms, caseCntBuf, valBuf, maxCases, armCnt)) {
          ok = false;
          break;
        }
        if (curIf.right == null) { ok = false; break; }
        armStmts[armCnt] = curIf.right as usize;
        armCnt += 1;
        let nxt = curIf.extra;
        if (nxt != null && nxt.kind != NodeKind.If) {
          defStmt = nxt;
          curIf = null;
        } else {
          curIf = nxt;
        }
      }

      let caseCnt = caseCntBuf[0];
      let isThreaded = this.inThreadedSwitch;
      let minCases = 2 if isThreaded else 4;
      if (!ok || caseCnt < minCases || armCnt <= 0) {
        scratchReset(scMark);
        return false;
      }

      let bld = this.bld;
      let hdrBlk = bld.curBlock;
      if (isThreaded) this.fn.setBlkThreaded(hdrBlk);
      this.inThreadedSwitch = false;
      let scrutRaw = bld.appendInst1(MIR_OP_STACK_LOAD, scrutTy, 0, 0, 0 as i64, locId, this.localSlotVals[swLocalIdx]);
      let scrutVal = this.emitCoerce(scrutRaw, scrutTy, TY_MIR_I32, locId) if bits < 32 else scrutRaw;
      let exitBlk = bld.addBlock(this.fn.rootRegion);
      let defBlk = bld.addBlock(this.fn.rootRegion) if defStmt != null else exitBlk;
      for (let ai = 0; ai < armCnt; ai += 1) {
        armBlks[ai] = bld.addBlock(this.fn.rootRegion);
      }

      let parentCont = this.findLoopTarget(0, 0, true);
      this.pushLoop(0, 0, exitBlk, parentCont);
      for (let ai = 0; ai < armCnt; ai += 1) {
        bld.positionAtBlock(armBlks[ai]);
        this.lowerStmt(armStmts[ai] as AstNode);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          bld.setTermJmp(bld.curBlock, exitBlk, 0, 0);
        }
      }
      if (defStmt != null) {
        bld.positionAtBlock(defBlk);
        this.lowerStmt(defStmt);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          bld.setTermJmp(bld.curBlock, exitBlk, 0, 0);
        }
      }
      this.popLoop();
      this.inThreadedSwitch = isThreaded;

      // Push cases AFTER lowering all arm/default bodies so nested switches stay contiguous.
      let swStart = this.fn.switchCount;
      for (let ci = 0; ci < caseCnt; ci += 1) {
        this.fn.pushSwitchCase(caseVals[ci], armBlks[caseArms[ci]]);
      }
      bld.setTermSwitch(hdrBlk, scrutVal, defBlk, swStart, caseCnt);
      bld.positionAtBlock(exitBlk);
    }
    scratchReset(scMark);
    return true;
  }

  private lowerStmt(stmt: AstNode?): void {
    if (stmt == null) return;
    let k = stmt.kind;
    let bld = this.bld;
    let locId = this.nodeLoc(stmt);

    // Labels can start a new reachable block even if the previous block ended.
    if (k == NodeKind.Label) {
      let targetBlk = this.getOrCreateLabelBlock(stmt.namePtr, stmt.nameLen);
      if (!bld.blockIsTerminated(bld.curBlock)) {
        bld.setTermJmp(bld.curBlock, targetBlk, 0, 0);
      }
      bld.positionAtBlock(targetBlk);
      return;
    }

    // Block traverses children so any nested Label inside a Block is still visited.
    if (k == NodeKind.Block) {
      let prevThreaded = this.inThreadedSwitch;
      if ((stmt.op & BLOCK_FLAG_THREADED) != 0) this.inThreadedSwitch = true;
      let ch = stmt.firstChild;
      while (ch != null) {
        this.lowerStmt(ch);
        ch = ch.next;
      }
      this.inThreadedSwitch = prevThreaded;
      return;
    }

    // Skip dead statements after a terminator.
    if (bld.blockIsTerminated(bld.curBlock)) return;

    switch (k) {
      case NodeKind.Let: {
        let idx = stmt.resolvedIdx;
        if (idx >= 0 && idx <= this.maxLocal) {
          unsafe { let dstTy = this.localMirTys[idx];
          if (stmt.right != null) {
            let rv = this.lowerExpr(stmt.right);
            let srcTy = this.exprMirTy(rv);
            let rHir = stmt.right.resolvedType if stmt.right != null else TY_VOID;
            let cv = this.emitHirCoerce(rv, rHir, stmt.resolvedType, srcTy, dstTy, locId);
            bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[idx], cv);
          } else if (stmt.intVal > 0) {
            let agg = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, stmt.intVal, 1 as i64, locId);
            let cv = this.emitCoerce(agg, TY_MIR_PTR_U8, dstTy, locId);
            bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[idx], cv);
          } else {
            let zv = this.emitConstZero(dstTy, locId);
            bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[idx], zv);
          } }
        } else if (stmt.right != null) {
          this.lowerExpr(stmt.right);
        }
        return;
      }
      case NodeKind.ExprStmt: {
        this.lowerExpr(stmt.left);
        return;
      }
      case NodeKind.Return: {
        if (this.fn.retTy == TY_MIR_VOID) {
          if (stmt.left != null) this.lowerExpr(stmt.left);
          if (!bld.blockIsTerminated(bld.curBlock)) {
            bld.setTermRet(bld.curBlock, -1);
          }
        } else if (stmt.left != null) {
          let retExpr = stmt.left;
          if (this.curFnRetValSize > 0 && retExpr.kind == NodeKind.RecordLit && retExpr.op == 2) {
            retExpr.op = 1;
          }
          let rv = this.lowerExpr(retExpr);
          if (!bld.blockIsTerminated(bld.curBlock)) {
            let retIsGc = false;
            unsafe {
              let rt = this.fn.retTy;
              retIsGc = rt >= 0 && rt < this.mod.tyCount && this.mod.tyKind[rt] == MIR_TY_GCREF;
            }
            if (this.curFnRetValSize > 0 && retExpr.kind != NodeKind.Null && !retIsGc) {
              let rvPtr = this.emitCoerce(rv, this.exprMirTy(rv), TY_MIR_PTR_U8, locId);
              let nullV = bld.appendInst0(MIR_OP_CONST_NULL, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId);
              let isNonNull = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, rvPtr, nullV);
              let srcBlk = bld.curBlock;
              let copyBlk = bld.addBlock(this.fn.rootRegion);
              let nullBlk = bld.addBlock(this.fn.rootRegion);
              let doneBlk = bld.addBlock(this.fn.rootRegion);
              let resPtr = bld.addBlockParam(doneBlk, TY_MIR_PTR_U8);
              bld.setTermBr(srcBlk, isNonNull, copyBlk, 0, 0, nullBlk, 0, 0);

              bld.positionAtBlock(copyBlk);
              let dstBuf = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, this.curFnRetValSize, 3 as i64, locId);
              let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, this.curFnRetValSize as i64, locId);
              bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, dstBuf, rvPtr, szV);
              let s0 = this.fn.pushArg(dstBuf);
              bld.setTermJmp(copyBlk, doneBlk, s0, 1);

              bld.positionAtBlock(nullBlk);
              let s1 = this.fn.pushArg(nullV);
              bld.setTermJmp(nullBlk, doneBlk, s1, 1);

              bld.positionAtBlock(doneBlk);
              let cv = this.emitCoerce(resPtr, TY_MIR_PTR_U8, this.fn.retTy, locId);
              bld.setTermRet(bld.curBlock, cv);
            } else {
              let cv = this.emitHirCoerce(rv, retExpr.resolvedType, this.curFnRetHirTy, this.exprMirTy(rv), this.fn.retTy, locId);
              bld.setTermRet(bld.curBlock, cv);
            }
          }
        } else {
          let zv = this.emitConstZero(this.fn.retTy, locId);
          bld.setTermRet(bld.curBlock, zv);
        }
        return;
      }
      case NodeKind.If: {
        let condRaw = this.lowerExpr(stmt.left);
        if (bld.blockIsTerminated(bld.curBlock)) return;
        let cond = this.emitCoerce(condRaw, this.exprMirTy(condRaw), TY_MIR_BOOL, locId);
        let condBlk = bld.curBlock;
        let thenBlk = bld.addBlock(this.fn.rootRegion);
        let elseBlk = bld.addBlock(this.fn.rootRegion) if stmt.extra != null else -1;
        let mergeBlk = bld.addBlock(this.fn.rootRegion);

        bld.setTermBr(condBlk, cond, thenBlk, 0, 0, elseBlk if elseBlk >= 0 else mergeBlk, 0, 0);

        bld.positionAtBlock(thenBlk);
        this.lowerStmt(stmt.right);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          bld.setTermJmp(bld.curBlock, mergeBlk, 0, 0);
        }

        if (elseBlk >= 0) {
          bld.positionAtBlock(elseBlk);
          this.lowerStmt(stmt.extra);
          if (!bld.blockIsTerminated(bld.curBlock)) {
            bld.setTermJmp(bld.curBlock, mergeBlk, 0, 0);
          }
        }
        bld.positionAtBlock(mergeBlk);
        return;
      }
      case NodeKind.While: {
        let preBlk = bld.curBlock;
        if (stmt.op == 1) {
          // Synthetic single-pass switch break-block: `break` exits, `continue` targets enclosing loop.
          if (this.tryLowerSwitchToTermSwitch(stmt, locId)) return;
          let exitBlk = bld.addBlock(this.fn.rootRegion);
          bld.positionAtBlock(preBlk);
          let parentCont = this.findLoopTarget(0, 0, true);
          this.pushLoop(0, 0, exitBlk, parentCont);
          this.lowerStmt(stmt.right);
          this.popLoop();
          if (!bld.blockIsTerminated(bld.curBlock)) {
            bld.setTermJmp(bld.curBlock, exitBlk, 0, 0);
          }
          bld.positionAtBlock(exitBlk);
          return;
        }
        let needSp = stmt.resolvedIdx >= 0 && (
          this.loopCanStackAlloc(stmt.left, 0) ||
          this.loopCanStackAlloc(stmt.right, 0)
        );
        let savedSp = bld.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_MIR_SP_SAVE, 0 as i64, locId) if needSp else -1;
        let condBlk = bld.addBlock(this.fn.rootRegion);
        let bodyBlk = bld.addBlock(this.fn.rootRegion);
        let exitBlk = bld.addBlock(this.fn.rootRegion);
        bld.setTermJmp(preBlk, condBlk, 0, 0);

        bld.positionAtBlock(condBlk);
        if (savedSp >= 0) {
          bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_MIR_SP_RESTORE, 0 as i64, locId, savedSp);
        }
        this.pushLoop(stmt.extPtr, stmt.extLen, exitBlk, condBlk);
        let condRaw = this.lowerExpr(stmt.left);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          let cond = this.emitCoerce(condRaw, this.exprMirTy(condRaw), TY_MIR_BOOL, locId);
          bld.setTermBr(bld.curBlock, cond, bodyBlk, 0, 0, exitBlk, 0, 0);
        }

        bld.positionAtBlock(bodyBlk);
        this.lowerStmt(stmt.right);
        this.popLoop();
        if (!bld.blockIsTerminated(bld.curBlock)) {
          bld.setTermJmp(bld.curBlock, condBlk, 0, 0);
        }
        bld.positionAtBlock(exitBlk);
        if (savedSp >= 0) {
          bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_MIR_SP_RESTORE, 0 as i64, locId, savedSp);
        }
        return;
      }
      case NodeKind.For: {
        if (stmt.extra != null) this.lowerStmt(stmt.extra);
        if (bld.blockIsTerminated(bld.curBlock)) return;
        let preBlk = bld.curBlock;
        let needSp = stmt.resolvedIdx >= 0 && (
          this.loopCanStackAlloc(stmt.left, 0) ||
          this.loopCanStackAlloc(stmt.right, 0) ||
          this.loopCanStackAlloc(stmt.firstChild, 0)
        );
        let savedSp = bld.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_MIR_SP_SAVE, 0 as i64, locId) if needSp else -1;
        let condBlk = bld.addBlock(this.fn.rootRegion);
        let bodyBlk = bld.addBlock(this.fn.rootRegion);
        let stepBlk = bld.addBlock(this.fn.rootRegion);
        let exitBlk = bld.addBlock(this.fn.rootRegion);
        bld.setTermJmp(preBlk, condBlk, 0, 0);

        bld.positionAtBlock(condBlk);
        if (savedSp >= 0) {
          bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_MIR_SP_RESTORE, 0 as i64, locId, savedSp);
        }
        if (stmt.left != null) {
          let condRaw = this.lowerExpr(stmt.left);
          if (!bld.blockIsTerminated(bld.curBlock)) {
            let cond = this.emitCoerce(condRaw, this.exprMirTy(condRaw), TY_MIR_BOOL, locId);
            bld.setTermBr(bld.curBlock, cond, bodyBlk, 0, 0, exitBlk, 0, 0);
          }
        } else {
          bld.setTermJmp(condBlk, bodyBlk, 0, 0);
        }

        this.pushLoop(stmt.extPtr, stmt.extLen, exitBlk, stepBlk);
        bld.positionAtBlock(bodyBlk);
        this.lowerStmt(stmt.firstChild);
        this.popLoop();
        if (!bld.blockIsTerminated(bld.curBlock)) {
          bld.setTermJmp(bld.curBlock, stepBlk, 0, 0);
        }

        bld.positionAtBlock(stepBlk);
        if (stmt.right != null) this.lowerExpr(stmt.right);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          bld.setTermJmp(bld.curBlock, condBlk, 0, 0);
        }
        bld.positionAtBlock(exitBlk);
        if (savedSp >= 0) {
          bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_MIR_SP_RESTORE, 0 as i64, locId, savedSp);
        }
        return;
      }
      case NodeKind.Break: {
        let tgt = this.findLoopTarget(stmt.namePtr, stmt.nameLen, false);
        if (tgt >= 0) bld.setTermJmp(bld.curBlock, tgt, 0, 0);
        else bld.setTermUnreachable(bld.curBlock);
        return;
      }
      case NodeKind.Continue: {
        let tgt = this.findLoopTarget(stmt.namePtr, stmt.nameLen, true);
        if (tgt >= 0) bld.setTermJmp(bld.curBlock, tgt, 0, 0);
        else bld.setTermUnreachable(bld.curBlock);
        return;
      }
      case NodeKind.Jump: {
        let thenLbl = stmt.extra;
        let thenBlk = this.getOrCreateLabelBlock(thenLbl.namePtr, thenLbl.nameLen) if thenLbl != null else this.getOrCreateLabelBlock(stmt.namePtr, stmt.nameLen);
        if (stmt.left != null) {
          let condRaw = this.lowerExpr(stmt.left);
          if (!bld.blockIsTerminated(bld.curBlock)) {
            let cond = this.emitCoerce(condRaw, this.exprMirTy(condRaw), TY_MIR_BOOL, locId);
            let srcBlk = bld.curBlock;
            let thenTramp = bld.addBlock(this.fn.rootRegion);
            let elseTramp = bld.addBlock(this.fn.rootRegion);
            bld.setTermBr(srcBlk, cond, thenTramp, 0, 0, elseTramp, 0, 0);

            bld.positionAtBlock(thenTramp);
            this.emitJumpArgs(stmt.firstChild, stmt.extra, locId);
            if (!bld.blockIsTerminated(bld.curBlock)) {
              bld.setTermJmp(bld.curBlock, thenBlk, 0, 0);
            }

            bld.positionAtBlock(elseTramp);
            if (stmt.typeNode != null) {
              let elseLbl = stmt.typeNode;
              let elseBlk = this.getOrCreateLabelBlock(elseLbl.namePtr, elseLbl.nameLen);
              if (stmt.right != null) {
                this.emitJumpArgs(stmt.right.firstChild, elseLbl, locId);
              }
              if (!bld.blockIsTerminated(bld.curBlock)) {
                bld.setTermJmp(bld.curBlock, elseBlk, 0, 0);
              }
            }
          }
        } else {
          this.emitJumpArgs(stmt.firstChild, stmt.extra, locId);
          if (!bld.blockIsTerminated(bld.curBlock)) {
            bld.setTermJmp(bld.curBlock, thenBlk, 0, 0);
          }
        }
        return;
      }
      case NodeKind.InlineAsm: {
        let asmId = this.mod.addInlineAsm(stmt.extPtr, stmt.extLen);
        let opCnt = 0;
        let cntNode = stmt.firstChild;
        while (cntNode != null) {
          if (cntNode.kind == NodeKind.AsmOperand) opCnt += 1;
          cntNode = cntNode.next;
        }
        let scMark = scratchMark();
        unsafe {
          let cap = opCnt if opCnt > 0 else 1;
          let asmArgs = scratchAlloc((cap as usize) * 4) as i32*;
          let outSlots = scratchAlloc((cap as usize) * 4) as i32*;
          let outNodes = scratchAlloc((cap as usize) * sizeof(usize)) as usize*;
          let outCount = 0;
          let argc = 0;
          let opNode = stmt.firstChild;
          while (opNode != null) {
            if (opNode.kind == NodeKind.AsmOperand) {
              let ok = opNode.op;
              this.mod.addInlineAsmOp(asmId, opNode.namePtr, opNode.nameLen, ok);
              if (ok == 1) {
                let iv = this.lowerExpr(opNode.left);
                if (bld.blockIsTerminated(bld.curBlock)) { scratchReset(scMark); return; }
                let cv = this.emitCoerce(iv, this.exprMirTy(iv), TY_MIR_I64, locId);
                asmArgs[argc] = cv;
                argc += 1;
              } else if (ok == 2) {
                let slot = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 8, 1 as i64, locId);
                asmArgs[argc] = slot;
                argc += 1;
                if (opNode.right != null) {
                  outSlots[outCount] = slot;
                  outNodes[outCount] = opNode.right as usize;
                  outCount += 1;
                }
              } else if (ok == 3) {
                let slot = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 8, 1 as i64, locId);
                let iv = this.lowerExpr(opNode.left);
                if (bld.blockIsTerminated(bld.curBlock)) { scratchReset(scMark); return; }
                let cv = this.emitCoerce(iv, this.exprMirTy(iv), TY_MIR_I64, locId);
                bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, slot, cv);
                asmArgs[argc] = slot;
                argc += 1;
                if (opNode.right != null) {
                  outSlots[outCount] = slot;
                  outNodes[outCount] = opNode.right as usize;
                  outCount += 1;
                }
              }
            }
            opNode = opNode.next;
          }
          bld.appendInstN(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_INLINE_ASM, asmId as i64, locId, asmArgs, argc);
          for (let oi = 0; oi < outCount; oi += 1) {
            let slot = outSlots[oi];
            let target = outNodes[oi] as AstNode;
            if (target.kind != NodeKind.Ident) continue;
            let loaded = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I64, 0, 0, 0 as i64, locId, slot);
            if (target.resolvedIdx >= 0 && target.resolvedIdx <= this.maxLocal) {
              let dstTy = this.localMirTys[target.resolvedIdx];
              let cv = this.emitCoerce(loaded, TY_MIR_I64, dstTy, locId);
              bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[target.resolvedIdx], cv);
            } else if (target.resolvedIdx < 0) {
              let gIdx = -(target.resolvedIdx + 1);
              if (gIdx >= 0 && gIdx < this.mod.globalCount) {
                let gTy = this.mod.globalTy[gIdx];
                let cv = this.emitCoerce(loaded, TY_MIR_I64, gTy, locId);
                bld.appendInst1(MIR_OP_GLOBAL_STORE, TY_MIR_VOID, 0, gIdx, 0 as i64, locId, cv);
              }
            }
          }
        }
        scratchReset(scMark);
        return;
      }
      default:
        return;
    }
  }

  private exprMirTy(val: i32): i32 {
    if (val < 0 || val >= this.fn.valCount) return TY_MIR_VOID;
    unsafe { return this.fn.valTy[val]; }
  }

  private lowerIndexAddr(idxNode: AstNode, locId: i32): i32 {
    let bld = this.bld;
    let elemSize = idxNode.resolvedIdx if idxNode.resolvedIdx > 0 else 4;
    let base = idxNode.left;
    if (getEmitBoundsCheck() != 0 && idxNode.op == 1 && base != null) {
      if (idxNode.extLen > 0) {
        let baseV = this.lowerExpr(base);
        let idxV = this.lowerExpr(idxNode.right);
        if (bld.blockIsTerminated(bld.curBlock)) return -1;
        let idxI32 = this.emitCoerce(idxV, this.exprMirTy(idxV), TY_MIR_I32, locId);
        let lenV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, idxNode.extLen as i64, locId);
        let oob = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, locId, idxI32, lenV);
        let srcBlk = bld.curBlock;
        let trapBlk = bld.addBlock(this.fn.rootRegion);
        let okBlk = bld.addBlock(this.fn.rootRegion);
        bld.setTermBr(srcBlk, oob, trapBlk, 0, 0, okBlk, 0, 0);
        bld.positionAtBlock(trapBlk);
        bld.setTermUnreachable(trapBlk);
        bld.positionAtBlock(okBlk);
        return bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSize, 0 as i64, locId, baseV, idxI32);
      }
      let obj = base.left;
      if (
        base.kind == NodeKind.Member &&
        base.resolvedIdx == 0 &&
        base.nameLen == 4 &&
        bytesSliceEqual(base.namePtr, 4, "data" as usize, 4) &&
        obj != null
      ) {
        let boundOff = 8 if idxNode.extLen == -8 else 4;
        let objV = this.lowerExpr(obj);
        let idxV = this.lowerExpr(idxNode.right);
        if (bld.blockIsTerminated(bld.curBlock)) return -1;
        let idxI32 = this.emitCoerce(idxV, this.exprMirTy(idxV), TY_MIR_I32, locId);
        let objPtr = this.emitCoerce(objV, this.exprMirTy(objV), TY_MIR_PTR_U8, locId);
        let zeroV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, locId);
        let neg = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, locId, idxI32, zeroV);
        let bAddr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, boundOff, 0 as i64, locId, objPtr);
        let bVal = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, locId, bAddr);
        let ge = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, locId, idxI32, bVal);
        let oob = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, locId, neg, ge);
        let srcBlk = bld.curBlock;
        let trapBlk = bld.addBlock(this.fn.rootRegion);
        let okBlk = bld.addBlock(this.fn.rootRegion);
        bld.setTermBr(srcBlk, oob, trapBlk, 0, 0, okBlk, 0, 0);
        bld.positionAtBlock(trapBlk);
        bld.setTermUnreachable(trapBlk);
        bld.positionAtBlock(okBlk);
        let dataPtr = bld.appendInst1(MIR_OP_LOAD, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId, objPtr);
        return bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSize, 0 as i64, locId, dataPtr, idxI32);
      }
    }
    let baseV = this.lowerExpr(base);
    let idxV = this.lowerExpr(idxNode.right);
    if (bld.blockIsTerminated(bld.curBlock)) return -1;
    let idxI32 = this.emitCoerce(idxV, this.exprMirTy(idxV), TY_MIR_I32, locId);
    return bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSize, 0 as i64, locId, baseV, idxI32);
  }

  private lowerExpr(expr: AstNode?): i32 {
    if (expr == null) return -1;
    let bld = this.bld;
    if (bld.blockIsTerminated(bld.curBlock)) return -1;
    let k = expr.kind;
    let locId = this.nodeLoc(expr);
    let dstTy = this.mapHirType(expr.resolvedType);

    switch (k) {
      case NodeKind.Int: {
        if (isInt128Type(expr.resolvedType)) {
          let loV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, expr.intVal64, locId);
          let hiBits: i64 = (expr.intVal64 >> (63 as i64)) if expr.resolvedType == TY_I128 else (0 as i64);
          let hiV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U64, 0, 0, hiBits, locId);
          return this.pack128(loV, hiV, locId);
        }
        unsafe { let t = dstTy if (dstTy != TY_MIR_VOID && this.mod.tyKind[dstTy] == MIR_TY_INT) else TY_MIR_I32;
        let iv: i64 = expr.intVal64 if (t == TY_MIR_I64 || t == TY_MIR_U64) else (expr.intVal as i64);
        let v = bld.appendInst0(MIR_OP_CONST_INT, t, 0, 0, iv, locId);
        return this.emitCoerce(v, t, dstTy, locId) if dstTy != t && dstTy != TY_MIR_VOID else v; }
      }
      case NodeKind.Bool:
      case NodeKind.Is: {
        let bv = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, (1 if expr.intVal != 0 else 0) as i64, locId);
        return this.emitCoerce(bv, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else bv;
      }
      case NodeKind.Block: {
        let c = expr.firstChild;
        while (c != null) {
          let nxt = c.next;
          if (nxt == null) {
            let ck = c.kind;
            if (
              ck == NodeKind.Let || ck == NodeKind.If || ck == NodeKind.While ||
              ck == NodeKind.For || ck == NodeKind.Return || ck == NodeKind.Break ||
              ck == NodeKind.Continue || ck == NodeKind.Jump || ck == NodeKind.Label ||
              ck == NodeKind.ExprStmt
            ) {
              this.lowerStmt(c);
              if (bld.blockIsTerminated(bld.curBlock) || dstTy == TY_MIR_VOID) return -1;
              return this.emitConstZero(dstTy, locId);
            }
            let rv = this.lowerExpr(c);
            if (bld.blockIsTerminated(bld.curBlock) || dstTy == TY_MIR_VOID) return -1;
            return this.emitCoerce(rv, this.exprMirTy(rv), dstTy, locId);
          }
          this.lowerStmt(c);
          if (bld.blockIsTerminated(bld.curBlock)) return -1;
          c = nxt;
        }
        return this.emitConstZero(dstTy, locId);
      }
      case NodeKind.Float: {
        let hTy = expr.resolvedType;
        if (isHalfFloatType(hTy)) {
          let fv = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, expr.intVal64, locId);
          return this.emitF32ToF16(fv, locId) if hTy == TY_F16 else this.emitF32ToBf16(fv, locId);
        }
        let ft = TY_MIR_F32 if dstTy == TY_MIR_F32 else TY_MIR_F64;
        let bits = expr.intVal64;
        let v = bld.appendInst0(MIR_OP_CONST_FLOAT, ft, 0, 0, bits, locId);
        return this.emitCoerce(v, ft, dstTy, locId) if dstTy != ft && dstTy != TY_MIR_VOID else v;
      }
      case NodeKind.Null: {
        unsafe { let nt = dstTy if (dstTy != TY_MIR_VOID && (this.mod.tyKind[dstTy] == MIR_TY_PTR || this.mod.tyKind[dstTy] == MIR_TY_GCREF)) else TY_MIR_PTR_U8;
        let v = bld.appendInst0(MIR_OP_CONST_NULL, nt, 0, 0, 0 as i64, locId);
        return this.emitCoerce(v, nt, dstTy, locId) if dstTy != nt && dstTy != TY_MIR_VOID else v; }
      }
      case NodeKind.Str: {
        let sid = this.findStrIdByOffset(expr.resolvedIdx);
        let canonOff = this.findCanonStrOffset(expr.resolvedIdx);
        return bld.appendInst0(MIR_OP_STR_ADDR, TY_MIR_PTR_U8, 0, sid if sid >= 0 else 0, canonOff as i64, locId);
      }
      case NodeKind.Ident: {
        if (expr.resolvedType == TY_NEVER) {
          bld.setTermUnreachable(bld.curBlock);
          return -1;
        }
        if (expr.resolvedIdx >= 0 && expr.resolvedIdx <= this.maxLocal) {
          unsafe { let lTy = this.localMirTys[expr.resolvedIdx];
          let v = bld.appendInst1(MIR_OP_STACK_LOAD, lTy, 0, 0, 0 as i64, locId, this.localSlotVals[expr.resolvedIdx]);
          return this.emitCoerce(v, lTy, dstTy, locId) if dstTy != lTy && dstTy != TY_MIR_VOID else v; }
        } else if (expr.resolvedIdx < 0) {
          let gIdx = -(expr.resolvedIdx + 1);
          if (gIdx >= 0 && gIdx < this.mod.globalCount) {
            unsafe { let gTy = this.mod.globalTy[gIdx];
            let v = bld.appendInst0(MIR_OP_GLOBAL_LOAD, gTy, 0, gIdx, 0 as i64, locId);
            return this.emitCoerce(v, gTy, dstTy, locId) if dstTy != gTy && dstTy != TY_MIR_VOID else v; }
          }
        }
        return this.emitConstZero(dstTy, locId);
      }
      case NodeKind.Cast: {
        let inner = this.lowerExpr(expr.left);
        if (dstTy == TY_MIR_VOID) return -1;
        let sHir = expr.left.resolvedType if expr.left != null else TY_VOID;
        return this.emitHirCoerce(inner, sHir, expr.resolvedType, this.exprMirTy(inner), dstTy, locId);
      }
      case NodeKind.Unary: {
        let lv = this.lowerExpr(expr.left);
        let lTy = this.exprMirTy(lv);
        if (expr.op == TK_MINUS) {
          if (isInt128Type(expr.resolvedType)) {
            let sHir = expr.left.resolvedType if expr.left != null else expr.resolvedType;
            let cv = this.emitHirCoerce(lv, sHir, expr.resolvedType, lTy, TY_MIR_I64X2, locId);
            return this.emit128Neg(cv, locId);
          }
          if (isHalfFloatType(expr.resolvedType)) {
            let sHir = expr.left.resolvedType if expr.left != null else expr.resolvedType;
            let hv = this.emitHirCoerce(lv, sHir, expr.resolvedType, lTy, TY_MIR_U16, locId);
            let signMask = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U16, 0, 0, 0x8000 as i64, locId);
            return bld.appendInst2(MIR_OP_XOR, TY_MIR_U16, 0, 0, 0 as i64, locId, hv, signMask);
          }
          if (dstTy == TY_MIR_F32 || dstTy == TY_MIR_F64) {
            let cv = this.emitCoerce(lv, lTy, dstTy, locId);
            return bld.appendInst1(MIR_OP_FNEG, dstTy, 0, 0, 0 as i64, locId, cv);
          }
          unsafe { let t = dstTy if (dstTy != TY_MIR_VOID && this.mod.tyKind[dstTy] == MIR_TY_INT) else TY_MIR_I32;
          let cv = this.emitCoerce(lv, lTy, t, locId);
          return bld.appendInst1(MIR_OP_NEG, t, 0, 0, 0 as i64, locId, cv); }
        } else if (expr.op == TK_BANG) {
          let bv = this.emitCoerce(lv, lTy, TY_MIR_BOOL, locId);
          let r = bld.appendInst1(MIR_OP_LNOT, TY_MIR_BOOL, 0, 0, 0 as i64, locId, bv);
          return this.emitCoerce(r, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else r;
        } else if (expr.op == TK_TILDE) {
          if (isInt128Type(expr.resolvedType)) {
            let sHir = expr.left.resolvedType if expr.left != null else expr.resolvedType;
            let cv = this.emitHirCoerce(lv, sHir, expr.resolvedType, lTy, TY_MIR_I64X2, locId);
            return this.emit128BitNot(cv, locId);
          }
          unsafe { let t = dstTy if (dstTy != TY_MIR_VOID && this.mod.tyKind[dstTy] == MIR_TY_INT) else TY_MIR_I32;
          let cv = this.emitCoerce(lv, lTy, t, locId);
          return bld.appendInst1(MIR_OP_BITNOT, t, 0, 0, 0 as i64, locId, cv); }
        } else if (expr.op == TK_STAR) {
          let pTy = this.mod.internPtrType(dstTy if dstTy != TY_MIR_VOID else TY_MIR_U8, AS_GENERIC);
          let ptrV = this.emitCoerce(lv, lTy, pTy, locId);
          let loadTy = dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32;
          return bld.appendInst1(MIR_OP_LOAD, loadTy, 0, 0, 0 as i64, locId, ptrV);
        }
        return this.emitCoerce(lv, lTy, dstTy, locId);
      }
      case NodeKind.Binary: {
        return this.lowerBinary(expr, dstTy, locId);
      }
      case NodeKind.Ternary: {
        let condRaw = this.lowerExpr(expr.left);
        if (bld.blockIsTerminated(bld.curBlock)) return -1;
        let cond = this.emitCoerce(condRaw, this.exprMirTy(condRaw), TY_MIR_BOOL, locId);
        let condBlk = bld.curBlock;
        let thenBlk = bld.addBlock(this.fn.rootRegion);
        let elseBlk = bld.addBlock(this.fn.rootRegion);
        let mergeBlk = bld.addBlock(this.fn.rootRegion);
        let resParam = bld.addBlockParam(mergeBlk, dstTy) if dstTy != TY_MIR_VOID else -1;
        bld.setTermBr(condBlk, cond, thenBlk, 0, 0, elseBlk, 0, 0);

        bld.positionAtBlock(thenBlk);
        let tv = this.lowerExpr(expr.right);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          if (resParam >= 0) {
            let tvc = this.emitCoerce(tv, this.exprMirTy(tv), dstTy, locId);
            let s0 = this.fn.pushArg(tvc);
            bld.setTermJmp(bld.curBlock, mergeBlk, s0, 1);
          } else {
            bld.setTermJmp(bld.curBlock, mergeBlk, 0, 0);
          }
        }

        bld.positionAtBlock(elseBlk);
        let ev = this.lowerExpr(expr.extra);
        if (!bld.blockIsTerminated(bld.curBlock)) {
          if (resParam >= 0) {
            let evc = this.emitCoerce(ev, this.exprMirTy(ev), dstTy, locId);
            let s1 = this.fn.pushArg(evc);
            bld.setTermJmp(bld.curBlock, mergeBlk, s1, 1);
          } else {
            bld.setTermJmp(bld.curBlock, mergeBlk, 0, 0);
          }
        }

        bld.positionAtBlock(mergeBlk);
        return resParam;
      }
      case NodeKind.Member: {
        let baseV = this.lowerExpr(expr.left);
        if (bld.blockIsTerminated(bld.curBlock)) return -1;
        if (
          this.isZstHirType(expr.resolvedType) ||
          (expr.left != null && this.isZstHirType(expr.left.resolvedType))
        ) {
          // Elide loads of zero-sized struct fields (or fields of zero-sized structs).
          if (dstTy == TY_MIR_PTR_U8 || dstTy == TY_MIR_VOID) return baseV;
          return this.emitCoerce(baseV, this.exprMirTy(baseV), dstTy, locId);
        }
        let baseTy = this.exprMirTy(baseV);
        unsafe { if (baseTy >= 0 && baseTy < this.mod.tyCount && this.mod.tyKind[baseTy] == MIR_TY_GCREF) {
          let sIdx = this.mod.tyExtraStart[baseTy];
          let fIdx = this.findGcFieldIdx(sIdx, expr.resolvedIdx, expr.namePtr, expr.nameLen);
          if (fIdx >= 0) {
            let fTy = this.mod.fieldTy[this.mod.structFieldStart[sIdx] + fIdx];
            let gotV = bld.appendInst1(MIR_OP_GC_GET, fTy, 0, fIdx, 0 as i64, locId, baseV);
            return this.emitCoerce(gotV, fTy, dstTy, locId) if dstTy != fTy && dstTy != TY_MIR_VOID else gotV;
          }
        } }
        let addrV = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, expr.resolvedIdx, 0 as i64, locId, baseV);
        if (expr.intVal > 0 || isFamType(expr.resolvedType)) {
          return this.emitCoerce(addrV, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_PTR_U8 && dstTy != TY_MIR_VOID else addrV;
        }
        let loadTy = dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32;
        return bld.appendInst1(MIR_OP_LOAD, loadTy, 0, 0, 0 as i64, locId, addrV);
      }
      case NodeKind.Index: {
        let addrV = this.lowerIndexAddr(expr, locId);
        if (bld.blockIsTerminated(bld.curBlock)) return -1;
        if (expr.intVal > 0) {
          return this.emitCoerce(addrV, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_PTR_U8 && dstTy != TY_MIR_VOID else addrV;
        }
        let loadTy = dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32;
        return bld.appendInst1(MIR_OP_LOAD, loadTy, 0, 0, 0 as i64, locId, addrV);
      }
      case NodeKind.Assign: {
        return this.lowerAssign(expr, dstTy, locId);
      }
      case NodeKind.Call: {
        return this.lowerCall(expr, dstTy, locId);
      }
      case NodeKind.RecordLit:
      case NodeKind.ArrayLit: {
        unsafe { if (k == NodeKind.RecordLit && (getWasmGcNative() || isNativeGcMode()) && dstTy >= 0 && dstTy < this.mod.tyCount && this.mod.tyKind[dstTy] == MIR_TY_GCREF) {
          return this.lowerGcRecordLit(expr, dstTy, locId);
        } }
        let sz = expr.resolvedIdx if expr.resolvedIdx > 0 else (8 if k == NodeKind.RecordLit else 4);
        let slotKind: i64 = (1 as i64) if (k == NodeKind.RecordLit && expr.op == 1) else (2 as i64);
        let slotPtr = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, sz, slotKind, locId);
        if (k == NodeKind.RecordLit) {
          let prop = expr.firstChild;
          while (prop != null) {
            if (prop.kind == NodeKind.Prop && prop.right != null) {
              let pv = this.lowerExpr(prop.right);
              if (bld.blockIsTerminated(bld.curBlock)) return -1;
              if (this.isZstHirType(prop.resolvedType)) {
                // Elide stores of zero-sized struct fields after evaluating initializer for side effects.
                prop = prop.next;
                continue;
              }
              let fa = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, prop.resolvedIdx, 0 as i64, locId, slotPtr);
              if (prop.intVal > 0) {
                let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, prop.intVal as i64, locId);
                let srcP = this.emitCoerce(pv, this.exprMirTy(pv), TY_MIR_PTR_U8, locId);
                bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, fa, srcP, szV);
              } else {
                let pTy = this.mapHirType(prop.resolvedType);
                if (pTy == TY_MIR_VOID) pTy = this.exprMirTy(pv);
                let prHir = prop.right.resolvedType if prop.right != null else TY_VOID;
                let pvc = this.emitHirCoerce(pv, prHir, prop.resolvedType, this.exprMirTy(pv), pTy, locId);
                bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, fa, pvc);
              }
            }
            prop = prop.next;
          }
        } else {
          let targetElemHir = arrayElemType(expr.resolvedType) if isArrayType(expr.resolvedType) else 0;
          let targetElemMir = this.mapHirType(targetElemHir) if (targetElemHir != 0 && !isArrayType(targetElemHir) && !isStructId(targetElemHir)) else TY_MIR_VOID;
          let elem = expr.firstChild;
          let off = 0;
          while (elem != null) {
            let ev = this.lowerExpr(elem);
            if (bld.blockIsTerminated(bld.curBlock)) return -1;
            let eTy = this.exprMirTy(ev);
            let fa = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, off, 0 as i64, locId, slotPtr);
            if (
              elem.intVal > 0 &&
              ((elem.kind == NodeKind.RecordLit && elem.op == 1) ||
                elem.kind == NodeKind.Member ||
                elem.kind == NodeKind.Index ||
                elem.kind == NodeKind.Ident)
            ) {
              let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, elem.intVal as i64, locId);
              let srcP = this.emitCoerce(ev, eTy, TY_MIR_PTR_U8, locId);
              bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, fa, srcP, szV);
              off += elem.intVal;
            } else {
              let storeTy = targetElemMir if targetElemMir != TY_MIR_VOID else eTy;
              if (storeTy != TY_MIR_VOID) {
                let svc = this.emitHirCoerce(ev, elem.resolvedType, targetElemHir, eTy, storeTy, locId);
                bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, fa, svc);
              }
              unsafe { let step = 1 if storeTy == TY_MIR_BOOL else ((this.mod.tyBits[storeTy] + 7) >> 3 if storeTy >= 0 && storeTy < this.mod.tyCount else 4);
              if (step <= 0) step = 4;
              off += step; }
            }
            elem = elem.next;
          }
          unsafe { if (off > sz) this.fn.instExtra[this.fn.valDefInst[slotPtr]] = off; }
        }
        return this.emitCoerce(slotPtr, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_PTR_U8 && dstTy != TY_MIR_VOID else slotPtr;
      }
      default:
        return this.emitConstZero(dstTy, locId);
    }
  }

  private lowerBinary(expr: AstNode, dstTy: i32, locId: i32): i32 {
    let bld = this.bld;
    let op = expr.op;

    // Short-circuit && and || using SSA block parameters on the merge block.
    if (op == TK_ANDAND) {
      let lv = this.lowerExpr(expr.left);
      if (bld.blockIsTerminated(bld.curBlock)) return -1;
      let lb = this.emitCoerce(lv, this.exprMirTy(lv), TY_MIR_BOOL, locId);
      let lBlk = bld.curBlock;
      let rhsBlk = bld.addBlock(this.fn.rootRegion);
      let falseBlk = bld.addBlock(this.fn.rootRegion);
      let mergeBlk = bld.addBlock(this.fn.rootRegion);
      let resP = bld.addBlockParam(mergeBlk, TY_MIR_BOOL);
      bld.setTermBr(lBlk, lb, rhsBlk, 0, 0, falseBlk, 0, 0);

      bld.positionAtBlock(rhsBlk);
      let rv = this.lowerExpr(expr.right);
      if (!bld.blockIsTerminated(bld.curBlock)) {
        let rb = this.emitCoerce(rv, this.exprMirTy(rv), TY_MIR_BOOL, locId);
        let s0 = this.fn.pushArg(rb);
        bld.setTermJmp(bld.curBlock, mergeBlk, s0, 1);
      }

      bld.positionAtBlock(falseBlk);
      let f0 = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, locId);
      let s1 = this.fn.pushArg(f0);
      bld.setTermJmp(falseBlk, mergeBlk, s1, 1);

      bld.positionAtBlock(mergeBlk);
      return this.emitCoerce(resP, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else resP;
    }

    if (op == TK_OROR) {
      let lv = this.lowerExpr(expr.left);
      if (bld.blockIsTerminated(bld.curBlock)) return -1;
      let lb = this.emitCoerce(lv, this.exprMirTy(lv), TY_MIR_BOOL, locId);
      let lBlk = bld.curBlock;
      let trueBlk = bld.addBlock(this.fn.rootRegion);
      let rhsBlk = bld.addBlock(this.fn.rootRegion);
      let mergeBlk = bld.addBlock(this.fn.rootRegion);
      let resP = bld.addBlockParam(mergeBlk, TY_MIR_BOOL);
      bld.setTermBr(lBlk, lb, trueBlk, 0, 0, rhsBlk, 0, 0);

      bld.positionAtBlock(trueBlk);
      let t0 = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, locId);
      let s0 = this.fn.pushArg(t0);
      bld.setTermJmp(trueBlk, mergeBlk, s0, 1);

      bld.positionAtBlock(rhsBlk);
      let rv = this.lowerExpr(expr.right);
      if (!bld.blockIsTerminated(bld.curBlock)) {
        let rb = this.emitCoerce(rv, this.exprMirTy(rv), TY_MIR_BOOL, locId);
        let s1 = this.fn.pushArg(rb);
        bld.setTermJmp(bld.curBlock, mergeBlk, s1, 1);
      }

      bld.positionAtBlock(mergeBlk);
      return this.emitCoerce(resP, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else resP;
    }

    let lv = this.lowerExpr(expr.left);
    let rv = this.lowerExpr(expr.right);
    if (bld.blockIsTerminated(bld.curBlock)) return -1;
    let lHir = expr.left.resolvedType if expr.left != null else TY_I32;
    let rHir = expr.right.resolvedType if expr.right != null else TY_I32;
    let lTy = this.exprMirTy(lv);
    let rTy = this.exprMirTy(rv);
    let isUns = this.isUnsignedHirType(lHir) || this.isUnsignedHirType(rHir);
    let lIsHalf = isHalfFloatType(lHir);
    let rIsHalf = isHalfFloatType(rHir);
    let lIs128 = isInt128Type(lHir);
    let rIs128 = isInt128Type(rHir);
    let isFlt = lTy == TY_MIR_F64 || rTy == TY_MIR_F64 || lTy == TY_MIR_F32 || rTy == TY_MIR_F32 || lIsHalf || rIsHalf;

    if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE) {
      if (lIs128 || rIs128) {
        let opHir = TY_U128 if (lHir == TY_U128 || rHir == TY_U128) else TY_I128;
        let lc = this.emitHirCoerce(lv, lHir, opHir, lTy, TY_MIR_I64X2, locId);
        let rc = this.emitHirCoerce(rv, rHir, opHir, rTy, TY_MIR_I64X2, locId);
        let res = this.emit128Cmp(op, lc, rc, opHir == TY_I128, locId);
        return this.emitCoerce(res, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else res;
      }
      unsafe { let lIsGc = lTy >= 0 && lTy < this.mod.tyCount && this.mod.tyKind[lTy] == MIR_TY_GCREF;
      let rIsGc = rTy >= 0 && rTy < this.mod.tyCount && this.mod.tyKind[rTy] == MIR_TY_GCREF;
      if ((op == TK_EQEQ || op == TK_NEQ) && (lIsGc || rIsGc)) {
        let lc = lv;
        let rc = rv;
        if (lIsGc && !rIsGc) {
          rc = bld.appendInst0(MIR_OP_CONST_NULL, lTy, 0, 0, 0 as i64, locId);
        } else if (rIsGc && !lIsGc) {
          lc = bld.appendInst0(MIR_OP_CONST_NULL, rTy, 0, 0, 0 as i64, locId);
        }
        let cc = MIR_CC_EQ if op == TK_EQEQ else MIR_CC_NE;
        let res = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, locId, lc, rc);
        return this.emitCoerce(res, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else res;
      } }
      let opTy = lTy;
      if (isFlt) {
        opTy = TY_MIR_F64 if (lTy == TY_MIR_F64 || rTy == TY_MIR_F64) else TY_MIR_F32;
      } else if (lTy != rTy) {
        unsafe { if (lTy == TY_MIR_I64 || rTy == TY_MIR_I64) opTy = TY_MIR_I64;
        else if (lTy == TY_MIR_U64 || rTy == TY_MIR_U64) opTy = TY_MIR_U64;
        else if (this.mod.tyKind[lTy] == MIR_TY_PTR && this.mod.tyKind[rTy] == MIR_TY_PTR) opTy = lTy;
        else opTy = TY_MIR_I32; }
      }
      let lc = lv;
      let rc = rv;
      if (lIsHalf || rIsHalf) {
        let opHir = TY_F64 if opTy == TY_MIR_F64 else TY_F32;
        lc = this.emitHirCoerce(lv, lHir, opHir, lTy, opTy, locId);
        rc = this.emitHirCoerce(rv, rHir, opHir, rTy, opTy, locId);
      } else {
        lc = this.emitCoerce(lv, lTy, opTy, locId);
        rc = this.emitCoerce(rv, rTy, opTy, locId);
      }
      let cc = MIR_CC_EQ;
      if (op == TK_NEQ) cc = MIR_CC_NE;
      else if (op == TK_LT) cc = MIR_CC_ULT if (isUns && !isFlt) else MIR_CC_SLT;
      else if (op == TK_LTE) cc = MIR_CC_ULE if (isUns && !isFlt) else MIR_CC_SLE;
      else if (op == TK_GT) cc = MIR_CC_UGT if (isUns && !isFlt) else MIR_CC_SGT;
      else if (op == TK_GTE) cc = MIR_CC_UGE if (isUns && !isFlt) else MIR_CC_SGE;
      let cmpOp = MIR_OP_FCMP if isFlt else MIR_OP_ICMP;
      let res = bld.appendInst2(cmpOp, TY_MIR_BOOL, 0, cc, 0 as i64, locId, lc, rc);
      return this.emitCoerce(res, TY_MIR_BOOL, dstTy, locId) if dstTy != TY_MIR_BOOL && dstTy != TY_MIR_VOID else res;
    }

    if (lIsHalf || rIsHalf) {
      let calcMir = TY_MIR_F64 if (lTy == TY_MIR_F64 || rTy == TY_MIR_F64) else TY_MIR_F32;
      let calcHir = TY_F64 if calcMir == TY_MIR_F64 else TY_F32;
      let lc = this.emitHirCoerce(lv, lHir, calcHir, lTy, calcMir, locId);
      let rc = this.emitHirCoerce(rv, rHir, calcHir, rTy, calcMir, locId);
      let mop = MIR_OP_FADD;
      switch (op) {
        case TK_PLUS: mop = MIR_OP_FADD; break;
        case TK_MINUS: mop = MIR_OP_FSUB; break;
        case TK_STAR: mop = MIR_OP_FMUL; break;
        case TK_SLASH: mop = MIR_OP_FDIV; break;
        case TK_PERCENT: mop = MIR_OP_FREM; break;
        default: break;
      }
      let res = bld.appendInst2(mop, calcMir, 0, 0, 0 as i64, locId, lc, rc);
      let outMir = dstTy if dstTy != TY_MIR_VOID else calcMir;
      return this.emitHirCoerce(res, calcHir, expr.resolvedType, calcMir, outMir, locId);
    }

    if (lIs128 || rIs128) {
      let calcHir = TY_U128 if (lHir == TY_U128 || rHir == TY_U128) else TY_I128;
      let res128 = -1;
      if (op == TK_SHL) {
        let lc = this.emitHirCoerce(lv, lHir, lHir if lIs128 else calcHir, lTy, TY_MIR_I64X2, locId);
        res128 = this.emit128Shl(lc, rv, locId);
      } else if (op == TK_SHR) {
        let lc = this.emitHirCoerce(lv, lHir, lHir if lIs128 else calcHir, lTy, TY_MIR_I64X2, locId);
        res128 = this.emit128Shr(lc, rv, !this.isUnsignedHirType(lHir), locId);
      } else {
        let lc = this.emitHirCoerce(lv, lHir, calcHir, lTy, TY_MIR_I64X2, locId);
        let rc = this.emitHirCoerce(rv, rHir, calcHir, rTy, TY_MIR_I64X2, locId);
        switch (op) {
          case TK_PLUS: res128 = this.emit128Add(lc, rc, locId); break;
          case TK_MINUS: res128 = this.emit128Sub(lc, rc, locId); break;
          case TK_STAR: res128 = this.emit128Mul(lc, rc, locId); break;
          case TK_SLASH: res128 = this.emit128DivRem(lc, rc, calcHir == TY_I128, false, locId); break;
          case TK_PERCENT: res128 = this.emit128DivRem(lc, rc, calcHir == TY_I128, true, locId); break;
          case TK_AMP: res128 = this.emit128Bitwise(MIR_OP_AND, lc, rc, locId); break;
          case TK_PIPE: res128 = this.emit128Bitwise(MIR_OP_OR, lc, rc, locId); break;
          case TK_CARET: res128 = this.emit128Bitwise(MIR_OP_XOR, lc, rc, locId); break;
          default: res128 = lc; break;
        }
      }
      if (dstTy != TY_MIR_VOID && dstTy != TY_MIR_I64X2) {
        return this.emitHirCoerce(res128, calcHir, expr.resolvedType, TY_MIR_I64X2, dstTy, locId);
      }
      return res128;
    }

    let opTy = dstTy if dstTy != TY_MIR_VOID else lTy;
    if (opTy == TY_MIR_BOOL) opTy = TY_MIR_I32;
    let isFltOp = opTy == TY_MIR_F32 || opTy == TY_MIR_F64;
    let lc = this.emitCoerce(lv, lTy, opTy, locId);
    let rc = this.emitCoerce(rv, rTy, opTy, locId);

    let mop = MIR_OP_ADD;
    switch (op) {
      case TK_PLUS: mop = MIR_OP_FADD if isFltOp else MIR_OP_ADD; break;
      case TK_MINUS: mop = MIR_OP_FSUB if isFltOp else MIR_OP_SUB; break;
      case TK_STAR: mop = MIR_OP_FMUL if isFltOp else MIR_OP_MUL; break;
      case TK_SLASH: mop = MIR_OP_FDIV if isFltOp else (MIR_OP_UDIV if isUns else MIR_OP_SDIV); break;
      case TK_PERCENT: mop = MIR_OP_FREM if isFltOp else (MIR_OP_UREM if isUns else MIR_OP_SREM); break;
      case TK_AMP: mop = MIR_OP_AND; break;
      case TK_PIPE: mop = MIR_OP_OR; break;
      case TK_CARET: mop = MIR_OP_XOR; break;
      case TK_SHL: mop = MIR_OP_SHL; break;
      case TK_SHR: mop = MIR_OP_LSHR if isUns else MIR_OP_ASHR; break;
      default: break;
    }
    let iFlags = 0;
    if (
      getSanitizeOverflow() != 0 &&
      !isUns &&
      (mop == MIR_OP_ADD || mop == MIR_OP_SUB || mop == MIR_OP_MUL) &&
      (opTy == TY_MIR_I32 || opTy == TY_MIR_I64)
    ) {
      iFlags = OVF_TRAP;
    }
    let res = bld.appendInst2(mop, opTy, iFlags, 0, 0 as i64, locId, lc, rc);
    return this.emitCoerce(res, opTy, dstTy, locId) if dstTy != opTy && dstTy != TY_MIR_VOID else res;
  }

  private lowerAssign(expr: AstNode, dstTy: i32, locId: i32): i32 {
    let bld = this.bld;
    let lhs = expr.left;
    if (lhs == null) return -1;
    let op = expr.op;

    let rhsV = this.lowerExpr(expr.right);
    if (bld.blockIsTerminated(bld.curBlock)) return -1;
    let rTy = this.exprMirTy(rhsV);
    let rHir = expr.right.resolvedType if expr.right != null else TY_VOID;

    if (lhs.kind == NodeKind.Ident) {
      if (lhs.resolvedIdx >= 0 && lhs.resolvedIdx <= this.maxLocal) {
        unsafe { let lTy = this.localMirTys[lhs.resolvedIdx];
        let storeV = this.emitHirCoerce(rhsV, rHir, lhs.resolvedType, rTy, lTy, locId);
        if (lhs.intVal > 0 && op == TK_EQ) {
          let curPtr = bld.appendInst1(MIR_OP_STACK_LOAD, lTy, 0, 0, 0 as i64, locId, this.localSlotVals[lhs.resolvedIdx]);
          let curRaw = this.emitCoerce(curPtr, lTy, TY_MIR_PTR_U8, locId);
          let rhsRaw = this.emitCoerce(storeV, lTy, TY_MIR_PTR_U8, locId);
          let nullV = bld.appendInst0(MIR_OP_CONST_NULL, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId);
          let isNonNull = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, curRaw, nullV);
          let srcBlk = bld.curBlock;
          let copyBlk = bld.addBlock(this.fn.rootRegion);
          let setBlk = bld.addBlock(this.fn.rootRegion);
          let doneBlk = bld.addBlock(this.fn.rootRegion);
          bld.setTermBr(srcBlk, isNonNull, copyBlk, 0, 0, setBlk, 0, 0);

          bld.positionAtBlock(copyBlk);
          let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, lhs.intVal as i64, locId);
          bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, curRaw, rhsRaw, szV);
          bld.setTermJmp(copyBlk, doneBlk, 0, 0);

          bld.positionAtBlock(setBlk);
          bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[lhs.resolvedIdx], storeV);
          bld.setTermJmp(setBlk, doneBlk, 0, 0);

          bld.positionAtBlock(doneBlk);
          if (dstTy == TY_MIR_VOID) return -1;
          let resV = bld.appendInst1(MIR_OP_STACK_LOAD, lTy, 0, 0, 0 as i64, locId, this.localSlotVals[lhs.resolvedIdx]);
          return this.emitCoerce(resV, lTy, dstTy, locId);
        }
        if (op != TK_EQ) {
          let curV = bld.appendInst1(MIR_OP_STACK_LOAD, lTy, 0, 0, 0 as i64, locId, this.localSlotVals[lhs.resolvedIdx]);
          storeV = this.applyCompoundOpHir(op, curV, storeV, lhs.resolvedType, lTy, this.isUnsignedHirType(lhs.resolvedType), locId);
        }
        bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[lhs.resolvedIdx], storeV);
        return this.emitCoerce(storeV, lTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
      } else if (lhs.resolvedIdx < 0) {
        let gIdx = -(lhs.resolvedIdx + 1);
        if (gIdx >= 0 && gIdx < this.mod.globalCount) {
          unsafe { let gTy = this.mod.globalTy[gIdx];
          if (op == TK_EQ) {
            let vsz = lhs.intVal if lhs.intVal > 0 else this.findValueStructSize(lhs.resolvedType);
            if (vsz > 0) {
              let curPtr = bld.appendInst0(MIR_OP_GLOBAL_LOAD, gTy, 0, gIdx, 0 as i64, locId);
              let curRaw = this.emitCoerce(curPtr, gTy, TY_MIR_PTR_U8, locId);
              let nullV = bld.appendInst0(MIR_OP_CONST_NULL, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId);
              let isNonNull = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, locId, curRaw, nullV);
              let srcBlk = bld.curBlock;
              let hasBlk = bld.addBlock(this.fn.rootRegion);
              let allocBlk = bld.addBlock(this.fn.rootRegion);
              let copyBlk = bld.addBlock(this.fn.rootRegion);
              let dstPtr = bld.addBlockParam(copyBlk, TY_MIR_PTR_U8);
              bld.setTermBr(srcBlk, isNonNull, hasBlk, 0, 0, allocBlk, 0, 0);

              bld.positionAtBlock(hasBlk);
              let a0 = this.fn.pushArg(curRaw);
              bld.setTermJmp(hasBlk, copyBlk, a0, 1);

              bld.positionAtBlock(allocBlk);
              let heapBuf = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, vsz, 2 as i64, locId);
              let heapStore = this.emitCoerce(heapBuf, TY_MIR_PTR_U8, gTy, locId);
              bld.appendInst1(MIR_OP_GLOBAL_STORE, TY_MIR_VOID, 0, gIdx, 0 as i64, locId, heapStore);
              let a1 = this.fn.pushArg(heapBuf);
              bld.setTermJmp(allocBlk, copyBlk, a1, 1);

              bld.positionAtBlock(copyBlk);
              let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, vsz as i64, locId);
              let rhsRaw = this.emitCoerce(rhsV, rTy, TY_MIR_PTR_U8, locId);
              bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, dstPtr, rhsRaw, szV);
              return this.emitCoerce(dstPtr, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
            }
          }
          let storeV = this.emitHirCoerce(rhsV, rHir, lhs.resolvedType, rTy, gTy, locId);
          if (op != TK_EQ) {
            let curV = bld.appendInst0(MIR_OP_GLOBAL_LOAD, gTy, 0, gIdx, 0 as i64, locId);
            storeV = this.applyCompoundOpHir(op, curV, storeV, lhs.resolvedType, gTy, this.isUnsignedHirType(lhs.resolvedType), locId);
          }
          bld.appendInst1(MIR_OP_GLOBAL_STORE, TY_MIR_VOID, 0, gIdx, 0 as i64, locId, storeV);
          return this.emitCoerce(storeV, gTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
        }
      }
      return -1;
    }

    if (lhs.kind == NodeKind.Member) {
      let baseV = this.lowerExpr(lhs.left);
      if (bld.blockIsTerminated(bld.curBlock)) return -1;
      if (
        op == TK_EQ &&
        (this.isZstHirType(lhs.resolvedType) ||
          (lhs.left != null && this.isZstHirType(lhs.left.resolvedType)))
      ) {
        // Elide stores of zero-sized struct fields (LHS/RHS already evaluated for side effects).
        return this.emitCoerce(rhsV, rTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
      }
      let baseTy = this.exprMirTy(baseV);
      unsafe { if (baseTy >= 0 && baseTy < this.mod.tyCount && this.mod.tyKind[baseTy] == MIR_TY_GCREF) {
        let sIdx = this.mod.tyExtraStart[baseTy];
        let fIdx = this.findGcFieldIdx(sIdx, lhs.resolvedIdx, lhs.namePtr, lhs.nameLen);
        if (fIdx >= 0) {
          let fTy = this.mod.fieldTy[this.mod.structFieldStart[sIdx] + fIdx];
          let storeV = rhsV;
          if (expr.right != null && expr.right.kind == NodeKind.Null && this.mod.tyKind[fTy] == MIR_TY_GCREF) {
            storeV = bld.appendInst0(MIR_OP_CONST_NULL, fTy, 0, 0, 0 as i64, locId);
          } else {
            storeV = this.emitCoerce(rhsV, rTy, fTy, locId);
          }
          if (op != TK_EQ) {
            let curV = bld.appendInst1(MIR_OP_GC_GET, fTy, 0, fIdx, 0 as i64, locId, baseV);
            storeV = this.applyCompoundOp(op, curV, storeV, fTy, this.isUnsignedHirType(lhs.resolvedType), locId);
          }
          bld.appendInst2(MIR_OP_GC_SET, TY_MIR_VOID, 0, fIdx, 0 as i64, locId, baseV, storeV);
          return this.emitCoerce(storeV, fTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
        }
      } }
      let addrV = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, lhs.resolvedIdx, 0 as i64, locId, baseV);
      if (lhs.intVal > 0 && op == TK_EQ) {
        let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, lhs.intVal as i64, locId);
        let srcP = this.emitCoerce(rhsV, rTy, TY_MIR_PTR_U8, locId);
        bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, addrV, srcP, szV);
        return this.emitCoerce(addrV, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
      }
      let lTy = this.mapHirType(lhs.resolvedType);
      if (lTy == TY_MIR_VOID) lTy = rTy;
      let storeV = this.emitHirCoerce(rhsV, rHir, lhs.resolvedType, rTy, lTy, locId);
      if (op != TK_EQ) {
        let curV = bld.appendInst1(MIR_OP_LOAD, lTy, 0, 0, 0 as i64, locId, addrV);
        storeV = this.applyCompoundOpHir(op, curV, storeV, lhs.resolvedType, lTy, this.isUnsignedHirType(lhs.resolvedType), locId);
      }
      bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, addrV, storeV);
      return this.emitCoerce(storeV, lTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
    }

    if (lhs.kind == NodeKind.Index) {
      let addrV = this.lowerIndexAddr(lhs, locId);
      if (bld.blockIsTerminated(bld.curBlock)) return -1;
      if (lhs.intVal > 0 && op == TK_EQ) {
        let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, lhs.intVal as i64, locId);
        let srcP = this.emitCoerce(rhsV, rTy, TY_MIR_PTR_U8, locId);
        bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, addrV, srcP, szV);
        return this.emitCoerce(addrV, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
      }
      let lTy = this.mapHirType(lhs.resolvedType);
      if (lTy == TY_MIR_VOID) lTy = rTy;
      let storeV = this.emitHirCoerce(rhsV, rHir, lhs.resolvedType, rTy, lTy, locId);
      if (op != TK_EQ) {
        let curV = bld.appendInst1(MIR_OP_LOAD, lTy, 0, 0, 0 as i64, locId, addrV);
        storeV = this.applyCompoundOpHir(op, curV, storeV, lhs.resolvedType, lTy, this.isUnsignedHirType(lhs.resolvedType), locId);
      }
      bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, addrV, storeV);
      return this.emitCoerce(storeV, lTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
    }

    if (lhs.kind == NodeKind.Unary && lhs.op == TK_STAR) {
      let ptrV = this.lowerExpr(lhs.left);
      if (bld.blockIsTerminated(bld.curBlock)) return -1;
      if (lhs.intVal > 0 && op == TK_EQ) {
        let szV = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, lhs.intVal as i64, locId);
        let srcP = this.emitCoerce(rhsV, rTy, TY_MIR_PTR_U8, locId);
        bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, ptrV, srcP, szV);
        return this.emitCoerce(ptrV, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
      }
      let lTy = this.mapHirType(lhs.resolvedType);
      if (lTy == TY_MIR_VOID) lTy = rTy;
      let storeV = this.emitHirCoerce(rhsV, rHir, lhs.resolvedType, rTy, lTy, locId);
      if (op != TK_EQ) {
        let curV = bld.appendInst1(MIR_OP_LOAD, lTy, 0, 0, 0 as i64, locId, ptrV);
        storeV = this.applyCompoundOpHir(op, curV, storeV, lhs.resolvedType, lTy, this.isUnsignedHirType(lhs.resolvedType), locId);
      }
      bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, ptrV, storeV);
      return this.emitCoerce(storeV, lTy, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
    }

    return -1;
  }

  private applyCompoundOpHir(op: i32, lhsV: i32, rhsV: i32, lhsHir: i32, ty: i32, isUns: bool, locId: i32): i32 {
    if (isInt128Type(lhsHir)) {
      if (op == TK_PLUSEQ) return this.emit128Add(lhsV, rhsV, locId);
      if (op == TK_MINUSEQ) return this.emit128Sub(lhsV, rhsV, locId);
      if (op == TK_STAREQ) return this.emit128Mul(lhsV, rhsV, locId);
      if (op == TK_SLASHEQ) return this.emit128DivRem(lhsV, rhsV, !isUns, false, locId);
      if (op == TK_PERCENTEQ) return this.emit128DivRem(lhsV, rhsV, !isUns, true, locId);
      if (op == TK_AMPEQ) return this.emit128Bitwise(MIR_OP_AND, lhsV, rhsV, locId);
      if (op == TK_PIPEEQ) return this.emit128Bitwise(MIR_OP_OR, lhsV, rhsV, locId);
      if (op == TK_CARETEQ) return this.emit128Bitwise(MIR_OP_XOR, lhsV, rhsV, locId);
      if (op == TK_SHLEQ) return this.emit128Shl(lhsV, rhsV, locId);
      if (op == TK_SHREQ) return this.emit128Shr(lhsV, rhsV, !isUns, locId);
      return lhsV;
    }
    if (isHalfFloatType(lhsHir)) {
      let lf = this.emitF16ToF32(lhsV, locId) if lhsHir == TY_F16 else this.emitBf16ToF32(lhsV, locId);
      let rf = this.emitF16ToF32(rhsV, locId) if lhsHir == TY_F16 else this.emitBf16ToF32(rhsV, locId);
      let resF = this.applyCompoundOp(op, lf, rf, TY_MIR_F32, false, locId);
      return this.emitF32ToF16(resF, locId) if lhsHir == TY_F16 else this.emitF32ToBf16(resF, locId);
    }
    return this.applyCompoundOp(op, lhsV, rhsV, ty, isUns, locId);
  }

  private applyCompoundOp(op: i32, lhsV: i32, rhsV: i32, ty: i32, isUns: bool, locId: i32): i32 {
    let isFlt = ty == TY_MIR_F32 || ty == TY_MIR_F64;
    let mop = MIR_OP_ADD;
    if (op == TK_PLUSEQ) mop = MIR_OP_FADD if isFlt else MIR_OP_ADD;
    else if (op == TK_MINUSEQ) mop = MIR_OP_FSUB if isFlt else MIR_OP_SUB;
    else if (op == TK_STAREQ) mop = MIR_OP_FMUL if isFlt else MIR_OP_MUL;
    else if (op == TK_SLASHEQ) mop = MIR_OP_FDIV if isFlt else (MIR_OP_UDIV if isUns else MIR_OP_SDIV);
    else if (op == TK_PERCENTEQ) mop = MIR_OP_FREM if isFlt else (MIR_OP_UREM if isUns else MIR_OP_SREM);
    else if (op == TK_AMPEQ) mop = MIR_OP_AND;
    else if (op == TK_PIPEEQ) mop = MIR_OP_OR;
    else if (op == TK_CARETEQ) mop = MIR_OP_XOR;
    else if (op == TK_SHLEQ) mop = MIR_OP_SHL;
    else if (op == TK_SHREQ) mop = MIR_OP_LSHR if isUns else MIR_OP_ASHR;
    let iFlags = 0;
    if (
      getSanitizeOverflow() != 0 &&
      !isUns &&
      (mop == MIR_OP_ADD || mop == MIR_OP_SUB || mop == MIR_OP_MUL) &&
      (ty == TY_MIR_I32 || ty == TY_MIR_I64)
    ) {
      iFlags = OVF_TRAP;
    }
    return this.bld.appendInst2(mop, ty, iFlags, 0, 0 as i64, locId, lhsV, rhsV);
  }

  private lowerGcRecordLit(expr: AstNode, dstTy: i32, locId: i32): i32 {
    let bld = this.bld;
    unsafe { let sIdx = this.mod.tyExtraStart[dstTy];
    let fs = this.mod.structFieldStart[sIdx];
    let fc = this.mod.structFieldCount[sIdx];
    let scMark = scratchMark();
    let argVals = scratchAlloc(((fc + 1) as usize) * 4) as i32*;
    for (let fi = 0; fi < fc; fi += 1) {
      let fieldIdx = fs + fi;
      let fTy = this.mod.fieldTy[fieldIdx];
      let fOff = this.mod.fieldOffset[fieldIdx];
      let fNamePtr = this.mod.fieldNamePtr[fieldIdx];
      let fNameLen = this.mod.fieldNameLen[fieldIdx];
      let matched: AstNode? = null;
      let prop = expr.firstChild;
      while (prop != null) {
        if (prop.kind == NodeKind.Prop && prop.right != null) {
          if (
            (fNameLen > 0 && prop.nameLen == fNameLen && bytesSliceEqual(prop.namePtr, prop.nameLen, fNamePtr, fNameLen)) ||
            prop.resolvedIdx == fOff
          ) {
            matched = prop.right;
            break;
          }
        }
        prop = prop.next;
      }
      if (matched != null) {
        if (matched.kind == NodeKind.Null && this.mod.tyKind[fTy] == MIR_TY_GCREF) {
          argVals[fi] = bld.appendInst0(MIR_OP_CONST_NULL, fTy, 0, 0, 0 as i64, locId);
        } else {
          let pv = this.lowerExpr(matched);
          if (bld.blockIsTerminated(bld.curBlock)) {
            scratchReset(scMark);
            return -1;
          }
          argVals[fi] = this.emitCoerce(pv, this.exprMirTy(pv), fTy, locId);
        }
      } else {
        argVals[fi] = this.emitConstZero(fTy, locId);
      }
    }
    let res = bld.appendInstN(MIR_OP_GC_NEW, dstTy, 0, sIdx, 0 as i64, locId, argVals, fc);
    scratchReset(scMark);
    return res; }
  }

  private lowerCall(expr: AstNode, dstTy: i32, locId: i32): i32 {
    let argc = 0;
    let a = expr.firstChild;
    while (a != null) {
      argc += 1;
      a = a.next;
    }
    let scMark = scratchMark();
    unsafe { let args = scratchAlloc(((argc + 1) as usize) * 4) as i32*;
    let res = this.lowerCallWithArgs(expr, dstTy, locId, args, argc);
    scratchReset(scMark);
    return res; }
  }

  private lowerCallWithArgs(expr: AstNode, dstTy: i32, locId: i32, args: i32*, argc: i32): i32 {
    let bld = this.bld;
    let mod = this.mod;
    let calleeIdx = expr.resolvedIdx;
    if (calleeIdx == BUILTIN_VA_START) {
      if (this.curFnVaPtrParamVal >= 0) return this.curFnVaPtrParamVal;
      return bld.appendInst0(MIR_OP_CONST_NULL, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId);
    }
    if (calleeIdx == BUILTIN_VA_END) {
      return -1;
    }
    if (calleeIdx == BUILTIN_VA_ARG) {
      let a0 = expr.firstChild;
      if (a0 == null) return this.emitConstZero(dstTy, locId);
      let tHir = expr.intVal;
      let tMir = this.mapHirType(tHir);
      let loadTy = tMir if tMir != TY_MIR_VOID else TY_MIR_I32;
      let curPtr = -1;
      let apLocal = -1;
      if (a0.kind == NodeKind.Ident && a0.resolvedIdx >= 0 && a0.resolvedIdx <= this.maxLocal) {
        apLocal = a0.resolvedIdx;
        unsafe { curPtr = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId, this.localSlotVals[apLocal]); }
      } else {
        curPtr = this.lowerExpr(a0);
      }
      let isVec128 = loadTy == TY_MIR_I64X2 || loadTy == TY_MIR_V128;
      let res = bld.appendInst1(MIR_OP_VEC_OP, loadTy, 0, VEC_LOAD_128, 0 as i64, locId, curPtr) if isVec128 else bld.appendInst1(MIR_OP_LOAD, loadTy, 0, 0, 0 as i64, locId, curPtr);
      let step = 16 if isVec128 else 8;
      let nextPtr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, step, 0 as i64, locId, curPtr);
      if (apLocal >= 0) {
        unsafe { bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, this.localSlotVals[apLocal], nextPtr); }
      }
      return this.emitCoerce(res, loadTy, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != loadTy) else res;
    }
    let ai = 0;
    let a = expr.firstChild;
    while (a != null) {
      if (calleeIdx == BUILTIN_THREAD_SPAWN && ai == 0 && a.kind == NodeKind.Ident) {
        unsafe { args[ai] = bld.appendInst0(MIR_OP_FN_ADDR, TY_MIR_I32, 0, a.resolvedIdx, a.resolvedIdx as i64, locId); }
      } else {
        unsafe { args[ai] = this.lowerExpr(a); }
      }
      if (bld.blockIsTerminated(bld.curBlock)) return -1;
      ai += 1;
      a = a.next;
    }

    if (calleeIdx >= 0 && calleeIdx < mod.fnCount) {
      let callee = mod.getFunc(calleeIdx);
      let isVtabFn = false;
      if (callee.nameLen >= 7) {
        let np = callee.namePtr;
        let lim = callee.nameLen - 7;
        for (let oi = 0; oi <= lim; oi += 1) {
          if (bytesSliceEqual(np + (oi as usize), 7, "__vtab_" as usize, 7)) {
            isVtabFn = true;
            break;
          }
        }
      }
      if (isVtabFn) {
        let vtSz = (argc * 4) if argc > 0 else 4;
        let vtBuf = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, vtSz, 4 as i64, locId);
        for (let i = 0; i < argc; i += 1) {
          let fa = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, i * 4, 0 as i64, locId, vtBuf);
          unsafe { let fv = this.emitCoerce(args[i], this.exprMirTy(args[i]), TY_MIR_I32, locId);
          bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, fa, fv); }
        }
        return this.emitCoerce(vtBuf, TY_MIR_PTR_U8, dstTy, locId) if dstTy != TY_MIR_VOID else -1;
      }
      let isVariadicCall = (callee.fnFlags & FN_FLAG_VARIADIC) != 0;
      let calleeFiPtr = this.findFnInfoByIdx(calleeIdx);
      let passCnt = callee.paramCount;
      if (isVariadicCall && callee.linkage == LINK_IMPORT) {
        let fixedCnt = callee.paramCount;
        passCnt = argc if argc > fixedCnt else fixedCnt;
        this.ensureCallArgCap(passCnt);
        for (let i = 0; i < passCnt; i += 1) {
          if (i < fixedCnt) {
            unsafe { let pTy = callee.valTy[callee.paramValStart + i];
            if (i < argc) {
              let argNode = nthArgNode(expr.firstChild, i);
              let aHir = argNode.resolvedType if argNode != null else TY_VOID;
              let pHir = TY_VOID;
              if (calleeFiPtr != 0) {
                let cfi = calleeFiPtr as FunctionInfo;
                if (cfi.paramTypesPtr != 0 && i < cfi.paramCount) {
                  pHir = (cfi.paramTypesPtr as i32*)[i];
                }
              }
              if (isHalfFloatType(aHir) || isHalfFloatType(pHir) || isInt128Type(aHir) || isInt128Type(pHir)) {
                this.callArgBuf[i] = this.emitHirCoerce(args[i], aHir, pHir, this.exprMirTy(args[i]), pTy, locId);
              } else {
                this.callArgBuf[i] = this.emitCoerce(args[i], this.exprMirTy(args[i]), pTy, locId);
              }
            } else {
              this.callArgBuf[i] = this.emitConstZero(pTy, locId);
            } }
          } else {
            // C default argument promotions for trailing variadic arguments.
            unsafe { let argNode = nthArgNode(expr.firstChild, i);
            let aHir = argNode.resolvedType if argNode != null else TY_VOID;
            let aMir = this.exprMirTy(args[i]);
            if (isHalfFloatType(aHir)) {
              this.callArgBuf[i] = this.emitHirCoerce(args[i], aHir, TY_F64, aMir, TY_MIR_F64, locId);
            } else if (aMir == TY_MIR_F32) {
              this.callArgBuf[i] = this.emitCoerce(args[i], aMir, TY_MIR_F64, locId);
            } else if (aMir == TY_MIR_BOOL || aMir == TY_MIR_I8 || aMir == TY_MIR_U8 || aMir == TY_MIR_I16 || aMir == TY_MIR_U16) {
              this.callArgBuf[i] = this.emitCoerce(args[i], aMir, TY_MIR_I32, locId);
            } else {
              this.callArgBuf[i] = args[i];
            } }
          }
        }
      } else if (isVariadicCall && callee.linkage != LINK_IMPORT) {
        let fixedCnt = callee.paramCount - 1;
        passCnt = callee.paramCount;
        this.ensureCallArgCap(passCnt);
        for (let i = 0; i < fixedCnt; i += 1) {
          unsafe { let pTy = callee.valTy[callee.paramValStart + i];
          if (i < argc) {
            let argNode = nthArgNode(expr.firstChild, i);
            let aHir = argNode.resolvedType if argNode != null else TY_VOID;
            let pHir = TY_VOID;
            if (calleeFiPtr != 0) {
              let cfi = calleeFiPtr as FunctionInfo;
              if (cfi.paramTypesPtr != 0 && i < cfi.paramCount) {
                pHir = (cfi.paramTypesPtr as i32*)[i];
              }
            }
            if (isHalfFloatType(aHir) || isHalfFloatType(pHir) || isInt128Type(aHir) || isInt128Type(pHir)) {
              this.callArgBuf[i] = this.emitHirCoerce(args[i], aHir, pHir, this.exprMirTy(args[i]), pTy, locId);
            } else {
              this.callArgBuf[i] = this.emitCoerce(args[i], this.exprMirTy(args[i]), pTy, locId);
            }
          } else {
            this.callArgBuf[i] = this.emitConstZero(pTy, locId);
          } }
        }
        let extraCnt = argc - fixedCnt;
        if (extraCnt > 0) {
          let vaBytes = 0;
          for (let k = fixedCnt; k < argc; k += 1) {
            unsafe { let aMir = this.exprMirTy(args[k]);
            vaBytes += 16 if (aMir == TY_MIR_I64X2 || aMir == TY_MIR_V128) else 8; }
          }
          let vaSlot = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, vaBytes, 1 as i64, locId);
          let off = 0;
          for (let k = fixedCnt; k < argc; k += 1) {
            unsafe { let av = args[k];
            let aMir = this.exprMirTy(av);
            let fa = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, off, 0 as i64, locId, vaSlot);
            if (aMir == TY_MIR_I64X2 || aMir == TY_MIR_V128) {
              bld.appendInst2(MIR_OP_VEC_OP, TY_MIR_VOID, 0, VEC_STORE_128, 0 as i64, locId, fa, av);
              off += 16;
            } else {
              bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, locId, fa, av);
              off += 8;
            } }
          }
          unsafe { this.callArgBuf[fixedCnt] = vaSlot; }
        } else {
          unsafe { this.callArgBuf[fixedCnt] = bld.appendInst0(MIR_OP_CONST_NULL, TY_MIR_PTR_U8, 0, 0, 0 as i64, locId); }
        }
      } else {
        this.ensureCallArgCap(passCnt);
        for (let i = 0; i < passCnt; i += 1) {
          unsafe { let pTy = callee.valTy[callee.paramValStart + i];
          if (i < argc) {
            let argNode = nthArgNode(expr.firstChild, i);
            let aHir = argNode.resolvedType if argNode != null else TY_VOID;
            let pHir = TY_VOID;
            if (calleeFiPtr != 0) {
              let cfi = calleeFiPtr as FunctionInfo;
              if (cfi.paramTypesPtr != 0 && i < cfi.paramCount) {
                pHir = (cfi.paramTypesPtr as i32*)[i];
              }
            }
            if (isHalfFloatType(aHir) || isHalfFloatType(pHir) || isInt128Type(aHir) || isInt128Type(pHir)) {
              this.callArgBuf[i] = this.emitHirCoerce(args[i], aHir, pHir, this.exprMirTy(args[i]), pTy, locId);
            } else {
              this.callArgBuf[i] = this.emitCoerce(args[i], this.exprMirTy(args[i]), pTy, locId);
            }
          } else {
            this.callArgBuf[i] = this.emitConstZero(pTy, locId);
          } }
        }
      }
      let res = bld.appendInstN(MIR_OP_CALL, callee.retTy, 0, calleeIdx, 0 as i64, locId, this.callArgBuf, passCnt);
      if (dstTy == TY_MIR_VOID) return -1;
      return this.emitCoerce(res, callee.retTy, dstTy, locId);
    }

    // Builtin intrinsics (negative calleeIdx)
    if (calleeIdx == BUILTIN_CHANGETYPE) {
      if (argc >= 1) {
        let outTy = dstTy if dstTy != TY_MIR_VOID else TY_MIR_PTR_U8;
        unsafe { return this.emitCoerce(args[0], this.exprMirTy(args[0]), outTy, locId); }
      }
      return this.emitConstZero(dstTy, locId);
    }
    if (calleeIdx == BUILTIN_FN_ADDR) {
      let ft = dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32;
      let fv = bld.appendInst0(MIR_OP_FN_ADDR, ft, 0, expr.intVal, expr.intVal as i64, locId);
      return fv;
    }
    if (calleeIdx == BUILTIN_LOAD || calleeIdx == BUILTIN_VOLATILE_LOAD) {
      let flags = IF_VOLATILE if calleeIdx == BUILTIN_VOLATILE_LOAD else 0;
      let loadTy = dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32;
      unsafe { let ptrV = this.emitCoerce(args[0], this.exprMirTy(args[0]), TY_MIR_PTR_U8, locId) if argc >= 1 else this.emitConstZero(TY_MIR_PTR_U8, locId);
      return bld.appendInst1(MIR_OP_LOAD, loadTy, flags, 0, 0 as i64, locId, ptrV); }
    }
    if (calleeIdx == BUILTIN_STORE || calleeIdx == BUILTIN_VOLATILE_STORE) {
      let flags = IF_VOLATILE if calleeIdx == BUILTIN_VOLATILE_STORE else 0;
      if (argc >= 2) {
        unsafe { let ptrV = this.emitCoerce(args[0], this.exprMirTy(args[0]), TY_MIR_PTR_U8, locId);
        bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, flags, 0, 0 as i64, locId, ptrV, args[1]); }
      }
      return -1;
    }
    if (calleeIdx == BUILTIN_MEM_COPY && argc >= 3) {
      unsafe { bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, locId, args[0], args[1], args[2]); }
      return -1;
    }
    if (calleeIdx == BUILTIN_MEM_FILL && argc >= 3) {
      unsafe { bld.appendInst3(MIR_OP_MEM_FILL, TY_MIR_VOID, 0, 0, 0 as i64, locId, args[0], args[1], args[2]); }
      return -1;
    }
    if (calleeIdx == BUILTIN_MEM_GROW && argc >= 1) {
      unsafe { let g = bld.appendInst1(MIR_OP_MEM_GROW, TY_MIR_I32, 0, 0, 0 as i64, locId, args[0]);
      return this.emitCoerce(g, TY_MIR_I32, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
    }
    if (calleeIdx == BUILTIN_ATOMIC_LOAD && argc >= 1) {
      let a0 = expr.firstChild;
      let ordNode = nthArgNode(a0, 1);
      let flags = hirAtomicOrderToMirFlags(ordNode, false);
      let elemMirTy = this.mapHirType(ptrElemType(a0.resolvedType)) if (a0 != null && isPtrType(a0.resolvedType)) else TY_MIR_VOID;
      let lt = elemMirTy if elemMirTy != TY_MIR_VOID else (dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32);
      unsafe { let res = bld.appendInst1(MIR_OP_ATOMIC_LOAD, lt, flags, 0, 0 as i64, locId, args[0]);
      return this.emitCoerce(res, lt, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != lt) else res; }
    }
    if (calleeIdx == BUILTIN_ATOMIC_STORE && argc >= 2) {
      let a0 = expr.firstChild;
      let ordNode = nthArgNode(a0, 2);
      let flags = hirAtomicOrderToMirFlags(ordNode, false);
      let elemMirTy = this.mapHirType(ptrElemType(a0.resolvedType)) if (a0 != null && isPtrType(a0.resolvedType)) else TY_MIR_VOID;
      unsafe { let sv = this.emitCoerce(args[1], this.exprMirTy(args[1]), elemMirTy, locId) if elemMirTy != TY_MIR_VOID else args[1];
      bld.appendInst2(MIR_OP_ATOMIC_STORE, TY_MIR_VOID, flags, 0, 0 as i64, locId, args[0], sv); }
      return -1;
    }
    if (calleeIdx == BUILTIN_SETJMP && argc >= 1) {
      unsafe { let bufPtr = this.emitCoerce(args[0], this.exprMirTy(args[0]), TY_MIR_PTR_U8, locId);
      let res = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_SETJMP, 0 as i64, locId, bufPtr);
      return this.emitCoerce(res, TY_MIR_I32, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != TY_MIR_I32) else res; }
    }
    if (calleeIdx == BUILTIN_LONGJMP && argc >= 2) {
      unsafe { let bufPtr = this.emitCoerce(args[0], this.exprMirTy(args[0]), TY_MIR_PTR_U8, locId);
      let valI = this.emitCoerce(args[1], this.exprMirTy(args[1]), TY_MIR_I32, locId);
      bld.appendInst2(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_LONGJMP, 0 as i64, locId, bufPtr, valI);
      bld.setTermUnreachable(bld.curBlock); }
      return -1;
    }
    if ((calleeIdx == BUILTIN_ATOMIC_CAS || calleeIdx == BUILTIN_ATOMIC_CAS_WEAK) && argc >= 3) {
      let a0 = expr.firstChild;
      let isWeak = calleeIdx == BUILTIN_ATOMIC_CAS_WEAK;
      let succNode = nthArgNode(a0, 3);
      let failNode = nthArgNode(a0, 4);
      let flags = hirAtomicOrderToMirFlags(succNode, isWeak);
      let failExtra = (1 + hirAtomicOrderToMirMo(failNode)) if failNode != null else 0;
      let elemMirTy = this.mapHirType(ptrElemType(a0.resolvedType)) if (a0 != null && isPtrType(a0.resolvedType)) else TY_MIR_VOID;
      let lt = elemMirTy if elemMirTy != TY_MIR_VOID else (dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32);
      unsafe { let expV = this.emitCoerce(args[1], this.exprMirTy(args[1]), lt, locId);
      let desV = this.emitCoerce(args[2], this.exprMirTy(args[2]), lt, locId);
      let res = bld.appendInst3(MIR_OP_ATOMIC_CAS, lt, flags, failExtra, 0 as i64, locId, args[0], expV, desV);
      return this.emitCoerce(res, lt, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != lt) else res; }
    }
    if (
      (calleeIdx == BUILTIN_ATOMIC_ADD || calleeIdx == BUILTIN_ATOMIC_SUB ||
        calleeIdx == BUILTIN_ATOMIC_AND || calleeIdx == BUILTIN_ATOMIC_OR ||
        calleeIdx == BUILTIN_ATOMIC_XOR || calleeIdx == BUILTIN_ATOMIC_XCHG ||
        calleeIdx == BUILTIN_ATOMIC_MIN || calleeIdx == BUILTIN_ATOMIC_MAX) &&
      argc >= 2
    ) {
      let a0 = expr.firstChild;
      let ordNode = nthArgNode(a0, 2);
      let flags = hirAtomicOrderToMirFlags(ordNode, false);
      let elemMirTy = this.mapHirType(ptrElemType(a0.resolvedType)) if (a0 != null && isPtrType(a0.resolvedType)) else TY_MIR_VOID;
      let lt = elemMirTy if elemMirTy != TY_MIR_VOID else (dstTy if dstTy != TY_MIR_VOID else TY_MIR_I32);
      unsafe { let dv = this.emitCoerce(args[1], this.exprMirTy(args[1]), lt, locId);
      let res = bld.appendInst2(MIR_OP_ATOMIC_RMW, lt, flags, calleeIdx, 0 as i64, locId, args[0], dv);
      return this.emitCoerce(res, lt, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != lt) else res; }
    }
    if (calleeIdx == BUILTIN_ATOMIC_WAIT || calleeIdx == BUILTIN_ATOMIC_WAIT64) {
      return bld.appendInstN(MIR_OP_BUILTIN, dstTy, 0, calleeIdx, 0 as i64, locId, args, argc);
    }
    if (calleeIdx == BUILTIN_FENCE) {
      let ordNode = nthArgNode(expr.firstChild, 0);
      let flags = hirAtomicOrderToMirFlags(ordNode, false);
      bld.appendInstN(MIR_OP_FENCE, TY_MIR_VOID, flags, 0, 0 as i64, locId, args, argc);
      return -1;
    }
    if (calleeIdx == BUILTIN_WORKGROUP_BARRIER) {
      bld.appendInst0(MIR_OP_BARRIER, TY_MIR_VOID, 0, 0, 0 as i64, locId);
      return -1;
    }
    if (calleeIdx == BUILTIN_SUBGROUP_REDUCE_ADD_F32 && argc >= 1) {
      unsafe { let rv = bld.appendInst1(MIR_OP_SUBGROUP_OP, TY_MIR_F32, 0, SG_REDUCE_ADD_F32, 0 as i64, locId, args[0]);
      return this.emitCoerce(rv, TY_MIR_F32, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
    }
    if (calleeIdx == BUILTIN_SUBGROUP_SHUFFLE_F32 && argc >= 2) {
      unsafe { let rv = bld.appendInst2(MIR_OP_SUBGROUP_OP, TY_MIR_F32, 0, SG_SHUFFLE_F32, 0 as i64, locId, args[0], args[1]);
      return this.emitCoerce(rv, TY_MIR_F32, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
    }
    if (calleeIdx == BUILTIN_SUBGROUP_BALLOT && argc >= 1) {
      unsafe { let rv = bld.appendInst1(MIR_OP_SUBGROUP_OP, TY_MIR_I32, 0, SG_BALLOT, 0 as i64, locId, args[0]);
      return this.emitCoerce(rv, TY_MIR_I32, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
    }
    if (calleeIdx == BUILTIN_SELECT_CT_I32 && argc >= 3) {
      unsafe { let cBool = this.emitCoerce(args[0], this.fn.valTy[args[0]], TY_MIR_BOOL, locId);
      let aVal = this.emitCoerce(args[1], this.fn.valTy[args[1]], TY_MIR_I32, locId);
      let bVal = this.emitCoerce(args[2], this.fn.valTy[args[2]], TY_MIR_I32, locId);
      let rv = bld.appendInst3(MIR_OP_SELECT_CT, TY_MIR_I32, IF_CONST_TIME, 0, 0 as i64, locId, cBool, aVal, bVal);
      return this.emitCoerce(rv, TY_MIR_I32, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
    }
    if (calleeIdx == BUILTIN_MEM_ZEROIZE && argc >= 2) {
      unsafe { bld.appendInst2(MIR_OP_MEM_ZEROIZE, TY_MIR_VOID, IF_CONST_TIME, 0, 0 as i64, locId, args[0], args[1]); }
      return -1;
    }
    if (calleeIdx == BUILTIN_CT_DECLASSIFY_I32 && argc >= 1) {
      unsafe { let rv = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_CT_DECLASSIFY_I32, 0 as i64, locId, args[0]);
      return this.emitCoerce(rv, TY_MIR_I32, dstTy, locId) if dstTy != TY_MIR_VOID else -1; }
    }
    if (calleeIdx == BUILTIN_MS_SYM_PTR) {
      let cv = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_USIZE, 0, 0, this.symPtrAddr as i64, locId);
      return this.emitCoerce(cv, TY_MIR_USIZE, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != TY_MIR_USIZE) else cv;
    }
    if (calleeIdx == BUILTIN_MS_SYM_COUNT) {
      let cv = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, this.symCount as i64, locId);
      return this.emitCoerce(cv, TY_MIR_I32, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != TY_MIR_I32) else cv;
    }
    if (calleeIdx == BUILTIN_MS_PROP_PTR) {
      let cv = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_USIZE, 0, 0, this.propPtrAddr as i64, locId);
      return this.emitCoerce(cv, TY_MIR_USIZE, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != TY_MIR_USIZE) else cv;
    }
    if (calleeIdx == BUILTIN_MS_PROP_COUNT) {
      let cv = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, this.propCount as i64, locId);
      return this.emitCoerce(cv, TY_MIR_I32, dstTy, locId) if (dstTy != TY_MIR_VOID && dstTy != TY_MIR_I32) else cv;
    }
    return bld.appendInstN(MIR_OP_BUILTIN, dstTy, 0, calleeIdx, 0 as i64, locId, args, argc);
  }
}

export const INCR_FALLBACK_NONE: i32 = 0;
export const INCR_FALLBACK_NO_PREV: i32 = 1;
export const INCR_FALLBACK_LAYOUT: i32 = 2;
export const INCR_FALLBACK_GLOBALS: i32 = 3;
export const INCR_FALLBACK_FN_COUNT: i32 = 4;
export const INCR_FALLBACK_FN_SIG: i32 = 5;

export class IncrementalMirStats {
  splicedFns: i32;
  loweredFns: i32;
  fallbackReason: i32;

  constructor(splicedFns: i32, loweredFns: i32, fallbackReason: i32) {
    this.splicedFns = splicedFns;
    this.loweredFns = loweredFns;
    this.fallbackReason = fallbackReason;
  }
}

let gEmitMirLocs: bool = true;
let gIncrPrevMod: usize = 0;
let gIncrPrevIdx: usize = 0;
let gIncrDirtyMask: u8* = 0 as u8*;
let gIncrDirtyCount: i32 = 0;
let gIncrFnBodyHashes: u64* = 0 as u64*;
let gIncrFnHashCount: i32 = 0;
let gIncrPrevFnHashes: u64* = 0 as u64*;
let gIncrPrevFnHashCount: i32 = 0;
let gIncrPreOptimized: bool = true;

let gSplicedMask: u8* = 0 as u8*;
let gSplicedMaskCount: i32 = 0;
let gIncrSplicedCount: i32 = 0;
let gIncrLoweredCount: i32 = 0;
let gIncrFallbackReason: i32 = INCR_FALLBACK_NO_PREV;

let gLoweredFnBodyHashes: u64* = 0 as u64*;
let gLoweredFnBodyHashCount: i32 = 0;

function isPrevInlineableShape(fn: MirFunc): bool {
  if (fn.blkCount != 1 || fn.regCount != 1) return false;
  unsafe {
    if (fn.blkParamCount[0] != 0) return false;
    if (fn.blkTermOp[0] != TERM_RET) return false;
    if (fn.blkInstCount[0] > 16) return false;
  }
  return true;
}

function hasCallToAnyMask(fn: MirFunc, mask: u8*, maskCount: i32): bool {
  if ((mask as usize) == 0 || maskCount <= 0) return false;
  for (let ii: i32 = 0; ii < fn.instCount; ii += 1) {
    unsafe {
      if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
        let calleeIdx = fn.instExtra[ii];
        if (calleeIdx >= 0 && calleeIdx < maskCount && mask[calleeIdx] != 0u8) {
          return true;
        }
      }
    }
  }
  return false;
}

function nthArgNode(first: AstNode?, idx: i32): AstNode? {
  let cur = first;
  let i = 0;
  while (cur != null) {
    if (i == idx) return cur;
    cur = cur.next;
    i += 1;
  }
  return null;
}

// Map user `MemoryOrder` (SeqCst=0, Relaxed=1, Acquire=2, Release=3, AcqRel=4) to MIR `MO_*`.
function hirAtomicOrderToMirMo(ordNode: AstNode?): i32 {
  if (ordNode == null) return MO_SEQ_CST;
  let raw = evalConstI32(ordNode, 0);
  if (raw == 1) return MO_RELAXED;
  if (raw == 2) return MO_ACQ;
  if (raw == 3) return MO_REL;
  if (raw == 4) return MO_ACQ_REL;
  return MO_SEQ_CST;
}

function hirAtomicOrderToMirFlags(ordNode: AstNode?, isWeak: bool): i32 {
  let mo = hirAtomicOrderToMirMo(ordNode);
  let f = IF_MO_ACQ_REL if mo == MO_ACQ_REL else ((mo & 3) << 8);
  if (isWeak) f = f | IF_ATOMIC_WEAK;
  return f;
}

function mirFuncSigMatchesPrev(curFn: MirFunc, oldFn: MirFunc): bool {
  return (
    curFn.sigTy == oldFn.sigTy &&
    curFn.retTy == oldFn.retTy &&
    curFn.linkage == oldFn.linkage &&
    curFn.cc == oldFn.cc &&
    curFn.fnFlags == oldFn.fnFlags &&
    curFn.sectionLen == oldFn.sectionLen &&
    (curFn.sectionLen == 0 || bytesSliceEqual(curFn.sectionPtr, curFn.sectionLen as usize, oldFn.sectionPtr, oldFn.sectionLen as usize)) &&
    curFn.linkNameLen == oldFn.linkNameLen &&
    (curFn.linkNameLen == 0 || bytesSliceEqual(curFn.linkNamePtr, curFn.linkNameLen as usize, oldFn.linkNamePtr, oldFn.linkNameLen as usize)) &&
    curFn.paramCount == oldFn.paramCount &&
    curFn.nameLen == oldFn.nameLen &&
    (curFn.nameLen == 0 || bytesSliceEqual(curFn.namePtr, curFn.nameLen, oldFn.namePtr, oldFn.nameLen))
  );
}

function getPrevFuncForSplice(prevMod: MirModule, prevIdxPtr: usize, fnId: i32): MirFunc? {
  if (fnId < 0) return null;
  if (fnId < prevMod.fnCount) return prevMod.getFunc(fnId);
  if (prevIdxPtr != 0) {
    unsafe {
      let prevIdx = prevIdxPtr as MirModuleIndex;
      if (fnId < prevIdx.fnCount) {
        return decodeMirFuncByIndex(prevIdx, fnId, null);
      }
    }
  }
  return null;
}

function checkLocPrefixCompat(mod: MirModule, prevMod: MirModule): bool {
  if (prevMod.locCount < mod.locCount) return false;
  for (let i: i32 = 0; i < mod.locCount; i += 1) {
    unsafe { if (
      mod.locFileId[i] != prevMod.locFileId[i] ||
      mod.locLine[i] != prevMod.locLine[i] ||
      mod.locCol[i] != prevMod.locCol[i] ||
      mod.locInlinedFrom[i] != prevMod.locInlinedFrom[i]
    ) {
      return false;
    } }
  }
  return true;
}

function checkIncrementalModuleCompat(
  mod: MirModule,
  prevMod: MirModule,
  prevFnCount: i32,
  totalFns: i32,
  hasSymBlocks: bool,
  checkFnSigs: bool
): i32 {
  if (prevFnCount <= 0) return INCR_FALLBACK_FN_COUNT;
  if (hasSymBlocks) {
    if (prevFnCount < totalFns + 6) return INCR_FALLBACK_FN_COUNT;
  } else {
    if (totalFns < prevFnCount) return INCR_FALLBACK_FN_COUNT;
  }
  if (prevMod.tyCount < mod.tyCount || prevMod.tyExtraUsed < mod.tyExtraUsed) return INCR_FALLBACK_LAYOUT;
  for (let i: i32 = 0; i < mod.tyCount; i += 1) {
    unsafe { if (
      mod.tyKind[i] != prevMod.tyKind[i] ||
      mod.tyBits[i] != prevMod.tyBits[i] ||
      mod.tyElem[i] != prevMod.tyElem[i] ||
      mod.tyLenOrRank[i] != prevMod.tyLenOrRank[i] ||
      mod.tyAddrSpace[i] != prevMod.tyAddrSpace[i] ||
      mod.tyExtraStart[i] != prevMod.tyExtraStart[i] ||
      mod.tyExtraCount[i] != prevMod.tyExtraCount[i]
    ) {
      return INCR_FALLBACK_LAYOUT;
    } }
  }
  for (let i: i32 = 0; i < mod.tyExtraUsed; i += 1) {
    unsafe { if (mod.tyExtra[i] != prevMod.tyExtra[i]) return INCR_FALLBACK_LAYOUT; }
  }
  if (mod.structCount != prevMod.structCount || mod.fieldCount != prevMod.fieldCount) {
    return INCR_FALLBACK_LAYOUT;
  }
  for (let i: i32 = 0; i < mod.structCount; i += 1) {
    unsafe { if (
      mod.structSize[i] != prevMod.structSize[i] ||
      mod.structAlign[i] != prevMod.structAlign[i] ||
      mod.structRepr[i] != prevMod.structRepr[i] ||
      mod.structIsValue[i] != prevMod.structIsValue[i] ||
      mod.structIsManaged[i] != prevMod.structIsManaged[i] ||
      mod.structFieldStart[i] != prevMod.structFieldStart[i] ||
      mod.structFieldCount[i] != prevMod.structFieldCount[i] ||
      mod.structNameLen[i] != prevMod.structNameLen[i] ||
      (mod.structNameLen[i] > 0 && !bytesSliceEqual(mod.structNamePtr[i], mod.structNameLen[i], prevMod.structNamePtr[i], prevMod.structNameLen[i]))
    ) {
      return INCR_FALLBACK_LAYOUT;
    } }
  }
  for (let i: i32 = 0; i < mod.fieldCount; i += 1) {
    unsafe { if (
      mod.fieldTy[i] != prevMod.fieldTy[i] ||
      mod.fieldOffset[i] != prevMod.fieldOffset[i] ||
      mod.fieldSize[i] != prevMod.fieldSize[i]
    ) {
      return INCR_FALLBACK_LAYOUT;
    } }
  }
  if (mod.globalCount != prevMod.globalCount) return INCR_FALLBACK_GLOBALS;
  for (let i: i32 = 0; i < mod.globalCount; i += 1) {
    unsafe { if (
      mod.globalTy[i] != prevMod.globalTy[i] ||
      mod.globalInitKind[i] != prevMod.globalInitKind[i] ||
      mod.globalInitBits[i] != prevMod.globalInitBits[i] ||
      mod.globalIsConst[i] != prevMod.globalIsConst[i] ||
      mod.globalNameLen[i] != prevMod.globalNameLen[i] ||
      (mod.globalNameLen[i] > 0 && !bytesSliceEqual(mod.globalNamePtr[i], mod.globalNameLen[i], prevMod.globalNamePtr[i], prevMod.globalNameLen[i]))
    ) {
      return INCR_FALLBACK_GLOBALS;
    } }
  }
  if (hasSymBlocks) {
    if (mod.strCount != prevMod.strCount || mod.dataLen != prevMod.dataLen) {
      return INCR_FALLBACK_FN_COUNT;
    }
  } else {
    if (mod.strCount < prevMod.strCount || mod.dataLen < prevMod.dataLen) {
      return INCR_FALLBACK_FN_COUNT;
    }
  }
  for (let i: i32 = 0; i < prevMod.strCount; i += 1) {
    unsafe { if (
      mod.strOffset[i] != prevMod.strOffset[i] ||
      mod.strLen[i] != prevMod.strLen[i] ||
      (mod.strLen[i] > 0 && !bytesSliceEqual(mod.strPtr[i], mod.strLen[i], prevMod.strPtr[i], prevMod.strLen[i]))
    ) {
      return INCR_FALLBACK_FN_COUNT;
    } }
  }
  if (checkFnSigs) {
    let sigCheckCount = prevFnCount if prevFnCount < totalFns else totalFns;
    for (let i: i32 = 0; i < sigCheckCount; i += 1) {
      if (!mirFuncSigMatchesPrev(mod.getFunc(i), prevMod.getFunc(i))) {
        return INCR_FALLBACK_FN_SIG;
      }
    }
  }
  return INCR_FALLBACK_NONE;
}

export function setEmitMirLocs(enabled: bool): void {
  gEmitMirLocs = enabled;
}

export function setIncrementalMirBase(
  prevMod: MirModule?,
  dirtyFileMask: u8*,
  dirtyFileCount: i32,
  fnBodyHashes: u64*,
  fnHashCount: i32
): void {
  gIncrPrevMod = (prevMod as usize) if prevMod != null else 0;
  gIncrPrevIdx = 0;
  gIncrDirtyMask = dirtyFileMask;
  gIncrDirtyCount = dirtyFileCount;
  gIncrFnBodyHashes = fnBodyHashes;
  gIncrFnHashCount = fnHashCount;
  gIncrPreOptimized = true;
}

export function setIncrementalMirIndex(
  prevIdx: MirModuleIndex?,
  dirtyFileMask: u8*,
  dirtyFileCount: i32,
  fnBodyHashes: u64*,
  fnHashCount: i32
): void {
  if (prevIdx != null) {
    let pIdx = prevIdx;
    gIncrPrevIdx = pIdx as usize;
    gIncrPrevMod = pIdx.mod as usize;
    gIncrPrevFnHashes = pIdx.fnBodyHashes;
    gIncrPrevFnHashCount = pIdx.fnCount;
  } else {
    gIncrPrevIdx = 0;
    gIncrPrevMod = 0;
    gIncrPrevFnHashes = 0 as u64*;
    gIncrPrevFnHashCount = 0;
  }
  gIncrDirtyMask = dirtyFileMask;
  gIncrDirtyCount = dirtyFileCount;
  gIncrFnBodyHashes = fnBodyHashes;
  gIncrFnHashCount = fnHashCount;
  gIncrPreOptimized = true;
}

export function setIncrementalMirPrevHashes(
  prevFnBodyHashes: u64*,
  prevFnHashCount: i32
): void {
  gIncrPrevFnHashes = prevFnBodyHashes;
  gIncrPrevFnHashCount = prevFnHashCount;
}

export function setIncrementalMirPreOptimized(enabled: bool): void {
  gIncrPreOptimized = enabled;
}

export function isIncrementalMirPreOptimized(): bool {
  return gIncrPreOptimized;
}

export function clearIncrementalMirBase(): void {
  gIncrPrevMod = 0;
  gIncrPrevIdx = 0;
  gIncrDirtyMask = 0 as u8*;
  gIncrDirtyCount = 0;
  gIncrFnBodyHashes = 0 as u64*;
  gIncrFnHashCount = 0;
  gIncrPrevFnHashes = 0 as u64*;
  gIncrPrevFnHashCount = 0;
  gIncrPreOptimized = true;
  gSplicedMask = 0 as u8*;
  gSplicedMaskCount = 0;
  gIncrSplicedCount = 0;
  gIncrLoweredCount = 0;
  gIncrFallbackReason = INCR_FALLBACK_NO_PREV;
  clearMirOptSplicedMask();
}

export function getIncrementalMirStats(): IncrementalMirStats {
  return new IncrementalMirStats(gIncrSplicedCount, gIncrLoweredCount, gIncrFallbackReason);
}

export function isMirFuncSpliced(fnId: i32): bool {
  if ((gSplicedMask as usize) == 0 || fnId < 0 || fnId >= gSplicedMaskCount) return false;
  unsafe { return gSplicedMask[fnId] != 0u8; }
}

export function setMirFuncSplicedMask(mask: u8*, count: i32): void {
  gSplicedMask = mask;
  gSplicedMaskCount = count;
}

export function getSplicedMirFuncCount(): i32 {
  return gSplicedMaskCount;
}

export function getSplicedMirFuncMask(): u8* {
  return gSplicedMask;
}

export function getLoweredFnBodyHashes(): u64* {
  return gLoweredFnBodyHashes;
}

export function getLoweredFnBodyHashCount(): i32 {
  return gLoweredFnBodyHashCount;
}

export function lowerHirToMir(prog: AstNode, ctx: CheckContext): MirModule {
  let mod = new MirModule();
  let low = new HirToMirLowerer(mod, ctx, prog);
  low.lowerModuleDecls();
  return mod;
}
