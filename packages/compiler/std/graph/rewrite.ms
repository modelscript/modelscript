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
  nodesPtr: ptr<ENode>;
  nodeCount: i32;
  parentPtr: ptr<i32>;
  classCount: i32;
}

function enodeAt(eg: EGraph, idx: i32): ENode {
  return ((eg.nodesPtr as usize) + ((idx * sizeof(ENode)) as usize)) as ENode;
}

export function egraphNew(): EGraph {
  let eg: EGraph = stdAlloc(sizeof(EGraph)) as EGraph;
  eg.nodesPtr = stdAlloc(MAX_NODES * sizeof(ENode)) as ptr<ENode>;
  eg.nodeCount = 0;
  eg.parentPtr = stdAlloc(MAX_NODES * 4) as ptr<i32>;
  eg.classCount = 0;
  return eg;
}

export function egraphFind(eg: EGraph, id: i32): i32 {
  if (id < 0) return -1;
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

export function egraphAdd(eg: EGraph, op: i32, c0: i32, c1: i32, imm: i32): i32 {
  let r0: i32 = egraphFind(eg, c0);
  let r1: i32 = egraphFind(eg, c1);
  for (i in 0..eg.nodeCount) {
    let n: ENode = enodeAt(eg, i);
    if (n.op == op && egraphFind(eg, n.c0) == r0 && egraphFind(eg, n.c1) == r1 && n.imm == imm) {
      return egraphFind(eg, n.eclass);
    }
  }
  if (eg.nodeCount >= MAX_NODES) return 0;
  let cid: i32 = eg.classCount;
  eg.classCount += 1;
  eg.parentPtr[cid] = cid;
  let n: ENode = enodeAt(eg, eg.nodeCount);
  n.op = op;
  n.c0 = r0;
  n.c1 = r1;
  n.imm = imm;
  n.eclass = cid;
  eg.nodeCount += 1;
  return cid;
}

export function egraphUnion(eg: EGraph, a: i32, b: i32): i32 {
  let ra: i32 = egraphFind(eg, a);
  let rb: i32 = egraphFind(eg, b);
  if (ra == rb) return 0;
  if (ra < rb) eg.parentPtr[rb] = ra;
  else eg.parentPtr[ra] = rb;
  return 1;
}

export function egraphRebuild(eg: EGraph): void {
  for (i in 0..eg.nodeCount) {
    let n: ENode = enodeAt(eg, i);
    n.c0 = egraphFind(eg, n.c0);
    n.c1 = egraphFind(eg, n.c1);
    n.eclass = egraphFind(eg, n.eclass);
  }
}

function classHasConst(eg: EGraph, cid: i32, val: i32): i32 {
  let r: i32 = egraphFind(eg, cid);
  for (i in 0..eg.nodeCount) {
    let n: ENode = enodeAt(eg, i);
    if (egraphFind(eg, n.eclass) == r && n.op == EG_CONST && n.imm == val) return 1;
  }
  return 0;
}

export function egraphSaturate(eg: EGraph, maxIters: i32): i32 {
  let zeroId: i32 = egraphAdd(eg, EG_CONST, -1, -1, 0);
  let iters: i32 = 0;
  while (iters < maxIters) {
    let changed: i32 = 0;
    let cnt: i32 = eg.nodeCount;
    for (i in 0..cnt) {
      let n: ENode = enodeAt(eg, i);
      let ec: i32 = egraphFind(eg, n.eclass);
      if (n.op == EG_ADD) {
        if (classHasConst(eg, n.c1, 0) != 0) changed += egraphUnion(eg, ec, n.c0);
        if (classHasConst(eg, n.c0, 0) != 0) changed += egraphUnion(eg, ec, n.c1);
      } else if (n.op == EG_SUB) {
        if (classHasConst(eg, n.c1, 0) != 0) changed += egraphUnion(eg, ec, n.c0);
        if (egraphFind(eg, n.c0) == egraphFind(eg, n.c1)) changed += egraphUnion(eg, ec, zeroId);
      } else if (n.op == EG_MUL) {
        if (classHasConst(eg, n.c1, 1) != 0) changed += egraphUnion(eg, ec, n.c0);
        if (classHasConst(eg, n.c0, 1) != 0) changed += egraphUnion(eg, ec, n.c1);
        if (classHasConst(eg, n.c1, 0) != 0 || classHasConst(eg, n.c0, 0) != 0) {
          changed += egraphUnion(eg, ec, zeroId);
        }
      }
    }
    egraphRebuild(eg);
    iters += 1;
    if (changed == 0) break;
  }
  return iters;
}

export function egraphCost(eg: EGraph, cid: i32, depth: i32): i32 {
  if (depth > 12) return 10000;
  let r: i32 = egraphFind(eg, cid);
  let best: i32 = 100000;
  for (i in 0..eg.nodeCount) {
    let n: ENode = enodeAt(eg, i);
    if (egraphFind(eg, n.eclass) == r) {
      if (n.op == EG_CONST || n.op == EG_VAR) return 1;
      let f0: i32 = egraphFind(eg, n.c0);
      let f1: i32 = egraphFind(eg, n.c1);
      if (f0 == r || f1 == r) continue;
      let c: i32 = (3 if n.op == EG_MUL else 2) + egraphCost(eg, f0, depth + 1) + egraphCost(eg, f1, depth + 1);
      if (c < best) best = c;
    }
  }
  return best;
}

function bestNodeInClass(eg: EGraph, cid: i32, depth: i32): i32 {
  let r: i32 = egraphFind(eg, cid);
  let bestIdx: i32 = -1;
  let bestCost: i32 = 100000;
  for (i in 0..eg.nodeCount) {
    let n: ENode = enodeAt(eg, i);
    if (egraphFind(eg, n.eclass) == r) {
      if (n.op == EG_CONST || n.op == EG_VAR) return i;
      if (depth >= 12) continue;
      let f0: i32 = egraphFind(eg, n.c0);
      let f1: i32 = egraphFind(eg, n.c1);
      if (f0 == r || f1 == r) continue;
      let c: i32 = (3 if n.op == EG_MUL else 2) + egraphCost(eg, f0, depth + 1) + egraphCost(eg, f1, depth + 1);
      if (c < bestCost) { bestCost = c; bestIdx = i; }
    }
  }
  return bestIdx;
}

export function egraphExtractStr(eg: EGraph, cid: i32, outBuf: Buf, depth: i32): void {
  let idx: i32 = bestNodeInClass(eg, cid, depth);
  if (idx < 0) { bufStr(outBuf, "?"); return; }
  let n: ENode = enodeAt(eg, idx);
  if (n.op == EG_CONST) { bufI32(outBuf, n.imm); return; }
  if (n.op == EG_VAR) { bufByte(outBuf, 120 + (n.imm & 7)); return; }
  bufByte(outBuf, 40);
  egraphExtractStr(eg, n.c0, outBuf, depth + 1);
  if (n.op == EG_ADD) bufStr(outBuf, " + ");
  else if (n.op == EG_SUB) bufStr(outBuf, " - ");
  else if (n.op == EG_MUL) bufStr(outBuf, " * ");
  egraphExtractStr(eg, n.c1, outBuf, depth + 1);
  bufByte(outBuf, 41);
}

export function egraphSimplifyConstExpr(op: i32, a: i32, b: i32): i32 {
  let eg: EGraph = egraphNew();
  let ca: i32 = egraphAdd(eg, EG_CONST, -1, -1, a);
  let cb: i32 = egraphAdd(eg, EG_CONST, -1, -1, b);
  let node: i32 = egraphAdd(eg, op, ca, cb, 0);
  egraphSaturate(eg, 4);
  return egraphCost(eg, node, 0);
}

@unsafe
export function egraphMain(): i32 {
  stdArenaInit(32);
  let eg: EGraph = egraphNew();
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

  let out: Buf = bufNew(512);
  bufStr(out, "{\"costBefore\":"); bufI32(out, costBefore);
  bufStr(out, ",\"costAfter\":"); bufI32(out, costAfter);
  bufStr(out, ",\"iters\":"); bufI32(out, iters);
  bufStr(out, ",\"extracted\":\"");
  egraphExtractStr(eg, root, out, 0);
  bufStr(out, "\"}\n");
  host_print(out.data as usize, bufLen(out));
  return 0 if costAfter == 1 else 1;
}
