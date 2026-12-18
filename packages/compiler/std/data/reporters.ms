// SPDX-License-Identifier: AGPL-3.0-or-later
// OASIS SARIF 2.1.0 & Common Test Report Format (CTRF 0.0.1) + JUnit XML Reporters.
// Ported from packages/runtime/src/util/{sarif_reporter,ctrf_reporter}.ts.

import { cstrLen } from "../core/mem";
import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { isFiniteF64, isNaNF64 } from "../math/elementary";
import {
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../text/buf";

export enum DiagSeverity {
  Error = 0,
  Warning = 1,
  Note = 2,
  None = 3
}

export enum TestOutcome {
  Passed = 0,
  Failed = 1,
  Pending = 2,
  Skipped = 3
}

// ============================================================================
// Shared JSON / XML Formatting Helpers (using StdBuf + ScratchPool)
// ============================================================================

function diagSeverityStr(sev: DiagSeverity): ptr<u8> {
  switch (sev) {
    Error => { return "error" as ptr<u8>; },
    Warning => { return "warning" as ptr<u8>; },
    Note => { return "note" as ptr<u8>; },
    None => { return "none" as ptr<u8>; },
    _ => { return "error" as ptr<u8>; }
  }
}

function testOutcomeStr(out: TestOutcome): ptr<u8> {
  switch (out) {
    Passed => { return "passed" as ptr<u8>; },
    Failed => { return "failed" as ptr<u8>; },
    Pending => { return "pending" as ptr<u8>; },
    Skipped => { return "skipped" as ptr<u8>; },
    _ => { return "failed" as ptr<u8>; }
  }
}

function hexLower(n: i32): i32 {
  let d: i32 = n & 15;
  return 48 + d if d < 10 else 87 + d;
}

function bufPushJsonStr(bPtr: usize, ptr: usize, len: i32): void {
  stdBufByte(bPtr, 34); // '"'
  if (ptr != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(ptr + (i as usize)) as i32;
      if (c == 34) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 34);
      } else if (c == 92) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 92);
      } else if (c == 8) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 98);
      } else if (c == 12) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 102);
      } else if (c == 10) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 110);
      } else if (c == 13) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 114);
      } else if (c == 9) {
        stdBufByte(bPtr, 92); stdBufByte(bPtr, 116);
      } else if (c < 32) {
        stdBufByte(bPtr, 92);
        stdBufByte(bPtr, 117);
        stdBufByte(bPtr, 48);
        stdBufByte(bPtr, 48);
        stdBufByte(bPtr, hexLower(c >> 4));
        stdBufByte(bPtr, hexLower(c));
      } else {
        stdBufByte(bPtr, c);
      }
    }
  }
  stdBufByte(bPtr, 34); // '"'
}

function bufPushJsonKey(bPtr: usize, keyCstr: ptr<u8>): void {
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, keyCstr);
  stdBufByte(bPtr, 34);
  stdBufByte(bPtr, 58);
}

function bufPushJsonKeyValCstr(bPtr: usize, keyCstr: ptr<u8>, valCstr: ptr<u8>): void {
  bufPushJsonKey(bPtr, keyCstr);
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, valCstr);
  stdBufByte(bPtr, 34);
}

function bufPushXmlEscaped(bPtr: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 38) {
      stdBufStr(bPtr, "&amp;" as ptr<u8>);
    } else if (c == 60) {
      stdBufStr(bPtr, "&lt;" as ptr<u8>);
    } else if (c == 62) {
      stdBufStr(bPtr, "&gt;" as ptr<u8>);
    } else if (c == 34) {
      stdBufStr(bPtr, "&quot;" as ptr<u8>);
    } else if (c == 39) {
      stdBufStr(bPtr, "&apos;" as ptr<u8>);
    } else {
      stdBufByte(bPtr, c);
    }
  }
}

function bufPushI64(bPtr: usize, val: i64): void {
  if (val == 0) {
    stdBufByte(bPtr, 48);
    return;
  }
  let v: i64 = val;
  if (v < 0) {
    stdBufByte(bPtr, 45);
    v = -v;
  }
  let pow10: i64 = 1;
  while (pow10 <= v / 10) pow10 = pow10 * 10;
  while (pow10 > 0) {
    let d: i32 = (v / pow10) as i32;
    stdBufByte(bPtr, 48 + d);
    v = v - (d as i64) * pow10;
    pow10 = pow10 / 10;
  }
}

function bufPushF64(bPtr: usize, val: f64, pool: ptr<ScratchPool>): void {
  if (isNaNF64(val) || !isFiniteF64(val)) {
    stdBufStr(bPtr, "null" as ptr<u8>);
    return;
  }
  if (val == 0.0) {
    stdBufByte(bPtr, 48);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(bPtr, 45);
    v = -v;
  }
  let exp10: i32 = 0;
  let useExp: bool = v >= 1.0e15 || v < 1.0e-4;
  if (useExp) {
    while (v >= 10.0) { v = v / 10.0; exp10 += 1; }
    while (v < 1.0) { v = v * 10.0; exp10 -= 1; }
  }
  let intPart: i64 = v as i64;
  let frac: f64 = v - (intPart as f64);
  bufPushI64(bPtr, intPart);

  with (scratchScope(pool)) {
    let digits: ptr<u8> = pool.allocU8(16);
    let lastNonZero: i32 = -1;
    for (let i: i32 = 0; i < 12; i += 1) {
      frac = frac * 10.0;
      let d: i32 = frac as i32;
      if (d < 0) d = 0;
      if (d > 9) d = 9;
      frac = frac - (d as f64);
      digits[i] = (48 + d) as u8;
      if (d != 0) lastNonZero = i;
    }
    if (lastNonZero >= 0) {
      stdBufByte(bPtr, 46); // '.'
      for (let i: i32 = 0; i <= lastNonZero; i += 1) {
        stdBufByte(bPtr, digits[i] as i32);
      }
    }
  }

  if (useExp) {
    stdBufByte(bPtr, 101); // 'e'
    if (exp10 >= 0) stdBufByte(bPtr, 43);
    stdBufI32(bPtr, exp10);
  }
}

function storeSlice(textBuf: usize, p: usize, len: i32, outOff: ptr<i32>, outLen: ptr<i32>, idx: i32): void {
  if (p == 0 || len <= 0) {
    outOff[idx] = -1;
    outLen[idx] = 0;
    return;
  }
  outOff[idx] = stdBufLen(textBuf);
  outLen[idx] = len;
  stdBufSlice(textBuf, p, len);
}

function sliceEqBytes(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  for (let i: i32 = 0; i < aLen; i += 1) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) return false;
  }
  return true;
}

// ============================================================================
// OASIS SARIF v2.1.0 Reporter (SoA layout)
// ============================================================================

export struct SarifReporter {
  textBuf: usize;
  pool: ptr<ScratchPool>;
  ownsPool: bool;

  toolNameOff: i32;
  toolNameLen: i32;
  toolVerOff: i32;
  toolVerLen: i32;
  infoUriOff: i32;
  infoUriLen: i32;
  defaultTargetOff: i32;
  defaultTargetLen: i32;

  // SoA Rules
  ruleCount: i32;
  ruleCap: i32;
  ruleIdOff: ptr<i32>;
  ruleIdLen: ptr<i32>;
  ruleNameOff: ptr<i32>;
  ruleNameLen: ptr<i32>;
  ruleDescOff: ptr<i32>;
  ruleDescLen: ptr<i32>;
  ruleLevel: ptr<i32>; // DiagSeverity

  // SoA Results
  resCount: i32;
  resCap: i32;
  resRuleOff: ptr<i32>;
  resRuleLen: ptr<i32>;
  resSeverity: ptr<i32>; // DiagSeverity
  resMsgOff: ptr<i32>;
  resMsgLen: ptr<i32>;
  resUriOff: ptr<i32>;
  resUriLen: ptr<i32>;
  resStartLine: ptr<i32>;
  resStartCol: ptr<i32>;
  resEndLine: ptr<i32>;
  resEndCol: ptr<i32>;
  resStageOff: ptr<i32>;
  resStageLen: ptr<i32>;
  resStdOff: ptr<i32>;
  resStdLen: ptr<i32>;
  resClauseOff: ptr<i32>;
  resClauseLen: ptr<i32>;
  resHasMargin: ptr<u8>;
  resMargin: ptr<f64>;

  export create(
    toolNamePtr: usize,
    toolNameLen: i32,
    versionPtr: usize,
    versionLen: i32,
    pool: ptr<ScratchPool>
  ): ptr<SarifReporter> {
    let r: ptr<SarifReporter> = stdAlloc(sizeof(SarifReporter) as i32) as ptr<SarifReporter>;
    r.textBuf = stdBufNew(2048);
    if ((pool as usize) == 0) {
      r.pool = scratchPoolNew(4096);
      r.ownsPool = true;
    } else {
      r.pool = pool;
      r.ownsPool = false;
    }

    let tnPtr: usize = toolNamePtr if toolNamePtr != 0 else ("ModelScript Formal Verifier" as usize);
    let tnLen: i32 = toolNameLen if toolNamePtr != 0 else cstrLen(tnPtr);
    r.toolNameOff = stdBufLen(r.textBuf);
    r.toolNameLen = tnLen;
    stdBufSlice(r.textBuf, tnPtr, tnLen);

    let tvPtr: usize = versionPtr if versionPtr != 0 else ("0.1.0" as usize);
    let tvLen: i32 = versionLen if versionPtr != 0 else cstrLen(tvPtr);
    r.toolVerOff = stdBufLen(r.textBuf);
    r.toolVerLen = tvLen;
    stdBufSlice(r.textBuf, tvPtr, tvLen);

    let uriP: usize = "https://modelscript.dev/docs/formal-verification" as usize;
    let uriL: i32 = cstrLen(uriP);
    r.infoUriOff = stdBufLen(r.textBuf);
    r.infoUriLen = uriL;
    stdBufSlice(r.textBuf, uriP, uriL);

    let tgtP: usize = "workspace" as usize;
    let tgtL: i32 = cstrLen(tgtP);
    r.defaultTargetOff = stdBufLen(r.textBuf);
    r.defaultTargetLen = tgtL;
    stdBufSlice(r.textBuf, tgtP, tgtL);

    r.ruleCount = 0;
    r.ruleCap = 32;
    r.ruleIdOff = stdAlloc(32 * 4) as ptr<i32>;
    r.ruleIdLen = stdAlloc(32 * 4) as ptr<i32>;
    r.ruleNameOff = stdAlloc(32 * 4) as ptr<i32>;
    r.ruleNameLen = stdAlloc(32 * 4) as ptr<i32>;
    r.ruleDescOff = stdAlloc(32 * 4) as ptr<i32>;
    r.ruleDescLen = stdAlloc(32 * 4) as ptr<i32>;
    r.ruleLevel = stdAlloc(32 * 4) as ptr<i32>;

    r.resCount = 0;
    r.resCap = 32;
    r.resRuleOff = stdAlloc(32 * 4) as ptr<i32>;
    r.resRuleLen = stdAlloc(32 * 4) as ptr<i32>;
    r.resSeverity = stdAlloc(32 * 4) as ptr<i32>;
    r.resMsgOff = stdAlloc(32 * 4) as ptr<i32>;
    r.resMsgLen = stdAlloc(32 * 4) as ptr<i32>;
    r.resUriOff = stdAlloc(32 * 4) as ptr<i32>;
    r.resUriLen = stdAlloc(32 * 4) as ptr<i32>;
    r.resStartLine = stdAlloc(32 * 4) as ptr<i32>;
    r.resStartCol = stdAlloc(32 * 4) as ptr<i32>;
    r.resEndLine = stdAlloc(32 * 4) as ptr<i32>;
    r.resEndCol = stdAlloc(32 * 4) as ptr<i32>;
    r.resStageOff = stdAlloc(32 * 4) as ptr<i32>;
    r.resStageLen = stdAlloc(32 * 4) as ptr<i32>;
    r.resStdOff = stdAlloc(32 * 4) as ptr<i32>;
    r.resStdLen = stdAlloc(32 * 4) as ptr<i32>;
    r.resClauseOff = stdAlloc(32 * 4) as ptr<i32>;
    r.resClauseLen = stdAlloc(32 * 4) as ptr<i32>;
    r.resHasMargin = stdAlloc(32) as ptr<u8>;
    r.resMargin = stdAlloc(32 * 8) as ptr<f64>;

    r.addDefaultRules();
    return r;
  }

  export dispose(): void {
    if (this.ownsPool && (this.pool as usize) != 0) {
      this.pool.dispose();
      this.pool = 0 as ptr<ScratchPool>;
    }
  }

  export setDefaultTarget(uriPtr: usize, uriLen: i32): void {
    if (uriPtr == 0 || uriLen <= 0) return;
    this.defaultTargetOff = stdBufLen(this.textBuf);
    this.defaultTargetLen = uriLen;
    stdBufSlice(this.textBuf, uriPtr, uriLen);
  }

  ensureRuleCap(): void {
    if (this.ruleCount < this.ruleCap) return;
    let nc: i32 = this.ruleCap * 2;
    let nIdO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nIdL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nNmO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nNmL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDsO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDsL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nLv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.ruleCount; i += 1) {
      nIdO[i] = this.ruleIdOff[i]; nIdL[i] = this.ruleIdLen[i];
      nNmO[i] = this.ruleNameOff[i]; nNmL[i] = this.ruleNameLen[i];
      nDsO[i] = this.ruleDescOff[i]; nDsL[i] = this.ruleDescLen[i];
      nLv[i] = this.ruleLevel[i];
    }
    this.ruleIdOff = nIdO; this.ruleIdLen = nIdL;
    this.ruleNameOff = nNmO; this.ruleNameLen = nNmL;
    this.ruleDescOff = nDsO; this.ruleDescLen = nDsL;
    this.ruleLevel = nLv;
    this.ruleCap = nc;
  }

  ensureResultCap(): void {
    if (this.resCount < this.resCap) return;
    let nc: i32 = this.resCap * 2;
    let nRo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nRl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nUo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nUl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nEl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nEc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nStO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nStL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSdO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSdL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nClO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nClL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nHm: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nMg: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;

    for (let i: i32 = 0; i < this.resCount; i += 1) {
      nRo[i] = this.resRuleOff[i]; nRl[i] = this.resRuleLen[i];
      nSv[i] = this.resSeverity[i];
      nMo[i] = this.resMsgOff[i]; nMl[i] = this.resMsgLen[i];
      nUo[i] = this.resUriOff[i]; nUl[i] = this.resUriLen[i];
      nSl[i] = this.resStartLine[i]; nSc[i] = this.resStartCol[i];
      nEl[i] = this.resEndLine[i]; nEc[i] = this.resEndCol[i];
      nStO[i] = this.resStageOff[i]; nStL[i] = this.resStageLen[i];
      nSdO[i] = this.resStdOff[i]; nSdL[i] = this.resStdLen[i];
      nClO[i] = this.resClauseOff[i]; nClL[i] = this.resClauseLen[i];
      nHm[i] = this.resHasMargin[i]; nMg[i] = this.resMargin[i];
    }
    this.resRuleOff = nRo; this.resRuleLen = nRl;
    this.resSeverity = nSv;
    this.resMsgOff = nMo; this.resMsgLen = nMl;
    this.resUriOff = nUo; this.resUriLen = nUl;
    this.resStartLine = nSl; this.resStartCol = nSc;
    this.resEndLine = nEl; this.resEndCol = nEc;
    this.resStageOff = nStO; this.resStageLen = nStL;
    this.resStdOff = nSdO; this.resStdLen = nSdL;
    this.resClauseOff = nClO; this.resClauseLen = nClL;
    this.resHasMargin = nHm; this.resMargin = nMg;
    this.resCap = nc;
  }

  export hasRule(idPtr: usize, idLen: i32): bool {
    let base: usize = stdBufDataPtr(this.textBuf);
    for (let i: i32 = 0; i < this.ruleCount; i += 1) {
      if (sliceEqBytes(base + (this.ruleIdOff[i] as usize), this.ruleIdLen[i], idPtr, idLen)) {
        return true;
      }
    }
    return false;
  }

  export addRule(
    idPtr: usize,
    idLen: i32,
    namePtr: usize,
    nameLen: i32,
    descPtr: usize,
    descLen: i32,
    level: DiagSeverity
  ): i32 {
    if (this.hasRule(idPtr, idLen)) return -1;
    this.ensureRuleCap();
    let idx: i32 = this.ruleCount;
    storeSlice(this.textBuf, idPtr, idLen, this.ruleIdOff, this.ruleIdLen, idx);
    storeSlice(this.textBuf, namePtr, nameLen, this.ruleNameOff, this.ruleNameLen, idx);
    storeSlice(this.textBuf, descPtr, descLen, this.ruleDescOff, this.ruleDescLen, idx);
    this.ruleLevel[idx] = level as i32;
    this.ruleCount = idx + 1;
    return idx;
  }

  addRuleCstr(idC: usize, nameC: usize, descC: usize, level: DiagSeverity): void {
    this.addRule(idC, cstrLen(idC), nameC, cstrLen(nameC), descC, cstrLen(descC), level);
  }

  export addDefaultRules(): void {
    this.addRuleCstr(
      "MSC-VERIFY-DECISION-GAP" as usize,
      "DecisionTableUncoveredGap" as usize,
      "Uncovered operational gap in decision table logic." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-DECISION-OVERLAP" as usize,
      "DecisionTableNonDeterministicOverlap" as usize,
      "Non-deterministic overlapping branches in decision table logic." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-CONTRACT-VIOLATION" as usize,
      "ContractRefinementViolation" as usize,
      "Assume-Guarantee contract compatibility or refinement failure." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-STATE-DEADLOCK" as usize,
      "StateMachineDeadlockOrSoundnessViolation" as usize,
      "Deadlock, unreachable state, or activity workflow soundness violation." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-FLOWPIPE-UNSAFE" as usize,
      "ReachabilityFlowpipeSafetyViolation" as usize,
      "Continuous or hybrid reachability tube violates invariant safety bounds." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-BARRIER-FAILURE" as usize,
      "BarrierCertificateInfeasible" as usize,
      "Sum-of-squares barrier or Lyapunov certificate could not be synthesized." as usize,
      DiagSeverity.Warning
    );
    this.addRuleCstr(
      "MSC-VERIFY-TRAJECTORY-VIOLATION" as usize,
      "TrajectoryRequirementViolation" as usize,
      "Dynamic simulation trajectory violates a formal requirement constraint." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-CAD-COLLISION" as usize,
      "AssemblyClearanceCollision" as usize,
      "Geometric collision or clearance violation between physical parts." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-ALGO-DEFECT" as usize,
      "AlgorithmicDefiniteRunTimeError" as usize,
      "Definite run-time defect formally proven." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-ALGO-UNPROVEN" as usize,
      "AlgorithmicUnprovenCondition" as usize,
      "Potential run-time error could not be formally proven safe." as usize,
      DiagSeverity.Warning
    );
    this.addRuleCstr(
      "MSC-VERIFY-GENERAL" as usize,
      "FormalVerificationViolation" as usize,
      "Formal verification safety violation." as usize,
      DiagSeverity.Error
    );
    this.addRuleCstr(
      "MSC-VERIFY-STANDARD-COMPLIANCE" as usize,
      "StandardComplianceViolation" as usize,
      "Engineering model violates an external standard requirement or code clause." as usize,
      DiagSeverity.Error
    );
  }

  export addResult(
    ruleIdPtr: usize,
    ruleIdLen: i32,
    severity: DiagSeverity,
    msgPtr: usize,
    msgLen: i32,
    uriPtr: usize,
    uriLen: i32,
    startLine: i32,
    startCol: i32,
    endLine: i32,
    endCol: i32
  ): i32 {
    this.ensureResultCap();
    let idx: i32 = this.resCount;
    let rPtr: usize = ruleIdPtr if ruleIdPtr != 0 else ("MSC-VERIFY-GENERAL" as usize);
    let rLen: i32 = ruleIdLen if ruleIdPtr != 0 else cstrLen(rPtr);
    storeSlice(this.textBuf, rPtr, rLen, this.resRuleOff, this.resRuleLen, idx);
    this.resSeverity[idx] = severity as i32;
    storeSlice(this.textBuf, msgPtr, msgLen, this.resMsgOff, this.resMsgLen, idx);
    storeSlice(this.textBuf, uriPtr, uriLen, this.resUriOff, this.resUriLen, idx);
    this.resStartLine[idx] = startLine;
    this.resStartCol[idx] = startCol if startCol > 0 else 1;
    this.resEndLine[idx] = endLine if endLine > 0 else startLine;
    this.resEndCol[idx] = endCol if endCol > 0 else 80;
    this.resStageOff[idx] = -1;
    this.resStageLen[idx] = 0;
    this.resStdOff[idx] = -1;
    this.resStdLen[idx] = 0;
    this.resClauseOff[idx] = -1;
    this.resClauseLen[idx] = 0;
    this.resHasMargin[idx] = 0u8;
    this.resMargin[idx] = 0.0;
    this.resCount = idx + 1;
    return idx;
  }

  export setResultCompliance(
    idx: i32,
    stagePtr: usize,
    stageLen: i32,
    stdPtr: usize,
    stdLen: i32,
    clausePtr: usize,
    clauseLen: i32,
    hasMargin: bool,
    margin: f64
  ): void {
    if (idx < 0 || idx >= this.resCount) return;
    storeSlice(this.textBuf, stagePtr, stageLen, this.resStageOff, this.resStageLen, idx);
    storeSlice(this.textBuf, stdPtr, stdLen, this.resStdOff, this.resStdLen, idx);
    storeSlice(this.textBuf, clausePtr, clauseLen, this.resClauseOff, this.resClauseLen, idx);
    this.resHasMargin[idx] = (1u8) if hasMargin else (0u8);
    this.resMargin[idx] = margin;
  }

  export resultCount(): i32 {
    return this.resCount;
  }

  export ruleCountTotal(): i32 {
    return this.ruleCount;
  }

  export formatSarif(outBuf: ptr<StdBuf>): i32 {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    let tBase: usize = stdBufDataPtr(this.textBuf);

    stdBufByte(bPtr, 123); // '{'
    bufPushJsonKeyValCstr(bPtr, "$schema" as ptr<u8>, "https://json.schemastore.org/sarif-2.1.0.json" as ptr<u8>);
    stdBufByte(bPtr, 44);
    bufPushJsonKeyValCstr(bPtr, "version" as ptr<u8>, "2.1.0" as ptr<u8>);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "runs" as ptr<u8>);
    stdBufStr(bPtr, "[{" as ptr<u8>);
    bufPushJsonKey(bPtr, "tool" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "driver" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "name" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (this.toolNameOff as usize), this.toolNameLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "version" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (this.toolVerOff as usize), this.toolVerLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "informationUri" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (this.infoUriOff as usize), this.infoUriLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "rules" as ptr<u8>);
    stdBufByte(bPtr, 91);

    for (let i: i32 = 0; i < this.ruleCount; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "id" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (this.ruleIdOff[i] as usize), this.ruleIdLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "name" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (this.ruleNameOff[i] as usize), this.ruleNameLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "shortDescription" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "text" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (this.ruleDescOff[i] as usize), this.ruleDescLen[i]);
      stdBufStr(bPtr, "}," as ptr<u8>);
      bufPushJsonKey(bPtr, "defaultConfiguration" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKeyValCstr(bPtr, "level" as ptr<u8>, diagSeverityStr(this.ruleLevel[i] as DiagSeverity));
      stdBufStr(bPtr, "}}" as ptr<u8>);
    }

    stdBufStr(bPtr, "]}}" as ptr<u8>);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "results" as ptr<u8>);
    stdBufByte(bPtr, 91);

    for (let i: i32 = 0; i < this.resCount; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "ruleId" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (this.resRuleOff[i] as usize), this.resRuleLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKeyValCstr(bPtr, "level" as ptr<u8>, diagSeverityStr(this.resSeverity[i] as DiagSeverity));
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "message" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "text" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (this.resMsgOff[i] as usize), this.resMsgLen[i]);
      stdBufStr(bPtr, "}," as ptr<u8>);
      bufPushJsonKey(bPtr, "locations" as ptr<u8>);
      stdBufStr(bPtr, "[{" as ptr<u8>);
      bufPushJsonKey(bPtr, "physicalLocation" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "artifactLocation" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "uri" as ptr<u8>);
      if (this.resUriOff[i] >= 0 && this.resUriLen[i] > 0) {
        bufPushJsonStr(bPtr, tBase + (this.resUriOff[i] as usize), this.resUriLen[i]);
      } else {
        bufPushJsonStr(bPtr, tBase + (this.defaultTargetOff as usize), this.defaultTargetLen);
      }
      stdBufByte(bPtr, 125); // '}'
      if (this.resStartLine[i] > 0) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "region" as ptr<u8>);
        stdBufByte(bPtr, 123);
        bufPushJsonKey(bPtr, "startLine" as ptr<u8>);
        stdBufI32(bPtr, this.resStartLine[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "startColumn" as ptr<u8>);
        stdBufI32(bPtr, this.resStartCol[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "endLine" as ptr<u8>);
        stdBufI32(bPtr, this.resEndLine[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "endColumn" as ptr<u8>);
        stdBufI32(bPtr, this.resEndCol[i]);
        stdBufByte(bPtr, 125);
      }
      stdBufStr(bPtr, "}}]" as ptr<u8>);

      let hasProps: bool =
        this.resStageOff[i] >= 0 ||
        this.resStdOff[i] >= 0 ||
        this.resClauseOff[i] >= 0 ||
        this.resHasMargin[i] != (0u8);
      if (hasProps) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "properties" as ptr<u8>);
        stdBufByte(bPtr, 123);
        let firstProp: bool = true;
        if (this.resStageOff[i] >= 0) {
          bufPushJsonKey(bPtr, "stage" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (this.resStageOff[i] as usize), this.resStageLen[i]);
          firstProp = false;
        }
        if (this.resStdOff[i] >= 0) {
          if (!firstProp) stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "standard" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (this.resStdOff[i] as usize), this.resStdLen[i]);
          firstProp = false;
        }
        if (this.resClauseOff[i] >= 0) {
          if (!firstProp) stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "clauseId" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (this.resClauseOff[i] as usize), this.resClauseLen[i]);
          firstProp = false;
        }
        if (this.resHasMargin[i] != (0u8)) {
          if (!firstProp) stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "margin" as ptr<u8>);
          bufPushF64(bPtr, this.resMargin[i], this.pool);
        }
        stdBufByte(bPtr, 125);
      }
      stdBufByte(bPtr, 125);
    }

    stdBufStr(bPtr, "]}]}" as ptr<u8>);
    return stdBufLen(bPtr) - startLen;
  }
}

// ============================================================================
// Common Test Report Format (CTRF 0.0.1) & JUnit XML Reporter (SoA layout)
// ============================================================================

export struct CtrfReporter {
  textBuf: usize;
  pool: ptr<ScratchPool>;
  ownsPool: bool;

  toolNameOff: i32;
  toolNameLen: i32;
  toolVerOff: i32;
  toolVerLen: i32;
  startMs: i64;
  stopMs: i64;

  // SoA Tests
  testCount: i32;
  testCap: i32;
  nameOff: ptr<i32>;
  nameLen: ptr<i32>;
  outcomes: ptr<i32>; // TestOutcome
  durationMs: ptr<i32>;
  msgOff: ptr<i32>;
  msgLen: ptr<i32>;
  reqId: ptr<i32>;
  constraintId: ptr<i32>;
  hasMetrics: ptr<u8>;
  peakVal: ptr<f64>;
  limitVal: ptr<f64>;
  margin: ptr<f64>;
  clauseOff: ptr<i32>;
  clauseLen: ptr<i32>;

  export create(
    toolNamePtr: usize,
    toolNameLen: i32,
    versionPtr: usize,
    versionLen: i32,
    pool: ptr<ScratchPool>
  ): ptr<CtrfReporter> {
    let r: ptr<CtrfReporter> = stdAlloc(sizeof(CtrfReporter) as i32) as ptr<CtrfReporter>;
    r.textBuf = stdBufNew(2048);
    if ((pool as usize) == 0) {
      r.pool = scratchPoolNew(4096);
      r.ownsPool = true;
    } else {
      r.pool = pool;
      r.ownsPool = false;
    }

    let tnPtr: usize = toolNamePtr if toolNamePtr != 0 else ("modelscript-verify" as usize);
    let tnLen: i32 = toolNameLen if toolNamePtr != 0 else cstrLen(tnPtr);
    r.toolNameOff = stdBufLen(r.textBuf);
    r.toolNameLen = tnLen;
    stdBufSlice(r.textBuf, tnPtr, tnLen);

    let tvPtr: usize = versionPtr if versionPtr != 0 else ("0.1.0" as usize);
    let tvLen: i32 = versionLen if versionPtr != 0 else cstrLen(tvPtr);
    r.toolVerOff = stdBufLen(r.textBuf);
    r.toolVerLen = tvLen;
    stdBufSlice(r.textBuf, tvPtr, tvLen);

    r.startMs = 0;
    r.stopMs = 0;
    r.testCount = 0;
    r.testCap = 32;
    r.nameOff = stdAlloc(32 * 4) as ptr<i32>;
    r.nameLen = stdAlloc(32 * 4) as ptr<i32>;
    r.outcomes = stdAlloc(32 * 4) as ptr<i32>;
    r.durationMs = stdAlloc(32 * 4) as ptr<i32>;
    r.msgOff = stdAlloc(32 * 4) as ptr<i32>;
    r.msgLen = stdAlloc(32 * 4) as ptr<i32>;
    r.reqId = stdAlloc(32 * 4) as ptr<i32>;
    r.constraintId = stdAlloc(32 * 4) as ptr<i32>;
    r.hasMetrics = stdAlloc(32) as ptr<u8>;
    r.peakVal = stdAlloc(32 * 8) as ptr<f64>;
    r.limitVal = stdAlloc(32 * 8) as ptr<f64>;
    r.margin = stdAlloc(32 * 8) as ptr<f64>;
    r.clauseOff = stdAlloc(32 * 4) as ptr<i32>;
    r.clauseLen = stdAlloc(32 * 4) as ptr<i32>;
    return r;
  }

  export dispose(): void {
    if (this.ownsPool && (this.pool as usize) != 0) {
      this.pool.dispose();
      this.pool = 0 as ptr<ScratchPool>;
    }
  }

  export setTimestamps(startMs: i64, stopMs: i64): void {
    this.startMs = startMs;
    this.stopMs = stopMs;
  }

  ensureTestCap(): void {
    if (this.testCount < this.testCap) return;
    let nc: i32 = this.testCap * 2;
    let nNo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nNl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nOu: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDu: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nMl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nRq: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCi: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nHm: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nPk: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nLm: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nMg: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nCl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;

    for (let i: i32 = 0; i < this.testCount; i += 1) {
      nNo[i] = this.nameOff[i]; nNl[i] = this.nameLen[i];
      nOu[i] = this.outcomes[i];
      nDu[i] = this.durationMs[i];
      nMo[i] = this.msgOff[i]; nMl[i] = this.msgLen[i];
      nRq[i] = this.reqId[i]; nCi[i] = this.constraintId[i];
      nHm[i] = this.hasMetrics[i];
      nPk[i] = this.peakVal[i]; nLm[i] = this.limitVal[i]; nMg[i] = this.margin[i];
      nCo[i] = this.clauseOff[i]; nCl[i] = this.clauseLen[i];
    }
    this.nameOff = nNo; this.nameLen = nNl;
    this.outcomes = nOu;
    this.durationMs = nDu;
    this.msgOff = nMo; this.msgLen = nMl;
    this.reqId = nRq; this.constraintId = nCi;
    this.hasMetrics = nHm;
    this.peakVal = nPk; this.limitVal = nLm; this.margin = nMg;
    this.clauseOff = nCo; this.clauseLen = nCl;
    this.testCap = nc;
  }

  export addTest(
    namePtr: usize,
    nameLen: i32,
    outcome: TestOutcome,
    durationMs: i32,
    msgPtr: usize,
    msgLen: i32
  ): i32 {
    this.ensureTestCap();
    let idx: i32 = this.testCount;
    storeSlice(this.textBuf, namePtr, nameLen, this.nameOff, this.nameLen, idx);
    this.outcomes[idx] = outcome as i32;
    this.durationMs[idx] = durationMs if durationMs >= 0 else 0;
    storeSlice(this.textBuf, msgPtr, msgLen, this.msgOff, this.msgLen, idx);
    this.reqId[idx] = -1;
    this.constraintId[idx] = -1;
    this.hasMetrics[idx] = 0u8;
    this.peakVal[idx] = 0.0;
    this.limitVal[idx] = 0.0;
    this.margin[idx] = 0.0;
    this.clauseOff[idx] = -1;
    this.clauseLen[idx] = 0;
    this.testCount = idx + 1;
    return idx;
  }

  export setTestDetails(
    idx: i32,
    reqId: i32,
    constraintId: i32,
    peakVal: f64,
    limitVal: f64,
    margin: f64,
    clausePtr: usize,
    clauseLen: i32
  ): void {
    if (idx < 0 || idx >= this.testCount) return;
    this.reqId[idx] = reqId;
    this.constraintId[idx] = constraintId;
    this.hasMetrics[idx] = 1u8;
    this.peakVal[idx] = peakVal;
    this.limitVal[idx] = limitVal;
    this.margin[idx] = margin;
    storeSlice(this.textBuf, clausePtr, clauseLen, this.clauseOff, this.clauseLen, idx);
  }

  export totalTests(): i32 {
    return this.testCount;
  }

  export countByOutcome(target: TestOutcome): i32 {
    let t: i32 = target as i32;
    let c: i32 = 0;
    for (let i: i32 = 0; i < this.testCount; i += 1) {
      if (this.outcomes[i] == t) c += 1;
    }
    return c;
  }

  export formatCtrf(outBuf: ptr<StdBuf>): i32 {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    let tBase: usize = stdBufDataPtr(this.textBuf);

    let passed: i32 = this.countByOutcome(TestOutcome.Passed);
    let failed: i32 = this.countByOutcome(TestOutcome.Failed);
    let pending: i32 = this.countByOutcome(TestOutcome.Pending);
    let skipped: i32 = this.countByOutcome(TestOutcome.Skipped);

    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "report" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKeyValCstr(bPtr, "reportFormat" as ptr<u8>, "CTRF" as ptr<u8>);
    stdBufByte(bPtr, 44);
    bufPushJsonKeyValCstr(bPtr, "specVersion" as ptr<u8>, "0.0.1" as ptr<u8>);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "results" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "tool" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "name" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (this.toolNameOff as usize), this.toolNameLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "version" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (this.toolVerOff as usize), this.toolVerLen);
    stdBufStr(bPtr, "}," as ptr<u8>);

    bufPushJsonKey(bPtr, "summary" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "tests" as ptr<u8>);
    stdBufI32(bPtr, this.testCount);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "passed" as ptr<u8>);
    stdBufI32(bPtr, passed);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "failed" as ptr<u8>);
    stdBufI32(bPtr, failed);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "pending" as ptr<u8>);
    stdBufI32(bPtr, pending);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "skipped" as ptr<u8>);
    stdBufI32(bPtr, skipped);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "other" as ptr<u8>);
    stdBufByte(bPtr, 48);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "start" as ptr<u8>);
    bufPushI64(bPtr, this.startMs);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "stop" as ptr<u8>);
    bufPushI64(bPtr, this.stopMs);
    stdBufStr(bPtr, "}," as ptr<u8>);

    bufPushJsonKey(bPtr, "tests" as ptr<u8>);
    stdBufByte(bPtr, 91);

    for (let i: i32 = 0; i < this.testCount; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "name" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (this.nameOff[i] as usize), this.nameLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKeyValCstr(bPtr, "status" as ptr<u8>, testOutcomeStr(this.outcomes[i] as TestOutcome));
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "duration" as ptr<u8>);
      stdBufI32(bPtr, this.durationMs[i]);
      if (this.msgOff[i] >= 0 && this.msgLen[i] > 0) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "message" as ptr<u8>);
        bufPushJsonStr(bPtr, tBase + (this.msgOff[i] as usize), this.msgLen[i]);
      }
      if (this.hasMetrics[i] != (0u8)) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "extra" as ptr<u8>);
        stdBufByte(bPtr, 123);
        bufPushJsonKey(bPtr, "requirementId" as ptr<u8>);
        stdBufI32(bPtr, this.reqId[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "constraintId" as ptr<u8>);
        stdBufI32(bPtr, this.constraintId[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "peakValue" as ptr<u8>);
        bufPushF64(bPtr, this.peakVal[i], this.pool);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "limitValue" as ptr<u8>);
        bufPushF64(bPtr, this.limitVal[i], this.pool);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "margin" as ptr<u8>);
        bufPushF64(bPtr, this.margin[i], this.pool);
        if (this.clauseOff[i] >= 0) {
          stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "standardClause" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (this.clauseOff[i] as usize), this.clauseLen[i]);
        }
        stdBufByte(bPtr, 125);
      }
      stdBufByte(bPtr, 125);
    }

    stdBufStr(bPtr, "]}}}" as ptr<u8>);
    return stdBufLen(bPtr) - startLen;
  }

  export formatJUnit(
    suiteNamePtr: usize,
    suiteNameLen: i32,
    outBuf: ptr<StdBuf>
  ): i32 {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    let tBase: usize = stdBufDataPtr(this.textBuf);
    let failures: i32 = this.countByOutcome(TestOutcome.Failed);

    let totalDurMs: i32 = 0;
    for (let i: i32 = 0; i < this.testCount; i += 1) totalDurMs += this.durationMs[i];

    stdBufStr(bPtr, "<?xml version=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufStr(bPtr, "1.0" as ptr<u8>); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " encoding=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufStr(bPtr, "UTF-8" as ptr<u8>); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, "?>" as ptr<u8>);
    stdBufByte(bPtr, 10);

    stdBufStr(bPtr, "<testsuites name=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushXmlEscaped(bPtr, suiteNamePtr, suiteNameLen); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " tests=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, this.testCount); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " failures=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, failures); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " errors=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufByte(bPtr, 48); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " time=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushF64(bPtr, (totalDurMs as f64) / 1000.0, this.pool); stdBufByte(bPtr, 34);
    stdBufByte(bPtr, 62); stdBufByte(bPtr, 10);

    stdBufStr(bPtr, "  <testsuite name=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushXmlEscaped(bPtr, suiteNamePtr, suiteNameLen); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " tests=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, this.testCount); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " failures=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, failures); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " errors=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufByte(bPtr, 48); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " time=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushF64(bPtr, (totalDurMs as f64) / 1000.0, this.pool); stdBufByte(bPtr, 34);
    stdBufByte(bPtr, 62); stdBufByte(bPtr, 10);

    for (let i: i32 = 0; i < this.testCount; i += 1) {
      stdBufStr(bPtr, "    <testcase name=" as ptr<u8>);
      stdBufByte(bPtr, 34); bufPushXmlEscaped(bPtr, tBase + (this.nameOff[i] as usize), this.nameLen[i]); stdBufByte(bPtr, 34);
      stdBufStr(bPtr, " classname=" as ptr<u8>);
      stdBufByte(bPtr, 34); stdBufStr(bPtr, "verification." as ptr<u8>); bufPushXmlEscaped(bPtr, suiteNamePtr, suiteNameLen); stdBufByte(bPtr, 34);
      stdBufStr(bPtr, " time=" as ptr<u8>);
      stdBufByte(bPtr, 34); bufPushF64(bPtr, (this.durationMs[i] as f64) / 1000.0, this.pool); stdBufByte(bPtr, 34);
      stdBufByte(bPtr, 62); stdBufByte(bPtr, 10);

      if (this.outcomes[i] == (TestOutcome.Failed as i32)) {
        stdBufStr(bPtr, "      <failure message=" as ptr<u8>);
        stdBufByte(bPtr, 34);
        if (this.msgOff[i] >= 0 && this.msgLen[i] > 0) {
          bufPushXmlEscaped(bPtr, tBase + (this.msgOff[i] as usize), this.msgLen[i]);
        } else {
          stdBufStr(bPtr, "Constraint violated" as ptr<u8>);
        }
        stdBufByte(bPtr, 34);
        stdBufStr(bPtr, " type=" as ptr<u8>);
        stdBufByte(bPtr, 34); stdBufStr(bPtr, "VerificationFailure" as ptr<u8>); stdBufByte(bPtr, 34);
        stdBufStr(bPtr, "/>" as ptr<u8>); stdBufByte(bPtr, 10);
      }
      stdBufStr(bPtr, "    </testcase>" as ptr<u8>); stdBufByte(bPtr, 10);
    }

    stdBufStr(bPtr, "  </testsuite>" as ptr<u8>); stdBufByte(bPtr, 10);
    stdBufStr(bPtr, "</testsuites>" as ptr<u8>); stdBufByte(bPtr, 10);
    return stdBufLen(bPtr) - startLen;
  }
}
