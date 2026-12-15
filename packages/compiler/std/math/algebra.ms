// SPDX-License-Identifier: AGPL-3.0-or-later
// Symbolic Algebraic Equation Inversion & Variable Isolation Engine.
import { stdAlloc } from "../alloc/arena";

export const ALG_CONST: i32 = 1;
export const ALG_VAR: i32 = 2;
export const ALG_ADD: i32 = 3;
export const ALG_SUB: i32 = 4;
export const ALG_MUL: i32 = 5;
export const ALG_DIV: i32 = 6;
export const ALG_NEG: i32 = 7;

export struct AlgNode {
  kind: i32;
  varId: i32;
  left: i32;
  right: i32;
  val: f64;
}

export struct AlgArena {
  nodesPtr: usize;
  count: i32;
  cap: i32;
}

export function algNewArena(cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 128;
  let ap: usize = stdAlloc(sizeof(AlgArena));
  let a: AlgArena = changetype<AlgArena>(ap);
  a.cap = c;
  a.count = 0;
  a.nodesPtr = stdAlloc(c * sizeof(AlgNode));
  return ap;
}

function addAlgNode(aPtr: usize, kind: i32, varId: i32, left: i32, right: i32, val: f64): i32 {
  let a: AlgArena = changetype<AlgArena>(aPtr);
  if (a.count >= a.cap) return -1;
  let id: i32 = a.count;
  let n: AlgNode = changetype<AlgNode>(a.nodesPtr + ((id * sizeof(AlgNode)) as usize));
  n.kind = kind;
  n.varId = varId;
  n.left = left;
  n.right = right;
  n.val = val;
  a.count += 1;
  return id;
}

function getAlgNode(aPtr: usize, id: i32): AlgNode {
  let a: AlgArena = changetype<AlgArena>(aPtr);
  return changetype<AlgNode>(a.nodesPtr + ((id * sizeof(AlgNode)) as usize));
}

export function algConst(aPtr: usize, val: f64): i32 {
  return addAlgNode(aPtr, ALG_CONST, -1, -1, -1, val);
}

export function algVar(aPtr: usize, varId: i32): i32 {
  return addAlgNode(aPtr, ALG_VAR, varId, -1, -1, 0.0);
}

export function algBin(aPtr: usize, kind: i32, left: i32, right: i32): i32 {
  return addAlgNode(aPtr, kind, -1, left, right, 0.0);
}

export function algNeg(aPtr: usize, inner: i32): i32 {
  return addAlgNode(aPtr, ALG_NEG, -1, inner, -1, 0.0);
}

export function algContainsVar(aPtr: usize, exprId: i32, varId: i32): bool {
  if (exprId < 0) return false;
  let n: AlgNode = getAlgNode(aPtr, exprId);
  if (n.kind == ALG_CONST) return false;
  if (n.kind == ALG_VAR) return n.varId == varId;
  if (n.kind == ALG_NEG) return algContainsVar(aPtr, n.left, varId);
  return algContainsVar(aPtr, n.left, varId) || algContainsVar(aPtr, n.right, varId);
}

function isolateLeft(aPtr: usize, lhsId: i32, rhsId: i32, targetVar: i32): i32 {
  if (lhsId < 0 || rhsId < 0) return -1;
  let n: AlgNode = getAlgNode(aPtr, lhsId);
  if (n.kind == ALG_VAR) {
    return n.varId == targetVar ? rhsId : -1;
  }
  if (n.kind == ALG_NEG) {
    return isolateLeft(aPtr, n.left, algNeg(aPtr, rhsId), targetVar);
  }
  let inL: bool = algContainsVar(aPtr, n.left, targetVar);
  let inR: bool = algContainsVar(aPtr, n.right, targetVar);
  if (inL == inR) return -1;

  if (n.kind == ALG_ADD) {
    if (inL) return isolateLeft(aPtr, n.left, algBin(aPtr, ALG_SUB, rhsId, n.right), targetVar);
    return isolateLeft(aPtr, n.right, algBin(aPtr, ALG_SUB, rhsId, n.left), targetVar);
  }
  if (n.kind == ALG_SUB) {
    if (inL) return isolateLeft(aPtr, n.left, algBin(aPtr, ALG_ADD, rhsId, n.right), targetVar);
    return isolateLeft(aPtr, n.right, algBin(aPtr, ALG_SUB, n.left, rhsId), targetVar);
  }
  if (n.kind == ALG_MUL) {
    if (inL) return isolateLeft(aPtr, n.left, algBin(aPtr, ALG_DIV, rhsId, n.right), targetVar);
    return isolateLeft(aPtr, n.right, algBin(aPtr, ALG_DIV, rhsId, n.left), targetVar);
  }
  if (n.kind == ALG_DIV) {
    if (inL) return isolateLeft(aPtr, n.left, algBin(aPtr, ALG_MUL, rhsId, n.right), targetVar);
    return isolateLeft(aPtr, n.right, algBin(aPtr, ALG_DIV, n.left, rhsId), targetVar);
  }
  return -1;
}

// Isolate `targetVar` from `lhsId = rhsId` (where targetVar appears linearly once).
// Returns isolated RHS expression ID, or -1 if unsolvable linearly.
export function algIsolateVar(aPtr: usize, lhsId: i32, rhsId: i32, targetVar: i32): i32 {
  let inL: bool = algContainsVar(aPtr, lhsId, targetVar);
  let inR: bool = algContainsVar(aPtr, rhsId, targetVar);
  if (inL == inR) return -1;
  if (inL) return isolateLeft(aPtr, lhsId, rhsId, targetVar);
  return isolateLeft(aPtr, rhsId, lhsId, targetVar);
}

export function algEval(aPtr: usize, exprId: i32, envVals: ptr<f64>): f64 {
  if (exprId < 0) return 0.0;
  let n: AlgNode = getAlgNode(aPtr, exprId);
  if (n.kind == ALG_CONST) return n.val;
  if (n.kind == ALG_VAR) return envVals[n.varId];
  if (n.kind == ALG_NEG) return -algEval(aPtr, n.left, envVals);
  let lv: f64 = algEval(aPtr, n.left, envVals);
  let rv: f64 = algEval(aPtr, n.right, envVals);
  if (n.kind == ALG_ADD) return lv + rv;
  if (n.kind == ALG_SUB) return lv - rv;
  if (n.kind == ALG_MUL) return lv * rv;
  if (n.kind == ALG_DIV) return lv / rv;
  return 0.0;
}
