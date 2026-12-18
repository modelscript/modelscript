// SPDX-License-Identifier: AGPL-3.0-or-later
// HigherOrderContract, CrossLangContractChecker, & PolyglotHigherVerifier (re-exported by std/verify/audit/polyglot-contracts.ms).

// Polyglot Higher-Order Contracts, Cross-Language Co-Verification, ISO_C_BINDING ABI Verifier,
// Monterey Phoenix Event Grammar Explorer, Symbolic Region Decomposer, FNV-1a Proof Cache,
// and SMT Witness-Guided Abstract Interpretation Refiner.
//
// Ported from:
//   - packages/formal/src/polyglot_higher_verifier.ts
//   - packages/formal/src/cross_language_contracts.ts
//   - packages/formal/src/bind_c_verifier.ts
//   - packages/formal/src/event_grammar.ts
//   - packages/formal/src/region_decomposer.ts
//   - packages/formal/src/proof_cache.ts
//   - packages/formal/src/abstract_interpretation/witness_refiner.ts

import { stdAlloc, stdArenaMark, stdArenaReset, stdSliceEq } from "../../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../../alloc/scratch-pool";
import { cosF64, fabs, fmax, fmin, isFiniteF64, powF64, sinF64, sqrtF64 } from "../../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, mulDown, mulUp, subDown, subUp } from "../../math/interval";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../text/buf";
import { StringInterner, stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../../text/interner";
import { DpllTStatus, DpllTSolver, RelOp, invertRelOp } from "../dpll-t";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../lra-simplex";
import { SatResult, SatSolver, TriState } from "../sat";
export * from "./contracts-core";

// ============================================================================
// 3. HigherOrderContract & CrossLangContractChecker (cross_language_contracts.ts)
// ============================================================================

export struct HigherOrderContract {
  nameStrId: i32;
  lang: SourceLang;
  internerPtr: usize;

  // Input bounds SoA
  inCount: i32;
  inCap: i32;
  inVarIds: ptr<i32>;
  inLo: ptr<f64>;
  inHi: ptr<f64>;

  // Output bounds & float errors SoA
  outCount: i32;
  outCap: i32;
  outVarIds: ptr<i32>;
  outLo: ptr<f64>;
  outHi: ptr<f64>;
  outMaxFloatErr: ptr<f64>;

  // Relational bounds SoA (varId / exprId, relOp, rhs)
  relCount: i32;
  relCap: i32;
  relExprIds: ptr<i32>;
  relOps: ptr<i32>;
  relRhs: ptr<f64>;

  // Dispatch setpoints & uncertainty box SoA
  spCount: i32;
  spCap: i32;
  spVarIds: ptr<i32>;
  spVals: ptr<f64>;
  spUncLo: ptr<f64>;
  spUncHi: ptr<f64>;

  // Safety margins SoA
  marginCount: i32;
  marginCap: i32;
  marginVarIds: ptr<i32>;
  marginVals: ptr<f64>;

  // Active limits SoA
  limitCount: i32;
  limitCap: i32;
  limitSlacks: ptr<f64>;

  kktGap: f64;
  isCertifiedOptimal: bool;
  isRobustlyFeasible: bool;
  isCertifiedSafe: bool;
  hasCct: bool;
  cctLowerBoundSec: f64;
  hasPassivity: bool;
  passivityMargin: f64;
  proofDigest: i64;

  export create(namePtr: usize, nameLen: i32, lang: SourceLang): ptr<HigherOrderContract> {
    let c: ptr<HigherOrderContract> = stdAlloc(sizeof(HigherOrderContract) as i32) as ptr<HigherOrderContract>;
    c.internerPtr = stringInternerNew(0, 64, 2048);
    c.nameStrId = stringInternerIntern(c.internerPtr, namePtr, nameLen) if namePtr != 0 && nameLen > 0 else -1;
    c.lang = lang;

    let cap: i32 = 32;
    c.inCount = 0;
    c.inCap = cap;
    c.inVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.inLo = stdAlloc(cap * 8) as ptr<f64>;
    c.inHi = stdAlloc(cap * 8) as ptr<f64>;

    c.outCount = 0;
    c.outCap = cap;
    c.outVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.outLo = stdAlloc(cap * 8) as ptr<f64>;
    c.outHi = stdAlloc(cap * 8) as ptr<f64>;
    c.outMaxFloatErr = stdAlloc(cap * 8) as ptr<f64>;

    c.relCount = 0;
    c.relCap = cap;
    c.relExprIds = stdAlloc(cap * 4) as ptr<i32>;
    c.relOps = stdAlloc(cap * 4) as ptr<i32>;
    c.relRhs = stdAlloc(cap * 8) as ptr<f64>;

    c.spCount = 0;
    c.spCap = cap;
    c.spVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.spVals = stdAlloc(cap * 8) as ptr<f64>;
    c.spUncLo = stdAlloc(cap * 8) as ptr<f64>;
    c.spUncHi = stdAlloc(cap * 8) as ptr<f64>;

    c.marginCount = 0;
    c.marginCap = cap;
    c.marginVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.marginVals = stdAlloc(cap * 8) as ptr<f64>;

    c.limitCount = 0;
    c.limitCap = cap;
    c.limitSlacks = stdAlloc(cap * 8) as ptr<f64>;

    c.kktGap = 0.0;
    c.isCertifiedOptimal = true;
    c.isRobustlyFeasible = true;
    c.isCertifiedSafe = true;
    c.hasCct = false;
    c.cctLowerBoundSec = 0.0;
    c.hasPassivity = false;
    c.passivityMargin = 0.0;
    c.proofDigest = 0i64;
    return c;
  }

  export addInputBound(namePtr: usize, nameLen: i32, lo: f64, hi: f64): i32 {
    if (this.inCount >= this.inCap) {
      let nc: i32 = this.inCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.inCount; i += 1) {
        nv[i] = this.inVarIds[i];
        nlo[i] = this.inLo[i];
        nhi[i] = this.inHi[i];
      }
      this.inVarIds = nv;
      this.inLo = nlo;
      this.inHi = nhi;
      this.inCap = nc;
    }
    let idx: i32 = this.inCount;
    this.inVarIds[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.inLo[idx] = lo;
    this.inHi[idx] = hi;
    this.inCount = idx + 1;
    return idx;
  }

  export addOutputBound(namePtr: usize, nameLen: i32, lo: f64, hi: f64, maxFloatErr: f64): i32 {
    if (this.outCount >= this.outCap) {
      let nc: i32 = this.outCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nfe: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.outCount; i += 1) {
        nv[i] = this.outVarIds[i];
        nlo[i] = this.outLo[i];
        nhi[i] = this.outHi[i];
        nfe[i] = this.outMaxFloatErr[i];
      }
      this.outVarIds = nv;
      this.outLo = nlo;
      this.outHi = nhi;
      this.outMaxFloatErr = nfe;
      this.outCap = nc;
    }
    let idx: i32 = this.outCount;
    this.outVarIds[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.outLo[idx] = lo;
    this.outHi[idx] = hi;
    this.outMaxFloatErr[idx] = maxFloatErr;
    this.outCount = idx + 1;
    return idx;
  }

  export addRelationalBound(exprId: ExprNodeId, op: ContractRelOp, rhs: f64): i32 {
    if (this.relCount >= this.relCap) {
      let nc: i32 = this.relCap * 2;
      let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.relCount; i += 1) {
        ne[i] = this.relExprIds[i];
        no[i] = this.relOps[i];
        nr[i] = this.relRhs[i];
      }
      this.relExprIds = ne;
      this.relOps = no;
      this.relRhs = nr;
      this.relCap = nc;
    }
    let idx: i32 = this.relCount;
    this.relExprIds[idx] = exprId as i32;
    this.relOps[idx] = op as i32;
    this.relRhs[idx] = rhs;
    this.relCount = idx + 1;
    return idx;
  }

  export addSetpoint(namePtr: usize, nameLen: i32, val: f64, uncLo: f64, uncHi: f64): i32 {
    if (this.spCount >= this.spCap) {
      let nc: i32 = this.spCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nsp: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.spCount; i += 1) {
        nv[i] = this.spVarIds[i];
        nsp[i] = this.spVals[i];
        nlo[i] = this.spUncLo[i];
        nhi[i] = this.spUncHi[i];
      }
      this.spVarIds = nv;
      this.spVals = nsp;
      this.spUncLo = nlo;
      this.spUncHi = nhi;
      this.spCap = nc;
    }
    let idx: i32 = this.spCount;
    this.spVarIds[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.spVals[idx] = val;
    this.spUncLo[idx] = uncLo;
    this.spUncHi[idx] = uncHi;
    this.spCount = idx + 1;
    return idx;
  }

  export addSafetyMargin(namePtr: usize, nameLen: i32, marginVal: f64): i32 {
    if (this.marginCount >= this.marginCap) {
      let nc: i32 = this.marginCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nm: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.marginCount; i += 1) {
        nv[i] = this.marginVarIds[i];
        nm[i] = this.marginVals[i];
      }
      this.marginVarIds = nv;
      this.marginVals = nm;
      this.marginCap = nc;
    }
    let idx: i32 = this.marginCount;
    this.marginVarIds[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.marginVals[idx] = marginVal;
    this.marginCount = idx + 1;
    return idx;
  }

  export addActiveLimitSlack(slack: f64): i32 {
    if (this.limitCount >= this.limitCap) {
      let nc: i32 = this.limitCap * 2;
      let ns: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.limitCount; i += 1) ns[i] = this.limitSlacks[i];
      this.limitSlacks = ns;
      this.limitCap = nc;
    }
    let idx: i32 = this.limitCount;
    this.limitSlacks[idx] = slack;
    this.limitCount = idx + 1;
    return idx;
  }

  export setDispatchMetrics(kktGap: f64, isOptimal: bool, isRobustFeasible: bool): void {
    this.kktGap = kktGap;
    this.isCertifiedOptimal = isOptimal;
    this.isRobustlyFeasible = isRobustFeasible;
  }

  export setPlantMetrics(isSafe: bool, hasCct: bool, cctSec: f64, hasPassivity: bool, passivityMargin: f64): void {
    this.isCertifiedSafe = isSafe;
    this.hasCct = hasCct;
    this.cctLowerBoundSec = cctSec;
    this.hasPassivity = hasPassivity;
    this.passivityMargin = passivityMargin;
  }

  export computeDigest(): u64 {
    let h: u64 = 14695981039346656037u64;
    h = fnv1aMixU64(h, this.lang as u64);
    h = fnv1aMixF64(h, this.kktGap);
    for (let i: i32 = 0; i < this.inCount; i += 1) {
      h = fnv1aMixF64(h, this.inLo[i]);
      h = fnv1aMixF64(h, this.inHi[i]);
    }
    for (let i: i32 = 0; i < this.outCount; i += 1) {
      h = fnv1aMixF64(h, this.outLo[i]);
      h = fnv1aMixF64(h, this.outHi[i]);
      h = fnv1aMixF64(h, this.outMaxFloatErr[i]);
    }
    this.proofDigest = h as i64;
    return h;
  }

  export inputCount(): i32 { return this.inCount; }
  export outputCount(): i32 { return this.outCount; }
}

function contractFindInputByName(c: ptr<HigherOrderContract>, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < c.inCount; i += 1) {
    let vid: i32 = c.inVarIds[i];
    if (stdSliceEq(stringInternerPtr(c.internerPtr, vid), stringInternerLen(c.internerPtr, vid), ptr, len)) {
      return i;
    }
  }
  return -1;
}

export struct CrossLangContractChecker {
  violCount: i32;
  violCap: i32;
  violCodes: ptr<i32>;
  violVars: ptr<i32>;
  violActual: ptr<f64>;
  lastStatus: CoVerifyStatus;
  lastDigest: i64;
  lastDrift: f64;
  cachePtr: ptr<ProofCache>;

  export create(): ptr<CrossLangContractChecker> {
    let cc: ptr<CrossLangContractChecker> = stdAlloc(sizeof(CrossLangContractChecker) as i32) as ptr<CrossLangContractChecker>;
    let cap: i32 = 64;
    cc.violCount = 0;
    cc.violCap = cap;
    cc.violCodes = stdAlloc(cap * 4) as ptr<i32>;
    cc.violVars = stdAlloc(cap * 4) as ptr<i32>;
    cc.violActual = stdAlloc(cap * 8) as ptr<f64>;
    cc.lastStatus = CoVerifyStatus.CertifiedSafe;
    cc.lastDigest = 0i64;
    cc.lastDrift = 0.0;
    cc.cachePtr = ProofCache.create(32);
    return cc;
  }

  export violationCount(): i32 { return this.violCount; }
  export violationCode(i: i32): ViolationCode {
    if (i < 0 || i >= this.violCount) return ViolationCode.None;
    return this.violCodes[i] as ViolationCode;
  }
  export status(): CoVerifyStatus { return this.lastStatus; }
  export digest(): u64 { return this.lastDigest as u64; }

  export verifyDispatchPhysicsSafety(
    dispatch: ptr<HigherOrderContract>,
    plant: ptr<HigherOrderContract>,
    strictBounds: bool,
    additiveUncertainty: bool,
    maxKktGap: f64,
    minSafetyMargin: f64,
    minCctSec: f64,
    minPassivityMargin: f64,
  ): CoVerifyStatus {
    this.violCount = 0;

    if (!dispatch.isCertifiedOptimal) ccPushViol(this, ViolationCode.DispatchNotOptimal, -1, 0.0);
    if (!dispatch.isRobustlyFeasible) ccPushViol(this, ViolationCode.DispatchNotFeasible, -1, 0.0);
    if (!isFiniteF64(dispatch.kktGap) || dispatch.kktGap < 0.0 || (maxKktGap >= 0.0 && dispatch.kktGap > maxKktGap)) {
      ccPushViol(this, ViolationCode.KktGapExceeded, -1, dispatch.kktGap);
    }
    for (let i: i32 = 0; i < dispatch.limitCount; i += 1) {
      let sl: f64 = dispatch.limitSlacks[i];
      if (!isFiniteF64(sl) || sl < 0.0) ccPushViol(this, ViolationCode.ActiveLimitViolation, i, sl);
    }
    if (!plant.isCertifiedSafe) ccPushViol(this, ViolationCode.PlantNotSafe, -1, 0.0);

    for (let i: i32 = 0; i < dispatch.spCount; i += 1) {
      let vid: i32 = dispatch.spVarIds[i];
      let vPtr: usize = stringInternerPtr(dispatch.internerPtr, vid);
      let vLen: i32 = stringInternerLen(dispatch.internerPtr, vid);
      let sp: f64 = dispatch.spVals[i];
      let uLo: f64 = dispatch.spUncLo[i];
      let uHi: f64 = dispatch.spUncHi[i];
      if (!isFiniteF64(sp) || !isFiniteF64(uLo) || !isFiniteF64(uHi) || uLo > uHi) {
        ccPushViol(this, ViolationCode.StateBoundViolation, vid, sp);
        continue;
      }

      let encl: Interval = Interval.fromPoint(sp);
      if (additiveUncertainty) {
        let spIv: Interval = Interval.fromBounds(addDown(sp, 0.0), addUp(sp, 0.0));
        let uncIv: Interval = Interval.fromBounds(uLo, uHi);
        encl = spIv.add(uncIv);
      } else {
        encl = Interval.fromBounds(fmin(sp, uLo), fmax(sp, uHi));
      }

      let pIdx: i32 = contractFindInputByName(plant, vPtr, vLen);
      if (pIdx < 0) {
        ccPushViol(this, ViolationCode.MissingStateBound, vid, encl.lo);
        continue;
      }
      let bLo: f64 = plant.inLo[pIdx];
      let bHi: f64 = plant.inHi[pIdx];
      if (!isFiniteF64(bLo) || !isFiniteF64(bHi) || bLo > bHi) {
        ccPushViol(this, ViolationCode.StateBoundViolation, vid, bLo);
        continue;
      }

      let violated: bool = (encl.lo <= bLo || encl.hi >= bHi) if strictBounds else (encl.lo < bLo || encl.hi > bHi);
      if (violated) {
        ccPushViol(this, ViolationCode.StateBoundViolation, vid, encl.lo if encl.lo <= bLo else encl.hi);
      }
    }

    for (let i: i32 = 0; i < plant.marginCount; i += 1) {
      let mv: f64 = plant.marginVals[i];
      let failed: bool = !isFiniteF64(mv) || (mv < minSafetyMargin if minSafetyMargin > 0.0 else mv <= 0.0);
      if (failed) ccPushViol(this, ViolationCode.SafetyMarginViolation, plant.marginVarIds[i], mv);
    }

    if (minCctSec > 0.0) {
      if (!plant.hasCct || !isFiniteF64(plant.cctLowerBoundSec) || plant.cctLowerBoundSec < minCctSec) {
        ccPushViol(this, ViolationCode.CctViolation, -1, plant.cctLowerBoundSec);
      }
    } else if (plant.hasCct && (!isFiniteF64(plant.cctLowerBoundSec) || plant.cctLowerBoundSec <= 0.0)) {
      ccPushViol(this, ViolationCode.CctViolation, -1, plant.cctLowerBoundSec);
    }

    if (minPassivityMargin > 0.0) {
      if (!plant.hasPassivity || !isFiniteF64(plant.passivityMargin) || plant.passivityMargin < minPassivityMargin) {
        ccPushViol(this, ViolationCode.PassivityViolation, -1, plant.passivityMargin);
      }
    } else if (plant.hasPassivity && (!isFiniteF64(plant.passivityMargin) || plant.passivityMargin <= 0.0)) {
      ccPushViol(this, ViolationCode.PassivityViolation, -1, plant.passivityMargin);
    }

    let d1: u64 = dispatch.computeDigest();
    let d2: u64 = plant.computeDigest();
    this.lastDigest = fnv1aMixU64(d1, d2) as i64;
    this.lastStatus = CoVerifyStatus.CertifiedSafe if this.violCount == 0 else CoVerifyStatus.Violated;
    return this.lastStatus;
  }

  export verifyExternalRoutineEquivalence(
    contract: ptr<HigherOrderContract>,
    arena: ptr<PolyglotExprArena>,
    refExpr: ExprNodeId,
    tgtExpr: ExprNodeId,
    epsilon: f64,
    maxSubdivs: i32,
  ): CoVerifyStatus {
    this.violCount = 0;
    this.lastDrift = 0.0;
    if (!contract.isCertifiedSafe) {
      ccPushViol(this, ViolationCode.ContractNotSafe, -1, 0.0);
    }
    for (let i: i32 = 0; i < contract.outCount; i += 1) {
      let fe: f64 = contract.outMaxFloatErr[i];
      if (isFiniteF64(fe) && fe > epsilon) {
        ccPushViol(this, ViolationCode.FloatErrorExceedsEpsilon, contract.outVarIds[i], fe);
      }
    }

    let nVars: i32 = contract.inCount;
    let mark: usize = stdArenaMark();
    let loArr: ptr<f64> = stdAlloc((nVars if nVars > 0 else 1) * 8) as ptr<f64>;
    let hiArr: ptr<f64> = stdAlloc((nVars if nVars > 0 else 1) * 8) as ptr<f64>;
    let ptArr: ptr<f64> = stdAlloc((nVars if nVars > 0 else 1) * 8) as ptr<f64>;
    let varMapIds: ptr<i32> = stdAlloc((nVars if nVars > 0 else 1) * 4) as ptr<i32>;

    // Align contract input variable IDs into arena interner
    let maxArenaVid: i32 = 0;
    for (let i: i32 = 0; i < nVars; i += 1) {
      let cVid: i32 = contract.inVarIds[i];
      let aVid: i32 = arena.internVar(stringInternerPtr(contract.internerPtr, cVid), stringInternerLen(contract.internerPtr, cVid));
      varMapIds[i] = aVid;
      if (aVid + 1 > maxArenaVid) maxArenaVid = aVid + 1;
    }
    let dimV: i32 = maxArenaVid if maxArenaVid > 0 else 1;
    let dLo: ptr<f64> = stdAlloc(dimV * 8) as ptr<f64>;
    let dHi: ptr<f64> = stdAlloc(dimV * 8) as ptr<f64>;
    let dPt: ptr<f64> = stdAlloc(dimV * 8) as ptr<f64>;
    for (let i: i32 = 0; i < dimV; i += 1) {
      dLo[i] = -1000.0;
      dHi[i] = 1000.0;
      dPt[i] = 0.0;
    }
    for (let i: i32 = 0; i < nVars; i += 1) {
      let aVid: i32 = varMapIds[i];
      dLo[aVid] = contract.inLo[i];
      dHi[aVid] = contract.inHi[i];
      loArr[i] = contract.inLo[i];
      hiArr[i] = contract.inHi[i];
    }

    // Check relational bounds for interval consistency
    for (let i: i32 = 0; i < contract.relCount; i += 1) {
      let rEid: ExprNodeId = contract.relExprIds[i] as ExprNodeId;
      let op: ContractRelOp = contract.relOps[i] as ContractRelOp;
      let rhs: f64 = contract.relRhs[i];
      let iv: Interval = arena.evalInterval(rEid, dLo, dHi, dimV);
      let bad: bool = false;
      switch (op) {
        RelLe => { bad = iv.lo > rhs; },
        RelGe => { bad = iv.hi < rhs; },
        RelEq => { bad = iv.hi < rhs || iv.lo > rhs; },
        _ => { bad = false; }
      }
      if (bad) ccPushViol(this, ViolationCode.RelationalBoundInconsistent, i, iv.lo);
    }

    // Branch-and-bound equivalence verification
    let driftOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
    driftOut[0] = 0.0;
    let drBuf: ptr<Interval> = stdAlloc(sizeof(Interval) as i32) as ptr<Interval>;
    let dtBuf: ptr<Interval> = stdAlloc(sizeof(Interval) as i32) as ptr<Interval>;
    let eqStat: CoVerifyStatus = verifyKernelEquivRec(arena, refExpr, tgtExpr, varMapIds, nVars, dLo, dHi, dPt, dimV, epsilon, 0, maxSubdivs if maxSubdivs > 0 else 64, driftOut, drBuf, dtBuf);
    this.lastDrift = driftOut[0];
    if (eqStat == CoVerifyStatus.RelationalDrift) {
      ccPushViol(this, ViolationCode.RelationalDrift, -1, this.lastDrift);
    }

    stdArenaReset(mark);
    this.lastDigest = contract.computeDigest() as i64;
    if (this.violCount > 0) {
      let hasDrift: bool = false;
      for (let i: i32 = 0; i < this.violCount; i += 1) {
        if (this.violCodes[i] == (ViolationCode.RelationalDrift as i32) || this.violCodes[i] == (ViolationCode.FloatErrorExceedsEpsilon as i32)) {
          hasDrift = true;
          break;
        }
      }
      this.lastStatus = CoVerifyStatus.RelationalDrift if hasDrift else CoVerifyStatus.Violated;
    } else {
      this.lastStatus = eqStat;
    }
    return this.lastStatus;
  }
}

function ccPushViol(cc: ptr<CrossLangContractChecker>, code: ViolationCode, varId: i32, actual: f64): void {
  if (cc.violCount >= cc.violCap) {
    let nc: i32 = cc.violCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nVa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAc: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    for (let i: i32 = 0; i < cc.violCount; i += 1) {
      nCo[i] = cc.violCodes[i];
      nVa[i] = cc.violVars[i];
      nAc[i] = cc.violActual[i];
    }
    cc.violCodes = nCo;
    cc.violVars = nVa;
    cc.violActual = nAc;
    cc.violCap = nc;
  }
  let idx: i32 = cc.violCount;
  cc.violCodes[idx] = code as i32;
  cc.violVars[idx] = varId;
  cc.violActual[idx] = actual;
  cc.violCount = idx + 1;
}

@no_gc
function verifyKernelEquivRec(
  arena: ptr<PolyglotExprArena>,
  refExpr: ExprNodeId,
  tgtExpr: ExprNodeId,
  varIds: ptr<i32>,
  nVars: i32,
  dLo: ptr<f64>,
  dHi: ptr<f64>,
  dPt: ptr<f64>,
  dimV: i32,
  epsilon: f64,
  depth: i32,
  maxDepth: i32,
  driftOut: ptr<f64>,
  drBuf: ptr<Interval>,
  dtBuf: ptr<Interval>,
): CoVerifyStatus {
  // Check midpoint & corners
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vid: i32 = varIds[i];
    dPt[vid] = 0.5 * (dLo[vid] + dHi[vid]);
  }
  let rMid: f64 = arena.evalPoint(refExpr, dPt, dimV);
  let tMid: f64 = arena.evalPoint(tgtExpr, dPt, dimV);
  let diffMid: f64 = fabs(rMid - tMid);
  if (isFiniteF64(diffMid) && diffMid > epsilon) {
    driftOut[0] = diffMid;
    return CoVerifyStatus.RelationalDrift;
  }

  let rIv: Interval = arena.evalInterval(refExpr, dLo, dHi, dimV);
  let tIv: Interval = arena.evalInterval(tgtExpr, dLo, dHi, dimV);
  let diffIv: Interval = rIv.sub(tIv);

  // Mean-Value / Centered-Form tightening via forward interval AD to eliminate dependency blowup
  let centeredIv: Interval = Interval.fromPoint(rMid - tMid);
  let centeredOk: bool = true;
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vid: i32 = varIds[i];
    peaEvalIntervalDeriv(arena, refExpr as i32, vid, dLo, dHi, dimV, drBuf);
    peaEvalIntervalDeriv(arena, tgtExpr as i32, vid, dLo, dHi, dimV, dtBuf);
    let dSlope: Interval = drBuf[0].sub(dtBuf[0]);
    if (!dSlope.isFinite()) {
      centeredOk = false;
      break;
    }
    let dx: Interval = Interval.fromBounds(dLo[vid], dHi[vid]).sub(Interval.fromPoint(dPt[vid]));
    centeredIv = centeredIv.add(dSlope.mul(dx));
  }
  if (centeredOk) {
    diffIv = diffIv.intersect(centeredIv);
  }
  let absDiffIv: Interval = diffIv.abs();
  if (absDiffIv.hi <= epsilon) {
    return CoVerifyStatus.CertifiedSafe;
  }
  if (absDiffIv.lo > epsilon) {
    driftOut[0] = absDiffIv.lo;
    return CoVerifyStatus.RelationalDrift;
  }
  if (depth >= 8 || depth >= maxDepth || nVars <= 0) {
    // Check endpoints
    for (let i: i32 = 0; i < nVars; i += 1) {
      let vid: i32 = varIds[i];
      dPt[vid] = dLo[vid];
      let dL: f64 = fabs(arena.evalPoint(refExpr, dPt, dimV) - arena.evalPoint(tgtExpr, dPt, dimV));
      if (dL > epsilon) { driftOut[0] = dL; return CoVerifyStatus.RelationalDrift; }
      dPt[vid] = dHi[vid];
      let dH: f64 = fabs(arena.evalPoint(refExpr, dPt, dimV) - arena.evalPoint(tgtExpr, dPt, dimV));
      if (dH > epsilon) { driftOut[0] = dH; return CoVerifyStatus.RelationalDrift; }
      dPt[vid] = 0.5 * (dLo[vid] + dHi[vid]);
    }
    return CoVerifyStatus.Unknown;
  }

  // Split widest variable box
  let bestIdx: i32 = 0;
  let bestW: f64 = -1.0;
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vid: i32 = varIds[i];
    let w: f64 = dHi[vid] - dLo[vid];
    if (w > bestW) { bestW = w; bestIdx = i; }
  }
  if (bestW <= 1e-12) return CoVerifyStatus.Unknown;
  let splitVid: i32 = varIds[bestIdx];
  let origLo: f64 = dLo[splitVid];
  let origHi: f64 = dHi[splitVid];
  let mid: f64 = 0.5 * (origLo + origHi);

  dHi[splitVid] = mid;
  let s1: CoVerifyStatus = verifyKernelEquivRec(arena, refExpr, tgtExpr, varIds, nVars, dLo, dHi, dPt, dimV, epsilon, depth + 1, maxDepth, driftOut, drBuf, dtBuf);
  dHi[splitVid] = origHi;
  if (s1 == CoVerifyStatus.RelationalDrift) return s1;

  dLo[splitVid] = mid;
  let s2: CoVerifyStatus = verifyKernelEquivRec(arena, refExpr, tgtExpr, varIds, nVars, dLo, dHi, dPt, dimV, epsilon, depth + 1, maxDepth, driftOut, drBuf, dtBuf);
  dLo[splitVid] = origLo;
  if (s2 == CoVerifyStatus.RelationalDrift) return s2;
  if (s1 == CoVerifyStatus.Unknown || s2 == CoVerifyStatus.Unknown) return CoVerifyStatus.Unknown;
  return CoVerifyStatus.CertifiedSafe;
}

// ============================================================================
// 4. PolyglotHigherVerifier (polyglot_higher_verifier.ts)
// ============================================================================

export struct DimensionVec {
  e0: f64; // L (m)
  e1: f64; // M (kg)
  e2: f64; // T (s)
  e3: f64; // I (A)
  e4: f64; // Theta (K)
  e5: f64; // N (mol)
  e6: f64; // J (cd)

  export dimensionless(): DimensionVec {
    return DimensionVec { e0: 0.0, e1: 0.0, e2: 0.0, e3: 0.0, e4: 0.0, e5: 0.0, e6: 0.0 };
  }

  export make(l: f64, m: f64, t: f64, i: f64, th: f64, n: f64, j: f64): DimensionVec {
    return DimensionVec { e0: l, e1: m, e2: t, e3: i, e4: th, e5: n, e6: j };
  }

  export equals(other: DimensionVec): bool {
    return fabs(this.e0 - other.e0) < 1e-12 &&
      fabs(this.e1 - other.e1) < 1e-12 &&
      fabs(this.e2 - other.e2) < 1e-12 &&
      fabs(this.e3 - other.e3) < 1e-12 &&
      fabs(this.e4 - other.e4) < 1e-12 &&
      fabs(this.e5 - other.e5) < 1e-12 &&
      fabs(this.e6 - other.e6) < 1e-12;
  }

  export mul(other: DimensionVec): DimensionVec {
    return DimensionVec.make(
      this.e0 + other.e0, this.e1 + other.e1, this.e2 + other.e2,
      this.e3 + other.e3, this.e4 + other.e4, this.e5 + other.e5, this.e6 + other.e6
    );
  }

  export div(other: DimensionVec): DimensionVec {
    return DimensionVec.make(
      this.e0 - other.e0, this.e1 - other.e1, this.e2 - other.e2,
      this.e3 - other.e3, this.e4 - other.e4, this.e5 - other.e5, this.e6 - other.e6
    );
  }

  export scale(f: f64): DimensionVec {
    return DimensionVec.make(
      this.e0 * f, this.e1 * f, this.e2 * f,
      this.e3 * f, this.e4 * f, this.e5 * f, this.e6 * f
    );
  }
}

@no_gc
function lookupAtomicDimension(p: usize, len: i32, outOk: ptr<u8>): DimensionVec {
  outOk[0] = 1;
  if (stdSliceEq(p, len, "1" as usize, 1) || stdSliceEq(p, len, "rad" as usize, 3)) return DimensionVec.dimensionless();
  if (stdSliceEq(p, len, "m" as usize, 1) || stdSliceEq(p, len, "mm" as usize, 2) || stdSliceEq(p, len, "cm" as usize, 2) || stdSliceEq(p, len, "km" as usize, 2)) return DimensionVec.make(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "kg" as usize, 2) || stdSliceEq(p, len, "g" as usize, 1) || stdSliceEq(p, len, "mg" as usize, 2)) return DimensionVec.make(0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "s" as usize, 1) || stdSliceEq(p, len, "ms" as usize, 2) || stdSliceEq(p, len, "min" as usize, 3) || stdSliceEq(p, len, "h" as usize, 1)) return DimensionVec.make(0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "A" as usize, 1) || stdSliceEq(p, len, "mA" as usize, 2)) return DimensionVec.make(0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "K" as usize, 1) || stdSliceEq(p, len, "degC" as usize, 4)) return DimensionVec.make(0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "mol" as usize, 3)) return DimensionVec.make(0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0);
  if (stdSliceEq(p, len, "cd" as usize, 2)) return DimensionVec.make(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0);
  if (stdSliceEq(p, len, "Hz" as usize, 2) || stdSliceEq(p, len, "kHz" as usize, 3) || stdSliceEq(p, len, "MHz" as usize, 3)) return DimensionVec.make(0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "N" as usize, 1) || stdSliceEq(p, len, "kN" as usize, 2)) return DimensionVec.make(1.0, 1.0, -2.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "Pa" as usize, 2) || stdSliceEq(p, len, "kPa" as usize, 3) || stdSliceEq(p, len, "MPa" as usize, 3) || stdSliceEq(p, len, "bar" as usize, 3)) return DimensionVec.make(-1.0, 1.0, -2.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "J" as usize, 1) || stdSliceEq(p, len, "kJ" as usize, 2) || stdSliceEq(p, len, "MJ" as usize, 2)) return DimensionVec.make(2.0, 1.0, -2.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "W" as usize, 1) || stdSliceEq(p, len, "kW" as usize, 2) || stdSliceEq(p, len, "MW" as usize, 2)) return DimensionVec.make(2.0, 1.0, -3.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "V" as usize, 1) || stdSliceEq(p, len, "kV" as usize, 2) || stdSliceEq(p, len, "mV" as usize, 2)) return DimensionVec.make(2.0, 1.0, -3.0, -1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "Ohm" as usize, 3) || stdSliceEq(p, len, "ohm" as usize, 3)) return DimensionVec.make(2.0, 1.0, -3.0, -2.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "F" as usize, 1)) return DimensionVec.make(-2.0, -1.0, 4.0, 2.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "H" as usize, 1)) return DimensionVec.make(2.0, 1.0, -2.0, -2.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "C" as usize, 1)) return DimensionVec.make(0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "T" as usize, 1)) return DimensionVec.make(0.0, 1.0, -2.0, -1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "Wb" as usize, 2)) return DimensionVec.make(2.0, 1.0, -2.0, -1.0, 0.0, 0.0, 0.0);
  outOk[0] = 0;
  return DimensionVec.dimensionless();
}

export struct PolyglotHigherVerifier {
  exprArena: ptr<PolyglotExprArena>;
  checker: ptr<CrossLangContractChecker>;
  pool: ptr<ScratchPool>;

  // Variable dimensions SoA
  varDimSet: ptr<u8>;
  varDims: ptr<DimensionVec>;
  varDimCap: i32;

  // Dimensional mismatch diagnostics SoA
  mismatchCountVal: i32;
  mismatchCap: i32;
  mismatchCodes: ptr<i32>;
  mismatchLines: ptr<i32>;

  lastEqStatus: CoVerifyStatus;
  lastClosedLoopSafe: bool;
  lastDigest: i64;

  export create(pool: ptr<ScratchPool>): ptr<PolyglotHigherVerifier> {
    let v: ptr<PolyglotHigherVerifier> = stdAlloc(sizeof(PolyglotHigherVerifier) as i32) as ptr<PolyglotHigherVerifier>;
    v.exprArena = PolyglotExprArena.create(128);
    v.checker = CrossLangContractChecker.create();
    v.pool = pool if (pool as usize) != 0 else scratchPoolNew(4096);

    let dCap: i32 = 128;
    v.varDimCap = dCap;
    v.varDimSet = stdAlloc(dCap) as ptr<u8>;
    v.varDims = stdAlloc(dCap * (sizeof(DimensionVec) as i32)) as ptr<DimensionVec>;
    for (let i: i32 = 0; i < dCap; i += 1) v.varDimSet[i] = 0;

    v.mismatchCountVal = 0;
    v.mismatchCap = 64;
    v.mismatchCodes = stdAlloc(64 * 4) as ptr<i32>;
    v.mismatchLines = stdAlloc(64 * 4) as ptr<i32>;
    v.lastEqStatus = CoVerifyStatus.CertifiedSafe;
    v.lastClosedLoopSafe = true;
    v.lastDigest = 0i64;
    return v;
  }

  export parseUnitDimension(unitPtr: usize, unitLen: i32, outOk: ptr<u8>): DimensionVec {
    if (unitPtr == 0 || unitLen <= 0) {
      outOk[0] = 1;
      return DimensionVec.dimensionless();
    }
    let direct: DimensionVec = lookupAtomicDimension(unitPtr, unitLen, outOk);
    if (outOk[0] != 0) return direct;
    let eid: ExprNodeId = this.exprArena.parseExpr(unitPtr, unitLen);
    if ((eid as i32) < 0) {
      outOk[0] = 0;
      return DimensionVec.dimensionless();
    }
    return phvEvalUnitAst(this, eid as i32, outOk);
  }

  export setVarDimension(namePtr: usize, nameLen: i32, dim: DimensionVec): i32 {
    let vid: i32 = this.exprArena.internVar(namePtr, nameLen);
    phvEnsureDimCap(this, vid + 1);
    this.varDimSet[vid] = 1;
    this.varDims[vid] = dim;
    return vid;
  }

  export setVarUnitStr(namePtr: usize, nameLen: i32, unitPtr: usize, unitLen: i32): bool {
    let okPtr: ptr<u8> = stdAlloc(4) as ptr<u8>;
    let dim: DimensionVec = this.parseUnitDimension(unitPtr, unitLen, okPtr);
    if (okPtr[0] == 0) {
      phvPushMismatch(this, ViolationCode.DimUnknownUnit, 0);
      return false;
    }
    this.setVarDimension(namePtr, nameLen, dim);
    return true;
  }

  export verifyDimensionalEquation(targetPtr: usize, targetLen: i32, exprPtr: usize, exprLen: i32, line: i32): bool {
    let eid: ExprNodeId = this.exprArena.parseExpr(exprPtr, exprLen);
    if ((eid as i32) < 0) {
      phvPushMismatch(this, ViolationCode.DimParseError, line);
      return false;
    }
    let okPtr: ptr<u8> = stdAlloc(4) as ptr<u8>;
    let rhsDim: DimensionVec = phvInferExprDim(this, eid as i32, line, okPtr);
    if (okPtr[0] == 0) return false;

    let tid: i32 = this.exprArena.internVar(targetPtr, targetLen);
    phvEnsureDimCap(this, tid + 1);
    if (this.varDimSet[tid] != 0) {
      if (!this.varDims[tid].equals(rhsDim)) {
        phvPushMismatch(this, ViolationCode.DimMismatch, line);
        return false;
      }
    } else {
      this.varDimSet[tid] = 1;
      this.varDims[tid] = rhsDim;
    }
    return true;
  }

  export verifyKernelEquivalence(
    refExpr: ExprNodeId,
    tgtExpr: ExprNodeId,
    varIds: ptr<i32>,
    loArr: ptr<f64>,
    hiArr: ptr<f64>,
    nVars: i32,
    epsilon: f64,
    maxSubdivs: i32,
  ): CoVerifyStatus {
    let maxVid: i32 = 0;
    for (let i: i32 = 0; i < nVars; i += 1) {
      if (varIds[i] + 1 > maxVid) maxVid = varIds[i] + 1;
    }
    let dimV: i32 = maxVid if maxVid > 0 else 1;
    let stat: CoVerifyStatus = CoVerifyStatus.Unknown;
    with (scratchScope(this.pool)) {
      let dLo: ptr<f64> = this.pool.allocF64(dimV);
      let dHi: ptr<f64> = this.pool.allocF64(dimV);
      let dPt: ptr<f64> = this.pool.allocF64(dimV);
      let driftOut: ptr<f64> = this.pool.allocF64(1);
      driftOut[0] = 0.0;
      let drBuf: ptr<Interval> = this.pool.allocBytes(sizeof(Interval) as i32) as ptr<Interval>;
      let dtBuf: ptr<Interval> = this.pool.allocBytes(sizeof(Interval) as i32) as ptr<Interval>;
      for (let i: i32 = 0; i < dimV; i += 1) { dLo[i] = -1000.0; dHi[i] = 1000.0; dPt[i] = 0.0; }
      for (let i: i32 = 0; i < nVars; i += 1) {
        let vid: i32 = varIds[i];
        dLo[vid] = loArr[i];
        dHi[vid] = hiArr[i];
      }
      stat = verifyKernelEquivRec(this.exprArena, refExpr, tgtExpr, varIds, nVars, dLo, dHi, dPt, dimV, epsilon, 0, maxSubdivs if maxSubdivs > 0 else 64, driftOut, drBuf, dtBuf);
    }
    this.lastEqStatus = stat;
    return stat;
  }

  // Verifies discrete-time closed-loop linear/affine controller+plant invariant: x_{k+1} = A x_k + b in [safeLo, safeHi]
  export verifyClosedLoopSafety(
    nStates: i32,
    initLo: ptr<f64>,
    initHi: ptr<f64>,
    aMat: ptr<f64>,
    bVec: ptr<f64>,
    safeLo: ptr<f64>,
    safeHi: ptr<f64>,
    maxSteps: i32,
  ): bool {
    let safe: bool = true;
    let h: u64 = 14695981039346656037u64;
    with (scratchScope(this.pool)) {
      let curLo: ptr<f64> = this.pool.allocF64(nStates);
      let curHi: ptr<f64> = this.pool.allocF64(nStates);
      let nextLo: ptr<f64> = this.pool.allocF64(nStates);
      let nextHi: ptr<f64> = this.pool.allocF64(nStates);
      for (let i: i32 = 0; i < nStates; i += 1) {
        curLo[i] = initLo[i];
        curHi[i] = initHi[i];
        if (curLo[i] < safeLo[i] || curHi[i] > safeHi[i]) safe = false;
      }
      for (let step: i32 = 0; step < maxSteps && safe; step += 1) {
        for (let i: i32 = 0; i < nStates; i += 1) {
          let acc: Interval = Interval.fromPoint(bVec[i]);
          for (let j: i32 = 0; j < nStates; j += 1) {
            let aij: f64 = aMat[i * nStates + j];
            let xIv: Interval = Interval.fromBounds(curLo[j], curHi[j]);
            let term: Interval = Interval.fromPoint(aij).mul(xIv);
            acc = acc.add(term);
          }
          nextLo[i] = acc.lo;
          nextHi[i] = acc.hi;
          if (acc.lo < safeLo[i] || acc.hi > safeHi[i]) safe = false;
        }
        // Check inductive fixpoint (next subset of cur)
        let contained: bool = true;
        for (let i: i32 = 0; i < nStates; i += 1) {
          if (nextLo[i] < curLo[i] || nextHi[i] > curHi[i]) contained = false;
          curLo[i] = nextLo[i];
          curHi[i] = nextHi[i];
          h = fnv1aMixF64(h, curLo[i]);
          h = fnv1aMixF64(h, curHi[i]);
        }
        if (contained && safe) break;
      }
    }
    this.lastClosedLoopSafe = safe;
    this.lastDigest = h as i64;
    return safe;
  }

  export mismatchCount(): i32 { return this.mismatchCountVal; }
  export arena(): ptr<PolyglotExprArena> { return this.exprArena; }
  export contractChecker(): ptr<CrossLangContractChecker> { return this.checker; }
}

function phvEnsureDimCap(v: ptr<PolyglotHigherVerifier>, needed: i32): void {
  if (needed <= v.varDimCap) return;
  let nc: i32 = v.varDimCap;
  while (nc < needed) nc = nc * 2;
  let ns: ptr<u8> = stdAlloc(nc) as ptr<u8>;
  let nd: ptr<DimensionVec> = stdAlloc(nc * (sizeof(DimensionVec) as i32)) as ptr<DimensionVec>;
  for (let i: i32 = 0; i < v.varDimCap; i += 1) { ns[i] = v.varDimSet[i]; nd[i] = v.varDims[i]; }
  for (let i: i32 = v.varDimCap; i < nc; i += 1) ns[i] = 0;
  v.varDimSet = ns;
  v.varDims = nd;
  v.varDimCap = nc;
}

function phvPushMismatch(v: ptr<PolyglotHigherVerifier>, code: ViolationCode, line: i32): void {
  if (v.mismatchCountVal >= v.mismatchCap) {
    let nc: i32 = v.mismatchCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nLn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < v.mismatchCountVal; i += 1) { nCo[i] = v.mismatchCodes[i]; nLn[i] = v.mismatchLines[i]; }
    v.mismatchCodes = nCo;
    v.mismatchLines = nLn;
    v.mismatchCap = nc;
  }
  let idx: i32 = v.mismatchCountVal;
  v.mismatchCodes[idx] = code as i32;
  v.mismatchLines[idx] = line;
  v.mismatchCountVal = idx + 1;
}

function phvEvalUnitAst(v: ptr<PolyglotHigherVerifier>, nodeIdx: i32, outOk: ptr<u8>): DimensionVec {
  let a: ptr<PolyglotExprArena> = v.exprArena;
  if (nodeIdx < 0 || nodeIdx >= a.nodeCount) { outOk[0] = 0; return DimensionVec.dimensionless(); }
  let k: PolyExprKind = a.kinds[nodeIdx] as PolyExprKind;
  if (k == PolyExprKind.Const) {
    if (a.constVals[nodeIdx] == 1.0) { outOk[0] = 1; return DimensionVec.dimensionless(); }
    outOk[0] = 0; return DimensionVec.dimensionless();
  }
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[nodeIdx];
    return lookupAtomicDimension(stringInternerPtr(a.internerPtr, vid), stringInternerLen(a.internerPtr, vid), outOk);
  }
  if (k == PolyExprKind.Mul) {
    let l: DimensionVec = phvEvalUnitAst(v, a.lefts[nodeIdx], outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvEvalUnitAst(v, a.rights[nodeIdx], outOk);
    return l.mul(r);
  }
  if (k == PolyExprKind.Div) {
    let l: DimensionVec = phvEvalUnitAst(v, a.lefts[nodeIdx], outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvEvalUnitAst(v, a.rights[nodeIdx], outOk);
    return l.div(r);
  }
  if (k == PolyExprKind.Pow) {
    let b: DimensionVec = phvEvalUnitAst(v, a.lefts[nodeIdx], outOk);
    if (outOk[0] == 0) return b;
    let rIdx: i32 = a.rights[nodeIdx];
    let expOk: bool = false;
    let expVal: f64 = 0.0;
    if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Const as i32)) {
      expVal = a.constVals[rIdx]; expOk = true;
    } else if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Neg as i32)) {
      let inner: i32 = a.lefts[rIdx];
      if (inner >= 0 && a.kinds[inner] == (PolyExprKind.Const as i32)) {
        expVal = -a.constVals[inner]; expOk = true;
      }
    }
    if (!expOk) { outOk[0] = 0; return DimensionVec.dimensionless(); }
    return b.scale(expVal);
  }
  outOk[0] = 0;
  return DimensionVec.dimensionless();
}

function phvInferExprDim(v: ptr<PolyglotHigherVerifier>, nodeIdx: i32, line: i32, outOk: ptr<u8>): DimensionVec {
  let a: ptr<PolyglotExprArena> = v.exprArena;
  outOk[0] = 1;
  if (nodeIdx < 0 || nodeIdx >= a.nodeCount) { outOk[0] = 0; return DimensionVec.dimensionless(); }
  let k: PolyExprKind = a.kinds[nodeIdx] as PolyExprKind;
  if (k == PolyExprKind.Const) { return DimensionVec.dimensionless(); }
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[nodeIdx];
    if (vid >= 0 && vid < v.varDimCap && v.varDimSet[vid] != 0) return v.varDims[vid];
    let atom: DimensionVec = lookupAtomicDimension(stringInternerPtr(a.internerPtr, vid), stringInternerLen(a.internerPtr, vid), outOk);
    if (outOk[0] != 0) return atom;
    phvPushMismatch(v, ViolationCode.DimUnknownUnit, line);
    return DimensionVec.dimensionless();
  }
  if (k == PolyExprKind.Neg) { return phvInferExprDim(v, a.lefts[nodeIdx], line, outOk); }
  if (k == PolyExprKind.Add || k == PolyExprKind.Sub) {
    let l: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvInferExprDim(v, a.rights[nodeIdx], line, outOk);
    if (outOk[0] == 0) return r;
    if (!l.equals(r)) {
      phvPushMismatch(v, ViolationCode.DimMismatch, line);
      outOk[0] = 0;
    }
    return l;
  }
  if (k == PolyExprKind.Mul) {
    let l: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvInferExprDim(v, a.rights[nodeIdx], line, outOk);
    return l.mul(r);
  }
  if (k == PolyExprKind.Div) {
    let l: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvInferExprDim(v, a.rights[nodeIdx], line, outOk);
    return l.div(r);
  }
  if (k == PolyExprKind.Sqr) {
    let c: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    return c.scale(2.0);
  }
  if (k == PolyExprKind.Sqrt) {
    let c: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    return c.scale(0.5);
  }
  if (k == PolyExprKind.Sin || k == PolyExprKind.Cos) {
    let c: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] != 0 && !c.equals(DimensionVec.dimensionless())) {
      phvPushMismatch(v, ViolationCode.DimMismatch, line);
      outOk[0] = 0;
    }
    return DimensionVec.dimensionless();
  }
  if (k == PolyExprKind.Pow) {
    let base: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return base;
    let rIdx: i32 = a.rights[nodeIdx];
    if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Const as i32)) {
      return base.scale(a.constVals[rIdx]);
    }
    let expD: DimensionVec = phvInferExprDim(v, rIdx, line, outOk);
    if (outOk[0] != 0 && (!expD.equals(DimensionVec.dimensionless()) || !base.equals(DimensionVec.dimensionless()))) {
      phvPushMismatch(v, ViolationCode.DimMismatch, line);
      outOk[0] = 0;
    }
    return DimensionVec.dimensionless();
  }
  outOk[0] = 0;
  return DimensionVec.dimensionless();
}

