// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA MIR -> WGSL Compute Shader Emitter.
// Emits WebGPU compute shaders directly from CC_KERNEL MirFunc IR with
// @group(0) storage/uniform bindings, workgroup shared memory, subgroup ops,
// and true structured CFG reconstruction (nested if/else/loop/continuing).
// Fails loudly on unsupported types, ops, non-uniform barriers, or irreducible CFGs.
// Zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { diagError, diagFlushStructured } from "../diag";
import {
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_LOCAL_ID_X,
  BUILTIN_LOCAL_ID_Y,
  BUILTIN_LOCAL_ID_Z,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_NUM_WORKGROUPS_X,
  BUILTIN_NUM_WORKGROUPS_Y,
  BUILTIN_NUM_WORKGROUPS_Z,
  BUILTIN_SUBGROUP_ID,
  BUILTIN_SUBGROUP_INVOCATION_ID,
  BUILTIN_SUBGROUP_SIZE,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_WORKGROUP_ID_X,
  BUILTIN_WORKGROUP_ID_Y,
  BUILTIN_WORKGROUP_ID_Z,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
} from "../ir/types";
import { MirFunc, MirModule } from "../ir/mir";
import { mirAnalyzeFunc, mirBlockUniqueSuccs, mirDominates } from "../ir/mir-cfg";
import { mirAnalyzeUniformity, mirComputePostDoms } from "../passes/mir-opt/mir-uniformity";
import {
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
  CC_KERNEL,
  LINK_EXPORT,
  LINK_IMPORT,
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
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_NOP,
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
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VEC,
  MIR_TY_VOID,
  SG_BALLOT,
  SG_REDUCE_ADD_F32,
  SG_REDUCE_MAX_F32,
  SG_REDUCE_MIN_F32,
  SG_SHUFFLE_F32,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_I32,
  TY_MIR_U32,
  TY_MIR_VOID,
  instIsVolatile,
  mirOpName,
} from "../ir/mir-types";

function bitsToF64W(bits: i64): f64 {
  unsafe { let p = alloc(8) as i64*;
  p[0] = bits;
  return (p as f64*)[0]; }
}

function f64BitsToF32BitsW(bits: i64): u32 {
  let f: f32 = bitsToF64W(bits) as f32;
  unsafe { let p = alloc(4) as f32*;
  p[0] = f;
  return (p as u32*)[0]; }
}

export class GpuProgramInfo {
  kernelIds: i32*;
  kernelCount: i32;
  deviceIds: i32*;
  deviceCount: i32;
  sharedGlobalIds: i32*;
  sharedElemKind: i32*; // 0=i32, 1=u32, 2=f32
  sharedSizes: i32*;
  sharedIsAtomic: u8*;
  sharedCount: i32;
  sharedSlotByGlobal: i32*;
  maxWgF32: i32;

  constructor(mod: MirModule) {
    let fcap = (mod.fnCount + 1) as usize;
    let gcap = (mod.globalCount + 1) as usize;
    unsafe { this.kernelIds = alloc(fcap * 4) as i32*; }
    this.kernelCount = 0;
    unsafe { this.deviceIds = alloc(fcap * 4) as i32*; }
    this.deviceCount = 0;
    unsafe { this.sharedGlobalIds = alloc(gcap * 4) as i32*;
    this.sharedElemKind = alloc(gcap * 4) as i32*;
    this.sharedSizes = alloc(gcap * 4) as i32*;
    this.sharedIsAtomic = alloc(gcap) as u8*; }
    this.sharedCount = 0;
    unsafe { this.sharedSlotByGlobal = alloc(gcap * 4) as i32*; }
    for (let i = 0; i < mod.globalCount; i += 1) {
      unsafe { this.sharedSlotByGlobal[i] = -1;
      this.sharedIsAtomic[i] = 0 as u8; }
    }
    this.maxWgF32 = 256;
  }
}

function gpuElemKindOfPtr(mod: MirModule, ptrTy: i32, prefix: u8*): i32 {
  unsafe { if (ptrTy >= 0 && ptrTy < mod.tyCount && mod.tyKind[ptrTy] == MIR_TY_PTR) {
    let e = mod.tyElem[ptrTy];
    if (e >= 0 && e < mod.tyCount) {
      let ek = mod.tyKind[e];
      if (ek == MIR_TY_F32) return 2;
      if (ek == MIR_TY_INT && mod.tyBits[e] == 32 && mod.tyLenOrRank[e] == 0) return 1;
      if (ek == MIR_TY_INT && mod.tyBits[e] == 32) return 0;
    }
  } }
  failGpuEmit(prefix, "unsupported buffer element type (only f32/i32/u32 supported)" as u8*, 0 as u8*);
  return 0;
}

export function collectGpuProgram(mod: MirModule, prefix: u8*): GpuProgramInfo {
  let info = new GpuProgramInfo(mod);
  let firstExp = -1;
  let firstDef = -1;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    if (f.cc == CC_KERNEL) {
      unsafe { info.kernelIds[info.kernelCount] = i; }
      info.kernelCount += 1;
      let wx = f.wgSizeX if f.wgSizeX > 0 else 64;
      let wy = f.wgSizeY if f.wgSizeY > 0 else 1;
      let wz = f.wgSizeZ if f.wgSizeZ > 0 else 1;
      let tot = wx * wy * wz;
      if (tot > info.maxWgF32) info.maxWgF32 = tot;
    } else {
      if (firstExp < 0 && f.linkage == LINK_EXPORT) firstExp = i;
      if (firstDef < 0) firstDef = i;
    }
  }
  if (info.kernelCount == 0) {
    let fallback = firstExp if firstExp >= 0 else firstDef;
    if (fallback >= 0) {
      unsafe { info.kernelIds[0] = fallback; }
      info.kernelCount = 1;
      let ff = mod.getFunc(fallback);
      let wx = ff.wgSizeX if ff.wgSizeX > 0 else 64;
      let wy = ff.wgSizeY if ff.wgSizeY > 0 else 1;
      let wz = ff.wgSizeZ if ff.wgSizeZ > 0 else 1;
      let tot = wx * wy * wz;
      if (tot > info.maxWgF32) info.maxWgF32 = tot;
    }
  }

  // DFS post-order collection of reachable @device helper functions (callees before callers).
  unsafe { let state = alloc(((mod.fnCount + 1) as usize)) as u8*;
  for (let i = 0; i <= mod.fnCount; i += 1) state[i] = 0 as u8;
  let visitFn = (fi: i32, isRoot: bool): void => {
    unsafe { let f = mod.getFunc(fi);
    let cap = 64;
    let stFn = alloc((cap as usize) * 4) as i32*;
    let stBlk = alloc((cap as usize) * 4) as i32*;
    let stInst = alloc((cap as usize) * 4) as i32*;
    let sp = 1;
    stFn[0] = fi;
    stBlk[0] = 0;
    stInst[0] = f.blkFirstInst[0] if f.blkCount > 0 else -1;
    if (!isRoot) state[fi] = 1 as u8;
    while (sp > 0) {
      let top = sp - 1;
      let cfn = mod.getFunc(stFn[top]);
      let bi = stBlk[top];
      let ii = stInst[top];
      if (bi >= cfn.blkCount) {
        if (stFn[top] != fi || !isRoot) {
          state[stFn[top]] = 2 as u8;
          info.deviceIds[info.deviceCount] = stFn[top];
          info.deviceCount += 1;
        }
        sp -= 1;
        continue;
      }
      if (ii < 0) {
        let nb = bi + 1;
        stBlk[top] = nb;
        stInst[top] = cfn.blkFirstInst[nb] if nb < cfn.blkCount else -1;
        continue;
      }
      stInst[top] = cfn.instNext[ii];
      let op = cfn.instOp[ii] as i32;
      if (op == MIR_OP_CALL) {
        let calleeIdx = cfn.instExtra[ii];
        if (calleeIdx >= 0 && calleeIdx < mod.fnCount) {
          let cf = mod.getFunc(calleeIdx);
          if (cf.linkage != LINK_IMPORT && cf.wgSizeX == -1) {
            if (state[calleeIdx] == (1 as u8)) {
              failGpuEmit(prefix, "recursive @device helper call is not supported in GPU backend" as u8*, 0 as u8*);
            }
            if (state[calleeIdx] == (0 as u8)) {
              if (sp >= cap) {
                let nc = cap * 2;
                let nf = alloc((nc as usize) * 4) as i32*;
                let nb2 = alloc((nc as usize) * 4) as i32*;
                let ni2 = alloc((nc as usize) * 4) as i32*;
                for (let k = 0; k < sp; k += 1) { nf[k] = stFn[k]; nb2[k] = stBlk[k]; ni2[k] = stInst[k]; }
                stFn = nf; stBlk = nb2; stInst = ni2; cap = nc;
              }
              state[calleeIdx] = 1 as u8;
              stFn[sp] = calleeIdx;
              stBlk[sp] = 0;
              stInst[sp] = cf.blkFirstInst[0] if cf.blkCount > 0 else -1;
              sp += 1;
            }
          }
        }
      } else if (op == MIR_OP_GLOBAL_LOAD) {
        let gi = cfn.instExtra[ii];
        if (gi >= 0 && gi < mod.globalCount && (mod.globalAddrSpace[gi] as i32) == AS_WORKGROUP) {
          if (info.sharedSlotByGlobal[gi] < 0) {
            let slot = info.sharedCount;
            info.sharedSlotByGlobal[gi] = slot;
            info.sharedGlobalIds[slot] = gi;
            info.sharedElemKind[slot] = gpuElemKindOfPtr(mod, mod.globalTy[gi], prefix);
            let sz = mod.globalInitBits[gi] as i32;
            info.sharedSizes[slot] = sz if sz > 0 else 256;
            info.sharedIsAtomic[slot] = 0 as u8;
            info.sharedCount += 1;
          }
        }
      }
    } }
  };
  for (let ki = 0; ki < info.kernelCount; ki += 1) {
    visitFn(info.kernelIds[ki], true);
  } }

  // Mark any @shared globals accessed by atomic ops across kernels.
  for (let ki = 0; ki < info.kernelCount; ki += 1) {
    unsafe { let kf = mod.getFunc(info.kernelIds[ki]);
    let vc = kf.valCount + 1;
    let valShared = alloc((vc as usize) * 4) as i32*;
    let slotShared = alloc((vc as usize) * 4) as i32*;
    for (let v = 0; v < vc; v += 1) { valShared[v] = -1; slotShared[v] = -1; }
    for (let bi = 0; bi < kf.blkCount; bi += 1) {
      let ii = kf.blkFirstInst[bi];
      while (ii >= 0) {
        let op = kf.instOp[ii] as i32;
        let dst = kf.instDstVal[ii];
        let ast = kf.instArgStart[ii];
        let ac = kf.instArgCount[ii] as i32;
        if (op == MIR_OP_GLOBAL_LOAD && dst >= 0 && dst < kf.valCount) {
          let gi = kf.instExtra[ii];
          if (gi >= 0 && gi < mod.globalCount && info.sharedSlotByGlobal[gi] >= 0) {
            valShared[dst] = info.sharedSlotByGlobal[gi];
          }
        } else if (op == MIR_OP_STACK_STORE && ac >= 2) {
          let sl = kf.argPool[ast];
          let val = kf.argPool[ast + 1];
          if (sl >= 0 && sl < kf.valCount && val >= 0 && val < kf.valCount && valShared[val] >= 0) {
            slotShared[sl] = valShared[val];
          }
        } else if (op == MIR_OP_STACK_LOAD && ac >= 1 && dst >= 0 && dst < kf.valCount) {
          let sl = kf.argPool[ast];
          if (sl >= 0 && sl < kf.valCount && slotShared[sl] >= 0) valShared[dst] = slotShared[sl];
        } else if ((op == MIR_OP_INDEX_ADDR || op == MIR_OP_COPY) && ac >= 1 && dst >= 0 && dst < kf.valCount) {
          let src = kf.argPool[ast];
          if (src >= 0 && src < kf.valCount && valShared[src] >= 0) valShared[dst] = valShared[src];
        } else if ((op == MIR_OP_ATOMIC_RMW || op == MIR_OP_ATOMIC_CAS) && ac >= 1) {
          let p = kf.argPool[ast];
          if (p >= 0 && p < kf.valCount && valShared[p] >= 0) {
            info.sharedIsAtomic[valShared[p]] = 1 as u8;
          }
        }
        ii = kf.instNext[ii];
      }
    } }
  }
  return info;
}

export function isGpuDeviceFnIdx(mod: MirModule, idx: i32): bool {
  if (idx < 0 || idx >= mod.fnCount) return false;
  let f = mod.getFunc(idx);
  return f.linkage != LINK_IMPORT && f.wgSizeX == -1;
}

export function failGpuEmit(prefix: u8*, msg: u8*, detail: u8*): void {
  let b = new ByteBuffer(256);
  b.writeString(prefix);
  b.writeString(msg);
  if ((detail as usize) != 0) {
    b.writeString(detail);
  }
  b.writeByte(0);
  diagError(b.data as u8*);
  diagFlushStructured();
  exit(2);
}

// Shared GPU CFG structural analysis (used by both wgsl-mir.ms and spirv-mir.ms).
export class GpuCfgInfo {
  n: i32;
  reducible: bool;
  ipdom: i32*;
  isLoopHdr: u8*;
  loopMerge: i32*;
  loopContBlk: i32*;
  loopDepth: i32*;
  hasBarrierOrSg: u8*;

  constructor(n: i32) {
    this.n = n;
    this.reducible = true;
    let sz = (n + 1) as usize;
    unsafe { this.ipdom = alloc(sz * 4) as i32*;
    this.isLoopHdr = alloc(sz) as u8*;
    this.loopMerge = alloc(sz * 4) as i32*;
    this.loopContBlk = alloc(sz * 4) as i32*;
    this.loopDepth = alloc(sz * 4) as i32*;
    this.hasBarrierOrSg = alloc(sz) as u8*; }
    for (let i = 0; i <= n; i += 1) {
      unsafe { this.ipdom[i] = -1;
      this.isLoopHdr[i] = 0 as u8;
      this.loopMerge[i] = -1;
      this.loopContBlk[i] = -1;
      this.loopDepth[i] = 0;
      this.hasBarrierOrSg[i] = 0 as u8; }
    }
  }
}

export function analyzeGpuCfg(fn: MirFunc): GpuCfgInfo {
  let n = fn.blkCount;
  let info = new GpuCfgInfo(n);
  if (n <= 0) return info;

  mirAnalyzeFunc(fn);
  info.ipdom = mirComputePostDoms(fn);

  for (let bi = 0; bi < n; bi += 1) {
    unsafe { info.loopDepth[bi] = fn.blkLoopDepth[bi];
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (op == MIR_OP_BARRIER || op == MIR_OP_SUBGROUP_OP) {
        info.hasBarrierOrSg[bi] = 1 as u8;
        break;
      }
      ii = fn.instNext[ii];
    } }
  }

  // Exact reducibility test: in DFS from entry 0, every back-edge u -> v
  // (where v is currently on the DFS stack) must satisfy dom(v, u).
  unsafe { let color = alloc(((n + 1) as usize)) as u8*;
  for (let i = 0; i <= n; i += 1) color[i] = 0 as u8;
  let maxSucc = 2 + fn.switchCount;
  let succBuf = alloc((maxSucc as usize) * 4) as i32*;
  let stackCap = n * 2 + 8;
  let stBlk = alloc((stackCap as usize) * 4) as i32*;
  let stIdx = alloc((stackCap as usize) * 4) as i32*;
  let sp = 1;
  stBlk[0] = 0;
  stIdx[0] = 0;
  color[0] = 1 as u8;

  while (sp > 0) {
    let top = sp - 1;
    let u = stBlk[top];
    let si = stIdx[top];
    let sc = mirBlockUniqueSuccs(fn, u, succBuf);
    if (si >= sc) {
      color[u] = 2 as u8;
      sp -= 1;
      continue;
    }
    stIdx[top] = si + 1;
    let v = succBuf[si];
    if (v < 0 || v >= n) continue;
    if (color[v] == (1 as u8)) {
      if (!mirDominates(fn, v, u)) {
        info.reducible = false;
        return info;
      }
    } else if (color[v] == (0 as u8)) {
      if (sp >= stackCap) {
        let nc = stackCap * 2;
        let nb = alloc((nc as usize) * 4) as i32*;
        let ni = alloc((nc as usize) * 4) as i32*;
        for (let k = 0; k < sp; k += 1) { nb[k] = stBlk[k]; ni[k] = stIdx[k]; }
        stBlk = nb; stIdx = ni; stackCap = nc;
      }
      color[v] = 1 as u8;
      stBlk[sp] = v;
      stIdx[sp] = 0;
      sp += 1;
    }
  }

  // Natural loop headers, merge blocks, and pure latch (continue) blocks.
  let inLoop = alloc((n + 1) as usize) as u8*;
  let work = alloc(((n + 1) as usize) * 4) as i32*;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) {
    let h = fn.rpo[ri];
    let ps = fn.blkPredStart[h];
    let pc = fn.blkPredCount[h];
    let backCnt = 0;
    let singleBack = -1;
    for (let i = 0; i < n; i += 1) inLoop[i] = 0 as u8;
    let wp = 0;
    for (let pi = 0; pi < pc; pi += 1) {
      let u = fn.preds[ps + pi];
      if (u >= 0 && u < n && mirDominates(fn, h, u)) {
        backCnt += 1;
        singleBack = u;
        if (inLoop[u] == (0 as u8)) {
          inLoop[u] = 1 as u8;
          work[wp] = u;
          wp += 1;
        }
      }
    }
    if (backCnt == 0) continue;
    info.isLoopHdr[h] = 1 as u8;
    inLoop[h] = 1 as u8;
    while (wp > 0) {
      wp -= 1;
      let cur = work[wp];
      if (cur == h) continue;
      let cps = fn.blkPredStart[cur];
      let cpc = fn.blkPredCount[cur];
      for (let pi = 0; pi < cpc; pi += 1) {
        let p = fn.preds[cps + pi];
        if (p >= 0 && p < n && inLoop[p] == (0 as u8) && fn.rpoPos[p] >= 0) {
          inLoop[p] = 1 as u8;
          work[wp] = p;
          wp += 1;
        }
      }
    }

    // Determine loop exit/merge target.
    let exitCnt = 0;
    let firstExit = -1;
    let firstNonRet = -1;
    let bestNonRetRpo = 0x7fffffff;
    for (let bi = 0; bi < n; bi += 1) {
      if (inLoop[bi] == (0 as u8)) continue;
      let sc = mirBlockUniqueSuccs(fn, bi, succBuf);
      for (let si = 0; si < sc; si += 1) {
        let e = succBuf[si];
        if (e < 0 || e >= n || inLoop[e] != (0 as u8)) continue;
        if (e != firstExit) {
          if (firstExit < 0) firstExit = e;
          exitCnt += 1;
        }
        let et = fn.blkTermOp[e];
        if (et != TERM_RET && et != TERM_UNREACHABLE && fn.rpoPos[e] >= 0 && fn.rpoPos[e] < bestNonRetRpo) {
          bestNonRetRpo = fn.rpoPos[e];
          firstNonRet = e;
        }
      }
    }
    if (exitCnt == 1) {
      info.loopMerge[h] = firstExit;
    } else if (exitCnt > 1) {
      let pd = info.ipdom[h];
      if (pd >= 0 && pd < n && inLoop[pd] == (0 as u8)) {
        info.loopMerge[h] = pd;
      } else if (firstNonRet >= 0) {
        info.loopMerge[h] = firstNonRet;
      } else {
        info.loopMerge[h] = firstExit;
      }
    }

    // Detect single pure latch block (used for WGSL continuing{} / SPIR-V continue target).
    if (
      backCnt == 1 && singleBack >= 0 && singleBack != h &&
      fn.blkTermOp[singleBack] == TERM_JMP &&
      fn.blkSucc0[singleBack] == h &&
      info.hasBarrierOrSg[singleBack] == (0 as u8) &&
      fn.blkLoopDepth[singleBack] == fn.blkLoopDepth[h]
    ) {
      info.loopContBlk[h] = singleBack;
    }
  } }
  return info;
}

// Compute mask of f64 MIR_OP_CONST_FLOAT values that are only consumed by CAST_FPTRUNC -> f32
// (the frontend emits `0.0 as f32` as `const.float f64; cast fptrunc f32`).
export function computeGpuF64ConstOkMask(mod: MirModule, fn: MirFunc): u8* {
  let vc = fn.valCount;
  unsafe { let mask = alloc(((vc + 1) as usize)) as u8*;
  for (let v = 0; v <= vc; v += 1) mask[v] = 0 as u8;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let dst = fn.instDstVal[ii];
      if (op == MIR_OP_CONST_FLOAT && dst >= 0 && dst < vc && mod.tyKind[fn.instTy[ii]] == MIR_TY_F64) {
        mask[dst] = 1 as u8;
      }
      ii = fn.instNext[ii];
    }
  }
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let ex = fn.instExtra[ii];
      let ty = fn.instTy[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ast = fn.instArgStart[ii];
      let isOkFptrunc = op == MIR_OP_CAST && ex == CAST_FPTRUNC && ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F32;
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[ast + k];
        if (av >= 0 && av < vc && mask[av] == (1 as u8) && !isOkFptrunc) {
          mask[av] = 0 as u8;
        }
      }
      ii = fn.instNext[ii];
    }
    let cv = fn.blkCondVal[bi];
    if (cv >= 0 && cv < vc) mask[cv] = 0 as u8;
    let rv = fn.blkRetVal[bi];
    if (rv >= 0 && rv < vc) mask[rv] = 0 as u8;
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      let av = fn.argPool[fn.blkArg0Start[bi] + k];
      if (av >= 0 && av < vc) mask[av] = 0 as u8;
    }
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      let av = fn.argPool[fn.blkArg1Start[bi] + k];
      if (av >= 0 && av < vc) mask[av] = 0 as u8;
    }
  }
  return mask; }
}

export function validateGpuTypesAndOpsEx(
  mod: MirModule,
  fn: MirFunc,
  prefix: u8*,
  f64ConstOk: u8*,
  allowF64: bool,
  allowI64: bool
): void {
  let isDev = fn.wgSizeX == -1 && fn.cc != CC_KERNEL;
  // 1. Validate kernel / device helper parameter types (storage buffers & uniform scalars).
  for (let p = 0; p < fn.paramCount; p += 1) {
    unsafe { let pTy = fn.valTy[fn.paramValStart + p];
    if (pTy < 0 || pTy >= mod.tyCount) {
      failGpuEmit(prefix, "invalid kernel parameter type" as u8*, 0 as u8*);
    }
    let pk = mod.tyKind[pTy];
    if (pk == MIR_TY_PTR) {
      if (isDev) {
        failGpuEmit(prefix, "unsupported pointer parameter in non-inlined @device helper function" as u8*, 0 as u8*);
      }
      let eTy = mod.tyElem[pTy];
      if (eTy < 0 || eTy >= mod.tyCount) {
        failGpuEmit(prefix, "unsupported storage buffer element type" as u8*, 0 as u8*);
      }
      let ek = mod.tyKind[eTy];
      if (ek == MIR_TY_F64) {
        if (!allowF64) {
          failGpuEmit(prefix, "unsupported storage buffer element type 'f64' (only f32/i32/u32 supported)" as u8*, 0 as u8*);
        }
      } else if (ek == MIR_TY_INT && mod.tyBits[eTy] != 32 && !(allowI64 && mod.tyBits[eTy] == 64)) {
        failGpuEmit(prefix, "unsupported storage buffer integer width (only 32-bit i32/u32 supported)" as u8*, 0 as u8*);
      } else if (ek != MIR_TY_F32 && ek != MIR_TY_INT) {
        failGpuEmit(prefix, "unsupported storage buffer element type (only f32/i32/u32 supported)" as u8*, 0 as u8*);
      }
    } else if (pk == MIR_TY_F64) {
      if (!allowF64) {
        failGpuEmit(prefix, "unsupported kernel parameter type 'f64' (only bool/f32/i32/u32 supported)" as u8*, 0 as u8*);
      }
    } else if (pk == MIR_TY_INT && mod.tyBits[pTy] != 32 && !(allowI64 && mod.tyBits[pTy] == 64)) {
      failGpuEmit(prefix, "unsupported kernel parameter integer width (only 32-bit i32/u32 supported)" as u8*, 0 as u8*);
    } else if (pk != MIR_TY_BOOL && pk != MIR_TY_F32 && pk != MIR_TY_INT) {
      failGpuEmit(prefix, "unsupported kernel parameter type (only bool/f32/i32/u32 supported)" as u8*, 0 as u8*);
    } }
  }
  if (isDev && fn.retTy != TY_MIR_VOID && fn.retTy >= 0 && fn.retTy < mod.tyCount) {
    unsafe { let rk = mod.tyKind[fn.retTy];
    if (rk == MIR_TY_F64) {
      if (!allowF64) {
        failGpuEmit(prefix, "unsupported @device helper return type 'f64'" as u8*, 0 as u8*);
      }
    } else if (rk == MIR_TY_INT && mod.tyBits[fn.retTy] != 32 && !(allowI64 && mod.tyBits[fn.retTy] == 64)) {
      failGpuEmit(prefix, "unsupported @device helper return integer width (only 32-bit i32/u32 supported)" as u8*, 0 as u8*);
    } else if (rk != MIR_TY_VOID && rk != MIR_TY_BOOL && rk != MIR_TY_F32 && rk != MIR_TY_INT) {
      failGpuEmit(prefix, "unsupported @device helper return type (only void/bool/f32/i32/u32 supported)" as u8*, 0 as u8*);
    } }
  }

  // 2. Validate instruction result types (no silent f64/i64/sub-32-bit truncation).
  let vc = fn.valCount;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      if (op == MIR_OP_VEC_OP) {
        failGpuEmit(prefix, "unsupported MIR_OP_VEC_OP (vector SIMD ops are not supported on GPU backends)" as u8*, 0 as u8*);
      }
      if (op == MIR_OP_CALL) {
        let calleeIdx = fn.instExtra[ii];
        if (!isGpuDeviceFnIdx(mod, calleeIdx)) {
          failGpuEmit(prefix, "unsupported call to non-inlined function in GPU kernel" as u8*, 0 as u8*);
        }
      } else if (op == MIR_OP_CALL_INDIRECT) {
        failGpuEmit(prefix, "unsupported indirect call in GPU kernel" as u8*, 0 as u8*);
      }
      if (isDev && (op == MIR_OP_BARRIER || op == MIR_OP_SUBGROUP_OP)) {
        failGpuEmit(prefix, "barrier/subgroup op inside non-inlined @device helper is not supported" as u8*, 0 as u8*);
      }
      if (op == MIR_OP_ATOMIC_LOAD || op == MIR_OP_ATOMIC_STORE) {
        failGpuEmit(prefix, "unsupported atomic load/store operation in GPU backend" as u8*, 0 as u8*);
      }
      if (op == MIR_OP_ATOMIC_RMW || op == MIR_OP_ATOMIC_CAS) {
        if (ty < 0 || ty >= mod.tyCount) {
          failGpuEmit(prefix, "invalid atomic operand type in GPU backend" as u8*, 0 as u8*);
        }
        let ak = mod.tyKind[ty];
        if (ak == MIR_TY_F32 || ak == MIR_TY_F64) {
          failGpuEmit(prefix, "unsupported float atomic operation in GPU backend (only i32/u32 supported)" as u8*, 0 as u8*);
        } else if (ak != MIR_TY_INT || mod.tyBits[ty] != 32) {
          failGpuEmit(prefix, "unsupported atomic integer width in GPU backend (only 32-bit i32/u32 supported)" as u8*, 0 as u8*);
        }
      }
      if (op == MIR_OP_GLOBAL_LOAD) {
        let gi = fn.instExtra[ii];
        if (gi < 0 || gi >= mod.globalCount || (mod.globalAddrSpace[gi] as i32) != AS_WORKGROUP) {
          failGpuEmit(prefix, "unsupported global load in GPU kernel (only @shared workgroup globals supported)" as u8*, 0 as u8*);
        }
      }
      if (op == MIR_OP_FENCE) {
        failGpuEmit(prefix, "unsupported memory fence operation in GPU backend" as u8*, 0 as u8*);
      }
      if (op == MIR_OP_FIELD_ADDR) {
        failGpuEmit(prefix, "unsupported non-INDEX_ADDR pointer arithmetic (field.addr)" as u8*, 0 as u8*);
      }
      if (ty >= 0 && ty < mod.tyCount) {
        let tk = mod.tyKind[ty];
        if (tk == MIR_TY_F64) {
          let ok = allowF64 || (op == MIR_OP_CONST_FLOAT && dst >= 0 && dst < vc && f64ConstOk[dst] == (1 as u8));
          if (!ok) {
            failGpuEmit(prefix, "unsupported type 'f64' in GPU kernel (no silent truncation to f32)" as u8*, 0 as u8*);
          }
        } else if (tk == MIR_TY_INT && mod.tyBits[ty] != 32 && !(allowI64 && mod.tyBits[ty] == 64)) {
          failGpuEmit(prefix, "unsupported integer width in GPU kernel (only 32-bit i32/u32 supported)" as u8*, 0 as u8*);
        } else if (tk == MIR_TY_VEC) {
          failGpuEmit(prefix, "unsupported vector type in GPU kernel" as u8*, 0 as u8*);
        } else if (tk == MIR_TY_PTR && (op == MIR_OP_ADD || op == MIR_OP_SUB)) {
          failGpuEmit(prefix, "unsupported non-INDEX_ADDR pointer arithmetic in GPU kernel" as u8*, 0 as u8*);
        }
      }
      ii = fn.instNext[ii];
    } }
  }
}

export function validateGpuTypesAndOps(mod: MirModule, fn: MirFunc, prefix: u8*, f64ConstOk: u8*): void {
  validateGpuTypesAndOpsEx(mod, fn, prefix, f64ConstOk, false, false);
}

// Detect whether a kernel runs a subgroup collective/barrier inside a branch whose
// condition derives from a subgroup op result (proven subgroup-uniform by MIR uniformity,
// but rejected conservatively by Tint's WGSL subgroup_uniformity rule).
function gpuFuncNeedsSubgroupUnifDiag(fn: MirFunc, cfg: GpuCfgInfo): bool {
  let vc = fn.valCount;
  let n = fn.blkCount;
  if (n <= 0 || vc <= 0) return false;
  unsafe { let fromSg = alloc((vc + 1) as usize) as u8*;
  let slotSg = alloc((vc + 1) as usize) as u8*;
  let blkSgGuard = alloc((n + 1) as usize) as u8*;
  for (let i = 0; i <= vc; i += 1) { fromSg[i] = 0 as u8; slotSg[i] = 0 as u8; }
  for (let i = 0; i <= n; i += 1) blkSgGuard[i] = 0 as u8;

  let changed = true;
  let iters = 0;
  while (changed && iters < 8) {
    changed = false;
    iters += 1;
    for (let bi = 0; bi < n; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        let ac = fn.instArgCount[ii] as i32;
        let ast = fn.instArgStart[ii];
        if (op == MIR_OP_SUBGROUP_OP && dst >= 0 && dst < vc) {
          if (fromSg[dst] == (0 as u8)) { fromSg[dst] = 1 as u8; changed = true; }
        } else if (op == MIR_OP_STACK_STORE && ac >= 2) {
          let sl = fn.argPool[ast];
          let v = fn.argPool[ast + 1];
          if (sl >= 0 && sl < vc && v >= 0 && v < vc && fromSg[v] != (0 as u8) && slotSg[sl] == (0 as u8)) {
            slotSg[sl] = 1 as u8; changed = true;
          }
        } else if (op == MIR_OP_STACK_LOAD && ac >= 1 && dst >= 0 && dst < vc) {
          let sl = fn.argPool[ast];
          if (sl >= 0 && sl < vc && slotSg[sl] != (0 as u8) && fromSg[dst] == (0 as u8)) {
            fromSg[dst] = 1 as u8; changed = true;
          }
        } else if (dst >= 0 && dst < vc && fromSg[dst] == (0 as u8)) {
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[ast + k];
            if (av >= 0 && av < vc && fromSg[av] != (0 as u8)) {
              fromSg[dst] = 1 as u8; changed = true;
              break;
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }

  for (let bi = 0; bi < n; bi += 1) {
    if (fn.blkTermOp[bi] == TERM_BR) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc && fromSg[cv] != (0 as u8)) {
        let pd = cfg.ipdom[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        if (s0 >= 0 && s0 < n && s0 != pd) blkSgGuard[s0] = 1 as u8;
        if (s1 >= 0 && s1 < n && s1 != pd) blkSgGuard[s1] = 1 as u8;
      }
    }
  }
  changed = true;
  iters = 0;
  while (changed && iters < n) {
    changed = false;
    iters += 1;
    for (let bi = 0; bi < n; bi += 1) {
      if (blkSgGuard[bi] == (0 as u8)) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_SUBGROUP_OP) return true;
        ii = fn.instNext[ii];
      }
      let pd = cfg.ipdom[bi];
      let s0 = fn.blkSucc0[bi];
      let s1 = fn.blkSucc1[bi];
      if (s0 >= 0 && s0 < n && s0 != pd && blkSgGuard[s0] == (0 as u8)) { blkSgGuard[s0] = 1 as u8; changed = true; }
      if (fn.blkTermOp[bi] == TERM_BR && s1 >= 0 && s1 < n && s1 != pd && blkSgGuard[s1] == (0 as u8)) { blkSgGuard[s1] = 1 as u8; changed = true; }
    }
  } }
  return false;
}

function wgslScalarType(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "i32" as u8*;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return "bool" as u8*;
  if (k == MIR_TY_F32) return "f32" as u8*;
  if (k == MIR_TY_F64) failGpuEmit("[wgsl-mir] " as u8*, "unsupported scalar type 'f64'" as u8*, 0 as u8*);
  if (k == MIR_TY_INT && mod.tyBits[ty] != 32) failGpuEmit("[wgsl-mir] " as u8*, "unsupported scalar integer width (only 32-bit supported)" as u8*, 0 as u8*);
  if (k == MIR_TY_INT && mod.tyLenOrRank[ty] == 0) return "u32" as u8*; }
  return "i32" as u8*;
}

function wgslZeroExpr(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "0i" as u8*;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return "false" as u8*;
  if (k == MIR_TY_F32) return "0.0f" as u8*;
  if (k == MIR_TY_F64) failGpuEmit("[wgsl-mir] " as u8*, "unsupported type 'f64'" as u8*, 0 as u8*);
  if (k == MIR_TY_INT && mod.tyBits[ty] != 32) failGpuEmit("[wgsl-mir] " as u8*, "unsupported integer width (only 32-bit supported)" as u8*, 0 as u8*);
  if (k == MIR_TY_INT && mod.tyLenOrRank[ty] == 0) return "0u" as u8*; }
  return "0i" as u8*;
}

function wgslBufElemType(mod: MirModule, ptrTy: i32): u8* {
  unsafe { if (ptrTy >= 0 && ptrTy < mod.tyCount && mod.tyKind[ptrTy] == MIR_TY_PTR) {
    let e = mod.tyElem[ptrTy];
    if (e >= 0 && e < mod.tyCount) {
      let ek = mod.tyKind[e];
      if (ek == MIR_TY_F32) return "f32" as u8*;
      if (ek == MIR_TY_INT && mod.tyBits[e] == 32 && mod.tyLenOrRank[e] == 0) return "u32" as u8*;
      if (ek == MIR_TY_INT && mod.tyBits[e] == 32) return "i32" as u8*;
    }
  } }
  failGpuEmit("[wgsl-mir] " as u8*, "unsupported storage buffer element type (only f32/i32/u32 supported)" as u8*, 0 as u8*);
  return "i32" as u8*;
}

function wgslIsUnsigned(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_INT && mod.tyLenOrRank[ty] == 0; }
}

const WGSL_SHARED_BUF_BASE: i32 = 100000;

class WgslMirWriter {
  out: ByteBuffer;
  mod: MirModule;
  prog: GpuProgramInfo;
  fn: MirFunc;
  cfg: GpuCfgInfo;
  f64ConstOk: u8*;
  kOrdinal: i32;
  multiKernel: bool;
  isDeviceFn: bool;
  bufIdxByParam: i32*;
  bufIsAtomic: u8*;
  uniformIdxByParam: i32*;
  ptrBufMap: i32*;
  ptrIdxMap: i32*;
  slotBufMap: i32*;
  slotPromoted: i32*;
  indent: i32;
  depth: i32;
  emittedBlocks: i32*;

  constructor(
    out: ByteBuffer,
    mod: MirModule,
    prog: GpuProgramInfo,
    fn: MirFunc,
    cfg: GpuCfgInfo,
    f64ConstOk: u8*,
    kOrdinal: i32,
    multiKernel: bool,
    isDeviceFn: bool
  ) {
    this.out = out;
    this.mod = mod;
    this.prog = prog;
    this.fn = fn;
    this.cfg = cfg;
    this.f64ConstOk = f64ConstOk;
    this.kOrdinal = kOrdinal;
    this.multiKernel = multiKernel;
    this.isDeviceFn = isDeviceFn;
    let pc = fn.paramCount + 1;
    let vc = fn.valCount + 1;
    unsafe { this.bufIdxByParam = alloc((pc as usize) * 4) as i32*;
    this.bufIsAtomic = alloc(pc as usize) as u8*;
    this.uniformIdxByParam = alloc((pc as usize) * 4) as i32*; }
    for (let i = 0; i < pc; i += 1) {
      unsafe { this.bufIdxByParam[i] = -1;
      this.bufIsAtomic[i] = 0 as u8;
      this.uniformIdxByParam[i] = -1; }
    }
    unsafe { this.ptrBufMap = alloc((vc as usize) * 4) as i32*;
    this.ptrIdxMap = alloc((vc as usize) * 4) as i32*;
    this.slotBufMap = alloc((vc as usize) * 4) as i32*;
    this.slotPromoted = alloc((vc as usize) * 4) as i32*; }
    for (let i = 0; i < vc; i += 1) {
      unsafe { this.ptrBufMap[i] = -1;
      this.ptrIdxMap[i] = -1;
      this.slotBufMap[i] = -1;
      this.slotPromoted[i] = 0; }
    }
    this.indent = 0;
    this.depth = 0;
    unsafe { this.emittedBlocks = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= fn.blkCount; i += 1) this.emittedBlocks[i] = 0; }
  }

  private wBufName(bIdx: i32): void {
    if (bIdx >= WGSL_SHARED_BUF_BASE) {
      let slot = bIdx - WGSL_SHARED_BUF_BASE;
      this.w("_wg_g" as u8*);
      unsafe { this.wi(this.prog.sharedGlobalIds[slot]); }
      return;
    }
    if (this.multiKernel) {
      this.w("_k" as u8*); this.wi(this.kOrdinal);
    }
    this.w("_buf_" as u8*); this.wi(bIdx);
  }

  private wParamsName(): void {
    if (this.multiKernel) {
      this.w("_k" as u8*); this.wi(this.kOrdinal);
    }
    this.w("_params" as u8*);
  }

  private isBufAtomic(bIdx: i32): bool {
    if (bIdx >= WGSL_SHARED_BUF_BASE) {
      let slot = bIdx - WGSL_SHARED_BUF_BASE;
      unsafe { return this.prog.sharedIsAtomic[slot] != (0 as u8); }
    }
    if (bIdx >= 0 && bIdx <= this.fn.paramCount) {
      unsafe { return this.bufIsAtomic[bIdx] != (0 as u8); }
    }
    return false;
  }

  private bufElemIsUnsigned(bIdx: i32): bool {
    if (bIdx >= WGSL_SHARED_BUF_BASE) {
      unsafe { return this.prog.sharedElemKind[bIdx - WGSL_SHARED_BUF_BASE] == 1; }
    }
    for (let p = 0; p < this.fn.paramCount; p += 1) {
      unsafe { if (this.bufIdxByParam[p] == bIdx) {
        let pTy = this.fn.valTy[this.fn.paramValStart + p];
        if (pTy >= 0 && pTy < this.mod.tyCount && this.mod.tyKind[pTy] == MIR_TY_PTR) {
          return wgslIsUnsigned(this.mod, this.mod.tyElem[pTy]);
        }
      } }
    }
    return false;
  }

  w(s: u8*): void { this.out.writeString(s); }
  wb(c: i32): void { this.out.writeByte(c as u8); }
  wi(v: i32): void { this.out.writeDecimalI32(v); }
  ind(): void {
    for (let i = 0; i < this.indent; i += 1) {
      this.w("  " as u8*);
    }
  }
  wHexU32(v: u32): void {
    this.w("0x" as u8*);
    let hex = "0123456789abcdef" as u8*;
    for (let s = 28; s >= 0; s -= 4) {
      unsafe { this.wb(hex[((v >> (s as u32)) & (15 as u32)) as i32] as i32); }
    }
    this.wb('u');
  }
  wVal(v: i32): void {
    this.w("_v" as u8*);
    this.wi(v);
  }
  wSlot(v: i32): void {
    this.w("_s" as u8*);
    this.wi(v);
  }
  wCast(srcV: i32, srcTy: i32, dstTy: i32): void {
    let mod = this.mod;
    unsafe { let dk = mod.tyKind[dstTy];
    let sk = mod.tyKind[srcTy];
    if (dk == sk && (dk != MIR_TY_INT || mod.tyLenOrRank[dstTy] == mod.tyLenOrRank[srcTy])) {
      this.wVal(srcV);
      return;
    }
    if (dk == MIR_TY_BOOL) {
      if (sk == MIR_TY_BOOL) this.wVal(srcV);
      else if (sk == MIR_TY_F32 || sk == MIR_TY_F64) {
        this.w("(" as u8*); this.wVal(srcV); this.w(" != 0.0f)" as u8*);
      } else {
        this.w("(" as u8*); this.wVal(srcV); this.w(" != " as u8*);
        this.w("0u)" as u8* if wgslIsUnsigned(mod, srcTy) else "0i)" as u8*);
      }
      return;
    } }
    this.w(wgslScalarType(mod, dstTy));
    this.w("(" as u8*);
    this.wVal(srcV);
    this.w(")" as u8*);
  }

  private emitEdgeCopies(targetBlk: i32, argStart: i32, argCount: i32): void {
    let fn = this.fn;
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    unsafe { let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    if (n == 1) {
      this.ind();
      this.wVal(fn.argPool[pStart]);
      this.w(" = " as u8*);
      this.wVal(fn.argPool[argStart]);
      this.w(";\n" as u8*);
      return;
    }
    this.ind(); this.w("{\n" as u8*);
    this.indent += 1;
    for (let i = 0; i < n; i += 1) {
      let src = fn.argPool[argStart + i];
      let dst = fn.argPool[pStart + i];
      this.ind();
      this.w("let _pc_" as u8*); this.wi(i); this.w(": " as u8*);
      this.w(wgslScalarType(this.mod, fn.valTy[dst]));
      this.w(" = " as u8*); this.wVal(src); this.w(";\n" as u8*);
    }
    for (let i = 0; i < n; i += 1) {
      let dst = fn.argPool[pStart + i];
      this.ind();
      this.wVal(dst); this.w(" = _pc_" as u8*); this.wi(i); this.w(";\n" as u8*);
    }
    this.indent -= 1;
    this.ind(); this.w("}\n" as u8*); }
  }

  private emitInst(ii: i32): void {
    let mod = this.mod;
    let fn = this.fn;
    unsafe { let op = fn.instOp[ii] as i32;
    let ty = fn.instTy[ii];
    let dst = fn.instDstVal[ii];
    let ex = fn.instExtra[ii];
    let imm = fn.instImm64[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ast = fn.instArgStart[ii];
    let hasDst = dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID;

    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_STACK_SLOT: {
        return;
      }
      case MIR_OP_STACK_LOAD: {
        let sl = fn.argPool[ast];
        if (hasDst && sl >= 0 && sl < fn.valCount) {
          if (this.slotBufMap[sl] >= 0) {
            this.ptrBufMap[dst] = this.slotBufMap[sl];
            this.ptrIdxMap[dst] = -1;
          } else if (this.slotPromoted[sl] == 1) {
            this.ind(); this.wVal(dst); this.w(" = " as u8*); this.wSlot(sl); this.w(";\n" as u8*);
          } else {
            failGpuEmit("[wgsl-mir] " as u8*, "unsupported non-promoted stack.load in GPU kernel" as u8*, 0 as u8*);
          }
        }
        return;
      }
      case MIR_OP_STACK_STORE: {
        let sl = fn.argPool[ast];
        let val = fn.argPool[ast + 1];
        if (sl >= 0 && sl < fn.valCount) {
          if (val >= 0 && val < fn.valCount && this.ptrBufMap[val] >= 0 && this.ptrIdxMap[val] < 0) {
            this.slotBufMap[sl] = this.ptrBufMap[val];
          } else if (this.slotPromoted[sl] == 1) {
            this.ind(); this.wSlot(sl); this.w(" = " as u8*); this.wVal(val); this.w(";\n" as u8*);
          } else {
            failGpuEmit("[wgsl-mir] " as u8*, "unsupported non-promoted stack.store in GPU kernel" as u8*, 0 as u8*);
          }
        }
        return;
      }
      case MIR_OP_CONST_INT: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (wgslIsUnsigned(mod, ty)) {
          let uv = imm as i32;
          this.wHexU32(uv as u32);
        } else {
          let iv = imm as i32;
          if (iv == -2147483648) this.w("(-2147483647i - 1i)" as u8*);
          else { this.wi(iv); this.wb('i'); }
        }
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CONST_FLOAT: {
        if (!hasDst) return;
        if (mod.tyKind[ty] == MIR_TY_F64) {
          if (this.f64ConstOk[dst] == (1 as u8)) return;
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported 'f64' float constant in GPU kernel" as u8*, 0 as u8*);
        }
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        let fb = f64BitsToF32BitsW(imm);
        if (fb == (0 as u32)) this.w("0.0f" as u8*);
        else {
          this.w("bitcast<f32>(" as u8*);
          this.wHexU32(fb);
          this.w(")" as u8*);
        }
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst);
        this.w(" = true;\n" as u8* if imm != (0 as i64) else " = false;\n" as u8*);
        return;
      }
      case MIR_OP_CONST_NULL: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = 0i;\n" as u8*);
        return;
      }
      case MIR_OP_COPY: {
        if (!hasDst || ac < 1) return;
        let srcV = fn.argPool[ast];
        if (mod.tyKind[ty] == MIR_TY_PTR) {
          if (srcV >= 0 && srcV < fn.valCount && this.ptrBufMap[srcV] >= 0) {
            this.ptrBufMap[dst] = this.ptrBufMap[srcV];
            this.ptrIdxMap[dst] = this.ptrIdxMap[srcV];
            return;
          }
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported pointer copy from unmapped base" as u8*, 0 as u8*);
        }
        this.ind(); this.wVal(dst); this.w(" = " as u8*); this.wVal(srcV); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT: {
        if (!hasDst || ac < 3) return;
        this.ind(); this.wVal(dst); this.w(" = select(" as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_INDEX_ADDR: {
        if (ac < 2 || dst < 0 || dst >= fn.valCount) {
          failGpuEmit("[wgsl-mir] " as u8*, "malformed index.addr in GPU kernel" as u8*, 0 as u8*);
          return;
        }
        let base = fn.argPool[ast];
        let idx = fn.argPool[ast + 1];
        if (base < 0 || base >= fn.valCount || this.ptrBufMap[base] < 0) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported non-INDEX_ADDR pointer arithmetic (unknown base buffer)" as u8*, 0 as u8*);
          return;
        }
        if (this.ptrIdxMap[base] >= 0) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported chained pointer arithmetic (base pointer already has index offset)" as u8*, 0 as u8*);
          return;
        }
        this.ptrBufMap[dst] = this.ptrBufMap[base];
        this.ptrIdxMap[dst] = idx;
        return;
      }
      case MIR_OP_GLOBAL_LOAD: {
        if (dst >= 0 && dst < fn.valCount) {
          let gi = ex;
          if (gi >= 0 && gi < mod.globalCount && this.prog.sharedSlotByGlobal[gi] >= 0) {
            this.ptrBufMap[dst] = WGSL_SHARED_BUF_BASE + this.prog.sharedSlotByGlobal[gi];
            this.ptrIdxMap[dst] = -1;
            return;
          }
        }
        failGpuEmit("[wgsl-mir] " as u8*, "unsupported global load in GPU kernel" as u8*, 0 as u8*);
        return;
      }
      case MIR_OP_LOAD:
      case MIR_OP_ND_LOAD: {
        if (!hasDst || ac < 1) return;
        let ptrV = fn.argPool[ast];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported pointer arithmetic or unmapped buffer pointer in load" as u8*, 0 as u8*);
          return;
        }
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (this.isBufAtomic(bIdx)) {
          let wantU = wgslIsUnsigned(mod, ty);
          let bufU = this.bufElemIsUnsigned(bIdx);
          if (wantU != bufU) this.w("u32(" as u8* if wantU else "i32(" as u8*);
          this.w("atomicLoad(&" as u8*); this.wBufName(bIdx); this.w("[" as u8*);
          if (iVal >= 0) this.wVal(iVal);
          else this.w("0" as u8*);
          this.w("])" as u8*);
          if (wantU != bufU) this.w(")" as u8*);
          this.w(";\n" as u8*);
        } else {
          this.wBufName(bIdx); this.w("[" as u8*);
          if (iVal >= 0) this.wVal(iVal);
          else this.w("0" as u8*);
          this.w("];\n" as u8*);
        }
        return;
      }
      case MIR_OP_STORE:
      case MIR_OP_ND_STORE: {
        if (ac < 2) return;
        let ptrV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported pointer arithmetic or unmapped buffer pointer in store" as u8*, 0 as u8*);
          return;
        }
        if (this.isBufAtomic(bIdx)) {
          let bufU = this.bufElemIsUnsigned(bIdx);
          let valU = wgslIsUnsigned(mod, fn.valTy[valV]);
          this.ind(); this.w("atomicStore(&" as u8*); this.wBufName(bIdx); this.w("[" as u8*);
          if (iVal >= 0) this.wVal(iVal);
          else this.w("0" as u8*);
          this.w("], " as u8*);
          if (bufU != valU) { this.w("u32(" as u8* if bufU else "i32(" as u8*); this.wVal(valV); this.w(")" as u8*); }
          else this.wVal(valV);
          this.w(");\n" as u8*);
        } else {
          this.ind(); this.wBufName(bIdx); this.w("[" as u8*);
          if (iVal >= 0) this.wVal(iVal);
          else this.w("0" as u8*);
          this.w("] = " as u8*); this.wVal(valV); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_ATOMIC_RMW: {
        if (ac < 2) return;
        let ptrV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported unmapped pointer in atomic op" as u8*, 0 as u8*);
          return;
        }
        let fnName = "atomicAdd(" as u8*;
        if (ex == BUILTIN_ATOMIC_SUB) fnName = "atomicSub(" as u8*;
        else if (ex == BUILTIN_ATOMIC_AND) fnName = "atomicAnd(" as u8*;
        else if (ex == BUILTIN_ATOMIC_OR) fnName = "atomicOr(" as u8*;
        else if (ex == BUILTIN_ATOMIC_XOR) fnName = "atomicXor(" as u8*;
        else if (ex == BUILTIN_ATOMIC_XCHG) fnName = "atomicExchange(" as u8*;
        else if (ex == BUILTIN_ATOMIC_MIN) fnName = "atomicMin(" as u8*;
        else if (ex == BUILTIN_ATOMIC_MAX) fnName = "atomicMax(" as u8*;
        else if (ex != BUILTIN_ATOMIC_ADD) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported atomic RMW operation in WGSL backend" as u8*, 0 as u8*);
        }
        let bufU = this.bufElemIsUnsigned(bIdx);
        let valU = wgslIsUnsigned(mod, fn.valTy[valV]);
        this.ind();
        if (hasDst) {
          this.wVal(dst); this.w(" = " as u8*);
          let dstU = wgslIsUnsigned(mod, ty);
          if (dstU != bufU) this.w("u32(" as u8* if dstU else "i32(" as u8*);
        }
        this.w(fnName); this.w("&" as u8*); this.wBufName(bIdx); this.w("[" as u8*);
        if (iVal >= 0) this.wVal(iVal);
        else this.w("0" as u8*);
        this.w("], " as u8*);
        if (bufU != valU) { this.w("u32(" as u8* if bufU else "i32(" as u8*); this.wVal(valV); this.w(")" as u8*); }
        else this.wVal(valV);
        this.w(")" as u8*);
        if (hasDst && wgslIsUnsigned(mod, ty) != bufU) this.w(")" as u8*);
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_ATOMIC_CAS: {
        if (ac < 3) return;
        let ptrV = fn.argPool[ast];
        let expV = fn.argPool[ast + 1];
        let desV = fn.argPool[ast + 2];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported unmapped pointer in atomicCAS" as u8*, 0 as u8*);
          return;
        }
        let bufU = this.bufElemIsUnsigned(bIdx);
        let expU = wgslIsUnsigned(mod, fn.valTy[expV]);
        let desU = wgslIsUnsigned(mod, fn.valTy[desV]);
        this.ind();
        if (hasDst) {
          this.wVal(dst); this.w(" = " as u8*);
          let dstU = wgslIsUnsigned(mod, ty);
          if (dstU != bufU) this.w("u32(" as u8* if dstU else "i32(" as u8*);
        }
        this.w("atomicCompareExchangeWeak(&" as u8*); this.wBufName(bIdx); this.w("[" as u8*);
        if (iVal >= 0) this.wVal(iVal);
        else this.w("0" as u8*);
        this.w("], " as u8*);
        if (bufU != expU) { this.w("u32(" as u8* if bufU else "i32(" as u8*); this.wVal(expV); this.w(")" as u8*); }
        else this.wVal(expV);
        this.w(", " as u8*);
        if (bufU != desU) { this.w("u32(" as u8* if bufU else "i32(" as u8*); this.wVal(desV); this.w(")" as u8*); }
        else this.wVal(desV);
        this.w(").old_value" as u8*);
        if (hasDst && wgslIsUnsigned(mod, ty) != bufU) this.w(")" as u8*);
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CALL: {
        let calleeIdx = ex;
        if (!isGpuDeviceFnIdx(mod, calleeIdx)) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported call to non-inlined function in GPU kernel" as u8*, 0 as u8*);
          return;
        }
        let cf = mod.getFunc(calleeIdx);
        this.ind();
        if (hasDst) { this.wVal(dst); this.w(" = " as u8*); }
        if (cf.nameLen > 0) this.out.writeBytes(cf.namePtr as u8*, cf.nameLen);
        else { this.w("_dev_" as u8*); this.wi(calleeIdx); }
        this.w("(" as u8*);
        for (let k = 0; k < ac; k += 1) {
          if (k > 0) this.w(", " as u8*);
          this.wVal(fn.argPool[ast + k]);
        }
        this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_ADD:
      case MIR_OP_SUB:
      case MIR_OP_MUL:
      case MIR_OP_SDIV:
      case MIR_OP_UDIV:
      case MIR_OP_SREM:
      case MIR_OP_UREM:
      case MIR_OP_AND:
      case MIR_OP_OR:
      case MIR_OP_XOR:
      case MIR_OP_SHL:
      case MIR_OP_ASHR:
      case MIR_OP_LSHR: {
        if (!hasDst || ac < 2) return;
        let a0 = fn.argPool[ast];
        let a1 = fn.argPool[ast + 1];
        let opStr = " + " as u8*;
        if (op == MIR_OP_SUB) opStr = " - " as u8*;
        else if (op == MIR_OP_MUL) opStr = " * " as u8*;
        else if (op == MIR_OP_SDIV || op == MIR_OP_UDIV) opStr = " / " as u8*;
        else if (op == MIR_OP_SREM || op == MIR_OP_UREM) opStr = " % " as u8*;
        else if (op == MIR_OP_AND) opStr = " & " as u8*;
        else if (op == MIR_OP_OR) opStr = " | " as u8*;
        else if (op == MIR_OP_XOR) opStr = " ^ " as u8*;
        else if (op == MIR_OP_SHL) opStr = " << " as u8*;
        else if (op == MIR_OP_ASHR || op == MIR_OP_LSHR) opStr = " >> " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (op == MIR_OP_SHL || op == MIR_OP_ASHR || op == MIR_OP_LSHR) {
          if (op == MIR_OP_LSHR && !wgslIsUnsigned(mod, ty)) {
            this.w("i32(u32(" as u8*); this.wVal(a0); this.w(") >> u32(" as u8*); this.wVal(a1); this.w("));\n" as u8*);
          } else {
            this.wVal(a0); this.w(opStr); this.w("u32(" as u8*); this.wVal(a1); this.w(");\n" as u8*);
          }
        } else if ((op == MIR_OP_UDIV || op == MIR_OP_UREM) && !wgslIsUnsigned(mod, ty)) {
          this.w("i32(u32(" as u8*); this.wVal(a0); this.w(")" as u8*);
          this.w(opStr); this.w("u32(" as u8*); this.wVal(a1); this.w("));\n" as u8*);
        } else {
          this.wVal(a0); this.w(opStr); this.wVal(a1); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV:
      case MIR_OP_FREM: {
        if (!hasDst || ac < 2) return;
        let opStr = " + " as u8*;
        if (op == MIR_OP_FSUB) opStr = " - " as u8*;
        else if (op == MIR_OP_FMUL) opStr = " * " as u8*;
        else if (op == MIR_OP_FDIV) opStr = " / " as u8*;
        else if (op == MIR_OP_FREM) opStr = " % " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        this.wVal(fn.argPool[ast]); this.w(opStr); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_FMA: {
        if (!hasDst || ac < 3) return;
        this.ind(); this.wVal(dst); this.w(" = fma(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_NEG:
      case MIR_OP_FNEG: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = -" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_BITNOT: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = ~" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_LNOT: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = !" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_ICMP: {
        if (!hasDst || ac < 2) return;
        let a0 = fn.argPool[ast];
        let a1 = fn.argPool[ast + 1];
        let isU = ex >= MIR_CC_ULT && ex <= MIR_CC_UGE;
        let cs = " == " as u8*;
        if (ex == MIR_CC_NE) cs = " != " as u8*;
        else if (ex == MIR_CC_SLT || ex == MIR_CC_ULT) cs = " < " as u8*;
        else if (ex == MIR_CC_SLE || ex == MIR_CC_ULE) cs = " <= " as u8*;
        else if (ex == MIR_CC_SGT || ex == MIR_CC_UGT) cs = " > " as u8*;
        else if (ex == MIR_CC_SGE || ex == MIR_CC_UGE) cs = " >= " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (isU && !wgslIsUnsigned(mod, fn.valTy[a0])) {
          this.w("u32(" as u8*); this.wVal(a0); this.w(")" as u8*);
          this.w(cs);
          this.w("u32(" as u8*); this.wVal(a1); this.w(");\n" as u8*);
        } else {
          this.wVal(a0); this.w(cs); this.wVal(a1); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_FCMP: {
        if (!hasDst || ac < 2) return;
        let cs = " == " as u8*;
        if (ex == MIR_CC_NE) cs = " != " as u8*;
        else if (ex == MIR_CC_SLT || ex == MIR_CC_ULT) cs = " < " as u8*;
        else if (ex == MIR_CC_SLE || ex == MIR_CC_ULE) cs = " <= " as u8*;
        else if (ex == MIR_CC_SGT || ex == MIR_CC_UGT) cs = " > " as u8*;
        else if (ex == MIR_CC_SGE || ex == MIR_CC_UGE) cs = " >= " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        this.wVal(fn.argPool[ast]); this.w(cs); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CAST: {
        if (!hasDst || ac < 1) return;
        let srcV = fn.argPool[ast];
        let srcTy = fn.valTy[srcV];
        if (ex == CAST_PTRTOINT || ex == CAST_INTTOPTR) {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported pointer cast in GPU kernel" as u8*, 0 as u8*);
          return;
        }
        if (ex == CAST_FPTRUNC && mod.tyKind[srcTy] == MIR_TY_F64 && mod.tyKind[ty] == MIR_TY_F32 && this.f64ConstOk[srcV] == (1 as u8)) {
          let defI = fn.valDefInst[srcV];
          let fb = f64BitsToF32BitsW(fn.instImm64[defI]);
          this.ind(); this.wVal(dst); this.w(" = " as u8*);
          if (fb == (0 as u32)) this.w("0.0f;\n" as u8*);
          else {
            this.w("bitcast<f32>(" as u8*);
            this.wHexU32(fb);
            this.w(");\n" as u8*);
          }
          return;
        }
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (ex == CAST_BITCAST) {
          this.w("bitcast<" as u8*); this.w(wgslScalarType(mod, ty)); this.w(">(" as u8*);
          this.wVal(srcV); this.w(");\n" as u8*);
        } else {
          let _keep = CAST_FPEXT + CAST_FPTOSI + CAST_FPTOUI + CAST_FPTRUNC + CAST_SEXT + CAST_SITOFP + CAST_TRUNC + CAST_UITOFP + CAST_ZEXT;
          if (_keep < 0) return;
          this.wCast(srcV, srcTy, ty);
          this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_BARRIER: {
        this.ind(); this.w("workgroupBarrier();\n" as u8*);
        return;
      }
      case MIR_OP_SUBGROUP_OP: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (ex == SG_REDUCE_ADD_F32 && ac >= 1) {
          this.w("subgroupAdd(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        } else if (ex == SG_REDUCE_MIN_F32 && ac >= 1) {
          this.w("subgroupMin(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        } else if (ex == SG_REDUCE_MAX_F32 && ac >= 1) {
          this.w("subgroupMax(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        } else if (ex == SG_SHUFFLE_F32 && ac >= 2) {
          let laneV = fn.argPool[ast + 1];
          let laneDef = fn.valDefInst[laneV] if (laneV >= 0 && laneV < fn.valCount) else -1;
          let isConstLane = false;
          let constLane = 0;
          if (laneDef >= 0 && (fn.instOp[laneDef] as i32) == MIR_OP_CONST_INT) {
            let lv64 = fn.instImm64[laneDef];
            if (lv64 >= (0 as i64) && lv64 < (32 as i64)) {
              isConstLane = true;
              constLane = lv64 as i32;
            }
          }
          if (isConstLane) {
            this.w("subgroupBroadcast(" as u8*); this.wVal(fn.argPool[ast]);
            this.w(", " as u8*); this.wi(constLane); this.w("u);\n" as u8*);
          } else {
            this.w("subgroupShuffle(" as u8*); this.wVal(fn.argPool[ast]);
            this.w(", u32(" as u8*); this.wVal(laneV); this.w("));\n" as u8*);
          }
        } else if (ex == SG_BALLOT && ac >= 1) {
          let p0 = fn.argPool[ast];
          this.w("i32(subgroupBallot(" as u8*);
          if (fn.valTy[p0] == TY_MIR_BOOL) this.wVal(p0);
          else { this.wVal(p0); this.w(" != 0i" as u8*); }
          this.w(").x);\n" as u8*);
        } else {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported subgroup operation in GPU kernel" as u8*, 0 as u8*);
        }
        return;
      }
      case MIR_OP_BUILTIN: {
        if (ex == BUILTIN_MIR_SP_RESTORE) return;
        if (ex == BUILTIN_WORKGROUP_STORE_F32 && ac >= 2) {
          this.ind(); this.w("_wg_f32[" as u8*); this.wVal(fn.argPool[ast]);
          this.w("] = " as u8*); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
          return;
        }
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (ex == BUILTIN_MIR_SP_SAVE) this.w("0i;\n" as u8*);
        else if (ex == BUILTIN_THREAD_ID_X) this.w("i32(_gid.x);\n" as u8*);
        else if (ex == BUILTIN_THREAD_ID_Y) this.w("i32(_gid.y);\n" as u8*);
        else if (ex == BUILTIN_THREAD_ID_Z) this.w("i32(_gid.z);\n" as u8*);
        else if (ex == BUILTIN_WORKGROUP_ID_X) this.w("i32(_wgid.x);\n" as u8*);
        else if (ex == BUILTIN_WORKGROUP_ID_Y) this.w("i32(_wgid.y);\n" as u8*);
        else if (ex == BUILTIN_WORKGROUP_ID_Z) this.w("i32(_wgid.z);\n" as u8*);
        else if (ex == BUILTIN_LOCAL_ID_X) this.w("i32(_lid.x);\n" as u8*);
        else if (ex == BUILTIN_LOCAL_ID_Y) this.w("i32(_lid.y);\n" as u8*);
        else if (ex == BUILTIN_LOCAL_ID_Z) this.w("i32(_lid.z);\n" as u8*);
        else if (ex == BUILTIN_NUM_WORKGROUPS_X) this.w("i32(_nwg.x);\n" as u8*);
        else if (ex == BUILTIN_NUM_WORKGROUPS_Y) this.w("i32(_nwg.y);\n" as u8*);
        else if (ex == BUILTIN_NUM_WORKGROUPS_Z) this.w("i32(_nwg.z);\n" as u8*);
        else if (ex == BUILTIN_SUBGROUP_ID) this.w("i32(_sgid);\n" as u8*);
        else if (ex == BUILTIN_SUBGROUP_SIZE) this.w("i32(_sgsize);\n" as u8*);
        else if (ex == BUILTIN_SUBGROUP_INVOCATION_ID) this.w("i32(_sginv);\n" as u8*);
        else if (ex == BUILTIN_WORKGROUP_LOAD_F32 && ac >= 1) {
          this.w("_wg_f32[" as u8*); this.wVal(fn.argPool[ast]); this.w("];\n" as u8*);
        } else {
          failGpuEmit("[wgsl-mir] " as u8*, "unsupported builtin in GPU kernel" as u8*, 0 as u8*);
        }
        return;
      }
      default: {
        failGpuEmit("[wgsl-mir] " as u8*, "unsupported MIR opcode: " as u8*, mirOpName(op));
        return;
      }
    } }
  }

  private emitInstsOf(bi: i32): void {
    unsafe { let ii = this.fn.blkFirstInst[bi];
    while (ii >= 0) {
      this.emitInst(ii);
      ii = this.fn.instNext[ii];
    } }
  }

  private emitEdgeAction(
    targetBlk: i32,
    argStart: i32,
    argCount: i32,
    stopBlk: i32,
    loopHdr: i32,
    loopMerge: i32,
    loopContBlk: i32
  ): void {
    this.emitEdgeCopies(targetBlk, argStart, argCount);
    if (targetBlk == stopBlk) return;
    if (loopHdr >= 0 && (targetBlk == loopHdr || targetBlk == loopContBlk)) {
      this.ind(); this.w("continue;\n" as u8*);
      return;
    }
    if (loopHdr >= 0 && targetBlk == loopMerge) {
      this.ind(); this.w("break;\n" as u8*);
      return;
    }
    this.emitRegion(targetBlk, stopBlk, loopHdr, loopMerge, loopContBlk, false);
  }

  private isLoopExitEdge(targetBlk: i32, loopHdr: i32, loopMerge: i32, loopContBlk: i32): bool {
    if (loopHdr < 0) return false;
    return targetBlk == loopHdr || targetBlk == loopMerge || targetBlk == loopContBlk;
  }

  private emitRegion(
    startBlk: i32,
    stopBlk: i32,
    loopHdr: i32,
    loopMerge: i32,
    loopContBlk: i32,
    enterLoopBody: bool
  ): void {
    let fn = this.fn;
    let n = fn.blkCount;
    let cfg = this.cfg;
    this.depth += 1;
    if (this.depth > 512) {
      failGpuEmit("[wgsl-mir] " as u8*, "CFG nesting depth exceeded limit in structured emitter" as u8*, 0 as u8*);
    }

    let cur = startBlk;
    let allowEnter = enterLoopBody;
    while (cur >= 0 && cur < n) {
      if (cur == stopBlk) break;
      if (loopHdr >= 0 && !allowEnter) {
        if (cur == loopHdr || cur == loopContBlk) {
          this.ind(); this.w("continue;\n" as u8*);
          break;
        }
        if (cur == loopMerge) {
          this.ind(); this.w("break;\n" as u8*);
          break;
        }
      }

      // Check whether `cur` starts a natural loop that we are not already inside.
      unsafe { if (cfg.isLoopHdr[cur] != (0 as u8) && !allowEnter) {
        let lm = cfg.loopMerge[cur];
        let lc = cfg.loopContBlk[cur];
        this.ind(); this.w("loop {\n" as u8*);
        this.indent += 1;
        this.emitRegion(cur, lm, cur, lm, lc, true);
        if (lc >= 0) {
          this.ind(); this.w("continuing {\n" as u8*);
          this.indent += 1;
          this.emitInstsOf(lc);
          this.emitEdgeCopies(cur, fn.blkArg0Start[lc], fn.blkArg0Count[lc]);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        }
        this.indent -= 1;
        this.ind(); this.w("}\n" as u8*);
        if (lm >= 0 && lm != stopBlk) {
          cur = lm;
          allowEnter = false;
          continue;
        }
        break;
      } }
      allowEnter = false;

      unsafe { if (this.emittedBlocks[cur] > 0 && cfg.hasBarrierOrSg[cur] != (0 as u8)) {
        failGpuEmit("[wgsl-mir] " as u8*, "cannot structure CFG without duplicating barrier/subgroup block" as u8*, 0 as u8*);
      }
      if (this.emittedBlocks[cur] > 4) {
        failGpuEmit("[wgsl-mir] " as u8*, "CFG block duplication limit exceeded in structured WGSL emitter" as u8*, 0 as u8*);
      }
      this.emittedBlocks[cur] += 1; }

      this.emitInstsOf(cur);
      unsafe { let top = fn.blkTermOp[cur];
      if (top == TERM_RET || top == TERM_UNREACHABLE) {
        this.ind();
        if (this.isDeviceFn && top == TERM_RET && fn.retTy != TY_MIR_VOID && this.mod.tyKind[fn.retTy] != MIR_TY_VOID && fn.blkRetVal[cur] >= 0) {
          this.w("return " as u8*); this.wVal(fn.blkRetVal[cur]); this.w(";\n" as u8*);
        } else {
          this.w("return;\n" as u8*);
        }
        break;
      } else if (top == TERM_JMP) {
        let s0 = fn.blkSucc0[cur];
        this.emitEdgeCopies(s0, fn.blkArg0Start[cur], fn.blkArg0Count[cur]);
        if (s0 == stopBlk) break;
        if (this.isLoopExitEdge(s0, loopHdr, loopMerge, loopContBlk)) {
          if (s0 == loopMerge) { this.ind(); this.w("break;\n" as u8*); }
          else { this.ind(); this.w("continue;\n" as u8*); }
          break;
        }
        cur = s0;
        continue;
      } else if (top == TERM_BR) {
        let s0 = fn.blkSucc0[cur];
        let s1 = fn.blkSucc1[cur];
        let a0s = fn.blkArg0Start[cur];
        let a0c = fn.blkArg0Count[cur];
        let a1s = fn.blkArg1Start[cur];
        let a1c = fn.blkArg1Count[cur];
        let cv = fn.blkCondVal[cur];
        if (s0 == s1) {
          this.emitEdgeCopies(s0, a0s, a0c);
          if (s0 == stopBlk) break;
          if (this.isLoopExitEdge(s0, loopHdr, loopMerge, loopContBlk)) {
            if (s0 == loopMerge) { this.ind(); this.w("break;\n" as u8*); }
            else { this.ind(); this.w("continue;\n" as u8*); }
            break;
          }
          cur = s0;
          continue;
        }

        // Fast structured shapes for loop-exit / early-continue edges.
        if (loopHdr >= 0 && s1 == loopMerge && !this.isLoopExitEdge(s0, loopHdr, loopMerge, loopContBlk)) {
          this.ind(); this.w("if (!(" as u8*); this.wVal(cv); this.w(")) {\n" as u8*);
          this.indent += 1;
          this.emitEdgeCopies(s1, a1s, a1c);
          this.ind(); this.w("break;\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
          this.emitEdgeCopies(s0, a0s, a0c);
          cur = s0;
          continue;
        }
        if (loopHdr >= 0 && s0 == loopMerge && !this.isLoopExitEdge(s1, loopHdr, loopMerge, loopContBlk)) {
          this.ind(); this.w("if (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
          this.indent += 1;
          this.emitEdgeCopies(s0, a0s, a0c);
          this.ind(); this.w("break;\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
          this.emitEdgeCopies(s1, a1s, a1c);
          cur = s1;
          continue;
        }
        if (loopHdr >= 0 && (s0 == loopHdr || s0 == loopContBlk) && s1 == loopMerge) {
          this.ind(); this.w("if (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
          this.indent += 1;
          this.emitEdgeCopies(s0, a0s, a0c);
          this.ind(); this.w("continue;\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
          this.emitEdgeCopies(s1, a1s, a1c);
          this.ind(); this.w("break;\n" as u8*);
          break;
        }
        if (loopHdr >= 0 && (s1 == loopHdr || s1 == loopContBlk) && s0 == loopMerge) {
          this.ind(); this.w("if (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
          this.indent += 1;
          this.emitEdgeCopies(s0, a0s, a0c);
          this.ind(); this.w("break;\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
          this.emitEdgeCopies(s1, a1s, a1c);
          this.ind(); this.w("continue;\n" as u8*);
          break;
        }

        let merge = cfg.ipdom[cur];
        if (merge < 0) merge = stopBlk;

        // One-armed if (no else needed when one edge jumps directly to merge without edge args).
        if (s1 == merge && a1c == 0) {
          this.ind(); this.w("if (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
          this.indent += 1;
          this.emitEdgeAction(s0, a0s, a0c, merge, loopHdr, loopMerge, loopContBlk);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        } else if (s0 == merge && a0c == 0) {
          this.ind(); this.w("if (!(" as u8*); this.wVal(cv); this.w(")) {\n" as u8*);
          this.indent += 1;
          this.emitEdgeAction(s1, a1s, a1c, merge, loopHdr, loopMerge, loopContBlk);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        } else {
          this.ind(); this.w("if (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
          this.indent += 1;
          this.emitEdgeAction(s0, a0s, a0c, merge, loopHdr, loopMerge, loopContBlk);
          this.indent -= 1;
          this.ind(); this.w("} else {\n" as u8*);
          this.indent += 1;
          this.emitEdgeAction(s1, a1s, a1c, merge, loopHdr, loopMerge, loopContBlk);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        }

        if (merge >= 0 && merge != stopBlk) {
          cur = merge;
          continue;
        }
        break;
      } else if (top == TERM_SWITCH) {
        let cv = fn.blkCondVal[cur];
        let swS = fn.blkSwitchStart[cur];
        let swC = fn.blkSwitchCount[cur];
        let merge = cfg.ipdom[cur];
        if (merge < 0) merge = stopBlk;
        this.ind(); this.w("switch (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
        this.indent += 1;
        for (let k = 0; k < swC; k += 1) {
          this.ind(); this.w("case " as u8*); this.wi(fn.switchVals[swS + k] as i32); this.w("i: {\n" as u8*);
          this.indent += 1;
          this.emitEdgeAction(fn.switchTargets[swS + k], 0, 0, merge, loopHdr, loopMerge, loopContBlk);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        }
        this.ind(); this.w("default: {\n" as u8*);
        this.indent += 1;
        this.emitEdgeAction(fn.blkSucc0[cur], 0, 0, merge, loopHdr, loopMerge, loopContBlk);
        this.indent -= 1;
        this.ind(); this.w("}\n" as u8*);
        this.indent -= 1;
        this.ind(); this.w("}\n" as u8*);
        if (merge >= 0 && merge != stopBlk) {
          cur = merge;
          continue;
        }
        break;
      } else {
        break;
      } }
    }
    this.depth -= 1;
  }

  emitBindings(bindIdxBase: i32): i32 {
    let mod = this.mod;
    let fn = this.fn;
    let vc = fn.valCount;
    let bindIdx = bindIdxBase;
    let uniformCount = 0;

    // Pre-scan which storage buffers are used with atomic operations.
    unsafe { let valBuf = alloc(((vc + 1) as usize) * 4) as i32*;
    let slotBuf = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= vc; v += 1) { valBuf[v] = -1; slotBuf[v] = -1; }
    let curBuf = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      if (mod.tyKind[fn.valTy[pv]] == MIR_TY_PTR) {
        valBuf[pv] = curBuf;
        curBuf += 1;
      }
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        let ast = fn.instArgStart[ii];
        let ac = fn.instArgCount[ii] as i32;
        if (op == MIR_OP_STACK_STORE && ac >= 2) {
          let sl = fn.argPool[ast];
          let val = fn.argPool[ast + 1];
          if (sl >= 0 && sl < vc && val >= 0 && val < vc && valBuf[val] >= 0) {
            slotBuf[sl] = valBuf[val];
          }
        } else if (op == MIR_OP_STACK_LOAD && ac >= 1 && dst >= 0 && dst < vc) {
          let sl = fn.argPool[ast];
          if (sl >= 0 && sl < vc && slotBuf[sl] >= 0) valBuf[dst] = slotBuf[sl];
        } else if ((op == MIR_OP_INDEX_ADDR || op == MIR_OP_COPY) && ac >= 1 && dst >= 0 && dst < vc) {
          let src = fn.argPool[ast];
          if (src >= 0 && src < vc && valBuf[src] >= 0) valBuf[dst] = valBuf[src];
        } else if ((op == MIR_OP_ATOMIC_RMW || op == MIR_OP_ATOMIC_CAS) && ac >= 1) {
          let ptrV = fn.argPool[ast];
          if (ptrV >= 0 && ptrV < vc && valBuf[ptrV] >= 0) {
            this.bufIsAtomic[valBuf[ptrV]] = 1 as u8;
          }
        }
        ii = fn.instNext[ii];
      }
    } }

    let localBufIdx = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      unsafe { let pTy = fn.valTy[pv];
      if (mod.tyKind[pTy] == MIR_TY_PTR) {
        this.bufIdxByParam[p] = localBufIdx;
        this.ptrBufMap[pv] = localBufIdx;
        this.ptrIdxMap[pv] = -1;
        this.w("@group(0) @binding(" as u8*); this.wi(bindIdx);
        this.w(") var<storage, read_write> " as u8*); this.wBufName(localBufIdx);
        this.w(": array<" as u8*);
        if (this.bufIsAtomic[localBufIdx] != (0 as u8)) {
          this.w("atomic<" as u8*); this.w(wgslBufElemType(mod, pTy)); this.w(">>" as u8*);
        } else {
          this.w(wgslBufElemType(mod, pTy)); this.w(">" as u8*);
        }
        this.w(";\n" as u8*);
        localBufIdx += 1;
        bindIdx += 1;
      } else {
        this.uniformIdxByParam[p] = uniformCount;
        uniformCount += 1;
      } }
    }

    if (uniformCount > 0) {
      this.w("\nstruct _Ms" as u8*);
      if (this.multiKernel) { this.w("K" as u8*); this.wi(this.kOrdinal); }
      this.w("Params {\n" as u8*);
      for (let p = 0; p < fn.paramCount; p += 1) {
        unsafe { let uidx = this.uniformIdxByParam[p];
        if (uidx < 0) continue;
        let pTy = fn.valTy[fn.paramValStart + p];
        this.w("  _p" as u8*); this.wi(uidx); this.w(": " as u8*);
        this.w("u32" as u8* if pTy == TY_MIR_BOOL else wgslScalarType(mod, pTy)); }
        this.w(",\n" as u8*);
      }
      this.w("};\n@group(0) @binding(" as u8*); this.wi(bindIdx);
      this.w(") var<uniform> " as u8*); this.wParamsName();
      this.w(": _Ms" as u8*);
      if (this.multiKernel) { this.w("K" as u8*); this.wi(this.kOrdinal); }
      this.w("Params;\n" as u8*);
      bindIdx += 1;
    }
    return bindIdx;
  }

  private promoteSlots(): void {
    let fn = this.fn;
    let vc = fn.valCount;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) this.slotPromoted[dst] = 1;
        }
        ii = fn.instNext[ii];
      } }
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ac = fn.instArgCount[ii] as i32;
        let ast = fn.instArgStart[ii];
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[ast + k];
          if (av >= 0 && av < vc && this.slotPromoted[av] == 1) {
            let ok = !instIsVolatile(fn.instFlags[ii] as i32) && ((op == MIR_OP_STACK_LOAD && k == 0) || (op == MIR_OP_STACK_STORE && k == 0));
            if (!ok) this.slotPromoted[av] = 0;
          }
        }
        ii = fn.instNext[ii];
      } }
    }
  }

  emitDeviceFn(): void {
    let mod = this.mod;
    let fn = this.fn;
    let vc = fn.valCount;
    this.promoteSlots();

    this.w("\nfn " as u8*);
    unsafe { if (fn.nameLen > 0) this.out.writeBytes(fn.namePtr as u8*, fn.nameLen);
    else { this.w("_dev_" as u8*); this.wi(fn.id); } }
    this.w("(" as u8*);
    for (let p = 0; p < fn.paramCount; p += 1) {
      if (p > 0) this.w(", " as u8*);
      let pv = fn.paramValStart + p;
      unsafe { this.wVal(pv); this.w(": " as u8*); this.w(wgslScalarType(mod, fn.valTy[pv])); }
    }
    this.w(")" as u8*);
    unsafe { if (fn.retTy != TY_MIR_VOID && mod.tyKind[fn.retTy] != MIR_TY_VOID) {
      this.w(" -> " as u8*); this.w(wgslScalarType(mod, fn.retTy));
    } }
    this.w(" {\n" as u8*);
    this.indent = 1;

    unsafe { let declared = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) declared[i] = 0;
    for (let p = 0; p < fn.paramCount; p += 1) declared[fn.paramValStart + p] = 1;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let bps = fn.blkParamStart[bi];
      let bpc = fn.blkParamCount[bi];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < vc && declared[pv] == 0 && fn.valTy[pv] != TY_MIR_VOID && mod.tyKind[fn.valTy[pv]] != MIR_TY_PTR) {
          declared[pv] = 1;
          this.ind(); this.w("var " as u8*); this.wVal(pv); this.w(": " as u8*);
          this.w(wgslScalarType(mod, fn.valTy[pv])); this.w(" = " as u8*);
          this.w(wgslZeroExpr(mod, fn.valTy[pv])); this.w(";\n" as u8*);
        }
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc && declared[dst] == 0) {
          if (this.slotPromoted[dst] == 1) {
            declared[dst] = 1;
            let pTy = fn.valTy[dst];
            let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
            this.ind(); this.w("var " as u8*); this.wSlot(dst); this.w(": " as u8*);
            this.w(wgslScalarType(mod, eTy)); this.w(" = " as u8*);
            this.w(wgslZeroExpr(mod, eTy)); this.w(";\n" as u8*);
          } else if (op != MIR_OP_INDEX_ADDR && op != MIR_OP_STACK_SLOT && fn.valTy[dst] != TY_MIR_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_PTR) {
            if (!(mod.tyKind[fn.valTy[dst]] == MIR_TY_F64 && this.f64ConstOk[dst] == (1 as u8))) {
              declared[dst] = 1;
              this.ind(); this.w("var " as u8*); this.wVal(dst); this.w(": " as u8*);
              this.w(wgslScalarType(mod, fn.valTy[dst])); this.w(" = " as u8*);
              this.w(wgslZeroExpr(mod, fn.valTy[dst])); this.w(";\n" as u8*);
            }
          }
        }
        ii = fn.instNext[ii];
      }
    } }

    if (fn.blkCount > 0) {
      this.emitRegion(0, -1, -1, -1, -1, false);
    }
    this.w("}\n" as u8*);
  }

  emitEntry(): void {
    let mod = this.mod;
    let fn = this.fn;
    let wgX = fn.wgSizeX if fn.wgSizeX > 0 else 64;
    let wgY = fn.wgSizeY if fn.wgSizeY > 0 else 1;
    let wgZ = fn.wgSizeZ if fn.wgSizeZ > 0 else 1;

    // 1. Scan required WGSL builtins for this kernel entry.
    let usesSgId = false;
    let usesSgSize = false;
    let usesSgInvId = false;
    let usesGid = false;
    let usesWgId = false;
    let usesLid = false;
    let usesNumWg = false;
    let vc = fn.valCount;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_BUILTIN) {
          let bid = fn.instExtra[ii];
          if (bid == BUILTIN_SUBGROUP_ID) usesSgId = true;
          else if (bid == BUILTIN_SUBGROUP_SIZE) usesSgSize = true;
          else if (bid == BUILTIN_SUBGROUP_INVOCATION_ID) usesSgInvId = true;
          else if (bid == BUILTIN_THREAD_ID_X || bid == BUILTIN_THREAD_ID_Y || bid == BUILTIN_THREAD_ID_Z) usesGid = true;
          else if (bid == BUILTIN_WORKGROUP_ID_X || bid == BUILTIN_WORKGROUP_ID_Y || bid == BUILTIN_WORKGROUP_ID_Z) usesWgId = true;
          else if (bid == BUILTIN_LOCAL_ID_X || bid == BUILTIN_LOCAL_ID_Y || bid == BUILTIN_LOCAL_ID_Z) usesLid = true;
          else if (bid == BUILTIN_NUM_WORKGROUPS_X || bid == BUILTIN_NUM_WORKGROUPS_Y || bid == BUILTIN_NUM_WORKGROUPS_Z) usesNumWg = true;
        }
        ii = fn.instNext[ii];
      } }
    }
    this.promoteSlots();

    // 2. Entry signature.
    this.w("\n@compute @workgroup_size(" as u8*);
    this.wi(wgX); this.w(", " as u8*); this.wi(wgY); this.w(", " as u8*); this.wi(wgZ);
    this.w(")\nfn " as u8*);
    if (fn.nameLen > 0) {
      unsafe { this.out.writeBytes(fn.namePtr as u8*, fn.nameLen); }
    } else {
      this.w("main" as u8*);
    }
    this.w("(" as u8*);
    let firstArg = true;
    if (usesGid) {
      this.w("@builtin(global_invocation_id) _gid: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesWgId) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(workgroup_id) _wgid: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesLid) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(local_invocation_id) _lid: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesNumWg) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(num_workgroups) _nwg: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesSgId) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(subgroup_id) _sgid: u32" as u8*);
      firstArg = false;
    }
    if (usesSgSize) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(subgroup_size) _sgsize: u32" as u8*);
      firstArg = false;
    }
    if (usesSgInvId) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(subgroup_invocation_id) _sginv: u32" as u8*);
    }
    this.w(") {\n" as u8*);
    this.indent = 1;

    // 3. Declare locals for uniform params, block params, SSA values, and promoted slots.
    unsafe { let declared = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) declared[i] = 0;

    for (let p = 0; p < fn.paramCount; p += 1) {
      let uidx = this.uniformIdxByParam[p];
      if (uidx < 0) continue;
      let pv = fn.paramValStart + p;
      let pTy = fn.valTy[pv];
      declared[pv] = 1;
      this.ind(); this.w("var " as u8*); this.wVal(pv); this.w(": " as u8*);
      this.w(wgslScalarType(mod, pTy)); this.w(" = " as u8*);
      if (pTy == TY_MIR_BOOL) {
        this.w("(" as u8*); this.wParamsName(); this.w("._p" as u8*); this.wi(uidx); this.w(" != 0u);\n" as u8*);
      } else {
        this.wParamsName(); this.w("._p" as u8*); this.wi(uidx); this.w(";\n" as u8*);
      }
    }

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let bps = fn.blkParamStart[bi];
      let bpc = fn.blkParamCount[bi];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < vc && declared[pv] == 0 && fn.valTy[pv] != TY_MIR_VOID && mod.tyKind[fn.valTy[pv]] != MIR_TY_PTR) {
          declared[pv] = 1;
          this.ind(); this.w("var " as u8*); this.wVal(pv); this.w(": " as u8*);
          this.w(wgslScalarType(mod, fn.valTy[pv])); this.w(" = " as u8*);
          this.w(wgslZeroExpr(mod, fn.valTy[pv])); this.w(";\n" as u8*);
        }
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc && declared[dst] == 0) {
          if (this.slotPromoted[dst] == 1) {
            declared[dst] = 1;
            let pTy = fn.valTy[dst];
            let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
            this.ind(); this.w("var " as u8*); this.wSlot(dst); this.w(": " as u8*);
            this.w(wgslScalarType(mod, eTy)); this.w(" = " as u8*);
            this.w(wgslZeroExpr(mod, eTy)); this.w(";\n" as u8*);
          } else if (op != MIR_OP_INDEX_ADDR && op != MIR_OP_STACK_SLOT && fn.valTy[dst] != TY_MIR_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_PTR) {
            if (!(mod.tyKind[fn.valTy[dst]] == MIR_TY_F64 && this.f64ConstOk[dst] == (1 as u8))) {
              declared[dst] = 1;
              this.ind(); this.w("var " as u8*); this.wVal(dst); this.w(": " as u8*);
              this.w(wgslScalarType(mod, fn.valTy[dst])); this.w(" = " as u8*);
              this.w(wgslZeroExpr(mod, fn.valTy[dst])); this.w(";\n" as u8*);
            }
          }
        }
        ii = fn.instNext[ii];
      }
    } }

    // 4. Emit structured CFG body (nested if/else/loop/continuing; no _pc state machine).
    if (fn.blkCount > 0) {
      this.emitRegion(0, -1, -1, -1, -1, false);
    }

    this.w("}\n" as u8*);
  }
}

export function emitWgslMir(mod: MirModule): ByteBuffer {
  let out = new ByteBuffer(4096);
  let prog = collectGpuProgram(mod, "[wgsl-mir] " as u8*);
  if (prog.kernelCount == 0) {
    out.writeString("// No kernel function found.\n" as u8*);
    return out;
  }

  let multi = prog.kernelCount > 1;
  unsafe { let kFns = alloc((prog.kernelCount as usize) * 8) as usize*;
  let kCfgs = alloc((prog.kernelCount as usize) * 8) as usize*;
  let kMasks = alloc((prog.kernelCount as usize) * 8) as usize*;
  let dFns = alloc(((prog.deviceCount + 1) as usize) * 8) as usize*;
  let dCfgs = alloc(((prog.deviceCount + 1) as usize) * 8) as usize*;
  let dMasks = alloc(((prog.deviceCount + 1) as usize) * 8) as usize*;

  let usesSubgroup = false;
  let needsSgUnifDiag = false;
  let usesWorkgroupMem = false;

  // Validate all reachable @device helpers.
  for (let di = 0; di < prog.deviceCount; di += 1) {
    let dfn = mod.getFunc(prog.deviceIds[di]);
    let dm = computeGpuF64ConstOkMask(mod, dfn);
    validateGpuTypesAndOps(mod, dfn, "[wgsl-mir] " as u8*, dm);
    let dcfg = analyzeGpuCfg(dfn);
    if (!dcfg.reducible) {
      failGpuEmit("[wgsl-mir] " as u8*, "irreducible CFG is not supported in @device helper" as u8*, 0 as u8*);
    }
    dFns[di] = dfn as usize;
    dCfgs[di] = dcfg as usize;
    dMasks[di] = dm as usize;
  }

  // Validate all kernel entry points and scan module-wide features.
  for (let ki = 0; ki < prog.kernelCount; ki += 1) {
    let fn = mod.getFunc(prog.kernelIds[ki]);
    let f64ConstOk = computeGpuF64ConstOkMask(mod, fn);
    validateGpuTypesAndOps(mod, fn, "[wgsl-mir] " as u8*, f64ConstOk);
    let unifErr = new ByteBuffer(256);
    if (mirAnalyzeUniformity(mod, fn, unifErr) > 0) {
      unifErr.writeByte(0);
      diagError(unifErr.data as u8*);
      diagFlushStructured();
      exit(2);
    }
    let cfg = analyzeGpuCfg(fn);
    if (!cfg.reducible) {
      failGpuEmit("[wgsl-mir] " as u8*, "irreducible CFG is not supported in GPU compute kernels" as u8*, 0 as u8*);
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_SUBGROUP_OP) usesSubgroup = true;
        else if (op == MIR_OP_BUILTIN) {
          let bid = fn.instExtra[ii];
          if (bid == BUILTIN_SUBGROUP_ID || bid == BUILTIN_SUBGROUP_SIZE || bid == BUILTIN_SUBGROUP_INVOCATION_ID) usesSubgroup = true;
          else if (bid == BUILTIN_WORKGROUP_LOAD_F32 || bid == BUILTIN_WORKGROUP_STORE_F32) usesWorkgroupMem = true;
        }
        ii = fn.instNext[ii];
      }
    }
    if (usesSubgroup && !needsSgUnifDiag && gpuFuncNeedsSubgroupUnifDiag(fn, cfg)) {
      needsSgUnifDiag = true;
    }
    kFns[ki] = fn as usize;
    kCfgs[ki] = cfg as usize;
    kMasks[ki] = f64ConstOk as usize;
  }

  // Emit module header & feature enables.
  out.writeString("// Generated by ModelScript MIR->WGSL backend (wgsl-mir.ms)\n" as u8*);
  if (usesSubgroup) out.writeString("enable subgroups;\n" as u8*);
  if (needsSgUnifDiag) out.writeString("diagnostic(off, subgroup_uniformity);\n" as u8*);
  out.writeString("\n" as u8*);

  // Emit per-kernel storage/uniform bindings.
  let kWriters = alloc((prog.kernelCount as usize) * 8) as usize*;
  let bindIdx = 0;
  for (let ki = 0; ki < prog.kernelCount; ki += 1) {
    let w = new WgslMirWriter(out, mod, prog, kFns[ki] as MirFunc, kCfgs[ki] as GpuCfgInfo, kMasks[ki] as u8*, ki, multi, false);
    bindIdx = w.emitBindings(bindIdx);
    kWriters[ki] = w as usize;
  }

  // Emit typed/sized @shared workgroup arrays.
  for (let si = 0; si < prog.sharedCount; si += 1) {
    let gi = prog.sharedGlobalIds[si];
    let ek = prog.sharedElemKind[si];
    let sz = prog.sharedSizes[si];
    let isAt = prog.sharedIsAtomic[si] != (0 as u8);
    if (isAt && ek == 2) {
      failGpuEmit("[wgsl-mir] " as u8*, "unsupported float atomic operation on @shared workgroup array" as u8*, 0 as u8*);
    }
    out.writeString("\nvar<workgroup> _wg_g" as u8*);
    out.writeDecimalI32(gi);
    out.writeString(": array<" as u8*);
    let elemStr = "f32" as u8* if ek == 2 else ("u32" as u8* if ek == 1 else "i32" as u8*);
    if (isAt) { out.writeString("atomic<" as u8*); out.writeString(elemStr); out.writeString(">, " as u8*); }
    else { out.writeString(elemStr); out.writeString(", " as u8*); }
    out.writeDecimalI32(sz);
    out.writeString(">;\n" as u8*);
  }

  // Emit default workgroup f32 array if any kernel uses workgroupStoreF32/workgroupLoadF32.
  if (usesWorkgroupMem) {
    out.writeString("\nvar<workgroup> _wg_f32: array<f32, " as u8*);
    out.writeDecimalI32(prog.maxWgF32);
    out.writeString(">;\n" as u8*);
  }

  // Emit @device helper functions (callees before callers).
  for (let di = 0; di < prog.deviceCount; di += 1) {
    let dw = new WgslMirWriter(out, mod, prog, dFns[di] as MirFunc, dCfgs[di] as GpuCfgInfo, dMasks[di] as u8*, di, multi, true);
    dw.emitDeviceFn();
  }

  // Emit all @compute kernel entry points.
  for (let ki = 0; ki < prog.kernelCount; ki += 1) {
    let w = kWriters[ki] as WgslMirWriter;
    w.emitEntry();
  } }
  return out;
}
