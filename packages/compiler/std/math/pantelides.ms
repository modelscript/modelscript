// SPDX-License-Identifier: AGPL-3.0-or-later
// Pantelides Structural Singularity & Index-Reduction Matching Engine for DAEs.
import { stdAlloc } from "../alloc/arena";

export struct PantelidesGraph {
  numEqs: i32;
  numVars: i32;
  adjPtr: usize;     // numEqs * numVars i32 incidence matrix
  varDerPtr: usize;  // varDer[v] = derivative var id (or -1)
  assignPtr: usize;  // assign[v] = equation assigned to var v (or -1)
}

export function pantelidesNew(numEqs: i32, numVars: i32): usize {
  let ne: i32 = numEqs > 0 ? numEqs : 1;
  let nv: i32 = numVars > 0 ? numVars : 1;
  let gp: usize = stdAlloc(sizeof(PantelidesGraph));
  let g: PantelidesGraph = changetype<PantelidesGraph>(gp);
  g.numEqs = ne;
  g.numVars = nv;
  g.adjPtr = stdAlloc(ne * nv * 4);
  g.varDerPtr = stdAlloc(nv * 4);
  g.assignPtr = stdAlloc(nv * 4);
  let vd: ptr<i32> = g.varDerPtr as ptr<i32>;
  let asg: ptr<i32> = g.assignPtr as ptr<i32>;
  for (let v: i32 = 0; v < nv; v++) {
    vd[v] = -1;
    asg[v] = -1;
  }
  return gp;
}

export function pantelidesAddIncidence(gPtr: usize, eqId: i32, varId: i32): void {
  if (gPtr == 0) return;
  let g: PantelidesGraph = changetype<PantelidesGraph>(gPtr);
  if (eqId < 0 || varId < 0 || eqId >= g.numEqs || varId >= g.numVars) return;
  let adj: ptr<i32> = g.adjPtr as ptr<i32>;
  adj[eqId * g.numVars + varId] = 1;
}

export function pantelidesSetDer(gPtr: usize, varId: i32, derVarId: i32): void {
  if (gPtr == 0) return;
  let g: PantelidesGraph = changetype<PantelidesGraph>(gPtr);
  if (varId < 0 || varId >= g.numVars) return;
  let vd: ptr<i32> = g.varDerPtr as ptr<i32>;
  vd[varId] = derVarId;
}

export function pantelidesAugment(
  gPtr: usize,
  eqId: i32,
  visitedEq: ptr<i32>,
  visitedVar: ptr<i32>
): bool {
  if (gPtr == 0) return false;
  let g: PantelidesGraph = changetype<PantelidesGraph>(gPtr);
  if (visitedEq[eqId] != 0) return false;
  visitedEq[eqId] = 1;

  let adj: ptr<i32> = g.adjPtr as ptr<i32>;
  let vd: ptr<i32> = g.varDerPtr as ptr<i32>;
  let asg: ptr<i32> = g.assignPtr as ptr<i32>;

  // Direct match to an unmatched variable (prefer highest-differentiation / un-derived first)
  for (let v: i32 = 0; v < g.numVars; v++) {
    if (adj[eqId * g.numVars + v] != 0 && vd[v] < 0) {
      if (asg[v] < 0) {
        asg[v] = eqId;
        return true;
      }
    }
  }
  // Augment through assigned variables
  for (let v: i32 = 0; v < g.numVars; v++) {
    if (adj[eqId * g.numVars + v] != 0 && vd[v] < 0 && visitedVar[v] == 0) {
      visitedVar[v] = 1;
      let prevEq: i32 = asg[v];
      if (prevEq < 0 || pantelidesAugment(gPtr, prevEq, visitedEq, visitedVar)) {
        asg[v] = eqId;
        return true;
      }
    }
  }
  return false;
}

// Check structural DAE regularity via augmenting-path bipartite matching.
// Returns 0 if every equation matches cleanly; otherwise returns count of structurally singular equations.
export function pantelidesStructuralIndex(gPtr: usize): i32 {
  if (gPtr == 0) return -1;
  let g: PantelidesGraph = changetype<PantelidesGraph>(gPtr);
  let asg: ptr<i32> = g.assignPtr as ptr<i32>;
  for (let v: i32 = 0; v < g.numVars; v++) asg[v] = -1;

  let visEq: ptr<i32> = stdAlloc((g.numEqs + 2) * 4) as ptr<i32>;
  let visVar: ptr<i32> = stdAlloc((g.numVars + 2) * 4) as ptr<i32>;
  let singularCnt: i32 = 0;

  for (let eq: i32 = 0; eq < g.numEqs; eq++) {
    for (let i: i32 = 0; i < g.numEqs; i++) visEq[i] = 0;
    for (let v: i32 = 0; v < g.numVars; v++) visVar[v] = 0;
    if (!pantelidesAugment(gPtr, eq, visEq, visVar)) {
      singularCnt += 1;
    }
  }
  return singularCnt;
}
