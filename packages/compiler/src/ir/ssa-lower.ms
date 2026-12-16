// SPDX-License-Identifier: AGPL-3.0-or-later
// AST-to-SSA Lowerer with block-argument mem2reg and semantic ownership side-tables.
import { scratchAlloc as alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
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
  NK_PARAM,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_STRUCT_BASE,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  isPtrType,
} from "../../stage0/checker";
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
} from "../../stage0/lexer";
import { MEM_TIER_STACK, MEM_TIER_UNIQUE } from "../../std/formal/memory-safety";
import { ownershipGetLocalTier } from "../passes/ownership";
import {
  BUILTIN_HOST_EPRINT,
  BUILTIN_HOST_EXIT,
  BUILTIN_HOST_PRINT,
  BUILTIN_HOST_TIME_NS,
  CC_EQ,
  CC_GE,
  CC_GT,
  CC_LE,
  CC_LT,
  CC_NE,
  IF_DEAD,
  IF_NOALIAS,
  IF_NOTRAP,
  OP_ADD,
  OP_AND,
  OP_ASHR,
  OP_BLK_PARAM,
  OP_CALL,
  OP_CMP,
  OP_CONST_F64,
  OP_CONST_I64,
  OP_COPY,
  OP_FADD,
  OP_FCMP,
  OP_FDIV,
  OP_FMUL,
  OP_FNEG,
  OP_FSUB,
  OP_FTOI,
  OP_ITOF,
  OP_LOAD,
  OP_LOAD_GLOBAL,
  OP_LNOT,
  OP_MUL,
  OP_NEG,
  OP_NOP,
  OP_NOT,
  OP_OR,
  OP_PARAM,
  OP_SDIV,
  OP_SEXT,
  OP_SHL,
  OP_SREM,
  OP_STORE,
  OP_STORE_GLOBAL,
  OP_STR_ADDR,
  OP_SUB,
  OP_XOR,
  SsaBlock,
  SsaFunc,
  SsaInst,
  TERM_BR,
  TERM_JMP,
  TERM_NONE,
  TERM_RET,
  VF_NOALIAS,
  VF_NOTRAP,
  ssaAddBlock,
  ssaAddBlockParam,
  ssaAddInst,
  ssaAllocCallArgs,
  ssaAllocJmpArgs,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeLoops,
  ssaComputeRpoAndPreds,
  ssaFuncNew,
  ssaInsertBefore,
  ssaInstPtr,
  ssaRemoveInst,
  ssaSetTermBr,
  ssaSetTermJmp,
  ssaSetTermRet,
} from "./ssa-ir";

// Internal mem2reg pseudo-opcodes (completely eliminated before ssaLowerAstFn returns)
const OP_LOCAL_GET: i32 = 90;
const OP_LOCAL_SET: i32 = 91;

struct LowerState {
  progPtr: usize;
  ssaPtr: usize;
  fnIdx: i32;
  maxSlot: i32;
  curBlock: i32;
  terminated: i32;
  envPtr: ptr<i32>;
  slotTypesPtr: ptr<i32>;
  slotAliasPtr: ptr<i32>;
  scratch8: usize;
  loopBreakBlock: i32;
  loopContBlock: i32;
  loopModPtr: ptr<i32>;
  loopModCount: i32;
  hasLabels: i32;
  labelToBlockPtr: ptr<i32>;
  maxLabelId: i32;
  nextAllocRegion: i32;
}

@unsafe
function isFloatTy(ty: i32): bool {
  return ty == TY_F64 || ty == TY_F32;
}

@unsafe
function isUnsignedOrPtrTy(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U32 || ty == TY_U64 || ty == TY_USIZE || isPtrType(ty) || ty >= TY_STRUCT_BASE;
}

@unsafe
function classifyBuiltinCall(node: AstNode, declFlags: ptr<u8>, maxDeclIdx: i32): i32 {
  if (node.resolvedIdx == -2 || node.resolvedIdx == -3 || node.resolvedIdx == -4) {
    return node.resolvedIdx;
  }
  if (node.left != 0) {
    let cal: AstNode = changetype<AstNode>(node.left);
    if (cal.kind == NK_IDENT) {
      if (sliceEq(cal.namePtr, cal.nameLen, "host_print" as usize, 10)) return BUILTIN_HOST_PRINT;
      if (sliceEq(cal.namePtr, cal.nameLen, "host_eprint" as usize, 11)) return BUILTIN_HOST_EPRINT;
      if (sliceEq(cal.namePtr, cal.nameLen, "host_exit" as usize, 9)) return BUILTIN_HOST_EXIT;
      if (sliceEq(cal.namePtr, cal.nameLen, "host_time_ns" as usize, 12)) return BUILTIN_HOST_TIME_NS;
      if (cal.nameLen >= 5 && sliceEq(cal.namePtr, 5, "host_" as usize, 5)) return -9999;
      if (cal.nameLen >= 5 && sliceEq(cal.namePtr, 5, "uefi_" as usize, 5)) return -9999;
    }
  }
  if (node.resolvedIdx >= 0) {
    if ((declFlags as usize) != 0 && node.resolvedIdx <= maxDeclIdx && declFlags[node.resolvedIdx] != 0) {
      return -9999;
    }
    return node.resolvedIdx;
  }
  return -9999;
}

@unsafe
function checkAstSupported(
  nodePtr: usize,
  maxLblOut: ptr<i32>,
  hasLblOut: ptr<i32>,
  loopDepth: i32,
  declFlags: ptr<u8>,
  maxDeclIdx: i32
): bool {
  if (nodePtr == 0) return true;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let k: i32 = n.kind;
  if (k == NK_INT || k == NK_BOOL || k == NK_FLOAT || k == NK_STR || k == NK_IDENT) return true;
  if (k == NK_BREAK || k == NK_CONTINUE) return loopDepth > 0;
  if (k == NK_UNARY) {
    if (n.op == TK_AMP) return false;
    return checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_CAST) {
    return checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_BINARY || k == NK_ASSIGN) {
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    return checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_TERNARY) {
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    if (!checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    return checkAstSupported(n.extra, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_MEMBER) {
    if (n.extLen == 1) return false; // MMIO mfence
    return checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_INDEX) {
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    return checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_CALL) {
    if (n.left == 0 || changetype<AstNode>(n.left).kind != NK_IDENT) return false;
    if (classifyBuiltinCall(n, declFlags, maxDeclIdx) == -9999) return false;
    let a: usize = n.firstChild;
    while (a != 0) {
      if (!checkAstSupported(a, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
      a = changetype<AstNode>(a).next;
    }
    return true;
  }
  if (k == NK_LET) {
    return checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    return checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      if (!checkAstSupported(c, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
      c = changetype<AstNode>(c).next;
    }
    return true;
  }
  if (k == NK_IF) {
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    if (!checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    return checkAstSupported(n.extra, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_WHILE) {
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    return checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth + 1, declFlags, maxDeclIdx);
  }
  if (k == NK_FOR) {
    if (!checkAstSupported(n.extra, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    if (!checkAstSupported(n.firstChild, maxLblOut, hasLblOut, loopDepth + 1, declFlags, maxDeclIdx)) return false;
    return checkAstSupported(n.right, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx);
  }
  if (k == NK_LABEL) {
    hasLblOut[0] = 1;
    if (n.resolvedIdx < 0 || n.resolvedIdx >= 512) return false;
    if (n.resolvedIdx > maxLblOut[0]) maxLblOut[0] = n.resolvedIdx;
    return true;
  }
  if (k == NK_JUMP) {
    hasLblOut[0] = 1;
    if (n.resolvedIdx < 0 || n.resolvedIdx >= 512) return false;
    if (!checkAstSupported(n.left, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
    let a: usize = n.firstChild;
    while (a != 0) {
      if (!checkAstSupported(a, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
      a = changetype<AstNode>(a).next;
    }
    if (n.right != 0) {
      let ea: usize = changetype<AstNode>(n.right).firstChild;
      while (ea != 0) {
        if (!checkAstSupported(ea, maxLblOut, hasLblOut, loopDepth, declFlags, maxDeclIdx)) return false;
        ea = changetype<AstNode>(ea).next;
      }
    }
    return true;
  }
  return false;
}

@unsafe
function resolveRep(repPtr: ptr<i32>, repCap: i32, v: i32): i32 {
  if (v < 0 || v >= repCap) return v;
  let cur: i32 = v;
  let steps: i32 = 0;
  while (cur >= 0 && cur < repCap && steps < repCap) {
    let p: i32 = repPtr[cur];
    if (p < 0 || p == cur) break;
    cur = p;
    steps += 1;
  }
  return cur;
}

@unsafe
function insertZeroConst(f: SsaFunc, bId: i32, beforeInstId: i32, ty: i32, scratch8: usize): i32 {
  let effTy: i32 = ty != 0 ? ty : TY_I64;
  let id: i32 = -1;
  if (isFloatTy(effTy)) {
    store<f64>(scratch8, 0.0);
    let bits: i64 = load<i64>(scratch8);
    id = beforeInstId >= 0
      ? ssaInsertBefore(f, bId, beforeInstId, OP_CONST_F64, effTy, -1, -1, -1, bits, 0, true)
      : ssaAddInst(f, bId, OP_CONST_F64, effTy, -1, -1, -1, bits, 0, true);
  } else {
    id = beforeInstId >= 0
      ? ssaInsertBefore(f, bId, beforeInstId, OP_CONST_I64, effTy, -1, -1, -1, 0 as i64, 0, true)
      : ssaAddInst(f, bId, OP_CONST_I64, effTy, -1, -1, -1, 0 as i64, 0, true);
  }
  return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
}

@unsafe
function renameDomTree(
  f: SsaFunc,
  bId: i32,
  maxSlot: i32,
  slotTypesPtr: ptr<i32>,
  scratch8: usize,
  phiParamVal: ptr<i32>,
  blkPhiSlots: ptr<i32>,
  blkPhiCounts: ptr<i32>,
  curDef: ptr<i32>,
  valRep: ptr<i32>,
  repCap: i32
): void {
  let saved: ptr<i32> = alloc(maxSlot * 4) as ptr<i32>;
  for (let i: i32 = 0; i < maxSlot; i++) saved[i] = curDef[i];

  let pCnt: i32 = blkPhiCounts[bId];
  let baseOff: i32 = bId * maxSlot;
  for (let k: i32 = 0; k < pCnt; k++) {
    let s: i32 = blkPhiSlots[baseOff + k];
    curDef[s] = phiParamVal[baseOff + s];
  }

  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
  let instId: i32 = blk.firstInst;
  while (instId >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
    let nxt: i32 = inst.nextInst;
    if (inst.op == OP_LOCAL_SET) {
      let s: i32 = inst.aux;
      if (s >= 0 && s < maxSlot) {
        curDef[s] = resolveRep(valRep, repCap, inst.arg0);
      }
      ssaRemoveInst(f, instId);
    } else if (inst.op == OP_LOCAL_GET) {
      let s: i32 = inst.aux;
      let v: i32 = (s >= 0 && s < maxSlot) ? curDef[s] : -1;
      if (v < 0) {
        let ty: i32 = (s >= 0 && s < maxSlot) ? slotTypesPtr[s] : inst.ty;
        v = insertZeroConst(f, bId, instId, ty, scratch8);
        if (s >= 0 && s < maxSlot) curDef[s] = v;
      }
      if (inst.dstVal >= 0 && inst.dstVal < repCap) {
        valRep[inst.dstVal] = v;
      }
      ssaRemoveInst(f, instId);
    }
    instId = nxt;
  }

  // Append reaching definitions for mem2reg phis on outgoing edges
  if (blk.termOp == TERM_JMP || blk.termOp == TERM_BR) {
    let s0: i32 = blk.succ0;
    if (s0 >= 0 && blkPhiCounts[s0] > 0) {
      let addCnt: i32 = blkPhiCounts[s0];
      let oldStart: i32 = blk.jmpArg0Start;
      let oldCnt: i32 = blk.jmpArg0Count;
      let newStart: i32 = ssaAllocJmpArgs(f, oldCnt + addCnt);
      for (let i: i32 = 0; i < oldCnt; i++) {
        f.jmpArgsPtr[newStart + i] = resolveRep(valRep, repCap, f.jmpArgsPtr[oldStart + i]);
      }
      let tOff: i32 = s0 * maxSlot;
      for (let k: i32 = 0; k < addCnt; k++) {
        let s: i32 = blkPhiSlots[tOff + k];
        let v: i32 = curDef[s];
        if (v < 0) {
          v = insertZeroConst(f, bId, -1, slotTypesPtr[s], scratch8);
          curDef[s] = v;
        }
        f.jmpArgsPtr[newStart + oldCnt + k] = v;
      }
      blk.jmpArg0Start = newStart;
      blk.jmpArg0Count = oldCnt + addCnt;
    }
  }
  if (blk.termOp == TERM_BR) {
    let s1: i32 = blk.succ1;
    if (s1 >= 0 && blkPhiCounts[s1] > 0) {
      let addCnt: i32 = blkPhiCounts[s1];
      let oldStart: i32 = blk.jmpArg1Start;
      let oldCnt: i32 = blk.jmpArg1Count;
      let newStart: i32 = ssaAllocJmpArgs(f, oldCnt + addCnt);
      for (let i: i32 = 0; i < oldCnt; i++) {
        f.jmpArgsPtr[newStart + i] = resolveRep(valRep, repCap, f.jmpArgsPtr[oldStart + i]);
      }
      let tOff: i32 = s1 * maxSlot;
      for (let k: i32 = 0; k < addCnt; k++) {
        let s: i32 = blkPhiSlots[tOff + k];
        let v: i32 = curDef[s];
        if (v < 0) {
          v = insertZeroConst(f, bId, -1, slotTypesPtr[s], scratch8);
          curDef[s] = v;
        }
        f.jmpArgsPtr[newStart + oldCnt + k] = v;
      }
      blk.jmpArg1Start = newStart;
      blk.jmpArg1Count = oldCnt + addCnt;
    }
  }

  for (let c: i32 = 0; c < f.blockCount; c++) {
    if (c != bId && f.rpoPosPtr[c] >= 0 && f.idomPtr[c] == bId) {
      renameDomTree(f, c, maxSlot, slotTypesPtr, scratch8, phiParamVal, blkPhiSlots, blkPhiCounts, curDef, valRep, repCap);
    }
  }

  for (let i: i32 = 0; i < maxSlot; i++) curDef[i] = saved[i];
}

@unsafe
function ssaPromoteLocals(
  ssaPtr: usize,
  maxSlot: i32,
  slotTypesPtr: ptr<i32>,
  slotAliasPtr: ptr<i32>,
  scratch8: usize
): void {
  let f: SsaFunc = changetype<SsaFunc>(ssaPtr);
  if (f.blockCount <= 0) return;

  ssaComputeRpoAndPreds(ssaPtr);
  ssaComputeDomTree(ssaPtr);

  let nBlk: i32 = f.blockCount;
  // Build dominance frontiers as bitmatrix nBlk * nBlk (for nBlk <= 1024; safe cap)
  // Using linked edge list so any block count works in O(edges)
  let dfHead: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nBlk; i++) dfHead[i] = -1;
  let dfCap: i32 = nBlk * 4 + 64;
  let dfCount: i32 = 0;
  let dfTgt: ptr<i32> = alloc(dfCap * 4) as ptr<i32>;
  let dfNext: ptr<i32> = alloc(dfCap * 4) as ptr<i32>;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let b: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, b));
    if (blk.predCount >= 2) {
      let idomB: i32 = f.idomPtr[b];
      for (let pi: i32 = 0; pi < blk.predCount; pi++) {
        let runner: i32 = f.predsPtr[blk.predStart + pi];
        let steps: i32 = 0;
        while (runner >= 0 && runner != idomB && steps < nBlk + 2) {
          // Check duplicate at head or list
          let dup: bool = false;
          let e: i32 = dfHead[runner];
          while (e >= 0) {
            if (dfTgt[e] == b) { dup = true; break; }
            e = dfNext[e];
          }
          if (!dup) {
            if (dfCount >= dfCap) {
              let nc: i32 = dfCap * 2;
              let nt: ptr<i32> = alloc(nc * 4) as ptr<i32>;
              let nn: ptr<i32> = alloc(nc * 4) as ptr<i32>;
              for (let k: i32 = 0; k < dfCount; k++) { nt[k] = dfTgt[k]; nn[k] = dfNext[k]; }
              dfTgt = nt;
              dfNext = nn;
              dfCap = nc;
            }
            dfTgt[dfCount] = b;
            dfNext[dfCount] = dfHead[runner];
            dfHead[runner] = dfCount;
            dfCount += 1;
          }
          let pRun: i32 = f.idomPtr[runner];
          if (pRun == runner) break;
          runner = pRun;
          steps += 1;
        }
      }
    }
  }

  let slotHasGet: ptr<i32> = alloc(maxSlot * 4) as ptr<i32>;
  let defBlkMask: ptr<i32> = alloc(nBlk * maxSlot * 4) as ptr<i32>;
  for (let i: i32 = 0; i < maxSlot; i++) slotHasGet[i] = 0;
  for (let i: i32 = 0; i < nBlk * maxSlot; i++) defBlkMask[i] = 0;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      if (inst.op == OP_LOCAL_SET && inst.aux >= 0 && inst.aux < maxSlot) {
        defBlkMask[inst.aux * nBlk + bId] = 1;
      } else if (inst.op == OP_LOCAL_GET && inst.aux >= 0 && inst.aux < maxSlot) {
        slotHasGet[inst.aux] = 1;
      }
      iid = inst.nextInst;
    }
  }

  let phiParamVal: ptr<i32> = alloc(nBlk * maxSlot * 4) as ptr<i32>;
  let blkPhiSlots: ptr<i32> = alloc(nBlk * maxSlot * 4) as ptr<i32>;
  let blkPhiCounts: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nBlk * maxSlot; i++) phiParamVal[i] = -1;
  for (let i: i32 = 0; i < nBlk; i++) blkPhiCounts[i] = 0;

  let work: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let inWork: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;
  let hasPhi: ptr<i32> = alloc(nBlk * 4) as ptr<i32>;

  for (let s: i32 = 0; s < maxSlot; s++) {
    if (slotHasGet[s] == 0) continue;
    let wp: i32 = 0;
    for (let b: i32 = 0; b < nBlk; b++) {
      hasPhi[b] = 0;
      if (defBlkMask[s * nBlk + b] != 0) {
        work[wp] = b;
        wp += 1;
        inWork[b] = 1;
      } else {
        inWork[b] = 0;
      }
    }
    while (wp > 0) {
      wp -= 1;
      let dBlk: i32 = work[wp];
      let e: i32 = dfHead[dBlk];
      while (e >= 0) {
        let y: i32 = dfTgt[e];
        if (hasPhi[y] == 0) {
          hasPhi[y] = 1;
          let ty: i32 = slotTypesPtr[s] != 0 ? slotTypesPtr[s] : TY_I64;
          let pv: i32 = ssaAddBlockParam(f, y, ty);
          if (slotAliasPtr[s] > 0) {
            f.valAliasRegionPtr[pv] = slotAliasPtr[s];
            f.valFlagsPtr[pv] = f.valFlagsPtr[pv] | VF_NOALIAS;
          }
          phiParamVal[y * maxSlot + s] = pv;
          let cnt: i32 = blkPhiCounts[y];
          blkPhiSlots[y * maxSlot + cnt] = s;
          blkPhiCounts[y] = cnt + 1;
          if (inWork[y] == 0) {
            inWork[y] = 1;
            work[wp] = y;
            wp += 1;
          }
        }
        e = dfNext[e];
      }
    }
  }

  let repCap: i32 = f.valCount + maxSlot * 8 + 128;
  let valRep: ptr<i32> = alloc(repCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < repCap; i++) valRep[i] = -1;

  let curDef: ptr<i32> = alloc(maxSlot * 4) as ptr<i32>;
  for (let i: i32 = 0; i < maxSlot; i++) curDef[i] = -1;

  renameDomTree(f, 0, maxSlot, slotTypesPtr, scratch8, phiParamVal, blkPhiSlots, blkPhiCounts, curDef, valRep, repCap);

  // Strip any OP_LOCAL_GET/OP_LOCAL_SET in unreachable blocks and rewrite all uses
  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nxt: i32 = inst.nextInst;
      if (inst.op == OP_LOCAL_GET || inst.op == OP_LOCAL_SET) {
        ssaRemoveInst(f, iid);
      } else if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (inst.op == OP_CALL) {
          for (let k: i32 = 0; k < inst.arg1; k++) {
            f.callArgsPtr[inst.arg0 + k] = resolveRep(valRep, repCap, f.callArgsPtr[inst.arg0 + k]);
          }
        } else {
          if (inst.arg0 >= 0) inst.arg0 = resolveRep(valRep, repCap, inst.arg0);
          if (inst.arg1 >= 0) inst.arg1 = resolveRep(valRep, repCap, inst.arg1);
          if (inst.arg2 >= 0) inst.arg2 = resolveRep(valRep, repCap, inst.arg2);
        }
      }
      iid = nxt;
    }
    if (blk.termOp == TERM_BR && blk.condVal >= 0) {
      blk.condVal = resolveRep(valRep, repCap, blk.condVal);
    }
    if (blk.termOp == TERM_RET && blk.retVal >= 0) {
      blk.retVal = resolveRep(valRep, repCap, blk.retVal);
    }
    for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
      f.jmpArgsPtr[blk.jmpArg0Start + k] = resolveRep(valRep, repCap, f.jmpArgsPtr[blk.jmpArg0Start + k]);
    }
    for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
      f.jmpArgsPtr[blk.jmpArg1Start + k] = resolveRep(valRep, repCap, f.jmpArgsPtr[blk.jmpArg1Start + k]);
    }
  }
}

@unsafe
function scanModifiedLocals(nodePtr: usize, modFlags: ptr<i32>, maxSlot: i32): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let k: i32 = n.kind;
  if (k == NK_LET) {
    if (n.resolvedIdx >= 0 && n.resolvedIdx < maxSlot) modFlags[n.resolvedIdx] = 1;
    scanModifiedLocals(n.right, modFlags, maxSlot);
    return;
  }
  if (k == NK_ASSIGN) {
    if (n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
      let s: i32 = changetype<AstNode>(n.left).resolvedIdx;
      if (s >= 0 && s < maxSlot) modFlags[s] = 1;
    } else {
      scanModifiedLocals(n.left, modFlags, maxSlot);
    }
    scanModifiedLocals(n.right, modFlags, maxSlot);
    return;
  }
  if (k == NK_BINARY || k == NK_INDEX) {
    scanModifiedLocals(n.left, modFlags, maxSlot);
    scanModifiedLocals(n.right, modFlags, maxSlot);
    return;
  }
  if (k == NK_UNARY || k == NK_CAST || k == NK_MEMBER || k == NK_EXPR_STMT || k == NK_RETURN) {
    scanModifiedLocals(n.left, modFlags, maxSlot);
    return;
  }
  if (k == NK_TERNARY) {
    scanModifiedLocals(n.left, modFlags, maxSlot);
    scanModifiedLocals(n.right, modFlags, maxSlot);
    scanModifiedLocals(n.extra, modFlags, maxSlot);
    return;
  }
  if (k == NK_CALL) {
    let a: usize = n.firstChild;
    while (a != 0) {
      scanModifiedLocals(a, modFlags, maxSlot);
      a = changetype<AstNode>(a).next;
    }
    return;
  }
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      scanModifiedLocals(c, modFlags, maxSlot);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_IF) {
    scanModifiedLocals(n.left, modFlags, maxSlot);
    scanModifiedLocals(n.right, modFlags, maxSlot);
    scanModifiedLocals(n.extra, modFlags, maxSlot);
    return;
  }
  if (k == NK_WHILE) {
    scanModifiedLocals(n.left, modFlags, maxSlot);
    scanModifiedLocals(n.right, modFlags, maxSlot);
    return;
  }
  if (k == NK_FOR) {
    scanModifiedLocals(n.extra, modFlags, maxSlot);
    scanModifiedLocals(n.left, modFlags, maxSlot);
    scanModifiedLocals(n.firstChild, modFlags, maxSlot);
    scanModifiedLocals(n.right, modFlags, maxSlot);
  }
}

@unsafe
function emitConstI64(st: LowerState, val: i64, ty: i32): i32 {
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let id: i32 = ssaAddInst(f, st.curBlock, OP_CONST_I64, ty, -1, -1, -1, val, 0, true);
  return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
}

@unsafe
function emitConstF64(st: LowerState, fv: f64, ty: i32): i32 {
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  store<f64>(st.scratch8, fv);
  let bits: i64 = load<i64>(st.scratch8);
  let id: i32 = ssaAddInst(f, st.curBlock, OP_CONST_F64, ty, -1, -1, -1, bits, 0, true);
  return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
}

@unsafe
function ensureFloatVal(st: LowerState, valId: i32, srcTy: i32, dstTy: i32): i32 {
  if (isFloatTy(srcTy)) return valId;
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let id: i32 = ssaAddInst(f, st.curBlock, OP_ITOF, dstTy, valId, -1, -1, 0 as i64, srcTy, true);
  return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
}

@unsafe
function emitTypedLoad(st: LowerState, baseVal: i32, idxVal: i32, disp: i64, scale: i32, memTy: i32): i32 {
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let aux: i32 = (scale << 16) | (memTy & 65535);
  let id: i32 = ssaAddInst(f, st.curBlock, OP_LOAD, memTy, baseVal, idxVal, -1, disp, aux, true);
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, id));
  let reg: i32 = f.valAliasRegionPtr[baseVal];
  if (reg > 0) {
    inst.aliasRegion = reg;
    inst.flags = inst.flags | IF_NOALIAS | IF_NOTRAP;
  }
  return inst.dstVal;
}

@unsafe
function emitTypedStore(st: LowerState, baseVal: i32, idxVal: i32, valId: i32, disp: i64, scale: i32, memTy: i32): void {
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let aux: i32 = (scale << 16) | (memTy & 65535);
  let id: i32 = ssaAddInst(f, st.curBlock, OP_STORE, memTy, baseVal, idxVal, valId, disp, aux, false);
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, id));
  let reg: i32 = f.valAliasRegionPtr[baseVal];
  if (reg > 0) {
    inst.aliasRegion = reg;
    inst.flags = inst.flags | IF_NOALIAS | IF_NOTRAP;
  }
}

@unsafe
function mapCmpCc(op: i32): i32 {
  if (op == TK_EQEQ) return CC_EQ;
  if (op == TK_NEQ) return CC_NE;
  if (op == TK_LT) return CC_LT;
  if (op == TK_LTE) return CC_LE;
  if (op == TK_GT) return CC_GT;
  return CC_GE;
}

@unsafe
function lowerExpr(st: LowerState, exprPtr: usize): i32 {
  if (exprPtr == 0) return emitConstI64(st, 0 as i64, TY_I32);
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let node: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = node.kind;

  if (k == NK_BOOL) {
    return emitConstI64(st, (node.intVal != 0 ? 1 : 0) as i64, TY_BOOL);
  }
  if (k == NK_INT) {
    let maxU32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
    let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
    let v64: i64 = node.intVal as i64;
    if ((node.intVal64 as i32) == node.intVal) {
      if (
        node.resolvedType == TY_I64 ||
        node.resolvedType == TY_U64 ||
        node.resolvedType == TY_U32 ||
        node.resolvedType == TY_USIZE ||
        isPtrType(node.resolvedType) ||
        node.intVal64 > maxU32 ||
        node.intVal64 < minI32
      ) {
        v64 = node.intVal64;
      }
    }
    let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I32;
    return emitConstI64(st, v64, ty);
  }
  if (k == NK_FLOAT) {
    let ty: i32 = node.resolvedType == TY_F32 ? TY_F32 : TY_F64;
    return emitConstF64(st, node.floatVal, ty);
  }
  if (k == NK_STR) {
    let id: i32 = ssaAddInst(f, st.curBlock, OP_STR_ADDR, TY_USIZE, -1, -1, -1, node.namePtr as i64, node.nameLen, true);
    return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
  }
  if (k == NK_IDENT) {
    let idx: i32 = node.resolvedIdx;
    if (idx < 0) {
      let gIdx: i32 = -(idx + 1);
      let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I64;
      let id: i32 = ssaAddInst(f, st.curBlock, OP_LOAD_GLOBAL, ty, -1, -1, -1, 0 as i64, gIdx, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    if (st.hasLabels != 0 && idx < st.maxSlot) {
      let ty: i32 = node.resolvedType != 0 ? node.resolvedType : st.slotTypesPtr[idx];
      if (ty == 0) ty = TY_I64;
      let id: i32 = ssaAddInst(f, st.curBlock, OP_LOCAL_GET, ty, -1, -1, -1, 0 as i64, idx, true);
      let dst: i32 = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
      if (st.slotAliasPtr[idx] > 0) {
        f.valAliasRegionPtr[dst] = st.slotAliasPtr[idx];
        f.valFlagsPtr[dst] = f.valFlagsPtr[dst] | VF_NOALIAS;
      }
      return dst;
    }
    if (idx < st.maxSlot && st.envPtr[idx] >= 0) {
      return st.envPtr[idx];
    }
    let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I64;
    return emitConstI64(st, 0 as i64, ty);
  }
  if (k == NK_CAST) {
    let inner: i32 = lowerExpr(st, node.left);
    let srcTy: i32 = node.intVal;
    let dstTy: i32 = node.resolvedType;
    let srcIsF: bool = isFloatTy(srcTy);
    let dstIsF: bool = isFloatTy(dstTy);
    if (!srcIsF && dstIsF) {
      let id: i32 = ssaAddInst(f, st.curBlock, OP_ITOF, dstTy, inner, -1, -1, 0 as i64, srcTy, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    if (srcIsF && !dstIsF) {
      let id: i32 = ssaAddInst(f, st.curBlock, OP_FTOI, dstTy, inner, -1, -1, 0 as i64, dstTy, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    if (!srcIsF && !dstIsF && dstTy == TY_I64 && srcTy != TY_I64 && srcTy != TY_U64 && srcTy != TY_U32 && srcTy != TY_USIZE) {
      let id: i32 = ssaAddInst(f, st.curBlock, OP_SEXT, dstTy, inner, -1, -1, 0 as i64, srcTy, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    let id: i32 = ssaAddInst(f, st.curBlock, OP_COPY, dstTy, inner, -1, -1, 0 as i64, 0, true);
    let dst: i32 = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    f.valAliasRegionPtr[dst] = f.valAliasRegionPtr[inner];
    f.valFlagsPtr[dst] = f.valFlagsPtr[inner] & (VF_NOALIAS | VF_NOTRAP);
    return dst;
  }
  if (k == NK_UNARY) {
    let inner: i32 = lowerExpr(st, node.left);
    let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I64;
    if (node.op == TK_MINUS) {
      let op: i32 = isFloatTy(ty) ? OP_FNEG : OP_NEG;
      let id: i32 = ssaAddInst(f, st.curBlock, op, ty, inner, -1, -1, 0 as i64, 0, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    if (node.op == TK_BANG) {
      let id: i32 = ssaAddInst(f, st.curBlock, OP_LNOT, TY_BOOL, inner, -1, -1, 0 as i64, 0, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    if (node.op == TK_TILDE) {
      let id: i32 = ssaAddInst(f, st.curBlock, OP_NOT, ty, inner, -1, -1, 0 as i64, 0, true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }
    if (node.op == TK_STAR) {
      return emitTypedLoad(st, inner, -1, 0 as i64, 1, ty);
    }
    return inner;
  }
  if (k == NK_MEMBER) {
    let base: i32 = lowerExpr(st, node.left);
    let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I32;
    return emitTypedLoad(st, base, -1, node.resolvedIdx as i64, 1, ty);
  }
  if (k == NK_INDEX) {
    let base: i32 = lowerExpr(st, node.left);
    let idx: i32 = lowerExpr(st, node.right);
    let elemSize: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I32;
    return emitTypedLoad(st, base, idx, 0 as i64, elemSize, ty);
  }
  if (k == NK_BINARY) {
    let op: i32 = node.op;
    if (op == TK_ANDAND) {
      let lhs: i32 = lowerExpr(st, node.left);
      let rhsBlk: i32 = ssaAddBlock(f);
      let falseBlk: i32 = ssaAddBlock(f);
      let mergeBlk: i32 = ssaAddBlock(f);
      let resParam: i32 = ssaAddBlockParam(f, mergeBlk, TY_BOOL);
      ssaSetTermBr(f, st.curBlock, lhs, rhsBlk, 0, 0, falseBlk, 0, 0);

      st.curBlock = rhsBlk;
      let rhs: i32 = lowerExpr(st, node.right);
      let zero: i32 = emitConstI64(st, 0 as i64, TY_I32);
      let neqInst: i32 = ssaAddInst(f, st.curBlock, OP_CMP, TY_BOOL, rhs, zero, -1, 0 as i64, CC_NE, true);
      let rhsBool: i32 = changetype<SsaInst>(ssaInstPtr(f, neqInst)).dstVal;
      let ja0: i32 = ssaAllocJmpArgs(f, 1);
      f.jmpArgsPtr[ja0] = rhsBool;
      ssaSetTermJmp(f, st.curBlock, mergeBlk, ja0, 1);

      st.curBlock = falseBlk;
      let fVal: i32 = emitConstI64(st, 0 as i64, TY_BOOL);
      let ja1: i32 = ssaAllocJmpArgs(f, 1);
      f.jmpArgsPtr[ja1] = fVal;
      ssaSetTermJmp(f, st.curBlock, mergeBlk, ja1, 1);

      st.curBlock = mergeBlk;
      return resParam;
    }
    if (op == TK_OROR) {
      let lhs: i32 = lowerExpr(st, node.left);
      let trueBlk: i32 = ssaAddBlock(f);
      let rhsBlk: i32 = ssaAddBlock(f);
      let mergeBlk: i32 = ssaAddBlock(f);
      let resParam: i32 = ssaAddBlockParam(f, mergeBlk, TY_BOOL);
      ssaSetTermBr(f, st.curBlock, lhs, trueBlk, 0, 0, rhsBlk, 0, 0);

      st.curBlock = trueBlk;
      let tVal: i32 = emitConstI64(st, 1 as i64, TY_BOOL);
      let ja0: i32 = ssaAllocJmpArgs(f, 1);
      f.jmpArgsPtr[ja0] = tVal;
      ssaSetTermJmp(f, st.curBlock, mergeBlk, ja0, 1);

      st.curBlock = rhsBlk;
      let rhs: i32 = lowerExpr(st, node.right);
      let zero: i32 = emitConstI64(st, 0 as i64, TY_I32);
      let neqInst: i32 = ssaAddInst(f, st.curBlock, OP_CMP, TY_BOOL, rhs, zero, -1, 0 as i64, CC_NE, true);
      let rhsBool: i32 = changetype<SsaInst>(ssaInstPtr(f, neqInst)).dstVal;
      let ja1: i32 = ssaAllocJmpArgs(f, 1);
      f.jmpArgsPtr[ja1] = rhsBool;
      ssaSetTermJmp(f, st.curBlock, mergeBlk, ja1, 1);

      st.curBlock = mergeBlk;
      return resParam;
    }

    let lhs: i32 = lowerExpr(st, node.left);
    let rhs: i32 = lowerExpr(st, node.right);
    let lt: i32 = changetype<AstNode>(node.left).resolvedType;
    let rt: i32 = changetype<AstNode>(node.right).resolvedType;
    let isF: bool = isFloatTy(node.intVal);
    let resTy: i32 = node.resolvedType != 0 ? node.resolvedType : (isF ? TY_F64 : TY_I64);
    if (isF) {
      lhs = ensureFloatVal(st, lhs, lt, TY_F64);
      rhs = ensureFloatVal(st, rhs, rt, TY_F64);
      let fop: i32 = -1;
      if (op == TK_PLUS) fop = OP_FADD;
      else if (op == TK_MINUS) fop = OP_FSUB;
      else if (op == TK_STAR) fop = OP_FMUL;
      else if (op == TK_SLASH) fop = OP_FDIV;
      if (fop >= 0) {
        let id: i32 = ssaAddInst(f, st.curBlock, fop, resTy, lhs, rhs, -1, 0 as i64, 0, true);
        return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
      }
      let id: i32 = ssaAddInst(f, st.curBlock, OP_FCMP, TY_BOOL, lhs, rhs, -1, 0 as i64, mapCmpCc(op), true);
      return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    }

    let iop: i32 = -1;
    if (op == TK_PLUS) iop = OP_ADD;
    else if (op == TK_MINUS) iop = OP_SUB;
    else if (op == TK_STAR) iop = OP_MUL;
    else if (op == TK_SLASH) iop = OP_SDIV;
    else if (op == TK_PERCENT) iop = OP_SREM;
    else if (op == TK_AMP) iop = OP_AND;
    else if (op == TK_PIPE) iop = OP_OR;
    else if (op == TK_CARET) iop = OP_XOR;
    else if (op == TK_SHL) iop = OP_SHL;
    else if (op == TK_SHR) iop = OP_ASHR;
    if (iop >= 0) {
      let id: i32 = ssaAddInst(f, st.curBlock, iop, resTy, lhs, rhs, -1, 0 as i64, 0, true);
      let dst: i32 = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
      // Preserve pointer alias region on ptr + offset
      if (iop == OP_ADD || iop == OP_SUB) {
        if ((isPtrType(lt) || lt == TY_USIZE || isPtrType(f.valTypePtr[lhs])) && f.valAliasRegionPtr[lhs] > 0) {
          f.valAliasRegionPtr[dst] = f.valAliasRegionPtr[lhs];
          f.valFlagsPtr[dst] = f.valFlagsPtr[lhs] & VF_NOALIAS;
        } else if (iop == OP_ADD && (isPtrType(rt) || rt == TY_USIZE || isPtrType(f.valTypePtr[rhs])) && f.valAliasRegionPtr[rhs] > 0) {
          f.valAliasRegionPtr[dst] = f.valAliasRegionPtr[rhs];
          f.valFlagsPtr[dst] = f.valFlagsPtr[rhs] & VF_NOALIAS;
        }
      }
      return dst;
    }

    let is64Cmp: i32 = (lt == TY_I64 || rt == TY_I64 || lt == TY_U64 || rt == TY_U64 || lt == TY_USIZE || rt == TY_USIZE || isPtrType(lt) || isPtrType(rt)) ? 1 : 0;
    let id: i32 = ssaAddInst(f, st.curBlock, OP_CMP, TY_BOOL, lhs, rhs, -1, is64Cmp as i64, mapCmpCc(op), true);
    return changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
  }
  if (k == NK_TERNARY) {
    let cond: i32 = lowerExpr(st, node.left);
    let tBlk: i32 = ssaAddBlock(f);
    let eBlk: i32 = ssaAddBlock(f);
    let mBlk: i32 = ssaAddBlock(f);
    let resTy: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I64;
    let resParam: i32 = ssaAddBlockParam(f, mBlk, resTy);
    ssaSetTermBr(f, st.curBlock, cond, tBlk, 0, 0, eBlk, 0, 0);

    st.curBlock = tBlk;
    let tVal: i32 = lowerExpr(st, node.right);
    let ja0: i32 = ssaAllocJmpArgs(f, 1);
    f.jmpArgsPtr[ja0] = tVal;
    ssaSetTermJmp(f, st.curBlock, mBlk, ja0, 1);

    st.curBlock = eBlk;
    let eVal: i32 = lowerExpr(st, node.extra);
    let ja1: i32 = ssaAllocJmpArgs(f, 1);
    f.jmpArgsPtr[ja1] = eVal;
    ssaSetTermJmp(f, st.curBlock, mBlk, ja1, 1);

    st.curBlock = mBlk;
    return resParam;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = changetype<AstNode>(node.left);
    if (lhs.kind == NK_IDENT) {
      let val: i32 = 0;
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        let curV: i32 = lowerExpr(st, node.left);
        let rhsV: i32 = lowerExpr(st, node.right);
        let lty: i32 = lhs.resolvedType != 0 ? lhs.resolvedType : TY_I64;
        if (isFloatTy(lty)) {
          let rty: i32 = changetype<AstNode>(node.right).resolvedType;
          rhsV = ensureFloatVal(st, rhsV, rty, TY_F64);
          let fop: i32 = node.op == TK_PLUSEQ ? OP_FADD : OP_FSUB;
          let id: i32 = ssaAddInst(f, st.curBlock, fop, lty, curV, rhsV, -1, 0 as i64, 0, true);
          val = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
        } else {
          let iop: i32 = node.op == TK_PLUSEQ ? OP_ADD : OP_SUB;
          let id: i32 = ssaAddInst(f, st.curBlock, iop, lty, curV, rhsV, -1, 0 as i64, 0, true);
          val = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
          if ((isPtrType(lty) || lty == TY_USIZE || isPtrType(f.valTypePtr[curV])) && f.valAliasRegionPtr[curV] > 0) {
            f.valAliasRegionPtr[val] = f.valAliasRegionPtr[curV];
            f.valFlagsPtr[val] = f.valFlagsPtr[curV] & VF_NOALIAS;
          }
        }
      } else {
        val = lowerExpr(st, node.right);
      }
      let idx: i32 = lhs.resolvedIdx;
      if (idx < 0) {
        let gIdx: i32 = -(idx + 1);
        ssaAddInst(f, st.curBlock, OP_STORE_GLOBAL, lhs.resolvedType, val, -1, -1, 0 as i64, gIdx, false);
      } else if (idx < st.maxSlot) {
        if (st.slotAliasPtr[idx] > 0 && f.valAliasRegionPtr[val] == 0) {
          f.valAliasRegionPtr[val] = st.slotAliasPtr[idx];
          f.valFlagsPtr[val] = f.valFlagsPtr[val] | VF_NOALIAS;
        }
        if (st.hasLabels != 0) {
          let lty: i32 = lhs.resolvedType != 0 ? lhs.resolvedType : st.slotTypesPtr[idx];
          if (lty == 0) lty = TY_I64;
          ssaAddInst(f, st.curBlock, OP_LOCAL_SET, lty, val, -1, -1, 0 as i64, idx, false);
        } else {
          st.envPtr[idx] = val;
        }
      }
      return val;
    }
    if (lhs.kind == NK_MEMBER) {
      let base: i32 = lowerExpr(st, lhs.left);
      let val: i32 = lowerExpr(st, node.right);
      let mty: i32 = lhs.resolvedType != 0 ? lhs.resolvedType : TY_I32;
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        let curV: i32 = emitTypedLoad(st, base, -1, lhs.resolvedIdx as i64, 1, mty);
        if (isFloatTy(mty)) {
          val = ensureFloatVal(st, val, changetype<AstNode>(node.right).resolvedType, TY_F64);
          let fop: i32 = node.op == TK_PLUSEQ ? OP_FADD : OP_FSUB;
          let id: i32 = ssaAddInst(f, st.curBlock, fop, mty, curV, val, -1, 0 as i64, 0, true);
          val = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
        } else {
          let iop: i32 = node.op == TK_PLUSEQ ? OP_ADD : OP_SUB;
          let id: i32 = ssaAddInst(f, st.curBlock, iop, mty, curV, val, -1, 0 as i64, 0, true);
          val = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
        }
      }
      emitTypedStore(st, base, -1, val, lhs.resolvedIdx as i64, 1, mty);
      return val;
    }
    if (lhs.kind == NK_INDEX) {
      let elemSize: i32 = lhs.resolvedIdx > 0 ? lhs.resolvedIdx : 4;
      let base: i32 = lowerExpr(st, lhs.left);
      let idx: i32 = lowerExpr(st, lhs.right);
      let val: i32 = lowerExpr(st, node.right);
      let mty: i32 = lhs.resolvedType != 0 ? lhs.resolvedType : TY_I32;
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        let curV: i32 = emitTypedLoad(st, base, idx, 0 as i64, elemSize, mty);
        if (isFloatTy(mty)) {
          val = ensureFloatVal(st, val, changetype<AstNode>(node.right).resolvedType, TY_F64);
          let fop: i32 = node.op == TK_PLUSEQ ? OP_FADD : OP_FSUB;
          let id: i32 = ssaAddInst(f, st.curBlock, fop, mty, curV, val, -1, 0 as i64, 0, true);
          val = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
        } else {
          let iop: i32 = node.op == TK_PLUSEQ ? OP_ADD : OP_SUB;
          let id: i32 = ssaAddInst(f, st.curBlock, iop, mty, curV, val, -1, 0 as i64, 0, true);
          val = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
        }
      }
      emitTypedStore(st, base, idx, val, 0 as i64, elemSize, mty);
      return val;
    }
    if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      let ptrV: i32 = lowerExpr(st, lhs.left);
      let val: i32 = lowerExpr(st, node.right);
      let mty: i32 = lhs.resolvedType != 0 ? lhs.resolvedType : TY_I32;
      emitTypedStore(st, ptrV, -1, val, 0 as i64, 1, mty);
      return val;
    }
    return emitConstI64(st, 0 as i64, TY_I32);
  }
  if (k == NK_CALL) {
    let cid: i32 = classifyBuiltinCall(node, 0 as ptr<u8>, -1);
    if (cid == -2) {
      // load<T>(ptr)
      let ptrV: i32 = lowerExpr(st, node.firstChild);
      let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I32;
      return emitTypedLoad(st, ptrV, -1, 0 as i64, 1, ty);
    }
    if (cid == -3) {
      // store<T>(ptr, val)
      let a0: usize = node.firstChild;
      let a1: usize = a0 != 0 ? changetype<AstNode>(a0).next : 0;
      let ptrV: i32 = lowerExpr(st, a0);
      let valV: i32 = lowerExpr(st, a1);
      let storeTy: i32 = node.extra != 0 ? changetype<AstNode>(node.extra).resolvedType : TY_I32;
      emitTypedStore(st, ptrV, -1, valV, 0 as i64, 1, storeTy);
      return valV;
    }
    if (cid == -4) {
      // changetype<T>(x)
      let inner: i32 = lowerExpr(st, node.firstChild);
      let dstTy: i32 = node.resolvedType != 0 ? node.resolvedType : TY_USIZE;
      let id: i32 = ssaAddInst(f, st.curBlock, OP_COPY, dstTy, inner, -1, -1, 0 as i64, 0, true);
      let dst: i32 = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
      f.valAliasRegionPtr[dst] = f.valAliasRegionPtr[inner];
      f.valFlagsPtr[dst] = f.valFlagsPtr[inner] & (VF_NOALIAS | VF_NOTRAP);
      return dst;
    }
    // Regular call or supported host builtin
    let argc: i32 = 0;
    let ap: usize = node.firstChild;
    while (ap != 0) {
      argc += 1;
      ap = changetype<AstNode>(ap).next;
    }
    let tmpArgs: ptr<i32> = argc > 0 ? (alloc(argc * 4) as ptr<i32>) : (0 as ptr<i32>);
    let ai: i32 = 0;
    ap = node.firstChild;
    while (ap != 0) {
      tmpArgs[ai] = lowerExpr(st, ap);
      ai += 1;
      ap = changetype<AstNode>(ap).next;
    }
    let callArgStart: i32 = ssaAllocCallArgs(f, argc);
    for (let i: i32 = 0; i < argc; i++) {
      f.callArgsPtr[callArgStart + i] = tmpArgs[i];
    }
    let retTy: i32 = node.resolvedType;
    let hasDst: bool = retTy != TY_VOID;
    let id: i32 = ssaAddInst(f, st.curBlock, OP_CALL, retTy, callArgStart, argc, -1, 0 as i64, cid, true);
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, id));
    if (!hasDst) f.valTypePtr[inst.dstVal] = TY_I64;
    if (hasDst && node.left != 0) {
      let cal: AstNode = changetype<AstNode>(node.left);
      if (cal.kind == NK_IDENT && sliceEq(cal.namePtr, cal.nameLen, "alloc" as usize, 5)) {
        let dst: i32 = inst.dstVal;
        let reg: i32 = st.nextAllocRegion;
        st.nextAllocRegion += 1;
        f.valAliasRegionPtr[dst] = reg;
        f.valFlagsPtr[dst] = f.valFlagsPtr[dst] | VF_NOALIAS | VF_NOTRAP;
      }
    }
    return inst.dstVal;
  }

  return emitConstI64(st, 0 as i64, TY_I32);
}

@unsafe
function saveEnv(st: LowerState): ptr<i32> {
  let copy: ptr<i32> = alloc(st.maxSlot * 4) as ptr<i32>;
  for (let i: i32 = 0; i < st.maxSlot; i++) copy[i] = st.envPtr[i];
  return copy;
}

@unsafe
function restoreEnv(st: LowerState, saved: ptr<i32>): void {
  for (let i: i32 = 0; i < st.maxSlot; i++) st.envPtr[i] = saved[i];
}

@unsafe
function emitJumpWithEnv(st: LowerState, targetBlock: i32, slotsPtr: ptr<i32>, slotCount: i32): void {
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let ja: i32 = ssaAllocJmpArgs(f, slotCount);
  for (let i: i32 = 0; i < slotCount; i++) {
    let s: i32 = slotsPtr[i];
    let v: i32 = st.envPtr[s];
    if (v < 0) v = emitConstI64(st, 0 as i64, st.slotTypesPtr[s]);
    f.jmpArgsPtr[ja + i] = v;
  }
  ssaSetTermJmp(f, st.curBlock, targetBlock, ja, slotCount);
}

@unsafe
function precreateLabels(st: LowerState, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_LABEL) {
    let lid: i32 = n.resolvedIdx;
    if (lid >= 0 && lid <= st.maxLabelId && st.labelToBlockPtr[lid] < 0) {
      let bId: i32 = lid == 0 ? 0 : ssaAddBlock(f);
      st.labelToBlockPtr[lid] = bId;
      let p: usize = n.firstChild;
      while (p != 0) {
        let pn: AstNode = changetype<AstNode>(p);
        let pTy: i32 = pn.resolvedType != 0 ? pn.resolvedType : TY_I64;
        ssaAddBlockParam(f, bId, pTy);
        p = pn.next;
      }
    }
    return;
  }
  if (n.kind == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      precreateLabels(st, c);
      c = changetype<AstNode>(c).next;
    }
  }
}

@unsafe
function lowerStmt(st: LowerState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let f: SsaFunc = changetype<SsaFunc>(st.ssaPtr);
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = node.kind;
  if (st.terminated != 0 && k != NK_LABEL && k != NK_BLOCK) return;

  if (k == NK_BLOCK) {
    let cur: usize = node.firstChild;
    while (cur != 0) {
      let ck: i32 = changetype<AstNode>(cur).kind;
      // In label-based IR, NK_LABEL starts a new reachable block even after terminator
      if (st.terminated != 0 && ck != NK_LABEL) {
        cur = changetype<AstNode>(cur).next;
        continue;
      }
      lowerStmt(st, cur);
      cur = changetype<AstNode>(cur).next;
    }
    return;
  }

  if (k == NK_LET) {
    let s: i32 = node.resolvedIdx;
    if (st.hasLabels != 0) {
      if (s >= 0 && s < st.maxSlot) {
        let ty: i32 = node.resolvedType != 0 ? node.resolvedType : st.slotTypesPtr[s];
        if (ty == 0) ty = TY_I64;
        st.slotTypesPtr[s] = ty;
        let v: i32 = node.right != 0 ? lowerExpr(st, node.right) : emitConstI64(st, 0 as i64, ty);
        if (st.slotAliasPtr[s] > 0 && f.valAliasRegionPtr[v] == 0) {
          f.valAliasRegionPtr[v] = st.slotAliasPtr[s];
          f.valFlagsPtr[v] = f.valFlagsPtr[v] | VF_NOALIAS;
        }
        ssaAddInst(f, st.curBlock, OP_LOCAL_SET, ty, v, -1, -1, 0 as i64, s, false);
      } else if (node.right != 0) {
        lowerExpr(st, node.right);
      }
      return;
    }
    if (node.right != 0) {
      let v: i32 = lowerExpr(st, node.right);
      if (s >= 0 && s < st.maxSlot) {
        if (st.slotTypesPtr[s] == 0 && node.resolvedType != 0) st.slotTypesPtr[s] = node.resolvedType;
        if (st.slotAliasPtr[s] > 0 && f.valAliasRegionPtr[v] == 0) {
          f.valAliasRegionPtr[v] = st.slotAliasPtr[s];
          f.valFlagsPtr[v] = f.valFlagsPtr[v] | VF_NOALIAS;
        }
        st.envPtr[s] = v;
      }
    } else if (s >= 0 && s < st.maxSlot && st.envPtr[s] < 0) {
      let ty: i32 = node.resolvedType != 0 ? node.resolvedType : TY_I64;
      st.slotTypesPtr[s] = ty;
      st.envPtr[s] = emitConstI64(st, 0 as i64, ty);
    }
    return;
  }

  if (k == NK_EXPR_STMT) {
    if (node.left != 0) lowerExpr(st, node.left);
    return;
  }

  if (k == NK_RETURN) {
    let rv: i32 = -1;
    if (node.left != 0) rv = lowerExpr(st, node.left);
    else if (f.retType != TY_VOID) rv = emitConstI64(st, 0 as i64, f.retType);
    ssaSetTermRet(f, st.curBlock, rv);
    st.terminated = 1;
    return;
  }

  if (k == NK_LABEL) {
    let bId: i32 = st.labelToBlockPtr[node.resolvedIdx];
    if (st.terminated == 0 && st.curBlock != bId) {
      ssaSetTermJmp(f, st.curBlock, bId, 0, 0);
    }
    st.curBlock = bId;
    st.terminated = 0;
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let pi: i32 = 0;
    let p: usize = node.firstChild;
    while (p != 0) {
      let pn: AstNode = changetype<AstNode>(p);
      if (pn.resolvedIdx >= 0 && pn.resolvedIdx < st.maxSlot && pi < blk.paramCount) {
        let pVal: i32 = f.blockParamsPtr[blk.paramStart + pi];
        let pTy: i32 = pn.resolvedType != 0 ? pn.resolvedType : st.slotTypesPtr[pn.resolvedIdx];
        if (pTy == 0) pTy = TY_I64;
        st.slotTypesPtr[pn.resolvedIdx] = pTy;
        if (st.hasLabels != 0) {
          ssaAddInst(f, bId, OP_LOCAL_SET, pTy, pVal, -1, -1, 0 as i64, pn.resolvedIdx, false);
        } else {
          st.envPtr[pn.resolvedIdx] = pVal;
        }
      }
      pi += 1;
      p = pn.next;
    }
    return;
  }

  if (k == NK_JUMP) {
    if (node.left != 0) {
      let cond: i32 = lowerExpr(st, node.left);
      let tBlk: i32 = st.labelToBlockPtr[node.resolvedIdx];
      let eBlk: i32 = st.labelToBlockPtr[node.intVal];

      let tCnt: i32 = 0;
      let ta: usize = node.firstChild;
      while (ta != 0) { tCnt += 1; ta = changetype<AstNode>(ta).next; }
      let tStart: i32 = ssaAllocJmpArgs(f, tCnt);
      ta = node.firstChild;
      let ti: i32 = 0;
      while (ta != 0) {
        f.jmpArgsPtr[tStart + ti] = lowerExpr(st, ta);
        ti += 1;
        ta = changetype<AstNode>(ta).next;
      }

      let eCnt: i32 = 0;
      let ea: usize = node.right != 0 ? changetype<AstNode>(node.right).firstChild : 0;
      while (ea != 0) { eCnt += 1; ea = changetype<AstNode>(ea).next; }
      let eStart: i32 = ssaAllocJmpArgs(f, eCnt);
      ea = node.right != 0 ? changetype<AstNode>(node.right).firstChild : 0;
      let ei: i32 = 0;
      while (ea != 0) {
        f.jmpArgsPtr[eStart + ei] = lowerExpr(st, ea);
        ei += 1;
        ea = changetype<AstNode>(ea).next;
      }

      ssaSetTermBr(f, st.curBlock, cond, tBlk, tStart, tCnt, eBlk, eStart, eCnt);
    } else {
      let tBlk: i32 = st.labelToBlockPtr[node.resolvedIdx];
      let tCnt: i32 = 0;
      let ta: usize = node.firstChild;
      while (ta != 0) { tCnt += 1; ta = changetype<AstNode>(ta).next; }
      let tStart: i32 = ssaAllocJmpArgs(f, tCnt);
      ta = node.firstChild;
      let ti: i32 = 0;
      while (ta != 0) {
        f.jmpArgsPtr[tStart + ti] = lowerExpr(st, ta);
        ti += 1;
        ta = changetype<AstNode>(ta).next;
      }
      ssaSetTermJmp(f, st.curBlock, tBlk, tStart, tCnt);
    }
    st.terminated = 1;
    return;
  }

  if (k == NK_BREAK) {
    emitJumpWithEnv(st, st.loopBreakBlock, st.loopModPtr, st.loopModCount);
    st.terminated = 1;
    return;
  }

  if (k == NK_CONTINUE) {
    emitJumpWithEnv(st, st.loopContBlock, st.loopModPtr, st.loopModCount);
    st.terminated = 1;
    return;
  }

  if (k == NK_IF) {
    let cond: i32 = lowerExpr(st, node.left);
    let savedEnv: ptr<i32> = saveEnv(st);
    let tBlk: i32 = ssaAddBlock(f);
    let eBlk: i32 = node.extra != 0 ? ssaAddBlock(f) : -1;
    let mBlk: i32 = ssaAddBlock(f);

    if (eBlk >= 0) {
      ssaSetTermBr(f, st.curBlock, cond, tBlk, 0, 0, eBlk, 0, 0);
    } else {
      ssaSetTermBr(f, st.curBlock, cond, tBlk, 0, 0, mBlk, 0, 0);
    }

    // Lower then branch
    st.curBlock = tBlk;
    st.terminated = 0;
    lowerStmt(st, node.right);
    let tFallBlock: i32 = st.curBlock;
    let tTerm: i32 = st.terminated;
    let tEnv: ptr<i32> = saveEnv(st);

    // Lower else branch
    let eFallBlock: i32 = -1;
    let eTerm: i32 = 0;
    let eEnv: ptr<i32> = savedEnv;
    if (eBlk >= 0) {
      restoreEnv(st, savedEnv);
      st.curBlock = eBlk;
      st.terminated = 0;
      lowerStmt(st, node.extra);
      eFallBlock = st.curBlock;
      eTerm = st.terminated;
      eEnv = saveEnv(st);
    }

    if (tTerm != 0 && eTerm != 0) {
      st.terminated = 1;
      return;
    }

    // Merge changed slots via block parameters on mBlk
    let modSlots: ptr<i32> = alloc(st.maxSlot * 4) as ptr<i32>;
    let modCnt: i32 = 0;
    if (st.hasLabels == 0) {
      for (let s: i32 = 0; s < st.maxSlot; s++) {
        let tv: i32 = tEnv[s];
        let ev: i32 = eEnv[s];
        if (tv != ev && (tv >= 0 || ev >= 0)) {
          modSlots[modCnt] = s;
          modCnt += 1;
        }
      }
    }

    // If else was absent, pre-branch block jumped directly to mBlk; populate its jmpArg1
    let mergeParams: ptr<i32> = alloc((modCnt > 0 ? modCnt : 1) * 4) as ptr<i32>;
    for (let i: i32 = 0; i < modCnt; i++) {
      let s: i32 = modSlots[i];
      let ty: i32 = st.slotTypesPtr[s] != 0 ? st.slotTypesPtr[s] : TY_I64;
      mergeParams[i] = ssaAddBlockParam(f, mBlk, ty);
    }

    if (tTerm == 0) {
      let ja: i32 = ssaAllocJmpArgs(f, modCnt);
      for (let i: i32 = 0; i < modCnt; i++) {
        let s: i32 = modSlots[i];
        let v: i32 = tEnv[s];
        if (v < 0) {
          st.curBlock = tFallBlock;
          v = emitConstI64(st, 0 as i64, st.slotTypesPtr[s]);
        }
        f.jmpArgsPtr[ja + i] = v;
      }
      ssaSetTermJmp(f, tFallBlock, mBlk, ja, modCnt);
    }

    if (eBlk >= 0) {
      if (eTerm == 0) {
        let ja: i32 = ssaAllocJmpArgs(f, modCnt);
        for (let i: i32 = 0; i < modCnt; i++) {
          let s: i32 = modSlots[i];
          let v: i32 = eEnv[s];
          if (v < 0) {
            st.curBlock = eFallBlock;
            v = emitConstI64(st, 0 as i64, st.slotTypesPtr[s]);
          }
          f.jmpArgsPtr[ja + i] = v;
        }
        ssaSetTermJmp(f, eFallBlock, mBlk, ja, modCnt);
      }
    } else if (modCnt > 0) {
      // Find the branch block that jumped to mBlk (search pre-if block — Wait: we can patch its jmpArg1 directly!)
      // Find block whose succ1 == mBlk and termOp == TERM_BR
      for (let bi: i32 = 0; bi < f.blockCount; bi++) {
        let b: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
        if (b.termOp == TERM_BR && b.succ1 == mBlk) {
          let ja: i32 = ssaAllocJmpArgs(f, modCnt);
          for (let i: i32 = 0; i < modCnt; i++) {
            let s: i32 = modSlots[i];
            let v: i32 = savedEnv[s];
            if (v < 0) {
              st.curBlock = bi;
              v = emitConstI64(st, 0 as i64, st.slotTypesPtr[s]);
            }
            f.jmpArgsPtr[ja + i] = v;
          }
          b.jmpArg1Start = ja;
          b.jmpArg1Count = modCnt;
          break;
        }
      }
    }

    restoreEnv(st, savedEnv);
    if (tTerm == 0 && eTerm != 0) {
      restoreEnv(st, tEnv);
    } else if (tTerm != 0 && eTerm == 0) {
      restoreEnv(st, eEnv);
    }
    for (let i: i32 = 0; i < modCnt; i++) {
      st.envPtr[modSlots[i]] = mergeParams[i];
    }
    st.curBlock = mBlk;
    st.terminated = 0;
    return;
  }

  if (k == NK_WHILE || k == NK_FOR) {
    let isFor: bool = k == NK_FOR;
    if (isFor && node.extra != 0) {
      lowerStmt(st, node.extra);
      if (st.terminated != 0) return;
    }

    let modFlags: ptr<i32> = alloc(st.maxSlot * 4) as ptr<i32>;
    for (let i: i32 = 0; i < st.maxSlot; i++) modFlags[i] = 0;
    scanModifiedLocals(node.left, modFlags, st.maxSlot);
    if (isFor) {
      scanModifiedLocals(node.firstChild, modFlags, st.maxSlot);
      scanModifiedLocals(node.right, modFlags, st.maxSlot);
    } else {
      scanModifiedLocals(node.right, modFlags, st.maxSlot);
    }

    let modSlots: ptr<i32> = alloc(st.maxSlot * 4) as ptr<i32>;
    let modCnt: i32 = 0;
    if (st.hasLabels == 0) {
      for (let s: i32 = 0; s < st.maxSlot; s++) {
        if (modFlags[s] != 0 && st.envPtr[s] >= 0) {
          modSlots[modCnt] = s;
          modCnt += 1;
        }
      }
    }

    let headerBlk: i32 = ssaAddBlock(f);
    let bodyBlk: i32 = ssaAddBlock(f);
    let stepBlk: i32 = isFor ? ssaAddBlock(f) : headerBlk;
    let exitBlk: i32 = ssaAddBlock(f);

    let headerParams: ptr<i32> = alloc((modCnt > 0 ? modCnt : 1) * 4) as ptr<i32>;
    let stepParams: ptr<i32> = isFor ? (alloc((modCnt > 0 ? modCnt : 1) * 4) as ptr<i32>) : headerParams;
    let exitParams: ptr<i32> = alloc((modCnt > 0 ? modCnt : 1) * 4) as ptr<i32>;
    for (let i: i32 = 0; i < modCnt; i++) {
      let s: i32 = modSlots[i];
      let ty: i32 = st.slotTypesPtr[s] != 0 ? st.slotTypesPtr[s] : TY_I64;
      headerParams[i] = ssaAddBlockParam(f, headerBlk, ty);
      if (isFor) stepParams[i] = ssaAddBlockParam(f, stepBlk, ty);
      exitParams[i] = ssaAddBlockParam(f, exitBlk, ty);
    }

    // Jump from preheader into headerBlk
    emitJumpWithEnv(st, headerBlk, modSlots, modCnt);

    // Header block
    st.curBlock = headerBlk;
    st.terminated = 0;
    for (let i: i32 = 0; i < modCnt; i++) {
      st.envPtr[modSlots[i]] = headerParams[i];
    }
    if (node.left != 0) {
      let cond: i32 = lowerExpr(st, node.left);
      let exitJa: i32 = ssaAllocJmpArgs(f, modCnt);
      for (let i: i32 = 0; i < modCnt; i++) f.jmpArgsPtr[exitJa + i] = st.envPtr[modSlots[i]];
      ssaSetTermBr(f, st.curBlock, cond, bodyBlk, 0, 0, exitBlk, exitJa, modCnt);
    } else {
      ssaSetTermJmp(f, st.curBlock, bodyBlk, 0, 0);
    }

    // Save outer loop state
    let savedBrk: i32 = st.loopBreakBlock;
    let savedCont: i32 = st.loopContBlock;
    let savedModPtr: ptr<i32> = st.loopModPtr;
    let savedModCnt: i32 = st.loopModCount;
    st.loopBreakBlock = exitBlk;
    st.loopContBlock = stepBlk;
    st.loopModPtr = modSlots;
    st.loopModCount = modCnt;

    // Body block
    st.curBlock = bodyBlk;
    st.terminated = 0;
    lowerStmt(st, isFor ? node.firstChild : node.right);
    if (st.terminated == 0) {
      emitJumpWithEnv(st, stepBlk, modSlots, modCnt);
    }

    // Step block (for NK_FOR)
    if (isFor) {
      st.curBlock = stepBlk;
      st.terminated = 0;
      for (let i: i32 = 0; i < modCnt; i++) {
        st.envPtr[modSlots[i]] = stepParams[i];
      }
      if (node.right != 0) lowerExpr(st, node.right);
      emitJumpWithEnv(st, headerBlk, modSlots, modCnt);
    }

    // Restore outer loop state and continue in exitBlk
    st.loopBreakBlock = savedBrk;
    st.loopContBlock = savedCont;
    st.loopModPtr = savedModPtr;
    st.loopModCount = savedModCnt;

    st.curBlock = exitBlk;
    st.terminated = 0;
    for (let i: i32 = 0; i < modCnt; i++) {
      st.envPtr[modSlots[i]] = exitParams[i];
    }
    return;
  }
}

@unsafe
export function ssaLowerAstFn(progPtr: usize, fnPtr: usize, fnIdx: i32): usize {
  let d: AstNode = changetype<AstNode>(fnPtr);
  if (d.kind != NK_FN || d.right == 0) return 0;

  let paramCount: i32 = 0;
  let p: usize = d.firstChild;
  while (p != 0) {
    paramCount += 1;
    p = changetype<AstNode>(p).next;
  }
  let maxSlot: i32 = d.intVal > paramCount ? d.intVal : paramCount;
  if (maxSlot < 16) maxSlot = 16;
  if (maxSlot > 512) return 0;

  let maxDeclIdx: i32 = -1;
  if (progPtr != 0) {
    let cur: usize = changetype<AstNode>(progPtr).firstChild;
    while (cur != 0) {
      let fd: AstNode = changetype<AstNode>(cur);
      if (fd.kind == NK_FN && (fd.op & 2) != 0 && fd.resolvedIdx > maxDeclIdx) {
        maxDeclIdx = fd.resolvedIdx;
      }
      cur = fd.next;
    }
  }
  let declFlags: ptr<u8> = 0 as ptr<u8>;
  if (maxDeclIdx >= 0) {
    declFlags = alloc(maxDeclIdx + 1) as ptr<u8>;
    for (let i: i32 = 0; i <= maxDeclIdx; i++) declFlags[i] = 0 as u8;
    let cur: usize = changetype<AstNode>(progPtr).firstChild;
    while (cur != 0) {
      let fd: AstNode = changetype<AstNode>(cur);
      if (fd.kind == NK_FN && (fd.op & 2) != 0 && fd.resolvedIdx >= 0 && fd.resolvedIdx <= maxDeclIdx) {
        declFlags[fd.resolvedIdx] = 1 as u8;
      }
      cur = fd.next;
    }
  }

  let maxLblBuf: ptr<i32> = alloc(4) as ptr<i32>;
  let hasLblBuf: ptr<i32> = alloc(4) as ptr<i32>;
  maxLblBuf[0] = 0;
  hasLblBuf[0] = 0;
  if (!checkAstSupported(d.right, maxLblBuf, hasLblBuf, 0, declFlags, maxDeclIdx)) return 0;

  let ssaPtr: usize = ssaFuncNew(fnIdx, paramCount, d.resolvedType);
  let f: SsaFunc = changetype<SsaFunc>(ssaPtr);
  let entryBlk: i32 = ssaAddBlock(f);

  let stPtr: usize = alloc(sizeof(LowerState));
  let st: LowerState = changetype<LowerState>(stPtr);
  st.progPtr = progPtr;
  st.ssaPtr = ssaPtr;
  st.fnIdx = fnIdx;
  st.maxSlot = maxSlot;
  st.curBlock = entryBlk;
  st.terminated = 0;
  st.envPtr = alloc(maxSlot * 4) as ptr<i32>;
  st.slotTypesPtr = alloc(maxSlot * 4) as ptr<i32>;
  st.slotAliasPtr = alloc(maxSlot * 4) as ptr<i32>;
  st.scratch8 = alloc(8);
  st.loopBreakBlock = -1;
  st.loopContBlock = -1;
  st.loopModPtr = 0 as ptr<i32>;
  st.loopModCount = 0;
  st.hasLabels = hasLblBuf[0];
  st.maxLabelId = maxLblBuf[0];
  st.nextAllocRegion = maxSlot + 100;

  for (let i: i32 = 0; i < maxSlot; i++) {
    st.envPtr[i] = -1;
    let ty: i32 = (d.extPtr != 0 && i < d.intVal) ? load<i32>(d.extPtr + ((i * 4) as usize)) : TY_I64;
    st.slotTypesPtr[i] = ty != 0 ? ty : TY_I64;
    let tier: i32 = ownershipGetLocalTier(fnIdx, i);
    st.slotAliasPtr[i] = (tier == MEM_TIER_STACK || tier == MEM_TIER_UNIQUE) ? (i + 1) : 0;
  }

  if (st.hasLabels != 0) {
    let lCap: i32 = st.maxLabelId + 1;
    st.labelToBlockPtr = alloc(lCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < lCap; i++) st.labelToBlockPtr[i] = -1;
    precreateLabels(st, d.right);
  }

  // Emit OP_PARAM instructions in entry block
  let pi: i32 = 0;
  p = d.firstChild;
  while (p != 0) {
    let pn: AstNode = changetype<AstNode>(p);
    let pTy: i32 = pn.resolvedType != 0 ? pn.resolvedType : TY_I64;
    let id: i32 = ssaAddInst(f, entryBlk, OP_PARAM, pTy, -1, -1, -1, 0 as i64, pi, true);
    let dstVal: i32 = changetype<SsaInst>(ssaInstPtr(f, id)).dstVal;
    let slot: i32 = pn.resolvedIdx >= 0 ? pn.resolvedIdx : pi;
    if (slot < maxSlot) {
      st.slotTypesPtr[slot] = pTy;
      if (st.slotAliasPtr[slot] > 0) {
        f.valAliasRegionPtr[dstVal] = st.slotAliasPtr[slot];
        f.valFlagsPtr[dstVal] = f.valFlagsPtr[dstVal] | VF_NOALIAS;
      }
      if (st.hasLabels != 0) {
        ssaAddInst(f, entryBlk, OP_LOCAL_SET, pTy, dstVal, -1, -1, 0 as i64, slot, false);
      } else {
        st.envPtr[slot] = dstVal;
      }
    }
    pi += 1;
    p = pn.next;
  }

  lowerStmt(st, d.right);

  // Ensure every open block has a terminator
  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    let b: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
    if (b.termOp == TERM_NONE) {
      st.curBlock = bi;
      let rv: i32 = d.resolvedType != TY_VOID ? emitConstI64(st, 0 as i64, d.resolvedType) : -1;
      ssaSetTermRet(f, bi, rv);
    }
  }

  if (st.hasLabels != 0) {
    ssaPromoteLocals(ssaPtr, maxSlot, st.slotTypesPtr, st.slotAliasPtr, st.scratch8);
  }

  ssaComputeRpoAndPreds(ssaPtr);
  ssaComputeDomTree(ssaPtr);
  ssaComputeLoops(ssaPtr);
  return ssaPtr;
}
