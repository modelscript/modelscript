// SPDX-License-Identifier: AGPL-3.0-or-later
// WitnessRefiner, FunctionSummaryRegistry, TracePartitionedBox, & BindCAbiVerifier (re-exported by std/verify/audit/polyglot-contracts.ms).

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
export * from "./contracts-checker";

// ============================================================================
// 5. WitnessRefiner, FunctionSummaryRegistry & TracePartitionedBox (witness_refiner.ts)
// ============================================================================

export enum CheckVerdict {
  ProvenSafe = 0,
  PotentialBug = 1,
  DefiniteBug = 2,
}

export enum FfiViolCode {
  FfiIntervalViolation = 0,
  FfiNullViolation = 1,
  FfiArraySizeViolation = 2,
  FfiIndexBaseHazard = 3,
}

export struct WitnessRefiner {
  internerPtr: usize;

  // Function Summaries SoA
  sumCount: i32;
  sumCap: i32;
  sumNameIds: ptr<i32>;
  sumLangs: ptr<i32>;
  sumIndexBases: ptr<i32>; // -1 unspecified, 0 or 1
  sumParamStart: ptr<i32>;
  sumParamCount: ptr<i32>;

  // Summary Parameters SoA
  paramCount: i32;
  paramCap: i32;
  paramNameIds: ptr<i32>;
  paramHasInterval: ptr<u8>;
  paramLo: ptr<f64>;
  paramHi: ptr<f64>;
  paramReqNonNull: ptr<u8>;
  paramMinArraySize: ptr<i32>;

  // FFI Violations SoA
  violCountVal: i32;
  violCap: i32;
  violCodes: ptr<i32>;
  violParamIndices: ptr<i32>;

  // Last witness values from SMT refinement
  lastWitnessCount: i32;
  lastWitnessVals: ptr<f64>;
  delta: f64;
  maxSubdivs: i32;

  export create(delta: f64, maxSubdivs: i32): ptr<WitnessRefiner> {
    let w: ptr<WitnessRefiner> = stdAlloc(sizeof(WitnessRefiner) as i32) as ptr<WitnessRefiner>;
    w.internerPtr = stringInternerNew(0, 64, 2048);
    w.sumCount = 0;
    w.sumCap = 32;
    w.sumNameIds = stdAlloc(32 * 4) as ptr<i32>;
    w.sumLangs = stdAlloc(32 * 4) as ptr<i32>;
    w.sumIndexBases = stdAlloc(32 * 4) as ptr<i32>;
    w.sumParamStart = stdAlloc(32 * 4) as ptr<i32>;
    w.sumParamCount = stdAlloc(32 * 4) as ptr<i32>;

    w.paramCount = 0;
    w.paramCap = 128;
    w.paramNameIds = stdAlloc(128 * 4) as ptr<i32>;
    w.paramHasInterval = stdAlloc(128) as ptr<u8>;
    w.paramLo = stdAlloc(128 * 8) as ptr<f64>;
    w.paramHi = stdAlloc(128 * 8) as ptr<f64>;
    w.paramReqNonNull = stdAlloc(128) as ptr<u8>;
    w.paramMinArraySize = stdAlloc(128 * 4) as ptr<i32>;

    w.violCountVal = 0;
    w.violCap = 64;
    w.violCodes = stdAlloc(64 * 4) as ptr<i32>;
    w.violParamIndices = stdAlloc(64 * 4) as ptr<i32>;

    w.lastWitnessCount = 0;
    w.lastWitnessVals = stdAlloc(64 * 8) as ptr<f64>;
    w.delta = delta if delta > 0.0 else 1e-4;
    w.maxSubdivs = maxSubdivs if maxSubdivs > 0 else 64;
    return w;
  }

  export refinePotentialBug(
    initialVerdict: CheckVerdict,
    nVars: i32,
    boxLo: ptr<f64>,
    boxHi: ptr<f64>,
    nConstraints: i32,
    errVarIds: ptr<i32>,
    errOps: ptr<i32>,
    errRhs: ptr<f64>,
  ): CheckVerdict {
    if (initialVerdict != CheckVerdict.PotentialBug) return initialVerdict;
    if (nConstraints <= 0 || nVars <= 0) return initialVerdict;

    let mark: usize = stdArenaMark();
    let curLo: ptr<f64> = stdAlloc(nVars * 8) as ptr<f64>;
    let curHi: ptr<f64> = stdAlloc(nVars * 8) as ptr<f64>;
    let loStrict: ptr<u8> = stdAlloc(nVars) as ptr<u8>;
    let hiStrict: ptr<u8> = stdAlloc(nVars) as ptr<u8>;
    for (let v: i32 = 0; v < nVars; v += 1) {
      curLo[v] = boxLo[v];
      curHi[v] = boxHi[v];
      loStrict[v] = 0;
      hiStrict[v] = 0;
    }

    let unsupported: bool = false;
    for (let c: i32 = 0; c < nConstraints; c += 1) {
      let vi: i32 = errVarIds[c];
      if (vi < 0 || vi >= nVars) { unsupported = true; break; }
      let rop: RelOp = errOps[c] as RelOp;
      let rhs: f64 = errRhs[c];
      if (rop == RelOp.Le) {
        if (rhs < curHi[vi]) { curHi[vi] = rhs; hiStrict[vi] = 0; }
      } else if (rop == RelOp.Lt) {
        if (rhs < curHi[vi] || (rhs == curHi[vi] && hiStrict[vi] == 0)) { curHi[vi] = rhs; hiStrict[vi] = 1; }
      } else if (rop == RelOp.Ge) {
        if (rhs > curLo[vi]) { curLo[vi] = rhs; loStrict[vi] = 0; }
      } else if (rop == RelOp.Gt) {
        if (rhs > curLo[vi] || (rhs == curLo[vi] && loStrict[vi] == 0)) { curLo[vi] = rhs; loStrict[vi] = 1; }
      } else if (rop == RelOp.Eq) {
        if (rhs > curLo[vi]) { curLo[vi] = rhs; loStrict[vi] = 0; }
        if (rhs < curHi[vi]) { curHi[vi] = rhs; hiStrict[vi] = 0; }
      } else {
        unsupported = true;
        break;
      }
    }

    let outVerdict: CheckVerdict = CheckVerdict.PotentialBug;
    if (!unsupported) {
      let unsat: bool = false;
      for (let v: i32 = 0; v < nVars; v += 1) {
        if (curLo[v] > curHi[v]) { unsat = true; break; }
        if (curLo[v] == curHi[v] && (loStrict[v] != 0 || hiStrict[v] != 0)) { unsat = true; break; }
      }
      if (unsat) {
        outVerdict = CheckVerdict.ProvenSafe;
      } else {
        let lra: ptr<LraSimplex> = LraSimplex.create(nVars + 8);
        let lraVars: ptr<LraVarId> = stdAlloc(nVars * 4) as ptr<LraVarId>;
        for (let v: i32 = 0; v < nVars; v += 1) {
          let lv: LraVarId = lra.newVar();
          lraVars[v] = lv;
          lra.assertVarRange(lv, curLo[v], curHi[v], loStrict[v] != 0, hiStrict[v] != 0, (v + 1) as LraLitId);
        }
        let st: LraStatus = lra.checkSat(64);
        if (st == LraStatus.Unsat) {
          outVerdict = CheckVerdict.ProvenSafe;
        } else if (st == LraStatus.Sat) {
          outVerdict = CheckVerdict.DefiniteBug;
          let wc: i32 = nVars if nVars < 64 else 64;
          this.lastWitnessCount = wc;
          for (let v: i32 = 0; v < wc; v += 1) {
            let wv: f64 = lra.getValue(lraVars[v]);
            if (wv < curLo[v] || wv > curHi[v]) wv = 0.5 * (curLo[v] + curHi[v]);
            this.lastWitnessVals[v] = wv;
          }
        }
      }
    }
    stdArenaReset(mark);
    return outVerdict;
  }

  export registerSummary(namePtr: usize, nameLen: i32, lang: SourceLang, indexBase: i32): SummaryId {
    if (this.sumCount >= this.sumCap) {
      let nc: i32 = this.sumCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.sumCount; i += 1) {
        nn[i] = this.sumNameIds[i]; nl[i] = this.sumLangs[i]; nb[i] = this.sumIndexBases[i];
        ns[i] = this.sumParamStart[i]; np[i] = this.sumParamCount[i];
      }
      this.sumNameIds = nn; this.sumLangs = nl; this.sumIndexBases = nb;
      this.sumParamStart = ns; this.sumParamCount = np; this.sumCap = nc;
    }
    let idx: i32 = this.sumCount;
    this.sumNameIds[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.sumLangs[idx] = lang as i32;
    this.sumIndexBases[idx] = indexBase;
    this.sumParamStart[idx] = this.paramCount;
    this.sumParamCount[idx] = 0;
    this.sumCount = idx + 1;
    return idx as SummaryId;
  }

  export addSummaryParam(
    sumId: SummaryId,
    paramNamePtr: usize,
    paramNameLen: i32,
    hasIv: bool,
    lo: f64,
    hi: f64,
    reqNonNull: bool,
    minArraySize: i32,
  ): i32 {
    let sIdx: i32 = sumId as i32;
    if (sIdx < 0 || sIdx >= this.sumCount) return -1;
    if (this.paramCount >= this.paramCap) {
      let nc: i32 = this.paramCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nhi: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nrn: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      let nma: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.paramCount; i += 1) {
        nn[i] = this.paramNameIds[i]; nhi[i] = this.paramHasInterval[i];
        nlo[i] = this.paramLo[i]; nhv[i] = this.paramHi[i];
        nrn[i] = this.paramReqNonNull[i]; nma[i] = this.paramMinArraySize[i];
      }
      this.paramNameIds = nn; this.paramHasInterval = nhi;
      this.paramLo = nlo; this.paramHi = nhv;
      this.paramReqNonNull = nrn; this.paramMinArraySize = nma; this.paramCap = nc;
    }
    let pIdx: i32 = this.paramCount;
    this.paramNameIds[pIdx] = stringInternerIntern(this.internerPtr, paramNamePtr, paramNameLen);
    this.paramHasInterval[pIdx] = 1 if hasIv else 0;
    this.paramLo[pIdx] = lo;
    this.paramHi[pIdx] = hi;
    this.paramReqNonNull[pIdx] = 1 if reqNonNull else 0;
    this.paramMinArraySize[pIdx] = minArraySize;
    this.paramCount = pIdx + 1;
    this.sumParamCount[sIdx] = this.sumParamCount[sIdx] + 1;
    return pIdx;
  }

  export findSummary(namePtr: usize, nameLen: i32): SummaryId {
    let nid: i32 = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    for (let i: i32 = 0; i < this.sumCount; i += 1) {
      if (this.sumNameIds[i] == nid) return i as SummaryId;
    }
    return (-1) as SummaryId;
  }

  export verifyFfiBoundaryContract(
    callerLang: SourceLang,
    calleeId: SummaryId,
    argHasIv: ptr<u8>,
    argLo: ptr<f64>,
    argHi: ptr<f64>,
    argCanBeNull: ptr<u8>,
    argArraySize: ptr<i32>,
    nArgs: i32,
  ): i32 {
    this.violCountVal = 0;
    let sIdx: i32 = calleeId as i32;
    if (sIdx < 0 || sIdx >= this.sumCount) return 0;
    let pStart: i32 = this.sumParamStart[sIdx];
    let pCnt: i32 = this.sumParamCount[sIdx];

    for (let k: i32 = 0; k < pCnt && k < nArgs; k += 1) {
      let pIdx: i32 = pStart + k;
      if (this.paramHasInterval[pIdx] != 0 && argHasIv[k] != 0) {
        if (argLo[k] < this.paramLo[pIdx] || argHi[k] > this.paramHi[pIdx]) {
          wrPushViol(this, FfiViolCode.FfiIntervalViolation, k);
        }
      }
      if (this.paramReqNonNull[pIdx] != 0 && argCanBeNull[k] != 0) {
        wrPushViol(this, FfiViolCode.FfiNullViolation, k);
      }
      let minSz: i32 = this.paramMinArraySize[pIdx];
      if (minSz >= 0 && argArraySize[k] >= 0 && argArraySize[k] < minSz) {
        wrPushViol(this, FfiViolCode.FfiArraySizeViolation, k);
      }
    }

    let callerBase: i32 = 0 if callerLang == SourceLang.LangC else (1 if (callerLang == SourceLang.LangFortran || callerLang == SourceLang.LangModelica) else -1);
    let calleeLang: SourceLang = this.sumLangs[sIdx] as SourceLang;
    let calleeBase: i32 = this.sumIndexBases[sIdx];
    if (calleeBase < 0) {
      calleeBase = 0 if calleeLang == SourceLang.LangC else (1 if (calleeLang == SourceLang.LangFortran || calleeLang == SourceLang.LangModelica) else -1);
    }
    if (callerBase >= 0 && calleeBase >= 0 && callerBase != calleeBase) {
      for (let k: i32 = 0; k < pCnt && k < nArgs; k += 1) {
        if (argHasIv[k] == 0) continue;
        let pIdx: i32 = pStart + k;
        let pPtr: usize = stringInternerPtr(this.internerPtr, this.paramNameIds[pIdx]);
        let pLen: i32 = stringInternerLen(this.internerPtr, this.paramNameIds[pIdx]);
        let isIndexName: bool =
          sliceEqIgnoreCase(pPtr, pLen, "idx" as usize, 3) ||
          sliceEqIgnoreCase(pPtr, pLen, "index" as usize, 5) ||
          sliceEqIgnoreCase(pPtr, pLen, "i" as usize, 1) ||
          sliceEqIgnoreCase(pPtr, pLen, "j" as usize, 1) ||
          sliceEqIgnoreCase(pPtr, pLen, "k" as usize, 1);
        if (isIndexName) {
          if ((callerBase == 1 && calleeBase == 0 && argLo[k] >= 1.0) || (callerBase == 0 && calleeBase == 1 && argLo[k] == 0.0)) {
            wrPushViol(this, FfiViolCode.FfiIndexBaseHazard, k);
          }
        }
      }
    }
    return this.violCountVal;
  }

  export ffiViolationCount(): i32 { return this.violCountVal; }
  export ffiViolationCode(i: i32): FfiViolCode {
    if (i < 0 || i >= this.violCountVal) return FfiViolCode.FfiIntervalViolation;
    return this.violCodes[i] as FfiViolCode;
  }
  export lastWitness(varIdx: i32): f64 {
    if (varIdx < 0 || varIdx >= this.lastWitnessCount) return 0.0;
    return this.lastWitnessVals[varIdx];
  }
}

function wrPushViol(w: ptr<WitnessRefiner>, code: FfiViolCode, paramIdx: i32): void {
  if (w.violCountVal >= w.violCap) {
    let nc: i32 = w.violCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < w.violCountVal; i += 1) { nCo[i] = w.violCodes[i]; nPa[i] = w.violParamIndices[i]; }
    w.violCodes = nCo; w.violParamIndices = nPa; w.violCap = nc;
  }
  let idx: i32 = w.violCountVal;
  w.violCodes[idx] = code as i32;
  w.violParamIndices[idx] = paramIdx;
  w.violCountVal = idx + 1;
}

// Bounded Trace Partitioning (SoA over maxPartitions boxes; avoids method named `join`)
export struct TracePartitionedBox {
  nVars: i32;
  maxPartitions: i32;
  partCount: i32;
  keys: ptr<i32>;
  expectedFlags: ptr<u8>;
  loMat: ptr<f64>; // partIdx * nVars + v
  hiMat: ptr<f64>;

  export create(nVars: i32, maxPartitions: i32): ptr<TracePartitionedBox> {
    let nv: i32 = nVars if nVars > 0 else 1;
    let mp: i32 = maxPartitions if maxPartitions > 0 else 8;
    let tp: ptr<TracePartitionedBox> = stdAlloc(sizeof(TracePartitionedBox) as i32) as ptr<TracePartitionedBox>;
    tp.nVars = nv;
    tp.maxPartitions = mp;
    tp.partCount = 0;
    tp.keys = stdAlloc(mp * 4) as ptr<i32>;
    tp.expectedFlags = stdAlloc(mp) as ptr<u8>;
    tp.loMat = stdAlloc(mp * nv * 8) as ptr<f64>;
    tp.hiMat = stdAlloc(mp * nv * 8) as ptr<f64>;
    return tp;
  }

  export splitOnFlag(flagId: i32, trueLo: ptr<f64>, trueHi: ptr<f64>, falseLo: ptr<f64>, falseHi: ptr<f64>): void {
    this.partCount = 0;
    if ((trueLo as usize) != 0 && (trueHi as usize) != 0) {
      this.keys[0] = flagId;
      this.expectedFlags[0] = 1;
      for (let v: i32 = 0; v < this.nVars; v += 1) {
        this.loMat[v] = trueLo[v];
        this.hiMat[v] = trueHi[v];
      }
      this.partCount = 1;
    }
    if ((falseLo as usize) != 0 && (falseHi as usize) != 0 && this.partCount < this.maxPartitions) {
      let p: i32 = this.partCount;
      this.keys[p] = flagId;
      this.expectedFlags[p] = 0;
      let off: i32 = p * this.nVars;
      for (let v: i32 = 0; v < this.nVars; v += 1) {
        this.loMat[off + v] = falseLo[v];
        this.hiMat[off + v] = falseHi[v];
      }
      this.partCount = p + 1;
    }
  }

  export selectForFlag(flagId: i32, expected: bool, outLo: ptr<f64>, outHi: ptr<f64>): bool {
    let ef: u8 = 1 if expected else 0;
    for (let p: i32 = 0; p < this.partCount; p += 1) {
      if (this.keys[p] == flagId && this.expectedFlags[p] == ef) {
        let off: i32 = p * this.nVars;
        for (let v: i32 = 0; v < this.nVars; v += 1) {
          outLo[v] = this.loMat[off + v];
          outHi[v] = this.hiMat[off + v];
        }
        return true;
      }
    }
    this.collapse(outLo, outHi);
    return false;
  }

  export mergePartitions(other: ptr<TracePartitionedBox>): void {
    for (let p: i32 = 0; p < other.partCount; p += 1) {
      let k: i32 = other.keys[p];
      let ef: u8 = other.expectedFlags[p];
      let found: i32 = -1;
      for (let q: i32 = 0; q < this.partCount; q += 1) {
        if (this.keys[q] == k && this.expectedFlags[q] == ef) { found = q; break; }
      }
      if (found >= 0) {
        let oA: i32 = found * this.nVars;
        let oB: i32 = p * other.nVars;
        for (let v: i32 = 0; v < this.nVars; v += 1) {
          this.loMat[oA + v] = fmin(this.loMat[oA + v], other.loMat[oB + v]);
          this.hiMat[oA + v] = fmax(this.hiMat[oA + v], other.hiMat[oB + v]);
        }
      } else if (this.partCount < this.maxPartitions) {
        let q: i32 = this.partCount;
        this.keys[q] = k;
        this.expectedFlags[q] = ef;
        let oA: i32 = q * this.nVars;
        let oB: i32 = p * other.nVars;
        for (let v: i32 = 0; v < this.nVars; v += 1) {
          this.loMat[oA + v] = other.loMat[oB + v];
          this.hiMat[oA + v] = other.hiMat[oB + v];
        }
        this.partCount = q + 1;
      }
    }
  }

  export collapse(outLo: ptr<f64>, outHi: ptr<f64>): void {
    if (this.partCount == 0) {
      for (let v: i32 = 0; v < this.nVars; v += 1) { outLo[v] = f64PosInf(); outHi[v] = f64NegInf(); }
      return;
    }
    for (let v: i32 = 0; v < this.nVars; v += 1) {
      outLo[v] = this.loMat[v];
      outHi[v] = this.hiMat[v];
    }
    for (let p: i32 = 1; p < this.partCount; p += 1) {
      let off: i32 = p * this.nVars;
      for (let v: i32 = 0; v < this.nVars; v += 1) {
        outLo[v] = fmin(outLo[v], this.loMat[off + v]);
        outHi[v] = fmax(outHi[v], this.hiMat[off + v]);
      }
    }
  }
}

// ============================================================================
// 6. BindCAbiVerifier (bind_c_verifier.ts)
// ============================================================================

export enum BindCPrimitive {
  PrimUnknown = 0,
  PrimInt32 = 1,
  PrimInt64 = 2,
  PrimInt16 = 3,
  PrimInt8 = 4,
  PrimSizeT = 5,
  PrimFloat32 = 6,
  PrimFloat64 = 7,
  PrimBool = 8,
  PrimChar = 9,
  PrimCPtr = 10,
  PrimVoid = 11,
  PrimComplex32 = 12,
  PrimComplex64 = 13,
}

export enum BindCDiagCode {
  ArityMismatch = 0,
  ValueIndirectionMismatch = 1,
  TypeKindMismatch = 2,
  ReturnTypeMismatch = 3,
  CharNulHazard = 4,
  ArrayLayoutHazard = 5,
  SummaryIntervalViolation = 6,
  SummaryNullViolation = 7,
  SummaryArraySizeViolation = 8,
  IndexBaseHazard = 9,
}

@no_gc
export function canonicalizeFortranType(p: usize, len: i32): BindCPrimitive {
  if (p == 0 || len <= 0) return BindCPrimitive.PrimUnknown;
  if (sliceEqIgnoreCase(p, len, "VOID" as usize, 4)) return BindCPrimitive.PrimVoid;
  if (sliceContainsUpper(p, len, "C_PTR" as usize, 5) || sliceContainsUpper(p, len, "C_FUNPTR" as usize, 8)) return BindCPrimitive.PrimCPtr;
  if (sliceContainsUpper(p, len, "C_DOUBLE_COMPLEX" as usize, 16) || sliceContainsUpper(p, len, "COMPLEX(8)" as usize, 10)) return BindCPrimitive.PrimComplex64;
  if (sliceContainsUpper(p, len, "C_FLOAT_COMPLEX" as usize, 15) || sliceContainsUpper(p, len, "COMPLEX(4)" as usize, 10)) return BindCPrimitive.PrimComplex32;
  if (sliceContainsUpper(p, len, "C_DOUBLE" as usize, 8) || sliceContainsUpper(p, len, "REAL(8)" as usize, 7) || sliceContainsUpper(p, len, "REAL*8" as usize, 6)) return BindCPrimitive.PrimFloat64;
  if (sliceContainsUpper(p, len, "C_FLOAT" as usize, 7) || sliceContainsUpper(p, len, "REAL(4)" as usize, 7) || sliceEqIgnoreCase(p, len, "REAL" as usize, 4)) return BindCPrimitive.PrimFloat32;
  if (sliceContainsUpper(p, len, "C_INT64_T" as usize, 9) || sliceContainsUpper(p, len, "C_LONG_LONG" as usize, 11) || sliceContainsUpper(p, len, "INTEGER(8)" as usize, 10)) return BindCPrimitive.PrimInt64;
  if (sliceContainsUpper(p, len, "C_SIZE_T" as usize, 8)) return BindCPrimitive.PrimSizeT;
  if (sliceContainsUpper(p, len, "C_INT16_T" as usize, 9) || sliceContainsUpper(p, len, "C_SHORT" as usize, 7)) return BindCPrimitive.PrimInt16;
  if (sliceContainsUpper(p, len, "C_INT8_T" as usize, 8) || sliceContainsUpper(p, len, "C_SIGNED_CHAR" as usize, 13)) return BindCPrimitive.PrimInt8;
  if (sliceContainsUpper(p, len, "C_INT" as usize, 5) || sliceContainsUpper(p, len, "INTEGER(4)" as usize, 10) || sliceEqIgnoreCase(p, len, "INTEGER" as usize, 7)) return BindCPrimitive.PrimInt32;
  if (sliceContainsUpper(p, len, "C_BOOL" as usize, 6) || sliceContainsUpper(p, len, "LOGICAL" as usize, 7)) return BindCPrimitive.PrimBool;
  if (sliceContainsUpper(p, len, "C_CHAR" as usize, 6) || sliceContainsUpper(p, len, "CHARACTER" as usize, 9)) return BindCPrimitive.PrimChar;
  return BindCPrimitive.PrimUnknown;
}

@no_gc
export function canonicalizeCType(p: usize, len: i32): BindCPrimitive {
  if (p == 0 || len <= 0) return BindCPrimitive.PrimUnknown;
  let hasStar: bool = sliceContains(p, len, "*" as usize, 1);
  if (sliceContainsUpper(p, len, "VOID" as usize, 4)) return BindCPrimitive.PrimCPtr if hasStar else BindCPrimitive.PrimVoid;
  if (sliceContainsUpper(p, len, "DOUBLE COMPLEX" as usize, 14) || sliceContainsUpper(p, len, "DOUBLE _COMPLEX" as usize, 15)) return BindCPrimitive.PrimComplex64;
  if (sliceContainsUpper(p, len, "FLOAT COMPLEX" as usize, 13) || sliceContainsUpper(p, len, "FLOAT _COMPLEX" as usize, 14)) return BindCPrimitive.PrimComplex32;
  if (sliceContainsUpper(p, len, "DOUBLE" as usize, 6)) return BindCPrimitive.PrimFloat64;
  if (sliceContainsUpper(p, len, "FLOAT" as usize, 5)) return BindCPrimitive.PrimFloat32;
  if (sliceContainsUpper(p, len, "INT64_T" as usize, 7) || sliceContainsUpper(p, len, "LONG LONG" as usize, 9)) return BindCPrimitive.PrimInt64;
  if (sliceContainsUpper(p, len, "SIZE_T" as usize, 6)) return BindCPrimitive.PrimSizeT;
  if (sliceContainsUpper(p, len, "INT16_T" as usize, 7) || sliceContainsUpper(p, len, "SHORT" as usize, 5)) return BindCPrimitive.PrimInt16;
  if (sliceContainsUpper(p, len, "INT8_T" as usize, 6)) return BindCPrimitive.PrimInt8;
  if (sliceContainsUpper(p, len, "CHAR" as usize, 4)) return BindCPrimitive.PrimChar;
  if (sliceContainsUpper(p, len, "BOOL" as usize, 4)) return BindCPrimitive.PrimBool;
  if (sliceContainsUpper(p, len, "INT" as usize, 3)) return BindCPrimitive.PrimInt32;
  return BindCPrimitive.PrimUnknown;
}

export struct BindCAbiVerifier {
  internerPtr: usize;

  // Fortran routines SoA
  fCount: i32;
  fCap: i32;
  fNameIds: ptr<i32>;
  fBindCIds: ptr<i32>;
  fIsFunc: ptr<u8>;
  fRetPrims: ptr<i32>;
  fParamStart: ptr<i32>;
  fParamCount: ptr<i32>;

  // Fortran params SoA
  fpCount: i32;
  fpCap: i32;
  fpNameIds: ptr<i32>;
  fpPrims: ptr<i32>;
  fpIsValue: ptr<u8>;
  fpRanks: ptr<i32>;
  fpHasCharLen: ptr<u8>;

  // C prototypes SoA
  cCount: i32;
  cCap: i32;
  cNameIds: ptr<i32>;
  cRetPrims: ptr<i32>;
  cParamStart: ptr<i32>;
  cParamCount: ptr<i32>;

  // C params SoA
  cpCount: i32;
  cpCap: i32;
  cpPrims: ptr<i32>;
  cpIsPtr: ptr<u8>;
  cpIsVoidPtr: ptr<u8>;
  cpRanks: ptr<i32>;

  // Diagnostics SoA
  diagCountVal: i32;
  diagCap: i32;
  diagCodes: ptr<i32>;
  diagIsError: ptr<u8>;
  diagBindCIds: ptr<i32>;

  export create(): ptr<BindCAbiVerifier> {
    let v: ptr<BindCAbiVerifier> = stdAlloc(sizeof(BindCAbiVerifier) as i32) as ptr<BindCAbiVerifier>;
    v.internerPtr = stringInternerNew(0, 64, 2048);
    let rCap: i32 = 32;
    let pCap: i32 = 128;

    v.fCount = 0; v.fCap = rCap;
    v.fNameIds = stdAlloc(rCap * 4) as ptr<i32>;
    v.fBindCIds = stdAlloc(rCap * 4) as ptr<i32>;
    v.fIsFunc = stdAlloc(rCap) as ptr<u8>;
    v.fRetPrims = stdAlloc(rCap * 4) as ptr<i32>;
    v.fParamStart = stdAlloc(rCap * 4) as ptr<i32>;
    v.fParamCount = stdAlloc(rCap * 4) as ptr<i32>;

    v.fpCount = 0; v.fpCap = pCap;
    v.fpNameIds = stdAlloc(pCap * 4) as ptr<i32>;
    v.fpPrims = stdAlloc(pCap * 4) as ptr<i32>;
    v.fpIsValue = stdAlloc(pCap) as ptr<u8>;
    v.fpRanks = stdAlloc(pCap * 4) as ptr<i32>;
    v.fpHasCharLen = stdAlloc(pCap) as ptr<u8>;

    v.cCount = 0; v.cCap = rCap;
    v.cNameIds = stdAlloc(rCap * 4) as ptr<i32>;
    v.cRetPrims = stdAlloc(rCap * 4) as ptr<i32>;
    v.cParamStart = stdAlloc(rCap * 4) as ptr<i32>;
    v.cParamCount = stdAlloc(rCap * 4) as ptr<i32>;

    v.cpCount = 0; v.cpCap = pCap;
    v.cpPrims = stdAlloc(pCap * 4) as ptr<i32>;
    v.cpIsPtr = stdAlloc(pCap) as ptr<u8>;
    v.cpIsVoidPtr = stdAlloc(pCap) as ptr<u8>;
    v.cpRanks = stdAlloc(pCap * 4) as ptr<i32>;

    v.diagCountVal = 0; v.diagCap = 64;
    v.diagCodes = stdAlloc(64 * 4) as ptr<i32>;
    v.diagIsError = stdAlloc(64) as ptr<u8>;
    v.diagBindCIds = stdAlloc(64 * 4) as ptr<i32>;
    return v;
  }

  export addFortranRoutine(fNamePtr: usize, fNameLen: i32, bindCPtr: usize, bindCLen: i32, isFunc: bool, retTypePtr: usize, retTypeLen: i32): i32 {
    let idx: i32 = this.fCount;
    if (idx >= this.fCap) return -1;
    this.fNameIds[idx] = stringInternerIntern(this.internerPtr, fNamePtr, fNameLen);
    this.fBindCIds[idx] = stringInternerIntern(this.internerPtr, bindCPtr, bindCLen);
    this.fIsFunc[idx] = 1 if isFunc else 0;
    this.fRetPrims[idx] = (canonicalizeFortranType(retTypePtr, retTypeLen) as i32) if isFunc else (BindCPrimitive.PrimVoid as i32);
    this.fParamStart[idx] = this.fpCount;
    this.fParamCount[idx] = 0;
    this.fCount = idx + 1;
    return idx;
  }

  export addFortranParam(routineIdx: i32, namePtr: usize, nameLen: i32, fTypePtr: usize, fTypeLen: i32, isValue: bool, rank: i32, hasCharLen: bool): i32 {
    if (routineIdx < 0 || routineIdx >= this.fCount) return -1;
    let pIdx: i32 = this.fpCount;
    if (pIdx >= this.fpCap) return -1;
    this.fpNameIds[pIdx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.fpPrims[pIdx] = canonicalizeFortranType(fTypePtr, fTypeLen) as i32;
    this.fpIsValue[pIdx] = 1 if isValue else 0;
    this.fpRanks[pIdx] = rank;
    this.fpHasCharLen[pIdx] = 1 if hasCharLen else 0;
    this.fpCount = pIdx + 1;
    this.fParamCount[routineIdx] = this.fParamCount[routineIdx] + 1;
    return pIdx;
  }

  export addCPrototype(namePtr: usize, nameLen: i32, retTypePtr: usize, retTypeLen: i32): i32 {
    let idx: i32 = this.cCount;
    if (idx >= this.cCap) return -1;
    this.cNameIds[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.cRetPrims[idx] = canonicalizeCType(retTypePtr, retTypeLen) as i32;
    this.cParamStart[idx] = this.cpCount;
    this.cParamCount[idx] = 0;
    this.cCount = idx + 1;
    return idx;
  }

  export addCParam(protoIdx: i32, cTypePtr: usize, cTypeLen: i32, isPointer: bool, rank: i32): i32 {
    if (protoIdx < 0 || protoIdx >= this.cCount) return -1;
    let pIdx: i32 = this.cpCount;
    if (pIdx >= this.cpCap) return -1;
    let prim: BindCPrimitive = canonicalizeCType(cTypePtr, cTypeLen);
    this.cpPrims[pIdx] = prim as i32;
    this.cpIsPtr[pIdx] = 1 if isPointer else 0;
    this.cpIsVoidPtr[pIdx] = 1 if (prim == BindCPrimitive.PrimCPtr && sliceContainsUpper(cTypePtr, cTypeLen, "VOID" as usize, 4)) else 0;
    this.cpRanks[pIdx] = rank;
    this.cpCount = pIdx + 1;
    this.cParamCount[protoIdx] = this.cParamCount[protoIdx] + 1;
    return pIdx;
  }

  export verify(summaries: ptr<WitnessRefiner>): i32 {
    this.diagCountVal = 0;
    for (let fi: i32 = 0; fi < this.fCount; fi += 1) {
      let bId: i32 = this.fBindCIds[fi];
      let ci: i32 = -1;
      for (let j: i32 = 0; j < this.cCount; j += 1) {
        if (this.cNameIds[j] == bId) { ci = j; break; }
      }
      if (ci < 0) continue;

      let fPCount: i32 = this.fParamCount[fi];
      let cPCount: i32 = this.cParamCount[ci];
      if (fPCount != cPCount) {
        bcPushDiag(this, BindCDiagCode.ArityMismatch, true, bId);
        continue;
      }

      let expRet: BindCPrimitive = this.fRetPrims[fi] as BindCPrimitive;
      let actRet: BindCPrimitive = this.cRetPrims[ci] as BindCPrimitive;
      if (expRet != BindCPrimitive.PrimUnknown && actRet != BindCPrimitive.PrimUnknown && expRet != actRet) {
        bcPushDiag(this, BindCDiagCode.ReturnTypeMismatch, true, bId);
      }

      let fStart: i32 = this.fParamStart[fi];
      let cStart: i32 = this.cParamStart[ci];
      for (let k: i32 = 0; k < fPCount; k += 1) {
        let fp: i32 = fStart + k;
        let cp: i32 = cStart + k;
        let fPrim: BindCPrimitive = this.fpPrims[fp] as BindCPrimitive;
        let cPrim: BindCPrimitive = this.cpPrims[cp] as BindCPrimitive;
        let fVal: bool = this.fpIsValue[fp] != 0;
        let fRank: i32 = this.fpRanks[fp];
        let cPtr: bool = this.cpIsPtr[cp] != 0;
        let cRank: i32 = this.cpRanks[cp];

        let isByRefFortran: bool = !fVal || fRank > 0;
        let isValCPtr: bool = fVal && fPrim == BindCPrimitive.PrimCPtr;
        if (!isValCPtr) {
          if (isByRefFortran && !cPtr && cRank == 0) {
            bcPushDiag(this, BindCDiagCode.ValueIndirectionMismatch, true, bId);
          } else if (!isByRefFortran && cPtr && fPrim != BindCPrimitive.PrimCPtr) {
            bcPushDiag(this, BindCDiagCode.ValueIndirectionMismatch, true, bId);
          }
        }

        if (fPrim != BindCPrimitive.PrimUnknown && cPrim != BindCPrimitive.PrimUnknown && fPrim != cPrim) {
          let okVoidPtr: bool = (fPrim == BindCPrimitive.PrimCPtr && cPtr) || (this.cpIsVoidPtr[cp] != 0 && !fVal);
          if (!okVoidPtr) {
            bcPushDiag(this, BindCDiagCode.TypeKindMismatch, true, bId);
          }
        }

        if (fPrim == BindCPrimitive.PrimChar && cPrim == BindCPrimitive.PrimChar && cPtr && this.fpHasCharLen[fp] == 0) {
          bcPushDiag(this, BindCDiagCode.CharNulHazard, false, bId);
        }

        if (fRank >= 2) {
          bcPushDiag(this, BindCDiagCode.ArrayLayoutHazard, false, bId);
        }
      }

      // Cross-boundary FunctionSummary check
      if ((summaries as usize) != 0 && fPCount > 0) {
        let fSum: SummaryId = summaries.findSummary(stringInternerPtr(this.internerPtr, this.fNameIds[fi]), stringInternerLen(this.internerPtr, this.fNameIds[fi]));
        if ((fSum as i32) < 0) {
          fSum = summaries.findSummary(stringInternerPtr(this.internerPtr, bId), stringInternerLen(this.internerPtr, bId));
        }
        let cSum: SummaryId = summaries.findSummary(stringInternerPtr(this.internerPtr, bId), stringInternerLen(this.internerPtr, bId));
        if ((fSum as i32) >= 0 && (cSum as i32) >= 0) {
          let mark: usize = stdArenaMark();
          let argHasIv: ptr<u8> = stdAlloc(fPCount) as ptr<u8>;
          let argLo: ptr<f64> = stdAlloc(fPCount * 8) as ptr<f64>;
          let argHi: ptr<f64> = stdAlloc(fPCount * 8) as ptr<f64>;
          let argNull: ptr<u8> = stdAlloc(fPCount) as ptr<u8>;
          let argSz: ptr<i32> = stdAlloc(fPCount * 4) as ptr<i32>;
          let fsStart: i32 = summaries.sumParamStart[fSum as i32];
          let fsCnt: i32 = summaries.sumParamCount[fSum as i32];
          for (let k: i32 = 0; k < fPCount; k += 1) {
            if (k < fsCnt) {
              let spIdx: i32 = fsStart + k;
              argHasIv[k] = summaries.paramHasInterval[spIdx];
              argLo[k] = summaries.paramLo[spIdx];
              argHi[k] = summaries.paramHi[spIdx];
              argNull[k] = 1 if summaries.paramReqNonNull[spIdx] == 0 else 0;
              argSz[k] = summaries.paramMinArraySize[spIdx];
            } else {
              argHasIv[k] = 0; argLo[k] = 0.0; argHi[k] = 0.0; argNull[k] = 0; argSz[k] = -1;
            }
          }
          let nV: i32 = summaries.verifyFfiBoundaryContract(SourceLang.LangFortran, cSum, argHasIv, argLo, argHi, argNull, argSz, fPCount);
          for (let vi: i32 = 0; vi < nV; vi += 1) {
            let vc: FfiViolCode = summaries.ffiViolationCode(vi);
            switch (vc) {
              FfiNullViolation => { bcPushDiag(this, BindCDiagCode.SummaryNullViolation, true, bId); },
              FfiArraySizeViolation => { bcPushDiag(this, BindCDiagCode.SummaryArraySizeViolation, true, bId); },
              FfiIndexBaseHazard => { bcPushDiag(this, BindCDiagCode.IndexBaseHazard, false, bId); },
              _ => { bcPushDiag(this, BindCDiagCode.SummaryIntervalViolation, true, bId); }
            }
          }
          stdArenaReset(mark);
        }
      }
    }
    return this.diagCountVal;
  }

  export diagCount(): i32 { return this.diagCountVal; }
  export diagCode(i: i32): BindCDiagCode {
    if (i < 0 || i >= this.diagCountVal) return BindCDiagCode.ArityMismatch;
    return this.diagCodes[i] as BindCDiagCode;
  }
  export diagIsErr(i: i32): bool {
    if (i < 0 || i >= this.diagCountVal) return false;
    return this.diagIsError[i] != 0;
  }
}

function bcPushDiag(v: ptr<BindCAbiVerifier>, code: BindCDiagCode, isErr: bool, bindCId: i32): void {
  if (v.diagCountVal >= v.diagCap) {
    let nc: i32 = v.diagCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nEr: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nId: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < v.diagCountVal; i += 1) { nCo[i] = v.diagCodes[i]; nEr[i] = v.diagIsError[i]; nId[i] = v.diagBindCIds[i]; }
    v.diagCodes = nCo; v.diagIsError = nEr; v.diagBindCIds = nId; v.diagCap = nc;
  }
  let idx: i32 = v.diagCountVal;
  v.diagCodes[idx] = code as i32;
  v.diagIsError[idx] = 1 if isErr else 0;
  v.diagBindCIds[idx] = bindCId;
  v.diagCountVal = idx + 1;
}

