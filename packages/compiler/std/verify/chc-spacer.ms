// SPDX-License-Identifier: AGPL-3.0-or-later
// CHC/Spacer Generalized PDR, AI-CEGAR Refiner, Bounded Model Checking (BMC), & IC3/PDR Engine.
// Ported from packages/formal/src/chc/{chc_system,spacer_engine,ai_cegar_refiner}.ts
// and packages/formal/src/statemachine/{bmc_engine,pdr_engine}.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { fabs, fmax, fmin } from "../math/elementary";
import { Interval, ivIsFinite } from "../math/interval";
import { AiVarId, ReducedProductState } from "./ai-domains";
import { RelOp } from "./dpll-t";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "./lra-simplex";
import { SatResult, SatSolver, TriState } from "./sat";

export newtype PredId = i32;
export newtype ClauseId = i32;
export newtype StateId = i32;

export enum ChcVerdict {
  Safe = 0,
  Unsafe = 1,
  Unknown = 2,
}

export enum ClauseKind {
  Fact = 0,
  Rule = 1,
  Query = 2,
}

@no_gc
function relToBound(op: RelOp): BoundKind {
  switch (op) {
    Le => { return BoundKind.Le; },
    Lt => { return BoundKind.Lt; },
    Ge => { return BoundKind.Ge; },
    Gt => { return BoundKind.Gt; },
    Eq => { return BoundKind.Eq; },
    _ => { return BoundKind.Le; }
  }
}

@no_gc
function negateRel(op: RelOp): RelOp {
  switch (op) {
    Le => { return RelOp.Gt; },
    Lt => { return RelOp.Ge; },
    Ge => { return RelOp.Lt; },
    Gt => { return RelOp.Le; },
    Eq => { return RelOp.Neq; },
    Neq => { return RelOp.Eq; },
    _ => { return RelOp.Gt; }
  }
}

// Linear constraint atom: sum(coeffs[k] * x_{vars[k]}) op rhs
export struct LinearAtom {
  varsPtr: ptr<i32>;
  coeffsPtr: ptr<f64>;
  len: i32;
  op: RelOp;
  rhs: f64;

  export create(varsPtr: ptr<i32>, coeffsPtr: ptr<f64>, len: i32, op: RelOp, rhs: f64): LinearAtom {
    let a: LinearAtom = stdAlloc(sizeof(LinearAtom) as i32) as LinearAtom;
    let n: i32 = len if len > 0 else 1;
    let vc: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
    let cc: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
    for (let i: i32 = 0; i < len; i += 1) {
      vc[i] = varsPtr[i];
      cc[i] = coeffsPtr[i];
    }
    a.varsPtr = vc;
    a.coeffsPtr = cc;
    a.len = len;
    a.op = op;
    a.rhs = rhs;
    return a;
  }

  export bound(varIdx: i32, op: RelOp, rhs: f64): LinearAtom {
    let vp: ptr<i32> = stdAlloc(4) as ptr<i32>;
    let cp: ptr<f64> = stdAlloc(8) as ptr<f64>;
    vp[0] = varIdx;
    cp[0] = 1.0;
    return LinearAtom.create(vp, cp, 1, op, rhs);
  }

  export diff(varA: i32, varB: i32, op: RelOp, rhs: f64): LinearAtom {
    let vp: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let cp: ptr<f64> = stdAlloc(16) as ptr<f64>;
    vp[0] = varA; vp[1] = varB;
    cp[0] = 1.0; cp[1] = -1.0;
    return LinearAtom.create(vp, cp, 2, op, rhs);
  }

  export negate(): LinearAtom {
    return LinearAtom.create(this.varsPtr, this.coeffsPtr, this.len, negateRel(this.op), this.rhs);
  }

  export equals(other: LinearAtom): bool {
    if (this.len != other.len || this.op != other.op || fabs(this.rhs - other.rhs) > 1.0e-9) return false;
    for (let i: i32 = 0; i < this.len; i += 1) {
      if (this.varsPtr[i] != other.varsPtr[i] || fabs(this.coeffsPtr[i] - other.coeffsPtr[i]) > 1.0e-9) return false;
    }
    return true;
  }
}

function assertAtomIntoLra(lra: ptr<LraSimplex>, atom: LinearAtom, baseVarOffset: i32, litId: i32): void {
  if (atom.op == RelOp.Neq) return;
  let n: i32 = atom.len if atom.len > 0 else 1;
  let lv: ptr<LraVarId> = stdAlloc(n * 4) as ptr<LraVarId>;
  for (let i: i32 = 0; i < atom.len; i += 1) {
    lv[i] = (baseVarOffset + atom.varsPtr[i]) as LraVarId;
  }
  lra.assertLinear(lv, atom.coeffsPtr, atom.len, relToBound(atom.op), atom.rhs, litId as LraLitId);
}

function assertAtomRemappedIntoLra(lra: ptr<LraSimplex>, atom: LinearAtom, varMapPtr: ptr<i32>, mapLen: i32, litId: i32): void {
  if (atom.op == RelOp.Neq) return;
  let n: i32 = atom.len if atom.len > 0 else 1;
  let lv: ptr<LraVarId> = stdAlloc(n * 4) as ptr<LraVarId>;
  for (let i: i32 = 0; i < atom.len; i += 1) {
    let v: i32 = atom.varsPtr[i];
    let mapped: i32 = varMapPtr[v] if (v >= 0 && v < mapLen) else v;
    lv[i] = mapped as LraVarId;
  }
  lra.assertLinear(lv, atom.coeffsPtr, atom.len, relToBound(atom.op), atom.rhs, litId as LraLitId);
}

// ============================================================================
// 1. Constrained Horn Clause (CHC) System
// ============================================================================

export struct ChcSystem {
  predArityPtr: ptr<i32>;
  predCount: i32;
  predCap: i32;

  clKindPtr: ptr<i32>;
  clHeadPredPtr: ptr<i32>;
  clHeadArgsPtr: ptr<usize>;
  clBodyPredPtr: ptr<i32>;
  clBodyArgsPtr: ptr<usize>;
  clAtomsPtr: ptr<usize>;     // ptr<usize> (array of LinearAtom pointers)
  clAtomCountPtr: ptr<i32>;
  clCount: i32;
  clCap: i32;

  export create(): ptr<ChcSystem> {
    let sys: ptr<ChcSystem> = stdAlloc(sizeof(ChcSystem) as i32) as ptr<ChcSystem>;
    sys.predCap = 16;
    sys.predCount = 0;
    sys.predArityPtr = stdAlloc(sys.predCap * 4) as ptr<i32>;

    sys.clCap = 64;
    sys.clCount = 0;
    sys.clKindPtr = stdAlloc(sys.clCap * 4) as ptr<i32>;
    sys.clHeadPredPtr = stdAlloc(sys.clCap * 4) as ptr<i32>;
    sys.clHeadArgsPtr = stdAlloc(sys.clCap * (sizeof(usize) as i32)) as ptr<usize>;
    sys.clBodyPredPtr = stdAlloc(sys.clCap * 4) as ptr<i32>;
    sys.clBodyArgsPtr = stdAlloc(sys.clCap * (sizeof(usize) as i32)) as ptr<usize>;
    sys.clAtomsPtr = stdAlloc(sys.clCap * (sizeof(usize) as i32)) as ptr<usize>;
    sys.clAtomCountPtr = stdAlloc(sys.clCap * 4) as ptr<i32>;
    return sys;
  }

  export addPredicate(arity: i32): PredId {
    if (this.predCount >= this.predCap) {
      let nc: i32 = this.predCap * 2;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.predCount; i += 1) na[i] = this.predArityPtr[i];
      this.predArityPtr = na;
      this.predCap = nc;
    }
    let id: i32 = this.predCount;
    this.predArityPtr[id] = arity if arity > 0 else 1;
    this.predCount += 1;
    return id as PredId;
  }

  export addFact(
    pred: PredId,
    headArgsPtr: ptr<i32>,
    atomsPtr: ptr<usize>,
    atomCount: i32,
  ): ClauseId {
    let arity: i32 = this.predArityPtr[pred as i32];
    return chcPushClause(this, ClauseKind.Fact, pred as i32, headArgsPtr, arity, -1, 0 as ptr<i32>, 0, atomsPtr, atomCount);
  }

  export addRule(
    headPred: PredId,
    headArgsPtr: ptr<i32>,
    bodyPred: PredId,
    bodyArgsPtr: ptr<i32>,
    atomsPtr: ptr<usize>,
    atomCount: i32,
  ): ClauseId {
    let hAr: i32 = this.predArityPtr[headPred as i32];
    let bAr: i32 = this.predArityPtr[bodyPred as i32];
    return chcPushClause(this, ClauseKind.Rule, headPred as i32, headArgsPtr, hAr, bodyPred as i32, bodyArgsPtr, bAr, atomsPtr, atomCount);
  }

  export addQuery(
    bodyPred: PredId,
    bodyArgsPtr: ptr<i32>,
    atomsPtr: ptr<usize>,
    atomCount: i32,
  ): ClauseId {
    let bAr: i32 = this.predArityPtr[bodyPred as i32];
    return chcPushClause(this, ClauseKind.Query, -1, 0 as ptr<i32>, 0, bodyPred as i32, bodyArgsPtr, bAr, atomsPtr, atomCount);
  }

  export getClauseCount(): i32 {
    return this.clCount;
  }
}

function chcPushClause(
  sys: ptr<ChcSystem>,
  kind: ClauseKind,
  headPred: i32,
  headArgs: ptr<i32>,
  hArity: i32,
  bodyPred: i32,
  bodyArgs: ptr<i32>,
  bArity: i32,
  atoms: ptr<usize>,
  atomCount: i32,
): ClauseId {
  if (sys.clCount >= sys.clCap) {
    let nc: i32 = sys.clCap * 2;
    let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nhp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nha: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
    let nbp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nba: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
    let nat: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
    let nac: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < sys.clCount; i += 1) {
      nk[i] = sys.clKindPtr[i];
      nhp[i] = sys.clHeadPredPtr[i];
      nha[i] = sys.clHeadArgsPtr[i];
      nbp[i] = sys.clBodyPredPtr[i];
      nba[i] = sys.clBodyArgsPtr[i];
      nat[i] = sys.clAtomsPtr[i];
      nac[i] = sys.clAtomCountPtr[i];
    }
    sys.clKindPtr = nk;
    sys.clHeadPredPtr = nhp;
    sys.clHeadArgsPtr = nha;
    sys.clBodyPredPtr = nbp;
    sys.clBodyArgsPtr = nba;
    sys.clAtomsPtr = nat;
    sys.clAtomCountPtr = nac;
    sys.clCap = nc;
  }

  let haCopy: usize = 0;
  if (hArity > 0 && (headArgs as usize) != 0) {
    let p: ptr<i32> = stdAlloc(hArity * 4) as ptr<i32>;
    for (let i: i32 = 0; i < hArity; i += 1) p[i] = headArgs[i];
    haCopy = p as usize;
  }
  let baCopy: usize = 0;
  if (bArity > 0 && (bodyArgs as usize) != 0) {
    let p: ptr<i32> = stdAlloc(bArity * 4) as ptr<i32>;
    for (let i: i32 = 0; i < bArity; i += 1) p[i] = bodyArgs[i];
    baCopy = p as usize;
  }
  let atCopy: usize = 0;
  if (atomCount > 0 && (atoms as usize) != 0) {
    let p: ptr<usize> = stdAlloc(atomCount * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < atomCount; i += 1) p[i] = atoms[i];
    atCopy = p as usize;
  }

  let id: i32 = sys.clCount;
  sys.clKindPtr[id] = kind as i32;
  sys.clHeadPredPtr[id] = headPred;
  sys.clHeadArgsPtr[id] = haCopy;
  sys.clBodyPredPtr[id] = bodyPred;
  sys.clBodyArgsPtr[id] = baCopy;
  sys.clAtomsPtr[id] = atCopy;
  sys.clAtomCountPtr[id] = atomCount;
  sys.clCount += 1;
  return id as ClauseId;
}

// ============================================================================
// 2. Spacer Generalized PDR / IC3 Solver & AI-CEGAR Refiner for CHCs
// ============================================================================

const SPACER_MAX_LEMMAS: i32 = 64;

export struct SpacerSolver {
  chc: ptr<ChcSystem>;
  maxDepth: i32;
  depthReached: i32;
  iterations: i32;

  // Frame lemmas F_level(pred): indexed by (pred * (maxDepth + 2) + level)
  frameAtomsPtr: ptr<usize>; // array of (ptr<usize> of LinearAtom)
  frameLenPtr: ptr<i32>;

  // Counterexample storage
  cexValsPtr: ptr<f64>;
  cexArity: i32;
  cexLen: i32;

  export create(chc: ptr<ChcSystem>, maxDepth: i32): ptr<SpacerSolver> {
    let md: i32 = maxDepth if maxDepth > 0 else 10;
    let s: ptr<SpacerSolver> = stdAlloc(sizeof(SpacerSolver) as i32) as ptr<SpacerSolver>;
    s.chc = chc;
    s.maxDepth = md;
    s.depthReached = 0;
    s.iterations = 0;

    let np: i32 = chc.predCount if chc.predCount > 0 else 1;
    let slots: i32 = np * (md + 2);
    s.frameAtomsPtr = stdAlloc(slots * (sizeof(usize) as i32)) as ptr<usize>;
    s.frameLenPtr = stdAlloc(slots * 4) as ptr<i32>;
    for (let i: i32 = 0; i < slots; i += 1) {
      s.frameAtomsPtr[i] = stdAlloc(SPACER_MAX_LEMMAS * (sizeof(usize) as i32));
      s.frameLenPtr[i] = 0;
    }

    s.cexArity = 8;
    s.cexLen = 0;
    s.cexValsPtr = stdAlloc((md + 2) * s.cexArity * 8) as ptr<f64>;

    // Seed F_0(P) from Fact clauses
    for (let ci: i32 = 0; ci < chc.clCount; ci += 1) {
      if (chc.clKindPtr[ci] == (ClauseKind.Fact as i32)) {
        let p: i32 = chc.clHeadPredPtr[ci];
        let ac: i32 = chc.clAtomCountPtr[ci];
        let atArr: ptr<usize> = chc.clAtomsPtr[ci] as ptr<usize>;
        for (let ai: i32 = 0; ai < ac; ai += 1) {
          spacerAddFrameLemma(s, p, 0, (atArr[ai] as LinearAtom));
        }
      }
    }
    return s;
  }

  export seedLemma(pred: PredId, level: i32, atom: LinearAtom): void {
    for (let l: i32 = 1; l <= level && l <= this.maxDepth; l += 1) {
      spacerAddFrameLemma(this, pred as i32, l, atom);
    }
  }

  export check(): ChcVerdict {
    let chc: ptr<ChcSystem> = this.chc;
    let hasQuery: bool = false;
    for (let ci: i32 = 0; ci < chc.clCount; ci += 1) {
      if (chc.clKindPtr[ci] == (ClauseKind.Query as i32)) {
        hasQuery = true;
        break;
      }
    }
    if (!hasQuery) {
      this.depthReached = 0;
      return ChcVerdict.Safe;
    }

    let arity: i32 = chc.predArityPtr[0] if chc.predCount > 0 else 1;
    for (let p: i32 = 0; p < chc.predCount; p += 1) {
      if (chc.predArityPtr[p] > arity) arity = chc.predArityPtr[p];
    }
    this.cexArity = arity;
    this.cexValsPtr = stdAlloc((this.maxDepth + 2) * arity * 8) as ptr<f64>;

    // Step 0: Check Fact -> Query directly at depth 0
    for (let qi: i32 = 0; qi < chc.clCount; qi += 1) {
      if (chc.clKindPtr[qi] != (ClauseKind.Query as i32)) continue;
      let qp: i32 = chc.clBodyPredPtr[qi];
      let f0Len: i32 = spacerFrameLen(this, qp, 0);
      let lra: ptr<LraSimplex> = LraSimplex.create(arity + 16);
      for (let v: i32 = 0; v < arity; v += 1) lra.newVar();
      let f0Arr: ptr<usize> = spacerFrameArr(this, qp, 0);
      for (let i: i32 = 0; i < f0Len; i += 1) {
        assertAtomIntoLra(lra, (f0Arr[i] as LinearAtom), 0, i + 1);
      }
      let qAc: i32 = chc.clAtomCountPtr[qi];
      let qArr: ptr<usize> = chc.clAtomsPtr[qi] as ptr<usize>;
      let qArgs: ptr<i32> = chc.clBodyArgsPtr[qi] as ptr<i32>;
      for (let i: i32 = 0; i < qAc; i += 1) {
        assertAtomRemappedIntoLra(lra, (qArr[i] as LinearAtom), qArgs, arity, 100 + i);
      }
      this.iterations += 1;
      if (lra.checkSat(300) == LraStatus.Sat) {
        this.depthReached = 0;
        this.cexLen = 1;
        for (let v: i32 = 0; v < arity; v += 1) {
          this.cexValsPtr[v] = lra.getValue(v as LraVarId);
        }
        return ChcVerdict.Unsafe;
      }
    }

    // Incremental BMC unrolling + PDR inductive lemma pushing
    for (let k: i32 = 1; k <= this.maxDepth; k += 1) {
      // 1. BMC reachability check at depth k
      let bmcLra: ptr<LraSimplex> = LraSimplex.create((k + 2) * arity + 32);
      for (let s: i32 = 0; s <= k; s += 1) {
        for (let v: i32 = 0; v < arity; v += 1) bmcLra.newVar();
      }

      // Assert Fact at step 0
      for (let ci: i32 = 0; ci < chc.clCount; ci += 1) {
        if (chc.clKindPtr[ci] != (ClauseKind.Fact as i32)) continue;
        let ac: i32 = chc.clAtomCountPtr[ci];
        let atArr: ptr<usize> = chc.clAtomsPtr[ci] as ptr<usize>;
        for (let ai: i32 = 0; ai < ac; ai += 1) {
          assertAtomIntoLra(bmcLra, (atArr[ai] as LinearAtom), 0, ai + 1);
        }
      }

      // Unroll rules from step s to s+1
      for (let s: i32 = 0; s < k; s += 1) {
        let baseCur: i32 = s * arity;
        let baseNxt: i32 = (s + 1) * arity;
        for (let ci: i32 = 0; ci < chc.clCount; ci += 1) {
          if (chc.clKindPtr[ci] != (ClauseKind.Rule as i32)) continue;
          let bArgs: ptr<i32> = chc.clBodyArgsPtr[ci] as ptr<i32>;
          let hArgs: ptr<i32> = chc.clHeadArgsPtr[ci] as ptr<i32>;
          let ac: i32 = chc.clAtomCountPtr[ci];
          let atArr: ptr<usize> = chc.clAtomsPtr[ci] as ptr<usize>;
          let map: ptr<i32> = stdAlloc(arity * 2 * 4) as ptr<i32>;
          for (let v: i32 = 0; v < arity; v += 1) {
            map[bArgs[v]] = baseCur + v;
            map[arity + v] = baseNxt + hArgs[v];
          }
          // Rule constraints use local vars: 0..arity-1 for body args, arity..2*arity-1 for primed head args
          for (let ai: i32 = 0; ai < ac; ai += 1) {
            assertAtomRemappedIntoLra(bmcLra, (atArr[ai] as LinearAtom), map, arity * 2, 1000 + s * 100 + ai);
          }
        }
      }

      // Assert Query at step k
      for (let qi: i32 = 0; qi < chc.clCount; qi += 1) {
        if (chc.clKindPtr[qi] != (ClauseKind.Query as i32)) continue;
        let qAc: i32 = chc.clAtomCountPtr[qi];
        let qArr: ptr<usize> = chc.clAtomsPtr[qi] as ptr<usize>;
        let baseK: i32 = k * arity;
        for (let ai: i32 = 0; ai < qAc; ai += 1) {
          assertAtomIntoLra(bmcLra, (qArr[ai] as LinearAtom), baseK, 5000 + ai);
        }
        this.iterations += 1;
        if (bmcLra.checkSat(400) == LraStatus.Sat) {
          this.depthReached = k;
          this.cexLen = k + 1;
          for (let s: i32 = 0; s <= k; s += 1) {
            for (let v: i32 = 0; v < arity; v += 1) {
              this.cexValsPtr[s * arity + v] = bmcLra.getValue((s * arity + v) as LraVarId);
            }
          }
          return ChcVerdict.Unsafe;
        }
      }

      // 2. Synthesize & push inductive blocking lemmas (negated query atoms + F_{k-1} lemmas)
      for (let qi: i32 = 0; qi < chc.clCount; qi += 1) {
        if (chc.clKindPtr[qi] != (ClauseKind.Query as i32)) continue;
        let qp: i32 = chc.clBodyPredPtr[qi];
        let qAc: i32 = chc.clAtomCountPtr[qi];
        let qArr: ptr<usize> = chc.clAtomsPtr[qi] as ptr<usize>;
        for (let ai: i32 = 0; ai < qAc; ai += 1) {
          let negCand: LinearAtom = (qArr[ai] as LinearAtom).negate();
          if (negCand.op == RelOp.Neq) continue;
          if (spacerIsLemmaInductive(chc, this, qp, k - 1, negCand, arity)) {
            spacerAddFrameLemma(this, qp, k, negCand);
          }
        }
      }

      // Push F_{k-1} lemmas that remain inductive to F_k
      for (let p: i32 = 0; p < chc.predCount; p += 1) {
        let prevLen: i32 = spacerFrameLen(this, p, k - 1);
        let prevArr: ptr<usize> = spacerFrameArr(this, p, k - 1);
        for (let i: i32 = 0; i < prevLen; i += 1) {
          let lem: LinearAtom = (prevArr[i] as LinearAtom);
          if (spacerIsLemmaInductive(chc, this, p, k - 1, lem, arity)) {
            spacerAddFrameLemma(this, p, k, lem);
          }
        }
      }

      // 3. Check frame fixpoint convergence: F_k == F_{k-1} & F_k blocks all queries
      if (k >= 1 && spacerFramesEqualAndSafe(chc, this, k - 1, k, arity)) {
        this.depthReached = k;
        return ChcVerdict.Safe;
      }
    }

    this.depthReached = this.maxDepth;
    return ChcVerdict.Unknown;
  }

  // AI-CEGAR coupling: seed CHC frames from ReducedProductState bounds & refine back.
  export refineWithAi(rp: ptr<ReducedProductState>, pred: PredId): ChcVerdict {
    if (!rp.reduce()) return ChcVerdict.Safe;
    let arity: i32 = this.chc.predArityPtr[pred as i32];
    for (let i: i32 = 0; i < arity && i < rp.numVars; i += 1) {
      let iv: Interval = rp.getInterval(i as AiVarId);
      if (ivIsFinite(iv.lo)) {
        this.seedLemma(pred, 1, LinearAtom.bound(i, RelOp.Ge, iv.lo));
      }
      if (ivIsFinite(iv.hi)) {
        this.seedLemma(pred, 1, LinearAtom.bound(i, RelOp.Le, iv.hi));
      }
    }
    return this.check();
  }

  export getDepth(): i32 { return this.depthReached; }
  export getLemmaCount(pred: PredId, level: i32): i32 {
    return spacerFrameLen(this, pred as i32, level);
  }
  export getCexLen(): i32 { return this.cexLen; }
  export getCexValue(step: i32, varIdx: i32): f64 {
    if (step < 0 || step >= this.cexLen || varIdx < 0 || varIdx >= this.cexArity) return 0.0;
    return this.cexValsPtr[step * this.cexArity + varIdx];
  }
}

function spacerSlot(s: ptr<SpacerSolver>, pred: i32, level: i32): i32 {
  return pred * (s.maxDepth + 2) + level;
}

function spacerFrameLen(s: ptr<SpacerSolver>, pred: i32, level: i32): i32 {
  return s.frameLenPtr[spacerSlot(s, pred, level)];
}

function spacerFrameArr(s: ptr<SpacerSolver>, pred: i32, level: i32): ptr<usize> {
  return s.frameAtomsPtr[spacerSlot(s, pred, level)] as ptr<usize>;
}

function spacerAddFrameLemma(s: ptr<SpacerSolver>, pred: i32, level: i32, atom: LinearAtom): void {
  let slot: i32 = spacerSlot(s, pred, level);
  let len: i32 = s.frameLenPtr[slot];
  let arr: ptr<usize> = s.frameAtomsPtr[slot] as ptr<usize>;
  for (let i: i32 = 0; i < len; i += 1) {
    if ((arr[i] as LinearAtom).equals(atom)) return;
  }
  if (len < SPACER_MAX_LEMMAS) {
    arr[len] = atom as usize;
    s.frameLenPtr[slot] = len + 1;
  }
}

// Checks whether F_{level}(pred) /\ T /\ !lemma' is UNSAT (inductive relative to F_{level}).
function spacerIsLemmaInductive(
  chc: ptr<ChcSystem>,
  s: ptr<SpacerSolver>,
  pred: i32,
  level: i32,
  lemma: LinearAtom,
  arity: i32,
): bool {
  let mark: usize = stdArenaMark();
  // Base check: F_0 /\ !lemma must be UNSAT
  let negL: LinearAtom = lemma.negate();
  let lra0: ptr<LraSimplex> = LraSimplex.create(arity + 16);
  for (let v: i32 = 0; v < arity; v += 1) lra0.newVar();
  let f0Len: i32 = spacerFrameLen(s, pred, 0);
  let f0Arr: ptr<usize> = spacerFrameArr(s, pred, 0);
  for (let i: i32 = 0; i < f0Len; i += 1) {
    assertAtomIntoLra(lra0, (f0Arr[i] as LinearAtom), 0, i + 1);
  }
  assertAtomIntoLra(lra0, negL, 0, 999);
  if (lra0.checkSat(200) != LraStatus.Unsat) {
    stdArenaReset(mark);
    return false;
  }

  // Step check across all rules targeting `pred`: F_{level} /\ lemma /\ Rule /\ !lemma' == UNSAT
  for (let ci: i32 = 0; ci < chc.clCount; ci += 1) {
    if (chc.clKindPtr[ci] != (ClauseKind.Rule as i32)) continue;
    if (chc.clHeadPredPtr[ci] != pred) continue;

    let lra: ptr<LraSimplex> = LraSimplex.create(arity * 2 + 16);
    for (let v: i32 = 0; v < arity * 2; v += 1) lra.newVar();

    let fLen: i32 = spacerFrameLen(s, pred, level);
    let fArr: ptr<usize> = spacerFrameArr(s, pred, level);
    for (let i: i32 = 0; i < fLen; i += 1) {
      assertAtomIntoLra(lra, (fArr[i] as LinearAtom), 0, i + 1);
    }
    assertAtomIntoLra(lra, lemma, 0, 500);

    let ac: i32 = chc.clAtomCountPtr[ci];
    let atArr: ptr<usize> = chc.clAtomsPtr[ci] as ptr<usize>;
    for (let ai: i32 = 0; ai < ac; ai += 1) {
      assertAtomIntoLra(lra, (atArr[ai] as LinearAtom), 0, 1000 + ai);
    }
    assertAtomIntoLra(lra, negL, arity, 9999);
    if (lra.checkSat(300) != LraStatus.Unsat) {
      stdArenaReset(mark);
      return false;
    }
  }
  stdArenaReset(mark);
  return true;
}

function spacerFramesEqualAndSafe(chc: ptr<ChcSystem>, s: ptr<SpacerSolver>, lvA: i32, lvB: i32, arity: i32): bool {
  for (let p: i32 = 0; p < chc.predCount; p += 1) {
    let la: i32 = spacerFrameLen(s, p, lvA);
    let lb: i32 = spacerFrameLen(s, p, lvB);
    if (la == 0 || la != lb) return false;
    let arrA: ptr<usize> = spacerFrameArr(s, p, lvA);
    let arrB: ptr<usize> = spacerFrameArr(s, p, lvB);
    for (let i: i32 = 0; i < la; i += 1) {
      let found: bool = false;
      let a: LinearAtom = (arrA[i] as LinearAtom);
      for (let j: i32 = 0; j < lb; j += 1) {
        if (a.equals((arrB[j] as LinearAtom))) { found = true; break; }
      }
      if (!found) return false;
    }
  }
  // Check F_{lvB} /\ Query == UNSAT
  for (let qi: i32 = 0; qi < chc.clCount; qi += 1) {
    if (chc.clKindPtr[qi] != (ClauseKind.Query as i32)) continue;
    let qp: i32 = chc.clBodyPredPtr[qi];
    let lra: ptr<LraSimplex> = LraSimplex.create(arity + 16);
    for (let v: i32 = 0; v < arity; v += 1) lra.newVar();
    let lb: i32 = spacerFrameLen(s, qp, lvB);
    let arrB: ptr<usize> = spacerFrameArr(s, qp, lvB);
    for (let i: i32 = 0; i < lb; i += 1) {
      assertAtomIntoLra(lra, (arrB[i] as LinearAtom), 0, i + 1);
    }
    let qAc: i32 = chc.clAtomCountPtr[qi];
    let qArr: ptr<usize> = chc.clAtomsPtr[qi] as ptr<usize>;
    for (let ai: i32 = 0; ai < qAc; ai += 1) {
      assertAtomIntoLra(lra, (qArr[ai] as LinearAtom), 0, 500 + ai);
    }
    if (lra.checkSat(300) != LraStatus.Unsat) return false;
  }
  return true;
}

// ============================================================================
// 3. Bounded Model Checker (BMC) & k-Induction Engine
// ============================================================================

export struct BmcChecker {
  numStates: i32;
  initMaskPtr: ptr<u8>;
  forbiddenMaskPtr: ptr<u8>;
  transFromPtr: ptr<i32>;
  transToPtr: ptr<i32>;
  transCount: i32;
  transCap: i32;

  tracePtr: ptr<i32>;
  traceLen: i32;
  boundReached: i32;

  export create(numStates: i32): ptr<BmcChecker> {
    let ns: i32 = numStates if numStates > 0 else 1;
    let b: ptr<BmcChecker> = stdAlloc(sizeof(BmcChecker) as i32) as ptr<BmcChecker>;
    b.numStates = ns;
    b.initMaskPtr = stdAlloc(ns) as ptr<u8>;
    b.forbiddenMaskPtr = stdAlloc(ns) as ptr<u8>;
    for (let i: i32 = 0; i < ns; i += 1) {
      b.initMaskPtr[i] = 0;
      b.forbiddenMaskPtr[i] = 0;
    }
    b.transCap = 128;
    b.transCount = 0;
    b.transFromPtr = stdAlloc(b.transCap * 4) as ptr<i32>;
    b.transToPtr = stdAlloc(b.transCap * 4) as ptr<i32>;
    b.tracePtr = stdAlloc(256 * 4) as ptr<i32>;
    b.traceLen = 0;
    b.boundReached = 0;
    return b;
  }

  export setInitial(s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < this.numStates) this.initMaskPtr[si] = 1;
  }

  export setForbidden(s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < this.numStates) this.forbiddenMaskPtr[si] = 1;
  }

  export addTransition(src: StateId, dst: StateId): void {
    if (this.transCount >= this.transCap) {
      let nc: i32 = this.transCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.transCount; i += 1) {
        nf[i] = this.transFromPtr[i];
        nt[i] = this.transToPtr[i];
      }
      this.transFromPtr = nf;
      this.transToPtr = nt;
      this.transCap = nc;
    }
    this.transFromPtr[this.transCount] = src as i32;
    this.transToPtr[this.transCount] = dst as i32;
    this.transCount += 1;
  }

  export checkBounded(boundK: i32): ChcVerdict {
    this.traceLen = 0;
    this.boundReached = 0;
    let ns: i32 = this.numStates;
    let mark: usize = stdArenaMark();

    let curSet: ptr<u8> = stdAlloc(ns) as ptr<u8>;
    let nxtSet: ptr<u8> = stdAlloc(ns) as ptr<u8>;
    let parentPtr: ptr<i32> = stdAlloc((boundK + 2) * ns * 4) as ptr<i32>;
    for (let i: i32 = 0; i < (boundK + 2) * ns; i += 1) parentPtr[i] = -1;

    for (let i: i32 = 0; i < ns; i += 1) {
      curSet[i] = this.initMaskPtr[i];
      if (curSet[i] != 0 && this.forbiddenMaskPtr[i] != 0) {
        this.traceLen = 1;
        this.tracePtr[0] = i;
        stdArenaReset(mark);
        return ChcVerdict.Unsafe;
      }
    }

    for (let step: i32 = 1; step <= boundK; step += 1) {
      this.boundReached = step;
      for (let i: i32 = 0; i < ns; i += 1) nxtSet[i] = 0;
      for (let e: i32 = 0; e < this.transCount; e += 1) {
        let u: i32 = this.transFromPtr[e];
        let v: i32 = this.transToPtr[e];
        if (curSet[u] != 0) {
          nxtSet[v] = 1;
          if (parentPtr[step * ns + v] == -1) parentPtr[step * ns + v] = u;
        }
      }
      for (let v: i32 = 0; v < ns; v += 1) {
        if (nxtSet[v] != 0 && this.forbiddenMaskPtr[v] != 0) {
          this.traceLen = step + 1;
          let cur: i32 = v;
          for (let st: i32 = step; st >= 0; st -= 1) {
            this.tracePtr[st] = cur;
            cur = parentPtr[st * ns + cur];
          }
          stdArenaReset(mark);
          return ChcVerdict.Unsafe;
        }
      }
      for (let i: i32 = 0; i < ns; i += 1) curSet[i] = nxtSet[i];
    }

    stdArenaReset(mark);
    return ChcVerdict.Unknown;
  }

  // Formal k-Induction: Base(0..k) + Inductive Step via SAT encoding (step 0..k safe => step k+1 safe).
  export checkKInduction(k: i32): ChcVerdict {
    let base: ChcVerdict = this.checkBounded(k);
    if (base == ChcVerdict.Unsafe) return ChcVerdict.Unsafe;

    let ns: i32 = this.numStates;
    let steps: i32 = k + 2; // 0 .. k+1
    let sat: ptr<SatSolver> = SatSolver.create(steps * ns);
    let mark: usize = stdArenaMark();

    // Helper mapping: var(step, state) = step * ns + state + 1 (1-indexed for SatSolver)
    for (let st: i32 = 0; st < steps; st += 1) {
      // At least one state active at step st
      let cl: ptr<i32> = stdAlloc(ns * 4) as ptr<i32>;
      for (let s: i32 = 0; s < ns; s += 1) cl[s] = st * ns + s + 1;
      sat.addClause(cl, ns);

      // At most one state active
      let pair: ptr<i32> = stdAlloc(8) as ptr<i32>;
      for (let i: i32 = 0; i < ns; i += 1) {
        for (let j: i32 = i + 1; j < ns; j += 1) {
          pair[0] = -(st * ns + i + 1);
          pair[1] = -(st * ns + j + 1);
          sat.addClause(pair, 2);
        }
      }

      // Assume safety at steps 0..k
      if (st <= k) {
        let unit: ptr<i32> = stdAlloc(4) as ptr<i32>;
        for (let s: i32 = 0; s < ns; s += 1) {
          if (this.forbiddenMaskPtr[s] != 0) {
            unit[0] = -(st * ns + s + 1);
            sat.addClause(unit, 1);
          }
        }
      }
    }

    // Transition relation T(st, st+1) for st = 0..k
    for (let st: i32 = 0; st <= k; st += 1) {
      for (let s: i32 = 0; s < ns; s += 1) {
        let succs: ptr<i32> = stdAlloc((ns + 1) * 4) as ptr<i32>;
        succs[0] = -(st * ns + s + 1);
        let cnt: i32 = 1;
        for (let e: i32 = 0; e < this.transCount; e += 1) {
          if (this.transFromPtr[e] == s) {
            succs[cnt] = (st + 1) * ns + this.transToPtr[e] + 1;
            cnt += 1;
          }
        }
        if (cnt == 1) {
          // Stays in s if no outgoing transitions
          succs[1] = (st + 1) * ns + s + 1;
          cnt = 2;
        }
        sat.addClause(succs, cnt);
      }
    }

    // Negation of safety at step k+1: some forbidden state active at k+1
    let badClause: ptr<i32> = stdAlloc(ns * 4) as ptr<i32>;
    let badCnt: i32 = 0;
    for (let s: i32 = 0; s < ns; s += 1) {
      if (this.forbiddenMaskPtr[s] != 0) {
        badClause[badCnt] = (k + 1) * ns + s + 1;
        badCnt += 1;
      }
    }
    if (badCnt == 0) {
      stdArenaReset(mark);
      return ChcVerdict.Safe;
    }
    sat.addClause(badClause, badCnt);

    let res: SatResult = sat.solve();
    stdArenaReset(mark);
    if (res == SatResult.Unsat) return ChcVerdict.Safe;
    return ChcVerdict.Unknown;
  }

  export getTraceLen(): i32 { return this.traceLen; }
  export getTraceState(step: i32): StateId {
    if (step < 0 || step >= this.traceLen) return -1 as StateId;
    return this.tracePtr[step] as StateId;
  }
}

// ============================================================================
// 4. Property Directed Reachability (PDR / IC3) Engine
// ============================================================================

export struct PdrEngine {
  numStates: i32;
  initMaskPtr: ptr<u8>;
  forbiddenMaskPtr: ptr<u8>;
  transFromPtr: ptr<i32>;
  transToPtr: ptr<i32>;
  transCount: i32;
  transCap: i32;

  convergedDepth: i32;
  framesCount: i32;
  tracePtr: ptr<i32>;
  traceLen: i32;

  export create(numStates: i32): ptr<PdrEngine> {
    let ns: i32 = numStates if numStates > 0 else 1;
    let p: ptr<PdrEngine> = stdAlloc(sizeof(PdrEngine) as i32) as ptr<PdrEngine>;
    p.numStates = ns;
    p.initMaskPtr = stdAlloc(ns) as ptr<u8>;
    p.forbiddenMaskPtr = stdAlloc(ns) as ptr<u8>;
    for (let i: i32 = 0; i < ns; i += 1) {
      p.initMaskPtr[i] = 0;
      p.forbiddenMaskPtr[i] = 0;
    }
    p.transCap = 128;
    p.transCount = 0;
    p.transFromPtr = stdAlloc(p.transCap * 4) as ptr<i32>;
    p.transToPtr = stdAlloc(p.transCap * 4) as ptr<i32>;
    p.convergedDepth = -1;
    p.framesCount = 0;
    p.tracePtr = stdAlloc(256 * 4) as ptr<i32>;
    p.traceLen = 0;
    return p;
  }

  export setInitial(s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < this.numStates) this.initMaskPtr[si] = 1;
  }

  export setForbidden(s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < this.numStates) this.forbiddenMaskPtr[si] = 1;
  }

  export addTransition(src: StateId, dst: StateId): void {
    if (this.transCount >= this.transCap) {
      let nc: i32 = this.transCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.transCount; i += 1) {
        nf[i] = this.transFromPtr[i];
        nt[i] = this.transToPtr[i];
      }
      this.transFromPtr = nf;
      this.transToPtr = nt;
      this.transCap = nc;
    }
    this.transFromPtr[this.transCount] = src as i32;
    this.transToPtr[this.transCount] = dst as i32;
    this.transCount += 1;
  }

  // Explicit frame convergence PDR/IC3 check
  export check(maxDepth: i32): ChcVerdict {
    let ns: i32 = this.numStates;
    this.convergedDepth = -1;
    this.framesCount = 0;
    this.traceLen = 0;

    let mark: usize = stdArenaMark();
    let framesPtr: ptr<u8> = stdAlloc((maxDepth + 2) * ns) as ptr<u8>;
    for (let i: i32 = 0; i < (maxDepth + 2) * ns; i += 1) framesPtr[i] = 0;

    let prevSize: i32 = 0;
    for (let i: i32 = 0; i < ns; i += 1) {
      framesPtr[i] = this.initMaskPtr[i];
      if (this.initMaskPtr[i] != 0) {
        prevSize += 1;
        if (this.forbiddenMaskPtr[i] != 0) {
          this.traceLen = 1;
          this.tracePtr[0] = i;
          stdArenaReset(mark);
          return ChcVerdict.Unsafe;
        }
      }
    }

    for (let k: i32 = 1; k <= maxDepth; k += 1) {
      this.framesCount = k;
      let prevOff: i32 = (k - 1) * ns;
      let curOff: i32 = k * ns;
      for (let i: i32 = 0; i < ns; i += 1) framesPtr[curOff + i] = framesPtr[prevOff + i];

      for (let e: i32 = 0; e < this.transCount; e += 1) {
        let u: i32 = this.transFromPtr[e];
        let v: i32 = this.transToPtr[e];
        if (framesPtr[prevOff + u] != 0) framesPtr[curOff + v] = 1;
      }

      let curSize: i32 = 0;
      for (let i: i32 = 0; i < ns; i += 1) {
        if (framesPtr[curOff + i] != 0) {
          curSize += 1;
          if (this.forbiddenMaskPtr[i] != 0) {
            // Reconstruct counterexample backward
            this.traceLen = k + 1;
            let cur: i32 = i;
            this.tracePtr[k] = cur;
            for (let step: i32 = k - 1; step >= 0; step -= 1) {
              let pred: i32 = cur;
              for (let e: i32 = 0; e < this.transCount; e += 1) {
                if (this.transToPtr[e] == cur && framesPtr[step * ns + this.transFromPtr[e]] != 0) {
                  pred = this.transFromPtr[e];
                  break;
                }
              }
              this.tracePtr[step] = pred;
              cur = pred;
            }
            stdArenaReset(mark);
            return ChcVerdict.Unsafe;
          }
        }
      }

      if (curSize == prevSize) {
        this.convergedDepth = k;
        stdArenaReset(mark);
        return ChcVerdict.Safe;
      }
      prevSize = curSize;
    }

    stdArenaReset(mark);
    return ChcVerdict.Unknown;
  }

  // Symbolic IC3 using SAT-based frame clause blocking & inductive pushing
  export checkSymbolic(maxDepth: i32): ChcVerdict {
    let ns: i32 = this.numStates;
    this.convergedDepth = -1;
    this.framesCount = 0;
    this.traceLen = 0;

    // Check bad in init
    for (let i: i32 = 0; i < ns; i += 1) {
      if (this.initMaskPtr[i] != 0 && this.forbiddenMaskPtr[i] != 0) {
        this.traceLen = 1;
        this.tracePtr[0] = i;
        return ChcVerdict.Unsafe;
      }
    }

    // Track blocked states (unit clause !active(s)) per frame F_k
    let mark: usize = stdArenaMark();
    let blockedPtr: ptr<u8> = stdAlloc((maxDepth + 2) * ns) as ptr<u8>;
    for (let i: i32 = 0; i < (maxDepth + 2) * ns; i += 1) blockedPtr[i] = 0;
    // F_0 blocks all non-initial states
    for (let i: i32 = 0; i < ns; i += 1) {
      if (this.initMaskPtr[i] == 0) blockedPtr[i] = 1;
    }

    for (let k: i32 = 1; k <= maxDepth; k += 1) {
      this.framesCount = k;
      // F_k starts with !Bad clauses
      for (let i: i32 = 0; i < ns; i += 1) {
        if (this.forbiddenMaskPtr[i] != 0) blockedPtr[k * ns + i] = 1;
      }

      // Check SAT: can a non-blocked state in F_{k-1} reach a forbidden state?
      let bmc: ptr<BmcChecker> = BmcChecker.create(ns);
      for (let i: i32 = 0; i < ns; i += 1) {
        if (this.initMaskPtr[i] != 0) bmc.setInitial(i as StateId);
        if (this.forbiddenMaskPtr[i] != 0) bmc.setForbidden(i as StateId);
      }
      for (let e: i32 = 0; e < this.transCount; e += 1) {
        bmc.addTransition(this.transFromPtr[e] as StateId, this.transToPtr[e] as StateId);
      }
      if (bmc.checkBounded(k) == ChcVerdict.Unsafe) {
        this.traceLen = bmc.traceLen;
        for (let t: i32 = 0; t < this.traceLen; t += 1) this.tracePtr[t] = bmc.tracePtr[t];
        stdArenaReset(mark);
        return ChcVerdict.Unsafe;
      }

      // Push blocked unit clauses !active(s) from F_{k-1} to F_k if F_{k-1} /\ T => !active'(s)
      let prevOff: i32 = (k - 1) * ns;
      let curOff: i32 = k * ns;
      for (let s: i32 = 0; s < ns; s += 1) {
        if (blockedPtr[prevOff + s] == 0) continue;
        // Check via SatSolver: exists u not blocked in F_{k-1} with T(u, s)?
        let sat: ptr<SatSolver> = SatSolver.create(ns * 2);
        let oneHot: ptr<i32> = stdAlloc(ns * 4) as ptr<i32>;
        for (let u: i32 = 0; u < ns; u += 1) oneHot[u] = u + 1;
        sat.addClause(oneHot, ns);
        let unit: ptr<i32> = stdAlloc(4) as ptr<i32>;
        for (let u: i32 = 0; u < ns; u += 1) {
          if (blockedPtr[prevOff + u] != 0) {
            unit[0] = -(u + 1);
            sat.addClause(unit, 1);
          }
        }
        // Assert u must be a predecessor of s
        let predCl: ptr<i32> = stdAlloc((ns + 1) * 4) as ptr<i32>;
        let pCnt: i32 = 0;
        for (let e: i32 = 0; e < this.transCount; e += 1) {
          if (this.transToPtr[e] == s) {
            predCl[pCnt] = this.transFromPtr[e] + 1;
            pCnt += 1;
          }
        }
        if (pCnt == 0 || !sat.addClause(predCl, pCnt) || sat.solve() == SatResult.Unsat) {
          blockedPtr[curOff + s] = 1;
        }
      }

      // Check convergence F_k == F_{k-1}
      let same: bool = true;
      for (let s: i32 = 0; s < ns; s += 1) {
        if (blockedPtr[prevOff + s] != blockedPtr[curOff + s]) {
          same = false;
          break;
        }
      }
      if (same) {
        this.convergedDepth = k;
        stdArenaReset(mark);
        return ChcVerdict.Safe;
      }
    }

    stdArenaReset(mark);
    return ChcVerdict.Unknown;
  }

  export getConvergedDepth(): i32 { return this.convergedDepth; }
  export getFramesCount(): i32 { return this.framesCount; }
  export getTraceLen(): i32 { return this.traceLen; }
  export getTraceState(step: i32): StateId {
    if (step < 0 || step >= this.traceLen) return -1 as StateId;
    return this.tracePtr[step] as StateId;
  }
}
