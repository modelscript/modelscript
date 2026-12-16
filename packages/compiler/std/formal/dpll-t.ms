// SPDX-License-Identifier: AGPL-3.0-or-later
// DPLL(T) SMT Solver & Nelson-Oppen Multi-Theory Coordinator.
// Ported from packages/formal/src/dpll_t_solver.ts & packages/runtime/src/formal/theory_coordinator.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { fabs, fmax, fmin } from "../math/elementary";
import { Interval, f64NegInf, f64PosInf, ivIsFinite } from "../solve/interval";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "./lra-simplex";
import { OCT_INF, Octagon } from "./octagon";
import { SatResult, SatSolver, TriState } from "./sat";

export newtype TheoryVarId = i32;
export newtype SmtLitId = i32;

export enum TheoryKind {
  Lra = 0,
  Octagon = 1,
  NraInterval = 2,
  Euf = 3,
}

export enum DpllTStatus {
  Unsat = 0,
  Sat = 1,
  DeltaSat = 2,
  Unknown = 3,
}

export enum RelOp {
  Le = 0,
  Lt = 1,
  Ge = 2,
  Gt = 3,
  Eq = 4,
  Neq = 5,
}

export enum NraOpKind {
  Mul = 0,
  Add = 1,
  Sqr = 2,
}

@no_gc
export fn invertRelOp(op: RelOp): RelOp {
  match (op) {
    Le => { return RelOp.Gt; },
    Lt => { return RelOp.Ge; },
    Ge => { return RelOp.Lt; },
    Gt => { return RelOp.Le; },
    Eq => { return RelOp.Neq; },
    Neq => { return RelOp.Eq; },
    _ => { return RelOp.Neq; }
  }
}

@no_gc
fn relOpToBoundKind(op: RelOp): BoundKind {
  match (op) {
    Le => { return BoundKind.Le; },
    Lt => { return BoundKind.Lt; },
    Ge => { return BoundKind.Ge; },
    Gt => { return BoundKind.Gt; },
    Eq => { return BoundKind.Eq; },
    _ => { return BoundKind.Le; }
  }
}

// ============================================================================
// Nelson-Oppen Theory Coordinator (EUF Congruence + LRA Simplex + Octagon DBM)
// ============================================================================

export struct TheoryCoordinator {
  numVars: i32;
  varCap: i32;

  // Union-Find equivalence classes
  parentPtr: ptr<i32>;
  rankPtr: ptr<i32>;

  // Canonical bounds SoA
  loPtr: ptr<f64>;
  hiPtr: ptr<f64>;
  loOpenPtr: ptr<u8>;
  hiOpenPtr: ptr<u8>;
  modelValPtr: ptr<f64>;

  // Disequalities SoA
  diseqAPtr: ptr<i32>;
  diseqBPtr: ptr<i32>;
  diseqCount: i32;
  diseqCap: i32;

  // Uninterpreted function applications f(arg1, arg2) = resVar for Congruence Closure
  fnIdPtr: ptr<i32>;
  arg1Ptr: ptr<i32>;
  arg2Ptr: ptr<i32>;
  resVarPtr: ptr<i32>;
  appCount: i32;
  appCap: i32;

  // Linear assertions stored for Nelson-Oppen fixpoint iterations
  linVarsPtr: ptr<usize>;
  linCoeffsPtr: ptr<usize>;
  linLenPtr: ptr<i32>;
  linOpPtr: ptr<i32>;
  linRhsPtr: ptr<f64>;
  linLitIdPtr: ptr<i32>;
  linCount: i32;
  linCap: i32;

  // Octagon diff constraints x_a - x_b <= c
  octAPtr: ptr<i32>;
  octBPtr: ptr<i32>;
  octCPtr: ptr<i32>;
  octCount: i32;
  octCap: i32;

  // Conflict justifications from LRA
  conflictLitsPtr: ptr<i32>;
  conflictCount: i32;
  conflictCap: i32;

  export fn create(numVars: i32): ptr<TheoryCoordinator> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let cap: i32 = nv > 16 ? nv : 16;
    let c: ptr<TheoryCoordinator> = stdAlloc(sizeof(TheoryCoordinator) as i32) as ptr<TheoryCoordinator>;
    c.numVars = nv;
    c.varCap = cap;

    c.parentPtr = stdAlloc(cap * 4) as ptr<i32>;
    c.rankPtr = stdAlloc(cap * 4) as ptr<i32>;
    c.loPtr = stdAlloc(cap * 8) as ptr<f64>;
    c.hiPtr = stdAlloc(cap * 8) as ptr<f64>;
    c.loOpenPtr = stdAlloc(cap) as ptr<u8>;
    c.hiOpenPtr = stdAlloc(cap) as ptr<u8>;
    c.modelValPtr = stdAlloc(cap * 8) as ptr<f64>;

    c.diseqCap = 64;
    c.diseqCount = 0;
    c.diseqAPtr = stdAlloc(c.diseqCap * 4) as ptr<i32>;
    c.diseqBPtr = stdAlloc(c.diseqCap * 4) as ptr<i32>;

    c.appCap = 64;
    c.appCount = 0;
    c.fnIdPtr = stdAlloc(c.appCap * 4) as ptr<i32>;
    c.arg1Ptr = stdAlloc(c.appCap * 4) as ptr<i32>;
    c.arg2Ptr = stdAlloc(c.appCap * 4) as ptr<i32>;
    c.resVarPtr = stdAlloc(c.appCap * 4) as ptr<i32>;

    c.linCap = 64;
    c.linCount = 0;
    c.linVarsPtr = stdAlloc(c.linCap * (sizeof(usize) as i32)) as ptr<usize>;
    c.linCoeffsPtr = stdAlloc(c.linCap * (sizeof(usize) as i32)) as ptr<usize>;
    c.linLenPtr = stdAlloc(c.linCap * 4) as ptr<i32>;
    c.linOpPtr = stdAlloc(c.linCap * 4) as ptr<i32>;
    c.linRhsPtr = stdAlloc(c.linCap * 8) as ptr<f64>;
    c.linLitIdPtr = stdAlloc(c.linCap * 4) as ptr<i32>;

    c.octCap = 64;
    c.octCount = 0;
    c.octAPtr = stdAlloc(c.octCap * 4) as ptr<i32>;
    c.octBPtr = stdAlloc(c.octCap * 4) as ptr<i32>;
    c.octCPtr = stdAlloc(c.octCap * 4) as ptr<i32>;

    c.conflictCap = 32;
    c.conflictCount = 0;
    c.conflictLitsPtr = stdAlloc(c.conflictCap * 4) as ptr<i32>;

    c.reset();
    return c;
  }

  export fn reset(self: ptr<TheoryCoordinator>): void {
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    for (let i: i32 = 0; i < self.varCap; i += 1) {
      self.parentPtr[i] = i;
      self.rankPtr[i] = 0;
      self.loPtr[i] = nInf;
      self.hiPtr[i] = pInf;
      self.loOpenPtr[i] = 0;
      self.hiOpenPtr[i] = 0;
      self.modelValPtr[i] = 0.0;
    }
    self.diseqCount = 0;
    self.appCount = 0;
    self.linCount = 0;
    self.octCount = 0;
    self.conflictCount = 0;
  }

  export fn findCanonical(self: ptr<TheoryCoordinator>, v: TheoryVarId): TheoryVarId {
    let x: i32 = v as i32;
    if (x < 0 || x >= self.numVars) return v;
    let r: i32 = x;
    while (self.parentPtr[r] != r) {
      r = self.parentPtr[r];
    }
    while (self.parentPtr[x] != r) {
      let nxt: i32 = self.parentPtr[x];
      self.parentPtr[x] = r;
      x = nxt;
    }
    return r as TheoryVarId;
  }

  export fn mergeEquality(self: ptr<TheoryCoordinator>, a: TheoryVarId, b: TheoryVarId): bool {
    let ra: i32 = self.findCanonical(a) as i32;
    let rb: i32 = self.findCanonical(b) as i32;
    if (ra == rb) return true;
    if (ra < 0 || rb < 0 || ra >= self.numVars || rb >= self.numVars) return false;

    // Union by rank
    let keep: i32 = ra;
    let drop: i32 = rb;
    if (self.rankPtr[ra] < self.rankPtr[rb]) {
      keep = rb;
      drop = ra;
    } else if (self.rankPtr[ra] == self.rankPtr[rb]) {
      self.rankPtr[ra] = self.rankPtr[ra] + 1;
    }
    self.parentPtr[drop] = keep;

    // Merge canonical bounds
    if (self.loPtr[drop] > self.loPtr[keep]) {
      self.loPtr[keep] = self.loPtr[drop];
      self.loOpenPtr[keep] = self.loOpenPtr[drop];
    } else if (self.loPtr[drop] == self.loPtr[keep] && self.loOpenPtr[drop] != 0) {
      self.loOpenPtr[keep] = 1;
    }
    if (self.hiPtr[drop] < self.hiPtr[keep]) {
      self.hiPtr[keep] = self.hiPtr[drop];
      self.hiOpenPtr[keep] = self.hiOpenPtr[drop];
    } else if (self.hiPtr[drop] == self.hiPtr[keep] && self.hiOpenPtr[drop] != 0) {
      self.hiOpenPtr[keep] = 1;
    }

    if (!coordBoundsConsistent(self, keep)) return false;

    // Check disequalities
    for (let i: i32 = 0; i < self.diseqCount; i += 1) {
      let da: i32 = self.findCanonical(self.diseqAPtr[i] as TheoryVarId) as i32;
      let db: i32 = self.findCanonical(self.diseqBPtr[i] as TheoryVarId) as i32;
      if (da == db) return false;
    }
    return true;
  }

  export fn assertDisequality(self: ptr<TheoryCoordinator>, a: TheoryVarId, b: TheoryVarId): bool {
    let ra: i32 = self.findCanonical(a) as i32;
    let rb: i32 = self.findCanonical(b) as i32;
    if (ra == rb) return false;
    if (self.diseqCount >= self.diseqCap) {
      let nc: i32 = self.diseqCap * 2;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.diseqCount; i += 1) {
        na[i] = self.diseqAPtr[i];
        nb[i] = self.diseqBPtr[i];
      }
      self.diseqAPtr = na;
      self.diseqBPtr = nb;
      self.diseqCap = nc;
    }
    self.diseqAPtr[self.diseqCount] = a as i32;
    self.diseqBPtr[self.diseqCount] = b as i32;
    self.diseqCount += 1;
    return true;
  }

  export fn assertBound(self: ptr<TheoryCoordinator>, v: TheoryVarId, lo: f64, hi: f64, loOpen: bool, hiOpen: bool): bool {
    let r: i32 = self.findCanonical(v) as i32;
    if (r < 0 || r >= self.numVars) return false;
    if (ivIsFinite(lo)) {
      if (lo > self.loPtr[r]) {
        self.loPtr[r] = lo;
        self.loOpenPtr[r] = loOpen ? 1 : 0;
      } else if (lo == self.loPtr[r] && loOpen) {
        self.loOpenPtr[r] = 1;
      }
    }
    if (ivIsFinite(hi)) {
      if (hi < self.hiPtr[r]) {
        self.hiPtr[r] = hi;
        self.hiOpenPtr[r] = hiOpen ? 1 : 0;
      } else if (hi == self.hiPtr[r] && hiOpen) {
        self.hiOpenPtr[r] = 1;
      }
    }
    return coordBoundsConsistent(self, r);
  }

  export fn addFuncApp(self: ptr<TheoryCoordinator>, fnId: i32, arg1: TheoryVarId, arg2: TheoryVarId, resVar: TheoryVarId): void {
    if (self.appCount >= self.appCap) {
      let nc: i32 = self.appCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.appCount; i += 1) {
        nf[i] = self.fnIdPtr[i];
        na1[i] = self.arg1Ptr[i];
        na2[i] = self.arg2Ptr[i];
        nr[i] = self.resVarPtr[i];
      }
      self.fnIdPtr = nf;
      self.arg1Ptr = na1;
      self.arg2Ptr = na2;
      self.resVarPtr = nr;
      self.appCap = nc;
    }
    let idx: i32 = self.appCount;
    self.fnIdPtr[idx] = fnId;
    self.arg1Ptr[idx] = arg1 as i32;
    self.arg2Ptr[idx] = arg2 as i32;
    self.resVarPtr[idx] = resVar as i32;
    self.appCount += 1;
  }

  export fn assertLinear(
    self: ptr<TheoryCoordinator>,
    varsPtr: ptr<TheoryVarId>,
    coeffsPtr: ptr<f64>,
    len: i32,
    op: RelOp,
    rhs: f64,
    litId: SmtLitId,
  ): void {
    if (self.linCount >= self.linCap) {
      let nc: i32 = self.linCap * 2;
      let nv: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
      let ncf: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nli: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.linCount; i += 1) {
        nv[i] = self.linVarsPtr[i];
        ncf[i] = self.linCoeffsPtr[i];
        nl[i] = self.linLenPtr[i];
        no[i] = self.linOpPtr[i];
        nr[i] = self.linRhsPtr[i];
        nli[i] = self.linLitIdPtr[i];
      }
      self.linVarsPtr = nv;
      self.linCoeffsPtr = ncf;
      self.linLenPtr = nl;
      self.linOpPtr = no;
      self.linRhsPtr = nr;
      self.linLitIdPtr = nli;
      self.linCap = nc;
    }
    let vc: ptr<i32> = stdAlloc((len > 0 ? len : 1) * 4) as ptr<i32>;
    let cc: ptr<f64> = stdAlloc((len > 0 ? len : 1) * 8) as ptr<f64>;
    for (let i: i32 = 0; i < len; i += 1) {
      vc[i] = varsPtr[i] as i32;
      cc[i] = coeffsPtr[i];
    }
    let idx: i32 = self.linCount;
    self.linVarsPtr[idx] = vc as usize;
    self.linCoeffsPtr[idx] = cc as usize;
    self.linLenPtr[idx] = len;
    self.linOpPtr[idx] = op as i32;
    self.linRhsPtr[idx] = rhs;
    self.linLitIdPtr[idx] = litId as i32;
    self.linCount += 1;
  }

  export fn assertOctDiff(self: ptr<TheoryCoordinator>, a: TheoryVarId, b: TheoryVarId, c: i32): void {
    if (self.octCount >= self.octCap) {
      let nc: i32 = self.octCap * 2;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ncv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.octCount; i += 1) {
        na[i] = self.octAPtr[i];
        nb[i] = self.octBPtr[i];
        ncv[i] = self.octCPtr[i];
      }
      self.octAPtr = na;
      self.octBPtr = nb;
      self.octCPtr = ncv;
      self.octCap = nc;
    }
    let idx: i32 = self.octCount;
    self.octAPtr[idx] = a as i32;
    self.octBPtr[idx] = b as i32;
    self.octCPtr[idx] = c;
    self.octCount += 1;
  }

  // Incremental congruence closure pass; returns -1 on disequality conflict, else number of new merges.
  export fn checkCongruenceClosure(self: ptr<TheoryCoordinator>): i32 {
    let merges: i32 = 0;
    let changed: bool = true;
    while (changed) {
      changed = false;
      for (let i: i32 = 0; i < self.appCount; i += 1) {
        for (let j: i32 = i + 1; j < self.appCount; j += 1) {
          if (self.fnIdPtr[i] != self.fnIdPtr[j]) continue;
          let a1: i32 = self.findCanonical(self.arg1Ptr[i] as TheoryVarId) as i32;
          let b1: i32 = self.findCanonical(self.arg1Ptr[j] as TheoryVarId) as i32;
          let a2: i32 = self.findCanonical(self.arg2Ptr[i] as TheoryVarId) as i32;
          let b2: i32 = self.findCanonical(self.arg2Ptr[j] as TheoryVarId) as i32;
          if (a1 == b1 && a2 == b2) {
            let r1: i32 = self.findCanonical(self.resVarPtr[i] as TheoryVarId) as i32;
            let r2: i32 = self.findCanonical(self.resVarPtr[j] as TheoryVarId) as i32;
            if (r1 != r2) {
              if (!self.mergeEquality(r1 as TheoryVarId, r2 as TheoryVarId)) {
                return -1;
              }
              merges += 1;
              changed = true;
            }
          }
        }
      }
    }
    return merges;
  }

  // Nelson-Oppen equality & bound exchange fixpoint across EUF + LRA + Octagon.
  export fn checkSat(self: ptr<TheoryCoordinator>, maxIters: i32): DpllTStatus {
    let mark: usize = stdArenaMark();
    self.conflictCount = 0;

    for (let iter: i32 = 0; iter < maxIters; iter += 1) {
      let progress: bool = false;

      // 1. EUF Congruence closure + disequality check
      let cc: i32 = self.checkCongruenceClosure();
      if (cc < 0) {
        stdArenaReset(mark);
        return DpllTStatus.Unsat;
      }
      if (cc > 0) progress = true;

      for (let i: i32 = 0; i < self.diseqCount; i += 1) {
        let da: i32 = self.findCanonical(self.diseqAPtr[i] as TheoryVarId) as i32;
        let db: i32 = self.findCanonical(self.diseqBPtr[i] as TheoryVarId) as i32;
        if (da == db) {
          stdArenaReset(mark);
          return DpllTStatus.Unsat;
        }
      }

      // 2. Check Octagon DBM strong closure over canonical variables
      if (self.octCount > 0) {
        let oct: ptr<Octagon> = Octagon.create(self.numVars);
        for (let i: i32 = 0; i < self.numVars; i += 1) {
          let r: i32 = self.findCanonical(i as TheoryVarId) as i32;
          if (ivIsFinite(self.loPtr[r])) {
            oct.addLower(i, self.loPtr[r] as i32);
          }
          if (ivIsFinite(self.hiPtr[r])) {
            oct.addUpper(i, self.hiPtr[r] as i32);
          }
          if (r != i) {
            oct.addDiff(i, r, 0);
            oct.addDiff(r, i, 0);
          }
        }
        for (let k: i32 = 0; k < self.octCount; k += 1) {
          oct.addDiff(self.octAPtr[k], self.octBPtr[k], self.octCPtr[k]);
        }
        if (!oct.close()) {
          stdArenaReset(mark);
          return DpllTStatus.Unsat;
        }
        // Tightened upper bounds from Octagon -> canonical bounds
        for (let i: i32 = 0; i < self.numVars; i += 1) {
          let ub: i32 = oct.upperBound(i);
          if (ub < OCT_INF / 2) {
            let r: i32 = self.findCanonical(i as TheoryVarId) as i32;
            let ubf: f64 = ub as f64;
            if (ubf < self.hiPtr[r]) {
              self.hiPtr[r] = ubf;
              self.hiOpenPtr[r] = 0;
              progress = true;
              if (!coordBoundsConsistent(self, r)) {
                stdArenaReset(mark);
                return DpllTStatus.Unsat;
              }
            }
          }
        }
      }

      // 3. LRA Simplex check with canonical bounds & shared equivalences
      let lra: ptr<LraSimplex> = LraSimplex.create(self.numVars + self.linCount + 8);
      for (let i: i32 = 0; i < self.numVars; i += 1) {
        lra.newVar();
      }
      for (let i: i32 = 0; i < self.numVars; i += 1) {
        let r: i32 = self.findCanonical(i as TheoryVarId) as i32;
        if (ivIsFinite(self.loPtr[r]) || ivIsFinite(self.hiPtr[r])) {
          lra.assertVarRange(i as LraVarId, self.loPtr[r], self.hiPtr[r], self.loOpenPtr[r] != 0, self.hiOpenPtr[r] != 0, 0 as LraLitId);
        }
        if (r != i) {
          let eqVars: ptr<LraVarId> = stdAlloc(8) as ptr<LraVarId>;
          let eqCoeffs: ptr<f64> = stdAlloc(16) as ptr<f64>;
          eqVars[0] = i as LraVarId;
          eqVars[1] = r as LraVarId;
          eqCoeffs[0] = 1.0;
          eqCoeffs[1] = -1.0;
          lra.assertLinear(eqVars, eqCoeffs, 2, BoundKind.Eq, 0.0, 0 as LraLitId);
        }
      }
      for (let k: i32 = 0; k < self.linCount; k += 1) {
        let op: RelOp = self.linOpPtr[k] as RelOp;
        if (op == RelOp.Neq) continue;
        let vars: ptr<LraVarId> = self.linVarsPtr[k] as ptr<LraVarId>;
        let coeffs: ptr<f64> = self.linCoeffsPtr[k] as ptr<f64>;
        let len: i32 = self.linLenPtr[k];
        lra.assertLinear(vars, coeffs, len, relOpToBoundKind(op), self.linRhsPtr[k], self.linLitIdPtr[k] as LraLitId);
      }
      for (let k: i32 = 0; k < self.octCount; k += 1) {
        let dv: ptr<LraVarId> = stdAlloc(8) as ptr<LraVarId>;
        let dc: ptr<f64> = stdAlloc(16) as ptr<f64>;
        dv[0] = self.octAPtr[k] as LraVarId;
        dv[1] = self.octBPtr[k] as LraVarId;
        dc[0] = 1.0;
        dc[1] = -1.0;
        lra.assertLinear(dv, dc, 2, BoundKind.Le, self.octCPtr[k] as f64, 0 as LraLitId);
      }

      let st: LraStatus = lra.checkSat(500);
      if (st == LraStatus.Unsat) {
        let ccCnt: i32 = lra.getConflictCount();
        for (let ci: i32 = 0; ci < ccCnt && ci < self.conflictCap; ci += 1) {
          self.conflictLitsPtr[ci] = lra.getConflictLit(ci) as i32;
          self.conflictCount += 1;
        }
        stdArenaReset(mark);
        return DpllTStatus.Unsat;
      }
      if (st == LraStatus.Unknown) {
        stdArenaReset(mark);
        return DpllTStatus.Unknown;
      }

      // Verify disequalities against LRA model & deduce implied equalities for Nelson-Oppen sharing
      for (let i: i32 = 0; i < self.numVars; i += 1) {
        self.modelValPtr[i] = lra.getValue(i as LraVarId);
      }
      for (let k: i32 = 0; k < self.linCount; k += 1) {
        let op: RelOp = self.linOpPtr[k] as RelOp;
        if (op == RelOp.Neq) {
          let vars: ptr<i32> = self.linVarsPtr[k] as ptr<i32>;
          let coeffs: ptr<f64> = self.linCoeffsPtr[k] as ptr<f64>;
          let len: i32 = self.linLenPtr[k];
          let lhs: f64 = 0.0;
          for (let j: i32 = 0; j < len; j += 1) {
            lhs += coeffs[j] * self.modelValPtr[vars[j]];
          }
          if (fabs(lhs - self.linRhsPtr[k]) <= 1.0e-9) {
            // Check if equality is entailed
            let eqProbe: ptr<LraSimplex> = lra.clone();
            let gtProbe: ptr<LraSimplex> = lra.clone();
            gtProbe.assertLinear(vars as ptr<LraVarId>, coeffs, len, BoundKind.Gt, self.linRhsPtr[k], 0 as LraLitId);
            let ltProbe: ptr<LraSimplex> = lra.clone();
            ltProbe.assertLinear(vars as ptr<LraVarId>, coeffs, len, BoundKind.Lt, self.linRhsPtr[k], 0 as LraLitId);
            if (gtProbe.checkSat(100) == LraStatus.Unsat && ltProbe.checkSat(100) == LraStatus.Unsat) {
              stdArenaReset(mark);
              return DpllTStatus.Unsat;
            }
            // Shift a non-fixed variable slightly via eqProbe unused; model check passed if not entailed
          }
        }
      }

      // Deduce implied variable equalities x == y for Nelson-Oppen EUF exchange
      if (self.appCount > 0 || self.diseqCount > 0) {
        for (let i: i32 = 0; i < self.numVars; i += 1) {
          for (let j: i32 = i + 1; j < self.numVars; j += 1) {
            let ri: i32 = self.findCanonical(i as TheoryVarId) as i32;
            let rj: i32 = self.findCanonical(j as TheoryVarId) as i32;
            if (ri == rj) continue;
            if (fabs(self.modelValPtr[i] - self.modelValPtr[j]) <= 1.0e-9) {
              if (lra.areImpliedEqual(i as LraVarId, j as LraVarId)) {
                if (!self.mergeEquality(i as TheoryVarId, j as TheoryVarId)) {
                  stdArenaReset(mark);
                  return DpllTStatus.Unsat;
                }
                progress = true;
              }
            }
          }
        }
      }

      if (!progress) {
        stdArenaReset(mark);
        return DpllTStatus.Sat;
      }
    }

    stdArenaReset(mark);
    return DpllTStatus.Unknown;
  }

  export fn getVarBounds(self: ptr<TheoryCoordinator>, v: TheoryVarId): Interval {
    let r: i32 = self.findCanonical(v) as i32;
    if (r < 0 || r >= self.numVars) return Interval.empty();
    return Interval.fromBounds(self.loPtr[r], self.hiPtr[r]);
  }
}

fn coordBoundsConsistent(c: ptr<TheoryCoordinator>, r: i32): bool {
  let lo: f64 = c.loPtr[r];
  let hi: f64 = c.hiPtr[r];
  if (lo > hi) return false;
  if (lo == hi && (c.loOpenPtr[r] != 0 || c.hiOpenPtr[r] != 0)) return false;
  return true;
}

// ============================================================================
// DPLL(T) Solver (CDCL/DPLL SAT + Nelson-Oppen Coordinator + HC4 NRA Pruning)
// ============================================================================

export struct DpllTSolver {
  numSatVars: i32;
  numTheoryVars: i32;
  sat: ptr<SatSolver>;

  // Registered theory literals SoA
  litIdPtr: ptr<i32>;
  litKindPtr: ptr<i32>;
  litOpPtr: ptr<i32>;
  litVarAPtr: ptr<i32>;
  litVarBPtr: ptr<i32>;
  litRhsPtr: ptr<f64>;
  litOctCPtr: ptr<i32>;
  litVarsPtr: ptr<usize>;
  litCoeffsPtr: ptr<usize>;
  litTermLenPtr: ptr<i32>;
  litCount: i32;
  litCap: i32;

  // Uninterpreted function applications registered globally
  fnIdPtr: ptr<i32>;
  arg1Ptr: ptr<i32>;
  arg2Ptr: ptr<i32>;
  resVarPtr: ptr<i32>;
  appCount: i32;
  appCap: i32;

  // Nonlinear HC4 constraints z = x op y
  nraOpPtr: ptr<i32>;
  nraZPtr: ptr<i32>;
  nraXPtr: ptr<i32>;
  nraYPtr: ptr<i32>;
  nraCount: i32;
  nraCap: i32;

  boxLoPtr: ptr<f64>;
  boxHiPtr: ptr<f64>;
  hasBoxPtr: ptr<u8>;
  modelPtr: ptr<f64>;

  delta: f64;
  maxSubdivisions: i32;
  conflictsCount: i32;
  subdivisionsCount: i32;

  export fn create(numSatVars: i32, numTheoryVars: i32): ptr<DpllTSolver> {
    let sv: i32 = numSatVars > 0 ? numSatVars : 1;
    let tv: i32 = numTheoryVars > 0 ? numTheoryVars : 1;
    let d: ptr<DpllTSolver> = stdAlloc(sizeof(DpllTSolver) as i32) as ptr<DpllTSolver>;
    d.numSatVars = sv;
    d.numTheoryVars = tv;
    d.sat = SatSolver.create(sv);

    d.litCap = 64;
    d.litCount = 0;
    d.litIdPtr = stdAlloc(d.litCap * 4) as ptr<i32>;
    d.litKindPtr = stdAlloc(d.litCap * 4) as ptr<i32>;
    d.litOpPtr = stdAlloc(d.litCap * 4) as ptr<i32>;
    d.litVarAPtr = stdAlloc(d.litCap * 4) as ptr<i32>;
    d.litVarBPtr = stdAlloc(d.litCap * 4) as ptr<i32>;
    d.litRhsPtr = stdAlloc(d.litCap * 8) as ptr<f64>;
    d.litOctCPtr = stdAlloc(d.litCap * 4) as ptr<i32>;
    d.litVarsPtr = stdAlloc(d.litCap * (sizeof(usize) as i32)) as ptr<usize>;
    d.litCoeffsPtr = stdAlloc(d.litCap * (sizeof(usize) as i32)) as ptr<usize>;
    d.litTermLenPtr = stdAlloc(d.litCap * 4) as ptr<i32>;

    d.appCap = 32;
    d.appCount = 0;
    d.fnIdPtr = stdAlloc(d.appCap * 4) as ptr<i32>;
    d.arg1Ptr = stdAlloc(d.appCap * 4) as ptr<i32>;
    d.arg2Ptr = stdAlloc(d.appCap * 4) as ptr<i32>;
    d.resVarPtr = stdAlloc(d.appCap * 4) as ptr<i32>;

    d.nraCap = 32;
    d.nraCount = 0;
    d.nraOpPtr = stdAlloc(d.nraCap * 4) as ptr<i32>;
    d.nraZPtr = stdAlloc(d.nraCap * 4) as ptr<i32>;
    d.nraXPtr = stdAlloc(d.nraCap * 4) as ptr<i32>;
    d.nraYPtr = stdAlloc(d.nraCap * 4) as ptr<i32>;

    d.boxLoPtr = stdAlloc(tv * 8) as ptr<f64>;
    d.boxHiPtr = stdAlloc(tv * 8) as ptr<f64>;
    d.hasBoxPtr = stdAlloc(tv) as ptr<u8>;
    d.modelPtr = stdAlloc(tv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < tv; i += 1) {
      d.boxLoPtr[i] = -1.0e5;
      d.boxHiPtr[i] = 1.0e5;
      d.hasBoxPtr[i] = 0;
      d.modelPtr[i] = 0.0;
    }

    d.delta = 1.0e-3;
    d.maxSubdivisions = 500;
    d.conflictsCount = 0;
    d.subdivisionsCount = 0;
    return d;
  }

  export fn addClause(self: ptr<DpllTSolver>, litsPtr: ptr<i32>, len: i32): bool {
    return self.sat.addClause(litsPtr, len);
  }

  export fn addLinearLit(
    self: ptr<DpllTSolver>,
    litId: SmtLitId,
    varsPtr: ptr<TheoryVarId>,
    coeffsPtr: ptr<f64>,
    len: i32,
    op: RelOp,
    rhs: f64,
  ): void {
    dpllEnsureLitCap(self);
    let vc: ptr<i32> = stdAlloc((len > 0 ? len : 1) * 4) as ptr<i32>;
    let cc: ptr<f64> = stdAlloc((len > 0 ? len : 1) * 8) as ptr<f64>;
    for (let i: i32 = 0; i < len; i += 1) {
      vc[i] = varsPtr[i] as i32;
      cc[i] = coeffsPtr[i];
    }
    let idx: i32 = self.litCount;
    self.litIdPtr[idx] = litId as i32;
    self.litKindPtr[idx] = TheoryKind.Lra as i32;
    self.litOpPtr[idx] = op as i32;
    self.litVarAPtr[idx] = 0;
    self.litVarBPtr[idx] = 0;
    self.litRhsPtr[idx] = rhs;
    self.litOctCPtr[idx] = 0;
    self.litVarsPtr[idx] = vc as usize;
    self.litCoeffsPtr[idx] = cc as usize;
    self.litTermLenPtr[idx] = len;
    self.litCount += 1;
  }

  export fn addBoundLit(self: ptr<DpllTSolver>, litId: SmtLitId, v: TheoryVarId, op: RelOp, rhs: f64): void {
    let vp: ptr<TheoryVarId> = stdAlloc(4) as ptr<TheoryVarId>;
    let cp: ptr<f64> = stdAlloc(8) as ptr<f64>;
    vp[0] = v;
    cp[0] = 1.0;
    self.addLinearLit(litId, vp, cp, 1, op, rhs);
  }

  export fn addEqLit(self: ptr<DpllTSolver>, litId: SmtLitId, a: TheoryVarId, b: TheoryVarId): void {
    dpllEnsureLitCap(self);
    let idx: i32 = self.litCount;
    self.litIdPtr[idx] = litId as i32;
    self.litKindPtr[idx] = TheoryKind.Euf as i32;
    self.litOpPtr[idx] = RelOp.Eq as i32;
    self.litVarAPtr[idx] = a as i32;
    self.litVarBPtr[idx] = b as i32;
    self.litRhsPtr[idx] = 0.0;
    self.litOctCPtr[idx] = 0;
    self.litVarsPtr[idx] = 0;
    self.litCoeffsPtr[idx] = 0;
    self.litTermLenPtr[idx] = 0;
    self.litCount += 1;
  }

  export fn addOctDiffLit(self: ptr<DpllTSolver>, litId: SmtLitId, a: TheoryVarId, b: TheoryVarId, c: i32): void {
    dpllEnsureLitCap(self);
    let idx: i32 = self.litCount;
    self.litIdPtr[idx] = litId as i32;
    self.litKindPtr[idx] = TheoryKind.Octagon as i32;
    self.litOpPtr[idx] = RelOp.Le as i32;
    self.litVarAPtr[idx] = a as i32;
    self.litVarBPtr[idx] = b as i32;
    self.litRhsPtr[idx] = c as f64;
    self.litOctCPtr[idx] = c;
    self.litVarsPtr[idx] = 0;
    self.litCoeffsPtr[idx] = 0;
    self.litTermLenPtr[idx] = 0;
    self.litCount += 1;
  }

  export fn addFuncApp(self: ptr<DpllTSolver>, fnId: i32, arg1: TheoryVarId, arg2: TheoryVarId, resVar: TheoryVarId): void {
    if (self.appCount >= self.appCap) {
      let nc: i32 = self.appCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.appCount; i += 1) {
        nf[i] = self.fnIdPtr[i];
        na1[i] = self.arg1Ptr[i];
        na2[i] = self.arg2Ptr[i];
        nr[i] = self.resVarPtr[i];
      }
      self.fnIdPtr = nf;
      self.arg1Ptr = na1;
      self.arg2Ptr = na2;
      self.resVarPtr = nr;
      self.appCap = nc;
    }
    let idx: i32 = self.appCount;
    self.fnIdPtr[idx] = fnId;
    self.arg1Ptr[idx] = arg1 as i32;
    self.arg2Ptr[idx] = arg2 as i32;
    self.resVarPtr[idx] = resVar as i32;
    self.appCount += 1;
  }

  export fn setInitialBox(self: ptr<DpllTSolver>, v: TheoryVarId, lo: f64, hi: f64): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numTheoryVars) return;
    self.boxLoPtr[vi] = lo;
    self.boxHiPtr[vi] = hi;
    self.hasBoxPtr[vi] = 1;
  }

  export fn addNraConstraint(self: ptr<DpllTSolver>, op: NraOpKind, zVar: TheoryVarId, xVar: TheoryVarId, yVar: TheoryVarId): void {
    if (self.nraCount >= self.nraCap) {
      let nc: i32 = self.nraCap * 2;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nz: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nx: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ny: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.nraCount; i += 1) {
        no[i] = self.nraOpPtr[i];
        nz[i] = self.nraZPtr[i];
        nx[i] = self.nraXPtr[i];
        ny[i] = self.nraYPtr[i];
      }
      self.nraOpPtr = no;
      self.nraZPtr = nz;
      self.nraXPtr = nx;
      self.nraYPtr = ny;
      self.nraCap = nc;
    }
    let idx: i32 = self.nraCount;
    self.nraOpPtr[idx] = op as i32;
    self.nraZPtr[idx] = zVar as i32;
    self.nraXPtr[idx] = xVar as i32;
    self.nraYPtr[idx] = yVar as i32;
    self.nraCount += 1;
  }

  export fn solve(self: ptr<DpllTSolver>, maxIters: i32): DpllTStatus {
    self.conflictsCount = 0;
    self.subdivisionsCount = 0;

    for (let iter: i32 = 0; iter < maxIters; iter += 1) {
      let satRes: SatResult = self.sat.solve();
      if (satRes == SatResult.Unsat) {
        return DpllTStatus.Unsat;
      }

      let mark: usize = stdArenaMark();
      let coord: ptr<TheoryCoordinator> = TheoryCoordinator.create(self.numTheoryVars);
      for (let v: i32 = 0; v < self.numTheoryVars; v += 1) {
        if (self.hasBoxPtr[v] != 0) {
          if (!coord.assertBound(v as TheoryVarId, self.boxLoPtr[v], self.boxHiPtr[v], false, false)) {
            stdArenaReset(mark);
            return DpllTStatus.Unsat;
          }
        }
      }
      for (let a: i32 = 0; a < self.appCount; a += 1) {
        coord.addFuncApp(self.fnIdPtr[a], self.arg1Ptr[a] as TheoryVarId, self.arg2Ptr[a] as TheoryVarId, self.resVarPtr[a] as TheoryVarId);
      }

      let activeLits: ptr<i32> = stdAlloc((self.litCount > 0 ? self.litCount : 1) * 4) as ptr<i32>;
      let activeCount: i32 = 0;
      let preConflict: bool = false;

      for (let i: i32 = 0; i < self.litCount; i += 1) {
        let lid: i32 = self.litIdPtr[i];
        let tv: TriState = self.sat.value(lid);
        if (tv == TriState.Unassigned) continue;
        let isPos: bool = tv == TriState.True;
        let signedLit: i32 = isPos ? lid : -lid;
        activeLits[activeCount] = signedLit;
        activeCount += 1;

        let kind: TheoryKind = self.litKindPtr[i] as TheoryKind;
        let rawOp: RelOp = self.litOpPtr[i] as RelOp;
        let effOp: RelOp = isPos ? rawOp : invertRelOp(rawOp);

        if (kind == TheoryKind.Euf) {
          let va: TheoryVarId = self.litVarAPtr[i] as TheoryVarId;
          let vb: TheoryVarId = self.litVarBPtr[i] as TheoryVarId;
          if (effOp == RelOp.Eq) {
            if (!coord.mergeEquality(va, vb)) { preConflict = true; break; }
          } else {
            if (!coord.assertDisequality(va, vb)) { preConflict = true; break; }
          }
        } else if (kind == TheoryKind.Octagon) {
          if (isPos) {
            coord.assertOctDiff(self.litVarAPtr[i] as TheoryVarId, self.litVarBPtr[i] as TheoryVarId, self.litOctCPtr[i]);
          } else {
            // Negation of x_a - x_b <= c is x_b - x_a < -c
            let dv: ptr<TheoryVarId> = stdAlloc(8) as ptr<TheoryVarId>;
            let dc: ptr<f64> = stdAlloc(16) as ptr<f64>;
            dv[0] = self.litVarBPtr[i] as TheoryVarId;
            dv[1] = self.litVarAPtr[i] as TheoryVarId;
            dc[0] = 1.0;
            dc[1] = -1.0;
            coord.assertLinear(dv, dc, 2, RelOp.Lt, -(self.litOctCPtr[i] as f64), signedLit as SmtLitId);
          }
        } else if (kind == TheoryKind.Lra) {
          let vars: ptr<TheoryVarId> = self.litVarsPtr[i] as ptr<TheoryVarId>;
          let coeffs: ptr<f64> = self.litCoeffsPtr[i] as ptr<f64>;
          let tLen: i32 = self.litTermLenPtr[i];
          coord.assertLinear(vars, coeffs, tLen, effOp, self.litRhsPtr[i], signedLit as SmtLitId);
        }
      }

      let tStatus: DpllTStatus = preConflict ? DpllTStatus.Unsat : coord.checkSat(32);

      if (tStatus == DpllTStatus.Unsat) {
        self.conflictsCount += 1;
        let learnClause: ptr<i32> = stdAlloc((activeCount > 0 ? activeCount : 1) * 4) as ptr<i32>;
        let learnLen: i32 = 0;
        if (coord.conflictCount > 0) {
          for (let ci: i32 = 0; ci < coord.conflictCount; ci += 1) {
            let cl: i32 = coord.conflictLitsPtr[ci];
            if (cl != 0) {
              learnClause[learnLen] = -cl;
              learnLen += 1;
            }
          }
        }
        if (learnLen == 0) {
          for (let ai: i32 = 0; ai < activeCount; ai += 1) {
            learnClause[ai] = -activeLits[ai];
          }
          learnLen = activeCount;
        }
        if (learnLen == 0 || !self.sat.addClause(learnClause, learnLen)) {
          stdArenaReset(mark);
          return DpllTStatus.Unsat;
        }
        stdArenaReset(mark);
        continue;
      }

      if (tStatus == DpllTStatus.Unknown) {
        stdArenaReset(mark);
        return DpllTStatus.Unknown;
      }

      // Copy theory model
      for (let v: i32 = 0; v < self.numTheoryVars; v += 1) {
        self.modelPtr[v] = coord.modelValPtr[v];
      }

      // If nonlinear HC4 constraints exist, run delta-complete branch-and-prune
      if (self.nraCount > 0) {
        let boxLo: ptr<f64> = stdAlloc(self.numTheoryVars * 8) as ptr<f64>;
        let boxHi: ptr<f64> = stdAlloc(self.numTheoryVars * 8) as ptr<f64>;
        for (let v: i32 = 0; v < self.numTheoryVars; v += 1) {
          let iv: Interval = coord.getVarBounds(v as TheoryVarId);
          boxLo[v] = ivIsFinite(iv.lo) ? iv.lo : self.boxLoPtr[v];
          boxHi[v] = ivIsFinite(iv.hi) ? iv.hi : self.boxHiPtr[v];
        }
        let subUsedPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
        subUsedPtr[0] = 0;
        let nraRes: i32 = dpllSolveNraBox(self, boxLo, boxHi, subUsedPtr);
        self.subdivisionsCount = subUsedPtr[0];
        if (nraRes == 1) {
          for (let v: i32 = 0; v < self.numTheoryVars; v += 1) {
            self.modelPtr[v] = 0.5 * (boxLo[v] + boxHi[v]);
          }
          stdArenaReset(mark);
          return DpllTStatus.DeltaSat;
        }
        if (nraRes == 2) {
          stdArenaReset(mark);
          return DpllTStatus.Unknown;
        }
        // NRA UNSAT -> learn conflict clause blocking current SAT assignment
        self.conflictsCount += 1;
        let learnClause: ptr<i32> = stdAlloc((activeCount > 0 ? activeCount : 1) * 4) as ptr<i32>;
        for (let ai: i32 = 0; ai < activeCount; ai += 1) {
          learnClause[ai] = -activeLits[ai];
        }
        if (activeCount == 0 || !self.sat.addClause(learnClause, activeCount)) {
          stdArenaReset(mark);
          return DpllTStatus.Unsat;
        }
        stdArenaReset(mark);
        continue;
      }

      stdArenaReset(mark);
      return DpllTStatus.Sat;
    }

    return DpllTStatus.Unknown;
  }

  export fn getSatValue(self: ptr<DpllTSolver>, litId: SmtLitId): TriState {
    return self.sat.value(litId as i32);
  }

  export fn getModelValue(self: ptr<DpllTSolver>, v: TheoryVarId): f64 {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numTheoryVars) return 0.0;
    return self.modelPtr[vi];
  }

  export fn getConflictsCount(self: ptr<DpllTSolver>): i32 {
    return self.conflictsCount;
  }
}

fn dpllEnsureLitCap(d: ptr<DpllTSolver>): void {
  if (d.litCount < d.litCap) return;
  let nc: i32 = d.litCap * 2;
  let nid: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nkd: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nop: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nva: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nvb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nr: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let noc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nvs: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
  let ncs: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
  let ntl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < d.litCount; i += 1) {
    nid[i] = d.litIdPtr[i];
    nkd[i] = d.litKindPtr[i];
    nop[i] = d.litOpPtr[i];
    nva[i] = d.litVarAPtr[i];
    nvb[i] = d.litVarBPtr[i];
    nr[i] = d.litRhsPtr[i];
    noc[i] = d.litOctCPtr[i];
    nvs[i] = d.litVarsPtr[i];
    ncs[i] = d.litCoeffsPtr[i];
    ntl[i] = d.litTermLenPtr[i];
  }
  d.litIdPtr = nid;
  d.litKindPtr = nkd;
  d.litOpPtr = nop;
  d.litVarAPtr = nva;
  d.litVarBPtr = nvb;
  d.litRhsPtr = nr;
  d.litOctCPtr = noc;
  d.litVarsPtr = nvs;
  d.litCoeffsPtr = ncs;
  d.litTermLenPtr = ntl;
  d.litCap = nc;
}

fn hc4ContractNraBox(d: ptr<DpllTSolver>, lo: ptr<f64>, hi: ptr<f64>): bool {
  for (let iter: i32 = 0; iter < 10; iter += 1) {
    let changed: bool = false;
    for (let k: i32 = 0; k < d.nraCount; k += 1) {
      let op: NraOpKind = d.nraOpPtr[k] as NraOpKind;
      let zv: i32 = d.nraZPtr[k];
      let xv: i32 = d.nraXPtr[k];
      let yv: i32 = d.nraYPtr[k];
      let zIv: Interval = Interval.fromBounds(lo[zv], hi[zv]);
      let xIv: Interval = Interval.fromBounds(lo[xv], hi[xv]);

      if (op == NraOpKind.Add) {
        let yIv: Interval = Interval.fromBounds(lo[yv], hi[yv]);
        let fz: Interval = zIv.intersect(xIv.add(yIv));
        if (fz.isEmpty()) return false;
        let fx: Interval = xIv.intersect(fz.sub(yIv));
        if (fx.isEmpty()) return false;
        let fy: Interval = yIv.intersect(fz.sub(fx));
        if (fy.isEmpty()) return false;
        if (fabs(fz.lo - lo[zv]) > 1.0e-9 || fabs(fz.hi - hi[zv]) > 1.0e-9 ||
            fabs(fx.lo - lo[xv]) > 1.0e-9 || fabs(fx.hi - hi[xv]) > 1.0e-9 ||
            fabs(fy.lo - lo[yv]) > 1.0e-9 || fabs(fy.hi - hi[yv]) > 1.0e-9) {
          changed = true;
        }
        lo[zv] = fz.lo; hi[zv] = fz.hi;
        lo[xv] = fx.lo; hi[xv] = fx.hi;
        lo[yv] = fy.lo; hi[yv] = fy.hi;
      } else if (op == NraOpKind.Mul) {
        let yIv: Interval = Interval.fromBounds(lo[yv], hi[yv]);
        let fz: Interval = zIv.intersect(xIv.mul(yIv));
        if (fz.isEmpty()) return false;
        let fx: Interval = !yIv.containsZero() ? xIv.intersect(fz.div(yIv)) : xIv;
        if (fx.isEmpty()) return false;
        let fy: Interval = !fx.containsZero() ? yIv.intersect(fz.div(fx)) : yIv;
        if (fy.isEmpty()) return false;
        if (fabs(fz.lo - lo[zv]) > 1.0e-9 || fabs(fz.hi - hi[zv]) > 1.0e-9 ||
            fabs(fx.lo - lo[xv]) > 1.0e-9 || fabs(fx.hi - hi[xv]) > 1.0e-9 ||
            fabs(fy.lo - lo[yv]) > 1.0e-9 || fabs(fy.hi - hi[yv]) > 1.0e-9) {
          changed = true;
        }
        lo[zv] = fz.lo; hi[zv] = fz.hi;
        lo[xv] = fx.lo; hi[xv] = fx.hi;
        lo[yv] = fy.lo; hi[yv] = fy.hi;
      } else if (op == NraOpKind.Sqr) {
        let fz: Interval = zIv.intersect(xIv.sqr());
        if (fz.isEmpty()) return false;
        let rIv: Interval = fz.sqrt();
        let hullSym: Interval = Interval.fromBounds(-rIv.hi, rIv.hi);
        let fx: Interval = xIv.intersect(hullSym);
        if (fx.isEmpty()) return false;
        if (fx.lo > -rIv.lo && fx.lo < rIv.lo) fx.lo = rIv.lo;
        if (fx.hi < rIv.lo && fx.hi > -rIv.lo) fx.hi = -rIv.lo;
        if (fx.isEmpty()) return false;
        if (fabs(fz.lo - lo[zv]) > 1.0e-9 || fabs(fz.hi - hi[zv]) > 1.0e-9 ||
            fabs(fx.lo - lo[xv]) > 1.0e-9 || fabs(fx.hi - hi[xv]) > 1.0e-9) {
          changed = true;
        }
        lo[zv] = fz.lo; hi[zv] = fz.hi;
        lo[xv] = fx.lo; hi[xv] = fx.hi;
      }
    }
    if (!changed) break;
  }
  return true;
}

// Returns 0 = UNSAT, 1 = DELTA_SAT, 2 = UNKNOWN (budget exceeded)
fn dpllSolveNraBox(d: ptr<DpllTSolver>, lo: ptr<f64>, hi: ptr<f64>, subUsedPtr: ptr<i32>): i32 {
  if (!hc4ContractNraBox(d, lo, hi)) return 0;

  let maxW: f64 = 0.0;
  let maxV: i32 = -1;
  for (let i: i32 = 0; i < d.numTheoryVars; i += 1) {
    let w: f64 = hi[i] - lo[i];
    if (w > maxW) {
      maxW = w;
      maxV = i;
    }
  }
  if (maxV == -1 || maxW <= d.delta) return 1;
  if (subUsedPtr[0] >= d.maxSubdivisions) return 2;

  subUsedPtr[0] = subUsedPtr[0] + 1;
  let mid: f64 = 0.5 * (lo[maxV] + hi[maxV]);

  let n: i32 = d.numTheoryVars;
  let lLo: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let lHi: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let rLo: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let rHi: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n; i += 1) {
    lLo[i] = lo[i]; lHi[i] = hi[i];
    rLo[i] = lo[i]; rHi[i] = hi[i];
  }
  lHi[maxV] = mid;
  let leftRes: i32 = dpllSolveNraBox(d, lLo, lHi, subUsedPtr);
  if (leftRes == 1) {
    for (let i: i32 = 0; i < n; i += 1) { lo[i] = lLo[i]; hi[i] = lHi[i]; }
    return 1;
  }

  rLo[maxV] = mid;
  let rightRes: i32 = dpllSolveNraBox(d, rLo, rHi, subUsedPtr);
  if (rightRes == 1) {
    for (let i: i32 = 0; i < n; i += 1) { lo[i] = rLo[i]; hi[i] = rHi[i]; }
    return 1;
  }

  if (leftRes == 2 || rightRes == 2) return 2;
  return 0;
}
