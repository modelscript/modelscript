// SPDX-License-Identifier: AGPL-3.0-or-later
// HDL Structural & Safety Verifier:
//   - Combinational-loop detection (DFS over @comb edges; registered paths break loops)
//   - Clock-domain crossing (CDC) 2-FF synchronizer verification
//   - Latch-inference warning on incomplete combinational mux/branch assignments
//   - Bit-width validity & truncation error detection
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";

export const HDL_SIG_INPUT: i32 = 0;
export const HDL_SIG_OUTPUT: i32 = 1;
export const HDL_SIG_WIRE: i32 = 2;
export const HDL_SIG_REG: i32 = 3;

export const HDL_OK: i32 = 0;
export const HDL_ERR_COMB_LOOP: i32 = 1;
export const HDL_ERR_CDC_UNSYNC: i32 = 2;
export const HDL_WARN_LATCH_INFERRED: i32 = 3;
export const HDL_ERR_WIDTH_TRUNC: i32 = 4;
export const HDL_ERR_INVALID_WIDTH: i32 = 5;

export class HdlReport {
  verified: bool;
  errCount: i32;
  warnCount: i32;
  diagCount: i32;
  diagCap: i32;
  diagCodes: i32*;
  diagIsErr: u8*;
  diagSigA: i32*;
  diagSigB: i32*;

  constructor() {
    let cap = 32;
    this.verified = true;
    this.errCount = 0;
    this.warnCount = 0;
    this.diagCount = 0;
    this.diagCap = cap;
    unsafe {
      this.diagCodes = alloc((cap as usize) * 4) as i32*;
      this.diagIsErr = alloc(cap as usize) as u8*;
      this.diagSigA = alloc((cap as usize) * 4) as i32*;
      this.diagSigB = alloc((cap as usize) * 4) as i32*;
    }
  }

  pushDiag(code: i32, isErr: bool, sigA: i32, sigB: i32): void {
    if (this.diagCount >= this.diagCap) {
      let nc = this.diagCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nE = alloc(nc as usize) as u8*;
        let nA = alloc((nc as usize) * 4) as i32*;
        let nB = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) {
          nC[i] = this.diagCodes[i];
          nE[i] = this.diagIsErr[i];
          nA[i] = this.diagSigA[i];
          nB[i] = this.diagSigB[i];
        }
        this.diagCodes = nC;
        this.diagIsErr = nE;
        this.diagSigA = nA;
        this.diagSigB = nB;
      }
      this.diagCap = nc;
    }
    let idx = this.diagCount;
    unsafe {
      this.diagCodes[idx] = code;
      this.diagIsErr[idx] = 1u8 if isErr else 0u8;
      this.diagSigA[idx] = sigA;
      this.diagSigB[idx] = sigB;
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
}

export class HdlVerifier {
  clkCount: i32;

  // Signals
  sigCount: i32;
  sigCap: i32;
  sigNamePtrs: usize*;
  sigNameLens: i32*;
  sigKinds: i32*;
  sigWidths: i32*;
  sigClks: i32*; // -1 for async / pure comb

  // Combinational edges: dst depends on src
  combCount: i32;
  combCap: i32;
  combDst: i32*;
  combSrc: i32*;
  combSrcWidth: i32*;

  // Sequential (FF/register) edges: dstReg <= src sampled on clkId
  seqCount: i32;
  seqCap: i32;
  seqDst: i32*;
  seqSrc: i32*;
  seqClk: i32*;
  seqSrcWidth: i32*;

  // Combinational conditional / mux completeness records
  muxCount: i32;
  muxCap: i32;
  muxDst: i32*;
  muxComplete: u8*;

  constructor() {
    this.clkCount = 0;
    this.sigCount = 0;
    this.sigCap = 32;
    this.combCount = 0;
    this.combCap = 64;
    this.seqCount = 0;
    this.seqCap = 64;
    this.muxCount = 0;
    this.muxCap = 32;
    unsafe {
      this.sigNamePtrs = alloc(32 * 8) as usize*;
      this.sigNameLens = alloc(32 * 4) as i32*;
      this.sigKinds = alloc(32 * 4) as i32*;
      this.sigWidths = alloc(32 * 4) as i32*;
      this.sigClks = alloc(32 * 4) as i32*;
      this.combDst = alloc(64 * 4) as i32*;
      this.combSrc = alloc(64 * 4) as i32*;
      this.combSrcWidth = alloc(64 * 4) as i32*;
      this.seqDst = alloc(64 * 4) as i32*;
      this.seqSrc = alloc(64 * 4) as i32*;
      this.seqClk = alloc(64 * 4) as i32*;
      this.seqSrcWidth = alloc(64 * 4) as i32*;
      this.muxDst = alloc(32 * 4) as i32*;
      this.muxComplete = alloc(32) as u8*;
    }
  }

  addClockDomain(): i32 {
    let cid = this.clkCount;
    this.clkCount = cid + 1;
    return cid;
  }

  addSignal(name: String, kind: i32, bitWidth: i32, clockDomain: i32): i32 {
    if (this.sigCount >= this.sigCap) {
      let nc = this.sigCap * 2;
      unsafe {
        let nP = alloc((nc as usize) * 8) as usize*;
        let nL = alloc((nc as usize) * 4) as i32*;
        let nK = alloc((nc as usize) * 4) as i32*;
        let nW = alloc((nc as usize) * 4) as i32*;
        let nC = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.sigCount; i += 1) {
          nP[i] = this.sigNamePtrs[i];
          nL[i] = this.sigNameLens[i];
          nK[i] = this.sigKinds[i];
          nW[i] = this.sigWidths[i];
          nC[i] = this.sigClks[i];
        }
        this.sigNamePtrs = nP;
        this.sigNameLens = nL;
        this.sigKinds = nK;
        this.sigWidths = nW;
        this.sigClks = nC;
      }
      this.sigCap = nc;
    }
    let id = this.sigCount;
    unsafe {
      this.sigNamePtrs[id] = name.data as usize;
      this.sigNameLens[id] = name.len as i32;
      this.sigKinds[id] = kind;
      this.sigWidths[id] = bitWidth;
      this.sigClks[id] = clockDomain;
    }
    this.sigCount = id + 1;
    return id;
  }

  addCombAssign(dstSig: i32, srcSig: i32, srcWidthOverride: i32): void {
    if (this.combCount >= this.combCap) {
      let nc = this.combCap * 2;
      unsafe {
        let nD = alloc((nc as usize) * 4) as i32*;
        let nS = alloc((nc as usize) * 4) as i32*;
        let nW = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.combCount; i += 1) {
          nD[i] = this.combDst[i];
          nS[i] = this.combSrc[i];
          nW[i] = this.combSrcWidth[i];
        }
        this.combDst = nD;
        this.combSrc = nS;
        this.combSrcWidth = nW;
      }
      this.combCap = nc;
    }
    let idx = this.combCount;
    unsafe {
      this.combDst[idx] = dstSig;
      this.combSrc[idx] = srcSig;
      let sw = srcWidthOverride;
      if (sw <= 0 && srcSig >= 0 && srcSig < this.sigCount) {
        sw = this.sigWidths[srcSig];
      }
      this.combSrcWidth[idx] = sw;
    }
    this.combCount = idx + 1;
  }

  addSeqAssign(dstSig: i32, srcSig: i32, clkId: i32, srcWidthOverride: i32): void {
    if (this.seqCount >= this.seqCap) {
      let nc = this.seqCap * 2;
      unsafe {
        let nD = alloc((nc as usize) * 4) as i32*;
        let nS = alloc((nc as usize) * 4) as i32*;
        let nC = alloc((nc as usize) * 4) as i32*;
        let nW = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.seqCount; i += 1) {
          nD[i] = this.seqDst[i];
          nS[i] = this.seqSrc[i];
          nC[i] = this.seqClk[i];
          nW[i] = this.seqSrcWidth[i];
        }
        this.seqDst = nD;
        this.seqSrc = nS;
        this.seqClk = nC;
        this.seqSrcWidth = nW;
      }
      this.seqCap = nc;
    }
    let idx = this.seqCount;
    unsafe {
      this.seqDst[idx] = dstSig;
      this.seqSrc[idx] = srcSig;
      this.seqClk[idx] = clkId;
      this.sigClks[dstSig] = clkId;
      let sw = srcWidthOverride;
      if (sw <= 0 && srcSig >= 0 && srcSig < this.sigCount) {
        sw = this.sigWidths[srcSig];
      }
      this.seqSrcWidth[idx] = sw;
    }
    this.seqCount = idx + 1;
  }

  addCombBranch(dstSig: i32, hasDefaultOrElse: bool, assignedInAllBranches: bool): void {
    if (this.muxCount >= this.muxCap) {
      let nc = this.muxCap * 2;
      unsafe {
        let nD = alloc((nc as usize) * 4) as i32*;
        let nC = alloc(nc as usize) as u8*;
        for (let i: i32 = 0; i < this.muxCount; i += 1) {
          nD[i] = this.muxDst[i];
          nC[i] = this.muxComplete[i];
        }
        this.muxDst = nD;
        this.muxComplete = nC;
      }
      this.muxCap = nc;
    }
    let idx = this.muxCount;
    unsafe {
      this.muxDst[idx] = dstSig;
      this.muxComplete[idx] = 1u8 if (hasDefaultOrElse && assignedInAllBranches) else 0u8;
    }
    this.muxCount = idx + 1;
  }

  combCycleDfs(u: i32, state: u8*): bool {
    unsafe {
      state[u] = 1u8;
      for (let e: i32 = 0; e < this.combCount; e += 1) {
        if (this.combDst[e] != u) continue;
        let v = this.combSrc[e];
        if (v < 0 || v >= this.sigCount) continue;
        if (state[v] == 1u8) return true;
        if (state[v] == 0u8 && this.combCycleDfs(v, state)) return true;
      }
      state[u] = 2u8;
    }
    return false;
  }

  // Returns true if `sync1` feeds strictly one register stage `sync2` clocked by `dstClk`
  // before fanning out to any other consumer in `dstClk` (classic 2-FF CDC synchronizer).
  hasTwoFfSynchronizer(sync1: i32, dstClk: i32): bool {
    let foundSecond = false;
    let totalConsumersInClk: i32 = 0;
    unsafe {
      for (let e: i32 = 0; e < this.combCount; e += 1) {
        if (this.combSrc[e] == sync1) {
          let dst = this.combDst[e];
          if (dst >= 0 && dst < this.sigCount && this.sigClks[dst] == dstClk) {
            return false;
          }
          if (dst >= 0 && dst < this.sigCount && this.sigClks[dst] < 0) {
            return false;
          }
        }
      }
      for (let s: i32 = 0; s < this.seqCount; s += 1) {
        if (this.seqSrc[s] == sync1 && this.seqClk[s] == dstClk) {
          totalConsumersInClk += 1;
          let d2 = this.seqDst[s];
          if (d2 >= 0 && d2 < this.sigCount && this.sigKinds[d2] == HDL_SIG_REG) {
            foundSecond = true;
          }
        }
      }
    }
    return foundSecond && totalConsumersInClk == 1;
  }

  verify(): HdlReport {
    let rep = new HdlReport();
    let n = this.sigCount;

    unsafe {
      // 1. Validate signal bit widths
      for (let i: i32 = 0; i < n; i += 1) {
        let w = this.sigWidths[i];
        if (w <= 0 || w > 65536) {
          rep.pushDiag(HDL_ERR_INVALID_WIDTH, true, i, w);
        }
      }

      // 2. Combinational loop detection (only @comb edges; seq edges break cycles)
      if (n > 0) {
        let state = alloc(n as usize) as u8*;
        for (let i: i32 = 0; i < n; i += 1) state[i] = 0u8;
        for (let i: i32 = 0; i < n; i += 1) {
          if (state[i] == 0u8 && this.combCycleDfs(i, state)) {
            rep.pushDiag(HDL_ERR_COMB_LOOP, true, i, -1);
            break;
          }
        }
      }

      // 3. Bit-width truncation checks on comb & seq assignments
      for (let e: i32 = 0; e < this.combCount; e += 1) {
        let dst = this.combDst[e];
        let srcW = this.combSrcWidth[e];
        if (dst >= 0 && dst < n && srcW > this.sigWidths[dst]) {
          rep.pushDiag(HDL_ERR_WIDTH_TRUNC, true, dst, srcW);
        }
      }
      for (let s: i32 = 0; s < this.seqCount; s += 1) {
        let dst = this.seqDst[s];
        let srcW = this.seqSrcWidth[s];
        if (dst >= 0 && dst < n && srcW > this.sigWidths[dst]) {
          rep.pushDiag(HDL_ERR_WIDTH_TRUNC, true, dst, srcW);
        }
      }

      // 4. Clock-domain crossing (CDC) 2-FF synchronizer check
      for (let s: i32 = 0; s < this.seqCount; s += 1) {
        let dst = this.seqDst[s];
        let src = this.seqSrc[s];
        let dstClk = this.seqClk[s];
        if (src < 0 || src >= n || dst < 0 || dst >= n) continue;
        let srcClk = this.sigClks[src];
        if (srcClk >= 0 && dstClk >= 0 && srcClk != dstClk) {
          // Cross-domain capture at `dst` (FF stage 1): requires single dedicated FF stage 2 in dstClk
          if (!this.hasTwoFfSynchronizer(dst, dstClk)) {
            rep.pushDiag(HDL_ERR_CDC_UNSYNC, true, src, dst);
          }
        }
      }
      // Also flag combinational sampling across distinct clock domains
      for (let e: i32 = 0; e < this.combCount; e += 1) {
        let dst = this.combDst[e];
        let src = this.combSrc[e];
        if (src < 0 || src >= n || dst < 0 || dst >= n) continue;
        let srcClk = this.sigClks[src];
        let dstClk = this.sigClks[dst];
        if (srcClk >= 0 && dstClk >= 0 && srcClk != dstClk) {
          rep.pushDiag(HDL_ERR_CDC_UNSYNC, true, src, dst);
        }
      }

      // 5. Latch inference warnings on incomplete combinational branch assignments
      for (let m: i32 = 0; m < this.muxCount; m += 1) {
        if (this.muxComplete[m] == 0u8) {
          rep.pushDiag(HDL_WARN_LATCH_INFERRED, false, this.muxDst[m], -1);
        }
      }
    }

    return rep;
  }
}
