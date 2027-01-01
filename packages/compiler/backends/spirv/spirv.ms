// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript binary SPIR-V (v1.3, 0x07230203) compute shader backend.
// Emits valid SPIR-V binary directly from IR/AST with zero external glslc/tint/LLVM.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CONTINUE,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import { isPtrType, ptrElemType, TY_BOOL, TY_F16, TY_F32, TY_F64, TY_I32 } from "../../stage0/checker";
import {
  TK_AMP,
  TK_ANDAND,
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
} from "../../stage0/lexer";
import { checkProgram } from "../../stage0/checker";
import { elaborateProgram } from "../../stage0/elaborate";
import { loadEntryProgramGlr } from "../../src/loader";
import { Buf, bufByte, bufLen, bufNew, bufPatch32, bufU32 } from "../../src/buf";
import { constFoldProgram } from "../../src/passes/const-fold";
import { dceProgram } from "../../src/passes/dce";
import {
  findFragmentFn,
  findKernelFn,
  findVertexFn,
  getKernelSharedFloats,
  getKernelWorkgroupSize,
  getKernelWorkgroupSizeY,
  getKernelWorkgroupSizeZ,
} from "../../src/passes/gpu-lower";
import { gvnProgram } from "../../src/passes/gvn";
import { inlineProgram } from "../../src/passes/inline";
import { macroExpandProgram } from "../../src/passes/macro-expand";
import { insertSafeBoundsChecksProgram, verifyOwnershipProgramMode } from "../../src/passes/ownership";

const SPV_MAGIC: i32 = 0x07230203;
const SPV_VER: i32 = 0x00010300;
const SPV_GEN: i32 = 0x004D5300;

struct SpvState {
  hdrBuf: usize;
  typeBuf: usize;
  fnBuf: usize;
  nextId: i32;
  idVoid: i32;
  idBool: i32;
  idI32: i32;
  idF32: i32;
  idF16: i32;
  usesF16: i32;
  idVec3I32: i32;
  idPtrInputVec3: i32;
  idPtrInputI32: i32;
  idGlobalInvId: i32;
  idWorkgroupId: i32;
  idLocalInvId: i32;
  idFnVoid: i32;
  idFnI32: i32;
  idOutStruct: i32;
  idPtrStorageStruct: i32;
  idPtrStorageI32: i32;
  idOutBufVar: i32;
  idAbufArr: i32;
  idAbufStruct: i32;
  idPtrStorageAbuf: i32;
  idAbufVar: i32;
  localIds: ptr<i32>;
  localTypes: ptr<i32>;
  fnIds: ptr<i32>;
  fnRetSpvTypes: ptr<i32>;
  fnSigCount: i32;
  fnSigBuf: ptr<i32>;
  labelIds: ptr<i32>;
  constZero: i32;
  constZeroF32: i32;
  constOne: i32;
  constTwo: i32;
  constBarrierSem: i32;
  constFenceSem: i32;
  usesWorkgroup: i32;
  usesSubgroups: i32;
  usesCoopMatrix: i32;
  idScopeSubgroup: i32;
  idVec4U32: i32;
  constFalseBool: i32;
  idU32: i32;
  idC256: i32;
  idWgArr: i32;
  idPtrWgArr: i32;
  idPtrWgF32: i32;
  idWgVar: i32;
  hasF32BufParam: i32;
  hasI32BufParam: i32;
  idPtrStorageF32: i32;
  idArrF32: i32;
  idStructF32: i32;
  idPtrStorageStructF32: i32;
  idArrI32: i32;
  idStructI32: i32;
  idPtrStorageStructI32: i32;
  paramBufVars: ptr<i32>;
  paramElemSpvTypes: ptr<i32>;
  sharedLocalVars: ptr<i32>;
  sharedLocalElemTypes: ptr<i32>;
  sharedLocalLens: ptr<i32>;
  sharedLocalRawTypes: ptr<i32>;
  hasNamedShared: i32;
  idPtrWgI32: i32;
  idPtrWgF16: i32;
  scratchF32: usize;
  mainId: i32;
  inTerminated: i32;
  curFnIsMain: i32;
  loopBreakId: i32;
  loopContId: i32;
  gfxMode: i32;
  constThree: i32;
  const16: i32;
  idVec3F32: i32;
  idVec4F32: i32;
  idPtrInputVec3F32: i32;
  idPtrInputVec4F32: i32;
  idPtrInputF32: i32;
  idPtrOutputVec4F32: i32;
  idInPos: i32;
  idInCol: i32;
  idOutPos: i32;
  idOutCol: i32;
  usesInNormal: i32;
  usesOutNormal: i32;
  usesInUv: i32;
  usesOutUv: i32;
  idVec2F32: i32;
  idPtrInputVec2F32: i32;
  idPtrOutputVec3F32: i32;
  idPtrOutputVec2F32: i32;
  idInNormal: i32;
  idOutNormal: i32;
  idInUv: i32;
  idOutUv: i32;
  idArrVec4: i32;
  idUboStruct: i32;
  idPtrUniformStruct: i32;
  idPtrUniformF32: i32;
  idUboVar: i32;
  usesTexSample: i32;
  idImg2D: i32;
  idSampledImg: i32;
  idPtrUniformConstImg: i32;
  idTexVar: i32;
}

function collectSpvNamedShared(st: SpvState, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_LET && n.op == 64 && n.intVal > 0 && n.resolvedIdx >= 0 && n.resolvedIdx < 256) {
    let elemTy: i32 = ptrElemType(n.resolvedType) if isPtrType(n.resolvedType) else n.resolvedType;
    st.sharedLocalVars[n.resolvedIdx] = spvId(st);
    st.sharedLocalRawTypes[n.resolvedIdx] = elemTy;
    st.sharedLocalLens[n.resolvedIdx] = n.intVal;
    st.hasNamedShared = 1;
  }
  collectSpvNamedShared(st, n.left);
  collectSpvNamedShared(st, n.right);
  if (n.kind != NK_PROGRAM && n.kind != NK_LET && n.extra != 0) {
    collectSpvNamedShared(st, n.extra);
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    collectSpvNamedShared(st, c);
    c = (c as AstNode).next;
  }
}

function spvWgPtrTypeFor(st: SpvState, elemSpvTy: i32): i32 {
  if (elemSpvTy == st.idF32) return st.idPtrWgF32;
  if (elemSpvTy == st.idF16 && st.idPtrWgF16 != 0) return st.idPtrWgF16;
  return st.idPtrWgI32;
}

function hasKernelCoopMatrixAnn(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let d: AstNode = fnPtr as AstNode;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "coop_matrix" as usize, 11)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

function scanSpvUsesF16(nodePtr: usize): bool {
  if (nodePtr == 0) return false;
  let n: AstNode = nodePtr as AstNode;
  if (n.resolvedType == TY_F16) return true;
  if (n.left != 0 && scanSpvUsesF16(n.left)) return true;
  if (n.right != 0 && scanSpvUsesF16(n.right)) return true;
  if (n.kind != NK_PROGRAM && n.extra != 0 && scanSpvUsesF16(n.extra)) return true;
  let c: usize = n.firstChild;
  while (c != 0) {
    if (scanSpvUsesF16(c)) return true;
    c = (c as AstNode).next;
  }
  return false;
}

function scanSpvUsesWorkgroup(nodePtr: usize): bool {
  if (nodePtr == 0) return false;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_CALL && (n.resolvedIdx == -39 || n.resolvedIdx == -40)) return true;
  if (scanSpvUsesWorkgroup(n.left)) return true;
  if (scanSpvUsesWorkgroup(n.right)) return true;
  if (n.kind == NK_IF || n.kind == NK_FOR || n.kind == NK_TERNARY) {
    if (scanSpvUsesWorkgroup(n.extra)) return true;
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    if (scanSpvUsesWorkgroup(c)) return true;
    c = (c as AstNode).next;
  }
  return false;
}

function scanSpvSubgroupFlags(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  let flags: i32 = 0;
  if (n.kind == NK_CALL) {
    if (n.resolvedIdx == -37) flags = flags | 1;
    else if (n.resolvedIdx == -38) flags = flags | 2;
    else if (n.resolvedIdx == -53) flags = flags | 4;
  }
  flags = flags | scanSpvSubgroupFlags(n.left);
  flags = flags | scanSpvSubgroupFlags(n.right);
  if (n.kind == NK_IF || n.kind == NK_FOR || n.kind == NK_TERNARY) {
    flags = flags | scanSpvSubgroupFlags(n.extra);
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    flags = flags | scanSpvSubgroupFlags(c);
    c = (c as AstNode).next;
  }
  return flags;
}

function spvGfxCallFlag(nodePtr: usize): i32 {
  let n: AstNode = nodePtr as AstNode;
  if (n.kind != NK_CALL || n.left == 0) return 0;
  let cal: AstNode = n.left as AstNode;
  if (cal.kind != NK_IDENT || cal.namePtr == 0) return 0;
  let np: usize = cal.namePtr;
  let nl: i32 = cal.nameLen;
  if (nl == 15) {
    if (
      sliceEq(np, nl, "gfx_in_normal_x" as usize, 15) ||
      sliceEq(np, nl, "gfx_in_normal_y" as usize, 15) ||
      sliceEq(np, nl, "gfx_in_normal_z" as usize, 15)
    ) return 1;
  } else if (nl == 14) {
    if (sliceEq(np, nl, "gfx_out_normal" as usize, 14)) return 2;
  } else if (nl == 11) {
    if (
      sliceEq(np, nl, "gfx_in_uv_x" as usize, 11) ||
      sliceEq(np, nl, "gfx_in_uv_y" as usize, 11)
    ) return 4;
  } else if (nl == 10) {
    if (sliceEq(np, nl, "gfx_out_uv" as usize, 10)) return 8;
  } else if (nl == 12) {
    if (
      sliceEq(np, nl, "gfx_sample_r" as usize, 12) ||
      sliceEq(np, nl, "gfx_sample_g" as usize, 12) ||
      sliceEq(np, nl, "gfx_sample_b" as usize, 12) ||
      sliceEq(np, nl, "gfx_sample_a" as usize, 12)
    ) return 16;
  }
  return 0;
}

function scanSpvGfxFlags(nodePtr: usize, vertexFn: usize, fragmentFn: usize, gfxMode: i32): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_FN) {
    if ((n.op & 2) != 0) return 0;
    if ((gfxMode == 1 && nodePtr == fragmentFn) || (gfxMode == 2 && nodePtr == vertexFn)) return 0;
  }
  let flags: i32 = spvGfxCallFlag(nodePtr);
  flags = flags | scanSpvGfxFlags(n.left, vertexFn, fragmentFn, gfxMode);
  flags = flags | scanSpvGfxFlags(n.right, vertexFn, fragmentFn, gfxMode);
  if (n.kind == NK_IF || n.kind == NK_FOR || n.kind == NK_TERNARY) {
    flags = flags | scanSpvGfxFlags(n.extra, vertexFn, fragmentFn, gfxMode);
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    flags = flags | scanSpvGfxFlags(c, vertexFn, fragmentFn, gfxMode);
    c = (c as AstNode).next;
  }
  return flags;
}

function spvId(st: SpvState): i32 {
  let id: i32 = st.nextId;
  st.nextId += 1;
  return id;
}

function spvOp1(b: usize, op: i32, a0: i32): void {
  bufU32(b, (2 << 16) | op);
  bufU32(b, a0);
}

function spvOp2(b: usize, op: i32, a0: i32, a1: i32): void {
  bufU32(b, (3 << 16) | op);
  bufU32(b, a0);
  bufU32(b, a1);
}

function spvOp3(b: usize, op: i32, a0: i32, a1: i32, a2: i32): void {
  bufU32(b, (4 << 16) | op);
  bufU32(b, a0);
  bufU32(b, a1);
  bufU32(b, a2);
}

function spvOp4(b: usize, op: i32, a0: i32, a1: i32, a2: i32, a3: i32): void {
  bufU32(b, (5 << 16) | op);
  bufU32(b, a0);
  bufU32(b, a1);
  bufU32(b, a2);
  bufU32(b, a3);
}

function spvStrWords(b: usize, s: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) bufByte(b, s[i] as i32);
  bufByte(b, 0);
  while ((bufLen(b) & 3) != 0) bufByte(b, 0);
}

function spvTypeFor(st: SpvState, ty: i32): i32 {
  if (ty == TY_BOOL) return st.idBool;
  if (ty == TY_F16 && st.usesF16 != 0 && st.idF16 != 0) return st.idF16;
  if (ty == TY_F32 || ty == TY_F64 || ty == TY_F16) return st.idF32;
  return st.idI32;
}

function emitSpvAsF32(st: SpvState, exprPtr: usize): i32 {
  if (exprPtr == 0) return st.constZeroF32;
  let v: i32 = emitSpvExpr(st, exprPtr);
  let ty: i32 = (exprPtr as AstNode).resolvedType;
  if (ty != TY_F32 && ty != TY_F64) {
    let fv: i32 = spvId(st);
    spvOp3(st.fnBuf, 111, st.idF32, fv, v); // OpConvertSToF
    return fv;
  }
  return v;
}

function emitSpvLoadInputComp(st: SpvState, varId: i32, compConstId: i32): i32 {
  if (varId == 0) return st.constZeroF32;
  let ptrId: i32 = spvId(st);
  let resId: i32 = spvId(st);
  spvOp4(st.fnBuf, 65, st.idPtrInputF32, ptrId, varId, compConstId); // OpAccessChain
  spvOp3(st.fnBuf, 61, st.idF32, resId, ptrId); // OpLoad
  return resId;
}

function emitSpvStoreOutVec(st: SpvState, varId: i32, vecTyId: i32, count: i32, firstArg: usize): void {
  let vals: ptr<i32> = alloc(16) as ptr<i32>;
  let arg: usize = firstArg;
  for (let i: i32 = 0; i < count; i++) {
    vals[i] = emitSpvAsF32(st, arg);
    if (arg != 0) arg = (arg as AstNode).next;
  }
  if (varId == 0) return;
  let b: usize = st.fnBuf;
  let vecId: i32 = spvId(st);
  bufU32(b, ((3 + count) << 16) | 80); // OpCompositeConstruct
  bufU32(b, vecTyId);
  bufU32(b, vecId);
  for (let i: i32 = 0; i < count; i++) {
    bufU32(b, vals[i]);
  }
  spvOp2(b, 62, varId, vecId); // OpStore
}

function emitSpvTexSample(st: SpvState, node: AstNode, compIdx: i32): i32 {
  if (st.idTexVar == 0 || st.idVec2F32 == 0) return st.constZeroF32;
  let b: usize = st.fnBuf;
  let a0: usize = node.firstChild;
  let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
  let uId: i32 = emitSpvAsF32(st, a0);
  let vId: i32 = emitSpvAsF32(st, a1);
  let imgVal: i32 = spvId(st);
  let uvVal: i32 = spvId(st);
  let rgbaVal: i32 = spvId(st);
  let comp: i32 = spvId(st);
  spvOp3(b, 61, st.idSampledImg, imgVal, st.idTexVar); // OpLoad
  spvOp4(b, 80, st.idVec2F32, uvVal, uId, vId); // OpCompositeConstruct
  spvOp4(b, 87, st.idVec4F32, rgbaVal, imgVal, uvVal); // OpImageSampleImplicitLod
  spvOp4(b, 81, st.idF32, comp, rgbaVal, compIdx); // OpCompositeExtract
  return comp;
}

function emitSpvGfxCall(st: SpvState, node: AstNode): i32 {
  if (st.gfxMode == 0 || node.left == 0) return -1;
  let cal: AstNode = node.left as AstNode;
  if (cal.kind != NK_IDENT || cal.namePtr == 0) return -1;
  let np: usize = cal.namePtr;
  let nl: i32 = cal.nameLen;
  if (nl == 12) {
    if (sliceEq(np, nl, "gfx_in_pos_x" as usize, 12)) return emitSpvLoadInputComp(st, st.idInPos, st.constZero);
    if (sliceEq(np, nl, "gfx_in_pos_y" as usize, 12)) return emitSpvLoadInputComp(st, st.idInPos, st.constOne);
    if (sliceEq(np, nl, "gfx_in_pos_z" as usize, 12)) return emitSpvLoadInputComp(st, st.idInPos, st.constTwo);
    if (sliceEq(np, nl, "gfx_sample_r" as usize, 12)) return emitSpvTexSample(st, node, 0);
    if (sliceEq(np, nl, "gfx_sample_g" as usize, 12)) return emitSpvTexSample(st, node, 1);
    if (sliceEq(np, nl, "gfx_sample_b" as usize, 12)) return emitSpvTexSample(st, node, 2);
    if (sliceEq(np, nl, "gfx_sample_a" as usize, 12)) return emitSpvTexSample(st, node, 3);
  } else if (nl == 15) {
    if (sliceEq(np, nl, "gfx_in_normal_x" as usize, 15)) return emitSpvLoadInputComp(st, st.idInNormal, st.constZero);
    if (sliceEq(np, nl, "gfx_in_normal_y" as usize, 15)) return emitSpvLoadInputComp(st, st.idInNormal, st.constOne);
    if (sliceEq(np, nl, "gfx_in_normal_z" as usize, 15)) return emitSpvLoadInputComp(st, st.idInNormal, st.constTwo);
  } else if (nl == 14) {
    if (sliceEq(np, nl, "gfx_in_color_r" as usize, 14)) return emitSpvLoadInputComp(st, st.idInCol, st.constZero);
    if (sliceEq(np, nl, "gfx_in_color_g" as usize, 14)) return emitSpvLoadInputComp(st, st.idInCol, st.constOne);
    if (sliceEq(np, nl, "gfx_in_color_b" as usize, 14)) return emitSpvLoadInputComp(st, st.idInCol, st.constTwo);
    if (sliceEq(np, nl, "gfx_in_color_a" as usize, 14)) return emitSpvLoadInputComp(st, st.idInCol, st.constThree);
    if (sliceEq(np, nl, "gfx_out_normal" as usize, 14)) {
      emitSpvStoreOutVec(st, st.idOutNormal, st.idVec3F32, 3, node.firstChild);
      return st.constZero;
    }
  } else if (nl == 11) {
    if (sliceEq(np, nl, "gfx_in_uv_x" as usize, 11)) return emitSpvLoadInputComp(st, st.idInUv, st.constZero);
    if (sliceEq(np, nl, "gfx_in_uv_y" as usize, 11)) return emitSpvLoadInputComp(st, st.idInUv, st.constOne);
    if (sliceEq(np, nl, "gfx_ubo_f32" as usize, 11)) {
      let b: usize = st.fnBuf;
      let idxId: i32 = emitSpvExpr(st, node.firstChild);
      let vecIdxId: i32 = spvId(st);
      let compIdxId: i32 = spvId(st);
      spvOp4(b, 195, st.idI32, vecIdxId, idxId, st.constTwo); // OpShiftRightArithmetic
      spvOp4(b, 199, st.idI32, compIdxId, idxId, st.constThree); // OpBitwiseAnd
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      bufU32(b, (7 << 16) | 65); // OpAccessChain
      bufU32(b, st.idPtrUniformF32);
      bufU32(b, ptrId);
      bufU32(b, st.idUboVar);
      bufU32(b, st.constZero);
      bufU32(b, vecIdxId);
      bufU32(b, compIdxId);
      spvOp3(b, 61, st.idF32, resId, ptrId); // OpLoad
      return resId;
    }
    if (sliceEq(np, nl, "gfx_out_pos" as usize, 11)) {
      emitSpvStoreOutVec(st, st.idOutPos, st.idVec4F32, 4, node.firstChild);
      return st.constZero;
    }
  } else if (nl == 13) {
    if (sliceEq(np, nl, "gfx_out_color" as usize, 13)) {
      emitSpvStoreOutVec(st, st.idOutCol, st.idVec4F32, 4, node.firstChild);
      return st.constZero;
    }
  } else if (nl == 10) {
    if (sliceEq(np, nl, "gfx_out_uv" as usize, 10)) {
      emitSpvStoreOutVec(st, st.idOutUv, st.idVec2F32, 2, node.firstChild);
      return st.constZero;
    }
  }
  return -1;
}

function emitSpvExpr(st: SpvState, exprPtr: usize): i32 {
  if (exprPtr == 0) return st.constZero;
  let node: AstNode = exprPtr as AstNode;
  let b: usize = st.fnBuf;
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    let cid: i32 = spvId(st);
    let tyId: i32 = st.idBool if k == NK_BOOL else st.idI32;
    if (k == NK_BOOL) {
      spvOp2(st.typeBuf, 41 if node.intVal != 0 else 42, tyId, cid); // OpConstantTrue/False
    } else {
      spvOp3(st.typeBuf, 43, tyId, cid, node.intVal); // OpConstant
    }
    return cid;
  }
  if (k == NK_FLOAT) {
    let cid: i32 = spvId(st);
    store<f32>(st.scratchF32, node.floatVal as f32);
    let bits: i32 = load<i32>(st.scratchF32);
    spvOp3(st.typeBuf, 43, st.idF32, cid, bits); // OpConstant f32
    return cid;
  }
  if (k == NK_IDENT) {
    let varId: i32 = st.localIds[node.resolvedIdx];
    let tyId: i32 = st.localTypes[node.resolvedIdx];
    if (tyId == 0) tyId = spvTypeFor(st, node.resolvedType);
    let resId: i32 = spvId(st);
    spvOp3(b, 61, tyId, resId, varId); // OpLoad
    return resId;
  }
  if (k == NK_CAST) {
    let v: i32 = emitSpvExpr(st, node.left);
    let dstTy: i32 = spvTypeFor(st, node.resolvedType);
    let srcRaw: i32 = node.intVal if node.intVal != 0 else ((node.left as AstNode).resolvedType if node.left != 0 else TY_I32);
    let srcTy: i32 = spvTypeFor(st, srcRaw);
    if (dstTy == st.idF32 && srcTy == st.idI32) {
      let res: i32 = spvId(st);
      spvOp3(b, 111, st.idF32, res, v); // OpConvertSToF
      return res;
    }
    if (st.usesF16 != 0 && dstTy == st.idF16 && srcTy == st.idF32) {
      let res: i32 = spvId(st);
      spvOp3(b, 115, st.idF16, res, v); // OpFConvert f32 -> f16
      return res;
    }
    if (st.usesF16 != 0 && dstTy == st.idF32 && srcTy == st.idF16) {
      let res: i32 = spvId(st);
      spvOp3(b, 115, st.idF32, res, v); // OpFConvert f16 -> f32
      return res;
    }
    if (dstTy == st.idI32 && srcTy == st.idF32) {
      let res: i32 = spvId(st);
      spvOp3(b, 110, st.idI32, res, v); // OpConvertFToS
      return res;
    }
    return v;
  }
  if (k == NK_RECORD_LIT) {
    if (node.firstChild != 0) {
      let p: AstNode = node.firstChild as AstNode;
      if (p.kind == NK_PROP && p.right != 0) return emitSpvExpr(st, p.right);
    }
    return st.constZero;
  }
  if (k == NK_MEMBER) {
    return emitSpvExpr(st, node.left);
  }
  if (k == NK_INDEX) {
    if (node.left != 0) {
      let lNode: AstNode = node.left as AstNode;
      if (
        lNode.kind == NK_IDENT &&
        lNode.resolvedIdx >= 0 &&
        lNode.resolvedIdx < 256 &&
        st.sharedLocalVars[lNode.resolvedIdx] != 0
      ) {
        let idxId: i32 = emitSpvExpr(st, node.right);
        let elemTy: i32 = st.sharedLocalElemTypes[lNode.resolvedIdx];
        let ptrTy: i32 = spvWgPtrTypeFor(st, elemTy);
        let ptrId: i32 = spvId(st);
        let resId: i32 = spvId(st);
        bufU32(b, (5 << 16) | 65); // OpAccessChain
        bufU32(b, ptrTy);
        bufU32(b, ptrId);
        bufU32(b, st.sharedLocalVars[lNode.resolvedIdx]);
        bufU32(b, idxId);
        spvOp3(b, 61, elemTy, resId, ptrId); // OpLoad
        return resId;
      }
      if (
        lNode.kind == NK_IDENT &&
        st.curFnIsMain != 0 &&
        lNode.resolvedIdx >= 0 &&
        lNode.resolvedIdx < 16 &&
        st.paramBufVars[lNode.resolvedIdx] != 0
      ) {
        let idxId: i32 = emitSpvExpr(st, node.right);
        let elemTy: i32 = st.paramElemSpvTypes[lNode.resolvedIdx];
        let ptrTy: i32 = st.idPtrStorageF32 if elemTy == st.idF32 else st.idPtrStorageI32;
        let ptrId: i32 = spvId(st);
        let resId: i32 = spvId(st);
        bufU32(b, (6 << 16) | 65); // OpAccessChain
        bufU32(b, ptrTy);
        bufU32(b, ptrId);
        bufU32(b, st.paramBufVars[lNode.resolvedIdx]);
        bufU32(b, st.constZero);
        bufU32(b, idxId);
        spvOp3(b, 61, elemTy, resId, ptrId); // OpLoad
        return resId;
      }
    }
    let base: i32 = emitSpvExpr(st, node.left);
    let _idx: i32 = emitSpvExpr(st, node.right);
    return base;
  }
  if (k == NK_UNARY) {
    let v: i32 = emitSpvExpr(st, node.left);
    if (node.op == TK_STAR) {
      let tyId: i32 = spvTypeFor(st, node.resolvedType);
      let res: i32 = spvId(st);
      spvOp3(b, 61, tyId, res, v); // OpLoad
      return res;
    }
    let tyId: i32 = spvTypeFor(st, node.resolvedType);
    let res: i32 = spvId(st);
    if (node.op == TK_MINUS) spvOp3(b, 127 if tyId == st.idF32 else 126, tyId, res, v); // OpFNegate / OpSNegate
    else spvOp3(b, 200, tyId, res, v); // OpNot
    return res;
  }
  if (k == NK_BINARY) {
    let l: i32 = emitSpvExpr(st, node.left);
    let r: i32 = emitSpvExpr(st, node.right);
    let op: i32 = node.op;
    let isF: i32 = 1 if (node.resolvedType == TY_F32 || node.resolvedType == TY_F64) else 0;
    let opIsF: i32 = 1 if (isF != 0 || node.intVal == TY_F32 || node.intVal == TY_F64) else 0;
    if (opIsF != 0) {
      if (node.left != 0 && spvTypeFor(st, (node.left as AstNode).resolvedType) == st.idI32) {
        let fl: i32 = spvId(st);
        spvOp3(b, 111, st.idF32, fl, l);
        l = fl;
      }
      if (node.right != 0 && spvTypeFor(st, (node.right as AstNode).resolvedType) == st.idI32) {
        let fr: i32 = spvId(st);
        spvOp3(b, 111, st.idF32, fr, r);
        r = fr;
      }
    }
    let tyId: i32 = st.idF32 if isF != 0 else st.idI32;
    let spvOp: i32 = 128; // OpIAdd
    if (op == TK_PLUS) spvOp = 129 if isF != 0 else 128;
    else if (op == TK_MINUS) spvOp = 131 if isF != 0 else 130;
    else if (op == TK_STAR) spvOp = 133 if isF != 0 else 132;
    else if (op == TK_SLASH) spvOp = 136 if isF != 0 else 135;
    else if (op == TK_PERCENT) spvOp = 138;
    else if (op == TK_AMP) spvOp = 199;
    else if (op == TK_PIPE) spvOp = 197;
    else if (op == TK_CARET) spvOp = 198;
    else if (op == TK_SHL) spvOp = 196;
    else if (op == TK_SHR) spvOp = 195;
    else if (op == TK_EQEQ) { tyId = st.idBool; spvOp = 180 if opIsF != 0 else 170; }
    else if (op == TK_NEQ) { tyId = st.idBool; spvOp = 182 if opIsF != 0 else 171; }
    else if (op == TK_LT) { tyId = st.idBool; spvOp = 184 if opIsF != 0 else 177; }
    else if (op == TK_LTE) { tyId = st.idBool; spvOp = 188 if opIsF != 0 else 179; }
    else if (op == TK_GT) { tyId = st.idBool; spvOp = 186 if opIsF != 0 else 173; }
    else if (op == TK_GTE) { tyId = st.idBool; spvOp = 190 if opIsF != 0 else 175; }
    else if (op == TK_ANDAND) { tyId = st.idBool; spvOp = 167; } // OpLogicalAnd
    else if (op == TK_OROR) { tyId = st.idBool; spvOp = 166; } // OpLogicalOr
    let res: i32 = spvId(st);
    spvOp4(b, spvOp, tyId, res, l, r);
    return res;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = node.left as AstNode;
    let val: i32 = emitSpvExpr(st, node.right);
    if (lhs.kind == NK_IDENT) {
      let varId: i32 = st.localIds[lhs.resolvedIdx];
      let locTy: i32 = st.localTypes[lhs.resolvedIdx];
      if (locTy == 0) locTy = st.idI32;
      let storeVal: i32 = val;
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        let curVal: i32 = spvId(st);
        let newVal: i32 = spvId(st);
        spvOp3(b, 61, locTy, curVal, varId); // OpLoad
        let addOp: i32 = (129 if node.op == TK_PLUSEQ else 131) if locTy == st.idF32 else (128 if node.op == TK_PLUSEQ else 130);
        spvOp4(b, addOp, locTy, newVal, curVal, val); // OpIAdd / OpISub / OpFAdd / OpFSub
        storeVal = newVal;
      }
      spvOp2(b, 62, varId, storeVal); // OpStore
      return storeVal;
    }
    if (lhs.kind == NK_INDEX && lhs.left != 0) {
      let arr: AstNode = lhs.left as AstNode;
      if (
        arr.kind == NK_IDENT &&
        arr.resolvedIdx >= 0 &&
        arr.resolvedIdx < 256 &&
        st.sharedLocalVars[arr.resolvedIdx] != 0
      ) {
        let idxId: i32 = emitSpvExpr(st, lhs.right);
        let elemTy: i32 = st.sharedLocalElemTypes[arr.resolvedIdx];
        let ptrTy: i32 = spvWgPtrTypeFor(st, elemTy);
        let storeVal: i32 = val;
        if (node.right != 0) {
          let rSpvTy: i32 = spvTypeFor(st, (node.right as AstNode).resolvedType);
          if (elemTy == st.idF32 && rSpvTy == st.idI32) {
            let fv: i32 = spvId(st);
            spvOp3(b, 111, st.idF32, fv, storeVal);
            storeVal = fv;
          } else if (elemTy == st.idI32 && rSpvTy == st.idF32) {
            let iv: i32 = spvId(st);
            spvOp3(b, 110, st.idI32, iv, storeVal);
            storeVal = iv;
          }
        }
        let ptrId: i32 = spvId(st);
        bufU32(b, (5 << 16) | 65); // OpAccessChain
        bufU32(b, ptrTy);
        bufU32(b, ptrId);
        bufU32(b, st.sharedLocalVars[arr.resolvedIdx]);
        bufU32(b, idxId);
        spvOp2(b, 62, ptrId, storeVal); // OpStore
        return storeVal;
      }
      if (
        arr.kind == NK_IDENT &&
        st.curFnIsMain != 0 &&
        arr.resolvedIdx >= 0 &&
        arr.resolvedIdx < 16 &&
        st.paramBufVars[arr.resolvedIdx] != 0
      ) {
        let idxId: i32 = emitSpvExpr(st, lhs.right);
        let elemTy: i32 = st.paramElemSpvTypes[arr.resolvedIdx];
        let ptrTy: i32 = st.idPtrStorageF32 if elemTy == st.idF32 else st.idPtrStorageI32;
        let storeVal: i32 = val;
        if (node.right != 0) {
          let rSpvTy: i32 = spvTypeFor(st, (node.right as AstNode).resolvedType);
          if (elemTy == st.idF32 && rSpvTy == st.idI32) {
            let fv: i32 = spvId(st);
            spvOp3(b, 111, st.idF32, fv, storeVal); // OpConvertSToF
            storeVal = fv;
          } else if (elemTy == st.idI32 && rSpvTy == st.idF32) {
            let iv: i32 = spvId(st);
            spvOp3(b, 110, st.idI32, iv, storeVal); // OpConvertFToS
            storeVal = iv;
          }
        }
        let ptrId: i32 = spvId(st);
        bufU32(b, (6 << 16) | 65); // OpAccessChain
        bufU32(b, ptrTy);
        bufU32(b, ptrId);
        bufU32(b, st.paramBufVars[arr.resolvedIdx]);
        bufU32(b, st.constZero);
        bufU32(b, idxId);
        spvOp2(b, 62, ptrId, storeVal); // OpStore
        return storeVal;
      }
    }
    return val;
  }
  if (k == NK_CALL) {
    let gfxRes: i32 = emitSpvGfxCall(st, node);
    if (gfxRes >= 0) return gfxRes;
    let ri: i32 = node.resolvedIdx;
    if (ri == -20) {
      let idxId: i32 = emitSpvExpr(st, node.firstChild);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      bufU32(b, (6 << 16) | 65);
      bufU32(b, st.idPtrStorageI32);
      bufU32(b, ptrId);
      bufU32(b, st.idAbufVar);
      bufU32(b, st.constZero);
      bufU32(b, idxId);
      bufU32(b, (6 << 16) | 227); // OpAtomicLoad
      bufU32(b, st.idI32);
      bufU32(b, resId);
      bufU32(b, ptrId);
      bufU32(b, st.constOne); // Scope Device
      bufU32(b, st.constZero); // Semantics None
      return resId;
    }
    if (ri == -21) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let idxId: i32 = emitSpvExpr(st, a0);
      let valId: i32 = emitSpvExpr(st, a1);
      let ptrId: i32 = spvId(st);
      bufU32(b, (6 << 16) | 65);
      bufU32(b, st.idPtrStorageI32);
      bufU32(b, ptrId);
      bufU32(b, st.idAbufVar);
      bufU32(b, st.constZero);
      bufU32(b, idxId);
      bufU32(b, (5 << 16) | 228); // OpAtomicStore
      bufU32(b, ptrId);
      bufU32(b, st.constOne);
      bufU32(b, st.constZero);
      bufU32(b, valId);
      return st.constZero;
    }
    if (ri == -22) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let a2: usize = (a1 as AstNode).next if a1 != 0 else 0;
      let idxId: i32 = emitSpvExpr(st, a0);
      let expId: i32 = emitSpvExpr(st, a1);
      let desId: i32 = emitSpvExpr(st, a2);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      bufU32(b, (6 << 16) | 65);
      bufU32(b, st.idPtrStorageI32);
      bufU32(b, ptrId);
      bufU32(b, st.idAbufVar);
      bufU32(b, st.constZero);
      bufU32(b, idxId);
      bufU32(b, (9 << 16) | 230); // OpAtomicCompareExchange
      bufU32(b, st.idI32);
      bufU32(b, resId);
      bufU32(b, ptrId);
      bufU32(b, st.constOne);
      bufU32(b, st.constZero);
      bufU32(b, st.constZero);
      bufU32(b, desId);
      bufU32(b, expId);
      return resId;
    }
    if (ri == -23) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let idxId: i32 = emitSpvExpr(st, a0);
      let deltaId: i32 = emitSpvExpr(st, a1);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      bufU32(b, (6 << 16) | 65);
      bufU32(b, st.idPtrStorageI32);
      bufU32(b, ptrId);
      bufU32(b, st.idAbufVar);
      bufU32(b, st.constZero);
      bufU32(b, idxId);
      bufU32(b, (7 << 16) | 234); // OpAtomicIAdd
      bufU32(b, st.idI32);
      bufU32(b, resId);
      bufU32(b, ptrId);
      bufU32(b, st.constOne);
      bufU32(b, st.constZero);
      bufU32(b, deltaId);
      return resId;
    }
    if (ri == -24) {
      spvOp2(b, 225, st.constOne, st.constFenceSem); // OpMemoryBarrier(Device, AcquireRelease | UniformMemory)
      return st.constZero;
    }
    if (ri == -30 || ri == -31 || ri == -32) {
      let compId: i32 = st.constZero if ri == -30 else (st.constOne if ri == -31 else st.constTwo);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      spvOp4(b, 65, st.idPtrInputI32, ptrId, st.idGlobalInvId, compId); // OpAccessChain
      spvOp3(b, 61, st.idI32, resId, ptrId); // OpLoad
      return resId;
    }
    if (ri == -33 || ri == -90 || ri == -91) {
      let compId: i32 = st.constZero if ri == -33 else (st.constOne if ri == -90 else st.constTwo);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      spvOp4(b, 65, st.idPtrInputI32, ptrId, st.idWorkgroupId, compId);
      spvOp3(b, 61, st.idI32, resId, ptrId);
      return resId;
    }
    if (ri == -34 || ri == -92 || ri == -93) {
      let compId: i32 = st.constZero if ri == -34 else (st.constOne if ri == -92 else st.constTwo);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      spvOp4(b, 65, st.idPtrInputI32, ptrId, st.idLocalInvId, compId);
      spvOp3(b, 61, st.idI32, resId, ptrId);
      return resId;
    }
    if (ri == -94) {
      let cid: i32 = spvId(st);
      spvOp3(st.typeBuf, 43, st.idI32, cid, 32);
      return cid;
    }
    if (ri == -95) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let a2: usize = (a1 as AstNode).next if a1 != 0 else 0;
      let v0: i32 = emitSpvExpr(st, a0);
      let v1: i32 = emitSpvExpr(st, a1);
      let v2: i32 = emitSpvExpr(st, a2);
      if (a0 != 0 && spvTypeFor(st, (a0 as AstNode).resolvedType) == st.idI32) {
        let fv: i32 = spvId(st); spvOp3(b, 111, st.idF32, fv, v0); v0 = fv;
      }
      if (a1 != 0 && spvTypeFor(st, (a1 as AstNode).resolvedType) == st.idI32) {
        let fv: i32 = spvId(st); spvOp3(b, 111, st.idF32, fv, v1); v1 = fv;
      }
      if (a2 != 0 && spvTypeFor(st, (a2 as AstNode).resolvedType) == st.idI32) {
        let fv: i32 = spvId(st); spvOp3(b, 111, st.idF32, fv, v2); v2 = fv;
      }
      let prodId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      spvOp4(b, 133, st.idF32, prodId, v0, v1); // OpFMul
      spvOp4(b, 129, st.idF32, resId, prodId, v2); // OpFAdd
      return resId;
    }
    if (ri == -35) {
      return st.constZero;
    }
    if (ri == -36) {
      spvOp3(b, 224, st.constTwo, st.constTwo, st.constBarrierSem); // OpControlBarrier(Workgroup, Workgroup, AcquireRelease | WorkgroupMemory)
      return st.constZero;
    }
    if (ri == -37) {
      let valId: i32 = emitSpvExpr(st, node.firstChild);
      if (node.firstChild != 0) {
        let a0Ty: i32 = (node.firstChild as AstNode).resolvedType;
        if (a0Ty != TY_F32 && a0Ty != TY_F64) {
          let fv: i32 = spvId(st);
          spvOp3(b, 111, st.idF32, fv, valId); // OpConvertSToF
          valId = fv;
        }
      }
      let resId: i32 = spvId(st);
      bufU32(b, (6 << 16) | 350); // OpGroupNonUniformFAdd
      bufU32(b, st.idF32);
      bufU32(b, resId);
      bufU32(b, st.idScopeSubgroup);
      bufU32(b, 0); // GroupOperation::Reduce
      bufU32(b, valId);
      return resId;
    }
    if (ri == -38) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let valId: i32 = emitSpvExpr(st, a0);
      if (a0 != 0) {
        let a0Ty: i32 = (a0 as AstNode).resolvedType;
        if (a0Ty != TY_F32 && a0Ty != TY_F64) {
          let fv: i32 = spvId(st);
          spvOp3(b, 111, st.idF32, fv, valId); // OpConvertSToF
          valId = fv;
        }
      }
      let laneRawId: i32 = emitSpvExpr(st, a1);
      let laneU32Id: i32 = spvId(st);
      spvOp3(b, 124, st.idU32, laneU32Id, laneRawId); // OpBitcast i32 -> u32
      let resId: i32 = spvId(st);
      bufU32(b, (6 << 16) | 345); // OpGroupNonUniformShuffle
      bufU32(b, st.idF32);
      bufU32(b, resId);
      bufU32(b, st.idScopeSubgroup);
      bufU32(b, valId);
      bufU32(b, laneU32Id);
      return resId;
    }
    if (ri == -53) {
      let a0: usize = node.firstChild;
      let predBoolId: i32 = st.constFalseBool;
      if (a0 != 0) {
        let rawPred: i32 = emitSpvExpr(st, a0);
        let a0Ty: i32 = (a0 as AstNode).resolvedType;
        if (a0Ty == TY_BOOL) {
          predBoolId = rawPred;
        } else {
          predBoolId = spvId(st);
          if (a0Ty == TY_F32 || a0Ty == TY_F64) {
            spvOp4(b, 182, st.idBool, predBoolId, rawPred, st.constZeroF32); // OpFOrdNotEqual
          } else {
            spvOp4(b, 171, st.idBool, predBoolId, rawPred, st.constZero); // OpINotEqual
          }
        }
      }
      let ballotVecId: i32 = spvId(st);
      bufU32(b, (5 << 16) | 339); // OpGroupNonUniformBallot
      bufU32(b, st.idVec4U32);
      bufU32(b, ballotVecId);
      bufU32(b, st.idScopeSubgroup);
      bufU32(b, predBoolId);
      let lane0U32Id: i32 = spvId(st);
      bufU32(b, (5 << 16) | 81); // OpCompositeExtract
      bufU32(b, st.idU32);
      bufU32(b, lane0U32Id);
      bufU32(b, ballotVecId);
      bufU32(b, 0);
      let resId: i32 = spvId(st);
      spvOp3(b, 124, st.idI32, resId, lane0U32Id); // OpBitcast u32 -> i32
      return resId;
    }
    if (ri == -39) {
      let idxId: i32 = emitSpvExpr(st, node.firstChild);
      let ptrId: i32 = spvId(st);
      let resId: i32 = spvId(st);
      spvOp4(b, 65, st.idPtrWgF32, ptrId, st.idWgVar, idxId); // OpAccessChain
      spvOp3(b, 61, st.idF32, resId, ptrId); // OpLoad
      return resId;
    }
    if (ri == -40) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let idxId: i32 = emitSpvExpr(st, a0);
      let valId: i32 = emitSpvExpr(st, a1);
      if (a1 != 0) {
        let a1Ty: i32 = (a1 as AstNode).resolvedType;
        if (a1Ty != TY_F32 && a1Ty != TY_F64) {
          let fv: i32 = spvId(st);
          spvOp3(b, 111, st.idF32, fv, valId); // OpConvertSToF
          valId = fv;
        }
      }
      let ptrId: i32 = spvId(st);
      spvOp4(b, 65, st.idPtrWgF32, ptrId, st.idWgVar, idxId); // OpAccessChain
      spvOp2(b, 62, ptrId, valId); // OpStore
      return st.constZero;
    }
    if (ri < 0) {
      return st.constZero;
    }
    let argIds: ptr<i32> = alloc(64) as ptr<i32>;
    let argCount: i32 = 0;
    let aCur: usize = node.firstChild;
    while (aCur != 0 && argCount < 16) {
      argIds[argCount] = emitSpvExpr(st, aCur);
      argCount += 1;
      aCur = (aCur as AstNode).next;
    }
    let res: i32 = spvId(st);
    let targetFnId: i32 = st.fnIds[node.resolvedIdx];
    let callRetTy: i32 = st.fnRetSpvTypes[node.resolvedIdx];
    if (callRetTy == 0) callRetTy = st.idI32;
    bufU32(b, ((4 + argCount) << 16) | 57); // OpFunctionCall
    bufU32(b, callRetTy);
    bufU32(b, res);
    bufU32(b, targetFnId);
    for (let ai: i32 = 0; ai < argCount; ai++) bufU32(b, argIds[ai]);
    return res;
  }
  return st.constZero;
}

function emitSpvStmt(st: SpvState, stmtPtr: usize): i32 {
  if (stmtPtr == 0) return 0;
  let node: AstNode = stmtPtr as AstNode;
  let b: usize = st.fnBuf;
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.op == 64) return 0;
    if (node.right != 0) {
      let val: i32 = emitSpvExpr(st, node.right);
      let locTy: i32 = st.localTypes[node.resolvedIdx];
      if (locTy == st.idF32) {
        let rSpvTy: i32 = spvTypeFor(st, (node.right as AstNode).resolvedType);
        if (rSpvTy == st.idI32) {
          let fv: i32 = spvId(st);
          spvOp3(b, 111, st.idF32, fv, val); // OpConvertSToF
          val = fv;
        }
      }
      spvOp2(b, 62, st.localIds[node.resolvedIdx], val);
    }
    return 0;
  }
  if (k == NK_EXPR_STMT) { emitSpvExpr(st, node.left); return 0; }
  if (k == NK_RETURN) {
    if (node.left != 0) {
      let v: i32 = emitSpvExpr(st, node.left);
      if (st.curFnIsMain != 0) {
        if (st.gfxMode == 0) {
          let outPtrId: i32 = spvId(st);
          spvOp4(b, 65, st.idPtrStorageI32, outPtrId, st.idOutBufVar, st.constZero); // OpAccessChain
          spvOp2(b, 62, outPtrId, v); // OpStore
        }
        bufU32(b, (1 << 16) | 253); // Entry point returns void
      } else {
        spvOp1(b, 254, v); // OpReturnValue
      }
    } else {
      bufU32(b, (1 << 16) | 253); // OpReturn
    }
    st.inTerminated = 1;
    return 1;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) {
      let sn: AstNode = s as AstNode;
      if (st.inTerminated == 0 || sn.kind == NK_LABEL) {
        emitSpvStmt(st, s);
      }
      s = sn.next;
    }
    return st.inTerminated;
  }
  if (k == NK_IF) {
    let cond: i32 = emitSpvExpr(st, node.left);
    let lThen: i32 = spvId(st);
    let lElse: i32 = spvId(st);
    let lMerge: i32 = spvId(st);
    spvOp2(b, 247, lMerge, 0); // OpSelectionMerge
    spvOp3(b, 250, cond, lThen, lElse if node.extra != 0 else lMerge); // OpBranchConditional
    spvOp1(b, 248, lThen); // OpLabel
    st.inTerminated = 0;
    emitSpvStmt(st, node.right);
    if (st.inTerminated == 0) spvOp1(b, 249, lMerge); // OpBranch
    if (node.extra != 0) {
      spvOp1(b, 248, lElse);
      st.inTerminated = 0;
      emitSpvStmt(st, node.extra);
      if (st.inTerminated == 0) spvOp1(b, 249, lMerge);
    }
    spvOp1(b, 248, lMerge);
    st.inTerminated = 0;
    return 0;
  }
  if (k == NK_BREAK && st.loopBreakId != 0) {
    spvOp1(b, 249, st.loopBreakId);
    st.inTerminated = 1;
    return 1;
  }
  if (k == NK_CONTINUE && st.loopContId != 0) {
    spvOp1(b, 249, st.loopContId);
    st.inTerminated = 1;
    return 1;
  }
  if (k == NK_WHILE || k == NK_FOR) {
    if (k == NK_FOR && node.extra != 0) emitSpvStmt(st, node.extra);
    let lHdr: i32 = spvId(st);
    let lBody: i32 = spvId(st);
    let lCont: i32 = spvId(st);
    let lMerge: i32 = spvId(st);
    let prevBreak: i32 = st.loopBreakId;
    let prevCont: i32 = st.loopContId;
    st.loopBreakId = lMerge;
    st.loopContId = lCont;
    spvOp1(b, 249, lHdr); // OpBranch
    spvOp1(b, 248, lHdr); // OpLabel
    st.inTerminated = 0;
    if (node.left != 0) {
      let cond: i32 = emitSpvExpr(st, node.left);
      spvOp3(b, 246, lMerge, lCont, 0); // OpLoopMerge
      spvOp3(b, 250, cond, lBody, lMerge); // OpBranchConditional
    } else {
      spvOp3(b, 246, lMerge, lCont, 0); // OpLoopMerge
      spvOp1(b, 249, lBody);
    }
    spvOp1(b, 248, lBody);
    st.inTerminated = 0;
    let bodyPtr: usize = node.firstChild if k == NK_FOR else node.right;
    emitSpvStmt(st, bodyPtr);
    if (st.inTerminated == 0) spvOp1(b, 249, lCont);
    spvOp1(b, 248, lCont);
    st.inTerminated = 0;
    if (k == NK_FOR && node.right != 0) emitSpvExpr(st, node.right);
    spvOp1(b, 249, lHdr);
    spvOp1(b, 248, lMerge);
    st.loopBreakId = prevBreak;
    st.loopContId = prevCont;
    st.inTerminated = 0;
    return 0;
  }
  if (k == NK_LABEL) {
    let lblId: i32 = st.labelIds[node.resolvedIdx];
    if (st.inTerminated == 0) spvOp1(b, 249, lblId);
    spvOp1(b, 248, lblId);
    st.inTerminated = 0;
    return 0;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      let cond: i32 = emitSpvExpr(st, node.left);
      let lT: i32 = st.labelIds[node.resolvedIdx];
      let lF: i32 = st.labelIds[node.intVal];
      spvOp3(b, 250, cond, lT, lF);
    } else {
      spvOp1(b, 249, st.labelIds[node.resolvedIdx]);
    }
    st.inTerminated = 1;
    return 1;
  }
  return 0;
}

export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  let defOut: ptr<u8> = "out.spv" as ptr<u8>;
  for (let i: i32 = 0; i < 7; i++) store<u8>(outPath + i, defOut[i]);
  let outLen: i32 = 7;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let reqStage: i32 = 0;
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
    } else if ((al == 14 && sliceEq(argBuf, al, "--stage=vertex" as usize, 14)) || (al == 8 && sliceEq(argBuf, al, "--vertex" as usize, 8))) {
      reqStage = 1;
    } else if ((al == 16 && sliceEq(argBuf, al, "--stage=fragment" as usize, 16)) || (al == 10 && sliceEq(argBuf, al, "--fragment" as usize, 10))) {
      reqStage = 2;
    }
    ai += 1;
  }

  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  elaborateProgram(progPtr);
  let kernelFn: usize = findKernelFn(progPtr);
  let vertexFn: usize = findVertexFn(progPtr);
  let fragmentFn: usize = findFragmentFn(progPtr);
  let wgSize: i32 = getKernelWorkgroupSize(kernelFn) if kernelFn != 0 else 64;
  let wgSizeY: i32 = getKernelWorkgroupSizeY(kernelFn) if kernelFn != 0 else 1;
  let wgSizeZ: i32 = getKernelWorkgroupSizeZ(kernelFn) if kernelFn != 0 else 1;
  let sharedFloats: i32 = getKernelSharedFloats(kernelFn) if kernelFn != 0 else 256;
  let gfxMode: i32 = 0;
  if (reqStage == 2 && fragmentFn != 0) gfxMode = 2;
  else if (reqStage == 1 && vertexFn != 0) gfxMode = 1;
  else if (vertexFn != 0) gfxMode = 1;
  else if (fragmentFn != 0) gfxMode = 2;
  macroExpandProgram(progPtr);
  inlineProgram(progPtr);
  checkProgram(progPtr);
  let memErrs: i32 = verifyOwnershipProgramMode(progPtr, strictMem || safeMem, safeMem, 0);
  if ((strictMem || safeMem) && memErrs > 0) return 2;
  if (safeMem) {
    insertSafeBoundsChecksProgram(progPtr);
  }
  constFoldProgram(progPtr);
  gvnProgram(progPtr);
  dceProgram(progPtr);
  let st: SpvState = (alloc(sizeof(SpvState))) as SpvState;
  st.hdrBuf = bufNew(4096);
  st.typeBuf = bufNew(8192);
  st.fnBuf = bufNew(32768);
  st.nextId = 1;
  st.localIds = alloc(1024) as ptr<i32>;
  st.localTypes = alloc(1024) as ptr<i32>;
  st.fnIds = alloc(1024) as ptr<i32>;
  st.fnRetSpvTypes = alloc(1024) as ptr<i32>;
  st.fnSigCount = 0;
  st.fnSigBuf = alloc(64 * 20 * 4) as ptr<i32>;
  st.labelIds = alloc(1024) as ptr<i32>;
  st.paramBufVars = alloc(64) as ptr<i32>;
  st.paramElemSpvTypes = alloc(64) as ptr<i32>;
  st.sharedLocalVars = alloc(1024) as ptr<i32>;
  st.sharedLocalElemTypes = alloc(1024) as ptr<i32>;
  st.sharedLocalLens = alloc(1024) as ptr<i32>;
  st.sharedLocalRawTypes = alloc(1024) as ptr<i32>;
  st.hasNamedShared = 0;
  st.idPtrWgI32 = 0;
  st.idPtrWgF16 = 0;
  st.scratchF32 = alloc(8);
  st.gfxMode = gfxMode;
  st.usesWorkgroup = 1 if gfxMode == 0 && scanSpvUsesWorkgroup(progPtr) else 0;
  st.usesSubgroups = scanSpvSubgroupFlags(progPtr) if gfxMode == 0 else 0;
  st.usesCoopMatrix = 1 if (gfxMode == 0 && hasKernelCoopMatrixAnn(kernelFn)) else 0;
  st.usesF16 = 1 if scanSpvUsesF16(progPtr) else 0;

  if (gfxMode == 0) {
    st.idVoid = spvId(st);
    st.idBool = spvId(st);
    st.idI32 = spvId(st);
    st.idF32 = spvId(st);
    if (st.usesF16 != 0) st.idF16 = spvId(st);
    st.idVec3I32 = spvId(st);
    st.idPtrInputVec3 = spvId(st);
    st.idPtrInputI32 = spvId(st);
    st.idGlobalInvId = spvId(st);
    st.idWorkgroupId = spvId(st);
    st.idLocalInvId = spvId(st);
    st.idFnVoid = spvId(st);
    st.idFnI32 = spvId(st);
    st.constZero = spvId(st);
    st.constZeroF32 = spvId(st);
    st.constOne = spvId(st);
    st.constTwo = spvId(st);
    st.constBarrierSem = spvId(st);
    st.constFenceSem = spvId(st);
    st.idOutStruct = spvId(st);
    st.idPtrStorageStruct = spvId(st);
    st.idPtrStorageI32 = spvId(st);
    st.idOutBufVar = spvId(st);
    st.idAbufArr = spvId(st);
    st.idAbufStruct = spvId(st);
    st.idPtrStorageAbuf = spvId(st);
    st.idAbufVar = spvId(st);

    if (kernelFn != 0) {
      collectSpvNamedShared(st, (kernelFn as AstNode).right);
    }
    if (st.usesWorkgroup != 0 || st.usesSubgroups != 0 || st.hasNamedShared != 0) {
      st.idU32 = spvId(st);
    }
    if (st.usesWorkgroup != 0) {
      st.idC256 = spvId(st);
      st.idWgArr = spvId(st);
      st.idPtrWgArr = spvId(st);
      st.idPtrWgF32 = spvId(st);
      st.idWgVar = spvId(st);
    }
    if (st.hasNamedShared != 0) {
      for (let si: i32 = 0; si < 256; si++) {
        if (st.sharedLocalVars[si] != 0) {
          let elemSpv: i32 = spvTypeFor(st, st.sharedLocalRawTypes[si]);
          st.sharedLocalElemTypes[si] = elemSpv;
          if (elemSpv == st.idF32 && st.idPtrWgF32 == 0) st.idPtrWgF32 = spvId(st);
          else if (elemSpv == st.idF16 && st.idPtrWgF16 == 0) st.idPtrWgF16 = spvId(st);
          else if (elemSpv != st.idF32 && elemSpv != st.idF16 && st.idPtrWgI32 == 0) st.idPtrWgI32 = spvId(st);
        }
      }
    }
    if (st.usesSubgroups != 0) {
      st.idScopeSubgroup = spvId(st);
      st.idVec4U32 = spvId(st);
      st.constFalseBool = spvId(st);
    }

    if (kernelFn != 0) {
      let kp: usize = (kernelFn as AstNode).firstChild;
      let pi: i32 = 0;
      while (kp != 0 && pi < 16) {
        let kpn: AstNode = kp as AstNode;
        if (isPtrType(kpn.resolvedType)) {
          let elemTy: i32 = ptrElemType(kpn.resolvedType);
          let elemSpvTy: i32 = st.idF32 if (elemTy == TY_F32 || elemTy == TY_F64) else st.idI32;
          if (elemSpvTy == st.idF32) st.hasF32BufParam = 1;
          else st.hasI32BufParam = 1;
          st.paramElemSpvTypes[pi] = elemSpvTy;
          st.paramBufVars[pi] = spvId(st);
        }
        pi += 1;
        kp = kpn.next;
      }
    }
    if (st.hasF32BufParam != 0) {
      st.idPtrStorageF32 = spvId(st);
      st.idArrF32 = spvId(st);
      st.idStructF32 = spvId(st);
      st.idPtrStorageStructF32 = spvId(st);
    }
    if (st.hasI32BufParam != 0) {
      st.idArrI32 = spvId(st);
      st.idStructI32 = spvId(st);
      st.idPtrStorageStructI32 = spvId(st);
    }
  } else {
    st.idVoid = spvId(st);
    st.idBool = spvId(st);
    st.idI32 = spvId(st);
    st.idF32 = spvId(st);
    if (st.usesF16 != 0) st.idF16 = spvId(st);
    st.idFnVoid = spvId(st);
    st.idFnI32 = spvId(st);
    st.constZero = spvId(st);
    st.constZeroF32 = spvId(st);
    st.constOne = spvId(st);
    st.constTwo = spvId(st);
    st.constThree = spvId(st);
    st.const16 = spvId(st);
    st.idVec3F32 = spvId(st);
    st.idVec4F32 = spvId(st);
    st.idPtrInputVec4F32 = spvId(st);
    st.idPtrInputF32 = spvId(st);
    st.idPtrOutputVec4F32 = spvId(st);
    st.idInCol = spvId(st);
    st.idOutCol = spvId(st);
    let gfxFlags: i32 = scanSpvGfxFlags(progPtr, vertexFn, fragmentFn, gfxMode);
    st.usesInNormal = 1 if (gfxFlags & 1) != 0 else 0;
    st.usesOutNormal = 1 if (gfxMode == 1 && (gfxFlags & 2) != 0) else 0;
    st.usesInUv = 1 if (gfxFlags & 4) != 0 else 0;
    st.usesOutUv = 1 if (gfxMode == 1 && (gfxFlags & 8) != 0) else 0;
    st.usesTexSample = 1 if (gfxMode == 2 && (gfxFlags & 16) != 0) else 0;
    st.idVec2F32 = 0;
    st.idPtrInputVec3F32 = 0;
    st.idPtrInputVec2F32 = 0;
    st.idPtrOutputVec3F32 = 0;
    st.idPtrOutputVec2F32 = 0;
    st.idInPos = 0;
    st.idOutPos = 0;
    st.idInNormal = 0;
    st.idOutNormal = 0;
    st.idInUv = 0;
    st.idOutUv = 0;
    st.idImg2D = 0;
    st.idSampledImg = 0;
    st.idPtrUniformConstImg = 0;
    st.idTexVar = 0;
    if (gfxMode == 1 || st.usesInNormal != 0) {
      st.idPtrInputVec3F32 = spvId(st);
    }
    if (gfxMode == 1) {
      st.idInPos = spvId(st);
      st.idOutPos = spvId(st);
    }
    if (st.usesInNormal != 0) {
      st.idInNormal = spvId(st);
    }
    if (st.usesOutNormal != 0) {
      st.idPtrOutputVec3F32 = spvId(st);
      st.idOutNormal = spvId(st);
    }
    if (st.usesInUv != 0 || st.usesOutUv != 0 || st.usesTexSample != 0) {
      st.idVec2F32 = spvId(st);
    }
    if (st.usesInUv != 0) {
      st.idPtrInputVec2F32 = spvId(st);
      st.idInUv = spvId(st);
    }
    if (st.usesOutUv != 0) {
      st.idPtrOutputVec2F32 = spvId(st);
      st.idOutUv = spvId(st);
    }
    st.idArrVec4 = spvId(st);
    st.idUboStruct = spvId(st);
    st.idPtrUniformStruct = spvId(st);
    st.idPtrUniformF32 = spvId(st);
    st.idUboVar = spvId(st);
    if (st.usesTexSample != 0) {
      st.idImg2D = spvId(st);
      st.idSampledImg = spvId(st);
      st.idPtrUniformConstImg = spvId(st);
      st.idTexVar = spvId(st);
    }
  }

  let epNamePtr: ptr<u8> = "main" as ptr<u8>;
  let epNameLen: i32 = 4;
  if (gfxMode == 0 && kernelFn != 0) {
    let kd: AstNode = kernelFn as AstNode;
    epNamePtr = kd.namePtr as ptr<u8>;
    epNameLen = kd.nameLen;
  }

  // Pre-assign function IDs
  let cur: usize = (progPtr as AstNode).firstChild;
  st.mainId = st.idFnVoid;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      if ((gfxMode == 1 && cur == fragmentFn) || (gfxMode == 2 && cur == vertexFn)) {
        cur = d.next;
        continue;
      }
      let fid: i32 = spvId(st);
      st.fnIds[d.resolvedIdx] = fid;
      let isEntry: bool = (cur == kernelFn) if gfxMode == 0 else ((gfxMode == 1 && cur == vertexFn) || (gfxMode == 2 && cur == fragmentFn));
      st.fnRetSpvTypes[d.resolvedIdx] = st.idVoid if (isEntry || d.resolvedType == TY_VOID) else spvTypeFor(st, d.resolvedType);
      if (isEntry) st.mainId = fid;
    }
    cur = d.next;
  }

  // SPIR-V Header (5 words)
  bufU32(st.hdrBuf, SPV_MAGIC);
  bufU32(st.hdrBuf, SPV_VER);
  bufU32(st.hdrBuf, SPV_GEN);
  let boundPatchOff: i32 = bufLen(st.hdrBuf);
  bufU32(st.hdrBuf, 0);
  bufU32(st.hdrBuf, 0);

  spvOp1(st.hdrBuf, 17, 1); // OpCapability Shader
  if (st.usesCoopMatrix != 0) {
    spvOp1(st.hdrBuf, 17, 5345); // OpCapability VulkanMemoryModel
    spvOp1(st.hdrBuf, 17, 6022); // OpCapability CooperativeMatrixKHR
  }
  if (st.usesF16 != 0) spvOp1(st.hdrBuf, 17, 9); // OpCapability Float16
  if (st.usesSubgroups != 0) {
    spvOp1(st.hdrBuf, 17, 61); // OpCapability GroupNonUniform
    if ((st.usesSubgroups & 1) != 0) spvOp1(st.hdrBuf, 17, 63); // OpCapability GroupNonUniformArithmetic
    if ((st.usesSubgroups & 2) != 0) spvOp1(st.hdrBuf, 17, 65); // OpCapability GroupNonUniformShuffle
    if ((st.usesSubgroups & 4) != 0) spvOp1(st.hdrBuf, 17, 64); // OpCapability GroupNonUniformBallot
  }
  if (st.usesCoopMatrix != 0) {
    let ext0Start: i32 = bufLen(st.hdrBuf);
    bufU32(st.hdrBuf, 0);
    spvStrWords(st.hdrBuf, "SPV_KHR_vulkan_memory_model" as ptr<u8>, 27);
    let ext0Words: i32 = (bufLen(st.hdrBuf) - ext0Start) / 4;
    bufPatch32(st.hdrBuf, ext0Start, (ext0Words << 16) | 10); // OpExtension
    let extStart: i32 = bufLen(st.hdrBuf);
    bufU32(st.hdrBuf, 0);
    spvStrWords(st.hdrBuf, "SPV_KHR_cooperative_matrix" as ptr<u8>, 26);
    let extWords: i32 = (bufLen(st.hdrBuf) - extStart) / 4;
    bufPatch32(st.hdrBuf, extStart, (extWords << 16) | 10); // OpExtension
    spvOp2(st.hdrBuf, 14, 0, 3); // OpMemoryModel Logical Vulkan
  } else {
    spvOp2(st.hdrBuf, 14, 0, 1); // OpMemoryModel Logical GLSL450
  }

  if (gfxMode == 0) {
    // OpEntryPoint GLCompute %main "<name>" %gl_GlobalInvocationID %gl_WorkGroupID %gl_LocalInvocationID
    let epStart: i32 = bufLen(st.hdrBuf);
    bufU32(st.hdrBuf, 0);
    bufU32(st.hdrBuf, 5); // GLCompute
    bufU32(st.hdrBuf, st.mainId);
    spvStrWords(st.hdrBuf, epNamePtr, epNameLen);
    bufU32(st.hdrBuf, st.idGlobalInvId);
    bufU32(st.hdrBuf, st.idWorkgroupId);
    bufU32(st.hdrBuf, st.idLocalInvId);
    let epWords: i32 = (bufLen(st.hdrBuf) - epStart) / 4;
    bufPatch32(st.hdrBuf, epStart, (epWords << 16) | 15);

    // OpExecutionMode %main LocalSize <wgSize> <wgSizeY> <wgSizeZ>
    bufU32(st.hdrBuf, (6 << 16) | 16);
    bufU32(st.hdrBuf, st.mainId);
    bufU32(st.hdrBuf, 17); // LocalSize
    bufU32(st.hdrBuf, wgSize);
    bufU32(st.hdrBuf, wgSizeY);
    bufU32(st.hdrBuf, wgSizeZ);

    spvOp3(st.hdrBuf, 71, st.idGlobalInvId, 11, 28); // OpDecorate %gl_GlobalInvocationID BuiltIn GlobalInvocationId
    spvOp3(st.hdrBuf, 71, st.idWorkgroupId, 11, 26); // OpDecorate %gl_WorkGroupID BuiltIn WorkgroupId
    spvOp3(st.hdrBuf, 71, st.idLocalInvId, 11, 27); // OpDecorate %gl_LocalInvocationID BuiltIn LocalInvocationId
    spvOp2(st.hdrBuf, 71, st.idOutStruct, 2); // OpDecorate %OutBuf Block
    spvOp4(st.hdrBuf, 72, st.idOutStruct, 0, 35, 0); // OpMemberDecorate %OutBuf 0 Offset 0
    spvOp3(st.hdrBuf, 71, st.idOutBufVar, 34, 0); // OpDecorate %outBuf DescriptorSet 0
    spvOp3(st.hdrBuf, 71, st.idOutBufVar, 33, 0); // OpDecorate %outBuf Binding 0
    spvOp3(st.hdrBuf, 71, st.idAbufArr, 6, 4); // OpDecorate %abufArr ArrayStride 4
    spvOp2(st.hdrBuf, 71, st.idAbufStruct, 2); // OpDecorate %AbufStruct Block
    spvOp4(st.hdrBuf, 72, st.idAbufStruct, 0, 35, 0); // OpMemberDecorate %AbufStruct 0 Offset 0
    spvOp3(st.hdrBuf, 71, st.idAbufVar, 34, 0); // OpDecorate %abufVar DescriptorSet 0
    spvOp3(st.hdrBuf, 71, st.idAbufVar, 33, 1); // OpDecorate %abufVar Binding 1
    if (st.hasF32BufParam != 0) {
      spvOp3(st.hdrBuf, 71, st.idArrF32, 6, 4); // OpDecorate %arrF32 ArrayStride 4
      spvOp2(st.hdrBuf, 71, st.idStructF32, 2); // OpDecorate %StructF32 Block
      spvOp4(st.hdrBuf, 72, st.idStructF32, 0, 35, 0); // OpMemberDecorate %StructF32 0 Offset 0
    }
    if (st.hasI32BufParam != 0) {
      spvOp3(st.hdrBuf, 71, st.idArrI32, 6, 4); // OpDecorate %arrI32 ArrayStride 4
      spvOp2(st.hdrBuf, 71, st.idStructI32, 2); // OpDecorate %StructI32 Block
      spvOp4(st.hdrBuf, 72, st.idStructI32, 0, 35, 0); // OpMemberDecorate %StructI32 0 Offset 0
    }
    let bindIdx: i32 = 2;
    for (let pi: i32 = 0; pi < 16; pi++) {
      if (st.paramBufVars[pi] != 0) {
        spvOp3(st.hdrBuf, 71, st.paramBufVars[pi], 34, 0); // DescriptorSet 0
        spvOp3(st.hdrBuf, 71, st.paramBufVars[pi], 33, bindIdx); // Binding <bindIdx>
        bindIdx += 1;
      }
    }

    // Types & globals
    spvOp1(st.typeBuf, 19, st.idVoid); // OpTypeVoid
    spvOp1(st.typeBuf, 20, st.idBool); // OpTypeBool
    spvOp3(st.typeBuf, 21, st.idI32, 32, 1); // OpTypeInt 32 1
    spvOp2(st.typeBuf, 22, st.idF32, 32); // OpTypeFloat 32
    if (st.usesF16 != 0) spvOp2(st.typeBuf, 22, st.idF16, 16); // OpTypeFloat 16
    if (st.usesWorkgroup != 0 || st.usesSubgroups != 0 || st.hasNamedShared != 0) {
      spvOp3(st.typeBuf, 21, st.idU32, 32, 0); // OpTypeInt 32 0
    }
    if (st.usesWorkgroup != 0) {
      spvOp3(st.typeBuf, 43, st.idU32, st.idC256, sharedFloats); // OpConstant %u32 %c256 <sharedFloats>
      spvOp3(st.typeBuf, 28, st.idWgArr, st.idF32, st.idC256); // OpTypeArray %arrWg %f32 %c256
      spvOp3(st.typeBuf, 32, st.idPtrWgArr, 4, st.idWgArr); // OpTypePointer Workgroup %arrWg
      spvOp3(st.typeBuf, 32, st.idPtrWgF32, 4, st.idF32); // OpTypePointer Workgroup %f32
      spvOp3(st.typeBuf, 59, st.idPtrWgArr, st.idWgVar, 4); // OpVariable %ptrWgArr %wgVar Workgroup
    }
    if (st.hasNamedShared != 0) {
      if (st.usesWorkgroup == 0 && st.idPtrWgF32 != 0) {
        spvOp3(st.typeBuf, 32, st.idPtrWgF32, 4, st.idF32); // OpTypePointer Workgroup %f32
      }
      if (st.idPtrWgF16 != 0) {
        spvOp3(st.typeBuf, 32, st.idPtrWgF16, 4, st.idF16); // OpTypePointer Workgroup %f16
      }
      if (st.idPtrWgI32 != 0) {
        spvOp3(st.typeBuf, 32, st.idPtrWgI32, 4, st.idI32); // OpTypePointer Workgroup %i32
      }
      for (let si: i32 = 0; si < 256; si++) {
        if (st.sharedLocalVars[si] != 0) {
          let sLenId: i32 = spvId(st);
          let sArrTy: i32 = spvId(st);
          let sPtrArrTy: i32 = spvId(st);
          let sElemTy: i32 = st.sharedLocalElemTypes[si];
          spvOp3(st.typeBuf, 43, st.idU32, sLenId, st.sharedLocalLens[si]); // OpConstant %u32 len
          spvOp3(st.typeBuf, 28, sArrTy, sElemTy, sLenId); // OpTypeArray elem len
          spvOp3(st.typeBuf, 32, sPtrArrTy, 4, sArrTy); // OpTypePointer Workgroup arr
          spvOp3(st.typeBuf, 59, sPtrArrTy, st.sharedLocalVars[si], 4); // OpVariable Workgroup
        }
      }
    }
    if (st.usesSubgroups != 0) {
      spvOp3(st.typeBuf, 43, st.idU32, st.idScopeSubgroup, 3); // OpConstant %u32 %scopeSg 3 (Subgroup)
      spvOp3(st.typeBuf, 23, st.idVec4U32, st.idU32, 4); // OpTypeVector %v4u32 %u32 4
      spvOp2(st.typeBuf, 42, st.idBool, st.constFalseBool); // OpConstantFalse %bool
    }
    spvOp3(st.typeBuf, 23, st.idVec3I32, st.idI32, 3); // OpTypeVector
    spvOp3(st.typeBuf, 32, st.idPtrInputVec3, 1, st.idVec3I32); // OpTypePointer Input
    spvOp3(st.typeBuf, 32, st.idPtrInputI32, 1, st.idI32); // OpTypePointer Input i32
    spvOp3(st.typeBuf, 59, st.idPtrInputVec3, st.idGlobalInvId, 1); // OpVariable Input
    spvOp3(st.typeBuf, 59, st.idPtrInputVec3, st.idWorkgroupId, 1); // OpVariable Input
    spvOp3(st.typeBuf, 59, st.idPtrInputVec3, st.idLocalInvId, 1); // OpVariable Input
    spvOp2(st.typeBuf, 33, st.idFnVoid, st.idVoid); // OpTypeFunction void()
    spvOp2(st.typeBuf, 33, st.idFnI32, st.idI32); // OpTypeFunction i32()
    st.fnSigBuf[0] = st.idVoid; st.fnSigBuf[1] = 0; st.fnSigBuf[18] = st.idFnVoid;
    st.fnSigBuf[20] = st.idI32; st.fnSigBuf[21] = 0; st.fnSigBuf[38] = st.idFnI32;
    st.fnSigCount = 2;
    spvOp3(st.typeBuf, 43, st.idI32, st.constZero, 0);
    spvOp3(st.typeBuf, 43, st.idF32, st.constZeroF32, 0);
    spvOp3(st.typeBuf, 43, st.idI32, st.constOne, 1);
    spvOp3(st.typeBuf, 43, st.idI32, st.constTwo, 2);
    spvOp3(st.typeBuf, 43, st.idI32, st.constBarrierSem, 0x108);
    spvOp3(st.typeBuf, 43, st.idI32, st.constFenceSem, 0x48);
    spvOp2(st.typeBuf, 30, st.idOutStruct, st.idI32); // OpTypeStruct { i32 }
    spvOp3(st.typeBuf, 32, st.idPtrStorageStruct, 12, st.idOutStruct); // OpTypePointer StorageBuffer Struct
    spvOp3(st.typeBuf, 32, st.idPtrStorageI32, 12, st.idI32); // OpTypePointer StorageBuffer i32
    spvOp3(st.typeBuf, 59, st.idPtrStorageStruct, st.idOutBufVar, 12); // OpVariable StorageBuffer
    spvOp2(st.typeBuf, 29, st.idAbufArr, st.idI32); // OpTypeRuntimeArray i32
    spvOp2(st.typeBuf, 30, st.idAbufStruct, st.idAbufArr); // OpTypeStruct { []i32 }
    spvOp3(st.typeBuf, 32, st.idPtrStorageAbuf, 12, st.idAbufStruct); // OpTypePointer StorageBuffer AbufStruct
    spvOp3(st.typeBuf, 59, st.idPtrStorageAbuf, st.idAbufVar, 12); // OpVariable StorageBuffer
    if (st.hasF32BufParam != 0) {
      spvOp3(st.typeBuf, 32, st.idPtrStorageF32, 12, st.idF32); // OpTypePointer StorageBuffer f32
      spvOp2(st.typeBuf, 29, st.idArrF32, st.idF32); // OpTypeRuntimeArray f32
      spvOp2(st.typeBuf, 30, st.idStructF32, st.idArrF32); // OpTypeStruct { []f32 }
      spvOp3(st.typeBuf, 32, st.idPtrStorageStructF32, 12, st.idStructF32); // OpTypePointer StorageBuffer StructF32
    }
    if (st.hasI32BufParam != 0) {
      spvOp2(st.typeBuf, 29, st.idArrI32, st.idI32); // OpTypeRuntimeArray i32
      spvOp2(st.typeBuf, 30, st.idStructI32, st.idArrI32); // OpTypeStruct { []i32 }
      spvOp3(st.typeBuf, 32, st.idPtrStorageStructI32, 12, st.idStructI32); // OpTypePointer StorageBuffer StructI32
    }
    for (let pi: i32 = 0; pi < 16; pi++) {
      if (st.paramBufVars[pi] != 0) {
        let pPtrTy: i32 = st.idPtrStorageStructF32 if st.paramElemSpvTypes[pi] == st.idF32 else st.idPtrStorageStructI32;
        spvOp3(st.typeBuf, 59, pPtrTy, st.paramBufVars[pi], 12); // OpVariable StorageBuffer
      }
    }
  } else {
    // OpEntryPoint Vertex/Fragment %main "main" ...
    let epStart: i32 = bufLen(st.hdrBuf);
    bufU32(st.hdrBuf, 0);
    bufU32(st.hdrBuf, 0 if gfxMode == 1 else 4); // 0 = Vertex, 4 = Fragment
    bufU32(st.hdrBuf, st.mainId);
    spvStrWords(st.hdrBuf, epNamePtr, epNameLen);
    if (gfxMode == 1) {
      bufU32(st.hdrBuf, st.idInPos);
      bufU32(st.hdrBuf, st.idInCol);
      if (st.idInNormal != 0) bufU32(st.hdrBuf, st.idInNormal);
      if (st.idInUv != 0) bufU32(st.hdrBuf, st.idInUv);
      bufU32(st.hdrBuf, st.idOutPos);
      bufU32(st.hdrBuf, st.idOutCol);
      if (st.idOutNormal != 0) bufU32(st.hdrBuf, st.idOutNormal);
      if (st.idOutUv != 0) bufU32(st.hdrBuf, st.idOutUv);
    } else {
      bufU32(st.hdrBuf, st.idInCol);
      if (st.idInNormal != 0) bufU32(st.hdrBuf, st.idInNormal);
      if (st.idInUv != 0) bufU32(st.hdrBuf, st.idInUv);
      bufU32(st.hdrBuf, st.idOutCol);
    }
    let epWords: i32 = (bufLen(st.hdrBuf) - epStart) / 4;
    bufPatch32(st.hdrBuf, epStart, (epWords << 16) | 15);

    if (gfxMode == 2) {
      spvOp2(st.hdrBuf, 16, st.mainId, 7); // OpExecutionMode %main OriginUpperLeft
    }

    // Decorations
    if (gfxMode == 1) {
      spvOp3(st.hdrBuf, 71, st.idInPos, 30, 0); // Location 0
      spvOp3(st.hdrBuf, 71, st.idInCol, 30, 1); // Location 1
      if (st.idInNormal != 0) spvOp3(st.hdrBuf, 71, st.idInNormal, 30, 2); // Location 2
      if (st.idInUv != 0) spvOp3(st.hdrBuf, 71, st.idInUv, 30, 3); // Location 3
      spvOp3(st.hdrBuf, 71, st.idOutPos, 11, 0); // BuiltIn Position
      spvOp3(st.hdrBuf, 71, st.idOutCol, 30, 0); // Location 0
      if (st.idOutNormal != 0) spvOp3(st.hdrBuf, 71, st.idOutNormal, 30, 1); // Location 1
      if (st.idOutUv != 0) spvOp3(st.hdrBuf, 71, st.idOutUv, 30, 2); // Location 2
    } else {
      spvOp3(st.hdrBuf, 71, st.idInCol, 30, 0); // Location 0
      if (st.idInNormal != 0) spvOp3(st.hdrBuf, 71, st.idInNormal, 30, 1); // Location 1
      if (st.idInUv != 0) spvOp3(st.hdrBuf, 71, st.idInUv, 30, 2); // Location 2
      spvOp3(st.hdrBuf, 71, st.idOutCol, 30, 0); // Location 0
    }
    spvOp3(st.hdrBuf, 71, st.idArrVec4, 6, 16); // ArrayStride 16
    spvOp2(st.hdrBuf, 71, st.idUboStruct, 2); // Block
    spvOp4(st.hdrBuf, 72, st.idUboStruct, 0, 35, 0); // Offset 0
    spvOp3(st.hdrBuf, 71, st.idUboVar, 34, 0); // DescriptorSet 0
    spvOp3(st.hdrBuf, 71, st.idUboVar, 33, 0); // Binding 0
    if (st.usesTexSample != 0) {
      spvOp3(st.hdrBuf, 71, st.idTexVar, 34, 0); // DescriptorSet 0
      spvOp3(st.hdrBuf, 71, st.idTexVar, 33, 1); // Binding 1
    }

    // Types & globals
    spvOp1(st.typeBuf, 19, st.idVoid); // OpTypeVoid
    spvOp1(st.typeBuf, 20, st.idBool); // OpTypeBool
    spvOp3(st.typeBuf, 21, st.idI32, 32, 1); // OpTypeInt 32 1
    spvOp2(st.typeBuf, 22, st.idF32, 32); // OpTypeFloat 32
    if (st.usesF16 != 0) spvOp2(st.typeBuf, 22, st.idF16, 16); // OpTypeFloat 16
    spvOp2(st.typeBuf, 33, st.idFnVoid, st.idVoid); // OpTypeFunction void()
    spvOp2(st.typeBuf, 33, st.idFnI32, st.idI32); // OpTypeFunction i32()
    st.fnSigBuf[0] = st.idVoid; st.fnSigBuf[1] = 0; st.fnSigBuf[18] = st.idFnVoid;
    st.fnSigBuf[20] = st.idI32; st.fnSigBuf[21] = 0; st.fnSigBuf[38] = st.idFnI32;
    st.fnSigCount = 2;
    spvOp3(st.typeBuf, 43, st.idI32, st.constZero, 0);
    spvOp3(st.typeBuf, 43, st.idF32, st.constZeroF32, 0);
    spvOp3(st.typeBuf, 43, st.idI32, st.constOne, 1);
    spvOp3(st.typeBuf, 43, st.idI32, st.constTwo, 2);
    spvOp3(st.typeBuf, 43, st.idI32, st.constThree, 3);
    spvOp3(st.typeBuf, 43, st.idI32, st.const16, 16);
    if (st.idVec2F32 != 0) {
      spvOp3(st.typeBuf, 23, st.idVec2F32, st.idF32, 2); // vec2<f32>
    }
    spvOp3(st.typeBuf, 23, st.idVec3F32, st.idF32, 3); // vec3<f32>
    spvOp3(st.typeBuf, 23, st.idVec4F32, st.idF32, 4); // vec4<f32>
    spvOp3(st.typeBuf, 32, st.idPtrInputVec4F32, 1, st.idVec4F32); // Ptr Input vec4<f32>
    spvOp3(st.typeBuf, 32, st.idPtrInputF32, 1, st.idF32); // Ptr Input f32
    spvOp3(st.typeBuf, 32, st.idPtrOutputVec4F32, 3, st.idVec4F32); // Ptr Output vec4<f32>
    if (st.idPtrInputVec3F32 != 0) {
      spvOp3(st.typeBuf, 32, st.idPtrInputVec3F32, 1, st.idVec3F32); // Ptr Input vec3<f32>
    }
    if (st.idPtrOutputVec3F32 != 0) {
      spvOp3(st.typeBuf, 32, st.idPtrOutputVec3F32, 3, st.idVec3F32); // Ptr Output vec3<f32>
    }
    if (st.idPtrInputVec2F32 != 0) {
      spvOp3(st.typeBuf, 32, st.idPtrInputVec2F32, 1, st.idVec2F32); // Ptr Input vec2<f32>
    }
    if (st.idPtrOutputVec2F32 != 0) {
      spvOp3(st.typeBuf, 32, st.idPtrOutputVec2F32, 3, st.idVec2F32); // Ptr Output vec2<f32>
    }
    if (gfxMode == 1) {
      spvOp3(st.typeBuf, 59, st.idPtrInputVec3F32, st.idInPos, 1); // %inPos
      spvOp3(st.typeBuf, 59, st.idPtrInputVec4F32, st.idInCol, 1); // %inCol
      if (st.idInNormal != 0) spvOp3(st.typeBuf, 59, st.idPtrInputVec3F32, st.idInNormal, 1); // %inNormal
      if (st.idInUv != 0) spvOp3(st.typeBuf, 59, st.idPtrInputVec2F32, st.idInUv, 1); // %inUv
      spvOp3(st.typeBuf, 59, st.idPtrOutputVec4F32, st.idOutPos, 3); // %outPos
      spvOp3(st.typeBuf, 59, st.idPtrOutputVec4F32, st.idOutCol, 3); // %outCol
      if (st.idOutNormal != 0) spvOp3(st.typeBuf, 59, st.idPtrOutputVec3F32, st.idOutNormal, 3); // %outNormal
      if (st.idOutUv != 0) spvOp3(st.typeBuf, 59, st.idPtrOutputVec2F32, st.idOutUv, 3); // %outUv
    } else {
      spvOp3(st.typeBuf, 59, st.idPtrInputVec4F32, st.idInCol, 1); // %inCol
      if (st.idInNormal != 0) spvOp3(st.typeBuf, 59, st.idPtrInputVec3F32, st.idInNormal, 1); // %inNormal
      if (st.idInUv != 0) spvOp3(st.typeBuf, 59, st.idPtrInputVec2F32, st.idInUv, 1); // %inUv
      spvOp3(st.typeBuf, 59, st.idPtrOutputVec4F32, st.idOutCol, 3); // %outCol
    }
    spvOp3(st.typeBuf, 28, st.idArrVec4, st.idVec4F32, st.const16); // [16 x vec4<f32>]
    spvOp2(st.typeBuf, 30, st.idUboStruct, st.idArrVec4); // UBO struct
    spvOp3(st.typeBuf, 32, st.idPtrUniformStruct, 2, st.idUboStruct); // Ptr Uniform Struct
    spvOp3(st.typeBuf, 32, st.idPtrUniformF32, 2, st.idF32); // Ptr Uniform f32
    spvOp3(st.typeBuf, 59, st.idPtrUniformStruct, st.idUboVar, 2); // %uboVar
    if (st.usesTexSample != 0) {
      bufU32(st.typeBuf, (9 << 16) | 25); // OpTypeImage
      bufU32(st.typeBuf, st.idImg2D);
      bufU32(st.typeBuf, st.idF32);
      bufU32(st.typeBuf, 1); // Dim = 2D
      bufU32(st.typeBuf, 0); // Depth = 0
      bufU32(st.typeBuf, 0); // Arrayed = 0
      bufU32(st.typeBuf, 0); // MS = 0
      bufU32(st.typeBuf, 1); // Sampled = 1
      bufU32(st.typeBuf, 0); // Format = Unknown
      spvOp2(st.typeBuf, 27, st.idSampledImg, st.idImg2D); // OpTypeSampledImage
      spvOp3(st.typeBuf, 32, st.idPtrUniformConstImg, 0, st.idSampledImg); // OpTypePointer UniformConstant
      spvOp3(st.typeBuf, 59, st.idPtrUniformConstImg, st.idTexVar, 0); // OpVariable UniformConstant
    }
  }

  // Functions
  cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      if ((gfxMode == 1 && cur == fragmentFn) || (gfxMode == 2 && cur == vertexFn)) {
        cur = d.next;
        continue;
      }
      let fid: i32 = st.fnIds[d.resolvedIdx];
      let isMain: i32 = 1 if fid == st.mainId else 0;
      let retTy: i32 = st.idVoid if isMain != 0 else st.fnRetSpvTypes[d.resolvedIdx];
      if (retTy == 0) retTy = st.idI32;
      let paramCount: i32 = 0;
      let paramTypes: ptr<i32> = alloc(64) as ptr<i32>;
      let pCur: usize = d.firstChild;
      while (pCur != 0 && paramCount < 16) {
        let pNode: AstNode = pCur as AstNode;
        paramTypes[paramCount] = spvTypeFor(st, pNode.resolvedType);
        paramCount += 1;
        pCur = pNode.next;
      }
      let fnTy: i32 = st.idFnVoid;
      if (isMain == 0) {
        let foundSig: i32 = 0;
        for (let si: i32 = 0; si < st.fnSigCount; si++) {
          let base: i32 = si * 20;
          if (st.fnSigBuf[base] == retTy && st.fnSigBuf[base + 1] == paramCount) {
            let matchSig: bool = true;
            for (let pi: i32 = 0; pi < paramCount; pi++) {
              if (st.fnSigBuf[base + 2 + pi] != paramTypes[pi]) { matchSig = false; break; }
            }
            if (matchSig) {
              foundSig = st.fnSigBuf[base + 18];
              break;
            }
          }
        }
        if (foundSig != 0) {
          fnTy = foundSig;
        } else {
          fnTy = spvId(st);
          bufU32(st.typeBuf, ((3 + paramCount) << 16) | 33); // OpTypeFunction
          bufU32(st.typeBuf, fnTy);
          bufU32(st.typeBuf, retTy);
          for (let pi: i32 = 0; pi < paramCount; pi++) bufU32(st.typeBuf, paramTypes[pi]);
          if (st.fnSigCount < 64) {
            let base: i32 = st.fnSigCount * 20;
            st.fnSigBuf[base] = retTy;
            st.fnSigBuf[base + 1] = paramCount;
            for (let pi: i32 = 0; pi < paramCount; pi++) st.fnSigBuf[base + 2 + pi] = paramTypes[pi];
            st.fnSigBuf[base + 18] = fnTy;
            st.fnSigCount += 1;
          }
        }
      }

      spvOp4(st.fnBuf, 54, retTy, fid, 0, fnTy); // OpFunction
      let paramIds: ptr<i32> = alloc(64) as ptr<i32>;
      if (isMain == 0) {
        for (let pi: i32 = 0; pi < paramCount; pi++) {
          let pid: i32 = spvId(st);
          paramIds[pi] = pid;
          spvOp2(st.fnBuf, 55, paramTypes[pi], pid); // OpFunctionParameter
        }
      }
      spvOp1(st.fnBuf, 248, spvId(st)); // OpLabel entry
      st.inTerminated = 0;
      st.curFnIsMain = isMain;

      let nLoc: i32 = d.intVal if d.intVal > 0 else 1;
      if (paramCount > nLoc) nLoc = paramCount;
      for (let li: i32 = 0; li < nLoc; li++) {
        if (isMain != 0 && li < 256 && st.sharedLocalVars[li] != 0) {
          st.localTypes[li] = st.sharedLocalElemTypes[li];
          st.localIds[li] = st.sharedLocalVars[li];
          continue;
        }
        let rawTy: i32 = load<i32>(d.extPtr + ((li * 4) as usize)) if d.extPtr != 0 else 1;
        let locSpvTy: i32 = spvTypeFor(st, rawTy);
        st.localTypes[li] = locSpvTy;
        let ptrTy: i32 = spvId(st);
        spvOp3(st.typeBuf, 32, ptrTy, 7, locSpvTy); // OpTypePointer Function <locSpvTy>
        let varId: i32 = spvId(st);
        st.localIds[li] = varId;
        spvOp3(st.fnBuf, 59, ptrTy, varId, 7); // OpVariable Function
      }
      if (isMain == 0) {
        for (let pi: i32 = 0; pi < paramCount; pi++) {
          spvOp2(st.fnBuf, 62, st.localIds[pi], paramIds[pi]); // OpStore param into local
        }
      }
      for (let lb: i32 = 0; lb < 64; lb++) st.labelIds[lb] = spvId(st);

      let term: i32 = emitSpvStmt(st, d.right);
      if (term == 0) {
        if (isMain != 0 || retTy == st.idVoid) bufU32(st.fnBuf, (1 << 16) | 253); // OpReturn
        else if (retTy == st.idF32) spvOp1(st.fnBuf, 254, st.constZeroF32); // OpReturnValue 0.0
        else spvOp1(st.fnBuf, 254, st.constZero); // OpReturnValue 0
      }
      bufU32(st.fnBuf, (1 << 16) | 56); // OpFunctionEnd
    }
    cur = d.next;
  }

  bufPatch32(st.hdrBuf, boundPatchOff, st.nextId);

  let finalBuf: usize = bufNew(65536);
  let hb: Buf = st.hdrBuf as Buf;
  let tb: Buf = st.typeBuf as Buf;
  let fb: Buf = st.fnBuf as Buf;
  for (let i: i32 = 0; i < hb.len; i++) bufByte(finalBuf, hb.data[i] as i32);
  for (let i: i32 = 0; i < tb.len; i++) bufByte(finalBuf, tb.data[i] as i32);
  for (let i: i32 = 0; i < fb.len; i++) bufByte(finalBuf, fb.data[i] as i32);

  host_write_file(outPath, outLen, (finalBuf as Buf).data as usize, bufLen(finalBuf));
  return 0;
}
