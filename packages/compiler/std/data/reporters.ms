// SPDX-License-Identifier: AGPL-3.0-or-later
// OASIS SARIF 2.1.0 & Common Test Report Format (CTRF 0.0.1) + JUnit XML Reporters.
// Ported from packages/runtime/src/util/{sarif_reporter,ctrf_reporter}.ts.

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

fn diagSeverityStr(sev: DiagSeverity): ptr<u8> {
  match (sev) {
    Error => { return "error" as ptr<u8>; },
    Warning => { return "warning" as ptr<u8>; },
    Note => { return "note" as ptr<u8>; },
    None => { return "none" as ptr<u8>; },
    _ => { return "error" as ptr<u8>; }
  }
}

fn testOutcomeStr(out: TestOutcome): ptr<u8> {
  match (out) {
    Passed => { return "passed" as ptr<u8>; },
    Failed => { return "failed" as ptr<u8>; },
    Pending => { return "pending" as ptr<u8>; },
    Skipped => { return "skipped" as ptr<u8>; },
    _ => { return "failed" as ptr<u8>; }
  }
}

fn hexLower(n: i32): i32 {
  let d: i32 = n & 15;
  return d < 10 ? 48 + d : 87 + d;
}

fn bufPushJsonStr(bPtr: usize, ptr: usize, len: i32): void {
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

fn bufPushJsonKey(bPtr: usize, keyCstr: ptr<u8>): void {
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, keyCstr);
  stdBufByte(bPtr, 34);
  stdBufByte(bPtr, 58);
}

fn bufPushJsonKeyValCstr(bPtr: usize, keyCstr: ptr<u8>, valCstr: ptr<u8>): void {
  bufPushJsonKey(bPtr, keyCstr);
  stdBufByte(bPtr, 34);
  stdBufStr(bPtr, valCstr);
  stdBufByte(bPtr, 34);
}

fn bufPushXmlEscaped(bPtr: usize, ptr: usize, len: i32): void {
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

fn bufPushI64(bPtr: usize, val: i64): void {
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

fn bufPushF64(bPtr: usize, val: f64, pool: ptr<ScratchPool>): void {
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

fn cstrLen(p: usize): i32 {
  if (p == 0) return 0;
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

fn storeSlice(textBuf: usize, p: usize, len: i32, outOff: ptr<i32>, outLen: ptr<i32>, idx: i32): void {
  if (p == 0 || len <= 0) {
    outOff[idx] = -1;
    outLen[idx] = 0;
    return;
  }
  outOff[idx] = stdBufLen(textBuf);
  outLen[idx] = len;
  stdBufSlice(textBuf, p, len);
}

fn sliceEqBytes(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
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

  export fn create(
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

    let tnPtr: usize = toolNamePtr != 0 ? toolNamePtr : ("ModelScript Formal Verifier" as usize);
    let tnLen: i32 = toolNamePtr != 0 ? toolNameLen : cstrLen(tnPtr);
    r.toolNameOff = stdBufLen(r.textBuf);
    r.toolNameLen = tnLen;
    stdBufSlice(r.textBuf, tnPtr, tnLen);

    let tvPtr: usize = versionPtr != 0 ? versionPtr : ("0.1.0" as usize);
    let tvLen: i32 = versionPtr != 0 ? versionLen : cstrLen(tvPtr);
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

  export fn dispose(self: ptr<SarifReporter>): void {
    if (self.ownsPool && (self.pool as usize) != 0) {
      self.pool.dispose();
      self.pool = 0 as ptr<ScratchPool>;
    }
  }

  export fn setDefaultTarget(self: ptr<SarifReporter>, uriPtr: usize, uriLen: i32): void {
    if (uriPtr == 0 || uriLen <= 0) return;
    self.defaultTargetOff = stdBufLen(self.textBuf);
    self.defaultTargetLen = uriLen;
    stdBufSlice(self.textBuf, uriPtr, uriLen);
  }

  fn ensureRuleCap(self: ptr<SarifReporter>): void {
    if (self.ruleCount < self.ruleCap) return;
    let nc: i32 = self.ruleCap * 2;
    let nIdO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nIdL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nNmO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nNmL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDsO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDsL: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nLv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.ruleCount; i += 1) {
      nIdO[i] = self.ruleIdOff[i]; nIdL[i] = self.ruleIdLen[i];
      nNmO[i] = self.ruleNameOff[i]; nNmL[i] = self.ruleNameLen[i];
      nDsO[i] = self.ruleDescOff[i]; nDsL[i] = self.ruleDescLen[i];
      nLv[i] = self.ruleLevel[i];
    }
    self.ruleIdOff = nIdO; self.ruleIdLen = nIdL;
    self.ruleNameOff = nNmO; self.ruleNameLen = nNmL;
    self.ruleDescOff = nDsO; self.ruleDescLen = nDsL;
    self.ruleLevel = nLv;
    self.ruleCap = nc;
  }

  fn ensureResultCap(self: ptr<SarifReporter>): void {
    if (self.resCount < self.resCap) return;
    let nc: i32 = self.resCap * 2;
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

    for (let i: i32 = 0; i < self.resCount; i += 1) {
      nRo[i] = self.resRuleOff[i]; nRl[i] = self.resRuleLen[i];
      nSv[i] = self.resSeverity[i];
      nMo[i] = self.resMsgOff[i]; nMl[i] = self.resMsgLen[i];
      nUo[i] = self.resUriOff[i]; nUl[i] = self.resUriLen[i];
      nSl[i] = self.resStartLine[i]; nSc[i] = self.resStartCol[i];
      nEl[i] = self.resEndLine[i]; nEc[i] = self.resEndCol[i];
      nStO[i] = self.resStageOff[i]; nStL[i] = self.resStageLen[i];
      nSdO[i] = self.resStdOff[i]; nSdL[i] = self.resStdLen[i];
      nClO[i] = self.resClauseOff[i]; nClL[i] = self.resClauseLen[i];
      nHm[i] = self.resHasMargin[i]; nMg[i] = self.resMargin[i];
    }
    self.resRuleOff = nRo; self.resRuleLen = nRl;
    self.resSeverity = nSv;
    self.resMsgOff = nMo; self.resMsgLen = nMl;
    self.resUriOff = nUo; self.resUriLen = nUl;
    self.resStartLine = nSl; self.resStartCol = nSc;
    self.resEndLine = nEl; self.resEndCol = nEc;
    self.resStageOff = nStO; self.resStageLen = nStL;
    self.resStdOff = nSdO; self.resStdLen = nSdL;
    self.resClauseOff = nClO; self.resClauseLen = nClL;
    self.resHasMargin = nHm; self.resMargin = nMg;
    self.resCap = nc;
  }

  export fn hasRule(self: ptr<SarifReporter>, idPtr: usize, idLen: i32): bool {
    let base: usize = stdBufDataPtr(self.textBuf);
    for (let i: i32 = 0; i < self.ruleCount; i += 1) {
      if (sliceEqBytes(base + (self.ruleIdOff[i] as usize), self.ruleIdLen[i], idPtr, idLen)) {
        return true;
      }
    }
    return false;
  }

  export fn addRule(
    self: ptr<SarifReporter>,
    idPtr: usize,
    idLen: i32,
    namePtr: usize,
    nameLen: i32,
    descPtr: usize,
    descLen: i32,
    level: DiagSeverity
  ): i32 {
    if (self.hasRule(idPtr, idLen)) return -1;
    self.ensureRuleCap();
    let idx: i32 = self.ruleCount;
    storeSlice(self.textBuf, idPtr, idLen, self.ruleIdOff, self.ruleIdLen, idx);
    storeSlice(self.textBuf, namePtr, nameLen, self.ruleNameOff, self.ruleNameLen, idx);
    storeSlice(self.textBuf, descPtr, descLen, self.ruleDescOff, self.ruleDescLen, idx);
    self.ruleLevel[idx] = level as i32;
    self.ruleCount = idx + 1;
    return idx;
  }

  fn addRuleCstr(self: ptr<SarifReporter>, idC: usize, nameC: usize, descC: usize, level: DiagSeverity): void {
    self.addRule(idC, cstrLen(idC), nameC, cstrLen(nameC), descC, cstrLen(descC), level);
  }

  export fn addDefaultRules(self: ptr<SarifReporter>): void {
    self.addRuleCstr(
      "MSC-VERIFY-DECISION-GAP" as usize,
      "DecisionTableUncoveredGap" as usize,
      "Uncovered operational gap in decision table logic." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-DECISION-OVERLAP" as usize,
      "DecisionTableNonDeterministicOverlap" as usize,
      "Non-deterministic overlapping branches in decision table logic." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-CONTRACT-VIOLATION" as usize,
      "ContractRefinementViolation" as usize,
      "Assume-Guarantee contract compatibility or refinement failure." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-STATE-DEADLOCK" as usize,
      "StateMachineDeadlockOrSoundnessViolation" as usize,
      "Deadlock, unreachable state, or activity workflow soundness violation." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-FLOWPIPE-UNSAFE" as usize,
      "ReachabilityFlowpipeSafetyViolation" as usize,
      "Continuous or hybrid reachability tube violates invariant safety bounds." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-BARRIER-FAILURE" as usize,
      "BarrierCertificateInfeasible" as usize,
      "Sum-of-squares barrier or Lyapunov certificate could not be synthesized." as usize,
      DiagSeverity.Warning
    );
    self.addRuleCstr(
      "MSC-VERIFY-TRAJECTORY-VIOLATION" as usize,
      "TrajectoryRequirementViolation" as usize,
      "Dynamic simulation trajectory violates a formal requirement constraint." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-CAD-COLLISION" as usize,
      "AssemblyClearanceCollision" as usize,
      "Geometric collision or clearance violation between physical parts." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-ALGO-DEFECT" as usize,
      "AlgorithmicDefiniteRunTimeError" as usize,
      "Definite run-time defect formally proven." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-ALGO-UNPROVEN" as usize,
      "AlgorithmicUnprovenCondition" as usize,
      "Potential run-time error could not be formally proven safe." as usize,
      DiagSeverity.Warning
    );
    self.addRuleCstr(
      "MSC-VERIFY-GENERAL" as usize,
      "FormalVerificationViolation" as usize,
      "Formal verification safety violation." as usize,
      DiagSeverity.Error
    );
    self.addRuleCstr(
      "MSC-VERIFY-STANDARD-COMPLIANCE" as usize,
      "StandardComplianceViolation" as usize,
      "Engineering model violates an external standard requirement or code clause." as usize,
      DiagSeverity.Error
    );
  }

  export fn addResult(
    self: ptr<SarifReporter>,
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
    self.ensureResultCap();
    let idx: i32 = self.resCount;
    let rPtr: usize = ruleIdPtr != 0 ? ruleIdPtr : ("MSC-VERIFY-GENERAL" as usize);
    let rLen: i32 = ruleIdPtr != 0 ? ruleIdLen : cstrLen(rPtr);
    storeSlice(self.textBuf, rPtr, rLen, self.resRuleOff, self.resRuleLen, idx);
    self.resSeverity[idx] = severity as i32;
    storeSlice(self.textBuf, msgPtr, msgLen, self.resMsgOff, self.resMsgLen, idx);
    storeSlice(self.textBuf, uriPtr, uriLen, self.resUriOff, self.resUriLen, idx);
    self.resStartLine[idx] = startLine;
    self.resStartCol[idx] = startCol > 0 ? startCol : 1;
    self.resEndLine[idx] = endLine > 0 ? endLine : startLine;
    self.resEndCol[idx] = endCol > 0 ? endCol : 80;
    self.resStageOff[idx] = -1;
    self.resStageLen[idx] = 0;
    self.resStdOff[idx] = -1;
    self.resStdLen[idx] = 0;
    self.resClauseOff[idx] = -1;
    self.resClauseLen[idx] = 0;
    self.resHasMargin[idx] = 0 as u8;
    self.resMargin[idx] = 0.0;
    self.resCount = idx + 1;
    return idx;
  }

  export fn setResultCompliance(
    self: ptr<SarifReporter>,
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
    if (idx < 0 || idx >= self.resCount) return;
    storeSlice(self.textBuf, stagePtr, stageLen, self.resStageOff, self.resStageLen, idx);
    storeSlice(self.textBuf, stdPtr, stdLen, self.resStdOff, self.resStdLen, idx);
    storeSlice(self.textBuf, clausePtr, clauseLen, self.resClauseOff, self.resClauseLen, idx);
    self.resHasMargin[idx] = hasMargin ? (1 as u8) : (0 as u8);
    self.resMargin[idx] = margin;
  }

  export fn resultCount(self: ptr<SarifReporter>): i32 {
    return self.resCount;
  }

  export fn ruleCountTotal(self: ptr<SarifReporter>): i32 {
    return self.ruleCount;
  }

  export fn formatSarif(self: ptr<SarifReporter>, outBuf: ptr<StdBuf>): i32 {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    let tBase: usize = stdBufDataPtr(self.textBuf);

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
    bufPushJsonStr(bPtr, tBase + (self.toolNameOff as usize), self.toolNameLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "version" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (self.toolVerOff as usize), self.toolVerLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "informationUri" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (self.infoUriOff as usize), self.infoUriLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "rules" as ptr<u8>);
    stdBufByte(bPtr, 91);

    for (let i: i32 = 0; i < self.ruleCount; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "id" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (self.ruleIdOff[i] as usize), self.ruleIdLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "name" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (self.ruleNameOff[i] as usize), self.ruleNameLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "shortDescription" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "text" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (self.ruleDescOff[i] as usize), self.ruleDescLen[i]);
      stdBufStr(bPtr, "}," as ptr<u8>);
      bufPushJsonKey(bPtr, "defaultConfiguration" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKeyValCstr(bPtr, "level" as ptr<u8>, diagSeverityStr(self.ruleLevel[i] as DiagSeverity));
      stdBufStr(bPtr, "}}" as ptr<u8>);
    }

    stdBufStr(bPtr, "]}}" as ptr<u8>);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "results" as ptr<u8>);
    stdBufByte(bPtr, 91);

    for (let i: i32 = 0; i < self.resCount; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "ruleId" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (self.resRuleOff[i] as usize), self.resRuleLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKeyValCstr(bPtr, "level" as ptr<u8>, diagSeverityStr(self.resSeverity[i] as DiagSeverity));
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "message" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "text" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (self.resMsgOff[i] as usize), self.resMsgLen[i]);
      stdBufStr(bPtr, "}," as ptr<u8>);
      bufPushJsonKey(bPtr, "locations" as ptr<u8>);
      stdBufStr(bPtr, "[{" as ptr<u8>);
      bufPushJsonKey(bPtr, "physicalLocation" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "artifactLocation" as ptr<u8>);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "uri" as ptr<u8>);
      if (self.resUriOff[i] >= 0 && self.resUriLen[i] > 0) {
        bufPushJsonStr(bPtr, tBase + (self.resUriOff[i] as usize), self.resUriLen[i]);
      } else {
        bufPushJsonStr(bPtr, tBase + (self.defaultTargetOff as usize), self.defaultTargetLen);
      }
      stdBufByte(bPtr, 125); // '}'
      if (self.resStartLine[i] > 0) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "region" as ptr<u8>);
        stdBufByte(bPtr, 123);
        bufPushJsonKey(bPtr, "startLine" as ptr<u8>);
        stdBufI32(bPtr, self.resStartLine[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "startColumn" as ptr<u8>);
        stdBufI32(bPtr, self.resStartCol[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "endLine" as ptr<u8>);
        stdBufI32(bPtr, self.resEndLine[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "endColumn" as ptr<u8>);
        stdBufI32(bPtr, self.resEndCol[i]);
        stdBufByte(bPtr, 125);
      }
      stdBufStr(bPtr, "}}]" as ptr<u8>);

      let hasProps: bool =
        self.resStageOff[i] >= 0 ||
        self.resStdOff[i] >= 0 ||
        self.resClauseOff[i] >= 0 ||
        self.resHasMargin[i] != (0 as u8);
      if (hasProps) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "properties" as ptr<u8>);
        stdBufByte(bPtr, 123);
        let firstProp: bool = true;
        if (self.resStageOff[i] >= 0) {
          bufPushJsonKey(bPtr, "stage" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (self.resStageOff[i] as usize), self.resStageLen[i]);
          firstProp = false;
        }
        if (self.resStdOff[i] >= 0) {
          if (!firstProp) stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "standard" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (self.resStdOff[i] as usize), self.resStdLen[i]);
          firstProp = false;
        }
        if (self.resClauseOff[i] >= 0) {
          if (!firstProp) stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "clauseId" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (self.resClauseOff[i] as usize), self.resClauseLen[i]);
          firstProp = false;
        }
        if (self.resHasMargin[i] != (0 as u8)) {
          if (!firstProp) stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "margin" as ptr<u8>);
          bufPushF64(bPtr, self.resMargin[i], self.pool);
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

  export fn create(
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

    let tnPtr: usize = toolNamePtr != 0 ? toolNamePtr : ("modelscript-verify" as usize);
    let tnLen: i32 = toolNamePtr != 0 ? toolNameLen : cstrLen(tnPtr);
    r.toolNameOff = stdBufLen(r.textBuf);
    r.toolNameLen = tnLen;
    stdBufSlice(r.textBuf, tnPtr, tnLen);

    let tvPtr: usize = versionPtr != 0 ? versionPtr : ("0.1.0" as usize);
    let tvLen: i32 = versionPtr != 0 ? versionLen : cstrLen(tvPtr);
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

  export fn dispose(self: ptr<CtrfReporter>): void {
    if (self.ownsPool && (self.pool as usize) != 0) {
      self.pool.dispose();
      self.pool = 0 as ptr<ScratchPool>;
    }
  }

  export fn setTimestamps(self: ptr<CtrfReporter>, startMs: i64, stopMs: i64): void {
    self.startMs = startMs;
    self.stopMs = stopMs;
  }

  fn ensureTestCap(self: ptr<CtrfReporter>): void {
    if (self.testCount < self.testCap) return;
    let nc: i32 = self.testCap * 2;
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

    for (let i: i32 = 0; i < self.testCount; i += 1) {
      nNo[i] = self.nameOff[i]; nNl[i] = self.nameLen[i];
      nOu[i] = self.outcomes[i];
      nDu[i] = self.durationMs[i];
      nMo[i] = self.msgOff[i]; nMl[i] = self.msgLen[i];
      nRq[i] = self.reqId[i]; nCi[i] = self.constraintId[i];
      nHm[i] = self.hasMetrics[i];
      nPk[i] = self.peakVal[i]; nLm[i] = self.limitVal[i]; nMg[i] = self.margin[i];
      nCo[i] = self.clauseOff[i]; nCl[i] = self.clauseLen[i];
    }
    self.nameOff = nNo; self.nameLen = nNl;
    self.outcomes = nOu;
    self.durationMs = nDu;
    self.msgOff = nMo; self.msgLen = nMl;
    self.reqId = nRq; self.constraintId = nCi;
    self.hasMetrics = nHm;
    self.peakVal = nPk; self.limitVal = nLm; self.margin = nMg;
    self.clauseOff = nCo; self.clauseLen = nCl;
    self.testCap = nc;
  }

  export fn addTest(
    self: ptr<CtrfReporter>,
    namePtr: usize,
    nameLen: i32,
    outcome: TestOutcome,
    durationMs: i32,
    msgPtr: usize,
    msgLen: i32
  ): i32 {
    self.ensureTestCap();
    let idx: i32 = self.testCount;
    storeSlice(self.textBuf, namePtr, nameLen, self.nameOff, self.nameLen, idx);
    self.outcomes[idx] = outcome as i32;
    self.durationMs[idx] = durationMs >= 0 ? durationMs : 0;
    storeSlice(self.textBuf, msgPtr, msgLen, self.msgOff, self.msgLen, idx);
    self.reqId[idx] = -1;
    self.constraintId[idx] = -1;
    self.hasMetrics[idx] = 0 as u8;
    self.peakVal[idx] = 0.0;
    self.limitVal[idx] = 0.0;
    self.margin[idx] = 0.0;
    self.clauseOff[idx] = -1;
    self.clauseLen[idx] = 0;
    self.testCount = idx + 1;
    return idx;
  }

  export fn setTestDetails(
    self: ptr<CtrfReporter>,
    idx: i32,
    reqId: i32,
    constraintId: i32,
    peakVal: f64,
    limitVal: f64,
    margin: f64,
    clausePtr: usize,
    clauseLen: i32
  ): void {
    if (idx < 0 || idx >= self.testCount) return;
    self.reqId[idx] = reqId;
    self.constraintId[idx] = constraintId;
    self.hasMetrics[idx] = 1 as u8;
    self.peakVal[idx] = peakVal;
    self.limitVal[idx] = limitVal;
    self.margin[idx] = margin;
    storeSlice(self.textBuf, clausePtr, clauseLen, self.clauseOff, self.clauseLen, idx);
  }

  export fn totalTests(self: ptr<CtrfReporter>): i32 {
    return self.testCount;
  }

  export fn countByOutcome(self: ptr<CtrfReporter>, target: TestOutcome): i32 {
    let t: i32 = target as i32;
    let c: i32 = 0;
    for (let i: i32 = 0; i < self.testCount; i += 1) {
      if (self.outcomes[i] == t) c += 1;
    }
    return c;
  }

  export fn formatCtrf(self: ptr<CtrfReporter>, outBuf: ptr<StdBuf>): i32 {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    let tBase: usize = stdBufDataPtr(self.textBuf);

    let passed: i32 = self.countByOutcome(TestOutcome.Passed);
    let failed: i32 = self.countByOutcome(TestOutcome.Failed);
    let pending: i32 = self.countByOutcome(TestOutcome.Pending);
    let skipped: i32 = self.countByOutcome(TestOutcome.Skipped);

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
    bufPushJsonStr(bPtr, tBase + (self.toolNameOff as usize), self.toolNameLen);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "version" as ptr<u8>);
    bufPushJsonStr(bPtr, tBase + (self.toolVerOff as usize), self.toolVerLen);
    stdBufStr(bPtr, "}," as ptr<u8>);

    bufPushJsonKey(bPtr, "summary" as ptr<u8>);
    stdBufByte(bPtr, 123);
    bufPushJsonKey(bPtr, "tests" as ptr<u8>);
    stdBufI32(bPtr, self.testCount);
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
    bufPushI64(bPtr, self.startMs);
    stdBufByte(bPtr, 44);
    bufPushJsonKey(bPtr, "stop" as ptr<u8>);
    bufPushI64(bPtr, self.stopMs);
    stdBufStr(bPtr, "}," as ptr<u8>);

    bufPushJsonKey(bPtr, "tests" as ptr<u8>);
    stdBufByte(bPtr, 91);

    for (let i: i32 = 0; i < self.testCount; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44);
      stdBufByte(bPtr, 123);
      bufPushJsonKey(bPtr, "name" as ptr<u8>);
      bufPushJsonStr(bPtr, tBase + (self.nameOff[i] as usize), self.nameLen[i]);
      stdBufByte(bPtr, 44);
      bufPushJsonKeyValCstr(bPtr, "status" as ptr<u8>, testOutcomeStr(self.outcomes[i] as TestOutcome));
      stdBufByte(bPtr, 44);
      bufPushJsonKey(bPtr, "duration" as ptr<u8>);
      stdBufI32(bPtr, self.durationMs[i]);
      if (self.msgOff[i] >= 0 && self.msgLen[i] > 0) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "message" as ptr<u8>);
        bufPushJsonStr(bPtr, tBase + (self.msgOff[i] as usize), self.msgLen[i]);
      }
      if (self.hasMetrics[i] != (0 as u8)) {
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "extra" as ptr<u8>);
        stdBufByte(bPtr, 123);
        bufPushJsonKey(bPtr, "requirementId" as ptr<u8>);
        stdBufI32(bPtr, self.reqId[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "constraintId" as ptr<u8>);
        stdBufI32(bPtr, self.constraintId[i]);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "peakValue" as ptr<u8>);
        bufPushF64(bPtr, self.peakVal[i], self.pool);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "limitValue" as ptr<u8>);
        bufPushF64(bPtr, self.limitVal[i], self.pool);
        stdBufByte(bPtr, 44);
        bufPushJsonKey(bPtr, "margin" as ptr<u8>);
        bufPushF64(bPtr, self.margin[i], self.pool);
        if (self.clauseOff[i] >= 0) {
          stdBufByte(bPtr, 44);
          bufPushJsonKey(bPtr, "standardClause" as ptr<u8>);
          bufPushJsonStr(bPtr, tBase + (self.clauseOff[i] as usize), self.clauseLen[i]);
        }
        stdBufByte(bPtr, 125);
      }
      stdBufByte(bPtr, 125);
    }

    stdBufStr(bPtr, "]}}}" as ptr<u8>);
    return stdBufLen(bPtr) - startLen;
  }

  export fn formatJUnit(
    self: ptr<CtrfReporter>,
    suiteNamePtr: usize,
    suiteNameLen: i32,
    outBuf: ptr<StdBuf>
  ): i32 {
    let bPtr: usize = outBuf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    let tBase: usize = stdBufDataPtr(self.textBuf);
    let failures: i32 = self.countByOutcome(TestOutcome.Failed);

    let totalDurMs: i32 = 0;
    for (let i: i32 = 0; i < self.testCount; i += 1) totalDurMs += self.durationMs[i];

    stdBufStr(bPtr, "<?xml version=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufStr(bPtr, "1.0" as ptr<u8>); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " encoding=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufStr(bPtr, "UTF-8" as ptr<u8>); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, "?>" as ptr<u8>);
    stdBufByte(bPtr, 10);

    stdBufStr(bPtr, "<testsuites name=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushXmlEscaped(bPtr, suiteNamePtr, suiteNameLen); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " tests=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, self.testCount); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " failures=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, failures); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " errors=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufByte(bPtr, 48); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " time=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushF64(bPtr, (totalDurMs as f64) / 1000.0, self.pool); stdBufByte(bPtr, 34);
    stdBufByte(bPtr, 62); stdBufByte(bPtr, 10);

    stdBufStr(bPtr, "  <testsuite name=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushXmlEscaped(bPtr, suiteNamePtr, suiteNameLen); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " tests=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, self.testCount); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " failures=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufI32(bPtr, failures); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " errors=" as ptr<u8>);
    stdBufByte(bPtr, 34); stdBufByte(bPtr, 48); stdBufByte(bPtr, 34);
    stdBufStr(bPtr, " time=" as ptr<u8>);
    stdBufByte(bPtr, 34); bufPushF64(bPtr, (totalDurMs as f64) / 1000.0, self.pool); stdBufByte(bPtr, 34);
    stdBufByte(bPtr, 62); stdBufByte(bPtr, 10);

    for (let i: i32 = 0; i < self.testCount; i += 1) {
      stdBufStr(bPtr, "    <testcase name=" as ptr<u8>);
      stdBufByte(bPtr, 34); bufPushXmlEscaped(bPtr, tBase + (self.nameOff[i] as usize), self.nameLen[i]); stdBufByte(bPtr, 34);
      stdBufStr(bPtr, " classname=" as ptr<u8>);
      stdBufByte(bPtr, 34); stdBufStr(bPtr, "verification." as ptr<u8>); bufPushXmlEscaped(bPtr, suiteNamePtr, suiteNameLen); stdBufByte(bPtr, 34);
      stdBufStr(bPtr, " time=" as ptr<u8>);
      stdBufByte(bPtr, 34); bufPushF64(bPtr, (self.durationMs[i] as f64) / 1000.0, self.pool); stdBufByte(bPtr, 34);
      stdBufByte(bPtr, 62); stdBufByte(bPtr, 10);

      if (self.outcomes[i] == (TestOutcome.Failed as i32)) {
        stdBufStr(bPtr, "      <failure message=" as ptr<u8>);
        stdBufByte(bPtr, 34);
        if (self.msgOff[i] >= 0 && self.msgLen[i] > 0) {
          bufPushXmlEscaped(bPtr, tBase + (self.msgOff[i] as usize), self.msgLen[i]);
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
