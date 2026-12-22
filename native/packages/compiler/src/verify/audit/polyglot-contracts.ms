// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Cross-Language Binding Contracts:
// ModelScript <-> C23 / Modelica / SysML v2 / HDL / Fortran / AMPL co-verification
// combining assume/guarantee refinement, ABI layout & call-convention witnesses,
// and trace-region witness verification.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  AG_LANG_C23,
  AG_LANG_HDL,
  AG_LANG_MODELICA,
  AG_LANG_MODELSCRIPT,
  AG_LANG_SYSMLV2,
  AgContract,
  auditFnv1aInit,
  auditFnv1aMixI32,
  auditFnv1aMixU64,
} from "./contracts-core";
import {
  checkContractRefinement,
  CHK_WARN_INDEX_BASE,
  ContractCheckReport,
} from "./contracts-checker";
import {
  TraceRegionReport,
  TraceRegionVerifier,
  TraceWitness,
} from "./contracts-traces-regions";
import {
  AbiFnSpec,
  AbiStructSpec,
  AbiWitnessReport,
  verifyAbiCallWitness,
  verifyAbiStructWitness,
} from "./contracts-witness-abi";

export const POLY_OK: i32 = 0;
export const POLY_ERR_CONTRACT: i32 = 1;
export const POLY_ERR_ABI_STRUCT: i32 = 2;
export const POLY_ERR_ABI_CALL: i32 = 3;
export const POLY_ERR_TRACE_REGION: i32 = 4;
export const POLY_WARN_INDEX_BASE: i32 = 5;

export class PolyglotBinding {
  bindingId: i32;
  srcLang: i32;
  dstLang: i32;
  implContract: AgContract;
  specContract: AgContract;
  hasStructWitness: bool;
  expectedStruct: AbiStructSpec;
  actualStruct: AbiStructSpec;
  hasCallWitness: bool;
  callerFn: AbiFnSpec;
  calleeFn: AbiFnSpec;
  hasTraceWitness: bool;
  traceVerifier: TraceRegionVerifier;
  traceWitness: TraceWitness;
  eps: f64;

  constructor(
    bindingId: i32,
    srcLang: i32,
    dstLang: i32,
    implContract: AgContract,
    specContract: AgContract,
    dummyStruct: AbiStructSpec,
    dummyFn: AbiFnSpec,
    dummyVer: TraceRegionVerifier,
    dummyWit: TraceWitness
  ) {
    this.bindingId = bindingId;
    this.srcLang = srcLang;
    this.dstLang = dstLang;
    this.implContract = implContract;
    this.specContract = specContract;
    this.hasStructWitness = false;
    this.expectedStruct = dummyStruct;
    this.actualStruct = dummyStruct;
    this.hasCallWitness = false;
    this.callerFn = dummyFn;
    this.calleeFn = dummyFn;
    this.hasTraceWitness = false;
    this.traceVerifier = dummyVer;
    this.traceWitness = dummyWit;
    this.eps = 1.0e-9;
  }

  attachStructWitness(expected: AbiStructSpec, actual: AbiStructSpec): void {
    this.hasStructWitness = true;
    this.expectedStruct = expected;
    this.actualStruct = actual;
  }

  attachCallWitness(caller: AbiFnSpec, callee: AbiFnSpec): void {
    this.hasCallWitness = true;
    this.callerFn = caller;
    this.calleeFn = callee;
  }

  attachTraceWitness(verifier: TraceRegionVerifier, witness: TraceWitness): void {
    this.hasTraceWitness = true;
    this.traceVerifier = verifier;
    this.traceWitness = witness;
  }

  setTolerance(tol: f64): void {
    this.eps = tol if tol >= 0.0 else 1.0e-9;
  }
}

export class PolyglotAuditSummary {
  verified: bool;
  bindingCount: i32;
  contractVerified: i32;
  contractViolated: i32;
  abiVerified: i32;
  abiViolated: i32;
  traceVerified: i32;
  traceViolated: i32;
  totalWarnings: i32;
  digest: u64;

  constructor() {
    this.verified = true;
    this.bindingCount = 0;
    this.contractVerified = 0;
    this.contractViolated = 0;
    this.abiVerified = 0;
    this.abiViolated = 0;
    this.traceVerified = 0;
    this.traceViolated = 0;
    this.totalWarnings = 0;
    this.digest = 0 as u64;
  }
}

export class PolyglotBindingResult {
  bindingId: i32;
  verified: bool;
  contractReport: ContractCheckReport;
  hasStructReport: bool;
  structReport: AbiWitnessReport;
  hasCallReport: bool;
  callReport: AbiWitnessReport;
  hasTraceReport: bool;
  traceReport: TraceRegionReport;
  hasIndexBaseWarning: bool;

  constructor(
    bindingId: i32,
    contractReport: ContractCheckReport,
    emptyAbi: AbiWitnessReport,
    emptyTrace: TraceRegionReport
  ) {
    this.bindingId = bindingId;
    this.verified = contractReport.verified;
    this.contractReport = contractReport;
    this.hasStructReport = false;
    this.structReport = emptyAbi;
    this.hasCallReport = false;
    this.callReport = emptyAbi;
    this.hasTraceReport = false;
    this.traceReport = emptyTrace;
    this.hasIndexBaseWarning = contractReport.hasCode(CHK_WARN_INDEX_BASE);
  }
}

export function verifyPolyglotBinding(b: PolyglotBinding): PolyglotBindingResult {
  let emptyAbi = new AbiWitnessReport();
  let emptyTrace = new TraceRegionReport();
  let cRep = checkContractRefinement(b.implContract, b.specContract, b.eps);
  let res = new PolyglotBindingResult(b.bindingId, cRep, emptyAbi, emptyTrace);

  if (b.hasStructWitness) {
    let sRep = verifyAbiStructWitness(b.expectedStruct, b.actualStruct);
    res.hasStructReport = true;
    res.structReport = sRep;
    if (!sRep.verified) res.verified = false;
  }

  if (b.hasCallWitness) {
    let fRep = verifyAbiCallWitness(b.callerFn, b.calleeFn);
    res.hasCallReport = true;
    res.callReport = fRep;
    if (!fRep.verified) res.verified = false;
  }

  if (b.hasTraceWitness) {
    let tRep = b.traceVerifier.verifyWitness(b.traceWitness, b.eps);
    res.hasTraceReport = true;
    res.traceReport = tRep;
    if (!tRep.verified) res.verified = false;
  }

  return res;
}

export class PolyglotContractSuite {
  bindingCount: i32;
  bindingCap: i32;
  bindingPtrs: usize*;
  emptyStruct: AbiStructSpec;
  emptyFn: AbiFnSpec;
  emptyVer: TraceRegionVerifier;
  emptyWit: TraceWitness;

  constructor(emptyName: String) {
    this.bindingCount = 0;
    this.bindingCap = 16;
    this.emptyStruct = new AbiStructSpec(emptyName, 8, false);
    this.emptyFn = new AbiFnSpec(emptyName, 0, 0, 0);
    this.emptyVer = new TraceRegionVerifier();
    this.emptyWit = new TraceWitness(1, 4);
    unsafe {
      this.bindingPtrs = alloc(16 * 8) as usize*;
    }
  }

  newBinding(
    srcLang: i32,
    dstLang: i32,
    implContract: AgContract,
    specContract: AgContract
  ): PolyglotBinding {
    let bid = this.bindingCount;
    let b = new PolyglotBinding(
      bid,
      srcLang,
      dstLang,
      implContract,
      specContract,
      this.emptyStruct,
      this.emptyFn,
      this.emptyVer,
      this.emptyWit
    );
    if (this.bindingCount >= this.bindingCap) {
      let nc = this.bindingCap * 2;
      unsafe {
        let np = alloc((nc as usize) * 8) as usize*;
        for (let i: i32 = 0; i < this.bindingCount; i += 1) np[i] = this.bindingPtrs[i];
        this.bindingPtrs = np;
      }
      this.bindingCap = nc;
    }
    unsafe {
      this.bindingPtrs[bid] = b as usize;
    }
    this.bindingCount = bid + 1;
    return b;
  }

  bindModelScriptToC23(implC: AgContract, specC: AgContract): PolyglotBinding {
    return this.newBinding(AG_LANG_MODELSCRIPT, AG_LANG_C23, implC, specC);
  }

  bindModelScriptToModelica(implC: AgContract, specC: AgContract): PolyglotBinding {
    return this.newBinding(AG_LANG_MODELSCRIPT, AG_LANG_MODELICA, implC, specC);
  }

  bindModelScriptToSysmlV2(implC: AgContract, specC: AgContract): PolyglotBinding {
    return this.newBinding(AG_LANG_MODELSCRIPT, AG_LANG_SYSMLV2, implC, specC);
  }

  bindModelScriptToHdl(implC: AgContract, specC: AgContract): PolyglotBinding {
    return this.newBinding(AG_LANG_MODELSCRIPT, AG_LANG_HDL, implC, specC);
  }

  verifyAll(): PolyglotAuditSummary {
    let sum = new PolyglotAuditSummary();
    let h = auditFnv1aInit();
    sum.bindingCount = this.bindingCount;

    unsafe {
      for (let i: i32 = 0; i < this.bindingCount; i += 1) {
        let b = this.bindingPtrs[i] as PolyglotBinding;
        let res = verifyPolyglotBinding(b);
        h = auditFnv1aMixI32(h, b.bindingId);
        h = auditFnv1aMixI32(h, b.srcLang);
        h = auditFnv1aMixI32(h, b.dstLang);
        h = auditFnv1aMixU64(h, b.implContract.computeDigest());
        h = auditFnv1aMixU64(h, b.specContract.computeDigest());

        if (res.contractReport.verified) {
          sum.contractVerified += 1;
        } else {
          sum.contractViolated += 1;
          sum.verified = false;
        }
        sum.totalWarnings += res.contractReport.warnCount;

        if (res.hasStructReport) {
          if (res.structReport.verified) {
            sum.abiVerified += 1;
          } else {
            sum.abiViolated += 1;
            sum.verified = false;
          }
          sum.totalWarnings += res.structReport.warnCount;
        }

        if (res.hasCallReport) {
          if (res.callReport.verified) {
            sum.abiVerified += 1;
          } else {
            sum.abiViolated += 1;
            sum.verified = false;
          }
          sum.totalWarnings += res.callReport.warnCount;
        }

        if (res.hasTraceReport) {
          if (res.traceReport.verified) {
            sum.traceVerified += 1;
          } else {
            sum.traceViolated += 1;
            sum.verified = false;
          }
        }
      }
    }

    sum.digest = h;
    return sum;
  }
}
