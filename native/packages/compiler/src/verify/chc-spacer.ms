// SPDX-License-Identifier: AGPL-3.0-or-later
// Full Spacer / IC3-PDR Engine for Linear & Nonlinear Constrained Horn Clauses (CHCs).
//
// Features:
//   - Frame sequences F_0(P), F_1(P), ..., F_k(P) per relational predicate P
//   - Proof-obligation (POB) min-(level, depth) priority queue
//   - Craig-interpolant lemma learning (via `craig-interp.ms` Farkas dual simplex)
//   - Inductive generalization via MIC-style literal dropping / weakening
//   - Reachability must-summaries for sound linear & nonlinear Horn clause solving
//   - Concrete counterexample (CEX) step trace extraction for UNSAFE systems
//   - Structured `SpacerHornCert` inductive-invariant certificate builder + independent
//     self-checking validator `verifyHornCert` (initiation, consecution, safety)
//   - Convenience builders for loop invariants and pointer-loop bounds
//
// Zero generics; strict `unsafe`; Stage-0 compatible.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  CRAIG_FOUND,
  craigInterpolate,
  craigTryTightenToInt,
  LinConstraint,
  linConstrAssertIntoTableau,
  linConstrAssertRemapped,
  LinConstraintSet,
  linConstrEquals,
  linConstrIsFalse,
  linConstrIsTrue,
  linConstrNegate,
  linConstrNegateInt,
  linConstrSatisfiedBy,
} from "./craig-interp";
import { LRA_MAX_USER_VARS, LRA_SAT, LRA_UNSAT, LraTableau } from "./lra";

export const CHC_SAFE: i32 = 0;
export const CHC_UNSAFE: i32 = 1;
export const CHC_UNKNOWN: i32 = 2;

export const CHC_FACT: i32 = 0;
export const CHC_RULE: i32 = 1;
export const CHC_QUERY: i32 = 2;

const SP_TOL: f64 = 1.0e-6;
const SP_MAX_SPLIT_BRANCHES: i32 = 64;
const SP_MAX_LEMMAS_PER_FRAME: i32 = 64;

function spAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function spRoundF64(x: f64): f64 {
  let r: i32 = (x + 0.5) as i32 if x >= 0.0 else (x - 0.5) as i32;
  return r as f64;
}

function spModelValue(tab: LraTableau, varIdx: i32, intMode: bool): f64 {
  unsafe {
    let r = tab.valR[varIdx];
    let d = tab.valD[varIdx];
    let eff = r;
    if (d > 1.0e-12) eff = r + 0.5;
    else if (d < -1.0e-12) eff = r - 0.5;
    if (intMode) return spRoundF64(eff);
    return eff;
  }
}

function spNegate(c: LinConstraint, intMode: bool): LinConstraint {
  if (intMode) return linConstrNegateInt(c);
  return linConstrNegate(c);
}

// Disjunction of linear inequalities: l_0 \/ l_1 \/ ... \/ l_{litCount-1}.
// When `litCount == 1`, represents a unit linear inequality lemma.
export class ChcLemma {
  lits: LinConstraintSet;
  originRule: i32;
  fromCraig: bool;
  next: ChcLemma?;

  constructor(lits: LinConstraintSet, originRule: i32, fromCraig: bool) {
    this.lits = lits;
    this.originRule = originRule;
    this.fromCraig = fromCraig;
    this.next = null;
  }
}

export function chcUnitLemma(c: LinConstraint, originRule: i32, fromCraig: bool): ChcLemma {
  let ls = new LinConstraintSet(c.numVars, 1);
  ls.addConstraint(c);
  return new ChcLemma(ls, originRule, fromCraig);
}

export function chcLemmaEquals(a: ChcLemma, b: ChcLemma): bool {
  if (a.lits.count != b.lits.count || a.lits.numVars != b.lits.numVars) return false;
  let i: i32 = 0;
  while (i < a.lits.count) {
    let la = a.lits.get(i);
    if (!b.lits.contains(la, SP_TOL)) return false;
    i += 1;
  }
  return true;
}

// Horn clause:
//   CHC_FACT:  constraints => headPred(headArgs)
//   CHC_RULE:  /\_{b < bodyPredCount} bodyPreds[b](bodyArgs_b) /\ constraints => headPred(headArgs)
//   CHC_QUERY: /\_{b < bodyPredCount} bodyPreds[b](bodyArgs_b) /\ constraints => false
export class ChcClause {
  id: i32;
  kind: i32;
  headPred: i32;
  headArity: i32;
  headArgs: i32*;
  bodyPredCount: i32;
  bodyPreds: i32*;
  bodyArities: i32*;
  bodyArgOffsets: i32*;
  bodyArgs: i32*;
  numLocalVars: i32;
  constraints: LinConstraintSet;
  next: ChcClause?;

  constructor(
    id: i32,
    kind: i32,
    headPred: i32,
    headArity: i32,
    headArgs: i32*,
    bodyPredCount: i32,
    bodyPreds: i32*,
    bodyArities: i32*,
    bodyArgOffsets: i32*,
    bodyArgs: i32*,
    numLocalVars: i32,
    constraints: LinConstraintSet
  ) {
    this.id = id;
    this.kind = kind;
    this.headPred = headPred;
    this.headArity = headArity;
    this.headArgs = headArgs;
    this.bodyPredCount = bodyPredCount;
    this.bodyPreds = bodyPreds;
    this.bodyArities = bodyArities;
    this.bodyArgOffsets = bodyArgOffsets;
    this.bodyArgs = bodyArgs;
    this.numLocalVars = numLocalVars;
    this.constraints = constraints;
    this.next = null;
  }
}

export class ChcHornSystem {
  predCount: i32;
  predCap: i32;
  predArities: i32*;
  predPtrs: usize*;
  predLens: i32*;
  clauseCount: i32;
  clausesHead: ChcClause?;
  clausesTail: ChcClause?;
  intMode: bool;

  constructor(intMode: bool) {
    this.predCount = 0;
    this.predCap = 16;
    this.clauseCount = 0;
    this.clausesHead = null;
    this.clausesTail = null;
    this.intMode = intMode;
    unsafe {
      this.predArities = alloc(64 as usize) as i32*;
      this.predPtrs = alloc(128 as usize) as usize*;
      this.predLens = alloc(64 as usize) as i32*;
    }
  }

  private growPreds(): void {
    let nc = this.predCap * 2;
    unsafe {
      let na = alloc((nc * 4) as usize) as i32*;
      let np = alloc((nc * 8) as usize) as usize*;
      let nl = alloc((nc * 4) as usize) as i32*;
      let i: i32 = 0;
      while (i < this.predCount) {
        na[i] = this.predArities[i];
        np[i] = this.predPtrs[i];
        nl[i] = this.predLens[i];
        i += 1;
      }
      this.predArities = na;
      this.predPtrs = np;
      this.predLens = nl;
      this.predCap = nc;
    }
  }

  addPredicate(name: String, arity: i32): i32 {
    if (this.predCount >= this.predCap) this.growPreds();
    let id = this.predCount;
    let ar = arity if arity > 0 else 1;
    unsafe {
      this.predArities[id] = ar;
      this.predPtrs[id] = name.data as usize;
      this.predLens[id] = name.len as i32;
    }
    this.predCount = id + 1;
    return id;
  }

  getPredArity(p: i32): i32 {
    if (p < 0 || p >= this.predCount) return 0;
    unsafe { return this.predArities[p]; }
  }

  getPredName(p: i32): String {
    if (p < 0 || p >= this.predCount) return String.fromCString("" as usize);
    unsafe { return String.new(this.predPtrs[p], this.predLens[p] as isize); }
  }

  private copyI32Slice(src: i32*, len: i32): i32* {
    let n = len if len > 0 else 1;
    unsafe {
      let dst = alloc((n * 4) as usize) as i32*;
      let i: i32 = 0;
      while (i < len) {
        dst[i] = src[i];
        i += 1;
      }
      return dst;
    }
  }

  private appendClause(cl: ChcClause): i32 {
    let t = this.clausesTail;
    if (t == null) this.clausesHead = cl;
    else t.next = cl;
    this.clausesTail = cl;
    this.clauseCount = this.clauseCount + 1;
    return cl.id;
  }

  addFact(headPred: i32, headArgs: i32*, constraints: LinConstraintSet): i32 {
    let ar = this.getPredArity(headPred);
    let ha = this.copyI32Slice(headArgs, ar);
    let nLocal = constraints.numVars;
    let cl = new ChcClause(
      this.clauseCount,
      CHC_FACT,
      headPred,
      ar,
      ha,
      0,
      0 as i32*,
      0 as i32*,
      0 as i32*,
      0 as i32*,
      nLocal,
      constraints
    );
    return this.appendClause(cl);
  }

  addRuleLinear(
    headPred: i32,
    headArgs: i32*,
    bodyPred: i32,
    bodyArgs: i32*,
    numLocalVars: i32,
    constraints: LinConstraintSet
  ): i32 {
    unsafe {
      let bPreds = alloc(4 as usize) as i32*;
      let bOffs = alloc(4 as usize) as i32*;
      bPreds[0] = bodyPred;
      bOffs[0] = 0;
      let bAr = this.getPredArity(bodyPred);
      return this.addRuleNonlinear(headPred, headArgs, 1, bPreds, bOffs, bodyArgs, bAr, numLocalVars, constraints);
    }
  }

  addRuleNonlinear(
    headPred: i32,
    headArgs: i32*,
    bodyPredCount: i32,
    bodyPreds: i32*,
    bodyArgOffsets: i32*,
    bodyArgs: i32*,
    totalBodyArgs: i32,
    numLocalVars: i32,
    constraints: LinConstraintSet
  ): i32 {
    let hAr = this.getPredArity(headPred);
    let ha = this.copyI32Slice(headArgs, hAr);
    let bp = this.copyI32Slice(bodyPreds, bodyPredCount);
    let bo = this.copyI32Slice(bodyArgOffsets, bodyPredCount);
    let ba = this.copyI32Slice(bodyArgs, totalBodyArgs);
    unsafe {
      let bArs = alloc(((bodyPredCount if bodyPredCount > 0 else 1) * 4) as usize) as i32*;
      let i: i32 = 0;
      while (i < bodyPredCount) {
        bArs[i] = this.getPredArity(bodyPreds[i]);
        i += 1;
      }
      let nLocal = numLocalVars if numLocalVars >= constraints.numVars else constraints.numVars;
      let cl = new ChcClause(
        this.clauseCount,
        CHC_RULE,
        headPred,
        hAr,
        ha,
        bodyPredCount,
        bp,
        bArs,
        bo,
        ba,
        nLocal,
        constraints
      );
      return this.appendClause(cl);
    }
  }

  addQuery(bodyPred: i32, bodyArgs: i32*, constraints: LinConstraintSet): i32 {
    unsafe {
      let bPreds = alloc(4 as usize) as i32*;
      let bOffs = alloc(4 as usize) as i32*;
      bPreds[0] = bodyPred;
      bOffs[0] = 0;
      let bAr = this.getPredArity(bodyPred);
      return this.addQueryNonlinear(1, bPreds, bOffs, bodyArgs, bAr, constraints.numVars, constraints);
    }
  }

  addQueryNonlinear(
    bodyPredCount: i32,
    bodyPreds: i32*,
    bodyArgOffsets: i32*,
    bodyArgs: i32*,
    totalBodyArgs: i32,
    numLocalVars: i32,
    constraints: LinConstraintSet
  ): i32 {
    let bp = this.copyI32Slice(bodyPreds, bodyPredCount);
    let bo = this.copyI32Slice(bodyArgOffsets, bodyPredCount);
    let ba = this.copyI32Slice(bodyArgs, totalBodyArgs);
    unsafe {
      let bArs = alloc(((bodyPredCount if bodyPredCount > 0 else 1) * 4) as usize) as i32*;
      let i: i32 = 0;
      while (i < bodyPredCount) {
        bArs[i] = this.getPredArity(bodyPreds[i]);
        i += 1;
      }
      let nLocal = numLocalVars if numLocalVars >= constraints.numVars else constraints.numVars;
      let cl = new ChcClause(
        this.clauseCount,
        CHC_QUERY,
        -1,
        0,
        0 as i32*,
        bodyPredCount,
        bp,
        bArs,
        bo,
        ba,
        nLocal,
        constraints
      );
      return this.appendClause(cl);
    }
  }
}

export class ChcCexStep {
  step: i32;
  pred: i32;
  clauseId: i32;
  arity: i32;
  values: f64*;
  next: ChcCexStep?;

  constructor(step: i32, pred: i32, clauseId: i32, arity: i32, values: f64*) {
    this.step = step;
    this.pred = pred;
    this.clauseId = clauseId;
    this.arity = arity;
    this.values = values;
    this.next = null;
  }
}

export class ChcReachModel {
  pred: i32;
  arity: i32;
  values: f64*;
  clauseId: i32;
  parent: ChcReachModel?;
  next: ChcReachModel?;

  constructor(pred: i32, arity: i32, values: f64*, clauseId: i32, parent: ChcReachModel?) {
    this.pred = pred;
    this.arity = arity;
    this.values = values;
    this.clauseId = clauseId;
    this.parent = parent;
    this.next = null;
  }
}

export class SpacerPob {
  pred: i32;
  level: i32;
  cube: LinConstraintSet;
  isExact: bool;
  depth: i32;
  parent: SpacerPob?;
  triggerClause: i32;
  next: SpacerPob?;

  constructor(
    pred: i32,
    level: i32,
    cube: LinConstraintSet,
    isExact: bool,
    depth: i32,
    parent: SpacerPob?,
    triggerClause: i32
  ) {
    this.pred = pred;
    this.level = level;
    this.cube = cube;
    this.isExact = isExact;
    this.depth = depth;
    this.parent = parent;
    this.triggerClause = triggerClause;
    this.next = null;
  }
}

export class HornPredInv {
  pred: i32;
  arity: i32;
  lemmaCount: i32;
  lemmasHead: ChcLemma?;
  lemmasTail: ChcLemma?;
  next: HornPredInv?;

  constructor(pred: i32, arity: i32) {
    this.pred = pred;
    this.arity = arity;
    this.lemmaCount = 0;
    this.lemmasHead = null;
    this.lemmasTail = null;
    this.next = null;
  }

  addLemma(lem: ChcLemma): void {
    let cur = this.lemmasHead;
    while (cur != null) {
      if (chcLemmaEquals(cur, lem)) return;
      cur = cur.next;
    }
    let copy = new ChcLemma(lem.lits, lem.originRule, lem.fromCraig);
    let t = this.lemmasTail;
    if (t == null) this.lemmasHead = copy;
    else t.next = copy;
    this.lemmasTail = copy;
    this.lemmaCount = this.lemmaCount + 1;
  }
}

export class SpacerHornCert {
  predCount: i32;
  convergedLevel: i32;
  craigLemmasUsed: i32;
  predsHead: HornPredInv?;
  predsTail: HornPredInv?;
  initiationOk: bool;
  consecutionOk: bool;
  safetyOk: bool;
  verified: bool;

  constructor(predCount: i32, convergedLevel: i32, craigLemmasUsed: i32) {
    this.predCount = predCount;
    this.convergedLevel = convergedLevel;
    this.craigLemmasUsed = craigLemmasUsed;
    this.predsHead = null;
    this.predsTail = null;
    this.initiationOk = false;
    this.consecutionOk = false;
    this.safetyOk = false;
    this.verified = false;
  }

  addPredInv(pi: HornPredInv): void {
    pi.next = null;
    let t = this.predsTail;
    if (t == null) this.predsHead = pi;
    else t.next = pi;
    this.predsTail = pi;
  }

  getPredInv(pred: i32): HornPredInv? {
    let cur = this.predsHead;
    while (cur != null) {
      if (cur.pred == pred) return cur;
      cur = cur.next;
    }
    return null;
  }

  totalLemmas(): i32 {
    let total: i32 = 0;
    let cur = this.predsHead;
    while (cur != null) {
      total += cur.lemmaCount;
      cur = cur.next;
    }
    return total;
  }
}

export class ChcSpacerResult {
  status: i32;
  depth: i32;
  iterations: i32;
  craigLemmas: i32;
  droppedLiterals: i32;
  cexHead: ChcCexStep?;
  cexLen: i32;
  cert: SpacerHornCert?;

  constructor(status: i32) {
    this.status = status;
    this.depth = 0;
    this.iterations = 0;
    this.craigLemmas = 0;
    this.droppedLiterals = 0;
    this.cexHead = null;
    this.cexLen = 0;
    this.cert = null;
  }

  getCexValue(step: i32, varIdx: i32): f64 {
    let cur = this.cexHead;
    while (cur != null) {
      if (cur.step == step) {
        if (varIdx >= 0 && varIdx < cur.arity) {
          unsafe { return cur.values[varIdx]; }
        }
        return 0.0;
      }
      cur = cur.next;
    }
    return 0.0;
  }
}

// Helper: assert a lemma list (unit lemmas directly, disjunctive lemmas via backtracking case-split).
// Returns LRA_SAT (and populates `outModel` if non-null), LRA_UNSAT, or LRA_UNKNOWN.
class DisjItem {
  lemma: ChcLemma;
  varMap: i32*;
  mapLen: i32;
  next: DisjItem?;

  constructor(lemma: ChcLemma, varMap: i32*, mapLen: i32) {
    this.lemma = lemma;
    this.varMap = varMap;
    this.mapLen = mapLen;
    this.next = null;
  }
}

function checkConjunctionWithDisj(
  base: LinConstraintSet,
  numLocalVars: i32,
  disjCur: DisjItem?,
  intMode: bool,
  branchesLeft: i32*,
  modelOut: f64*,
  modelLen: i32
): i32 {
  if (disjCur == null) {
    if (numLocalVars > LRA_MAX_USER_VARS) return 2; // LRA_UNKNOWN
    let tab = new LraTableau();
    if (!base.assertAllIntoTableau(tab)) return LRA_UNSAT;
    let st = tab.check(300);
    if (st == LRA_SAT && modelOut as usize != (0 as usize)) {
      let lim = modelLen if modelLen < numLocalVars else numLocalVars;
      let v: i32 = 0;
      unsafe {
        while (v < lim) {
          modelOut[v] = spModelValue(tab, v, intMode);
          v += 1;
        }
      }
    }
    return st;
  }

  let lCount = disjCur.lemma.lits.count;
  let i: i32 = 0;
  while (i < lCount) {
    unsafe {
      if (branchesLeft[0] <= 0) return 2; // Conservative UNKNOWN on split budget exhaustion
      branchesLeft[0] = branchesLeft[0] - 1;
    }
    let saved = base.count;
    base.addRemappedFrom(disjCur.lemma.lits, i, disjCur.varMap, disjCur.mapLen);
    let r = checkConjunctionWithDisj(base, numLocalVars, disjCur.next, intMode, branchesLeft, modelOut, modelLen);
    base.count = saved;
    if (r == LRA_SAT) return LRA_SAT;
    if (r != LRA_UNSAT) return r;
    i += 1;
  }
  return LRA_UNSAT;
}

function checkBaseWithDisj(
  base: LinConstraintSet,
  numLocalVars: i32,
  disjHead: DisjItem?,
  intMode: bool,
  modelOut: f64*,
  modelLen: i32
): i32 {
  unsafe {
    let budget = alloc(4 as usize) as i32*;
    budget[0] = SP_MAX_SPLIT_BRANCHES;
    return checkConjunctionWithDisj(base, numLocalVars, disjHead, intMode, budget, modelOut, modelLen);
  }
}

// Helper: append unit lemmas from `lemList` into `dst` (remapped) and queue multi-literal lemmas into `disjHead`.
function collectPredLemmas(
  lemList: ChcLemma?,
  varMap: i32*,
  mapLen: i32,
  dst: LinConstraintSet,
  disjHeadIn: DisjItem?
): DisjItem? {
  let dHead = disjHeadIn;
  let cur = lemList;
  while (cur != null) {
    if (cur.lits.count == 1) {
      dst.addRemappedFrom(cur.lits, 0, varMap, mapLen);
    } else if (cur.lits.count > 1) {
      let item = new DisjItem(cur, varMap, mapLen);
      item.next = dHead;
      dHead = item;
    }
    cur = cur.next;
  }
  return dHead;
}

// Independent TCB certificate checker for `SpacerHornCert`.
// Verifies all three Constrained Horn Clause inductive proof obligations:
//   1. Initiation:  for every Fact(phi => P(args)),   phi /\ !I_P(args) is UNSAT
//   2. Consecution: for every Rule(/\ B_j /\ phi => H(h)), (/\ I_{B_j}) /\ phi /\ !I_H(h) is UNSAT
//   3. Safety:      for every Query(/\ B_j /\ phi => false), (/\ I_{B_j}) /\ phi is UNSAT
export function verifyHornCert(sys: ChcHornSystem, cert: SpacerHornCert): bool {
  let initOk = true;
  let consOk = true;
  let safeOk = true;

  let cl = sys.clausesHead;
  while (cl != null) {
    if (cl.kind == CHC_FACT) {
      let inv = cert.getPredInv(cl.headPred);
      if (inv != null) {
        let lem = inv.lemmasHead;
        while (lem != null) {
          let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + lem.lits.count + 2);
          let i: i32 = 0;
          while (i < cl.constraints.count) {
            cs.addConstraint(cl.constraints.get(i));
            i += 1;
          }
          i = 0;
          while (i < lem.lits.count) {
            let negL = spNegate(lem.lits.get(i), sys.intMode);
            let tmp = new LinConstraintSet(negL.numVars, 1);
            tmp.addConstraint(negL);
            cs.addRemappedFrom(tmp, 0, cl.headArgs, cl.headArity);
            i += 1;
          }
          let st = checkBaseWithDisj(cs, cl.numLocalVars, null, sys.intMode, 0 as f64*, 0);
          if (st != LRA_UNSAT) {
            initOk = false;
            break;
          }
          lem = lem.next;
        }
      }
    } else if (cl.kind == CHC_RULE) {
      let hInv = cert.getPredInv(cl.headPred);
      if (hInv != null) {
        let hLem = hInv.lemmasHead;
        while (hLem != null) {
          let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + hLem.lits.count + 16);
          let i: i32 = 0;
          while (i < cl.constraints.count) {
            cs.addConstraint(cl.constraints.get(i));
            i += 1;
          }
          let dHead: DisjItem? = null;
          let bi: i32 = 0;
          while (bi < cl.bodyPredCount) {
            unsafe {
              let bp = cl.bodyPreds[bi];
              let bAr = cl.bodyArities[bi];
              let bOff = cl.bodyArgOffsets[bi];
              let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
              let bInv = cert.getPredInv(bp);
              if (bInv != null) {
                dHead = collectPredLemmas(bInv.lemmasHead, bArgsPtr, bAr, cs, dHead);
              }
            }
            bi += 1;
          }
          i = 0;
          while (i < hLem.lits.count) {
            let negL = spNegate(hLem.lits.get(i), sys.intMode);
            let tmp = new LinConstraintSet(negL.numVars, 1);
            tmp.addConstraint(negL);
            cs.addRemappedFrom(tmp, 0, cl.headArgs, cl.headArity);
            i += 1;
          }
          let st = checkBaseWithDisj(cs, cl.numLocalVars, dHead, sys.intMode, 0 as f64*, 0);
          if (st != LRA_UNSAT) {
            consOk = false;
            break;
          }
          hLem = hLem.next;
        }
      }
    } else if (cl.kind == CHC_QUERY) {
      let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + 16);
      let i: i32 = 0;
      while (i < cl.constraints.count) {
        cs.addConstraint(cl.constraints.get(i));
        i += 1;
      }
      let dHead: DisjItem? = null;
      let bi: i32 = 0;
      while (bi < cl.bodyPredCount) {
        unsafe {
          let bp = cl.bodyPreds[bi];
          let bAr = cl.bodyArities[bi];
          let bOff = cl.bodyArgOffsets[bi];
          let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
          let bInv = cert.getPredInv(bp);
          if (bInv != null) {
            dHead = collectPredLemmas(bInv.lemmasHead, bArgsPtr, bAr, cs, dHead);
          }
        }
        bi += 1;
      }
      let st = checkBaseWithDisj(cs, cl.numLocalVars, dHead, sys.intMode, 0 as f64*, 0);
      if (st != LRA_UNSAT) {
        safeOk = false;
      }
    }
    cl = cl.next;
  }

  cert.initiationOk = initOk;
  cert.consecutionOk = consOk;
  cert.safetyOk = safeOk;
  cert.verified = initOk && consOk && safeOk;
  return cert.verified;
}

class FrameSlot {
  head: ChcLemma?;
  tail: ChcLemma?;
  count: i32;

  constructor() {
    this.head = null;
    this.tail = null;
    this.count = 0;
  }

  contains(lem: ChcLemma): bool {
    let cur = this.head;
    while (cur != null) {
      if (chcLemmaEquals(cur, lem)) return true;
      cur = cur.next;
    }
    return false;
  }

  add(lem: ChcLemma): bool {
    if (this.contains(lem)) return false;
    if (this.count >= SP_MAX_LEMMAS_PER_FRAME) return false;
    let copy = new ChcLemma(lem.lits, lem.originRule, lem.fromCraig);
    let t = this.tail;
    if (t == null) this.head = copy;
    else t.next = copy;
    this.tail = copy;
    this.count = this.count + 1;
    return true;
  }
}

export class ChcSpacerSolver {
  sys: ChcHornSystem;
  maxDepth: i32;
  maxIterations: i32;
  frameNodesHead: FrameNode?;
  pobQueueHead: SpacerPob?;
  reachHead: ChcReachModel?;
  reachTail: ChcReachModel?;
  iterations: i32;
  craigLemmas: i32;
  droppedLiterals: i32;

  constructor(sys: ChcHornSystem, maxDepth: i32) {
    this.sys = sys;
    this.maxDepth = maxDepth if maxDepth > 0 else 12;
    this.maxIterations = 512;
    this.frameNodesHead = null;
    this.pobQueueHead = null;
    this.reachHead = null;
    this.reachTail = null;
    this.iterations = 0;
    this.craigLemmas = 0;
    this.droppedLiterals = 0;
  }

  private getOrCreateFrame(pred: i32, level: i32): FrameSlot {
    let cur = this.frameNodesHead;
    while (cur != null) {
      if (cur.pred == pred && cur.level == level) return cur.slot;
      cur = cur.next;
    }
    let s = new FrameSlot();
    let n = new FrameNode(pred, level, s);
    n.next = this.frameNodesHead;
    this.frameNodesHead = n;
    return s;
  }

  private getFrameHead(pred: i32, level: i32): ChcLemma? {
    let cur = this.frameNodesHead;
    while (cur != null) {
      if (cur.pred == pred && cur.level == level) return cur.slot.head;
      cur = cur.next;
    }
    return null;
  }

  private addLemmaUpTo(pred: i32, maxLevel: i32, lem: ChcLemma): bool {
    let added = false;
    let lv: i32 = 1;
    while (lv <= maxLevel) {
      if (this.getOrCreateFrame(pred, lv).add(lem)) added = true;
      lv += 1;
    }
    return added;
  }

  // Min-(level, depth) priority queue push.
  private pushPob(pob: SpacerPob): void {
    let h = this.pobQueueHead;
    if (h == null || pob.level < h.level || (pob.level == h.level && pob.depth < h.depth)) {
      pob.next = h;
      this.pobQueueHead = pob;
      return;
    }
    let prev = h;
    let cur = h.next;
    while (cur != null && (cur.level < pob.level || (cur.level == pob.level && cur.depth <= pob.depth))) {
      prev = cur;
      cur = cur.next;
    }
    pob.next = cur;
    prev.next = pob;
  }

  private popPob(): SpacerPob? {
    let h = this.pobQueueHead;
    if (h == null) return null;
    this.pobQueueHead = h.next;
    h.next = null;
    return h;
  }

  private recordReachModel(pred: i32, vals: f64*, clauseId: i32, parent: ChcReachModel?): ChcReachModel {
    let ar = this.sys.getPredArity(pred);
    // Avoid duplicates.
    let cur = this.reachHead;
    while (cur != null) {
      if (cur.pred == pred && cur.arity == ar) {
        let same = true;
        let i: i32 = 0;
        unsafe {
          while (i < ar) {
            if (spAbs(cur.values[i] - vals[i]) > SP_TOL) { same = false; break; }
            i += 1;
          }
        }
        if (same) return cur;
      }
      cur = cur.next;
    }
    unsafe {
      let vc = alloc((ar * 8) as usize) as f64*;
      let i: i32 = 0;
      while (i < ar) { vc[i] = vals[i]; i += 1; }
      let rm = new ChcReachModel(pred, ar, vc, clauseId, parent);
      let t = this.reachTail;
      if (t == null) this.reachHead = rm;
      else t.next = rm;
      this.reachTail = rm;
      return rm;
    }
  }

  private findKnownReachModel(pred: i32, vals: f64*): ChcReachModel? {
    let ar = this.sys.getPredArity(pred);
    // 1. Check recorded must-summary reachable states.
    let cur = this.reachHead;
    while (cur != null) {
      if (cur.pred == pred && cur.arity == ar) {
        let same = true;
        let i: i32 = 0;
        unsafe {
          while (i < ar) {
            if (spAbs(cur.values[i] - vals[i]) > SP_TOL) { same = false; break; }
            i += 1;
          }
        }
        if (same) return cur;
      }
      cur = cur.next;
    }
    // 2. Check directly against facts of `pred`.
    let cl = this.sys.clausesHead;
    while (cl != null) {
      if (cl.kind == CHC_FACT && cl.headPred == pred) {
        let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + ar * 2 + 2);
        let i: i32 = 0;
        while (i < cl.constraints.count) {
          cs.addConstraint(cl.constraints.get(i));
          i += 1;
        }
        unsafe {
          i = 0;
          while (i < ar) {
            let lv = cl.headArgs[i];
            cs.addEq(lv, vals[i]);
            i += 1;
          }
        }
        if (checkBaseWithDisj(cs, cl.numLocalVars, null, this.sys.intMode, 0 as f64*, 0) == LRA_SAT) {
          return this.recordReachModel(pred, vals, cl.id, null);
        }
      }
      cl = cl.next;
    }
    return null;
  }

  // Test if any recorded reachable state of `bodyPred` allows `rule /\ pobCube` to fire cleanly.
  private tryFireRuleFromReach(cl: ChcClause, targetCube: LinConstraintSet, outHeadVals: f64*): ChcReachModel? {
    if (cl.bodyPredCount != 1) return null;
    unsafe {
      let bp = cl.bodyPreds[0];
      let bAr = cl.bodyArities[0];
      let rm = this.reachHead;
      while (rm != null) {
        if (rm.pred == bp && rm.arity == bAr) {
          let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + targetCube.count + bAr * 2 + 2);
          let i: i32 = 0;
          while (i < cl.constraints.count) {
            cs.addConstraint(cl.constraints.get(i));
            i += 1;
          }
          i = 0;
          while (i < bAr) {
            cs.addEq(cl.bodyArgs[i], rm.values[i]);
            i += 1;
          }
          i = 0;
          while (i < targetCube.count) {
            cs.addRemappedFrom(targetCube, i, cl.headArgs, cl.headArity);
            i += 1;
          }
          let localM = alloc(((cl.numLocalVars if cl.numLocalVars > 0 else 1) * 8) as usize) as f64*;
          if (checkBaseWithDisj(cs, cl.numLocalVars, null, this.sys.intMode, localM, cl.numLocalVars) == LRA_SAT) {
            i = 0;
            while (i < cl.headArity) {
              outHeadVals[i] = localM[cl.headArgs[i]];
              i += 1;
            }
            return rm;
          }
        }
        rm = rm.next;
      }
    }
    return null;
  }

  // Reconstruct forward counterexample trace (step 0 = Init .. step d = Hazard) from reachability chain.
  private buildCexFromReach(leaf: ChcReachModel, outLen: i32*): ChcCexStep? {
    let head: ChcCexStep? = null;
    let count: i32 = 0;
    let cur: ChcReachModel? = leaf;
    while (cur != null) {
      count += 1;
      cur = cur.parent;
    }
    let idx = count - 1;
    cur = leaf;
    while (cur != null) {
      let st = new ChcCexStep(idx, cur.pred, cur.clauseId, cur.arity, cur.values);
      st.next = head;
      head = st;
      idx -= 1;
      cur = cur.parent;
    }
    unsafe { outLen[0] = count; }
    return head;
  }

  // Test if `cube` on `pred` is satisfiable under some Fact clause of `pred`.
  // Returns winning clauseId (>= 0) and writes concrete model to `modelOut`, or -1 if UNSAT.
  private checkFactsSat(pred: i32, cube: LinConstraintSet, modelOut: f64*): i32 {
    let ar = this.sys.getPredArity(pred);
    let cl = this.sys.clausesHead;
    while (cl != null) {
      if (cl.kind == CHC_FACT && cl.headPred == pred) {
        let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + cube.count + 2);
        let i: i32 = 0;
        while (i < cl.constraints.count) {
          cs.addConstraint(cl.constraints.get(i));
          i += 1;
        }
        i = 0;
        while (i < cube.count) {
          cs.addRemappedFrom(cube, i, cl.headArgs, cl.headArity);
          i += 1;
        }
        unsafe {
          let localM = alloc(((cl.numLocalVars if cl.numLocalVars > 0 else 1) * 8) as usize) as f64*;
          let st = checkBaseWithDisj(cs, cl.numLocalVars, null, this.sys.intMode, localM, cl.numLocalVars);
          if (st == LRA_SAT) {
            if (modelOut as usize != (0 as usize)) {
              i = 0;
              while (i < ar) {
                modelOut[i] = localM[cl.headArgs[i]];
                i += 1;
              }
            }
            return cl.id;
          }
        }
      }
      cl = cl.next;
    }
    return -1;
  }

  // Test if `lemma` holds on ALL Fact clauses of `pred`.
  private isLemmaInitValid(pred: i32, lem: ChcLemma): bool {
    let cl = this.sys.clausesHead;
    while (cl != null) {
      if (cl.kind == CHC_FACT && cl.headPred == pred) {
        let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + lem.lits.count + 2);
        let i: i32 = 0;
        while (i < cl.constraints.count) {
          cs.addConstraint(cl.constraints.get(i));
          i += 1;
        }
        i = 0;
        while (i < lem.lits.count) {
          let negL = spNegate(lem.lits.get(i), this.sys.intMode);
          let tmp = new LinConstraintSet(negL.numVars, 1);
          tmp.addConstraint(negL);
          cs.addRemappedFrom(tmp, 0, cl.headArgs, cl.headArity);
          i += 1;
        }
        if (checkBaseWithDisj(cs, cl.numLocalVars, null, this.sys.intMode, 0 as f64*, 0) != LRA_UNSAT) {
          return false;
        }
      }
      cl = cl.next;
    }
    return true;
  }

  // Test if `cube` is blocked by `F_{level}(pred)` (i.e., `F_{level}(pred) /\ cube` is UNSAT).
  private isCubeBlockedByFrame(pred: i32, level: i32, cube: LinConstraintSet): bool {
    if (level <= 0) {
      return this.checkFactsSat(pred, cube, 0 as f64*) < 0;
    }
    let ar = this.sys.getPredArity(pred);
    let cs = new LinConstraintSet(ar, cube.count + 16);
    let i: i32 = 0;
    while (i < cube.count) {
      cs.addConstraint(cube.get(i));
      i += 1;
    }
    unsafe {
      let idMap = alloc((ar * 4) as usize) as i32*;
      i = 0;
      while (i < ar) { idMap[i] = i; i += 1; }
      let dHead = collectPredLemmas(this.getFrameHead(pred, level), idMap, ar, cs, null);
      return checkBaseWithDisj(cs, ar, dHead, this.sys.intMode, 0 as f64*, 0) == LRA_UNSAT;
    }
  }

  // Build constraint set `A` for clause `cl` instantiated with `F_{prevLevel}` on every body predicate.
  // For `prevLevel == 0`, uses each body predicate's fact constraints when unique; otherwise `true` (safe over-approx).
  private buildRuleAntecedent(cl: ChcClause, prevLevel: i32, dst: LinConstraintSet): DisjItem? {
    let i: i32 = 0;
    while (i < cl.constraints.count) {
      dst.addConstraint(cl.constraints.get(i));
      i += 1;
    }
    let dHead: DisjItem? = null;
    let bi: i32 = 0;
    while (bi < cl.bodyPredCount) {
      unsafe {
        let bp = cl.bodyPreds[bi];
        let bAr = cl.bodyArities[bi];
        let bOff = cl.bodyArgOffsets[bi];
        let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
        if (prevLevel == 0) {
          // If body pred has exactly one fact, instantiate it directly.
          let factCount: i32 = 0;
          let singleFact: ChcClause? = null;
          let fc = this.sys.clausesHead;
          while (fc != null) {
            if (fc.kind == CHC_FACT && fc.headPred == bp) {
              factCount += 1;
              singleFact = fc;
            }
            fc = fc.next;
          }
          if (factCount == 1 && singleFact != null) {
            // Map fact's headArgs[k] -> caller's bArgsPtr[k] (other fact locals stay unmapped if unused).
            let fmap = alloc(((singleFact.numLocalVars if singleFact.numLocalVars > 0 else 1) * 4) as usize) as i32*;
            let z: i32 = 0;
            while (z < singleFact.numLocalVars) { fmap[z] = -1; z += 1; }
            let k: i32 = 0;
            while (k < bAr) {
              fmap[singleFact.headArgs[k]] = bArgsPtr[k];
              k += 1;
            }
            let fi: i32 = 0;
            while (fi < singleFact.constraints.count) {
              dst.addRemappedFrom(singleFact.constraints, fi, fmap, singleFact.numLocalVars);
              fi += 1;
            }
          }
        } else {
          dHead = collectPredLemmas(this.getFrameHead(bp, prevLevel), bArgsPtr, bAr, dst, dHead);
        }
      }
      bi += 1;
    }
    return dHead;
  }

  // Test if `lemma` is inductive relative to `F_{prevLevel}` across ALL rules targeting `pred`.
  private isLemmaRelativeInductive(pred: i32, prevLevel: i32, lem: ChcLemma): bool {
    let cl = this.sys.clausesHead;
    while (cl != null) {
      if (cl.kind == CHC_RULE && cl.headPred == pred) {
        let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + lem.lits.count + 16);
        let dHead = this.buildRuleAntecedent(cl, prevLevel, cs);
        let i: i32 = 0;
        while (i < lem.lits.count) {
          let negL = spNegate(lem.lits.get(i), this.sys.intMode);
          let tmp = new LinConstraintSet(negL.numVars, 1);
          tmp.addConstraint(negL);
          cs.addRemappedFrom(tmp, 0, cl.headArgs, cl.headArity);
          i += 1;
        }
        let st = checkBaseWithDisj(cs, cl.numLocalVars, dHead, this.sys.intMode, 0 as f64*, 0);
        if (st != LRA_UNSAT) return false;
      }
      cl = cl.next;
    }
    return true;
  }

  // Attempt Craig-interpolation-based unit lemma learning for blocked cube `cube` on `pred` at `level`.
  private tryLearnCraigLemma(pred: i32, prevLevel: i32, cube: LinConstraintSet): ChcLemma? {
    let ar = this.sys.getPredArity(pred);
    let cl = this.sys.clausesHead;
    while (cl != null) {
      if (cl.kind == CHC_RULE && cl.headPred == pred) {
        let setA = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + 16);
        let dHead = this.buildRuleAntecedent(cl, prevLevel, setA);
        if (dHead == null && setA.count > 0) {
          let setB = new LinConstraintSet(cl.numLocalVars, cube.count + 2);
          let i: i32 = 0;
          while (i < cube.count) {
            setB.addRemappedFrom(cube, i, cl.headArgs, cl.headArity);
            i += 1;
          }
          let ci = craigInterpolate(cl.numLocalVars, setA, setB);
          if (ci.status == CRAIG_FOUND && ci.verified && ci.interpolant != null) {
            let rawI = ci.interpolant;
            if (!linConstrIsTrue(rawI, SP_TOL) && !linConstrIsFalse(rawI, SP_TOL)) {
              // Map interpolant from clause-local headArgs back to predicate formal vars 0..ar-1.
              let cleanI = craigTryTightenToInt(rawI) if this.sys.intMode else rawI;
              unsafe {
                let formalCoeffs = alloc((ar * 8) as usize) as f64*;
                let k: i32 = 0;
                while (k < ar) { formalCoeffs[k] = 0.0; k += 1; }
                let onlyHead = true;
                let lv: i32 = 0;
                while (lv < cleanI.numVars) {
                  let cv = cleanI.coeffs[lv];
                  if (spAbs(cv) > SP_TOL) {
                    let mapped = -1;
                    k = 0;
                    while (k < ar) {
                      if (cl.headArgs[k] == lv) { mapped = k; break; }
                      k += 1;
                    }
                    if (mapped < 0) { onlyHead = false; break; }
                    formalCoeffs[mapped] = formalCoeffs[mapped] + cv;
                  }
                  lv += 1;
                }
                if (onlyHead) {
                  let formalC = new LinConstraint(ar, formalCoeffs, cleanI.rhs, cleanI.isStrict);
                  let cand = chcUnitLemma(formalC, cl.id, true);
                  // Ensure candidate holds on all Facts AND is relative-inductive across all Rules!
                  if (this.isLemmaInitValid(pred, cand) && this.isLemmaRelativeInductive(pred, prevLevel, cand)) {
                    this.craigLemmas = this.craigLemmas + 1;
                    return cand;
                  }
                }
              }
            }
          }
        }
      }
      cl = cl.next;
    }
    return null;
  }

  // MIC-style inductive generalization: drop redundant literals from blocking cube `cube`
  // while keeping `Fact(pred) /\ cube'` UNSAT and `F_{prevLevel} /\ R /\ cube'` UNSAT.
  private generalizeBlockingCube(pred: i32, prevLevel: i32, cube: LinConstraintSet): ChcLemma {
    let ar = this.sys.getPredArity(pred);
    let n = cube.count;
    unsafe {
      let keep = alloc(((n if n > 0 else 1) as usize)) as u8*;
      let i: i32 = 0;
      while (i < n) { keep[i] = 1 as u8; i += 1; }
      let activeCount = n;

      i = 0;
      while (i < n && activeCount > 1) {
        keep[i] = 0 as u8;
        let reduced = new LinConstraintSet(ar, activeCount);
        let j: i32 = 0;
        while (j < n) {
          if (keep[j] != (0 as u8)) reduced.addConstraint(cube.get(j));
          j += 1;
        }
        let factBlocked = this.checkFactsSat(pred, reduced, 0 as f64*) < 0;
        let rulesOk = false;
        if (factBlocked) {
          let tmpLits = new LinConstraintSet(ar, reduced.count);
          j = 0;
          while (j < reduced.count) {
            tmpLits.addConstraint(spNegate(reduced.get(j), this.sys.intMode));
            j += 1;
          }
          let tmpLem = new ChcLemma(tmpLits, -1, false);
          rulesOk = this.isLemmaRelativeInductive(pred, prevLevel, tmpLem);
        }
        if (factBlocked && rulesOk) {
          activeCount -= 1;
          this.droppedLiterals = this.droppedLiterals + 1;
        } else {
          keep[i] = 1 as u8;
        }
        i += 1;
      }

      let lemLits = new LinConstraintSet(ar, activeCount if activeCount > 0 else 1);
      i = 0;
      while (i < n) {
        if (keep[i] != (0 as u8)) {
          lemLits.addConstraint(spNegate(cube.get(i), this.sys.intMode));
        }
        i += 1;
      }
      return new ChcLemma(lemLits, -1, false);
    }
  }

  // Build exact point cube `{x_0 == vals[0], ..., x_{ar-1} == vals[ar-1]}`.
  private makePointCube(ar: i32, vals: f64*): LinConstraintSet {
    let c = new LinConstraintSet(ar, ar * 2);
    let i: i32 = 0;
    unsafe {
      while (i < ar) {
        c.addEq(i, vals[i]);
        i += 1;
      }
    }
    return c;
  }

  // Discharge all queued proof obligations.
  // Returns `ChcCexStep?` if a genuine concrete counterexample is found; sets `outUnsafe[0] = 1`.
  private closePobQueue(outUnsafe: i32*, outLen: i32*): ChcCexStep? {
    unsafe { outUnsafe[0] = 0; outLen[0] = 0; }
    while (this.pobQueueHead != null && this.iterations < this.maxIterations) {
      let pob = this.popPob();
      if (pob == null) break;
      this.iterations = this.iterations + 1;

      if (pob.level == 0) {
        let ar = this.sys.getPredArity(pob.pred);
        unsafe {
          let m = alloc((ar * 8) as usize) as f64*;
          let fid = this.checkFactsSat(pob.pred, pob.cube, m);
          if (fid >= 0) {
            let rm = this.recordReachModel(pob.pred, m, fid, null);
            if (pob.parent == null) {
              outUnsafe[0] = 1;
              return this.buildCexFromReach(rm, outLen);
            }
          }
        }
        continue;
      }

      // Already blocked by current frame F_{pob.level}?
      if (this.isCubeBlockedByFrame(pob.pred, pob.level, pob.cube)) {
        continue;
      }

      // Check direct Fact reachability at any level.
      let ar = this.sys.getPredArity(pob.pred);
      unsafe {
        let fm = alloc((ar * 8) as usize) as f64*;
        let fid = this.checkFactsSat(pob.pred, pob.cube, fm);
        if (fid >= 0) {
          let rm = this.recordReachModel(pob.pred, fm, fid, null);
          if (pob.parent == null) {
            outUnsafe[0] = 1;
            return this.buildCexFromReach(rm, outLen);
          }
          continue;
        }
      }

      // Check predecessor rules targeting `pob.pred` relative to `F_{pob.level - 1}`.
      // First check if any known reachable state immediately fires a rule into `pob.cube`.
      let firedFromReach = false;
      let rcl = this.sys.clausesHead;
      while (rcl != null) {
        if (rcl.kind == CHC_RULE && rcl.headPred == pob.pred) {
          unsafe {
            let hVals = alloc((ar * 8) as usize) as f64*;
            let srcRm = this.tryFireRuleFromReach(rcl, pob.cube, hVals);
            if (srcRm != null) {
              let hRm = this.recordReachModel(pob.pred, hVals, rcl.id, srcRm);
              firedFromReach = true;
              if (pob.parent == null) {
                outUnsafe[0] = 1;
                return this.buildCexFromReach(hRm, outLen);
              }
              break;
            }
          }
        }
        rcl = rcl.next;
      }
      if (firedFromReach) continue;

      let foundPred = false;
      let cl = this.sys.clausesHead;
      while (cl != null) {
        if (cl.kind == CHC_RULE && cl.headPred == pob.pred) {
          let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + pob.cube.count + 16);
          let dHead = this.buildRuleAntecedent(cl, pob.level - 1, cs);
          let i: i32 = 0;
          while (i < pob.cube.count) {
            cs.addRemappedFrom(pob.cube, i, cl.headArgs, cl.headArity);
            i += 1;
          }
          unsafe {
            let localM = alloc(((cl.numLocalVars if cl.numLocalVars > 0 else 1) * 8) as usize) as f64*;
            let st = checkBaseWithDisj(cs, cl.numLocalVars, dHead, this.sys.intMode, localM, cl.numLocalVars);
            if (st == LRA_SAT) {
              // Find a body predicate whose projected state is NOT yet known reachable.
              let unreachedIdx: i32 = -1;
              let firstReachParent: ChcReachModel? = null;
              let bi: i32 = 0;
              while (bi < cl.bodyPredCount) {
                let bp = cl.bodyPreds[bi];
                let bAr = cl.bodyArities[bi];
                let bOff = cl.bodyArgOffsets[bi];
                let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
                let bVals = alloc((bAr * 8) as usize) as f64*;
                let k: i32 = 0;
                while (k < bAr) { bVals[k] = localM[bArgsPtr[k]]; k += 1; }
                let known = this.findKnownReachModel(bp, bVals);
                if (known == null) {
                  unreachedIdx = bi;
                  break;
                }
                if (firstReachParent == null) firstReachParent = known;
                bi += 1;
              }
              if (unreachedIdx < 0) {
                // ALL body predicates are genuinely reachable! Head state is genuinely reachable!
                let hVals = alloc((ar * 8) as usize) as f64*;
                let k: i32 = 0;
                while (k < ar) { hVals[k] = localM[cl.headArgs[k]]; k += 1; }
                let hRm = this.recordReachModel(pob.pred, hVals, cl.id, firstReachParent);
                if (pob.parent == null) {
                  outUnsafe[0] = 1;
                  return this.buildCexFromReach(hRm, outLen);
                }
                foundPred = true;
                break;
              }
              // Enqueue predecessor POB for the unreached body predicate at level - 1.
              let bp = cl.bodyPreds[unreachedIdx];
              let bAr = cl.bodyArities[unreachedIdx];
              let bOff = cl.bodyArgOffsets[unreachedIdx];
              let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
              let bVals = alloc((bAr * 8) as usize) as f64*;
              let k: i32 = 0;
              while (k < bAr) { bVals[k] = localM[bArgsPtr[k]]; k += 1; }
              let predCube = this.makePointCube(bAr, bVals);
              let predPob = new SpacerPob(bp, pob.level - 1, predCube, true, pob.depth + 1, pob, cl.id);
              this.pushPob(predPob);
              // Re-enqueue current POB so it's re-checked after the predecessor is blocked/reached.
              let retryPob = new SpacerPob(pob.pred, pob.level, pob.cube, pob.isExact, pob.depth, pob.parent, pob.triggerClause);
              this.pushPob(retryPob);
              foundPred = true;
              break;
            }
          }
        }
        cl = cl.next;
      }

      if (!foundPred) {
        // Blocked by Fact AND ALL rules targeting `pob.pred` at `pob.level - 1`!
        // 1. Try Craig-interpolant unit lemma learning first (strongest, shared-vars only).
        let craigLem = this.tryLearnCraigLemma(pob.pred, pob.level - 1, pob.cube);
        if (craigLem != null) {
          this.addLemmaUpTo(pob.pred, pob.level, craigLem);
        } else {
          // 2. Fallback: MIC-style literal dropping / inductive generalization.
          let genLem = this.generalizeBlockingCube(pob.pred, pob.level - 1, pob.cube);
          this.addLemmaUpTo(pob.pred, pob.level, genLem);
        }
      }
    }
    return null;
  }

  // Push lemmas forward from F_i to F_{i+1} for i = 1..frontier.
  // Returns converged level (>= 1) if F_i == F_{i+1} for all predicates, else -1.
  private propagateFrames(frontier: i32): i32 {
    let i: i32 = 1;
    while (i <= frontier) {
      let allPushed = true;
      let p: i32 = 0;
      while (p < this.sys.predCount) {
        let fCur = this.getOrCreateFrame(p, i);
        let fNxt = this.getOrCreateFrame(p, i + 1);
        let lem = fCur.head;
        while (lem != null) {
          if (!fNxt.contains(lem)) {
            if (this.isLemmaRelativeInductive(p, i, lem)) {
              fNxt.add(lem);
            } else {
              allPushed = false;
            }
          }
          lem = lem.next;
        }
        p += 1;
      }
      if (allPushed) {
        // Check that at least one frame has lemmas (or no queries remain unblocked).
        return i;
      }
      i += 1;
    }
    return -1;
  }

  private buildCertFromLevel(level: i32): SpacerHornCert {
    let cert = new SpacerHornCert(this.sys.predCount, level, this.craigLemmas);
    let p: i32 = 0;
    while (p < this.sys.predCount) {
      let ar = this.sys.getPredArity(p);
      let pi = new HornPredInv(p, ar);
      let lem = this.getFrameHead(p, level);
      while (lem != null) {
        pi.addLemma(lem);
        lem = lem.next;
      }
      cert.addPredInv(pi);
      p += 1;
    }
    verifyHornCert(this.sys, cert);
    return cert;
  }

  // Main Spacer / IC3-PDR solving entrypoint.
  solve(): ChcSpacerResult {
    let hasQuery = false;
    let qc = this.sys.clausesHead;
    while (qc != null) {
      if (qc.kind == CHC_QUERY) { hasQuery = true; break; }
      qc = qc.next;
    }
    if (!hasQuery) {
      let ok = new ChcSpacerResult(CHC_SAFE);
      ok.cert = this.buildCertFromLevel(0);
      return ok;
    }

    // Step 0: Check direct Fact -> Query reachability.
    let cl = this.sys.clausesHead;
    while (cl != null) {
      if (cl.kind == CHC_QUERY && cl.bodyPredCount == 1) {
        unsafe {
          let bp = cl.bodyPreds[0];
          let bAr = cl.bodyArities[0];
          let qCube = new LinConstraintSet(bAr, cl.constraints.count + 1);
          let i: i32 = 0;
          while (i < cl.constraints.count) {
            let c = cl.constraints.get(i);
            let fCoeffs = alloc((bAr * 8) as usize) as f64*;
            let k: i32 = 0;
            while (k < bAr) { fCoeffs[k] = 0.0; k += 1; }
            k = 0;
            while (k < bAr) {
              let lv = cl.bodyArgs[k];
              if (lv < c.numVars) fCoeffs[k] = fCoeffs[k] + c.coeffs[lv];
              k += 1;
            }
            qCube.addConstraint(new LinConstraint(bAr, fCoeffs, c.rhs, c.isStrict));
            i += 1;
          }
          let fm = alloc((bAr * 8) as usize) as f64*;
          let fid = this.checkFactsSat(bp, qCube, fm);
          if (fid >= 0) {
            let res = new ChcSpacerResult(CHC_UNSAFE);
            res.depth = 0;
            res.iterations = 1;
            res.cexLen = 1;
            res.cexHead = new ChcCexStep(0, bp, fid, bAr, fm);
            return res;
          }
        }
      }
      cl = cl.next;
    }

    // Iterative IC3/PDR frontier expansion k = 1..maxDepth.
    unsafe {
      let outUnsafe = alloc(4 as usize) as i32*;
      let outLen = alloc(4 as usize) as i32*;
      let k: i32 = 1;
      while (k <= this.maxDepth && this.iterations < this.maxIterations) {
        // Enqueue POBs for any Query not yet blocked by F_k.
        cl = this.sys.clausesHead;
        while (cl != null) {
          if (cl.kind == CHC_QUERY) {
            let cs = new LinConstraintSet(cl.numLocalVars, cl.constraints.count + 16);
            let dHead = this.buildRuleAntecedent(cl, k, cs);
            let localM = alloc(((cl.numLocalVars if cl.numLocalVars > 0 else 1) * 8) as usize) as f64*;
            let st = checkBaseWithDisj(cs, cl.numLocalVars, dHead, this.sys.intMode, localM, cl.numLocalVars);
            if (st == LRA_SAT) {
              if (cl.bodyPredCount == 1) {
                let bp = cl.bodyPreds[0];
                let bAr = cl.bodyArities[0];
                // Build query cube mapped to bp's formal vars 0..bAr-1.
                let qCube = new LinConstraintSet(bAr, cl.constraints.count + 1);
                let ci: i32 = 0;
                while (ci < cl.constraints.count) {
                  let lc = cl.constraints.get(ci);
                  let fCoeffs = alloc((bAr * 8) as usize) as f64*;
                  let v: i32 = 0;
                  while (v < bAr) { fCoeffs[v] = 0.0; v += 1; }
                  v = 0;
                  while (v < bAr) {
                    let lv = cl.bodyArgs[v];
                    if (lv < lc.numVars) fCoeffs[v] = fCoeffs[v] + lc.coeffs[lv];
                    v += 1;
                  }
                  qCube.addConstraint(new LinConstraint(bAr, fCoeffs, lc.rhs, lc.isStrict));
                  ci += 1;
                }
                let qPob = new SpacerPob(bp, k, qCube, false, 0, null, cl.id);
                this.pushPob(qPob);
              } else {
                // Nonlinear query: pick an unreached body predicate from model M.
                let unreachedIdx: i32 = -1;
                let bi: i32 = 0;
                while (bi < cl.bodyPredCount) {
                  let bp = cl.bodyPreds[bi];
                  let bAr = cl.bodyArities[bi];
                  let bOff = cl.bodyArgOffsets[bi];
                  let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
                  let bVals = alloc((bAr * 8) as usize) as f64*;
                  let v: i32 = 0;
                  while (v < bAr) { bVals[v] = localM[bArgsPtr[v]]; v += 1; }
                  if (this.findKnownReachModel(bp, bVals) == null) {
                    unreachedIdx = bi;
                    break;
                  }
                  bi += 1;
                }
                if (unreachedIdx < 0) {
                  let res = new ChcSpacerResult(CHC_UNSAFE);
                  res.depth = k;
                  res.iterations = this.iterations;
                  let bp0 = cl.bodyPreds[0];
                  let bAr0 = cl.bodyArities[0];
                  let bVals0 = alloc((bAr0 * 8) as usize) as f64*;
                  let v: i32 = 0;
                  while (v < bAr0) { bVals0[v] = localM[cl.bodyArgs[v]]; v += 1; }
                  res.cexHead = new ChcCexStep(0, bp0, cl.id, bAr0, bVals0);
                  res.cexLen = 1;
                  return res;
                }
                let bp = cl.bodyPreds[unreachedIdx];
                let bAr = cl.bodyArities[unreachedIdx];
                let bOff = cl.bodyArgOffsets[unreachedIdx];
                let bArgsPtr = (cl.bodyArgs as usize + ((bOff * 4) as usize)) as i32*;
                let bVals = alloc((bAr * 8) as usize) as f64*;
                let v: i32 = 0;
                while (v < bAr) { bVals[v] = localM[bArgsPtr[v]]; v += 1; }
                let qPob = new SpacerPob(bp, k, this.makePointCube(bAr, bVals), true, 0, null, cl.id);
                this.pushPob(qPob);
              }
            }
          }
          cl = cl.next;
        }

        // If any POB was enqueued, discharge it.
        if (this.pobQueueHead != null) {
          let cex = this.closePobQueue(outUnsafe, outLen);
          if (outUnsafe[0] != 0) {
            let res = new ChcSpacerResult(CHC_UNSAFE);
            res.depth = k;
            res.iterations = this.iterations;
            res.craigLemmas = this.craigLemmas;
            res.droppedLiterals = this.droppedLiterals;
            res.cexHead = cex;
            res.cexLen = outLen[0];
            return res;
          }
          // Re-check queries at level k; if still unblocked, loop again at next depth.
        }

        // Propagate lemmas F_i -> F_{i+1} and check for inductive fixpoint.
        let convLevel = this.propagateFrames(k);
        if (convLevel >= 1) {
          let cert = this.buildCertFromLevel(convLevel);
          if (cert.verified) {
            let res = new ChcSpacerResult(CHC_SAFE);
            res.depth = k;
            res.iterations = this.iterations;
            res.craigLemmas = this.craigLemmas;
            res.droppedLiterals = this.droppedLiterals;
            res.cert = cert;
            return res;
          }
        }

        k += 1;
      }
    }

    let unk = new ChcSpacerResult(CHC_UNKNOWN);
    unk.depth = this.maxDepth;
    unk.iterations = this.iterations;
    unk.craigLemmas = this.craigLemmas;
    unk.droppedLiterals = this.droppedLiterals;
    return unk;
  }
}

class FrameNode {
  pred: i32;
  level: i32;
  slot: FrameSlot;
  next: FrameNode?;

  constructor(pred: i32, level: i32, slot: FrameSlot) {
    this.pred = pred;
    this.level = level;
    this.slot = slot;
    this.next = null;
  }
}

// ============================================================================
// Convenience CHC Builders for Loops & Pointer-Chasing Loops
// ============================================================================

// Encode: `i = initVal; while (i < n) { i = i + 1; } assert((i >= 0) && (i <= n));`
// Predicate `Loop(i, n)` with vars: `i = 0, n = 1, i' = 2, n' = 3`.
export function buildSimpleLoopChcSystem(
  initVal: i32,
  requireNonNegBound: bool,
  assertLower: bool,
  assertUpper: bool
): ChcHornSystem {
  let sys = new ChcHornSystem(true);
  let loopPred = sys.addPredicate(String.fromCString("Loop" as usize), 2);
  unsafe {
    let hArgs = alloc(8 as usize) as i32*;
    hArgs[0] = 0; hArgs[1] = 1;

    // Fact: i == initVal [/\ n >= 0] => Loop(i, n)
    let fCons = new LinConstraintSet(2, 4);
    fCons.addEq(0, initVal as f64);
    if (requireNonNegBound) fCons.addGe(1, 0.0);
    sys.addFact(loopPred, hArgs, fCons);

    // Rule: Loop(i, n) /\ i <= n - 1 /\ i' == i + 1 /\ n' == n => Loop(i', n')
    let rCons = new LinConstraintSet(4, 6);
    rCons.addDiffLe(0, 1, -1.0); // i - n <= -1  (i < n)
    rCons.addDiffEq(2, 0, 1.0);  // i' - i == 1  (i' = i + 1)
    rCons.addDiffEq(3, 1, 0.0);  // n' - n == 0  (n' = n)
    let rHead = alloc(8 as usize) as i32*;
    rHead[0] = 2; rHead[1] = 3;
    sys.addRuleLinear(loopPred, rHead, loopPred, hArgs, 4, rCons);

    // Query lower: Loop(i, n) /\ i <= -1 => false
    if (assertLower) {
      let qLo = new LinConstraintSet(2, 1);
      qLo.addLe(0, -1.0);
      sys.addQuery(loopPred, hArgs, qLo);
    }
    // Query upper: Loop(i, n) /\ n - i <= -1 => false  (i > n)
    if (assertUpper) {
      let qHi = new LinConstraintSet(2, 1);
      qHi.addDiffLe(1, 0, -1.0);
      sys.addQuery(loopPred, hArgs, qHi);
    }
  }
  return sys;
}

// Encode pointer-chasing loop:
//   while ([*p != NULL &&] *p != target) { p = &(*p)->next; }
// Address abstraction: 0 = NULL, >= 1 = valid node address.
// Predicate `LoopBody(cur, target, next)` with local vars:
//   cur=0, target=1, next=2, cur'=3, target'=4, next'=5.
export function buildPointerLoopChcSystem(
  nullChecked: bool,
  targetReachable: bool,
  headNonNull: bool,
  initialHead: i32,
  targetAddr: i32,
  maxAddr: i32
): ChcHornSystem {
  let sys = new ChcHornSystem(true);
  let pred = sys.addPredicate(String.fromCString("LoopBody" as usize), 3);
  unsafe {
    let args = alloc(12 as usize) as i32*;
    args[0] = 0; args[1] = 1; args[2] = 2;
    let hArgs = alloc(12 as usize) as i32*;
    hArgs[0] = 3; hArgs[1] = 4; hArgs[2] = 5;

    let fCons = new LinConstraintSet(3, 8);
    fCons.addEq(1, targetAddr as f64);
    if (initialHead >= 0) {
      fCons.addEq(0, initialHead as f64);
    } else if (headNonNull || targetReachable) {
      fCons.addGe(0, 1.0);
      fCons.addLe(0, maxAddr as f64);
    } else {
      fCons.addGe(0, 0.0);
      fCons.addLe(0, maxAddr as f64);
    }
    if (nullChecked) fCons.addGe(0, 1.0);
    if (targetReachable) {
      fCons.addGe(2, 1.0);
      fCons.addLe(2, maxAddr as f64);
    } else {
      fCons.addGe(2, 0.0);
      fCons.addLe(2, maxAddr as f64);
    }
    sys.addFact(pred, args, fCons);

    let rCons = new LinConstraintSet(6, 10);
    rCons.addDiffEq(3, 2, 0.0); // cur' == next
    rCons.addDiffEq(4, 1, 0.0); // target' == target
    if (nullChecked) {
      rCons.addGe(3, 1.0);
      rCons.addGe(5, 0.0);
      rCons.addLe(5, maxAddr as f64);
    } else if (targetReachable) {
      rCons.addGe(2, 1.0);
      rCons.addGe(5, 1.0);
      rCons.addLe(5, maxAddr as f64);
    } else {
      rCons.addGe(5, 0.0);
      rCons.addLe(5, maxAddr as f64);
    }
    sys.addRuleLinear(pred, hArgs, pred, args, 6, rCons);

    // Hazard: cur <= 0 (NULL dereference) /\ target >= 1
    let qCons = new LinConstraintSet(3, 2);
    qCons.addLe(0, 0.0);
    qCons.addGe(1, 1.0);
    sys.addQuery(pred, args, qCons);
  }
  return sys;
}

// ============================================================================
// Zero-Annotation Typestate Field Predicate Verification
// ============================================================================
// Classifies boolean/enum state-field assignments (`this.active = false`,
// `this.closed = true`, `this.state = State.Closed`) without `@consumes`,
// `@linear`, or `@affine`, and verifies single-use / no-double-close /
// no-use-after-close properties via Spacer/CHC state predicates.

export const TYPESTATE_OK: i32 = 0;
export const TYPESTATE_DOUBLE_CLOSE: i32 = 1;
export const TYPESTATE_USE_AFTER_CLOSE: i32 = 2;
export const TYPESTATE_UNCLOSED: i32 = 3;

export const TS_TRANS_NONE: i32 = 0;
export const TS_TRANS_OPEN: i32 = 1;
export const TS_TRANS_CLOSE: i32 = 2;

export function classifyStateFieldTransition(
  fieldName: String,
  rhsIsFalse: bool,
  rhsIsTrue: bool,
  rhsIsClosedState: bool
): i32 {
  let isActiveName =
    fieldName.equals(String.fromCString("active" as usize)) ||
    fieldName.equals(String.fromCString("open" as usize)) ||
    fieldName.equals(String.fromCString("locked" as usize)) ||
    fieldName.equals(String.fromCString("valid" as usize)) ||
    fieldName.equals(String.fromCString("alive" as usize));
  if (isActiveName) {
    if (rhsIsFalse) return TS_TRANS_CLOSE;
    if (rhsIsTrue) return TS_TRANS_OPEN;
  }
  let isClosedName =
    fieldName.equals(String.fromCString("closed" as usize)) ||
    fieldName.equals(String.fromCString("released" as usize)) ||
    fieldName.equals(String.fromCString("done" as usize)) ||
    fieldName.equals(String.fromCString("consumed" as usize)) ||
    fieldName.equals(String.fromCString("committed" as usize)) ||
    fieldName.equals(String.fromCString("rolledBack" as usize)) ||
    fieldName.equals(String.fromCString("aborted" as usize));
  if (isClosedName) {
    if (rhsIsTrue) return TS_TRANS_CLOSE;
    if (rhsIsFalse) return TS_TRANS_OPEN;
  }
  if (fieldName.equals(String.fromCString("state" as usize)) && rhsIsClosedState) {
    return TS_TRANS_CLOSE;
  }
  return TS_TRANS_NONE;
}

// Build a CHC system modeling a 2-state resource lifecycle (`s = 1` open, `s = 0` closed).
// Verifies that no hazard state (`s <= 0` when a method requires open, or `s <= 0` on
// a double-close) is reachable from the initial state predicate.
export function buildTypestateChcSystem(
  initOpen: bool,
  requiresOpenBeforeUse: bool,
  allowDoubleClose: bool
): ChcHornSystem {
  let sys = new ChcHornSystem(true);
  let pred = sys.addPredicate(String.fromCString("Typestate" as usize), 1);
  unsafe {
    let args = alloc(4 as usize) as i32*;
    args[0] = 0;
    let hArgs = alloc(4 as usize) as i32*;
    hArgs[0] = 1;

    let fCons = new LinConstraintSet(1, 2);
    fCons.addEq(0, 1.0 if initOpen else 0.0);
    sys.addFact(pred, args, fCons);

    // Close transition: s == 1 /\ s' == 0 => Typestate(s')
    let rClose = new LinConstraintSet(2, 2);
    rClose.addEq(0, 1.0);
    rClose.addEq(1, 0.0);
    sys.addRuleLinear(pred, hArgs, pred, args, 2, rClose);

    if (requiresOpenBeforeUse && !allowDoubleClose) {
      // Hazard: attempting close/use while already closed (s <= 0).
      let qClosed = new LinConstraintSet(1, 1);
      qClosed.addLe(0, 0.0);
      sys.addQuery(pred, args, qClosed);
    }
  }
  return sys;
}

// Verify a concrete sequence of method calls against extracted boolean/enum
// state-field predicates (`requiresOpenFlags[m] != 0` mirrors `require(this.active)`,
// `closesFlags[m] != 0` mirrors `this.active = false` / `this.closed = true`).
export function verifyTypestateFieldPredicates(
  initOpen: bool,
  methodCount: i32,
  requiresOpenFlags: i32*,
  closesFlags: i32*,
  seqLen: i32,
  seqMethods: i32*,
  requireClosedAtExit: bool
): i32 {
  let openState = 1 if initOpen else 0;
  let i: i32 = 0;
  while (i < seqLen) {
    unsafe {
      let m = seqMethods[i];
      if (m >= 0 && m < methodCount) {
        let reqOpen = requiresOpenFlags[m] != 0;
        let closes = closesFlags[m] != 0;
        if (closes && openState == 0) {
          return TYPESTATE_DOUBLE_CLOSE;
        }
        if (reqOpen && openState == 0) {
          return TYPESTATE_USE_AFTER_CLOSE;
        }
        if (closes) {
          openState = 0;
        }
      }
    }
    i += 1;
  }
  if (requireClosedAtExit && openState != 0) {
    return TYPESTATE_UNCLOSED;
  }
  return TYPESTATE_OK;
}
