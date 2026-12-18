// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Formal Verification Pipeline wiring AI Reduced Product, LRA Simplex,
// CHC/Spacer, IC3/PDR, NLSAT CAD Prover, and SARIF 2.1.0 / CTRF Reporters.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { StdBuf, stdBufDataPtr, stdBufLen, stdBufNew, stdBufSlice } from "../text/buf";
import { AiVarId, FloatErrorVal, ReducedProductState } from "./ai-domains";
import { LraSimplex, LraStatus } from "./lra-simplex";
import { ChcSystem, ChcVerdict, PdrEngine, PredId, SpacerSolver } from "./chc-spacer";
import { NlsatSolver, NlsatStatus } from "./nlsat-provers";
import { CtrfReporter, DiagSeverity, SarifReporter, TestOutcome } from "../data/reporters";

export newtype VerifyCheckId = i32;
export newtype VerifyFindingId = i32;
export newtype VerifyVarId = i32;

export enum VerifyLevel {
  Fast = 0,       // AI Reduced Product + LRA Simplex
  Standard = 1,   // Fast + CHC/Spacer + IC3/PDR
  Exhaustive = 2, // Standard + NLSAT nonlinear CAD
}

export enum VerifyCheckKind {
  AiReducedProduct = 0,
  LraLinear = 1,
  ChcSpacer = 2,
  PdrReachability = 3,
  NlsatNonlinear = 4,
}

export enum VerifyOutcome {
  CheckSafe = 0,
  CheckCounterexample = 1,
  CheckInconclusive = 2,
  CheckSkipped = 3,
}

export struct VerifyFinding {
  id: VerifyFindingId;
  checkId: VerifyCheckId;
  kind: VerifyCheckKind;
  outcome: VerifyOutcome;
  severity: DiagSeverity;
  ruleIdPtr: usize;
  ruleIdLen: i32;
  msgPtr: usize;
  msgLen: i32;
  uriPtr: usize;
  uriLen: i32;
  startLine: i32;
  startCol: i32;
  margin: f64;
  hasMargin: bool;
}

export struct VerifyReport {
  totalChecks: i32;
  passedCount: i32;
  failedCount: i32;
  skippedCount: i32;
  inconclusiveCount: i32;
  findingCount: i32;
  allSafe: bool;
  level: VerifyLevel;
  findingsPtr: ptr<VerifyFinding>;
}

function vpCstrLen(p: usize): i32 {
  if (p == 0) return 0;
  let i: i32 = 0;
  while (load<u8>(p + (i as usize)) != (0u8)) i += 1;
  return i;
}

function vpStoreText(buf: usize, src: usize, len: i32, outOff: ptr<i32>, outLen: ptr<i32>, idx: i32): void {
  if (src == 0 || len <= 0) {
    outOff[idx] = -1;
    outLen[idx] = 0;
    return;
  }
  let off: i32 = stdBufLen(buf);
  stdBufSlice(buf, src, len);
  outOff[idx] = off;
  outLen[idx] = len;
}

@no_gc
function vpLevelAllows(level: VerifyLevel, kind: VerifyCheckKind): bool {
  switch (level) {
    Fast => {
      return kind == VerifyCheckKind.AiReducedProduct || kind == VerifyCheckKind.LraLinear;
    },
    Standard => {
      return kind != VerifyCheckKind.NlsatNonlinear;
    },
    Exhaustive => {
      return true;
    },
    _ => {
      return true;
    }
  }
}

@no_gc
function vpCheckAiStateIssues(rp: ptr<ReducedProductState>): i32 {
  // Returns 0 if clean/consistent, 1 if bottom/inconsistent, 2 if taint/NaN/Inf defect
  if (!rp.reduce()) return 1;
  for (let i: i32 = 0; i < rp.numVars; i += 1) {
    let vid: AiVarId = i as AiVarId;
    if (rp.taint.isTainted(vid)) return 2;
    let fe: FloatErrorVal = rp.floatErrors.get(vid);
    if (!fe.isTop() && (fe.canBeNaN || fe.canBeInf)) return 2;
  }
  return 0;
}

export struct FormalVerifyPipeline {
  level: VerifyLevel;
  pool: ptr<ScratchPool>;
  ownsPool: bool;
  textBuf: usize;

  // SoA Check Registry
  checkCount: i32;
  checkCap: i32;
  checkKinds: ptr<i32>;
  checkHandles: ptr<usize>;
  checkAuxHandles: ptr<usize>;
  checkAuxPreds: ptr<i32>;
  checkMaxIters: ptr<i32>;
  checkNameOff: ptr<i32>;
  checkNameLen: ptr<i32>;
  checkUriOff: ptr<i32>;
  checkUriLen: ptr<i32>;
  checkLine: ptr<i32>;
  checkCol: ptr<i32>;
  checkOutcomes: ptr<i32>;

  // Findings SoA/Array
  findings: ptr<VerifyFinding>;
  findingCount: i32;
  findingCap: i32;

  sarif: ptr<SarifReporter>;
  ctrf: ptr<CtrfReporter>;
  lastReport: VerifyReport;

  export create(level: VerifyLevel, pool: ptr<ScratchPool>): ptr<FormalVerifyPipeline> {
    let p: ptr<FormalVerifyPipeline> = stdAlloc(sizeof(FormalVerifyPipeline) as i32) as ptr<FormalVerifyPipeline>;
    p.level = level;
    if ((pool as usize) == 0) {
      p.pool = scratchPoolNew(16384);
      p.ownsPool = true;
    } else {
      p.pool = pool;
      p.ownsPool = false;
    }
    p.textBuf = stdBufNew(2048);

    p.checkCount = 0;
    p.checkCap = 32;
    p.checkKinds = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkHandles = stdAlloc(p.checkCap * (sizeof(usize) as i32)) as ptr<usize>;
    p.checkAuxHandles = stdAlloc(p.checkCap * (sizeof(usize) as i32)) as ptr<usize>;
    p.checkAuxPreds = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkMaxIters = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkNameOff = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkNameLen = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkUriOff = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkUriLen = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkLine = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkCol = stdAlloc(p.checkCap * 4) as ptr<i32>;
    p.checkOutcomes = stdAlloc(p.checkCap * 4) as ptr<i32>;

    p.findingCount = 0;
    p.findingCap = 32;
    p.findings = stdAlloc(p.findingCap * (sizeof(VerifyFinding) as i32)) as ptr<VerifyFinding>;

    p.sarif = SarifReporter.create(
      "ModelScript FormalVerifyPipeline" as usize,
      32,
      "0.1.0" as usize,
      5,
      p.pool
    );
    p.ctrf = CtrfReporter.create(
      "modelscript-verify" as usize,
      18,
      "0.1.0" as usize,
      5,
      p.pool
    );

    p.lastReport = VerifyReport {
      totalChecks: 0,
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      inconclusiveCount: 0,
      findingCount: 0,
      allSafe: true,
      level: level,
      findingsPtr: p.findings,
    };
    return p;
  }

  export dispose(): void {
    if ((this.sarif as usize) != 0) this.sarif.dispose();
    if ((this.ctrf as usize) != 0) this.ctrf.dispose();
    if (this.ownsPool && (this.pool as usize) != 0) {
      this.pool.dispose();
      this.pool = 0 as ptr<ScratchPool>;
    }
  }

  ensureCheckCap(): void {
    if (this.checkCount < this.checkCap) return;
    let nc: i32 = this.checkCap * 2;
    let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nh: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
    let na: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
    let nap: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nmi: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nno: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nnl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nuo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nul: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nln: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ncl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let noc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.checkCount; i += 1) {
      nk[i] = this.checkKinds[i];
      nh[i] = this.checkHandles[i];
      na[i] = this.checkAuxHandles[i];
      nap[i] = this.checkAuxPreds[i];
      nmi[i] = this.checkMaxIters[i];
      nno[i] = this.checkNameOff[i];
      nnl[i] = this.checkNameLen[i];
      nuo[i] = this.checkUriOff[i];
      nul[i] = this.checkUriLen[i];
      nln[i] = this.checkLine[i];
      ncl[i] = this.checkCol[i];
      noc[i] = this.checkOutcomes[i];
    }
    this.checkKinds = nk;
    this.checkHandles = nh;
    this.checkAuxHandles = na;
    this.checkAuxPreds = nap;
    this.checkMaxIters = nmi;
    this.checkNameOff = nno;
    this.checkNameLen = nnl;
    this.checkUriOff = nuo;
    this.checkUriLen = nul;
    this.checkLine = nln;
    this.checkCol = ncl;
    this.checkOutcomes = noc;
    this.checkCap = nc;
  }

  export addCheck(
    kind: VerifyCheckKind,
    namePtr: usize,
    nameLen: i32,
    handle: usize,
    maxIters: i32,
    uriPtr: usize,
    uriLen: i32,
    line: i32
  ): VerifyCheckId {
    this.ensureCheckCap();
    let idx: i32 = this.checkCount;
    this.checkKinds[idx] = kind as i32;
    this.checkHandles[idx] = handle;
    this.checkAuxHandles[idx] = 0;
    this.checkAuxPreds[idx] = 0;
    this.checkMaxIters[idx] = maxIters if maxIters > 0 else 64;
    let nPtr: usize = namePtr if namePtr != 0 else ("verify-check" as usize);
    let nLen: i32 = nameLen if namePtr != 0 else vpCstrLen(nPtr);
    vpStoreText(this.textBuf, nPtr, nLen, this.checkNameOff, this.checkNameLen, idx);
    let uPtr: usize = uriPtr if uriPtr != 0 else ("model.ms" as usize);
    let uLen: i32 = uriLen if uriPtr != 0 else vpCstrLen(uPtr);
    vpStoreText(this.textBuf, uPtr, uLen, this.checkUriOff, this.checkUriLen, idx);
    this.checkLine[idx] = line if line > 0 else 1;
    this.checkCol[idx] = 1;
    this.checkOutcomes[idx] = VerifyOutcome.CheckSkipped as i32;
    this.checkCount = idx + 1;
    return idx as VerifyCheckId;
  }

  export addAiCheck(
    namePtr: usize,
    nameLen: i32,
    state: ptr<ReducedProductState>,
    forbidden: ptr<ReducedProductState>,
    uriPtr: usize,
    uriLen: i32,
    line: i32
  ): VerifyCheckId {
    let id: VerifyCheckId = this.addCheck(
      VerifyCheckKind.AiReducedProduct, namePtr, nameLen, state as usize, 1, uriPtr, uriLen, line
    );
    this.checkAuxHandles[id as i32] = forbidden as usize;
    return id;
  }

  export addLraCheck(
    namePtr: usize,
    nameLen: i32,
    lra: ptr<LraSimplex>,
    maxPivots: i32,
    uriPtr: usize,
    uriLen: i32,
    line: i32
  ): VerifyCheckId {
    return this.addCheck(
      VerifyCheckKind.LraLinear, namePtr, nameLen, lra as usize, maxPivots, uriPtr, uriLen, line
    );
  }

  export addChcCheck(
    namePtr: usize,
    nameLen: i32,
    chc: ptr<ChcSystem>,
    maxDepth: i32,
    uriPtr: usize,
    uriLen: i32,
    line: i32
  ): VerifyCheckId {
    return this.addCheck(
      VerifyCheckKind.ChcSpacer, namePtr, nameLen, chc as usize, maxDepth, uriPtr, uriLen, line
    );
  }

  export setChcAiRefiner(
    checkId: VerifyCheckId,
    rp: ptr<ReducedProductState>,
    pred: PredId
  ): void {
    let cid: i32 = checkId as i32;
    if (cid < 0 || cid >= this.checkCount) return;
    this.checkAuxHandles[cid] = rp as usize;
    this.checkAuxPreds[cid] = pred as i32;
  }

  export addPdrCheck(
    namePtr: usize,
    nameLen: i32,
    pdr: ptr<PdrEngine>,
    maxDepth: i32,
    uriPtr: usize,
    uriLen: i32,
    line: i32
  ): VerifyCheckId {
    return this.addCheck(
      VerifyCheckKind.PdrReachability, namePtr, nameLen, pdr as usize, maxDepth, uriPtr, uriLen, line
    );
  }

  export addNlsatCheck(
    namePtr: usize,
    nameLen: i32,
    nlsat: ptr<NlsatSolver>,
    maxIters: i32,
    uriPtr: usize,
    uriLen: i32,
    line: i32
  ): VerifyCheckId {
    return this.addCheck(
      VerifyCheckKind.NlsatNonlinear, namePtr, nameLen, nlsat as usize, maxIters, uriPtr, uriLen, line
    );
  }

  pushFinding(
    checkId: VerifyCheckId,
    kind: VerifyCheckKind,
    outcome: VerifyOutcome,
    severity: DiagSeverity,
    ruleCstr: usize,
    msgCstr: usize,
    uriPtr: usize,
    uriLen: i32,
    line: i32,
    col: i32,
    hasMargin: bool,
    margin: f64
  ): VerifyFindingId {
    if (this.findingCount >= this.findingCap) {
      let nc: i32 = this.findingCap * 2;
      let nf: ptr<VerifyFinding> = stdAlloc(nc * (sizeof(VerifyFinding) as i32)) as ptr<VerifyFinding>;
      for (let i: i32 = 0; i < this.findingCount; i += 1) {
        nf[i] = this.findings[i];
      }
      this.findings = nf;
      this.findingCap = nc;
    }
    let idx: i32 = this.findingCount;
    let rLen: i32 = vpCstrLen(ruleCstr);
    let mLen: i32 = vpCstrLen(msgCstr);
    this.findings[idx] = VerifyFinding {
      id: idx as VerifyFindingId,
      checkId: checkId,
      kind: kind,
      outcome: outcome,
      severity: severity,
      ruleIdPtr: ruleCstr,
      ruleIdLen: rLen,
      msgPtr: msgCstr,
      msgLen: mLen,
      uriPtr: uriPtr,
      uriLen: uriLen,
      startLine: line,
      startCol: col,
      margin: margin,
      hasMargin: hasMargin,
    };
    this.findingCount = idx + 1;

    let rIdx: i32 = this.sarif.addResult(
      ruleCstr,
      rLen,
      severity,
      msgCstr,
      mLen,
      uriPtr,
      uriLen,
      line,
      col,
      line,
      col + 1
    );
    this.sarif.setResultCompliance(rIdx, 0, 0, 0, 0, 0, 0, hasMargin, margin);
    return idx as VerifyFindingId;
  }

  export runAll(): VerifyReport {
    this.findingCount = 0;
    this.sarif = SarifReporter.create(
      "ModelScript FormalVerifyPipeline" as usize,
      32,
      "0.1.0" as usize,
      5,
      this.pool
    );
    this.ctrf = CtrfReporter.create(
      "modelscript-verify" as usize,
      18,
      "0.1.0" as usize,
      5,
      this.pool
    );

    let passed: i32 = 0;
    let failed: i32 = 0;
    let skipped: i32 = 0;
    let inconc: i32 = 0;
    let tBase: usize = stdBufDataPtr(this.textBuf);

    for (let i: i32 = 0; i < this.checkCount; i += 1) {
      let kind: VerifyCheckKind = this.checkKinds[i] as VerifyCheckKind;
      let handle: usize = this.checkHandles[i];
      let aux: usize = this.checkAuxHandles[i];
      let maxIt: i32 = this.checkMaxIters[i];
      let namePtr: usize = tBase + (this.checkNameOff[i] as usize) if this.checkNameOff[i] >= 0 else 0;
      let nameLen: i32 = this.checkNameLen[i];
      let uriPtr: usize = tBase + (this.checkUriOff[i] as usize) if this.checkUriOff[i] >= 0 else 0;
      let uriLen: i32 = this.checkUriLen[i];
      let line: i32 = this.checkLine[i];
      let col: i32 = this.checkCol[i];

      if (!vpLevelAllows(this.level, kind) || handle == 0) {
        this.checkOutcomes[i] = VerifyOutcome.CheckSkipped as i32;
        skipped += 1;
        let skipMsg: usize = "Check skipped by verification level." as usize;
        this.ctrf.addTest(namePtr, nameLen, TestOutcome.Skipped, 0, skipMsg, vpCstrLen(skipMsg));
        continue;
      }

      let outcome: VerifyOutcome = VerifyOutcome.CheckInconclusive;
      let ruleStr: usize = "MSC-VERIFY-GENERAL" as usize;
      let msgStr: usize = "Verification completed." as usize;
      let sev: DiagSeverity = DiagSeverity.None;
      let hasM: bool = false;
      let mVal: f64 = 0.0;

      switch (kind) {
        AiReducedProduct => {
          let rp: ptr<ReducedProductState> = handle as ptr<ReducedProductState>;
          if (aux != 0) {
            let forb: ptr<ReducedProductState> = aux as ptr<ReducedProductState>;
            let inter: ptr<ReducedProductState> = rp.meet(forb);
            if (inter.isBottom()) {
              outcome = VerifyOutcome.CheckSafe;
              msgStr = "AI reduced product proved forbidden region unreachable." as usize;
            } else {
              outcome = VerifyOutcome.CheckCounterexample;
              sev = DiagSeverity.Error;
              ruleStr = "MSC-VERIFY-ALGO-DEFECT" as usize;
              msgStr = "AI reduced product intersects forbidden state region." as usize;
            }
          } else {
            let issue: i32 = vpCheckAiStateIssues(rp);
            if (issue == 0) {
              outcome = VerifyOutcome.CheckSafe;
              msgStr = "AI reduced product state is consistent, clean, and finite." as usize;
            } else if (issue == 2) {
              outcome = VerifyOutcome.CheckCounterexample;
              sev = DiagSeverity.Error;
              ruleStr = "MSC-VERIFY-ALGO-DEFECT" as usize;
              msgStr = "AI reduced product detected taint or floating-point NaN/Inf defect." as usize;
            } else {
              outcome = VerifyOutcome.CheckCounterexample;
              sev = DiagSeverity.Error;
              ruleStr = "MSC-VERIFY-ALGO-DEFECT" as usize;
              msgStr = "AI reduced product collapsed to bottom (inconsistent bounds)." as usize;
            }
          }
        },

        LraLinear => {
          let lra: ptr<LraSimplex> = handle as ptr<LraSimplex>;
          let st: LraStatus = lra.checkSat(maxIt);
          if (st == LraStatus.Unsat) {
            outcome = VerifyOutcome.CheckSafe;
            msgStr = "LRA simplex proved safety property (violation UNSAT)." as usize;
          } else if (st == LraStatus.Sat) {
            outcome = VerifyOutcome.CheckCounterexample;
            sev = DiagSeverity.Error;
            ruleStr = "MSC-VERIFY-GENERAL" as usize;
            msgStr = "LRA simplex found satisfying counterexample." as usize;
          } else {
            outcome = VerifyOutcome.CheckInconclusive;
            sev = DiagSeverity.Warning;
            ruleStr = "MSC-VERIFY-ALGO-UNPROVEN" as usize;
            msgStr = "LRA simplex reached pivot budget without conclusion." as usize;
          }
        },

        ChcSpacer => {
          let chc: ptr<ChcSystem> = handle as ptr<ChcSystem>;
          let sp: ptr<SpacerSolver> = SpacerSolver.create(chc, maxIt);
          let v: ChcVerdict = sp.refineWithAi(aux as ptr<ReducedProductState>, this.checkAuxPreds[i] as PredId) if aux != 0 else sp.check();
          if (v == ChcVerdict.Safe) {
            outcome = VerifyOutcome.CheckSafe;
            msgStr = "CHC/Spacer proved inductive invariant safe." as usize;
          } else if (v == ChcVerdict.Unsafe) {
            outcome = VerifyOutcome.CheckCounterexample;
            sev = DiagSeverity.Error;
            ruleStr = "MSC-VERIFY-FLOWPIPE-UNSAFE" as usize;
            msgStr = "CHC/Spacer synthesized counterexample trace." as usize;
            hasM = true;
            mVal = -(sp.getCexLen() as f64);
          } else {
            outcome = VerifyOutcome.CheckInconclusive;
            sev = DiagSeverity.Warning;
            ruleStr = "MSC-VERIFY-ALGO-UNPROVEN" as usize;
            msgStr = "CHC/Spacer did not converge within max depth." as usize;
          }
        },

        PdrReachability => {
          let pdr: ptr<PdrEngine> = handle as ptr<PdrEngine>;
          let v: ChcVerdict = pdr.checkSymbolic(maxIt);
          if (v == ChcVerdict.Safe) {
            outcome = VerifyOutcome.CheckSafe;
            msgStr = "IC3/PDR proved forbidden states unreachable." as usize;
          } else if (v == ChcVerdict.Unsafe) {
            outcome = VerifyOutcome.CheckCounterexample;
            sev = DiagSeverity.Error;
            ruleStr = "MSC-VERIFY-STATE-DEADLOCK" as usize;
            msgStr = "IC3/PDR reached forbidden state." as usize;
            hasM = true;
            mVal = -(pdr.getTraceLen() as f64);
          } else {
            outcome = VerifyOutcome.CheckInconclusive;
            sev = DiagSeverity.Warning;
            ruleStr = "MSC-VERIFY-ALGO-UNPROVEN" as usize;
            msgStr = "IC3/PDR reached max frame depth without convergence." as usize;
          }
        },

        NlsatNonlinear => {
          let nl: ptr<NlsatSolver> = handle as ptr<NlsatSolver>;
          let st: NlsatStatus = nl.solve(maxIt);
          if (st == NlsatStatus.Unsat) {
            outcome = VerifyOutcome.CheckSafe;
            msgStr = "NLSAT CAD prover proved nonlinear query UNSAT (safe)." as usize;
          } else if (st == NlsatStatus.Sat) {
            outcome = VerifyOutcome.CheckCounterexample;
            sev = DiagSeverity.Error;
            ruleStr = "MSC-VERIFY-GENERAL" as usize;
            msgStr = "NLSAT CAD prover found nonlinear counterexample." as usize;
          } else {
            outcome = VerifyOutcome.CheckInconclusive;
            sev = DiagSeverity.Warning;
            ruleStr = "MSC-VERIFY-ALGO-UNPROVEN" as usize;
            msgStr = "NLSAT CAD prover returned unknown." as usize;
          }
        },

        _ => {
          outcome = VerifyOutcome.CheckInconclusive;
          sev = DiagSeverity.Warning;
          ruleStr = "MSC-VERIFY-ALGO-UNPROVEN" as usize;
          msgStr = "Unknown verification check kind." as usize;
        }
      }

      this.checkOutcomes[i] = outcome as i32;
      switch (outcome) {
        CheckSafe => {
          passed += 1;
          this.ctrf.addTest(namePtr, nameLen, TestOutcome.Passed, 1, msgStr, vpCstrLen(msgStr));
        },
        CheckCounterexample => {
          failed += 1;
          this.pushFinding(i as VerifyCheckId, kind, outcome, sev, ruleStr, msgStr, uriPtr, uriLen, line, col, hasM, mVal);
          this.ctrf.addTest(namePtr, nameLen, TestOutcome.Failed, 1, msgStr, vpCstrLen(msgStr));
        },
        CheckInconclusive => {
          inconc += 1;
          this.pushFinding(i as VerifyCheckId, kind, outcome, sev, ruleStr, msgStr, uriPtr, uriLen, line, col, hasM, mVal);
          this.ctrf.addTest(namePtr, nameLen, TestOutcome.Pending, 1, msgStr, vpCstrLen(msgStr));
        },
        _ => {
          skipped += 1;
          this.ctrf.addTest(namePtr, nameLen, TestOutcome.Skipped, 0, msgStr, vpCstrLen(msgStr));
        }
      }
    }

    this.lastReport = VerifyReport {
      totalChecks: this.checkCount,
      passedCount: passed,
      failedCount: failed,
      skippedCount: skipped,
      inconclusiveCount: inconc,
      findingCount: this.findingCount,
      allSafe: failed == 0 && inconc == 0,
      level: this.level,
      findingsPtr: this.findings,
    };
    return this.lastReport;
  }

  export exportSarif(outBuf: ptr<StdBuf>): i32 {
    return this.sarif.formatSarif(outBuf);
  }

  export exportCtrf(outBuf: ptr<StdBuf>): i32 {
    return this.ctrf.formatCtrf(outBuf);
  }
}
