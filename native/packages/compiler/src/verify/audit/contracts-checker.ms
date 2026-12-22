// SPDX-License-Identifier: AGPL-3.0-or-later
// Assume/Guarantee Contract Refinement Checker, Composition Engine & Circularity Detector.
// Verifies A_spec => A_impl (contravariant assumes) and G_impl => G_spec (covariant guarantees),
// port/unit/nullability compatibility, cross-connection discharge, and cycle-free A/G graphs.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  AG_PORT_IN,
  AG_PORT_INOUT,
  AG_PORT_OUT,
  AG_PRED_EQ,
  AG_PRED_GE,
  AG_PRED_GT,
  AG_PRED_LE,
  AG_PRED_LT,
  AG_PRED_RANGE,
  AG_PRED_REL_DIFF_GE,
  AG_PRED_REL_DIFF_LE,
  AgContract,
  auditStrEq,
  dimTagNone,
  PortSignature,
} from "./contracts-core";

export const CHK_OK: i32 = 0;
export const CHK_ERR_PORT_MISSING: i32 = 1;
export const CHK_ERR_PORT_DIR: i32 = 2;
export const CHK_ERR_PORT_TYPE: i32 = 3;
export const CHK_ERR_PORT_DIM: i32 = 4;
export const CHK_ERR_PORT_NULLABILITY: i32 = 5;
export const CHK_ERR_PORT_ARRAY_LEN: i32 = 6;
export const CHK_ERR_ASSUME_STRONGER: i32 = 7;
export const CHK_ERR_GUARANTEE_WEAKER: i32 = 8;
export const CHK_ERR_EMPTY_DOMAIN: i32 = 9;
export const CHK_ERR_REL_PRED_VIOLATION: i32 = 10;
export const CHK_ERR_COMPOSE_DISCHARGE: i32 = 11;
export const CHK_ERR_CIRCULAR_AG: i32 = 12;
export const CHK_WARN_FLOAT_EPS: i32 = 13;
export const CHK_WARN_INDEX_BASE: i32 = 14;
export const CHK_ERR_UNSPECIFIED_GUARANTEE: i32 = 15;

export class ContractCheckReport {
  verified: bool;
  errCount: i32;
  warnCount: i32;
  checkedCount: i32;
  diagCount: i32;
  diagCap: i32;
  diagCodes: i32*;
  diagIsErr: u8*;
  diagEntityA: i32*;
  diagEntityB: i32*;

  constructor(initCap: i32) {
    let cap = initCap if initCap > 8 else 32;
    this.verified = true;
    this.errCount = 0;
    this.warnCount = 0;
    this.checkedCount = 0;
    this.diagCount = 0;
    this.diagCap = cap;
    unsafe {
      this.diagCodes = alloc((cap as usize) * 4) as i32*;
      this.diagIsErr = alloc(cap as usize) as u8*;
      this.diagEntityA = alloc((cap as usize) * 4) as i32*;
      this.diagEntityB = alloc((cap as usize) * 4) as i32*;
    }
  }

  pushDiag(code: i32, isErr: bool, entA: i32, entB: i32): void {
    if (this.diagCount >= this.diagCap) {
      let nc = this.diagCap * 2;
      unsafe {
        let nCo = alloc((nc as usize) * 4) as i32*;
        let nEr = alloc(nc as usize) as u8*;
        let nA = alloc((nc as usize) * 4) as i32*;
        let nB = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) {
          nCo[i] = this.diagCodes[i];
          nEr[i] = this.diagIsErr[i];
          nA[i] = this.diagEntityA[i];
          nB[i] = this.diagEntityB[i];
        }
        this.diagCodes = nCo;
        this.diagIsErr = nEr;
        this.diagEntityA = nA;
        this.diagEntityB = nB;
      }
      this.diagCap = nc;
    }
    let idx = this.diagCount;
    unsafe {
      this.diagCodes[idx] = code;
      this.diagIsErr[idx] = 1u8 if isErr else 0u8;
      this.diagEntityA[idx] = entA;
      this.diagEntityB[idx] = entB;
    }
    this.diagCount = idx + 1;
    if (isErr) {
      this.errCount += 1;
      this.verified = false;
    } else {
      this.warnCount += 1;
    }
  }

  hasCode(code: i32): bool {
    unsafe {
      for (let i: i32 = 0; i < this.diagCount; i += 1) {
        if (this.diagCodes[i] == code) return true;
      }
    }
    return false;
  }

  diagCodeAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.diagCount) return CHK_OK;
    unsafe {
      return this.diagCodes[idx];
    }
  }
}

// Check whether interval [aLo, aHi] (with strict flags) is contained in [bLo, bHi] (with tolerance eps).
function intervalContained(
  aLo: f64,
  aHi: f64,
  aSLo: i32,
  aSHi: i32,
  bLo: f64,
  bHi: f64,
  bSLo: i32,
  bSHi: i32,
  eps: f64
): bool {
  if (aLo < bLo - eps) return false;
  if (aHi > bHi + eps) return false;
  if (aLo == bLo && bSLo != 0 && aSLo == 0) return false;
  if (aHi == bHi && bSHi != 0 && aSHi == 0) return false;
  return true;
}

// Check whether [implC] refines [specC]:
//   - Port signatures compatible (dir, type, SI dim, nullability contravariance, array length)
//   - Contravariant assumptions: A_spec => A_impl  ([spec.assume] ⊆ [impl.assume])
//   - Covariant guarantees:      G_impl => G_spec  ([impl.guarantee] ⊆ [spec.guarantee])
//   - Relational difference predicates refined properly
export function checkContractRefinement(
  implC: AgContract,
  specC: AgContract,
  eps: f64
): ContractCheckReport {
  let rep = new ContractCheckReport(32);
  let tol = eps if eps >= 0.0 else 1.0e-9;

  unsafe {
    let iLo = alloc(8) as f64*;
    let iHi = alloc(8) as f64*;
    let iSLo = alloc(4) as i32*;
    let iSHi = alloc(4) as i32*;
    let sLo = alloc(8) as f64*;
    let sHi = alloc(8) as f64*;
    let sSLo = alloc(4) as i32*;
    let sSHi = alloc(4) as i32*;

    // 1. Check all spec ports exist in impl and match signatures
    for (let si: i32 = 0; si < specC.portCount; si += 1) {
      let sp = specC.getPort(si);
      let ii = implC.findPortByName(sp.name);
      if (ii < 0) {
        rep.pushDiag(CHK_ERR_PORT_MISSING, true, implC.contractId, si);
        continue;
      }
      let ip = implC.getPort(ii);
      rep.checkedCount += 1;

      if (ip.dir != sp.dir) {
        rep.pushDiag(CHK_ERR_PORT_DIR, true, ii, si);
      }
      if (ip.typeKind != sp.typeKind && sp.typeKind != 0 && ip.typeKind != 0) {
        rep.pushDiag(CHK_ERR_PORT_TYPE, true, ii, si);
      }
      if (!ip.dim.equals(sp.dim)) {
        rep.pushDiag(CHK_ERR_PORT_DIM, true, ii, si);
      }
      // Nullability:
      //   For IN port: impl requiring non-null when spec allows nullable is unsound (violates contravariance)
      //   For OUT port: impl returning nullable when spec guarantees non-null is unsound (violates covariance)
      if (sp.dir == AG_PORT_IN) {
        if (sp.nullable && !ip.nullable) {
          rep.pushDiag(CHK_ERR_PORT_NULLABILITY, true, ii, si);
        }
      } else if (sp.dir == AG_PORT_OUT) {
        if (!sp.nullable && ip.nullable) {
          rep.pushDiag(CHK_ERR_PORT_NULLABILITY, true, ii, si);
        }
      } else {
        if (sp.nullable != ip.nullable) {
          rep.pushDiag(CHK_ERR_PORT_NULLABILITY, true, ii, si);
        }
      }

      if (sp.arrayLen >= 0 && ip.arrayLen >= 0 && ip.arrayLen != sp.arrayLen) {
        rep.pushDiag(CHK_ERR_PORT_ARRAY_LEN, true, ii, si);
      }

      if (ip.maxFloatErr > sp.maxFloatErr && sp.maxFloatErr > 0.0) {
        rep.pushDiag(CHK_WARN_FLOAT_EPS, false, ii, si);
      }

      // 2. Assume contravariance: A_spec => A_impl  (spec interval ⊆ impl interval)
      let hasImplA = implC.getEffectiveInterval(ii, true, iLo, iHi, iSLo, iSHi);
      let hasSpecA = specC.getEffectiveInterval(si, true, sLo, sHi, sSLo, sSHi);
      if (hasImplA) {
        if (iLo[0] > iHi[0] || (iLo[0] == iHi[0] && (iSLo[0] != 0 || iSHi[0] != 0))) {
          rep.pushDiag(CHK_ERR_EMPTY_DOMAIN, true, implC.contractId, ii);
        } else if (!hasSpecA) {
          // Impl imposes assumption where spec had none (unrestricted) -> stronger assumption
          rep.pushDiag(CHK_ERR_ASSUME_STRONGER, true, ii, si);
        } else if (!intervalContained(sLo[0], sHi[0], sSLo[0], sSHi[0], iLo[0], iHi[0], iSLo[0], iSHi[0], tol)) {
          rep.pushDiag(CHK_ERR_ASSUME_STRONGER, true, ii, si);
        }
      }

      // 3. Guarantee covariance: G_impl => G_spec  (impl interval ⊆ spec interval)
      let hasImplG = implC.getEffectiveInterval(ii, false, iLo, iHi, iSLo, iSHi);
      let hasSpecG = specC.getEffectiveInterval(si, false, sLo, sHi, sSLo, sSHi);
      if (hasSpecG) {
        if (sLo[0] > sHi[0] || (sLo[0] == sHi[0] && (sSLo[0] != 0 || sSHi[0] != 0))) {
          rep.pushDiag(CHK_ERR_EMPTY_DOMAIN, true, specC.contractId, si);
        } else if (!hasImplG) {
          rep.pushDiag(CHK_ERR_UNSPECIFIED_GUARANTEE, true, ii, si);
        } else if (!intervalContained(iLo[0], iHi[0], iSLo[0], iSHi[0], sLo[0], sHi[0], sSLo[0], sSHi[0], tol)) {
          rep.pushDiag(CHK_ERR_GUARANTEE_WEAKER, true, ii, si);
        }
      }
    }

    // 4. Relational difference guarantee predicates: spec G(pA - pB op rhs) must be implied by impl
    for (let pi: i32 = 0; pi < specC.predCount; pi += 1) {
      let sp = specC.getPred(pi);
      if (sp.isAssume || sp.portB < 0) continue;
      let spA = specC.getPort(sp.portA);
      let spB = specC.getPort(sp.portB);
      let ipA = implC.findPortByName(spA.name);
      let ipB = implC.findPortByName(spB.name);
      if (ipA < 0 || ipB < 0) {
        rep.pushDiag(CHK_ERR_REL_PRED_VIOLATION, true, implC.contractId, pi);
        continue;
      }
      let matched = false;
      for (let qi: i32 = 0; qi < implC.predCount; qi += 1) {
        let ip = implC.getPred(qi);
        if (ip.isAssume || ip.portA != ipA || ip.portB != ipB || ip.op != sp.op) continue;
        if (sp.op == AG_PRED_REL_DIFF_LE && ip.hi <= sp.hi + tol) {
          matched = true;
          break;
        }
        if (sp.op == AG_PRED_REL_DIFF_GE && ip.lo >= sp.lo - tol) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        rep.pushDiag(CHK_ERR_REL_PRED_VIOLATION, true, implC.contractId, pi);
      }
    }

    // 5. Cross-language index base mismatch warning
    if (implC.indexBase >= 0 && specC.indexBase >= 0 && implC.indexBase != specC.indexBase) {
      rep.pushDiag(CHK_WARN_INDEX_BASE, false, implC.contractId, specC.contractId);
    }
  }

  return rep;
}

// ─── Compositional Contract System & Circularity Detector ────────────────────

export class ContractSystem {
  compCount: i32;
  compCap: i32;
  compPtrs: usize*;

  connCount: i32;
  connCap: i32;
  srcComp: i32*;
  srcPort: i32*;
  dstComp: i32*;
  dstPort: i32*;
  connDelayed: u8*;

  constructor() {
    this.compCount = 0;
    this.compCap = 16;
    this.connCount = 0;
    this.connCap = 32;
    unsafe {
      this.compPtrs = alloc(16 * 8) as usize*;
      this.srcComp = alloc(32 * 4) as i32*;
      this.srcPort = alloc(32 * 4) as i32*;
      this.dstComp = alloc(32 * 4) as i32*;
      this.dstPort = alloc(32 * 4) as i32*;
      this.connDelayed = alloc(32) as u8*;
    }
  }

  addComponent(c: AgContract): i32 {
    if (this.compCount >= this.compCap) {
      let nc = this.compCap * 2;
      unsafe {
        let np = alloc((nc as usize) * 8) as usize*;
        for (let i: i32 = 0; i < this.compCount; i += 1) np[i] = this.compPtrs[i];
        this.compPtrs = np;
      }
      this.compCap = nc;
    }
    let idx = this.compCount;
    unsafe {
      this.compPtrs[idx] = c as usize;
    }
    this.compCount = idx + 1;
    return idx;
  }

  getComponent(idx: i32): AgContract {
    unsafe {
      return this.compPtrs[idx] as AgContract;
    }
  }

  connect(srcC: i32, srcP: i32, dstC: i32, dstP: i32): i32 {
    return this.connectExt(srcC, srcP, dstC, dstP, false);
  }

  connectDelayed(srcC: i32, srcP: i32, dstC: i32, dstP: i32): i32 {
    return this.connectExt(srcC, srcP, dstC, dstP, true);
  }

  connectExt(srcC: i32, srcP: i32, dstC: i32, dstP: i32, delayed: bool): i32 {
    if (this.connCount >= this.connCap) {
      let nc = this.connCap * 2;
      unsafe {
        let nSC = alloc((nc as usize) * 4) as i32*;
        let nSP = alloc((nc as usize) * 4) as i32*;
        let nDC = alloc((nc as usize) * 4) as i32*;
        let nDP = alloc((nc as usize) * 4) as i32*;
        let nDl = alloc(nc as usize) as u8*;
        for (let i: i32 = 0; i < this.connCount; i += 1) {
          nSC[i] = this.srcComp[i];
          nSP[i] = this.srcPort[i];
          nDC[i] = this.dstComp[i];
          nDP[i] = this.dstPort[i];
          nDl[i] = this.connDelayed[i];
        }
        this.srcComp = nSC;
        this.srcPort = nSP;
        this.dstComp = nDC;
        this.dstPort = nDP;
        this.connDelayed = nDl;
      }
      this.connCap = nc;
    }
    let idx = this.connCount;
    unsafe {
      this.srcComp[idx] = srcC;
      this.srcPort[idx] = srcP;
      this.dstComp[idx] = dstC;
      this.dstPort[idx] = dstP;
      this.connDelayed[idx] = 1u8 if delayed else 0u8;
    }
    this.connCount = idx + 1;
    return idx;
  }

  cycleDfs(u: i32, state: u8*): bool {
    unsafe {
      state[u] = 1u8;
      for (let e: i32 = 0; e < this.connCount; e += 1) {
        if (this.connDelayed[e] != 0u8) continue;
        if (this.srcComp[e] != u) continue;
        let v = this.dstComp[e];
        if (v < 0 || v >= this.compCount) continue;
        if (state[v] == 1u8) return true;
        if (state[v] == 0u8 && this.cycleDfs(v, state)) return true;
      }
      state[u] = 2u8;
    }
    return false;
  }

  hasCircularDependency(): bool {
    if (this.compCount <= 0) return false;
    unsafe {
      let state = alloc(this.compCount as usize) as u8*;
      for (let i: i32 = 0; i < this.compCount; i += 1) state[i] = 0u8;
      for (let i: i32 = 0; i < this.compCount; i += 1) {
        if (state[i] == 0u8 && this.cycleDfs(i, state)) return true;
      }
    }
    return false;
  }

  composeAndVerify(eps: f64): ContractCheckReport {
    let rep = new ContractCheckReport(32);
    let tol = eps if eps >= 0.0 else 1.0e-9;

    // 1. Check circularity in non-delayed assume-guarantee graph
    if (this.hasCircularDependency()) {
      rep.pushDiag(CHK_ERR_CIRCULAR_AG, true, -1, -1);
    }

    unsafe {
      let gLo = alloc(8) as f64*;
      let gHi = alloc(8) as f64*;
      let gSLo = alloc(4) as i32*;
      let gSHi = alloc(4) as i32*;
      let aLo = alloc(8) as f64*;
      let aHi = alloc(8) as f64*;
      let aSLo = alloc(4) as i32*;
      let aSHi = alloc(4) as i32*;

      // 2. Verify every connection discharges consumer assumptions from producer guarantees
      for (let e: i32 = 0; e < this.connCount; e += 1) {
        let sc = this.srcComp[e];
        let sp = this.srcPort[e];
        let dc = this.dstComp[e];
        let dp = this.dstPort[e];
        if (sc < 0 || sc >= this.compCount || dc < 0 || dc >= this.compCount) {
          rep.pushDiag(CHK_ERR_PORT_MISSING, true, sc, dc);
          continue;
        }
        let srcC = this.getComponent(sc);
        let dstC = this.getComponent(dc);
        if (sp < 0 || sp >= srcC.portCount || dp < 0 || dp >= dstC.portCount) {
          rep.pushDiag(CHK_ERR_PORT_MISSING, true, sc, dc);
          continue;
        }
        let srcSig = srcC.getPort(sp);
        let dstSig = dstC.getPort(dp);
        rep.checkedCount += 1;

        if (srcSig.dir == AG_PORT_IN || dstSig.dir == AG_PORT_OUT) {
          rep.pushDiag(CHK_ERR_PORT_DIR, true, sc, dc);
        }
        if (srcSig.typeKind != dstSig.typeKind && srcSig.typeKind != 0 && dstSig.typeKind != 0) {
          rep.pushDiag(CHK_ERR_PORT_TYPE, true, sc, dc);
        }
        if (!srcSig.dim.equals(dstSig.dim)) {
          rep.pushDiag(CHK_ERR_PORT_DIM, true, sc, dc);
        }
        if (srcSig.nullable && !dstSig.nullable) {
          rep.pushDiag(CHK_ERR_PORT_NULLABILITY, true, sc, dc);
        }
        if (srcSig.arrayLen >= 0 && dstSig.arrayLen >= 0 && srcSig.arrayLen < dstSig.arrayLen) {
          rep.pushDiag(CHK_ERR_PORT_ARRAY_LEN, true, sc, dc);
        }
        if (srcC.indexBase >= 0 && dstC.indexBase >= 0 && srcC.indexBase != dstC.indexBase) {
          rep.pushDiag(CHK_WARN_INDEX_BASE, false, sc, dc);
        }

        let hasG = srcC.getEffectiveInterval(sp, false, gLo, gHi, gSLo, gSHi);
        let hasA = dstC.getEffectiveInterval(dp, true, aLo, aHi, aSLo, aSHi);
        if (hasA) {
          if (!hasG) {
            rep.pushDiag(CHK_ERR_COMPOSE_DISCHARGE, true, sc, dc);
          } else if (!intervalContained(gLo[0], gHi[0], gSLo[0], gSHi[0], aLo[0], aHi[0], aSLo[0], aSHi[0], tol)) {
            rep.pushDiag(CHK_ERR_COMPOSE_DISCHARGE, true, sc, dc);
          }
        }
      }
    }

    return rep;
  }
}

// Sequential composition helper: A (in -> mid) ; B (mid -> out).
export function composeSequentialContracts(
  contractId: i32,
  name: String,
  firstC: AgContract,
  secondC: AgContract
): AgContract {
  let out = new AgContract(contractId, name, firstC.lang);
  unsafe {
    let lo = alloc(8) as f64*;
    let hi = alloc(8) as f64*;
    let sLo = alloc(4) as i32*;
    let sHi = alloc(4) as i32*;

    for (let i: i32 = 0; i < firstC.portCount; i += 1) {
      let p = firstC.getPort(i);
      if (p.dir == AG_PORT_IN || p.dir == AG_PORT_INOUT) {
        let pid = out.addPort(p.name, p.dir, p.typeKind, p.dim, p.nullable, p.arrayLen);
        if (firstC.getEffectiveInterval(i, true, lo, hi, sLo, sHi)) {
          out.addAssumeRange(pid, lo[0], hi[0]);
        }
      }
    }
    for (let j: i32 = 0; j < secondC.portCount; j += 1) {
      let p = secondC.getPort(j);
      if (p.dir == AG_PORT_OUT || p.dir == AG_PORT_INOUT) {
        let pid = out.addPort(p.name, p.dir, p.typeKind, p.dim, p.nullable, p.arrayLen);
        if (secondC.getEffectiveInterval(j, false, lo, hi, sLo, sHi)) {
          out.addGuaranteeRange(pid, lo[0], hi[0]);
        }
      }
    }
  }
  out.computeDigest();
  return out;
}

export function dummyEmptyDimForChecker(): bool {
  let d = dimTagNone();
  return !d.hasUnit;
}
