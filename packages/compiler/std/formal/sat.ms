// SPDX-License-Identifier: AGPL-3.0-or-later
// DPLL SAT Solver with Unit Propagation & Backtracking for Formal Constraints.
import { stdAlloc } from "../alloc/arena";

export enum SatResult {
  Unsat = 0,
  Sat = 1,
  Unknown = 2,
}

export enum TriState {
  Unassigned = 0,
  True = 1,
  False = -1,
}

export struct SatSolver {
  numVars: i32;
  clauseCap: i32;
  clauseCount: i32;
  clausesPtr: usize;
  clauseLensPtr: usize;
  assignPtr: usize;

  fn create(numVars: i32): ptr<SatSolver> {
    return satNew(numVars) as ptr<SatSolver>;
  }

  fn addClause(self: ptr<SatSolver>, litsPtr: ptr<i32>, len: i32): bool {
    return satAddClause(self as usize, litsPtr, len);
  }

  fn solve(self: ptr<SatSolver>): SatResult {
    let r: i32 = satSolve(self as usize);
    return (r == 1 ? 1 : 0) as SatResult;
  }

  fn value(self: ptr<SatSolver>, varId: i32): TriState {
    let v: i32 = satModelVal(self as usize, varId);
    if (v == 1) return 1 as TriState;
    if (v == -1) return (-1) as TriState;
    return 0 as TriState;
  }
}

export function satNew(numVars: i32): usize {
  let nv: i32 = numVars > 0 ? numVars : 1;
  let sp: usize = stdAlloc(sizeof(SatSolver));
  let s: SatSolver = changetype<SatSolver>(sp);
  s.numVars = nv;
  s.clauseCap = 128;
  s.clauseCount = 0;
  s.clausesPtr = stdAlloc(s.clauseCap * 8);
  s.clauseLensPtr = stdAlloc(s.clauseCap * 4);
  s.assignPtr = stdAlloc((nv + 2) * 4);
  return sp;
}

@unsafe
export function satAddClause(sPtr: usize, litsPtr: ptr<i32>, len: i32): bool {
  if (sPtr == 0 || len <= 0) return false;
  let s: SatSolver = changetype<SatSolver>(sPtr);
  if (s.clauseCount >= s.clauseCap) {
    let newCap: i32 = s.clauseCap * 2;
    let newCP: usize = stdAlloc(newCap * 8);
    let newLP: usize = stdAlloc(newCap * 4);
    let oldL: ptr<i32> = s.clauseLensPtr as ptr<i32>;
    let newL: ptr<i32> = newLP as ptr<i32>;
    for (let i: i32 = 0; i < s.clauseCount; i++) {
      store<i64>(newCP + ((i * 8) as usize), load<i64>(s.clausesPtr + ((i * 8) as usize)));
      newL[i] = oldL[i];
    }
    s.clausesPtr = newCP;
    s.clauseLensPtr = newLP;
    s.clauseCap = newCap;
  }
  let copyPtr: usize = stdAlloc(len * 4);
  let dst: ptr<i32> = copyPtr as ptr<i32>;
  for (let i: i32 = 0; i < len; i++) {
    dst[i] = litsPtr[i];
  }
  let lArr: ptr<i32> = s.clauseLensPtr as ptr<i32>;
  store<i64>(s.clausesPtr + ((s.clauseCount * 8) as usize), copyPtr as i64);
  lArr[s.clauseCount] = len;
  s.clauseCount += 1;
  return true;
}

@unsafe
function unitPropagate(s: SatSolver): bool {
  let lens: ptr<i32> = s.clauseLensPtr as ptr<i32>;
  let assign: ptr<i32> = s.assignPtr as ptr<i32>;
  let changed: bool = true;

  while (changed) {
    changed = false;
    for (let ci: i32 = 0; ci < s.clauseCount; ci++) {
      let lits: ptr<i32> = (load<i64>(s.clausesPtr + ((ci * 8) as usize)) as usize) as ptr<i32>;
      let clen: i32 = lens[ci];
      let satisfied: bool = false;
      let unassignedCnt: i32 = 0;
      let unitLit: i32 = 0;

      for (let li: i32 = 0; li < clen; li++) {
        let lit: i32 = lits[li];
        let v: i32 = lit >= 0 ? lit : -lit;
        if (v < 1 || v > s.numVars) continue;
        let av: i32 = assign[v];
        if (av == 0) {
          unassignedCnt += 1;
          unitLit = lit;
        } else if ((lit > 0 && av == 1) || (lit < 0 && av == -1)) {
          satisfied = true;
          break;
        }
      }

      if (satisfied) continue;
      if (unassignedCnt == 0) return false;
      if (unassignedCnt == 1) {
        let uv: i32 = unitLit >= 0 ? unitLit : -unitLit;
        assign[uv] = unitLit > 0 ? 1 : -1;
        changed = true;
      }
    }
  }
  return true;
}

function dpllSolve(s: SatSolver): i32 {
  if (!unitPropagate(s)) return 0;

  let assign: ptr<i32> = s.assignPtr as ptr<i32>;
  let pick: i32 = 0;
  for (let v: i32 = 1; v <= s.numVars; v++) {
    if (assign[v] == 0) {
      pick = v;
      break;
    }
  }
  if (pick == 0) return 1;

  let snapBytes: i32 = (s.numVars + 2) * 4;
  let snap: ptr<i32> = stdAlloc(snapBytes) as ptr<i32>;
  for (let v: i32 = 0; v <= s.numVars; v++) snap[v] = assign[v];

  assign[pick] = 1;
  if (dpllSolve(s) == 1) return 1;

  for (let v: i32 = 0; v <= s.numVars; v++) assign[v] = snap[v];
  assign[pick] = -1;
  if (dpllSolve(s) == 1) return 1;

  for (let v: i32 = 0; v <= s.numVars; v++) assign[v] = snap[v];
  return 0;
}

// Run DPLL solver. Returns 1 if satisfiable (model saved in assignPtr), 0 if unsatisfiable.
export function satSolve(sPtr: usize): i32 {
  if (sPtr == 0) return 0;
  let s: SatSolver = changetype<SatSolver>(sPtr);
  let assign: ptr<i32> = s.assignPtr as ptr<i32>;
  for (let v: i32 = 0; v <= s.numVars; v++) assign[v] = 0;
  return dpllSolve(s);
}

export function satModelVal(sPtr: usize, varId: i32): i32 {
  if (sPtr == 0) return 0;
  let s: SatSolver = changetype<SatSolver>(sPtr);
  if (varId < 1 || varId > s.numVars) return 0;
  let assign: ptr<i32> = s.assignPtr as ptr<i32>;
  return assign[varId];
}
