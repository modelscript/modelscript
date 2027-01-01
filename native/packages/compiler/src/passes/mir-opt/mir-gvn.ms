// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Dominator-Tree Global Value Numbering (GVN) & Redundant Load Elimination.
// Scoped watermark tables guarantee every replacement strictly dominates its use;
// preserves IF_VOLATILE loads, SEC_SECRET/IF_CONST_TIME ops, and OVF_TRAP ops.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  IF_CONST_TIME,
  instIsVolatile,
  instOvfMode,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_GC_SET,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_XOR,
  mirOpIsFloatBinary,
  mirOpIsIntBinary,
  mirOpIsIntDivRem,
  OVF_TRAP,
  VF_NOTRAP,
} from "../../ir/mir-types";
import { mirInitValMap, mirReplaceAllUses, mirResolveVal, mirUnlinkInst } from "./mir-opt-util";

function isGvnPureOp(op: i32, flags: i32, dstFlags: i32): bool {
  if (instIsVolatile(flags) || (flags & IF_CONST_TIME) != 0) return false;
  if (mirOpIsIntDivRem(op) && (dstFlags & VF_NOTRAP) == 0) return false;
  if ((op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) && instOvfMode(flags) == OVF_TRAP) return false;
  return op == MIR_OP_CONST_INT ||
    op == MIR_OP_CONST_BOOL ||
    op == MIR_OP_CONST_FLOAT ||
    op == MIR_OP_CONST_NULL ||
    mirOpIsIntBinary(op) ||
    mirOpIsFloatBinary(op) ||
    op == MIR_OP_NEG ||
    op == MIR_OP_FNEG ||
    op == MIR_OP_ICMP ||
    op == MIR_OP_FCMP ||
    op == MIR_OP_CAST ||
    op == MIR_OP_FIELD_ADDR ||
    op == MIR_OP_INDEX_ADDR ||
    op == MIR_OP_SELECT ||
    op == MIR_OP_SELECT_CT;
}

function isCommutative(op: i32, extra: i32): bool {
  if (op == MIR_OP_ADD || op == MIR_OP_MUL || op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR) return true;
  if (op == MIR_OP_FADD || op == MIR_OP_FMUL) return true;
  if ((op == MIR_OP_ICMP || op == MIR_OP_FCMP) && (extra == MIR_CC_EQ || extra == MIR_CC_NE)) return true;
  return false;
}

const GVN_HASH_BUCKETS: i32 = 512;
const GVN_HASH_MASK: i32 = 511;

function hashGvnKey(op: i32, ty: i32, flags: i32, extra: i32, imm: i64, a0: i32, a1: i32, a2: i32): i32 {
  let h: u32 = ((op as u32) * (2654435761 as u32)) ^ ((ty as u32) * (2246822519 as u32));
  h = (h ^ (flags as u32)) * (3266489917 as u32);
  h = (h ^ (extra as u32)) * (668265263 as u32);
  let immLo = (imm as i32) as u32;
  let immHi = ((imm >> 32) as i32) as u32;
  h = (h ^ immLo ^ (immHi * (374761393 as u32))) * (2654435761 as u32);
  h = (h ^ ((a0 + 1) as u32)) * (2246822519 as u32);
  h = (h ^ ((a1 + 1) as u32)) * (3266489917 as u32);
  h = (h ^ ((a2 + 1) as u32)) * (668265263 as u32);
  h = h ^ (h >> 15);
  return (h as i32) & GVN_HASH_MASK;
}

// Memory kind: 0=STACK_LOAD/STORE (key=slot), 1=GLOBAL_LOAD/STORE (key=gid), 2=LOAD/STORE (key=addr)
class GvnCtx {
  mod: MirModule;
  fn: MirFunc;
  valMap: i32*;
  vc: i32;
  eliminated: i32;

  // Scoped GVN table (flat arrays + scoped hash buckets, restored by watermark on DFS exit)
  vnBuckets: i32*;
  vnCap: i32;
  vnCount: i32;
  vnOp: i32*;
  vnTy: i32*;
  vnFlags: i32*;
  vnExtra: i32*;
  vnImm: i64*;
  vnA0: i32*;
  vnA1: i32*;
  vnA2: i32*;
  vnDst: i32*;
  vnSlot: i32*;
  vnPrev: i32*;

  // Scoped Mem table (flat arrays, invalidation sets memKind=-1)
  memCap: i32;
  memCount: i32;
  memKind: i32*;
  memKey: i32*;
  memTy: i32*;
  memVal: i32*;

  // Domtree adjacency lists
  domHead: i32*;
  domNext: i32*;

  constructor(mod: MirModule, fn: MirFunc) {
    this.mod = mod;
    this.fn = fn;
    this.vc = 0;
    this.valMap = 0 as i32*;
    this.eliminated = 0;
    unsafe {
      let b = alloc((GVN_HASH_BUCKETS as usize) * 4) as i32*;
      for (let i = 0; i < GVN_HASH_BUCKETS; i += 1) b[i] = -1;
      this.vnBuckets = b;
    }
    this.vnCap = 0;
    this.vnCount = 0;
    this.vnOp = 0 as i32*;
    this.vnTy = 0 as i32*;
    this.vnFlags = 0 as i32*;
    this.vnExtra = 0 as i32*;
    this.vnImm = 0 as i64*;
    this.vnA0 = 0 as i32*;
    this.vnA1 = 0 as i32*;
    this.vnA2 = 0 as i32*;
    this.vnDst = 0 as i32*;
    this.vnSlot = 0 as i32*;
    this.vnPrev = 0 as i32*;
    this.memCap = 0;
    this.memCount = 0;
    this.memKind = 0 as i32*;
    this.memKey = 0 as i32*;
    this.memTy = 0 as i32*;
    this.memVal = 0 as i32*;
    this.domHead = 0 as i32*;
    this.domNext = 0 as i32*;
  }

  resetFor(mod: MirModule, fn: MirFunc): void {
    this.mod = mod;
    this.fn = fn;
    this.vc = fn.valCount;
    this.valMap = mirInitValMap(this.vc);
    this.eliminated = 0;

    let initVn = 16;
    if (fn.instCount > 16) {
      initVn = fn.instCount if fn.instCount < 256 else 256;
    }
    this.vnCap = initVn;
    this.vnCount = 0;
    unsafe {
    let b = this.vnBuckets;
    for (let i = 0; i < GVN_HASH_BUCKETS; i += 1) b[i] = -1;
    this.vnOp = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnTy = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnFlags = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnExtra = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnImm = scratchAlloc((initVn as usize) * 8) as i64*;
    this.vnA0 = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnA1 = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnA2 = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnDst = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnSlot = scratchAlloc((initVn as usize) * 4) as i32*;
    this.vnPrev = scratchAlloc((initVn as usize) * 4) as i32*; }

    let initMem = 16;
    if (fn.instCount > 32) {
      initMem = (fn.instCount >> 1) if fn.instCount < 256 else 128;
    }
    this.memCap = initMem;
    this.memCount = 0;
    unsafe { this.memKind = scratchAlloc((initMem as usize) * 4) as i32*;
    this.memKey = scratchAlloc((initMem as usize) * 4) as i32*;
    this.memTy = scratchAlloc((initMem as usize) * 4) as i32*;
    this.memVal = scratchAlloc((initMem as usize) * 4) as i32*; }

    let n = fn.blkCount;
    unsafe { this.domHead = scratchAlloc((n + 1) as usize * 4) as i32*;
    this.domNext = scratchAlloc((n + 1) as usize * 4) as i32*; }
    for (let i = 0; i <= n; i += 1) {
      unsafe { this.domHead[i] = -1;
      this.domNext[i] = -1; }
    }
    for (let ri = 1; ri < fn.rpoCount; ri += 1) {
      unsafe { let b = fn.rpo[ri];
      let p = fn.blkIdom[b];
      if (p >= 0 && p < n && p != b) {
        this.domNext[b] = this.domHead[p];
        this.domHead[p] = b;
      } }
    }
  }

  private lookupVn(slot: i32, op: i32, ty: i32, flags: i32, extra: i32, imm: i64, a0: i32, a1: i32, a2: i32): i32 {
    unsafe {
      let i = this.vnBuckets[slot];
      while (i >= 0) {
        if (
          this.vnOp[i] == op &&
          this.vnTy[i] == ty &&
          this.vnFlags[i] == flags &&
          this.vnExtra[i] == extra &&
          this.vnImm[i] == imm &&
          this.vnA0[i] == a0 &&
          this.vnA1[i] == a1 &&
          this.vnA2[i] == a2
        ) {
          return this.vnDst[i];
        }
        i = this.vnPrev[i];
      }
    }
    return -1;
  }

  private pushVn(slot: i32, op: i32, ty: i32, flags: i32, extra: i32, imm: i64, a0: i32, a1: i32, a2: i32, dst: i32): void {
    if (this.vnCount >= 4096) return;
    if (this.vnCount >= this.vnCap) {
      let nc = this.vnCap * 2;
      unsafe { let o = scratchAlloc((nc as usize) * 4) as i32*;
      let t = scratchAlloc((nc as usize) * 4) as i32*;
      let f = scratchAlloc((nc as usize) * 4) as i32*;
      let e = scratchAlloc((nc as usize) * 4) as i32*;
      let im = scratchAlloc((nc as usize) * 8) as i64*;
      let x0 = scratchAlloc((nc as usize) * 4) as i32*;
      let x1 = scratchAlloc((nc as usize) * 4) as i32*;
      let x2 = scratchAlloc((nc as usize) * 4) as i32*;
      let d = scratchAlloc((nc as usize) * 4) as i32*;
      let sl = scratchAlloc((nc as usize) * 4) as i32*;
      let pv = scratchAlloc((nc as usize) * 4) as i32*;
      for (let k = 0; k < this.vnCount; k += 1) {
        o[k] = this.vnOp[k]; t[k] = this.vnTy[k]; f[k] = this.vnFlags[k];
        e[k] = this.vnExtra[k]; im[k] = this.vnImm[k]; x0[k] = this.vnA0[k];
        x1[k] = this.vnA1[k]; x2[k] = this.vnA2[k]; d[k] = this.vnDst[k];
        sl[k] = this.vnSlot[k]; pv[k] = this.vnPrev[k];
      }
      this.vnOp = o; this.vnTy = t; this.vnFlags = f; this.vnExtra = e;
      this.vnImm = im; this.vnA0 = x0; this.vnA1 = x1; this.vnA2 = x2; this.vnDst = d;
      this.vnSlot = sl; this.vnPrev = pv; }
      this.vnCap = nc;
    }
    let idx = this.vnCount;
    unsafe { this.vnOp[idx] = op; this.vnTy[idx] = ty; this.vnFlags[idx] = flags;
    this.vnExtra[idx] = extra; this.vnImm[idx] = imm; this.vnA0[idx] = a0;
    this.vnA1[idx] = a1; this.vnA2[idx] = a2; this.vnDst[idx] = dst;
    this.vnSlot[idx] = slot;
    this.vnPrev[idx] = this.vnBuckets[slot];
    this.vnBuckets[slot] = idx; }
    this.vnCount = idx + 1;
  }

  private lookupMem(kind: i32, key: i32, ty: i32): i32 {
    let i = this.memCount - 1;
    while (i >= 0) {
      unsafe { if (this.memKind[i] == kind && this.memKey[i] == key && this.mod.typeEquals(this.memTy[i], ty)) {
        return this.memVal[i];
      } }
      i -= 1;
    }
    return -1;
  }

  private pushMem(kind: i32, key: i32, ty: i32, val: i32): void {
    if (this.memCount >= 2048) return;
    if (this.memCount >= this.memCap) {
      let nc = this.memCap * 2;
      unsafe { let mk = scratchAlloc((nc as usize) * 4) as i32*;
      let ky = scratchAlloc((nc as usize) * 4) as i32*;
      let mt = scratchAlloc((nc as usize) * 4) as i32*;
      let mv = scratchAlloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.memCount; i += 1) {
        mk[i] = this.memKind[i]; ky[i] = this.memKey[i];
        mt[i] = this.memTy[i]; mv[i] = this.memVal[i];
      }
      this.memKind = mk; this.memKey = ky; this.memTy = mt; this.memVal = mv; }
      this.memCap = nc;
    }
    let idx = this.memCount;
    unsafe { this.memKind[idx] = kind;
    this.memKey[idx] = key;
    this.memTy[idx] = ty;
    this.memVal[idx] = val; }
    this.memCount = idx + 1;
  }

  walkBlock(bid: i32): void {
    let fn = this.fn;
    let vnMark = this.vnCount;
    let memMark = this.memCount;
    // Snapshot memKind before invalidations so backtracking restores accurately.
    unsafe { let savedKinds = scratchAlloc((memMark + 1) as usize * 4) as i32*;
    for (let i = 0; i < memMark; i += 1) savedKinds[i] = this.memKind[i];

    // Conservatively clear incoming mem facts at join blocks and loop headers so stores from
    // non-dominating predecessors or loop back-edges are never clobbered by dominator-tree forwarding.
    if (fn.blkPredCount[bid] > 1 || fn.blkLoopHeader[bid] == bid) {
      for (let i = 0; i < this.memCount; i += 1) this.memKind[i] = -1;
    }

    let ii = fn.blkFirstInst[bid];
    while (ii >= 0) {
      let nxt = fn.instNext[ii];
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let extra = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      let dstFlags = fn.getValFlags(dst) if (dst >= 0 && dst < this.vc) else 0;

      // Redundant load elimination (skip volatile loads)
      if (op == MIR_OP_STACK_LOAD && ac == 1 && !instIsVolatile(flags) && dst >= 0) {
        let slot = mirResolveVal(this.valMap, fn.argPool[as0], this.vc);
        let hit = this.lookupMem(0, slot, ty);
        if (hit >= 0) {
          this.valMap[dst] = hit;
          mirUnlinkInst(fn, ii);
          this.eliminated += 1;
          ii = nxt;
          continue;
        }
        this.pushMem(0, slot, ty, dst);
      } else if (op == MIR_OP_STACK_STORE && ac == 2 && !instIsVolatile(flags)) {
        let slot = mirResolveVal(this.valMap, fn.argPool[as0], this.vc);
        let val = mirResolveVal(this.valMap, fn.argPool[as0 + 1], this.vc);
        for (let i = 0; i < this.memCount; i += 1) {
          if (this.memKind[i] == 0 && this.memKey[i] == slot) this.memKind[i] = -1;
        }
        if (val >= 0 && val < this.vc) this.pushMem(0, slot, fn.valTy[val], val);
      } else if (op == MIR_OP_GLOBAL_LOAD && !instIsVolatile(flags) && dst >= 0) {
        let hit = this.lookupMem(1, extra, ty);
        if (hit >= 0) {
          this.valMap[dst] = hit;
          mirUnlinkInst(fn, ii);
          this.eliminated += 1;
          ii = nxt;
          continue;
        }
        this.pushMem(1, extra, ty, dst);
      } else if (op == MIR_OP_GLOBAL_STORE && ac == 1 && !instIsVolatile(flags)) {
        let val = mirResolveVal(this.valMap, fn.argPool[as0], this.vc);
        for (let i = 0; i < this.memCount; i += 1) {
          if (this.memKind[i] == 1 && this.memKey[i] == extra) this.memKind[i] = -1;
          if (this.memKind[i] == 2) this.memKind[i] = -1;
        }
        if (val >= 0 && val < this.vc) this.pushMem(1, extra, fn.valTy[val], val);
      } else if (op == MIR_OP_LOAD && ac == 1 && !instIsVolatile(flags) && dst >= 0) {
        let addr = mirResolveVal(this.valMap, fn.argPool[as0], this.vc);
        let hit = this.lookupMem(2, addr, ty);
        if (hit >= 0) {
          this.valMap[dst] = hit;
          mirUnlinkInst(fn, ii);
          this.eliminated += 1;
          ii = nxt;
          continue;
        }
        this.pushMem(2, addr, ty, dst);
      } else if (
        op == MIR_OP_STORE ||
        op == MIR_OP_ND_STORE ||
        op == MIR_OP_MEM_COPY ||
        op == MIR_OP_MEM_FILL ||
        op == MIR_OP_MEM_GROW ||
        op == MIR_OP_MEM_ZEROIZE ||
        op == MIR_OP_CALL ||
        op == MIR_OP_CALL_INDIRECT ||
        op == MIR_OP_BUILTIN ||
        op == MIR_OP_ATOMIC_LOAD ||
        op == MIR_OP_ATOMIC_STORE ||
        op == MIR_OP_ATOMIC_RMW ||
        op == MIR_OP_ATOMIC_CAS ||
        op == MIR_OP_FENCE ||
        op == MIR_OP_BARRIER ||
        op == MIR_OP_GC_SET
      ) {
        // Invalidate heap/global loads; also invalidate stack slots across builtins (e.g. inline asm).
        let invalStack = op == MIR_OP_BUILTIN;
        for (let i = 0; i < this.memCount; i += 1) {
          if (this.memKind[i] == 1 || this.memKind[i] == 2 || (invalStack && this.memKind[i] == 0)) {
            this.memKind[i] = -1;
          }
        }
        if (op == MIR_OP_STORE && ac == 2 && !instIsVolatile(flags)) {
          let addr = mirResolveVal(this.valMap, fn.argPool[as0], this.vc);
          let val = mirResolveVal(this.valMap, fn.argPool[as0 + 1], this.vc);
          if (val >= 0 && val < this.vc) this.pushMem(2, addr, fn.valTy[val], val);
        }
      } else if (dst >= 0 && dst < this.vc && isGvnPureOp(op, flags, dstFlags)) {
        let a0 = mirResolveVal(this.valMap, fn.argPool[as0], this.vc) if ac >= 1 else -1;
        let a1 = mirResolveVal(this.valMap, fn.argPool[as0 + 1], this.vc) if ac >= 2 else -1;
        let a2 = mirResolveVal(this.valMap, fn.argPool[as0 + 2], this.vc) if ac >= 3 else -1;
        if (ac == 2 && isCommutative(op, extra) && a0 > a1) {
          let tmp = a0;
          a0 = a1;
          a1 = tmp;
        }
        let vnHashSlot = hashGvnKey(op, ty, flags, extra, imm, a0, a1, a2);
        let hit = this.lookupVn(vnHashSlot, op, ty, flags, extra, imm, a0, a1, a2);
        if (hit >= 0) {
          this.valMap[dst] = hit;
          mirUnlinkInst(fn, ii);
          this.eliminated += 1;
          ii = nxt;
          continue;
        }
        this.pushVn(vnHashSlot, op, ty, flags, extra, imm, a0, a1, a2, dst);
      }
      ii = nxt;
    }

    let child = this.domHead[bid];
    while (child >= 0) {
      this.walkBlock(child);
      child = this.domNext[child];
    }

    let popIdx = this.vnCount - 1;
    while (popIdx >= vnMark) {
      this.vnBuckets[this.vnSlot[popIdx]] = this.vnPrev[popIdx];
      popIdx -= 1;
    }
    this.vnCount = vnMark;
    this.memCount = memMark;
    for (let i = 0; i < memMark; i += 1) this.memKind[i] = savedKinds[i]; }
  }
}

let gGvnCtx: GvnCtx? = null;

function runGvnWithCtx(ctx: GvnCtx, mod: MirModule, fn: MirFunc): i32 {
  ctx.resetFor(mod, fn);
  unsafe { if (fn.rpoCount > 0) ctx.walkBlock(fn.rpo[0]); }
  if (ctx.eliminated > 0) {
    mirReplaceAllUses(fn, ctx.valMap);
  }
  return ctx.eliminated;
}

export function mirRunGvn(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.valCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let scMark = scratchMark();
  let existing = gGvnCtx;
  let res = 0;
  if (existing != null) {
    res = runGvnWithCtx(existing, mod, fn);
  } else {
    let created = new GvnCtx(mod, fn);
    gGvnCtx = created;
    res = runGvnWithCtx(created, mod, fn);
  }
  scratchReset(scMark);
  let _keep = MIR_OP_LSHR;
  if (_keep < 0) return 0;
  return res;
}
