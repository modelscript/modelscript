// SPDX-License-Identifier: AGPL-3.0-or-later
// GC-free Memoized Domain & Equation Analysis Helpers
// Ported from `packages/runtime/src/workspace/query_domain_helpers.ts`.
import { sliceEq, stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import {
  queryBeginComputeWith,
  queryCheckMemoWith,
  queryEndCompute,
  queryGetInputPtr,
  queryHashLo,
  queryMemoValPtr,
} from "./query";

export const DOMAIN_Q_EQ_BALANCE: i32 = 30001;
export const DOMAIN_Q_ALG_LOOPS: i32 = 30002;
export const DOMAIN_Q_PHYS_PARITY: i32 = 30003;
export const DOMAIN_Q_GEOM_BIND: i32 = 30004;

// Returns 0 if balanced (varCount == eqCount), otherwise (varCount - eqCount).
export function checkEquationBalance(
  dbPtr: usize,
  symId: i32,
  varCount: i32,
  eqCount: i32
): i32 {
  if (dbPtr == 0) return varCount - eqCount;
  let argsHash: i32 = ((varCount * 16777619) ^ eqCount) & 2147483647;
  let hit: i32 = queryCheckMemoWith(dbPtr, DOMAIN_Q_EQ_BALANCE, symId, argsHash);
  if (hit >= 0) return load<i32>(queryMemoValPtr(dbPtr, hit));

  let m: i32 = queryBeginComputeWith(dbPtr, DOMAIN_Q_EQ_BALANCE, symId, argsHash);
  if (m < 0) return varCount - eqCount;
  queryGetInputPtr(dbPtr, symId);
  let diff: i32 = varCount - eqCount;
  let mark: usize = stdArenaMark();
  let buf: ptr<i32> = stdAlloc(4) as ptr<i32>;
  buf[0] = diff;
  queryEndCompute(dbPtr, m, buf as usize, 4);
  stdArenaReset(mark);
  return diff;
}

// Tarjan SCC over bipartite variable-equation incidence graph (`numNodes = numVars + numEqs`).
// Edges connect var `edgeVarPtr[e]` <-> eq `numVars + edgeEqPtr[e]`.
// Returns 1 if any non-trivial algebraic loop (SCC size >= 3 in bipartite graph) exists, 0 otherwise.
// Writes total non-trivial SCC count to `outSccCountPtr` (if non-null).
export function checkAlgebraicLoops(
  dbPtr: usize,
  symId: i32,
  numVars: i32,
  numEqs: i32,
  edgeVarPtr: ptr<i32>,
  edgeEqPtr: ptr<i32>,
  edgeCount: i32,
  outSccCountPtr: ptr<i32>
): i32 {
  let n: i32 = numVars + numEqs;
  if (n <= 0 || edgeCount <= 0 || edgeVarPtr == 0 || edgeEqPtr == 0) {
    if (outSccCountPtr != 0) outSccCountPtr[0] = 0;
    return 0;
  }
  let argsHash: i32 = (((numVars * 16777619) ^ (numEqs * 2654435761)) ^ edgeCount) & 2147483647;
  if (dbPtr != 0) {
    let hit: i32 = queryCheckMemoWith(dbPtr, DOMAIN_Q_ALG_LOOPS, symId, argsHash);
    if (hit >= 0) {
      let vp: usize = queryMemoValPtr(dbPtr, hit);
      if (outSccCountPtr != 0) outSccCountPtr[0] = load<i32>(vp + 4);
      return load<i32>(vp);
    }
  }

  let m: i32 = queryBeginComputeWith(dbPtr, DOMAIN_Q_ALG_LOOPS, symId, argsHash) if dbPtr != 0 else -1;
  if (dbPtr != 0 && symId > 0) queryGetInputPtr(dbPtr, symId);

  let mark: usize = stdArenaMark();
  let maxEdges: i32 = edgeCount * 2;
  let head: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let to: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  let next: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) head[i] = -1;

  let ec: i32 = 0;
  for (let e: i32 = 0; e < edgeCount; e++) {
    let v: i32 = edgeVarPtr[e];
    let q: i32 = edgeEqPtr[e];
    if (v >= 0 && v < numVars && q >= 0 && q < numEqs) {
      let u: i32 = numVars + q;
      to[ec] = u; next[ec] = head[v]; head[v] = ec; ec += 1;
      to[ec] = v; next[ec] = head[u]; head[u] = ec; ec += 1;
    }
  }

  // Iterative DFS / Tarjan SCC
  let idxArr: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let lowArr: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let onStack: ptr<u8> = stdAlloc(n) as ptr<u8>;
  let tarjanStk: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let dfsNode: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let dfsParent: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let dfsEdge: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) {
    idxArr[i] = -1;
    lowArr[i] = 0;
    onStack[i] = 0;
  }

  let curIndex: i32 = 0;
  let tTop: i32 = 0;
  let loopCount: i32 = 0;

  for (let root: i32 = 0; root < n; root++) {
    if (idxArr[root] >= 0) continue;
    let dTop: i32 = 0;
    dfsNode[0] = root;
    dfsParent[0] = -1;
    dfsEdge[0] = head[root];
    idxArr[root] = curIndex;
    lowArr[root] = curIndex;
    curIndex += 1;
    tarjanStk[tTop] = root;
    tTop += 1;
    onStack[root] = 1;
    dTop = 1;

    while (dTop > 0) {
      let f: i32 = dTop - 1;
      let u: i32 = dfsNode[f];
      let e: i32 = dfsEdge[f];
      if (e >= 0) {
        dfsEdge[f] = next[e];
        let w: i32 = to[e];
        if (w == dfsParent[f]) continue;
        if (idxArr[w] < 0) {
          idxArr[w] = curIndex;
          lowArr[w] = curIndex;
          curIndex += 1;
          tarjanStk[tTop] = w;
          tTop += 1;
          onStack[w] = 1;
          dfsNode[dTop] = w;
          dfsParent[dTop] = u;
          dfsEdge[dTop] = head[w];
          dTop += 1;
        } else if (onStack[w] != 0) {
          if (idxArr[w] < lowArr[u]) lowArr[u] = idxArr[w];
        }
      } else {
        if (lowArr[u] == idxArr[u]) {
          let sccSize: i32 = 0;
          while (tTop > 0) {
            tTop -= 1;
            let w: i32 = tarjanStk[tTop];
            onStack[w] = 0;
            sccSize += 1;
            if (w == u) break;
          }
          // In an undirected bipartite var-eq graph, a cycle has >= 4 nodes (>= 2 vars & >= 2 eqs)
          if (sccSize >= 4) loopCount += 1;
        }
        let p: i32 = dfsParent[f];
        if (p >= 0 && lowArr[u] < lowArr[p]) lowArr[p] = lowArr[u];
        dTop -= 1;
      }
    }
  }

  let hasLoop: i32 = 1 if loopCount > 0 else 0;
  if (outSccCountPtr != 0) outSccCountPtr[0] = loopCount;
  if (m >= 0) {
    let outBuf: ptr<i32> = stdAlloc(8) as ptr<i32>;
    outBuf[0] = hasLoop;
    outBuf[1] = loopCount;
    queryEndCompute(dbPtr, m, outBuf as usize, 8);
  }
  stdArenaReset(mark);
  return hasLoop;
}

export function computePhysicalQuantityParity(
  dbPtr: usize,
  modelicaSymId: i32,
  sysmlSymId: i32,
  unitAPtr: usize,
  unitALen: i32,
  unitBPtr: usize,
  unitBLen: i32
): i32 {
  let argsHash: i32 = sysmlSymId;
  if (unitAPtr != 0 && unitALen > 0) argsHash = argsHash ^ queryHashLo(unitAPtr, unitALen);
  if (unitBPtr != 0 && unitBLen > 0) argsHash = argsHash ^ (queryHashLo(unitBPtr, unitBLen) * 16777619);
  if (dbPtr != 0) {
    let hit: i32 = queryCheckMemoWith(dbPtr, DOMAIN_Q_PHYS_PARITY, modelicaSymId, argsHash);
    if (hit >= 0) return load<i32>(queryMemoValPtr(dbPtr, hit));
  }
  let m: i32 = queryBeginComputeWith(dbPtr, DOMAIN_Q_PHYS_PARITY, modelicaSymId, argsHash) if dbPtr != 0 else -1;
  if (dbPtr != 0) {
    if (modelicaSymId > 0) queryGetInputPtr(dbPtr, modelicaSymId);
    if (sysmlSymId > 0) queryGetInputPtr(dbPtr, sysmlSymId);
  }
  let ok: i32 = 1 if (unitALen == unitBLen && (unitALen == 0 || sliceEq(unitAPtr, unitALen, unitBPtr, unitBLen))) else 0;
  if (m >= 0) {
    let mark: usize = stdArenaMark();
    let buf: ptr<i32> = stdAlloc(4) as ptr<i32>;
    buf[0] = ok;
    queryEndCompute(dbPtr, m, buf as usize, 4);
    stdArenaReset(mark);
  }
  return ok;
}

export function computeGeometricShapeBinding(
  dbPtr: usize,
  cadSymId: i32,
  feaSymId: i32,
  shapeHashA: i32,
  shapeHashB: i32
): i32 {
  let argsHash: i32 = ((feaSymId * 16777619) ^ shapeHashA ^ shapeHashB) & 2147483647;
  if (dbPtr != 0) {
    let hit: i32 = queryCheckMemoWith(dbPtr, DOMAIN_Q_GEOM_BIND, cadSymId, argsHash);
    if (hit >= 0) return load<i32>(queryMemoValPtr(dbPtr, hit));
  }
  let m: i32 = queryBeginComputeWith(dbPtr, DOMAIN_Q_GEOM_BIND, cadSymId, argsHash) if dbPtr != 0 else -1;
  if (dbPtr != 0) {
    if (cadSymId > 0) queryGetInputPtr(dbPtr, cadSymId);
    if (feaSymId > 0) queryGetInputPtr(dbPtr, feaSymId);
  }
  let bound: i32 = 1 if (shapeHashA != 0 && shapeHashA == shapeHashB) else 0;
  if (m >= 0) {
    let mark: usize = stdArenaMark();
    let buf: ptr<i32> = stdAlloc(4) as ptr<i32>;
    buf[0] = bound;
    queryEndCompute(dbPtr, m, buf as usize, 4);
    stdArenaReset(mark);
  }
  return bound;
}
