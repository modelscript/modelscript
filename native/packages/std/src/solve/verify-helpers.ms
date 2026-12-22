// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact self-contained Octagon abstract domain and DPLL SAT helpers
// (`@modelscript/std/solve/verify-helpers`) so `std/solve` does not import compiler internals.

import { alloc } from "../mem/arena";

export const OCT_INF: i32 = 1000000000;

function floorDiv2(val: i32): i32 {
  if (val >= 0) return val / 2;
  return (val - 1) / 2;
}

export class Octagon {
  numVars: i32;
  dim: i32;
  mat: i32*;

  constructor(numVars: i32) {
    let nv: i32 = numVars if numVars > 0 else 1;
    let d: i32 = nv * 2;
    this.numVars = nv;
    this.dim = d;
    unsafe {
      let m: i32* = alloc((d * d) as usize * 4usize) as i32*;
      for (let i: i32 = 0; i < d; i += 1) {
        for (let j: i32 = 0; j < d; j += 1) {
          m[i * d + j] = 0 if i == j else OCT_INF;
        }
      }
      this.mat = m;
    }
  }
}

export function octNew(numVars: i32): Octagon {
  return new Octagon(numVars);
}

export function octAddConstraint(o: Octagon, i: i32, j: i32, c: i32): void {
  unsafe {
    if ((o as usize) == 0) return;
  }
  if (i < 0 || j < 0 || i >= o.dim || j >= o.dim) return;
  let d: i32 = o.dim;
  unsafe {
    let m: i32* = o.mat;
    let idx1: i32 = i * d + j;
    if (c < m[idx1]) m[idx1] = c;
    let bi: i32 = j ^ 1;
    let bj: i32 = i ^ 1;
    let idx2: i32 = bi * d + bj;
    if (c < m[idx2]) m[idx2] = c;
  }
}

// x_v <= c  =>  +x_v - (-x_v) <= 2*c
export function octAddUpper(o: Octagon, v: i32, c: i32): void {
  octAddConstraint(o, v * 2 + 1, v * 2, c * 2);
}

// x_v >= c  =>  -x_v - (+x_v) <= -2*c
export function octAddLower(o: Octagon, v: i32, c: i32): void {
  octAddConstraint(o, v * 2, v * 2 + 1, -2 * c);
}

// x_v - x_u <= c
export function octAddDiff(o: Octagon, v: i32, u: i32, c: i32): void {
  octAddConstraint(o, u * 2, v * 2, c);
}

// Strong Floyd-Warshall + Mine tightening closure. Returns false if inconsistent.
export function octClose(o: Octagon): bool {
  unsafe {
    if ((o as usize) == 0) return false;
  }
  let d: i32 = o.dim;
  let halfInf: i32 = OCT_INF / 2;
  unsafe {
    let m: i32* = o.mat;
    for (let k: i32 = 0; k < d; k += 1) {
      for (let i: i32 = 0; i < d; i += 1) {
        let mik: i32 = m[i * d + k];
        if (mik >= halfInf) continue;
        for (let j: i32 = 0; j < d; j += 1) {
          let mkj: i32 = m[k * d + j];
          if (mkj >= halfInf) continue;
          let cand: i32 = mik + mkj;
          let idx: i32 = i * d + j;
          if (cand < m[idx]) m[idx] = cand;
        }
      }
    }

    for (let i: i32 = 0; i < d; i += 1) {
      let bi: i32 = m[i * d + (i ^ 1)];
      if (bi >= halfInf) continue;
      for (let j: i32 = 0; j < d; j += 1) {
        let bj: i32 = m[(j ^ 1) * d + j];
        if (bj >= halfInf) continue;
        let tightened: i32 = floorDiv2(bi + bj);
        let idx: i32 = i * d + j;
        if (tightened < m[idx]) m[idx] = tightened;
      }
    }

    for (let i: i32 = 0; i < d; i += 1) {
      if (m[i * d + i] < 0) return false;
    }
  }
  return true;
}

export function octGet(o: Octagon, i: i32, j: i32): i32 {
  unsafe {
    if ((o as usize) == 0) return OCT_INF;
  }
  if (i < 0 || j < 0 || i >= o.dim || j >= o.dim) return OCT_INF;
  unsafe {
    return o.mat[i * o.dim + j];
  }
}

export function octUpperBound(o: Octagon, v: i32): i32 {
  let raw: i32 = octGet(o, v * 2 + 1, v * 2);
  if (raw >= OCT_INF / 2) return OCT_INF;
  return floorDiv2(raw);
}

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

export class SatSolver {
  numVars: i32;
  clauseCap: i32;
  clauseCount: i32;
  clauses: usize*;
  clauseLens: i32*;
  assign: i32*;

  constructor(numVars: i32) {
    let nv: i32 = numVars if numVars > 0 else 1;
    let cCap: i32 = 128;
    this.numVars = nv;
    this.clauseCap = cCap;
    this.clauseCount = 0;
    unsafe {
      this.clauses = alloc((cCap as usize) * sizeof(usize) as usize) as usize*;
      this.clauseLens = alloc((cCap as usize) * 4usize) as i32*;
      this.assign = alloc(((nv + 2) as usize) * 4usize) as i32*;
    }
  }
}

export function satNew(numVars: i32): SatSolver {
  return new SatSolver(numVars);
}

export function satAddClause(s: SatSolver, lits: i32*, len: i32): bool {
  unsafe {
    if ((s as usize) == 0 || (lits as usize) == 0 || len <= 0) return false;
  }
  if (s.clauseCount >= s.clauseCap) {
    let newCap: i32 = s.clauseCap * 2;
    unsafe {
      let newCP: usize* = alloc((newCap as usize) * sizeof(usize) as usize) as usize*;
      let newL: i32* = alloc((newCap as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < s.clauseCount; i += 1) {
        newCP[i] = s.clauses[i];
        newL[i] = s.clauseLens[i];
      }
      s.clauses = newCP;
      s.clauseLens = newL;
    }
    s.clauseCap = newCap;
  }
  unsafe {
    let copyPtr: usize = alloc((len as usize) * 4usize);
    let dst: i32* = copyPtr as i32*;
    for (let i: i32 = 0; i < len; i += 1) {
      dst[i] = lits[i];
    }
    s.clauses[s.clauseCount] = copyPtr;
    s.clauseLens[s.clauseCount] = len;
  }
  s.clauseCount += 1;
  return true;
}

function unitPropagate(s: SatSolver): bool {
  let changed: bool = true;
  unsafe {
    let lens: i32* = s.clauseLens;
    let assign: i32* = s.assign;
    while (changed) {
      changed = false;
      for (let ci: i32 = 0; ci < s.clauseCount; ci += 1) {
        let lits: i32* = s.clauses[ci] as i32*;
        let clen: i32 = lens[ci];
        let satisfied: bool = false;
        let unassignedCnt: i32 = 0;
        let unitLit: i32 = 0;

        for (let li: i32 = 0; li < clen; li += 1) {
          let lit: i32 = lits[li];
          let v: i32 = lit if lit >= 0 else -lit;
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
          let uv: i32 = unitLit if unitLit >= 0 else -unitLit;
          assign[uv] = 1 if unitLit > 0 else -1;
          changed = true;
        }
      }
    }
  }
  return true;
}

function dpllSearch(s: SatSolver): i32 {
  if (!unitPropagate(s)) return 0;

  let pick: i32 = 0;
  unsafe {
    let assign: i32* = s.assign;
    for (let v: i32 = 1; v <= s.numVars; v += 1) {
      if (assign[v] == 0) {
        pick = v;
        break;
      }
    }
    if (pick == 0) return 1;

    let snapBytes: usize = ((s.numVars + 2) as usize) * 4usize;
    let snap: i32* = alloc(snapBytes) as i32*;
    for (let v: i32 = 0; v <= s.numVars; v += 1) snap[v] = assign[v];

    assign[pick] = 1;
    if (dpllSearch(s) == 1) return 1;

    for (let v: i32 = 0; v <= s.numVars; v += 1) assign[v] = snap[v];
    assign[pick] = -1;
    if (dpllSearch(s) == 1) return 1;

    for (let v: i32 = 0; v <= s.numVars; v += 1) assign[v] = snap[v];
  }
  return 0;
}

// Run DPLL solver. Returns 1 if satisfiable (model saved in assign), 0 if unsatisfiable.
export function satSolve(s: SatSolver): i32 {
  unsafe {
    if ((s as usize) == 0) return 0;
    for (let v: i32 = 0; v <= s.numVars; v += 1) s.assign[v] = 0;
  }
  return dpllSearch(s);
}

export function satModelVal(s: SatSolver, varId: i32): i32 {
  unsafe {
    if ((s as usize) == 0) return 0;
  }
  if (varId < 1 || varId > s.numVars) return 0;
  unsafe {
    return s.assign[varId];
  }
}
