// SPDX-License-Identifier: AGPL-3.0-or-later
// CHC/Spacer Generalized PDR, AI-CEGAR Refiner, Bounded Model Checking (BMC), & IC3/PDR Engine.
// Ported from packages/formal/src/chc/{chc_system,spacer_engine,ai_cegar_refiner}.ts
// and packages/formal/src/statemachine/{bmc_engine,pdr_engine}.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { fabs, fmax, fmin } from "../math/elementary";
import { Interval, ivIsFinite } from "../solve/interval";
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
fn relToBound(op: RelOp): BoundKind {
  match (op) {
    Le => { return BoundKind.Le; },
    Lt => { return BoundKind.Lt; },
    Ge => { return BoundKind.Ge; },
    Gt => { return BoundKind.Gt; },
    Eq => { return BoundKind.Eq; },
    _ => { return BoundKind.Le; }
  }
}

@no_gc
fn negateRel(op: RelOp): RelOp {
  match (op) {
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

  export fn create(varsPtr: ptr<i32>, coeffsPtr: ptr<f64>, len: i32, op: RelOp, rhs: f64): LinearAtom {
    let a: LinearAtom = stdAlloc(sizeof(LinearAtom) as i32) as LinearAtom;
    let n: i32 = len > 0 ? len : 1;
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

  export fn bound(varIdx: i32, op: RelOp, rhs: f64): LinearAtom {
    let vp: ptr<i32> = stdAlloc(4) as ptr<i32>;
    let cp: ptr<f64> = stdAlloc(8) as ptr<f64>;
    vp[0] = varIdx;
    cp[0] = 1.0;
    return LinearAtom.create(vp, cp, 1, op, rhs);
  }

  export fn diff(varA: i32, varB: i32, op: RelOp, rhs: f64): LinearAtom {
    let vp: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let cp: ptr<f64> = stdAlloc(16) as ptr<f64>;
    vp[0] = varA; vp[1] = varB;
    cp[0] = 1.0; cp[1] = -1.0;
    return LinearAtom.create(vp, cp, 2, op, rhs);
  }

  export fn negate(self: LinearAtom): LinearAtom {
    return LinearAtom.create(self.varsPtr, self.coeffsPtr, self.len, negateRel(self.op), self.rhs);
  }

  export fn equals(self: LinearAtom, other: LinearAtom): bool {
    if (self.len != other.len || self.op != other.op || fabs(self.rhs - other.rhs) > 1.0e-9) return false;
    for (let i: i32 = 0; i < self.len; i += 1) {
      if (self.varsPtr[i] != other.varsPtr[i] || fabs(self.coeffsPtr[i] - other.coeffsPtr[i]) > 1.0e-9) return false;
    }
    return true;
  }
}

fn assertAtomIntoLra(lra: ptr<LraSimplex>, atom: LinearAtom, baseVarOffset: i32, litId: i32): void {
  if (atom.op == RelOp.Neq) return;
  let n: i32 = atom.len > 0 ? atom.len : 1;
  let lv: ptr<LraVarId> = stdAlloc(n * 4) as ptr<LraVarId>;
  for (let i: i32 = 0; i < atom.len; i += 1) {
    lv[i] = (baseVarOffset + atom.varsPtr[i]) as LraVarId;
  }
  lra.assertLinear(lv, atom.coeffsPtr, atom.len, relToBound(atom.op), atom.rhs, litId as LraLitId);
}

fn assertAtomRemappedIntoLra(lra: ptr<LraSimplex>, atom: LinearAtom, varMapPtr: ptr<i32>, mapLen: i32, litId: i32): void {
  if (atom.op == RelOp.Neq) return;
  let n: i32 = atom.len > 0 ? atom.len : 1;
  let lv: ptr<LraVarId> = stdAlloc(n * 4) as ptr<LraVarId>;
  for (let i: i32 = 0; i < atom.len; i += 1) {
    let v: i32 = atom.varsPtr[i];
    let mapped: i32 = (v >= 0 && v < mapLen) ? varMapPtr[v] : v;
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

  export fn create(): ptr<ChcSystem> {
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

  export fn addPredicate(self: ptr<ChcSystem>, arity: i32): PredId {
    if (self.predCount >= self.predCap) {
      let nc: i32 = self.predCap * 2;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.predCount; i += 1) na[i] = self.predArityPtr[i];
      self.predArityPtr = na;
      self.predCap = nc;
    }
    let id: i32 = self.predCount;
    self.predArityPtr[id] = arity > 0 ? arity : 1;
    self.predCount += 1;
    return id as PredId;
  }

  export fn addFact(
    self: ptr<ChcSystem>,
    pred: PredId,
    headArgsPtr: ptr<i32>,
    atomsPtr: ptr<usize>,
    atomCount: i32,
  ): ClauseId {
    let arity: i32 = self.predArityPtr[pred as i32];
    return chcPushClause(self, ClauseKind.Fact, pred as i32, headArgsPtr, arity, -1, 0 as ptr<i32>, 0, atomsPtr, atomCount);
  }

  export fn addRule(
    self: ptr<ChcSystem>,
    headPred: PredId,
    headArgsPtr: ptr<i32>,
    bodyPred: PredId,
    bodyArgsPtr: ptr<i32>,
    atomsPtr: ptr<usize>,
    atomCount: i32,
  ): ClauseId {
    let hAr: i32 = self.predArityPtr[headPred as i32];
    let bAr: i32 = self.predArityPtr[bodyPred as i32];
    return chcPushClause(self, ClauseKind.Rule, headPred as i32, headArgsPtr, hAr, bodyPred as i32, bodyArgsPtr, bAr, atomsPtr, atomCount);
  }

  export fn addQuery(
    self: ptr<ChcSystem>,
    bodyPred: PredId,
    bodyArgsPtr: ptr<i32>,
    atomsPtr: ptr<usize>,
    atomCount: i32,
  ): ClauseId {
    let bAr: i32 = self.predArityPtr[bodyPred as i32];
    return chcPushClause(self, ClauseKind.Query, -1, 0 as ptr<i32>, 0, bodyPred as i32, bodyArgsPtr, bAr, atomsPtr, atomCount);
  }

  export fn getClauseCount(self: ptr<ChcSystem>): i32 {
    return self.clCount;
  }
}

fn chcPushClause(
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

  export fn create(chc: ptr<ChcSystem>, maxDepth: i32): ptr<SpacerSolver> {
    let md: i32 = maxDepth > 0 ? maxDepth : 10;
    let s: ptr<SpacerSolver> = stdAlloc(sizeof(SpacerSolver) as i32) as ptr<SpacerSolver>;
    s.chc = chc;
    s.maxDepth = md;
    s.depthReached = 0;
    s.iterations = 0;

    let np: i32 = chc.predCount > 0 ? chc.predCount : 1;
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
          spacerAddFrameLemma(s, p, 0, changetype<LinearAtom>(atArr[ai]));
        }
      }
    }
    return s;
  }

  export fn seedLemma(self: ptr<SpacerSolver>, pred: PredId, level: i32, atom: LinearAtom): void {
    for (let l: i32 = 1; l <= level && l <= self.maxDepth; l += 1) {
      spacerAddFrameLemma(self, pred as i32, l, atom);
    }
  }

  export fn check(self: ptr<SpacerSolver>): ChcVerdict {
    let chc: ptr<ChcSystem> = self.chc;
    let hasQuery: bool = false;
    for (let ci: i32 = 0; ci < chc.clCount; ci += 1) {
      if (chc.clKindPtr[ci] == (ClauseKind.Query as i32)) {
        hasQuery = true;
        break;
      }
    }
    if (!hasQuery) {
      self.depthReached = 0;
      return ChcVerdict.Safe;
    }

    let arity: i32 = chc.predCount > 0 ? chc.predArityPtr[0] : 1;
    for (let p: i32 = 0; p < chc.predCount; p += 1) {
      if (chc.predArityPtr[p] > arity) arity = chc.predArityPtr[p];
    }
    self.cexArity = arity;
    self.cexValsPtr = stdAlloc((self.maxDepth + 2) * arity * 8) as ptr<f64>;

    // Step 0: Check Fact -> Query directly at depth 0
    for (let qi: i32 = 0; qi < chc.clCount; qi += 1) {
      if (chc.clKindPtr[qi] != (ClauseKind.Query as i32)) continue;
      let qp: i32 = chc.clBodyPredPtr[qi];
      let f0Len: i32 = spacerFrameLen(self, qp, 0);
      let lra: ptr<LraSimplex> = LraSimplex.create(arity + 16);
      for (let v: i32 = 0; v < arity; v += 1) lra.newVar();
      let f0Arr: ptr<usize> = spacerFrameArr(self, qp, 0);
      for (let i: i32 = 0; i < f0Len; i += 1) {
        assertAtomIntoLra(lra, changetype<LinearAtom>(f0Arr[i]), 0, i + 1);
      }
      let qAc: i32 = chc.clAtomCountPtr[qi];
      let qArr: ptr<usize> = chc.clAtomsPtr[qi] as ptr<usize>;
      let qArgs: ptr<i32> = chc.clBodyArgsPtr[qi] as ptr<i32>;
      for (let i: i32 = 0; i < qAc; i += 1) {
        assertAtomRemappedIntoLra(lra, changetype<LinearAtom>(qArr[i]), qArgs, arity, 100 + i);
      }
      self.iterations += 1;
      if (lra.checkSat(300) == LraStatus.Sat) {
        self.depthReached = 0;
        self.cexLen = 1;
        for (let v: i32 = 0; v < arity; v += 1) {
          self.cexValsPtr[v] = lra.getValue(v as LraVarId);
        }
        return ChcVerdict.Unsafe;
      }
    }

    // Incremental BMC unrolling + PDR inductive lemma pushing
    for (let k: i32 = 1; k <= self.maxDepth; k += 1) {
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
          assertAtomIntoLra(bmcLra, changetype<LinearAtom>(atArr[ai]), 0, ai + 1);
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
            assertAtomRemappedIntoLra(bmcLra, changetype<LinearAtom>(atArr[ai]), map, arity * 2, 1000 + s * 100 + ai);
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
          assertAtomIntoLra(bmcLra, changetype<LinearAtom>(qArr[ai]), baseK, 5000 + ai);
        }
        self.iterations += 1;
        if (bmcLra.checkSat(400) == LraStatus.Sat) {
          self.depthReached = k;
          self.cexLen = k + 1;
          for (let s: i32 = 0; s <= k; s += 1) {
            for (let v: i32 = 0; v < arity; v += 1) {
              self.cexValsPtr[s * arity + v] = bmcLra.getValue((s * arity + v) as LraVarId);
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
          let negCand: LinearAtom = changetype<LinearAtom>(qArr[ai]).negate();
          if (negCand.op == RelOp.Neq) continue;
          if (spacerIsLemmaInductive(chc, self, qp, k - 1, negCand, arity)) {
            spacerAddFrameLemma(self, qp, k, negCand);
          }
        }
      }

      // Push F_{k-1} lemmas that remain inductive to F_k
      for (let p: i32 = 0; p < chc.predCount; p += 1) {
        let prevLen: i32 = spacerFrameLen(self, p, k - 1);
        let prevArr: ptr<usize> = spacerFrameArr(self, p, k - 1);
        for (let i: i32 = 0; i < prevLen; i += 1) {
          let lem: LinearAtom = changetype<LinearAtom>(prevArr[i]);
          if (spacerIsLemmaInductive(chc, self, p, k - 1, lem, arity)) {
            spacerAddFrameLemma(self, p, k, lem);
          }
        }
      }

      // 3. Check frame fixpoint convergence: F_k == F_{k-1} & F_k blocks all queries
      if (k >= 1 && spacerFramesEqualAndSafe(chc, self, k - 1, k, arity)) {
        self.depthReached = k;
        return ChcVerdict.Safe;
      }
    }

    self.depthReached = self.maxDepth;
    return ChcVerdict.Unknown;
  }

  // AI-CEGAR coupling: seed CHC frames from ReducedProductState bounds & refine back.
  export fn refineWithAi(self: ptr<SpacerSolver>, rp: ptr<ReducedProductState>, pred: PredId): ChcVerdict {
    if (!rp.reduce()) return ChcVerdict.Safe;
    let arity: i32 = self.chc.predArityPtr[pred as i32];
    for (let i: i32 = 0; i < arity && i < rp.numVars; i += 1) {
      let iv: Interval = rp.getInterval(i as AiVarId);
      if (ivIsFinite(iv.lo)) {
        self.seedLemma(pred, 1, LinearAtom.bound(i, RelOp.Ge, iv.lo));
      }
      if (ivIsFinite(iv.hi)) {
        self.seedLemma(pred, 1, LinearAtom.bound(i, RelOp.Le, iv.hi));
      }
    }
    return self.check();
  }

  export fn getDepth(self: ptr<SpacerSolver>): i32 { return self.depthReached; }
  export fn getLemmaCount(self: ptr<SpacerSolver>, pred: PredId, level: i32): i32 {
    return spacerFrameLen(self, pred as i32, level);
  }
  export fn getCexLen(self: ptr<SpacerSolver>): i32 { return self.cexLen; }
  export fn getCexValue(self: ptr<SpacerSolver>, step: i32, varIdx: i32): f64 {
    if (step < 0 || step >= self.cexLen || varIdx < 0 || varIdx >= self.cexArity) return 0.0;
    return self.cexValsPtr[step * self.cexArity + varIdx];
  }
}

fn spacerSlot(s: ptr<SpacerSolver>, pred: i32, level: i32): i32 {
  return pred * (s.maxDepth + 2) + level;
}

fn spacerFrameLen(s: ptr<SpacerSolver>, pred: i32, level: i32): i32 {
  return s.frameLenPtr[spacerSlot(s, pred, level)];
}

fn spacerFrameArr(s: ptr<SpacerSolver>, pred: i32, level: i32): ptr<usize> {
  return s.frameAtomsPtr[spacerSlot(s, pred, level)] as ptr<usize>;
}

fn spacerAddFrameLemma(s: ptr<SpacerSolver>, pred: i32, level: i32, atom: LinearAtom): void {
  let slot: i32 = spacerSlot(s, pred, level);
  let len: i32 = s.frameLenPtr[slot];
  let arr: ptr<usize> = s.frameAtomsPtr[slot] as ptr<usize>;
  for (let i: i32 = 0; i < len; i += 1) {
    if (changetype<LinearAtom>(arr[i]).equals(atom)) return;
  }
  if (len < SPACER_MAX_LEMMAS) {
    arr[len] = atom as usize;
    s.frameLenPtr[slot] = len + 1;
  }
}

// Checks whether F_{level}(pred) /\ T /\ !lemma' is UNSAT (inductive relative to F_{level}).
fn spacerIsLemmaInductive(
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
    assertAtomIntoLra(lra0, changetype<LinearAtom>(f0Arr[i]), 0, i + 1);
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
      assertAtomIntoLra(lra, changetype<LinearAtom>(fArr[i]), 0, i + 1);
    }
    assertAtomIntoLra(lra, lemma, 0, 500);

    let ac: i32 = chc.clAtomCountPtr[ci];
    let atArr: ptr<usize> = chc.clAtomsPtr[ci] as ptr<usize>;
    for (let ai: i32 = 0; ai < ac; ai += 1) {
      assertAtomIntoLra(lra, changetype<LinearAtom>(atArr[ai]), 0, 1000 + ai);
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

fn spacerFramesEqualAndSafe(chc: ptr<ChcSystem>, s: ptr<SpacerSolver>, lvA: i32, lvB: i32, arity: i32): bool {
  for (let p: i32 = 0; p < chc.predCount; p += 1) {
    let la: i32 = spacerFrameLen(s, p, lvA);
    let lb: i32 = spacerFrameLen(s, p, lvB);
    if (la == 0 || la != lb) return false;
    let arrA: ptr<usize> = spacerFrameArr(s, p, lvA);
    let arrB: ptr<usize> = spacerFrameArr(s, p, lvB);
    for (let i: i32 = 0; i < la; i += 1) {
      let found: bool = false;
      let a: LinearAtom = changetype<LinearAtom>(arrA[i]);
      for (let j: i32 = 0; j < lb; j += 1) {
        if (a.equals(changetype<LinearAtom>(arrB[j]))) { found = true; break; }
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
      assertAtomIntoLra(lra, changetype<LinearAtom>(arrB[i]), 0, i + 1);
    }
    let qAc: i32 = chc.clAtomCountPtr[qi];
    let qArr: ptr<usize> = chc.clAtomsPtr[qi] as ptr<usize>;
    for (let ai: i32 = 0; ai < qAc; ai += 1) {
      assertAtomIntoLra(lra, changetype<LinearAtom>(qArr[ai]), 0, 500 + ai);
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

  export fn create(numStates: i32): ptr<BmcChecker> {
    let ns: i32 = numStates > 0 ? numStates : 1;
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

  export fn setInitial(self: ptr<BmcChecker>, s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.numStates) self.initMaskPtr[si] = 1;
  }

  export fn setForbidden(self: ptr<BmcChecker>, s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.numStates) self.forbiddenMaskPtr[si] = 1;
  }

  export fn addTransition(self: ptr<BmcChecker>, src: StateId, dst: StateId): void {
    if (self.transCount >= self.transCap) {
      let nc: i32 = self.transCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.transCount; i += 1) {
        nf[i] = self.transFromPtr[i];
        nt[i] = self.transToPtr[i];
      }
      self.transFromPtr = nf;
      self.transToPtr = nt;
      self.transCap = nc;
    }
    self.transFromPtr[self.transCount] = src as i32;
    self.transToPtr[self.transCount] = dst as i32;
    self.transCount += 1;
  }

  export fn checkBounded(self: ptr<BmcChecker>, boundK: i32): ChcVerdict {
    self.traceLen = 0;
    self.boundReached = 0;
    let ns: i32 = self.numStates;
    let mark: usize = stdArenaMark();

    let curSet: ptr<u8> = stdAlloc(ns) as ptr<u8>;
    let nxtSet: ptr<u8> = stdAlloc(ns) as ptr<u8>;
    let parentPtr: ptr<i32> = stdAlloc((boundK + 2) * ns * 4) as ptr<i32>;
    for (let i: i32 = 0; i < (boundK + 2) * ns; i += 1) parentPtr[i] = -1;

    for (let i: i32 = 0; i < ns; i += 1) {
      curSet[i] = self.initMaskPtr[i];
      if (curSet[i] != 0 && self.forbiddenMaskPtr[i] != 0) {
        self.traceLen = 1;
        self.tracePtr[0] = i;
        stdArenaReset(mark);
        return ChcVerdict.Unsafe;
      }
    }

    for (let step: i32 = 1; step <= boundK; step += 1) {
      self.boundReached = step;
      for (let i: i32 = 0; i < ns; i += 1) nxtSet[i] = 0;
      for (let e: i32 = 0; e < self.transCount; e += 1) {
        let u: i32 = self.transFromPtr[e];
        let v: i32 = self.transToPtr[e];
        if (curSet[u] != 0) {
          nxtSet[v] = 1;
          if (parentPtr[step * ns + v] == -1) parentPtr[step * ns + v] = u;
        }
      }
      for (let v: i32 = 0; v < ns; v += 1) {
        if (nxtSet[v] != 0 && self.forbiddenMaskPtr[v] != 0) {
          self.traceLen = step + 1;
          let cur: i32 = v;
          for (let st: i32 = step; st >= 0; st -= 1) {
            self.tracePtr[st] = cur;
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
  export fn checkKInduction(self: ptr<BmcChecker>, k: i32): ChcVerdict {
    let base: ChcVerdict = self.checkBounded(k);
    if (base == ChcVerdict.Unsafe) return ChcVerdict.Unsafe;

    let ns: i32 = self.numStates;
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
          if (self.forbiddenMaskPtr[s] != 0) {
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
        for (let e: i32 = 0; e < self.transCount; e += 1) {
          if (self.transFromPtr[e] == s) {
            succs[cnt] = (st + 1) * ns + self.transToPtr[e] + 1;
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
      if (self.forbiddenMaskPtr[s] != 0) {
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

  export fn getTraceLen(self: ptr<BmcChecker>): i32 { return self.traceLen; }
  export fn getTraceState(self: ptr<BmcChecker>, step: i32): StateId {
    if (step < 0 || step >= self.traceLen) return -1 as StateId;
    return self.tracePtr[step] as StateId;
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

  export fn create(numStates: i32): ptr<PdrEngine> {
    let ns: i32 = numStates > 0 ? numStates : 1;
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

  export fn setInitial(self: ptr<PdrEngine>, s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.numStates) self.initMaskPtr[si] = 1;
  }

  export fn setForbidden(self: ptr<PdrEngine>, s: StateId): void {
    let si: i32 = s as i32;
    if (si >= 0 && si < self.numStates) self.forbiddenMaskPtr[si] = 1;
  }

  export fn addTransition(self: ptr<PdrEngine>, src: StateId, dst: StateId): void {
    if (self.transCount >= self.transCap) {
      let nc: i32 = self.transCap * 2;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.transCount; i += 1) {
        nf[i] = self.transFromPtr[i];
        nt[i] = self.transToPtr[i];
      }
      self.transFromPtr = nf;
      self.transToPtr = nt;
      self.transCap = nc;
    }
    self.transFromPtr[self.transCount] = src as i32;
    self.transToPtr[self.transCount] = dst as i32;
    self.transCount += 1;
  }

  // Explicit frame convergence PDR/IC3 check
  export fn check(self: ptr<PdrEngine>, maxDepth: i32): ChcVerdict {
    let ns: i32 = self.numStates;
    self.convergedDepth = -1;
    self.framesCount = 0;
    self.traceLen = 0;

    let mark: usize = stdArenaMark();
    let framesPtr: ptr<u8> = stdAlloc((maxDepth + 2) * ns) as ptr<u8>;
    for (let i: i32 = 0; i < (maxDepth + 2) * ns; i += 1) framesPtr[i] = 0;

    let prevSize: i32 = 0;
    for (let i: i32 = 0; i < ns; i += 1) {
      framesPtr[i] = self.initMaskPtr[i];
      if (self.initMaskPtr[i] != 0) {
        prevSize += 1;
        if (self.forbiddenMaskPtr[i] != 0) {
          self.traceLen = 1;
          self.tracePtr[0] = i;
          stdArenaReset(mark);
          return ChcVerdict.Unsafe;
        }
      }
    }

    for (let k: i32 = 1; k <= maxDepth; k += 1) {
      self.framesCount = k;
      let prevOff: i32 = (k - 1) * ns;
      let curOff: i32 = k * ns;
      for (let i: i32 = 0; i < ns; i += 1) framesPtr[curOff + i] = framesPtr[prevOff + i];

      for (let e: i32 = 0; e < self.transCount; e += 1) {
        let u: i32 = self.transFromPtr[e];
        let v: i32 = self.transToPtr[e];
        if (framesPtr[prevOff + u] != 0) framesPtr[curOff + v] = 1;
      }

      let curSize: i32 = 0;
      for (let i: i32 = 0; i < ns; i += 1) {
        if (framesPtr[curOff + i] != 0) {
          curSize += 1;
          if (self.forbiddenMaskPtr[i] != 0) {
            // Reconstruct counterexample backward
            self.traceLen = k + 1;
            let cur: i32 = i;
            self.tracePtr[k] = cur;
            for (let step: i32 = k - 1; step >= 0; step -= 1) {
              let pred: i32 = cur;
              for (let e: i32 = 0; e < self.transCount; e += 1) {
                if (self.transToPtr[e] == cur && framesPtr[step * ns + self.transFromPtr[e]] != 0) {
                  pred = self.transFromPtr[e];
                  break;
                }
              }
              self.tracePtr[step] = pred;
              cur = pred;
            }
            stdArenaReset(mark);
            return ChcVerdict.Unsafe;
          }
        }
      }

      if (curSize == prevSize) {
        self.convergedDepth = k;
        stdArenaReset(mark);
        return ChcVerdict.Safe;
      }
      prevSize = curSize;
    }

    stdArenaReset(mark);
    return ChcVerdict.Unknown;
  }

  // Symbolic IC3 using SAT-based frame clause blocking & inductive pushing
  export fn checkSymbolic(self: ptr<PdrEngine>, maxDepth: i32): ChcVerdict {
    let ns: i32 = self.numStates;
    self.convergedDepth = -1;
    self.framesCount = 0;
    self.traceLen = 0;

    // Check bad in init
    for (let i: i32 = 0; i < ns; i += 1) {
      if (self.initMaskPtr[i] != 0 && self.forbiddenMaskPtr[i] != 0) {
        self.traceLen = 1;
        self.tracePtr[0] = i;
        return ChcVerdict.Unsafe;
      }
    }

    // Track blocked states (unit clause !active(s)) per frame F_k
    let mark: usize = stdArenaMark();
    let blockedPtr: ptr<u8> = stdAlloc((maxDepth + 2) * ns) as ptr<u8>;
    for (let i: i32 = 0; i < (maxDepth + 2) * ns; i += 1) blockedPtr[i] = 0;
    // F_0 blocks all non-initial states
    for (let i: i32 = 0; i < ns; i += 1) {
      if (self.initMaskPtr[i] == 0) blockedPtr[i] = 1;
    }

    for (let k: i32 = 1; k <= maxDepth; k += 1) {
      self.framesCount = k;
      // F_k starts with !Bad clauses
      for (let i: i32 = 0; i < ns; i += 1) {
        if (self.forbiddenMaskPtr[i] != 0) blockedPtr[k * ns + i] = 1;
      }

      // Check SAT: can a non-blocked state in F_{k-1} reach a forbidden state?
      let bmc: ptr<BmcChecker> = BmcChecker.create(ns);
      for (let i: i32 = 0; i < ns; i += 1) {
        if (self.initMaskPtr[i] != 0) bmc.setInitial(i as StateId);
        if (self.forbiddenMaskPtr[i] != 0) bmc.setForbidden(i as StateId);
      }
      for (let e: i32 = 0; e < self.transCount; e += 1) {
        bmc.addTransition(self.transFromPtr[e] as StateId, self.transToPtr[e] as StateId);
      }
      if (bmc.checkBounded(k) == ChcVerdict.Unsafe) {
        self.traceLen = bmc.traceLen;
        for (let t: i32 = 0; t < self.traceLen; t += 1) self.tracePtr[t] = bmc.tracePtr[t];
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
        for (let e: i32 = 0; e < self.transCount; e += 1) {
          if (self.transToPtr[e] == s) {
            predCl[pCnt] = self.transFromPtr[e] + 1;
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
        self.convergedDepth = k;
        stdArenaReset(mark);
        return ChcVerdict.Safe;
      }
    }

    stdArenaReset(mark);
    return ChcVerdict.Unknown;
  }

  export fn getConvergedDepth(self: ptr<PdrEngine>): i32 { return self.convergedDepth; }
  export fn getFramesCount(self: ptr<PdrEngine>): i32 { return self.framesCount; }
  export fn getTraceLen(self: ptr<PdrEngine>): i32 { return self.traceLen; }
  export fn getTraceState(self: ptr<PdrEngine>, step: i32): StateId {
    if (step < 0 || step >= self.traceLen) return -1 as StateId;
    return self.tracePtr[step] as StateId;
  }
}
