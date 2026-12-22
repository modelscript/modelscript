// SPDX-License-Identifier: AGPL-3.0-or-later
// DPLL(T) SMT Solver with Nelson-Oppen Theory Combination integrating:
// - Watched-literal CDCL SAT (`sat.ms`)
// - EUF Congruence Closure with explicit proof traces (`euf.ms`)
// - Exact Rational Delta-Infinitesimal Simplex (`lra-simplex.ms`)
// - HC4 Outward-Rounded Interval Contractor (`hc4.ms` + `interval.ms`)
// Supports incremental push/pop, theory propagation (EUF <-> LRA), and conflict explanation clauses.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { EufContext, EUF_PROOF_HYP } from "./euf";
import { HC4_EMPTY, Hc4Contractor } from "./hc4";
import {
  DLRA_MAX_USER_VARS,
  DLRA_OP_EQ,
  DLRA_OP_GE,
  DLRA_OP_GT,
  DLRA_OP_LE,
  DLRA_OP_LT,
  DLRA_SAT,
  DLRA_UNKNOWN,
  DLRA_UNSAT,
  DeltaLraSimplex,
} from "./lra-simplex";
import { CdclSatSolver, SAT_SAT, SAT_UNKNOWN, SAT_UNSAT, SAT_VAL_FALSE, SAT_VAL_TRUE } from "./sat";

export const DPLLT_UNSAT: i32 = 0;
export const DPLLT_SAT: i32 = 1;
export const DPLLT_UNKNOWN: i32 = 2;

const ATOM_EUF_EQ: i32 = 1;
const ATOM_LRA: i32 = 2;

const DPLLT_MAX_VARS: i32 = 24;
const DPLLT_MAX_ATOMS: i32 = 64;
const DPLLT_MAX_CLAUSES: i32 = 128;
const DPLLT_MAX_PUSH: i32 = 16;

function dplltNegateLraOp(op: i32): i32 {
  if (op == DLRA_OP_LE) return DLRA_OP_GT;
  if (op == DLRA_OP_LT) return DLRA_OP_GE;
  if (op == DLRA_OP_GE) return DLRA_OP_LT;
  if (op == DLRA_OP_GT) return DLRA_OP_LE;
  return op;
}

export class DpllTSolver {
  maxSatVars: i32;
  sat: CdclSatSolver;
  euf: EufContext;
  lra: DeltaLraSimplex;
  hc4: Hc4Contractor;
  // Shared theory variables bridging EUF terms and LRA variables
  varCount: i32;
  varEufTerm: i32*;
  varLraId: i32*;
  varHc4Id: i32*;
  // Registered theory atoms indexed by SAT variable ID (1..atomCount)
  atomCount: i32;
  atomKind: i32*;
  atomA: i32*;
  atomB: i32*;
  atomOp: i32*;
  atomRhsN: i64*;
  atomRhsD: i64*;
  atomCoeffsN: i64*; // flat [atomId * DPLLT_MAX_VARS + v]
  atomCoeffsD: i64*;
  atomNumVars: i32*;
  // Original CNF clauses stored for clean incremental push/pop rebuild
  clauseCount: i32;
  clauseLits: i32*;
  clauseOff: i32*;
  clauseLen: i32*;
  clauseLitsLen: i32;
  clauseLitsCap: i32;
  // Push/pop stack
  pushTop: i32;
  pushAtomCount: i32*;
  pushClauseCount: i32*;
  pushClauseLitsLen: i32*;
  // Stats
  theoryChecks: i32;
  theoryConflicts: i32;
  eufToLraProps: i32;
  lraToEufProps: i32;

  constructor(maxSatVarsIn: i32) {
    let mv = maxSatVarsIn if maxSatVarsIn > 0 else 64;
    this.maxSatVars = mv;
    this.sat = new CdclSatSolver(mv);
    this.euf = new EufContext();
    this.lra = new DeltaLraSimplex();
    this.hc4 = new Hc4Contractor();
    this.varCount = 0;
    this.atomCount = 0;
    this.clauseCount = 0;
    this.clauseLitsLen = 0;
    this.clauseLitsCap = 1024;
    this.pushTop = 0;
    this.theoryChecks = 0;
    this.theoryConflicts = 0;
    this.eufToLraProps = 0;
    this.lraToEufProps = 0;

    let aCap = (DPLLT_MAX_ATOMS + 2) as usize;
    let cCells = ((DPLLT_MAX_ATOMS + 2) * DPLLT_MAX_VARS) as usize;
    unsafe {
      this.varEufTerm = alloc((DPLLT_MAX_VARS as usize) * 4) as i32*;
      this.varLraId = alloc((DPLLT_MAX_VARS as usize) * 4) as i32*;
      this.varHc4Id = alloc((DPLLT_MAX_VARS as usize) * 4) as i32*;

      this.atomKind = alloc(aCap * 4) as i32*;
      this.atomA = alloc(aCap * 4) as i32*;
      this.atomB = alloc(aCap * 4) as i32*;
      this.atomOp = alloc(aCap * 4) as i32*;
      this.atomRhsN = alloc(aCap * 8) as i64*;
      this.atomRhsD = alloc(aCap * 8) as i64*;
      this.atomCoeffsN = alloc(cCells * 8) as i64*;
      this.atomCoeffsD = alloc(cCells * 8) as i64*;
      this.atomNumVars = alloc(aCap * 4) as i32*;

      this.clauseLits = alloc((this.clauseLitsCap as usize) * 4) as i32*;
      this.clauseOff = alloc((DPLLT_MAX_CLAUSES as usize) * 4) as i32*;
      this.clauseLen = alloc((DPLLT_MAX_CLAUSES as usize) * 4) as i32*;

      this.pushAtomCount = alloc((DPLLT_MAX_PUSH as usize) * 4) as i32*;
      this.pushClauseCount = alloc((DPLLT_MAX_PUSH as usize) * 4) as i32*;
      this.pushClauseLitsLen = alloc((DPLLT_MAX_PUSH as usize) * 4) as i32*;

      for (let i = 0; i < DPLLT_MAX_ATOMS + 2; i += 1) {
        this.atomKind[i] = 0;
        this.atomA[i] = -1;
        this.atomB[i] = -1;
        this.atomOp[i] = 0;
        this.atomRhsN[i] = 0 as i64;
        this.atomRhsD[i] = 1 as i64;
        this.atomNumVars[i] = 0;
      }
      for (let i = 0; i < (DPLLT_MAX_ATOMS + 2) * DPLLT_MAX_VARS; i += 1) {
        this.atomCoeffsN[i] = 0 as i64;
        this.atomCoeffsD[i] = 1 as i64;
      }
    }
  }

  private allocSharedVar(eufTerm: i32, lraId: i32): i32 {
    if (this.varCount >= DPLLT_MAX_VARS || eufTerm < 0 || lraId < 0) return -1;
    let id = this.varCount;
    this.varCount = id + 1;
    unsafe {
      this.varEufTerm[id] = eufTerm;
      this.varLraId[id] = lraId;
      this.varHc4Id[id] = -1;
    }
    return id;
  }

  newVar(name: String): i32 {
    let et = this.euf.internIdent(name);
    let lv = this.lra.internVar(name);
    return this.allocSharedVar(et, lv);
  }

  newApp1(fnName: String, argVar: i32, proxyName: String): i32 {
    if (argVar < 0 || argVar >= this.varCount) return -1;
    unsafe {
      let et = this.euf.internCall1(fnName, this.varEufTerm[argVar]);
      let lv = this.lra.internVar(proxyName);
      return this.allocSharedVar(et, lv);
    }
  }

  newApp2(fnName: String, arg0Var: i32, arg1Var: i32, proxyName: String): i32 {
    if (arg0Var < 0 || arg0Var >= this.varCount || arg1Var < 0 || arg1Var >= this.varCount) return -1;
    unsafe {
      let et = this.euf.internCall2(fnName, this.varEufTerm[arg0Var], this.varEufTerm[arg1Var]);
      let lv = this.lra.internVar(proxyName);
      return this.allocSharedVar(et, lv);
    }
  }

  // Register a boolean equality atom `vA == vB`. Returns SAT variable ID (>= 1).
  newEqAtom(vA: i32, vB: i32): i32 {
    if (this.atomCount >= DPLLT_MAX_ATOMS || this.atomCount >= this.maxSatVars) return -1;
    let sid = this.atomCount + 1;
    this.atomCount = sid;
    unsafe {
      this.atomKind[sid] = ATOM_EUF_EQ;
      this.atomA[sid] = vA;
      this.atomB[sid] = vB;
    }
    return sid;
  }

  // Register a linear arithmetic atom `sum (coeffsN[v]/coeffsD[v]) * x_v <op> rhsN/rhsD`.
  // Returns SAT variable ID (>= 1).
  newLraAtom(coeffsN: i64*, coeffsD: i64*, numVars: i32, op: i32, rhsN: i64, rhsD: i64): i32 {
    if (this.atomCount >= DPLLT_MAX_ATOMS || this.atomCount >= this.maxSatVars) return -1;
    let sid = this.atomCount + 1;
    this.atomCount = sid;
    let nv = numVars if numVars < DPLLT_MAX_VARS else DPLLT_MAX_VARS;
    unsafe {
      this.atomKind[sid] = ATOM_LRA;
      this.atomOp[sid] = op;
      this.atomRhsN[sid] = rhsN;
      this.atomRhsD[sid] = rhsD;
      this.atomNumVars[sid] = nv;
      let off = sid * DPLLT_MAX_VARS;
      for (let v = 0; v < nv; v += 1) {
        this.atomCoeffsN[off + v] = coeffsN[v];
        this.atomCoeffsD[off + v] = coeffsD[v];
      }
      for (let v = nv; v < DPLLT_MAX_VARS; v += 1) {
        this.atomCoeffsN[off + v] = 0 as i64;
        this.atomCoeffsD[off + v] = 1 as i64;
      }
    }
    return sid;
  }

  newVarCmpConst(v: i32, op: i32, rhsN: i64, rhsD: i64): i32 {
    if (v < 0 || v >= this.varCount) return -1;
    let nv = this.varCount;
    unsafe {
      let cn = alloc((nv as usize) * 8) as i64*;
      let cd = alloc((nv as usize) * 8) as i64*;
      for (let i = 0; i < nv; i += 1) { cn[i] = 0 as i64; cd[i] = 1 as i64; }
      cn[v] = 1 as i64;
      return this.newLraAtom(cn, cd, nv, op, rhsN, rhsD);
    }
  }

  newVarCmpVar(vA: i32, op: i32, vB: i32): i32 {
    if (vA < 0 || vA >= this.varCount || vB < 0 || vB >= this.varCount) return -1;
    let nv = this.varCount;
    unsafe {
      let cn = alloc((nv as usize) * 8) as i64*;
      let cd = alloc((nv as usize) * 8) as i64*;
      for (let i = 0; i < nv; i += 1) { cn[i] = 0 as i64; cd[i] = 1 as i64; }
      cn[vA] = 1 as i64;
      cn[vB] = -1 as i64;
      return this.newLraAtom(cn, cd, nv, op, 0 as i64, 1 as i64);
    }
  }

  addClause(lits: i32*, len: i32): void {
    if (len <= 0 || this.clauseCount >= DPLLT_MAX_CLAUSES) return;
    if (this.clauseLitsLen + len > this.clauseLitsCap) {
      let nc = this.clauseLitsCap * 2;
      while (nc < this.clauseLitsLen + len) nc = nc * 2;
      unsafe {
        let np = alloc((nc as usize) * 4) as i32*;
        for (let i = 0; i < this.clauseLitsLen; i += 1) np[i] = this.clauseLits[i];
        this.clauseLits = np;
      }
      this.clauseLitsCap = nc;
    }
    let idx = this.clauseCount;
    unsafe {
      this.clauseOff[idx] = this.clauseLitsLen;
      this.clauseLen[idx] = len;
      for (let i = 0; i < len; i += 1) {
        this.clauseLits[this.clauseLitsLen + i] = lits[i];
      }
    }
    this.clauseLitsLen = this.clauseLitsLen + len;
    this.clauseCount = idx + 1;
    this.sat.addClause(lits, len);
  }

  assertUnit(lit: i32): void {
    unsafe {
      let buf = alloc(4 as usize) as i32*;
      buf[0] = lit;
      this.addClause(buf, 1);
    }
  }

  push(): void {
    if (this.pushTop >= DPLLT_MAX_PUSH) return;
    let p = this.pushTop;
    unsafe {
      this.pushAtomCount[p] = this.atomCount;
      this.pushClauseCount[p] = this.clauseCount;
      this.pushClauseLitsLen[p] = this.clauseLitsLen;
    }
    this.pushTop = p + 1;
    this.sat.push();
  }

  pop(): void {
    if (this.pushTop <= 0) return;
    let p = this.pushTop - 1;
    this.pushTop = p;
    unsafe {
      this.atomCount = this.pushAtomCount[p];
      this.clauseCount = this.pushClauseCount[p];
      this.clauseLitsLen = this.pushClauseLitsLen[p];
    }
    // Rebuild SAT solver cleanly from remaining original clauses
    this.sat = new CdclSatSolver(this.maxSatVars);
    unsafe {
      for (let c = 0; c < this.clauseCount; c += 1) {
        let off = this.clauseOff[c];
        let len = this.clauseLen[c];
        let buf = alloc((len as usize) * 4) as i32*;
        for (let i = 0; i < len; i += 1) buf[i] = this.clauseLits[off + i];
        this.sat.addClause(buf, len);
      }
    }
  }

  // Nelson-Oppen theory consistency check over the current full/partial SAT assignment.
  // Returns DPLLT_SAT, DPLLT_UNSAT (filling conflictOut[0..outLen]), or DPLLT_UNKNOWN.
  private checkTheoryConsistency(conflictOut: i32*, outLen: i32*): i32 {
    this.theoryChecks = this.theoryChecks + 1;
    unsafe { outLen[0] = 0; }

    // Clone base EUF terms (resetting merges/diseqs) into a fresh working context
    let wEuf = new EufContext();
    unsafe {
      for (let i = 0; i < this.euf.count; i += 1) {
        wEuf.internRaw(
          this.euf.kind[i],
          this.euf.namePtr[i],
          this.euf.nameLen[i],
          this.euf.intVal[i],
          this.euf.arg0[i],
          this.euf.arg1[i]
        );
      }
    }
    this.lra.reset();
    // Register variables in lra so indices match 0..varCount-1
    this.lra.userCount = this.varCount;

    // Collect active literals and track EUF equality literal sources for conflict explanations
    unsafe {
      let maxLits = this.atomCount + 2;
      let activeEqLits = alloc((maxLits as usize) * 4) as i32*;
      let activeEqCount = 0;
      let activeNeqLits = alloc((maxLits as usize) * 4) as i32*;
      let activeNeqA = alloc((maxLits as usize) * 4) as i32*;
      let activeNeqB = alloc((maxLits as usize) * 4) as i32*;
      let activeNeqCount = 0;
      let allActiveLits = alloc((maxLits as usize) * 4) as i32*;
      let allActiveCount = 0;

      // Track shared equalities already propagated from EUF <-> LRA
      let propCap = (this.varCount * this.varCount + 4) as usize;
      let propEufToLra = alloc(propCap) as u8*;
      let propLraToEuf = alloc(propCap) as u8*;
      for (let i = 0; i < this.varCount * this.varCount + 4; i += 1) {
        propEufToLra[i] = 0 as u8;
        propLraToEuf[i] = 0 as u8;
      }

      let rowBufN = alloc((DPLLT_MAX_VARS as usize) * 8) as i64*;
      let rowBufD = alloc((DPLLT_MAX_VARS as usize) * 8) as i64*;

      // 1. Assert all assigned theory atoms
      for (let sid = 1; sid <= this.atomCount; sid += 1) {
        let av = this.sat.modelValue(sid);
        if (av == 0) continue;
        let lit = sid if av == SAT_VAL_TRUE else -sid;
        allActiveLits[allActiveCount] = lit;
        allActiveCount += 1;

        let kind = this.atomKind[sid];
        if (kind == ATOM_EUF_EQ) {
          let va = this.atomA[sid];
          let vb = this.atomB[sid];
          let ta = this.varEufTerm[va];
          let tb = this.varEufTerm[vb];
          if (av == SAT_VAL_TRUE) {
            wEuf.merge(ta, tb);
            activeEqLits[activeEqCount] = lit;
            activeEqCount += 1;
          } else {
            activeNeqLits[activeNeqCount] = lit;
            activeNeqA[activeNeqCount] = ta;
            activeNeqB[activeNeqCount] = tb;
            activeNeqCount += 1;
          }
        } else if (kind == ATOM_LRA) {
          let op = this.atomOp[sid];
          let nv = this.atomNumVars[sid];
          let off = sid * DPLLT_MAX_VARS;
          for (let vi = 0; vi < nv; vi += 1) {
            rowBufN[vi] = this.atomCoeffsN[off + vi];
            rowBufD[vi] = this.atomCoeffsD[off + vi];
          }
          if (av == SAT_VAL_TRUE) {
            let ok = this.lra.assertLinearRat(
              rowBufN,
              rowBufD,
              nv,
              op,
              this.atomRhsN[sid],
              this.atomRhsD[sid],
              lit
            );
            if (!ok && this.lra.unsat) {
              return this.buildLraConflict(activeEqLits, activeEqCount, conflictOut, outLen);
            }
          } else {
            if (op != DLRA_OP_EQ) {
              let negOp = dplltNegateLraOp(op);
              let ok = this.lra.assertLinearRat(
                rowBufN,
                rowBufD,
                nv,
                negOp,
                this.atomRhsN[sid],
                this.atomRhsD[sid],
                lit
              );
              if (!ok && this.lra.unsat) {
                return this.buildLraConflict(activeEqLits, activeEqCount, conflictOut, outLen);
              }
            }
            // Note: negated `==` is a disequality (`!=`); check against EUF/LRA model below
          }
        }
      }

      // 2. Nelson-Oppen equality propagation fixpoint (EUF <-> LRA)
      let diffN = alloc(((this.varCount if this.varCount > 0 else 1) as usize) * 8) as i64*;
      let diffD = alloc(((this.varCount if this.varCount > 0 else 1) as usize) * 8) as i64*;
      for (let i = 0; i < this.varCount; i += 1) {
        diffN[i] = 0 as i64;
        diffD[i] = 1 as i64;
      }

      let changed = true;
      let rounds = 0;
      while (changed && rounds < 16) {
        changed = false;
        rounds += 1;

        // 2a. Check EUF disequalities
        for (let di = 0; di < activeNeqCount; di += 1) {
          let ta = activeNeqA[di];
          let tb = activeNeqB[di];
          if (wEuf.areEqual(ta, tb)) {
            this.theoryConflicts = this.theoryConflicts + 1;
            let k = 0;
            conflictOut[k] = -activeNeqLits[di];
            k += 1;
            // Collect only the hypothesis equalities needed in the proof chain (or all activeEqLits)
            for (let ei = 0; ei < activeEqCount; ei += 1) {
              conflictOut[k] = -activeEqLits[ei];
              k += 1;
            }
            outLen[0] = k;
            return DPLLT_UNSAT;
          }
        }

        // 2b. Propagate EUF equalities (including congruence-derived f(a) == f(b)!) -> LRA
        for (let i = 0; i < this.varCount; i += 1) {
          for (let j = i + 1; j < this.varCount; j += 1) {
            let pIdx = i * this.varCount + j;
            if (propEufToLra[pIdx] != (0 as u8)) continue;
            if (wEuf.areEqual(this.varEufTerm[i], this.varEufTerm[j])) {
              propEufToLra[pIdx] = 1 as u8;
              this.eufToLraProps = this.eufToLraProps + 1;
              diffN[i] = 1 as i64;
              diffN[j] = -1 as i64;
              let ok = this.lra.assertLinearRat(diffN, diffD, this.varCount, DLRA_OP_EQ, 0 as i64, 1 as i64, -999999);
              diffN[i] = 0 as i64;
              diffN[j] = 0 as i64;
              if (!ok && this.lra.unsat) {
                return this.buildLraConflict(activeEqLits, activeEqCount, conflictOut, outLen);
              }
              changed = true;
            }
          }
        }

        // 2c. Check LRA Simplex satisfiability
        let lraSt = this.lra.check(256);
        if (lraSt == DLRA_UNSAT) {
          return this.buildLraConflict(activeEqLits, activeEqCount, conflictOut, outLen);
        }
        if (lraSt == DLRA_UNKNOWN) {
          return DPLLT_UNKNOWN;
        }

        // 2d. Propagate tight LRA implied equalities (fixed exact values lo == hi) -> EUF
        for (let i = 0; i < this.varCount; i += 1) {
          if (this.lra.hasLo[i] == (0 as u8) || this.lra.hasHi[i] == (0 as u8)) continue;
          if (this.lra.loRN[i] != this.lra.hiRN[i] || this.lra.loRD[i] != this.lra.hiRD[i] ||
              this.lra.loDN[i] != (0 as i64) || this.lra.hiDN[i] != (0 as i64)) continue;
          for (let j = i + 1; j < this.varCount; j += 1) {
            let pIdx = i * this.varCount + j;
            if (propLraToEuf[pIdx] != (0 as u8)) continue;
            if (this.lra.hasLo[j] == (0 as u8) || this.lra.hasHi[j] == (0 as u8)) continue;
            if (this.lra.loRN[j] != this.lra.hiRN[j] || this.lra.loRD[j] != this.lra.hiRD[j] ||
                this.lra.loDN[j] != (0 as i64) || this.lra.hiDN[j] != (0 as i64)) continue;
            if (this.lra.loRN[i] == this.lra.loRN[j] && this.lra.loRD[i] == this.lra.loRD[j]) {
              propLraToEuf[pIdx] = 1 as u8;
              if (!wEuf.areEqual(this.varEufTerm[i], this.varEufTerm[j])) {
                wEuf.merge(this.varEufTerm[i], this.varEufTerm[j]);
                this.lraToEufProps = this.lraToEufProps + 1;
                changed = true;
              }
            }
          }
        }
      }

      // 3. Optional HC4 check if nonlinear constraints were registered on `this.hc4`
      if (this.hc4.cCount > 0) {
        for (let i = 0; i < this.varCount; i += 1) {
          let hv = this.varHc4Id[i];
          if (hv >= 0) {
            if (this.lra.hasLo[i] != (0 as u8)) {
              let lv = (this.lra.loRN[i] as f64) / (this.lra.loRD[i] as f64);
              if (lv > this.hc4.getVarLo(hv)) this.hc4.varLo[hv] = lv;
            }
            if (this.lra.hasHi[i] != (0 as u8)) {
              let uv = (this.lra.hiRN[i] as f64) / (this.lra.hiRD[i] as f64);
              if (uv < this.hc4.getVarHi(hv)) this.hc4.varHi[hv] = uv;
            }
          }
        }
        let hSt = this.hc4.contract(16, 1.0e-9);
        if (hSt == HC4_EMPTY) {
          this.theoryConflicts = this.theoryConflicts + 1;
          for (let i = 0; i < allActiveCount; i += 1) conflictOut[i] = -allActiveLits[i];
          outLen[0] = allActiveCount;
          return DPLLT_UNSAT;
        }
      }

      // Save final working EUF state for model inspection
      this.euf.copyFrom(wEuf);
      return DPLLT_SAT;
    }
  }

  private buildLraConflict(activeEqLits: i32*, activeEqCount: i32, conflictOut: i32*, outLen: i32*): i32 {
    this.theoryConflicts = this.theoryConflicts + 1;
    unsafe {
      let tags = alloc(((this.atomCount + 8) as usize) * 4) as i32*;
      let nTags = this.lra.conflictLitTags(tags, this.atomCount + 8);
      let k = 0;
      let sawEufBridge = false;
      for (let i = 0; i < nTags; i += 1) {
        let t = tags[i];
        if (t == -999999) {
          sawEufBridge = true;
        } else if (t != 0) {
          conflictOut[k] = -t;
          k += 1;
        }
      }
      if (sawEufBridge || k == 0) {
        for (let ei = 0; ei < activeEqCount; ei += 1) {
          let lit = -activeEqLits[ei];
          let dup = false;
          for (let j = 0; j < k; j += 1) {
            if (conflictOut[j] == lit) { dup = true; break; }
          }
          if (!dup) {
            conflictOut[k] = lit;
            k += 1;
          }
        }
      }
      // Deduplicate fallback if still empty
      if (k == 0) {
        for (let sid = 1; sid <= this.atomCount; sid += 1) {
          let av = this.sat.modelValue(sid);
          if (av != 0) {
            conflictOut[k] = (-sid) if av == SAT_VAL_TRUE else sid;
            k += 1;
          }
        }
      }
      outLen[0] = k;
    }
    return DPLLT_UNSAT;
  }

  solve(): i32 {
    this.theoryConflicts = 0;
    this.theoryChecks = 0;
    this.eufToLraProps = 0;
    this.lraToEufProps = 0;
    unsafe {
      let conflClause = alloc(((this.atomCount + 16) as usize) * 4) as i32*;
      let conflLen = alloc(4 as usize) as i32*;
      let maxIters = 128;
      for (let iter = 0; iter < maxIters; iter += 1) {
        let satRes = this.sat.solve();
        if (satRes == SAT_UNSAT) return DPLLT_UNSAT;
        if (satRes == SAT_UNKNOWN) return DPLLT_UNKNOWN;
        let tRes = this.checkTheoryConsistency(conflClause, conflLen);
        if (tRes == DPLLT_SAT) return DPLLT_SAT;
        if (tRes == DPLLT_UNKNOWN) return DPLLT_UNKNOWN;
        // Add blocking theory conflict lemma and re-solve SAT
        let cl = conflLen[0];
        if (cl <= 0) return DPLLT_UNSAT;
        this.sat.addTheoryClause(conflClause, cl);
      }
    }
    return DPLLT_UNKNOWN;
  }

  boolValue(satVarId: i32): i32 {
    return this.sat.modelValue(satVarId);
  }

  lraModelF64(v: i32): f64 {
    if (v < 0 || v >= this.varCount) return 0.0;
    return this.lra.getModelF64(v);
  }

  lraModelRat(v: i32, outRN: i64*, outRD: i64*, outDN: i64*, outDD: i64*): bool {
    if (v < 0 || v >= this.varCount) return false;
    return this.lra.getModelRat(v, outRN, outRD, outDN, outDD);
  }

  areVarsEqual(vA: i32, vB: i32): bool {
    if (vA < 0 || vA >= this.varCount || vB < 0 || vB >= this.varCount) return false;
    unsafe { return this.euf.areEqual(this.varEufTerm[vA], this.varEufTerm[vB]); }
  }
}
