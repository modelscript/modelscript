// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D: Linear-memory Union-Find E-Graph & Algebraic Rewrite Engine.
// Supports equality saturation for @symbolic DAE simplification & IR optimization.
import { stdAlloc, stdArenaInit, host_print } from "../alloc/arena";
import { Buf, bufByte, bufI32, bufLen, bufNew, bufStr } from "../../src/buf";

export const EG_VAR: i32 = 1;
export const EG_CONST: i32 = 2;
export const EG_ADD: i32 = 3;
export const EG_SUB: i32 = 4;
export const EG_MUL: i32 = 5;

const MAX_NODES: i32 = 512;

export struct ENode {
  op: i32;
  c0: i32;
  c1: i32;
  imm: i32;
  eclass: i32;
}

export struct EGraph {
  nodesPtr: usize;
  nodeCount: i32;
  parentPtr: ptr<i32>;
  classCount: i32;
}

export fn egraphNew(): usize {
  let eg: EGraph = changetype<EGraph>(stdAlloc(sizeof(EGraph)));
  eg.nodesPtr = stdAlloc(MAX_NODES * sizeof(ENode));
  eg.nodeCount = 0;
  eg.parentPtr = stdAlloc(MAX_NODES * 4) as ptr<i32>;
  eg.classCount = 0;
  return eg as usize;
}

export fn egraphFind(egPtr: usize, id: i32): i32 {
  if (id < 0) return -1;
  let eg: EGraph = changetype<EGraph>(egPtr);
  let cur: i32 = id;
  while (eg.parentPtr[cur] != cur) cur = eg.parentPtr[cur];
  let root: i32 = cur;
  cur = id;
  while (eg.parentPtr[cur] != root) {
    let nxt: i32 = eg.parentPtr[cur];
    eg.parentPtr[cur] = root;
    cur = nxt;
  }
  return root;
}

export fn egraphAdd(egPtr: usize, op: i32, c0: i32, c1: i32, imm: i32): i32 {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let r0: i32 = egraphFind(egPtr, c0);
  let r1: i32 = egraphFind(egPtr, c1);
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    if (n.op == op && egraphFind(egPtr, n.c0) == r0 && egraphFind(egPtr, n.c1) == r1 && n.imm == imm) {
      return egraphFind(egPtr, n.eclass);
    }
  }
  if (eg.nodeCount >= MAX_NODES) return 0;
  let cid: i32 = eg.classCount;
  eg.classCount += 1;
  eg.parentPtr[cid] = cid;
  let n: ENode = changetype<ENode>(eg.nodesPtr + ((eg.nodeCount * sizeof(ENode)) as usize));
  n.op = op;
  n.c0 = r0;
  n.c1 = r1;
  n.imm = imm;
  n.eclass = cid;
  eg.nodeCount += 1;
  return cid;
}

export fn egraphUnion(egPtr: usize, a: i32, b: i32): i32 {
  let ra: i32 = egraphFind(egPtr, a);
  let rb: i32 = egraphFind(egPtr, b);
  if (ra == rb) return 0;
  let eg: EGraph = changetype<EGraph>(egPtr);
  if (ra < rb) eg.parentPtr[rb] = ra;
  else eg.parentPtr[ra] = rb;
  return 1;
}

export fn egraphRebuild(egPtr: usize): void {
  let eg: EGraph = changetype<EGraph>(egPtr);
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    n.c0 = egraphFind(egPtr, n.c0);
    n.c1 = egraphFind(egPtr, n.c1);
    n.eclass = egraphFind(egPtr, n.eclass);
  }
}

function classHasConst(egPtr: usize, cid: i32, val: i32): i32 {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let r: i32 = egraphFind(egPtr, cid);
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    if (egraphFind(egPtr, n.eclass) == r && n.op == EG_CONST && n.imm == val) return 1;
  }
  return 0;
}

export fn egraphSaturate(egPtr: usize, maxIters: i32): i32 {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let zeroId: i32 = egraphAdd(egPtr, EG_CONST, -1, -1, 0);
  let iters: i32 = 0;
  while (iters < maxIters) {
    let changed: i32 = 0;
    let cnt: i32 = eg.nodeCount;
    for (let i: i32 = 0; i < cnt; i++) {
      let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
      let ec: i32 = egraphFind(egPtr, n.eclass);
      if (n.op == EG_ADD) {
        if (classHasConst(egPtr, n.c1, 0) != 0) changed += egraphUnion(egPtr, ec, n.c0);
        if (classHasConst(egPtr, n.c0, 0) != 0) changed += egraphUnion(egPtr, ec, n.c1);
      } else if (n.op == EG_SUB) {
        if (classHasConst(egPtr, n.c1, 0) != 0) changed += egraphUnion(egPtr, ec, n.c0);
        if (egraphFind(egPtr, n.c0) == egraphFind(egPtr, n.c1)) changed += egraphUnion(egPtr, ec, zeroId);
      } else if (n.op == EG_MUL) {
        if (classHasConst(egPtr, n.c1, 1) != 0) changed += egraphUnion(egPtr, ec, n.c0);
        if (classHasConst(egPtr, n.c0, 1) != 0) changed += egraphUnion(egPtr, ec, n.c1);
        if (classHasConst(egPtr, n.c1, 0) != 0 || classHasConst(egPtr, n.c0, 0) != 0) {
          changed += egraphUnion(egPtr, ec, zeroId);
        }
      }
    }
    egraphRebuild(egPtr);
    iters += 1;
    if (changed == 0) break;
  }
  return iters;
}

export fn egraphCost(egPtr: usize, cid: i32, depth: i32): i32 {
  if (depth > 12) return 10000;
  let eg: EGraph = changetype<EGraph>(egPtr);
  let r: i32 = egraphFind(egPtr, cid);
  let best: i32 = 100000;
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    if (egraphFind(egPtr, n.eclass) == r) {
      if (n.op == EG_CONST || n.op == EG_VAR) return 1;
      let f0: i32 = egraphFind(egPtr, n.c0);
      let f1: i32 = egraphFind(egPtr, n.c1);
      if (f0 == r || f1 == r) continue;
      let c: i32 = (n.op == EG_MUL ? 3 : 2) + egraphCost(egPtr, f0, depth + 1) + egraphCost(egPtr, f1, depth + 1);
      if (c < best) best = c;
    }
  }
  return best;
}

function bestNodeInClass(egPtr: usize, cid: i32, depth: i32): i32 {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let r: i32 = egraphFind(egPtr, cid);
  let bestIdx: i32 = -1;
  let bestCost: i32 = 100000;
  for (let i: i32 = 0; i < eg.nodeCount; i++) {
    let n: ENode = changetype<ENode>(eg.nodesPtr + ((i * sizeof(ENode)) as usize));
    if (egraphFind(egPtr, n.eclass) == r) {
      if (n.op == EG_CONST || n.op == EG_VAR) return i;
      if (depth >= 12) continue;
      let f0: i32 = egraphFind(egPtr, n.c0);
      let f1: i32 = egraphFind(egPtr, n.c1);
      if (f0 == r || f1 == r) continue;
      let c: i32 = (n.op == EG_MUL ? 3 : 2) + egraphCost(egPtr, f0, depth + 1) + egraphCost(egPtr, f1, depth + 1);
      if (c < bestCost) { bestCost = c; bestIdx = i; }
    }
  }
  return bestIdx;
}

export fn egraphExtractStr(egPtr: usize, cid: i32, outBuf: usize, depth: i32): void {
  let eg: EGraph = changetype<EGraph>(egPtr);
  let idx: i32 = bestNodeInClass(egPtr, cid, depth);
  if (idx < 0) { bufStr(outBuf, "?"); return; }
  let n: ENode = changetype<ENode>(eg.nodesPtr + ((idx * sizeof(ENode)) as usize));
  if (n.op == EG_CONST) { bufI32(outBuf, n.imm); return; }
  if (n.op == EG_VAR) { bufByte(outBuf, 120 + (n.imm & 7)); return; }
  bufByte(outBuf, 40);
  egraphExtractStr(egPtr, n.c0, outBuf, depth + 1);
  if (n.op == EG_ADD) bufStr(outBuf, " + ");
  else if (n.op == EG_SUB) bufStr(outBuf, " - ");
  else if (n.op == EG_MUL) bufStr(outBuf, " * ");
  egraphExtractStr(egPtr, n.c1, outBuf, depth + 1);
  bufByte(outBuf, 41);
}

export fn egraphSimplifyConstExpr(op: i32, a: i32, b: i32): i32 {
  let eg: usize = egraphNew();
  let ca: i32 = egraphAdd(eg, EG_CONST, -1, -1, a);
  let cb: i32 = egraphAdd(eg, EG_CONST, -1, -1, b);
  let node: i32 = egraphAdd(eg, op, ca, cb, 0);
  egraphSaturate(eg, 4);
  return egraphCost(eg, node, 0);
}

@unsafe
export fn egraphMain(): i32 {
  stdArenaInit(32);
  let eg: usize = egraphNew();
  let x: i32 = egraphAdd(eg, EG_VAR, -1, -1, 0);
  let y: i32 = egraphAdd(eg, EG_VAR, -1, -1, 1);
  let z: i32 = egraphAdd(eg, EG_VAR, -1, -1, 2);
  let c0: i32 = egraphAdd(eg, EG_CONST, -1, -1, 0);
  let c1: i32 = egraphAdd(eg, EG_CONST, -1, -1, 1);

  // Build ((x * 1) + 0) + ((y - y) + (z * 0)) -> simplifies to `x` (cost 1)!
  let xm1: i32 = egraphAdd(eg, EG_MUL, x, c1, 0);
  let left: i32 = egraphAdd(eg, EG_ADD, xm1, c0, 0);
  let ymy: i32 = egraphAdd(eg, EG_SUB, y, y, 0);
  let zm0: i32 = egraphAdd(eg, EG_MUL, z, c0, 0);
  let right: i32 = egraphAdd(eg, EG_ADD, ymy, zm0, 0);
  let root: i32 = egraphAdd(eg, EG_ADD, left, right, 0);

  let costBefore: i32 = egraphCost(eg, root, 0);
  let iters: i32 = egraphSaturate(eg, 8);
  let costAfter: i32 = egraphCost(eg, root, 0);

  let out: usize = bufNew(512);
  bufStr(out, "{\"costBefore\":"); bufI32(out, costBefore);
  bufStr(out, ",\"costAfter\":"); bufI32(out, costAfter);
  bufStr(out, ",\"iters\":"); bufI32(out, iters);
  bufStr(out, ",\"extracted\":\"");
  egraphExtractStr(eg, root, out, 0);
  bufStr(out, "\"}\n");
  host_print(changetype<Buf>(out).data as usize, bufLen(out));
  return costAfter == 1 ? 0 : 1;
}
