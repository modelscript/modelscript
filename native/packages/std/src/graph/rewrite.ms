// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory Union-Find E-Graph with O(1) hashconsing and congruence closure.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

export const EG_VAR: i32 = 1;
export const EG_CONST: i32 = 2;
export const EG_ADD: i32 = 3;
export const EG_SUB: i32 = 4;
export const EG_MUL: i32 = 5;
export const EG_SDIV: i32 = 6;
export const EG_UDIV: i32 = 7;
export const EG_SREM: i32 = 8;
export const EG_UREM: i32 = 9;
export const EG_AND: i32 = 10;
export const EG_OR: i32 = 11;
export const EG_XOR: i32 = 12;
export const EG_SHL: i32 = 13;
export const EG_ASHR: i32 = 14;
export const EG_LSHR: i32 = 15;
export const EG_NEG: i32 = 16;
export const EG_BITNOT: i32 = 17;
export const EG_FADD: i32 = 18;
export const EG_FSUB: i32 = 19;
export const EG_FMUL: i32 = 20;
export const EG_FDIV: i32 = 21;
export const EG_FNEG: i32 = 22;
export const EG_FMA: i32 = 23;

export const EG_DEFAULT_MAX_NODES: i32 = 1024;

function nextPow2(v: i32): i32 {
  let p = 16;
  while (p < v && p < 65536) {
    p = p << 1;
  }
  return p;
}

export function egraphHashNode(op: i32, c0: i32, c1: i32, c2: i32, imm: i64, flags: i32): u32 {
  let h: u32 = 2166136261u32;
  h = (h ^ (op as u32)) * 16777619u32;
  h = (h ^ (c0 as u32)) * 16777619u32;
  h = (h ^ (c1 as u32)) * 16777619u32;
  h = (h ^ (c2 as u32)) * 16777619u32;
  let lo: u32 = imm as u32;
  let hi: u32 = ((imm as u64) >> (32 as u64)) as u32;
  h = (h ^ lo) * 16777619u32;
  h = (h ^ hi) * 16777619u32;
  h = (h ^ (flags as u32)) * 16777619u32;
  return h;
}

export function egraphHashNode64(op: i32, c0: i32, c1: i32, c2: i32, imm: i64, flags: i32): u64 {
  let h: u64 = 14695981039346656037u64;
  let p: u64 = 1099511628211u64;
  h = (h ^ ((op as u32) as u64)) * p;
  h = (h ^ ((c0 as u32) as u64)) * p;
  h = (h ^ ((c1 as u32) as u64)) * p;
  h = (h ^ ((c2 as u32) as u64)) * p;
  h = (h ^ (imm as u64)) * p;
  h = (h ^ ((flags as u32) as u64)) * p;
  return h;
}

export class EGraph {
  maxNodes: i32;
  nodeCount: i32;
  classCount: i32;
  hashCap: i32;
  hashMask: i32;
  parent: i32*;
  nodeOp: i32*;
  nodeC0: i32*;
  nodeC1: i32*;
  nodeC2: i32*;
  nodeImm: i64*;
  nodeClass: i32*;
  nodeFlags: i32*;
  hashTable: i32*;

  constructor(
    maxNodes: i32,
    hashCap: i32,
    parent: i32*,
    nodeOp: i32*,
    nodeC0: i32*,
    nodeC1: i32*,
    nodeC2: i32*,
    nodeImm: i64*,
    nodeClass: i32*,
    nodeFlags: i32*,
    hashTable: i32*
  ) {
    this.maxNodes = maxNodes;
    this.nodeCount = 0;
    this.classCount = 0;
    this.hashCap = hashCap;
    this.hashMask = hashCap - 1;
    this.parent = parent;
    this.nodeOp = nodeOp;
    this.nodeC0 = nodeC0;
    this.nodeC1 = nodeC1;
    this.nodeC2 = nodeC2;
    this.nodeImm = nodeImm;
    this.nodeClass = nodeClass;
    this.nodeFlags = nodeFlags;
    this.hashTable = hashTable;
    unsafe {
      for (let i = 0; i < hashCap; i += 1) {
        hashTable[i] = -1;
      }
    }
  }
}

export function egraphNewWithCap(maxNodes: i32): EGraph {
  let cap = maxNodes if maxNodes > 8 else EG_DEFAULT_MAX_NODES;
  let hcap = nextPow2(cap * 2);
  let bytes4 = (cap as usize) * 4;
  let bytes8 = (cap as usize) * 8;
  let hbytes = (hcap as usize) * 4;
  unsafe {
    return new EGraph(
      cap,
      hcap,
      alloc(bytes4) as i32*,
      alloc(bytes4) as i32*,
      alloc(bytes4) as i32*,
      alloc(bytes4) as i32*,
      alloc(bytes4) as i32*,
      alloc(bytes8) as i64*,
      alloc(bytes4) as i32*,
      alloc(bytes4) as i32*,
      alloc(hbytes) as i32*
    );
  }
}

export function egraphNew(): EGraph {
  return egraphNewWithCap(EG_DEFAULT_MAX_NODES);
}

@alloc(ManualScratch)
export function egraphNewScratch(poolId: i32, maxNodes: i32): EGraph {
  let cap = maxNodes if maxNodes > 8 else EG_DEFAULT_MAX_NODES;
  let hcap = nextPow2(cap * 2);
  let bytes4 = (cap as usize) * 4;
  let bytes8 = (cap as usize) * 8;
  let hbytes = (hcap as usize) * 4;
  unsafe {
    return new EGraph(
      cap,
      hcap,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, bytes8) as i64*,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, bytes4) as i32*,
      scratchAllocPool(poolId, hbytes) as i32*
    );
  }
}

export function egraphReset(eg: EGraph): void {
  eg.nodeCount = 0;
  eg.classCount = 0;
  let hcap = eg.hashCap;
  unsafe {
    let ht = eg.hashTable;
    for (let i = 0; i < hcap; i += 1) {
      ht[i] = -1;
    }
  }
}

export function egraphNodeCount(eg: EGraph): i32 {
  return eg.nodeCount;
}

export function egraphClassCount(eg: EGraph): i32 {
  return eg.classCount;
}

export function egraphFind(eg: EGraph, id: i32): i32 {
  if (id < 0 || id >= eg.classCount) return -1;
  unsafe {
    let p = eg.parent;
    let cur = id;
    while (p[cur] != cur) {
      cur = p[cur];
    }
    let root = cur;
    cur = id;
    while (p[cur] != root) {
      let nxt = p[cur];
      p[cur] = root;
      cur = nxt;
    }
    return root;
  }
}

function egraphHashLookup(eg: EGraph, op: i32, r0: i32, r1: i32, r2: i32, imm: i64, flags: i32): i32 {
  let mask = eg.hashMask;
  let slot = (egraphHashNode(op, r0, r1, r2, imm, flags) as i32) & mask;
  let probes = 0;
  unsafe {
    let ht = eg.hashTable;
    let nOp = eg.nodeOp;
    let nC0 = eg.nodeC0;
    let nC1 = eg.nodeC1;
    let nC2 = eg.nodeC2;
    let nImm = eg.nodeImm;
    let nFlags = eg.nodeFlags;
    while (probes < eg.hashCap) {
      let idx = ht[slot];
      if (idx < 0) return -1;
      if (
        nOp[idx] == op &&
        nC0[idx] == r0 &&
        nC1[idx] == r1 &&
        nC2[idx] == r2 &&
        nImm[idx] == imm &&
        nFlags[idx] == flags
      ) {
        return idx;
      }
      slot = (slot + 1) & mask;
      probes += 1;
    }
  }
  return -1;
}

function egraphHashInsert(eg: EGraph, idx: i32): void {
  let mask = eg.hashMask;
  unsafe {
    let slot = (egraphHashNode(
      eg.nodeOp[idx],
      eg.nodeC0[idx],
      eg.nodeC1[idx],
      eg.nodeC2[idx],
      eg.nodeImm[idx],
      eg.nodeFlags[idx]
    ) as i32) & mask;
    let ht = eg.hashTable;
    let probes = 0;
    while (probes < eg.hashCap) {
      if (ht[slot] < 0) {
        ht[slot] = idx;
        return;
      }
      slot = (slot + 1) & mask;
      probes += 1;
    }
  }
}

export function egraphAddTagged(
  eg: EGraph,
  op: i32,
  c0: i32,
  c1: i32,
  c2: i32,
  imm: i64,
  flags: i32
): i32 {
  let r0 = egraphFind(eg, c0) if c0 >= 0 else -1;
  let r1 = egraphFind(eg, c1) if c1 >= 0 else -1;
  let r2 = egraphFind(eg, c2) if c2 >= 0 else -1;
  let hit = egraphHashLookup(eg, op, r0, r1, r2, imm, flags);
  if (hit >= 0) {
    unsafe {
      return egraphFind(eg, eg.nodeClass[hit]);
    }
  }
  if (eg.nodeCount >= eg.maxNodes || eg.classCount >= eg.maxNodes) return -1;
  let cid = eg.classCount;
  let idx = eg.nodeCount;
  eg.classCount = cid + 1;
  eg.nodeCount = idx + 1;
  unsafe {
    eg.parent[cid] = cid;
    eg.nodeOp[idx] = op;
    eg.nodeC0[idx] = r0;
    eg.nodeC1[idx] = r1;
    eg.nodeC2[idx] = r2;
    eg.nodeImm[idx] = imm;
    eg.nodeClass[idx] = cid;
    eg.nodeFlags[idx] = flags;
  }
  egraphHashInsert(eg, idx);
  return cid;
}

export function egraphAdd(eg: EGraph, op: i32, c0: i32, c1: i32, imm: i64): i32 {
  return egraphAddTagged(eg, op, c0, c1, -1, imm, 0);
}

export function egraphAdd3(eg: EGraph, op: i32, c0: i32, c1: i32, c2: i32, imm: i64): i32 {
  return egraphAddTagged(eg, op, c0, c1, c2, imm, 0);
}

export function egraphUnion(eg: EGraph, a: i32, b: i32): i32 {
  let ra = egraphFind(eg, a);
  let rb = egraphFind(eg, b);
  if (ra < 0 || rb < 0 || ra == rb) return 0;
  unsafe {
    if (ra < rb) eg.parent[rb] = ra;
    else eg.parent[ra] = rb;
  }
  return 1;
}

// Re-canonicalizes all e-nodes and enforces congruence closure in a bounded fixed-point loop.
export function egraphRebuild(eg: EGraph): i32 {
  let totalUnions = 0;
  let rounds = 0;
  let cnt = eg.nodeCount;
  let hcap = eg.hashCap;
  let mask = eg.hashMask;
  while (rounds < 8) {
    rounds += 1;
    let unions = 0;
    unsafe {
      let ht = eg.hashTable;
      for (let i = 0; i < hcap; i += 1) {
        ht[i] = -1;
      }
      let nOp = eg.nodeOp;
      let nC0 = eg.nodeC0;
      let nC1 = eg.nodeC1;
      let nC2 = eg.nodeC2;
      let nImm = eg.nodeImm;
      let nClass = eg.nodeClass;
      let nFlags = eg.nodeFlags;
      for (let i = 0; i < cnt; i += 1) {
        let c0 = nC0[i];
        let c1 = nC1[i];
        let c2 = nC2[i];
        if (c0 >= 0) c0 = egraphFind(eg, c0);
        if (c1 >= 0) c1 = egraphFind(eg, c1);
        if (c2 >= 0) c2 = egraphFind(eg, c2);
        let ec = egraphFind(eg, nClass[i]);
        nC0[i] = c0;
        nC1[i] = c1;
        nC2[i] = c2;
        nClass[i] = ec;
        let op = nOp[i];
        let imm = nImm[i];
        let fl = nFlags[i];
        let slot = (egraphHashNode(op, c0, c1, c2, imm, fl) as i32) & mask;
        let probes = 0;
        let found = -1;
        while (probes < hcap) {
          let existing = ht[slot];
          if (existing < 0) {
            ht[slot] = i;
            break;
          }
          if (
            nOp[existing] == op &&
            nC0[existing] == c0 &&
            nC1[existing] == c1 &&
            nC2[existing] == c2 &&
            nImm[existing] == imm &&
            nFlags[existing] == fl
          ) {
            found = existing;
            break;
          }
          slot = (slot + 1) & mask;
          probes += 1;
        }
        if (found >= 0) {
          unions += egraphUnion(eg, ec, nClass[found]);
        }
      }
    }
    totalUnions += unions;
    if (unions == 0) break;
  }
  return totalUnions;
}

export function egraphClassHasConst(eg: EGraph, cid: i32, val: i64): bool {
  let r = egraphFind(eg, cid);
  if (r < 0) return false;
  let cnt = eg.nodeCount;
  unsafe {
    let nOp = eg.nodeOp;
    let nImm = eg.nodeImm;
    let nClass = eg.nodeClass;
    for (let i = 0; i < cnt; i += 1) {
      if (nOp[i] == EG_CONST && nImm[i] == val && egraphFind(eg, nClass[i]) == r) {
        return true;
      }
    }
  }
  return false;
}

export function egraphClassHasConstTagged(eg: EGraph, cid: i32, val: i64, flags: i32): bool {
  let r = egraphFind(eg, cid);
  if (r < 0) return false;
  let cnt = eg.nodeCount;
  unsafe {
    let nOp = eg.nodeOp;
    let nImm = eg.nodeImm;
    let nClass = eg.nodeClass;
    let nFlags = eg.nodeFlags;
    for (let i = 0; i < cnt; i += 1) {
      if (nOp[i] == EG_CONST && nImm[i] == val && nFlags[i] == flags && egraphFind(eg, nClass[i]) == r) {
        return true;
      }
    }
  }
  return false;
}

export function egraphClassFindConstTagged(eg: EGraph, cid: i32, flags: i32, outVal: i64*): bool {
  let r = egraphFind(eg, cid);
  if (r < 0) return false;
  let cnt = eg.nodeCount;
  unsafe {
    let nOp = eg.nodeOp;
    let nImm = eg.nodeImm;
    let nClass = eg.nodeClass;
    let nFlags = eg.nodeFlags;
    for (let i = 0; i < cnt; i += 1) {
      if (nOp[i] == EG_CONST && nFlags[i] == flags && egraphFind(eg, nClass[i]) == r) {
        outVal[0] = nImm[i];
        return true;
      }
    }
  }
  return false;
}

export function egraphSaturate(eg: EGraph, maxIters: i32): i32 {
  let zeroId = egraphAdd(eg, EG_CONST, -1, -1, 0 as i64);
  if (zeroId < 0) return 0;
  let iters = 0;
  while (iters < maxIters) {
    let changed = 0;
    let cnt = eg.nodeCount;
    for (let i = 0; i < cnt; i += 1) {
      let op = 0;
      let c0 = -1;
      let c1 = -1;
      let ec = -1;
      unsafe {
        op = eg.nodeOp[i];
        c0 = eg.nodeC0[i];
        c1 = eg.nodeC1[i];
        ec = egraphFind(eg, eg.nodeClass[i]);
      }
      if (op == EG_ADD) {
        if (egraphClassHasConst(eg, c1, 0 as i64)) changed += egraphUnion(eg, ec, c0);
        if (egraphClassHasConst(eg, c0, 0 as i64)) changed += egraphUnion(eg, ec, c1);
      } else if (op == EG_SUB) {
        if (egraphClassHasConst(eg, c1, 0 as i64)) changed += egraphUnion(eg, ec, c0);
        let r0 = egraphFind(eg, c0);
        let r1 = egraphFind(eg, c1);
        if (r0 >= 0 && r0 == r1) changed += egraphUnion(eg, ec, zeroId);
      } else if (op == EG_MUL) {
        if (egraphClassHasConst(eg, c1, 1 as i64)) changed += egraphUnion(eg, ec, c0);
        if (egraphClassHasConst(eg, c0, 1 as i64)) changed += egraphUnion(eg, ec, c1);
        if (egraphClassHasConst(eg, c1, 0 as i64) || egraphClassHasConst(eg, c0, 0 as i64)) {
          changed += egraphUnion(eg, ec, zeroId);
        }
      } else if (op == EG_XOR) {
        if (egraphClassHasConst(eg, c1, 0 as i64)) changed += egraphUnion(eg, ec, c0);
        if (egraphClassHasConst(eg, c0, 0 as i64)) changed += egraphUnion(eg, ec, c1);
        let r0 = egraphFind(eg, c0);
        let r1 = egraphFind(eg, c1);
        if (r0 >= 0 && r0 == r1) changed += egraphUnion(eg, ec, zeroId);
      } else if (op == EG_AND) {
        if (egraphClassHasConst(eg, c1, 0 as i64) || egraphClassHasConst(eg, c0, 0 as i64)) {
          changed += egraphUnion(eg, ec, zeroId);
        }
        let r0 = egraphFind(eg, c0);
        let r1 = egraphFind(eg, c1);
        if (r0 >= 0 && r0 == r1) changed += egraphUnion(eg, ec, c0);
      } else if (op == EG_OR) {
        if (egraphClassHasConst(eg, c1, 0 as i64)) changed += egraphUnion(eg, ec, c0);
        if (egraphClassHasConst(eg, c0, 0 as i64)) changed += egraphUnion(eg, ec, c1);
        let r0 = egraphFind(eg, c0);
        let r1 = egraphFind(eg, c1);
        if (r0 >= 0 && r0 == r1) changed += egraphUnion(eg, ec, c0);
      }
    }
    changed += egraphRebuild(eg);
    iters += 1;
    if (changed == 0) break;
  }
  return iters;
}

function defaultOpCost(op: i32): i32 {
  if (op == EG_CONST || op == EG_VAR) return 1;
  if (op == EG_MUL || op == EG_FMUL) return 3;
  if (op == EG_SDIV || op == EG_UDIV || op == EG_SREM || op == EG_UREM || op == EG_FDIV) return 8;
  return 2;
}

export function egraphCost(eg: EGraph, cid: i32, depth: i32): i32 {
  if (depth > 12) return 10000;
  let r = egraphFind(eg, cid);
  if (r < 0) return 100000;
  let best = 100000;
  let cnt = eg.nodeCount;
  for (let i = 0; i < cnt; i += 1) {
    let op = 0;
    let c0 = -1;
    let c1 = -1;
    let c2 = -1;
    let ec = -1;
    unsafe {
      ec = egraphFind(eg, eg.nodeClass[i]);
      if (ec != r) continue;
      op = eg.nodeOp[i];
      c0 = eg.nodeC0[i];
      c1 = eg.nodeC1[i];
      c2 = eg.nodeC2[i];
    }
    if (op == EG_CONST || op == EG_VAR) return 1;
    let f0 = egraphFind(eg, c0) if c0 >= 0 else -1;
    let f1 = egraphFind(eg, c1) if c1 >= 0 else -1;
    let f2 = egraphFind(eg, c2) if c2 >= 0 else -1;
    if (f0 == r || f1 == r || f2 == r) continue;
    let c = defaultOpCost(op);
    if (f0 >= 0) c += egraphCost(eg, f0, depth + 1);
    if (f1 >= 0) c += egraphCost(eg, f1, depth + 1);
    if (f2 >= 0) c += egraphCost(eg, f2, depth + 1);
    if (c < best) best = c;
  }
  return best;
}

export function egraphBestNode(eg: EGraph, cid: i32, depth: i32): i32 {
  let r = egraphFind(eg, cid);
  if (r < 0) return -1;
  let bestIdx = -1;
  let bestCost = 100000;
  let cnt = eg.nodeCount;
  for (let i = 0; i < cnt; i += 1) {
    let op = 0;
    let c0 = -1;
    let c1 = -1;
    let c2 = -1;
    let ec = -1;
    unsafe {
      ec = egraphFind(eg, eg.nodeClass[i]);
      if (ec != r) continue;
      op = eg.nodeOp[i];
      c0 = eg.nodeC0[i];
      c1 = eg.nodeC1[i];
      c2 = eg.nodeC2[i];
    }
    if (op == EG_CONST || op == EG_VAR) return i;
    if (depth >= 12) continue;
    let f0 = egraphFind(eg, c0) if c0 >= 0 else -1;
    let f1 = egraphFind(eg, c1) if c1 >= 0 else -1;
    let f2 = egraphFind(eg, c2) if c2 >= 0 else -1;
    if (f0 == r || f1 == r || f2 == r) continue;
    let c = defaultOpCost(op);
    if (f0 >= 0) c += egraphCost(eg, f0, depth + 1);
    if (f1 >= 0) c += egraphCost(eg, f1, depth + 1);
    if (f2 >= 0) c += egraphCost(eg, f2, depth + 1);
    if (c < bestCost) {
      bestCost = c;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function egraphExtractStr(eg: EGraph, cid: i32, outBuf: ByteBuffer, depth: i32): void {
  let idx = egraphBestNode(eg, cid, depth);
  if (idx < 0) {
    outBuf.writeByte(63);
    return;
  }
  let op = 0;
  let c0 = -1;
  let c1 = -1;
  let c2 = -1;
  let imm: i64 = 0 as i64;
  unsafe {
    op = eg.nodeOp[idx];
    c0 = eg.nodeC0[idx];
    c1 = eg.nodeC1[idx];
    c2 = eg.nodeC2[idx];
    imm = eg.nodeImm[idx];
  }
  if (op == EG_CONST) {
    outBuf.writeDecimalI64(imm);
    return;
  }
  if (op == EG_VAR) {
    outBuf.writeByte(120 + ((imm as i32) & 7));
    return;
  }
  if (op == EG_NEG || op == EG_FNEG) {
    outBuf.writeString("(-" as u8*);
    egraphExtractStr(eg, c0, outBuf, depth + 1);
    outBuf.writeByte(41);
    return;
  }
  if (op == EG_BITNOT) {
    outBuf.writeString("(~" as u8*);
    egraphExtractStr(eg, c0, outBuf, depth + 1);
    outBuf.writeByte(41);
    return;
  }
  if (op == EG_FMA) {
    outBuf.writeString("fma(" as u8*);
    egraphExtractStr(eg, c0, outBuf, depth + 1);
    outBuf.writeString(", " as u8*);
    egraphExtractStr(eg, c1, outBuf, depth + 1);
    outBuf.writeString(", " as u8*);
    egraphExtractStr(eg, c2, outBuf, depth + 1);
    outBuf.writeByte(41);
    return;
  }
  outBuf.writeByte(40);
  egraphExtractStr(eg, c0, outBuf, depth + 1);
  if (op == EG_ADD || op == EG_FADD) outBuf.writeString(" + " as u8*);
  else if (op == EG_SUB || op == EG_FSUB) outBuf.writeString(" - " as u8*);
  else if (op == EG_MUL || op == EG_FMUL) outBuf.writeString(" * " as u8*);
  else if (op == EG_SDIV || op == EG_UDIV || op == EG_FDIV) outBuf.writeString(" / " as u8*);
  else if (op == EG_SREM || op == EG_UREM) outBuf.writeString(" % " as u8*);
  else if (op == EG_SHL) outBuf.writeString(" << " as u8*);
  else if (op == EG_LSHR || op == EG_ASHR) outBuf.writeString(" >> " as u8*);
  else if (op == EG_AND) outBuf.writeString(" & " as u8*);
  else if (op == EG_OR) outBuf.writeString(" | " as u8*);
  else if (op == EG_XOR) outBuf.writeString(" ^ " as u8*);
  else outBuf.writeString(" ? " as u8*);
  egraphExtractStr(eg, c1, outBuf, depth + 1);
  outBuf.writeByte(41);
}

export function egraphSimplifyConstExpr(op: i32, a: i64, b: i64): i32 {
  let eg = egraphNew();
  let ca = egraphAdd(eg, EG_CONST, -1, -1, a);
  let cb = egraphAdd(eg, EG_CONST, -1, -1, b);
  let node = egraphAdd(eg, op, ca, cb, 0 as i64);
  egraphSaturate(eg, 4);
  return egraphCost(eg, node, 0);
}
