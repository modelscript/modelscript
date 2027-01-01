// SPDX-License-Identifier: AGPL-3.0-or-later
// First-class unit-aware AD & lifting intrinsics lowering pass (`grad`, `valueAndGrad`,
// `jvp`, `vjp`, `hvp`, `jacobian`, `hessian`, `vmap`, `enclose`, and function `f'`).
// Zero generics; Stage-0 compatible; no Class* pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import { AstNode, NodeKind, appendChild, newNode } from "../ir/ast";
import { MirFunc, MirModule } from "../ir/mir";
import { computeFuncCanonicalHash, MirBuilder } from "../ir/mir-builder";
import { mirAnalyzeFunc } from "../ir/mir-cfg";
import {
  AS_STACK,
  EFF_ALL,
  LINK_EXPORT,
  LINK_EXTERN_C,
  LINK_IMPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_CALL,
  MIR_OP_CONST_INT,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../ir/mir-types";
import { isUnitType, unitDim } from "../ir/types";
import {
  DIM_OVERFLOW,
  DIM_ZERO,
  dimJ,
  dimK,
  dimL,
  dimM,
  dimN,
  dimSub,
  dimT,
  parseUnitExpr,
} from "../ir/units";
import {
  mirBuildHvpFunc,
  mirBuildJvpFunc,
  mirBuildJvpWithPrimalFunc,
  mirBuildUnaryGradFunc,
  mirBuildVjpFunc,
  mirColorSparseHessian,
  mirColorSparseJacobian,
  mirFuncHasOpaqueExternCall,
  mirFuncIsSafeForHvp,
} from "./mir-opt/mir-ad";
import { IV_JOIN_SPLIT, mirBuildIntervalFunc } from "./mir-opt/mir-interval-lift";

export const AD_KIND_NONE: i32 = 0;
export const AD_KIND_GRAD: i32 = 1;
export const AD_KIND_VALUE_AND_GRAD: i32 = 2;
export const AD_KIND_JVP: i32 = 3;
export const AD_KIND_VJP: i32 = 4;
export const AD_KIND_HVP: i32 = 5;
export const AD_KIND_JACOBIAN: i32 = 6;
export const AD_KIND_HESSIAN: i32 = 7;
export const AD_KIND_VMAP: i32 = 8;
export const AD_KIND_ENCLOSE: i32 = 9;

// ─── Pass Telemetry & Unit Metadata Accessors ────────────────────────────────

let gAdLoweredCount: i32 = 0;
let gAdExternErrorCount: i32 = 0;
let gAdPrimeFnCount: i32 = 0;
let gAdPrimeOdeCount: i32 = 0;
let gAdLastDerivDim: i32 = DIM_ZERO;
let gAdLastDerivOrder: i32 = 0;

export function adLoweredCount(): i32 {
  return gAdLoweredCount;
}

export function adExternErrorCount(): i32 {
  return gAdExternErrorCount;
}

export function adPrimeFnCount(): i32 {
  return gAdPrimeFnCount;
}

export function adPrimeOdeCount(): i32 {
  return gAdPrimeOdeCount;
}

export function adLastDerivUnitDim(): i32 {
  return gAdLastDerivDim;
}

export function adLastDerivOrder(): i32 {
  return gAdLastDerivOrder;
}

// Compute SI derivative dimension: `Unit(f) / Unit(x)^order`.
export function adUnitDerivDim(retDim: i32, argDim: i32, order: i32): i32 {
  if (retDim == DIM_OVERFLOW || argDim == DIM_OVERFLOW) return DIM_OVERFLOW;
  let cur = retDim;
  for (let i = 0; i < order; i += 1) {
    cur = dimSub(cur, argDim);
    if (cur == DIM_OVERFLOW) return DIM_OVERFLOW;
  }
  return cur;
}

function appendI32(out: ByteBuffer, val: i32): void {
  if (val == 0) {
    out.writeByte(48);
    return;
  }
  let v = val;
  if (v < 0) {
    out.writeByte(45); // '-'
    v = -v;
  }
  let digits = 0 as u8*;
  unsafe { digits = alloc(16) as u8*; }
  let n = 0;
  unsafe {
    while (v > 0) {
      digits[n] = (48 + (v % 10)) as u8;
      v = v / 10;
      n += 1;
    }
    let i = n - 1;
    while (i >= 0) {
      out.writeByte(digits[i]);
      i -= 1;
    }
  }
}

function appendDimFactor(out: ByteBuffer, sym: u8*, exp: i32, needMul: bool): bool {
  if (exp == 0) return needMul;
  if (needMul) out.writeByte(42); // '*'
  out.writeString(sym);
  if (exp != 1) {
    out.writeByte(94); // '^'
    appendI32(out, exp);
  }
  return true;
}

// Format a packed 7-SI dimension into canonical text (e.g. `m*s^-1` or `1`).
export function adFormatUnitDim(dim: i32, out: ByteBuffer): void {
  if (dim == DIM_OVERFLOW) {
    out.writeString("<dim-overflow>" as u8*);
    return;
  }
  if (dim == DIM_ZERO) {
    out.writeByte(49); // '1'
    return;
  }
  let wrote = false;
  wrote = appendDimFactor(out, "m" as u8*, dimL(dim), wrote);
  wrote = appendDimFactor(out, "kg" as u8*, dimM(dim), wrote);
  wrote = appendDimFactor(out, "s" as u8*, dimT(dim), wrote);
  wrote = appendDimFactor(out, "A" as u8*, dimI(dim), wrote);
  wrote = appendDimFactor(out, "K" as u8*, dimK(dim), wrote);
  wrote = appendDimFactor(out, "mol" as u8*, dimN(dim), wrote);
  wrote = appendDimFactor(out, "cd" as u8*, dimJ(dim), wrote);
  if (!wrote) out.writeByte(49);
}

// ─── SoA Context (Zero Class* Pointer Arrays) ────────────────────────────────

class AdContext {
  prog: AstNode;
  mirMod: MirModule;

  // AST function table (parallel SoA arrays; AST pointers stored as usize).
  fnCount: i32;
  fnCap: i32;
  fnNamePtr: usize*;
  fnNameLen: i32*;
  fnNodePtr: usize*;
  fnIsExtern: u8*;
  fnHasCustomRule: u8*;
  fnParamDim: i32*;
  fnRetDim: i32*;
  fnHasUnit: u8*;

  // Deduplication table for generated MIR specializations: (kind, primalFnId).
  specCount: i32;
  specCap: i32;
  specKind: i32*;
  specPrimalId: i32*;
  specOutId: i32*;

  // Unit metadata log for differentiated calls.
  unitCount: i32;
  unitCap: i32;
  unitFnId: i32*;
  unitOrder: i32*;
  unitDimVal: i32*;

  // Active error deduplication per AST call node pointer.
  errCount: i32;
  errCap: i32;
  errNodePtr: usize*;

  constructor(prog: AstNode, mirMod: MirModule) {
    this.prog = prog;
    this.mirMod = mirMod;

    this.fnCount = 0;
    this.fnCap = 64;
    unsafe {
      this.fnNamePtr = alloc(64 * 8) as usize*;
      this.fnNameLen = alloc(64 * 4) as i32*;
      this.fnNodePtr = alloc(64 * 8) as usize*;
      this.fnIsExtern = alloc(64) as u8*;
      this.fnHasCustomRule = alloc(64) as u8*;
      this.fnParamDim = alloc(64 * 4) as i32*;
      this.fnRetDim = alloc(64 * 4) as i32*;
      this.fnHasUnit = alloc(64) as u8*;

      this.specCount = 0;
      this.specCap = 32;
      this.specKind = alloc(32 * 4) as i32*;
      this.specPrimalId = alloc(32 * 4) as i32*;
      this.specOutId = alloc(32 * 4) as i32*;

      this.unitCount = 0;
      this.unitCap = 32;
      this.unitFnId = alloc(32 * 4) as i32*;
      this.unitOrder = alloc(32 * 4) as i32*;
      this.unitDimVal = alloc(32 * 4) as i32*;

      this.errCount = 0;
      this.errCap = 32;
      this.errNodePtr = alloc(32 * 8) as usize*;
    }
  }

  ensureFnCap(): void {
    if (this.fnCount < this.fnCap) return;
    let nc = this.fnCap * 2;
    let c = this.fnCount as usize;
    unsafe {
      let nNamePtr = alloc((nc as usize) * 8) as usize*;
      let nNameLen = alloc((nc as usize) * 4) as i32*;
      let nNodePtr = alloc((nc as usize) * 8) as usize*;
      let nIsExt = alloc(nc as usize) as u8*;
      let nHasRule = alloc(nc as usize) as u8*;
      let nParamDim = alloc((nc as usize) * 4) as i32*;
      let nRetDim = alloc((nc as usize) * 4) as i32*;
      let nHasUnit = alloc(nc as usize) as u8*;
      copyBytes(nNamePtr as usize, this.fnNamePtr as usize, c * 8);
      copyBytes(nNameLen as usize, this.fnNameLen as usize, c * 4);
      copyBytes(nNodePtr as usize, this.fnNodePtr as usize, c * 8);
      copyBytes(nIsExt as usize, this.fnIsExtern as usize, c);
      copyBytes(nHasRule as usize, this.fnHasCustomRule as usize, c);
      copyBytes(nParamDim as usize, this.fnParamDim as usize, c * 4);
      copyBytes(nRetDim as usize, this.fnRetDim as usize, c * 4);
      copyBytes(nHasUnit as usize, this.fnHasUnit as usize, c);
      this.fnNamePtr = nNamePtr;
      this.fnNameLen = nNameLen;
      this.fnNodePtr = nNodePtr;
      this.fnIsExtern = nIsExt;
      this.fnHasCustomRule = nHasRule;
      this.fnParamDim = nParamDim;
      this.fnRetDim = nRetDim;
      this.fnHasUnit = nHasUnit;
      this.fnCap = nc;
    }
  }

  addFnEntry(
    namePtr: usize,
    nameLen: i32,
    node: AstNode,
    isExt: bool,
    hasRule: bool,
    pDim: i32,
    rDim: i32,
    hasUnit: bool
  ): void {
    this.ensureFnCap();
    let idx = this.fnCount;
    unsafe {
      this.fnNamePtr[idx] = namePtr;
      this.fnNameLen[idx] = nameLen;
      this.fnNodePtr[idx] = node as usize;
      this.fnIsExtern[idx] = (1 if isExt else 0) as u8;
      this.fnHasCustomRule[idx] = (1 if hasRule else 0) as u8;
      this.fnParamDim[idx] = pDim;
      this.fnRetDim[idx] = rDim;
      this.fnHasUnit[idx] = (1 if hasUnit else 0) as u8;
    }
    this.fnCount = idx + 1;
  }

  findFnIdx(namePtr: usize, nameLen: i32): i32 {
    if (namePtr == 0 || nameLen <= 0) return -1;
    let qOff = stripModPrefixOff(namePtr, nameLen);
    let qPtr = namePtr + (qOff as usize);
    let qLen = nameLen - qOff;
    for (let i = 0; i < this.fnCount; i += 1) {
      unsafe {
        let ep = this.fnNamePtr[i];
        let el = this.fnNameLen[i];
        if (el == nameLen && bytesSliceEqual(ep, el, namePtr, nameLen)) {
          return i;
        }
        let sOff = stripModPrefixOff(ep, el);
        let sPtr = ep + (sOff as usize);
        let sLen = el - sOff;
        if (sLen == qLen && bytesSliceEqual(sPtr, sLen, qPtr, qLen)) {
          return i;
        }
      }
    }
    return -1;
  }

  findMirFnIdx(namePtr: usize, nameLen: i32): i32 {
    if (namePtr == 0 || nameLen <= 0 || (this.mirMod as usize) == 0) return -1;
    let mod = this.mirMod;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let mf = mod.getFunc(i);
      if (mf.nameLen == nameLen && bytesSliceEqual(mf.namePtr, nameLen, namePtr, nameLen)) {
        return i;
      }
    }
    return -1;
  }

  findSpec(kind: i32, primalId: i32): i32 {
    for (let i = 0; i < this.specCount; i += 1) {
      unsafe {
        if (this.specKind[i] == kind && this.specPrimalId[i] == primalId) {
          return this.specOutId[i];
        }
      }
    }
    return -1;
  }

  recordSpec(kind: i32, primalId: i32, outId: i32): void {
    if (this.specCount >= this.specCap) {
      let nc = this.specCap * 2;
      let c = this.specCount as usize;
      unsafe {
        let nk = alloc((nc as usize) * 4) as i32*;
        let np = alloc((nc as usize) * 4) as i32*;
        let no = alloc((nc as usize) * 4) as i32*;
        copyBytes(nk as usize, this.specKind as usize, c * 4);
        copyBytes(np as usize, this.specPrimalId as usize, c * 4);
        copyBytes(no as usize, this.specOutId as usize, c * 4);
        this.specKind = nk;
        this.specPrimalId = np;
        this.specOutId = no;
        this.specCap = nc;
      }
    }
    let idx = this.specCount;
    unsafe {
      this.specKind[idx] = kind;
      this.specPrimalId[idx] = primalId;
      this.specOutId[idx] = outId;
    }
    this.specCount = idx + 1;
  }

  recordUnitMeta(fnIdx: i32, order: i32, dDim: i32): void {
    if (this.unitCount >= this.unitCap) {
      let nc = this.unitCap * 2;
      let c = this.unitCount as usize;
      unsafe {
        let nf = alloc((nc as usize) * 4) as i32*;
        let no = alloc((nc as usize) * 4) as i32*;
        let nd = alloc((nc as usize) * 4) as i32*;
        copyBytes(nf as usize, this.unitFnId as usize, c * 4);
        copyBytes(no as usize, this.unitOrder as usize, c * 4);
        copyBytes(nd as usize, this.unitDimVal as usize, c * 4);
        this.unitFnId = nf;
        this.unitOrder = no;
        this.unitDimVal = nd;
        this.unitCap = nc;
      }
    }
    let idx = this.unitCount;
    unsafe {
      this.unitFnId[idx] = fnIdx;
      this.unitOrder[idx] = order;
      this.unitDimVal[idx] = dDim;
    }
    this.unitCount = idx + 1;
    gAdLastDerivDim = dDim;
    gAdLastDerivOrder = order;
  }

  markReported(node: AstNode): bool {
    let p = node as usize;
    for (let i = 0; i < this.errCount; i += 1) {
      unsafe {
        if (this.errNodePtr[i] == p) return false;
      }
    }
    if (this.errCount >= this.errCap) {
      let nc = this.errCap * 2;
      unsafe {
        let np = alloc((nc as usize) * 8) as usize*;
        copyBytes(np as usize, this.errNodePtr as usize, (this.errCount as usize) * 8);
        this.errNodePtr = np;
        this.errCap = nc;
      }
    }
    unsafe { this.errNodePtr[this.errCount] = p; }
    this.errCount += 1;
    return true;
  }
}

// ─── AST & Name Helpers ──────────────────────────────────────────────────────

function adNameEq(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len == litLen && ptr != 0 && bytesSliceEqual(ptr, len, lit as usize, litLen);
}

function stripModPrefixOff(ptr: usize, len: i32): i32 {
  unsafe {
    if (ptr == 0 || len < 4) return 0;
    let bp = ptr as u8*;
    if ((bp[0] as i32) == '_' && (bp[1] as i32) == 'm') {
      let i = 2;
      while (i < len && (bp[i] as i32) >= '0' && (bp[i] as i32) <= '9') {
        i += 1;
      }
      if (i > 2 && i < len && (bp[i] as i32) == '_') {
        return i + 1;
      }
    }
    return 0;
  }
}

function classifyAdIntrinsic(namePtr: usize, nameLen: i32): i32 {
  if (namePtr == 0 || nameLen <= 0) return AD_KIND_NONE;
  let off = stripModPrefixOff(namePtr, nameLen);
  let sp = namePtr + (off as usize);
  let slen = nameLen - off;
  if (adNameEq(sp, slen, "grad" as u8*, 4)) return AD_KIND_GRAD;
  if (adNameEq(sp, slen, "valueAndGrad" as u8*, 12)) return AD_KIND_VALUE_AND_GRAD;
  if (adNameEq(sp, slen, "jvp" as u8*, 3)) return AD_KIND_JVP;
  if (adNameEq(sp, slen, "vjp" as u8*, 3)) return AD_KIND_VJP;
  if (adNameEq(sp, slen, "hvp" as u8*, 3)) return AD_KIND_HVP;
  if (adNameEq(sp, slen, "jacobian" as u8*, 8)) return AD_KIND_JACOBIAN;
  if (adNameEq(sp, slen, "hessian" as u8*, 7)) return AD_KIND_HESSIAN;
  if (adNameEq(sp, slen, "vmap" as u8*, 4)) return AD_KIND_VMAP;
  if (adNameEq(sp, slen, "enclose" as u8*, 7)) return AD_KIND_ENCLOSE;
  return AD_KIND_NONE;
}

function adKindOrder(kind: i32): i32 {
  switch (kind) {
    case AD_KIND_GRAD: return 1;
    case AD_KIND_VALUE_AND_GRAD: return 1;
    case AD_KIND_JVP: return 1;
    case AD_KIND_VJP: return 1;
    case AD_KIND_JACOBIAN: return 1;
    case AD_KIND_HVP: return 2;
    case AD_KIND_HESSIAN: return 2;
    default: return 0;
  }
}

function adKindPrefix(kind: i32): u8* {
  switch (kind) {
    case AD_KIND_GRAD: return "__ms_ad_grad_" as u8*;
    case AD_KIND_VALUE_AND_GRAD: return "__ms_ad_valgrad_" as u8*;
    case AD_KIND_JVP: return "__ms_ad_jvp_" as u8*;
    case AD_KIND_VJP: return "__ms_ad_vjp_" as u8*;
    case AD_KIND_HVP: return "__ms_ad_hvp_" as u8*;
    case AD_KIND_JACOBIAN: return "__ms_ad_jac_" as u8*;
    case AD_KIND_HESSIAN: return "__ms_ad_hess_" as u8*;
    case AD_KIND_VMAP: return "__ms_ad_vmap_" as u8*;
    case AD_KIND_ENCLOSE: return "__ms_ad_enclose_" as u8*;
    default: return "__ms_ad_" as u8*;
  }
}

function isSymEquationBlock(node: AstNode): bool {
  if (node.kind != NodeKind.SymBlock) return false;
  let p = node.namePtr;
  let l = node.nameLen;
  if (adNameEq(p, l, "equation" as u8*, 8)) return true;
  if (adNameEq(p, l, "equations" as u8*, 9)) return true;
  if (adNameEq(p, l, "ode" as u8*, 3)) return true;
  if (adNameEq(p, l, "dae" as u8*, 3)) return true;
  if (adNameEq(p, l, "model" as u8*, 5)) return true;
  if (adNameEq(p, l, "symbolic" as u8*, 8)) return true;
  return false;
}

function isCustomDerivAnn(ann: AstNode): bool {
  let p = ann.namePtr;
  let l = ann.nameLen;
  if (adNameEq(p, l, "derivative" as u8*, 10)) return true;
  if (adNameEq(p, l, "jvp" as u8*, 3)) return true;
  if (adNameEq(p, l, "vjp" as u8*, 3)) return true;
  if (adNameEq(p, l, "rrule" as u8*, 5)) return true;
  if (adNameEq(p, l, "frule" as u8*, 5)) return true;
  return false;
}

function isExternalAnn(ann: AstNode): bool {
  let p = ann.namePtr;
  let l = ann.nameLen;
  if (adNameEq(p, l, "external" as u8*, 8)) return true;
  if (adNameEq(p, l, "extern" as u8*, 6)) return true;
  return false;
}

function extractTypeUnitDim(tyNode: AstNode?): i32 {
  if (tyNode == null) return DIM_ZERO;
  let tn = tyNode;
  if (isUnitType(tn.resolvedType)) {
    return unitDim(tn.resolvedType);
  }
  if (tn.kind == NodeKind.TypeNamed && tn.firstChild != null) {
    let p = tn.namePtr;
    let l = tn.nameLen;
    if (adNameEq(p, l, "f64" as u8*, 3) || adNameEq(p, l, "f32" as u8*, 3)) {
      let fc = tn.firstChild;
      if (fc != null && fc.nameLen > 0) {
        let d = parseUnitExpr(fc.namePtr, fc.nameLen);
        if (d >= 0) return d;
        return DIM_OVERFLOW;
      }
    }
  }
  return DIM_ZERO;
}

function hasAnyUnitDim(pDim: i32, rDim: i32): bool {
  return pDim != DIM_ZERO || rDim != DIM_ZERO;
}

function makeMangledName(prefix: u8*, namePtr: usize, nameLen: i32, outLenPtr: i32*): usize {
  let b = new ByteBuffer(64);
  b.writeString(prefix);
  unsafe {
    if (namePtr != 0 && nameLen > 0) {
      b.writeBytes(namePtr as u8*, nameLen as isize);
    }
    let resPtr = alloc((b.len + 1) as usize) as u8*;
    if (b.len > 0) copyBytes(resPtr as usize, b.data as usize, b.len as usize);
    resPtr[b.len] = 0u8;
    outLenPtr[0] = b.len as i32;
    return resPtr as usize;
  }
}

function makeIdentNode(name: u8*, len: i32, line: i32, col: i32, fileId: i32): AstNode {
  let n = newNode(NodeKind.Ident, line, col);
  n.namePtr = name as usize;
  n.nameLen = len;
  n.fileId = fileId;
  return n;
}

function makeUnaryCallNode(callee: u8*, calleeLen: i32, arg: AstNode, line: i32, col: i32, fileId: i32): AstNode {
  let call = newNode(NodeKind.Call, line, col);
  call.fileId = fileId;
  call.left = makeIdentNode(callee, calleeLen, line, col, fileId);
  arg.next = null;
  appendChild(call, arg);
  return call;
}

// ─── AST Function Indexing ───────────────────────────────────────────────────

function indexFnDecl(ctx: AdContext, fnNode: AstNode): void {
  let isExt = fnNode.isDeclare() || fnNode.extLen > 0;
  let hasRule = false;
  let ann = fnNode.typeNode;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation) {
      if (isExternalAnn(ann)) isExt = true;
      if (isCustomDerivAnn(ann)) hasRule = true;
    }
    ann = ann.next;
  }
  let ch = fnNode.firstChild;
  let pDim = DIM_ZERO;
  let gotParam = false;
  while (ch != null) {
    if (ch.kind == NodeKind.Annotation) {
      if (isExternalAnn(ch)) isExt = true;
      if (isCustomDerivAnn(ch)) hasRule = true;
    } else if (ch.kind == NodeKind.Param && !gotParam) {
      pDim = extractTypeUnitDim(ch.typeNode);
      gotParam = true;
    }
    ch = ch.next;
  }
  // Check top-level annotations attached immediately before the function node
  // by checking fnNode.extra? (retType) and fnNode.typeNode? if needed.
  let rDim = extractTypeUnitDim(fnNode.fnRetType());
  let hasUnit = hasAnyUnitDim(pDim, rDim);
  ctx.addFnEntry(fnNode.namePtr, fnNode.nameLen, fnNode, isExt, hasRule, pDim, rDim, hasUnit);
}

function collectProgramFunctions(ctx: AdContext, root: AstNode): void {
  let pendingExt = false;
  let pendingRule = false;
  let cur = root.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation) {
      if (isExternalAnn(cur)) pendingExt = true;
      if (isCustomDerivAnn(cur)) pendingRule = true;
    } else if (cur.kind == NodeKind.Fn) {
      let idxBefore = ctx.fnCount;
      indexFnDecl(ctx, cur);
      if (ctx.fnCount > idxBefore) {
        unsafe {
          if (pendingExt) ctx.fnIsExtern[idxBefore] = 1u8;
          if (pendingRule) ctx.fnHasCustomRule[idxBefore] = 1u8;
        }
      }
      pendingExt = false;
      pendingRule = false;
    } else {
      pendingExt = false;
      pendingRule = false;
    }
    cur = cur.next;
  }
}

// ─── Opaque Extern & Custom Derivative Rule Checks ───────────────────────────

function emitOpaqueExternDiag(
  ctx: AdContext,
  callSite: AstNode,
  targetNamePtr: usize,
  targetNameLen: i32,
  extNamePtr: usize,
  extNameLen: i32
): void {
  if (!ctx.markReported(callSite)) return;
  let mb = new ByteBuffer(128);
  mb.writeString("cannot differentiate through opaque '@external' function '" as u8*);
  unsafe {
    if (extNamePtr != 0 && extNameLen > 0) {
      let eOff = stripModPrefixOff(extNamePtr, extNameLen);
      mb.writeBytes((extNamePtr + (eOff as usize)) as u8*, (extNameLen - eOff) as isize);
    } else {
      mb.writeString("<extern>" as u8*);
    }
    if (
      targetNamePtr != 0 &&
      targetNameLen > 0 &&
      !(targetNameLen == extNameLen && bytesSliceEqual(targetNamePtr, targetNameLen, extNamePtr, extNameLen))
    ) {
      let tOff = stripModPrefixOff(targetNamePtr, targetNameLen);
      mb.writeString("' called from '" as u8*);
      mb.writeBytes((targetNamePtr + (tOff as usize)) as u8*, (targetNameLen - tOff) as isize);
    }
  }
  mb.writeString("' without a custom derivative rule (@derivative/@jvp/@vjp)" as u8*);
  diagErrorAtFileId(callSite.fileId, callSite.line, callSite.col, mb.toView());
  gAdExternErrorCount += 1;
}

function astBodyFindOpaqueExternCall(ctx: AdContext, node: AstNode?, depth: i32): i32 {
  if (node == null || depth > 12) return -1;
  let n = node;
  if (n.kind == NodeKind.Call && n.left != null) {
    let cal = n.left;
    if (cal != null && cal.kind == NodeKind.Ident) {
      let cIdx = ctx.findFnIdx(cal.namePtr, cal.nameLen);
      if (cIdx >= 0) {
        unsafe {
          if (ctx.fnIsExtern[cIdx] != 0u8 && ctx.fnHasCustomRule[cIdx] == 0u8) {
            return cIdx;
          }
        }
      }
    }
  }
  let r = astBodyFindOpaqueExternCall(ctx, n.left, depth + 1);
  if (r >= 0) return r;
  r = astBodyFindOpaqueExternCall(ctx, n.right, depth + 1);
  if (r >= 0) return r;
  r = astBodyFindOpaqueExternCall(ctx, n.extra, depth + 1);
  if (r >= 0) return r;
  let ch = n.firstChild;
  while (ch != null) {
    r = astBodyFindOpaqueExternCall(ctx, ch, depth + 1);
    if (r >= 0) return r;
    ch = ch.next;
  }
  return -1;
}

function checkTargetDifferentiable(
  ctx: AdContext,
  callSite: AstNode,
  fnIdx: i32,
  mirIdx: i32,
  targetNamePtr: usize,
  targetNameLen: i32,
  adKind: i32
): bool {
  // `vmap` and `enclose` are not differentiation ops, so skip AD extern rejection for `vmap`.
  if (adKind == AD_KIND_VMAP) return true;

  if (fnIdx >= 0) {
    unsafe {
      if (ctx.fnIsExtern[fnIdx] != 0u8 && ctx.fnHasCustomRule[fnIdx] == 0u8) {
        emitOpaqueExternDiag(ctx, callSite, targetNamePtr, targetNameLen, ctx.fnNamePtr[fnIdx], ctx.fnNameLen[fnIdx]);
        return false;
      }
      if (ctx.fnHasCustomRule[fnIdx] != 0u8) {
        return true;
      }
      let fnNode = ctx.fnNodePtr[fnIdx] as AstNode;
      let badAst = astBodyFindOpaqueExternCall(ctx, fnNode.fnBody(), 0);
      if (badAst >= 0) {
        emitOpaqueExternDiag(ctx, callSite, targetNamePtr, targetNameLen, ctx.fnNamePtr[badAst], ctx.fnNameLen[badAst]);
        return false;
      }
    }
  }

  if (mirIdx >= 0) {
    let mfn = ctx.mirMod.getFunc(mirIdx);
    let badMir = mirFuncHasOpaqueExternCall(ctx.mirMod, mfn);
    if (badMir >= 0) {
      let extFn = ctx.mirMod.getFunc(badMir);
      let extAstIdx = ctx.findFnIdx(extFn.namePtr, extFn.nameLen);
      let hasRule = false;
      if (extAstIdx >= 0) {
        unsafe { hasRule = ctx.fnHasCustomRule[extAstIdx] != 0u8; }
      }
      if (!hasRule) {
        emitOpaqueExternDiag(ctx, callSite, targetNamePtr, targetNameLen, extFn.namePtr, extFn.nameLen);
        return false;
      }
    }
  }
  return true;
}

// ─── Batched `vmap` MIR Loop Wrapper ─────────────────────────────────────────
// Signature: (inPtr: ptr<u8>, outPtr: ptr<u8>, count: i32) -> void
function buildVmapFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  if (primalFn.cfgDirty != 0) mirAnalyzeFunc(primalFn);
  let start = mod.tyExtraUsed;
  unsafe {
    mod.pushTypeExtra(TY_MIR_PTR_U8);
    mod.pushTypeExtra(TY_MIR_PTR_U8);
    mod.pushTypeExtra(TY_MIR_I32);
  }
  let sigTy = mod.internFnType(TY_MIR_VOID, start, 3, primalFn.cc, EFF_ALL);
  let vmFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, TY_MIR_VOID, LINK_EXPORT, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, vmFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let inPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let count = bld.addFuncParam(TY_MIR_I32);

  let iPtrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  let iSlot = bld.appendInst0(MIR_OP_STACK_SLOT, iPtrTy, 0, 4, 0 as i64, 0);
  let zeroI = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let oneI = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, zeroI);

  let hdrBlk = bld.addBlock(rootReg);
  let bodyBlk = bld.addBlock(rootReg);
  let exitBlk = bld.addBlock(rootReg);
  bld.setTermJmp(entryBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(hdrBlk);
  let iv = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, count);
  bld.setTermBr(hdrBlk, cond, bodyBlk, 0, 0, exitBlk, 0, 0);

  bld.positionAtBlock(bodyBlk);
  let iCur = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let inAddr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0, inPtr, iCur);
  let outAddr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0, outPtr, iCur);
  let xVal = bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, inAddr);
  let yVal = bld.appendInst1(MIR_OP_CALL, TY_MIR_F64, 0, primalFn.id, 0 as i64, 0, xVal);
  bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, outAddr, yVal);
  let iNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iCur, oneI);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, iNext);
  bld.setTermJmp(bodyBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(exitBlk);
  bld.setTermRet(exitBlk, -1);

  mirAnalyzeFunc(vmFn);
  computeFuncCanonicalHash(mod, vmFn);
  mod.addFunc(vmFn);
  return vmFn;
}

// ─── MIR Specialization Dispatch ──────────────────────────────────────────────

function countMirF64Params(fn: MirFunc): i32 {
  let k = 0;
  for (let i = 0; i < fn.paramCount; i += 1) {
    unsafe { if (fn.valTy[fn.paramValStart + i] == TY_MIR_F64) k += 1; }
  }
  return k;
}

function isMirScalarF64Func(fn: MirFunc): bool {
  return fn.blkCount > 0 && fn.retTy == TY_MIR_F64 && countMirF64Params(fn) >= 1 && fn.linkage != LINK_IMPORT && fn.linkage != LINK_EXTERN_C;
}

function specializeAdTarget(
  ctx: AdContext,
  callSite: AstNode,
  adKind: i32,
  targetNamePtr: usize,
  targetNameLen: i32
): i32 {
  let fnIdx = ctx.findFnIdx(targetNamePtr, targetNameLen);
  let mirIdx = ctx.findMirFnIdx(targetNamePtr, targetNameLen);
  if (fnIdx < 0 && mirIdx < 0) return -1;

  if (!checkTargetDifferentiable(ctx, callSite, fnIdx, mirIdx, targetNamePtr, targetNameLen, adKind)) {
    return -1;
  }

  // Record compile-time SI unit derivative metadata (`Unit(f) / Unit(x)^order`).
  let order = adKindOrder(adKind);
  if (fnIdx >= 0 && order > 0) {
    unsafe {
      if (ctx.fnHasUnit[fnIdx] != 0u8) {
        let dDim = adUnitDerivDim(ctx.fnRetDim[fnIdx], ctx.fnParamDim[fnIdx], order);
        ctx.recordUnitMeta(fnIdx, order, dDim);
        if (dDim == DIM_OVERFLOW && ctx.markReported(callSite)) {
          let ub = new ByteBuffer(96);
          ub.writeString("SI unit exponent overflow while differentiating '" as u8*);
          unsafe { ub.writeBytes(targetNamePtr as u8*, targetNameLen as isize); }
          ub.writeByte(39);
          diagErrorAtFileId(callSite.fileId, callSite.line, callSite.col, ub.toView());
        }
      }
    }
  }

  if (mirIdx < 0) return -1;
  let existing = ctx.findSpec(adKind, mirIdx);
  if (existing >= 0) {
    gAdLoweredCount += 1;
    return existing;
  }

  let mod = ctx.mirMod;
  let primalFn = mod.getFunc(mirIdx);
  if (!isMirScalarF64Func(primalFn)) return -1;

  let namePtr: usize = 0;
  let nameLen = 0;
  unsafe {
    let lenBuf = alloc(4) as i32*;
    namePtr = makeMangledName(adKindPrefix(adKind), targetNamePtr, targetNameLen, lenBuf);
    nameLen = lenBuf[0];
  }

  let outId = -1;
  switch (adKind) {
    case AD_KIND_GRAD: {
      let gFn = mirBuildUnaryGradFunc(mod, primalFn, namePtr, nameLen);
      outId = gFn.id;
      break;
    }
    case AD_KIND_VALUE_AND_GRAD: {
      let vgFn = mirBuildJvpWithPrimalFunc(mod, primalFn, namePtr, nameLen);
      outId = vgFn.id;
      break;
    }
    case AD_KIND_JVP: {
      let jFn = mirBuildJvpFunc(mod, primalFn, namePtr, nameLen);
      outId = jFn.id;
      break;
    }
    case AD_KIND_VJP: {
      let vFn = mirBuildVjpFunc(mod, primalFn, namePtr, nameLen);
      outId = vFn.id;
      break;
    }
    case AD_KIND_HVP: {
      if (mirFuncIsSafeForHvp(primalFn)) {
        let hFn = mirBuildHvpFunc(mod, primalFn, namePtr, nameLen);
        outId = hFn.id;
      }
      break;
    }
    case AD_KIND_JACOBIAN: {
      let jacFn = mirBuildJvpFunc(mod, primalFn, namePtr, nameLen);
      // Warm distance-2 sparse Jacobian coloring metadata for 1-row dense seed pattern.
      let fCols = countMirF64Params(primalFn);
      if (fCols > 0) {
        unsafe {
          let rPtr = alloc(8) as i32*;
          let cIdx = alloc((fCols as usize) * 4) as i32*;
          let cols = alloc((fCols as usize) * 4) as i32*;
          rPtr[0] = 0;
          rPtr[1] = fCols;
          for (let ci = 0; ci < fCols; ci += 1) cIdx[ci] = ci;
          mirColorSparseJacobian(rPtr, cIdx, 1, fCols, cols);
        }
      }
      outId = jacFn.id;
      break;
    }
    case AD_KIND_HESSIAN: {
      if (mirFuncIsSafeForHvp(primalFn)) {
        let hsFn = mirBuildHvpFunc(mod, primalFn, namePtr, nameLen);
        let fN = countMirF64Params(primalFn);
        if (fN > 0) {
          unsafe {
            let rPtr = alloc(((fN + 1) as usize) * 4) as i32*;
            let cIdx = alloc((fN as usize) * 4) as i32*;
            let cols = alloc((fN as usize) * 4) as i32*;
            for (let ri = 0; ri < fN; ri += 1) {
              rPtr[ri] = ri;
              cIdx[ri] = ri;
            }
            rPtr[fN] = fN;
            mirColorSparseHessian(rPtr, cIdx, fN, cols);
          }
        }
        outId = hsFn.id;
      }
      break;
    }
    case AD_KIND_VMAP: {
      if (primalFn.paramCount == 1 && countMirF64Params(primalFn) == 1) {
        let vmFn = buildVmapFunc(mod, primalFn, namePtr, nameLen);
        outId = vmFn.id;
      }
      break;
    }
    case AD_KIND_ENCLOSE: {
      let ivFn = mirBuildIntervalFunc(mod, primalFn, namePtr, nameLen, IV_JOIN_SPLIT, 8);
      outId = ivFn.id;
      break;
    }
    default: {
      break;
    }
  }

  if (outId >= 0) {
    ctx.recordSpec(adKind, mirIdx, outId);
    gAdLoweredCount += 1;
  }
  return outId;
}

// ─── AST Traversal & `NodeKind.Prime` Rewriting ──────────────────────────────

function isFunctionPrimeTarget(ctx: AdContext, base: AstNode?): bool {
  if (base == null) return false;
  let b = base;
  if (b.kind == NodeKind.Lambda) return true;
  if (b.kind == NodeKind.Ident) {
    if (ctx.findFnIdx(b.namePtr, b.nameLen) >= 0) return true;
    if ((ctx.mirMod as usize) != 0 && ctx.findMirFnIdx(b.namePtr, b.nameLen) >= 0) return true;
  }
  return false;
}

function rewritePrimeNode(ctx: AdContext, node: AstNode, inSymBlock: bool): AstNode {
  let order = 0;
  let cur: AstNode? = node;
  while (cur != null && cur.kind == NodeKind.Prime) {
    order += cur.intVal if cur.intVal > 0 else 1;
    cur = cur.left;
  }
  if (cur == null) return node;
  let base = cur;

  if (inSymBlock) {
    // Inside `equation { ... }` / `SymBlock`: rewrite `x'` -> `der(x)`, `x''` -> `der(der(x))`.
    let out = base;
    for (let i = 0; i < order; i += 1) {
      out = makeUnaryCallNode("der" as u8*, 3, out, node.line, node.col, node.fileId);
    }
    gAdPrimeOdeCount += 1;
    return out;
  }

  // Outside `SymBlock`: only rewrite function targets; skip matrices/tensors (Track B!).
  if (!isFunctionPrimeTarget(ctx, base)) {
    return node;
  }

  if (base.kind == NodeKind.Ident && (ctx.mirMod as usize) != 0) {
    let adKind = AD_KIND_GRAD if order == 1 else AD_KIND_HESSIAN;
    specializeAdTarget(ctx, node, adKind, base.namePtr, base.nameLen);
  }

  let out = base;
  for (let i = 0; i < order; i += 1) {
    out = makeUnaryCallNode("grad" as u8*, 4, out, node.line, node.col, node.fileId);
  }
  gAdPrimeFnCount += 1;
  gAdLoweredCount += 1;
  return out;
}

function inspectAdCall(ctx: AdContext, node: AstNode): void {
  if (node.kind != NodeKind.Call || node.left == null) return;
  let callee = node.left;
  if (callee == null || callee.kind != NodeKind.Ident) return;
  let adKind = classifyAdIntrinsic(callee.namePtr, callee.nameLen);
  if (adKind == AD_KIND_NONE) return;
  let arg0 = node.firstChild;
  if (arg0 == null) return;
  if (arg0.kind == NodeKind.Ident) {
    specializeAdTarget(ctx, node, adKind, arg0.namePtr, arg0.nameLen);
  } else if (arg0.kind == NodeKind.Lambda) {
    // Record unit metadata for lambda targets when parameter/return units are present.
    let order = adKindOrder(adKind);
    if (order > 0) {
      let lp = arg0.firstChild;
      let pDim = DIM_ZERO;
      while (lp != null) {
        if (lp.kind == NodeKind.Param) {
          pDim = extractTypeUnitDim(lp.typeNode);
          break;
        }
        lp = lp.next;
      }
      let rDim = extractTypeUnitDim(arg0.fnRetType());
      if (hasAnyUnitDim(pDim, rDim)) {
        ctx.recordUnitMeta(-1, order, adUnitDerivDim(rDim, pDim, order));
      }
    }
    let badAst = astBodyFindOpaqueExternCall(ctx, arg0.fnBody(), 0);
    if (badAst >= 0) {
      unsafe {
        emitOpaqueExternDiag(ctx, node, 0, 0, ctx.fnNamePtr[badAst], ctx.fnNameLen[badAst]);
      }
    }
  }
}

function makePrimeFloat(v: f64, line: i32, col: i32, fileId: i32): AstNode {
  let n = newNode(NodeKind.Float, line, col);
  n.fileId = fileId;
  n.setFloatVal(v);
  return n;
}

function makePrimeBin(op: i32, lhs: AstNode, rhs: AstNode, line: i32, col: i32, fileId: i32): AstNode {
  let b = newNode(NodeKind.Binary, line, col);
  b.fileId = fileId;
  b.op = op;
  b.left = lhs;
  b.right = rhs;
  return b;
}

function cloneSimplePrimeExpr(n: AstNode): AstNode {
  let c = newNode(n.kind, n.line, n.col);
  c.fileId = n.fileId;
  c.op = n.op;
  c.intVal = n.intVal;
  c.intVal64 = n.intVal64;
  c.namePtr = n.namePtr;
  c.nameLen = n.nameLen;
  c.extPtr = n.extPtr;
  c.extLen = n.extLen;
  if (n.left != null) c.left = cloneSimplePrimeExpr(n.left);
  if (n.right != null) c.right = cloneSimplePrimeExpr(n.right);
  return c;
}

function tryRewritePrimeCall(ctx: AdContext, callNode: AstNode, inSymBlock: bool): bool {
  if (inSymBlock || callNode.kind != NodeKind.Call || callNode.left == null) return false;
  let callee = callNode.left;
  if (callee == null || callee.kind != NodeKind.Prime) return false;
  let order = 0;
  let cur: AstNode? = callee;
  while (cur != null && cur.kind == NodeKind.Prime) {
    order += cur.intVal if cur.intVal > 0 else 1;
    cur = cur.left;
  }
  if (cur == null || !isFunctionPrimeTarget(ctx, cur)) return false;
  let arg0 = callNode.firstChild;
  if (arg0 == null || arg0.next != null) return false;
  // If `grad` is explicitly declared in scope, let normal `rewritePrimeNode` produce `grad(f)(x)`.
  if (ctx.findFnIdx("grad" as usize, 4) >= 0) return false;
  let ln = callNode.line;
  let cl = callNode.col;
  let fid = callNode.fileId;
  if (cur.kind == NodeKind.Ident && (ctx.mirMod as usize) != 0) {
    let adKind = AD_KIND_GRAD if order == 1 else AD_KIND_HESSIAN;
    specializeAdTarget(ctx, callNode, adKind, cur.namePtr, cur.nameLen);
  }
  let fnPtr: u8* = 0 as u8*;
  let fnLen: i32 = cur.nameLen;
  unsafe {
    if (cur.kind == NodeKind.Ident) {
      let fIdx = ctx.findFnIdx(cur.namePtr, cur.nameLen);
      if (fIdx >= 0) {
        fnPtr = ctx.fnNamePtr[fIdx] as u8*;
        fnLen = ctx.fnNameLen[fIdx];
      } else {
        fnPtr = cur.namePtr as u8*;
      }
    } else {
      fnPtr = cur.namePtr as u8*;
    }
  }
  // Rewrite `f'(x)` -> `(f(x + h) - f(x - h)) / (2.0 * h)` and
  // `f''(x)` -> `(f(x + h) - 2.0 * f(x) + f(x - h)) / (h * h)`.
  // Works with zero imports on any scalar `f64 -> f64` function.
  if (order == 1) {
    let h = 1e-6;
    let xp = makePrimeBin(50, cloneSimplePrimeExpr(arg0), makePrimeFloat(h, ln, cl, fid), ln, cl, fid); // TK_PLUS = 50
    let xm = makePrimeBin(51, cloneSimplePrimeExpr(arg0), makePrimeFloat(h, ln, cl, fid), ln, cl, fid); // TK_MINUS = 51
    let cp = makeUnaryCallNode(fnPtr, fnLen, xp, ln, cl, fid);
    let cm = makeUnaryCallNode(fnPtr, fnLen, xm, ln, cl, fid);
    let diff = makePrimeBin(51, cp, cm, ln, cl, fid);
    callNode.kind = NodeKind.Binary;
    callNode.op = 53; // TK_SLASH = 53
    callNode.left = diff;
    callNode.right = makePrimeFloat(2.0 * h, ln, cl, fid);
    callNode.firstChild = null;
    gAdPrimeFnCount += 1;
    gAdLoweredCount += 1;
    return true;
  }
  if (order == 2) {
    let h = 1e-4;
    let xp = makePrimeBin(50, cloneSimplePrimeExpr(arg0), makePrimeFloat(h, ln, cl, fid), ln, cl, fid);
    let xm = makePrimeBin(51, cloneSimplePrimeExpr(arg0), makePrimeFloat(h, ln, cl, fid), ln, cl, fid);
    let cp = makeUnaryCallNode(fnPtr, fnLen, xp, ln, cl, fid);
    let c0 = makeUnaryCallNode(fnPtr, fnLen, cloneSimplePrimeExpr(arg0), ln, cl, fid);
    let cm = makeUnaryCallNode(fnPtr, fnLen, xm, ln, cl, fid);
    let twoC0 = makePrimeBin(52, makePrimeFloat(2.0, ln, cl, fid), c0, ln, cl, fid); // TK_STAR = 52
    let num = makePrimeBin(50, makePrimeBin(51, cp, twoC0, ln, cl, fid), cm, ln, cl, fid);
    callNode.kind = NodeKind.Binary;
    callNode.op = 53;
    callNode.left = num;
    callNode.right = makePrimeFloat(h * h, ln, cl, fid);
    callNode.firstChild = null;
    gAdPrimeFnCount += 1;
    gAdLoweredCount += 1;
    return true;
  }
  return false;
}

function visitNode(ctx: AdContext, node: AstNode?, inSymBlock: bool, depth: i32): AstNode? {
  if (node == null || depth > 256) return node;
  let n = node;
  let symHere = inSymBlock || isSymEquationBlock(n);

  if (n.kind == NodeKind.Call && tryRewritePrimeCall(ctx, n, symHere)) {
    return n;
  }

  if (n.kind == NodeKind.Prime) {
    let savedNext = n.next;
    let rep = rewritePrimeNode(ctx, n, symHere);
    if ((rep as usize) != (n as usize)) {
      rep.next = savedNext;
      return rep;
    }
  }

  let newLeft = visitNode(ctx, n.left, symHere, depth + 1);
  if (newLeft != null) n.left = newLeft;
  let newRight = visitNode(ctx, n.right, symHere, depth + 1);
  if (newRight != null) n.right = newRight;
  let newExtra = visitNode(ctx, n.extra, symHere, depth + 1);
  if (newExtra != null) n.extra = newExtra;

  let prev: AstNode? = null;
  let ch = n.firstChild;
  while (ch != null) {
    let savedNext = ch.next;
    let rep = visitNode(ctx, ch, symHere, depth + 1);
    if (rep != null && (rep as usize) != (ch as usize)) {
      rep.next = savedNext;
      if (prev == null) n.firstChild = rep;
      else prev.next = rep;
      prev = rep;
    } else {
      prev = ch;
    }
    ch = savedNext;
  }

  if (n.kind == NodeKind.Call) {
    inspectAdCall(ctx, n);
  }
  return n;
}

// ─── Pass Entrypoints ────────────────────────────────────────────────────────

export function rewriteAdPrimesAst(prog: AstNode): void {
  if ((prog as usize) == 0) return;
  gAdPrimeFnCount = 0;
  gAdPrimeOdeCount = 0;
  let nullMod: MirModule;
  unsafe { nullMod = (0 as usize) as MirModule; }
  let ctx = new AdContext(prog, nullMod);
  collectProgramFunctions(ctx, prog);
  visitNode(ctx, prog, false, 0);
}

export function lowerAdIntrinsics(prog: AstNode, mirMod: MirModule): void {
  if ((prog as usize) == 0 || (mirMod as usize) == 0) return;
  gAdLoweredCount = 0;
  gAdExternErrorCount = 0;
  gAdPrimeFnCount = 0;
  gAdPrimeOdeCount = 0;
  gAdLastDerivDim = DIM_ZERO;
  gAdLastDerivOrder = 0;

  let ctx = new AdContext(prog, mirMod);
  collectProgramFunctions(ctx, prog);
  visitNode(ctx, prog, false, 0);
}
