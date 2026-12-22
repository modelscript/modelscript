// SPDX-License-Identifier: AGPL-3.0-or-later
// Trace-Region Witness Validation across Discrete & Continuous Step Intervals.
// Validates monotonicity, mode transitions, safe box containment, Lipschitz jump bounds,
// minimum dwell times, and horizon coverage.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { auditAbsF64, auditIsFinite } from "./contracts-core";

export const TR_OK: i32 = 0;
export const TR_ERR_TIME_NON_MONO: i32 = 1;
export const TR_ERR_UNKNOWN_REGION: i32 = 2;
export const TR_ERR_OUT_OF_REGION: i32 = 3;
export const TR_ERR_TIME_OUT_OF_REGION: i32 = 4;
export const TR_ERR_JUMP_TOO_LARGE: i32 = 5;
export const TR_ERR_MODE_TRANSITION: i32 = 6;
export const TR_ERR_DWELL_TIME: i32 = 7;
export const TR_ERR_NON_FINITE: i32 = 8;
export const TR_ERR_GAP_UNCOVERED: i32 = 9;
export const TR_ERR_EMPTY_WITNESS: i32 = 10;

export class RegionEnvelope {
  regionId: i32;
  modeId: i32;
  isDiscrete: bool;
  tStart: f64;
  tEnd: f64;
  minDwell: f64;
  maxVars: i32;
  hasBound: u8*;
  varLo: f64*;
  varHi: f64*;
  hasSlope: u8*;
  maxSlope: f64*;

  constructor(
    regionId: i32,
    modeId: i32,
    isDiscrete: bool,
    tStart: f64,
    tEnd: f64,
    maxVars: i32
  ) {
    let mv = maxVars if maxVars > 0 else 8;
    this.regionId = regionId;
    this.modeId = modeId;
    this.isDiscrete = isDiscrete;
    this.tStart = tStart;
    this.tEnd = tEnd;
    this.minDwell = 0.0;
    this.maxVars = mv;
    unsafe {
      this.hasBound = alloc(mv as usize) as u8*;
      this.varLo = alloc((mv as usize) * 8) as f64*;
      this.varHi = alloc((mv as usize) * 8) as f64*;
      this.hasSlope = alloc(mv as usize) as u8*;
      this.maxSlope = alloc((mv as usize) * 8) as f64*;
      for (let i: i32 = 0; i < mv; i += 1) {
        this.hasBound[i] = 0u8;
        this.varLo[i] = -1.0e308;
        this.varHi[i] = 1.0e308;
        this.hasSlope[i] = 0u8;
        this.maxSlope[i] = 1.0e308;
      }
    }
  }

  setVarBox(varId: i32, lo: f64, hi: f64): void {
    if (varId < 0 || varId >= this.maxVars) return;
    unsafe {
      this.hasBound[varId] = 1u8;
      this.varLo[varId] = lo;
      this.varHi[varId] = hi;
    }
  }

  setVarMaxSlope(varId: i32, slope: f64): void {
    if (varId < 0 || varId >= this.maxVars) return;
    unsafe {
      this.hasSlope[varId] = 1u8;
      this.maxSlope[varId] = slope;
    }
  }

  setMinDwell(dwell: f64): void {
    this.minDwell = dwell if dwell > 0.0 else 0.0;
  }
}

// TraceWitness stores either discrete point samples (tLo == tHi) or continuous reachable
// interval segments ([tLo, tHi] with per-variable enclosing interval [lo, hi]).
export class TraceWitness {
  maxVars: i32;
  segCount: i32;
  segCap: i32;
  tLo: f64*;
  tHi: f64*;
  modeIds: i32*;
  regionIds: i32*;
  valLo: f64*; // segIdx * maxVars + varId
  valHi: f64*;
  valSet: u8*;

  constructor(maxVars: i32, initCap: i32) {
    let mv = maxVars if maxVars > 0 else 8;
    let cap = initCap if initCap > 8 else 32;
    this.maxVars = mv;
    this.segCount = 0;
    this.segCap = cap;
    unsafe {
      this.tLo = alloc((cap as usize) * 8) as f64*;
      this.tHi = alloc((cap as usize) * 8) as f64*;
      this.modeIds = alloc((cap as usize) * 4) as i32*;
      this.regionIds = alloc((cap as usize) * 4) as i32*;
      let total = cap * mv;
      this.valLo = alloc((total as usize) * 8) as f64*;
      this.valHi = alloc((total as usize) * 8) as f64*;
      this.valSet = alloc(total as usize) as u8*;
      for (let i: i32 = 0; i < total; i += 1) {
        this.valLo[i] = 0.0;
        this.valHi[i] = 0.0;
        this.valSet[i] = 0u8;
      }
    }
  }

  ensureCap(): void {
    if (this.segCount < this.segCap) return;
    let nc = this.segCap * 2;
    let mv = this.maxVars;
    let oldTot = this.segCap * mv;
    let newTot = nc * mv;
    unsafe {
      let nTLo = alloc((nc as usize) * 8) as f64*;
      let nTHi = alloc((nc as usize) * 8) as f64*;
      let nMd = alloc((nc as usize) * 4) as i32*;
      let nRg = alloc((nc as usize) * 4) as i32*;
      let nVLo = alloc((newTot as usize) * 8) as f64*;
      let nVHi = alloc((newTot as usize) * 8) as f64*;
      let nVSet = alloc(newTot as usize) as u8*;
      for (let i: i32 = 0; i < this.segCount; i += 1) {
        nTLo[i] = this.tLo[i];
        nTHi[i] = this.tHi[i];
        nMd[i] = this.modeIds[i];
        nRg[i] = this.regionIds[i];
      }
      for (let i: i32 = 0; i < oldTot; i += 1) {
        nVLo[i] = this.valLo[i];
        nVHi[i] = this.valHi[i];
        nVSet[i] = this.valSet[i];
      }
      for (let i: i32 = oldTot; i < newTot; i += 1) {
        nVLo[i] = 0.0;
        nVHi[i] = 0.0;
        nVSet[i] = 0u8;
      }
      this.tLo = nTLo;
      this.tHi = nTHi;
      this.modeIds = nMd;
      this.regionIds = nRg;
      this.valLo = nVLo;
      this.valHi = nVHi;
      this.valSet = nVSet;
    }
    this.segCap = nc;
  }

  addSample(t: f64, modeId: i32, regionId: i32): i32 {
    return this.addSegment(t, t, modeId, regionId);
  }

  addSegment(tLoVal: f64, tHiVal: f64, modeId: i32, regionId: i32): i32 {
    this.ensureCap();
    let idx = this.segCount;
    unsafe {
      this.tLo[idx] = tLoVal;
      this.tHi[idx] = tHiVal;
      this.modeIds[idx] = modeId;
      this.regionIds[idx] = regionId;
    }
    this.segCount = idx + 1;
    return idx;
  }

  setVarVal(segIdx: i32, varId: i32, val: f64): void {
    this.setVarBox(segIdx, varId, val, val);
  }

  setVarBox(segIdx: i32, varId: i32, lo: f64, hi: f64): void {
    if (segIdx < 0 || segIdx >= this.segCount || varId < 0 || varId >= this.maxVars) return;
    let off = segIdx * this.maxVars + varId;
    unsafe {
      this.valLo[off] = lo;
      this.valHi[off] = hi;
      this.valSet[off] = 1u8;
    }
  }
}

export class TraceRegionReport {
  verified: bool;
  errCount: i32;
  checkedSegments: i32;
  diagCount: i32;
  diagCap: i32;
  diagCodes: i32*;
  diagSegIdx: i32*;
  diagVarId: i32*;

  constructor() {
    let cap = 32;
    this.verified = true;
    this.errCount = 0;
    this.checkedSegments = 0;
    this.diagCount = 0;
    this.diagCap = cap;
    unsafe {
      this.diagCodes = alloc((cap as usize) * 4) as i32*;
      this.diagSegIdx = alloc((cap as usize) * 4) as i32*;
      this.diagVarId = alloc((cap as usize) * 4) as i32*;
    }
  }

  pushErr(code: i32, segIdx: i32, varId: i32): void {
    if (this.diagCount >= this.diagCap) {
      let nc = this.diagCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nS = alloc((nc as usize) * 4) as i32*;
        let nV = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) {
          nC[i] = this.diagCodes[i];
          nS[i] = this.diagSegIdx[i];
          nV[i] = this.diagVarId[i];
        }
        this.diagCodes = nC;
        this.diagSegIdx = nS;
        this.diagVarId = nV;
      }
      this.diagCap = nc;
    }
    let idx = this.diagCount;
    unsafe {
      this.diagCodes[idx] = code;
      this.diagSegIdx[idx] = segIdx;
      this.diagVarId[idx] = varId;
    }
    this.diagCount = idx + 1;
    this.errCount += 1;
    this.verified = false;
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

export class TraceRegionVerifier {
  regionCount: i32;
  regionCap: i32;
  regionPtrs: usize*;

  transCount: i32;
  transCap: i32;
  transFrom: i32*;
  transTo: i32*;

  hasHorizon: bool;
  horizonStart: f64;
  horizonEnd: f64;
  maxGap: f64;

  constructor() {
    this.regionCount = 0;
    this.regionCap = 16;
    this.transCount = 0;
    this.transCap = 32;
    this.hasHorizon = false;
    this.horizonStart = 0.0;
    this.horizonEnd = 0.0;
    this.maxGap = 1.0e-6;
    unsafe {
      this.regionPtrs = alloc(16 * 8) as usize*;
      this.transFrom = alloc(32 * 4) as i32*;
      this.transTo = alloc(32 * 4) as i32*;
    }
  }

  setHorizon(tStart: f64, tEnd: f64, maxGap: f64): void {
    this.hasHorizon = true;
    this.horizonStart = tStart;
    this.horizonEnd = tEnd;
    this.maxGap = maxGap if maxGap >= 0.0 else 0.0;
  }

  addRegion(r: RegionEnvelope): i32 {
    if (this.regionCount >= this.regionCap) {
      let nc = this.regionCap * 2;
      unsafe {
        let np = alloc((nc as usize) * 8) as usize*;
        for (let i: i32 = 0; i < this.regionCount; i += 1) np[i] = this.regionPtrs[i];
        this.regionPtrs = np;
      }
      this.regionCap = nc;
    }
    let idx = this.regionCount;
    unsafe {
      this.regionPtrs[idx] = r as usize;
    }
    this.regionCount = idx + 1;
    return idx;
  }

  findRegionById(regionId: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.regionCount; i += 1) {
        let r = this.regionPtrs[i] as RegionEnvelope;
        if (r.regionId == regionId) return i;
      }
    }
    return -1;
  }

  getRegion(idx: i32): RegionEnvelope {
    unsafe {
      return this.regionPtrs[idx] as RegionEnvelope;
    }
  }

  addAllowedTransition(fromMode: i32, toMode: i32): void {
    if (this.transCount >= this.transCap) {
      let nc = this.transCap * 2;
      unsafe {
        let nF = alloc((nc as usize) * 4) as i32*;
        let nT = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.transCount; i += 1) {
          nF[i] = this.transFrom[i];
          nT[i] = this.transTo[i];
        }
        this.transFrom = nF;
        this.transTo = nT;
      }
      this.transCap = nc;
    }
    let idx = this.transCount;
    unsafe {
      this.transFrom[idx] = fromMode;
      this.transTo[idx] = toMode;
    }
    this.transCount = idx + 1;
  }

  isTransitionAllowed(fromMode: i32, toMode: i32): bool {
    if (fromMode == toMode) return true;
    if (this.transCount == 0) return true;
    unsafe {
      for (let i: i32 = 0; i < this.transCount; i += 1) {
        if (this.transFrom[i] == fromMode && this.transTo[i] == toMode) return true;
      }
    }
    return false;
  }

  verifyWitness(w: TraceWitness, eps: f64): TraceRegionReport {
    let rep = new TraceRegionReport();
    let tol = eps if eps >= 0.0 else 1.0e-9;
    if (w.segCount <= 0) {
      rep.pushErr(TR_ERR_EMPTY_WITNESS, -1, -1);
      return rep;
    }

    let modeEnterTime: f64 = 0.0;
    let prevMode: i32 = -1;
    let prevRegionIdx: i32 = -1;
    let prevTHi: f64 = 0.0;
    let prevTLo: f64 = 0.0;

    unsafe {
      for (let s: i32 = 0; s < w.segCount; s += 1) {
        let curTLo = w.tLo[s];
        let curTHi = w.tHi[s];
        let curMode = w.modeIds[s];
        let curRegId = w.regionIds[s];
        rep.checkedSegments += 1;

        if (!auditIsFinite(curTLo) || !auditIsFinite(curTHi)) {
          rep.pushErr(TR_ERR_NON_FINITE, s, -1);
          continue;
        }
        if (curTHi < curTLo - tol) {
          rep.pushErr(TR_ERR_TIME_NON_MONO, s, -1);
        }

        let regIdx = this.findRegionById(curRegId);
        if (regIdx < 0) {
          rep.pushErr(TR_ERR_UNKNOWN_REGION, s, -1);
          continue;
        }
        let reg = this.getRegion(regIdx);

        // Time window containment
        if (curTLo < reg.tStart - tol || curTHi > reg.tEnd + tol) {
          rep.pushErr(TR_ERR_TIME_OUT_OF_REGION, s, -1);
        }

        // Transition, monotonicity, dwell time, and gap checks
        if (s == 0) {
          modeEnterTime = curTLo;
          if (this.hasHorizon && curTLo > this.horizonStart + this.maxGap + tol) {
            rep.pushErr(TR_ERR_GAP_UNCOVERED, s, -1);
          }
        } else {
          if (curTLo < prevTLo - tol) {
            rep.pushErr(TR_ERR_TIME_NON_MONO, s, -1);
          }
          if (this.hasHorizon && curTLo > prevTHi + this.maxGap + tol) {
            rep.pushErr(TR_ERR_GAP_UNCOVERED, s, -1);
          }
          if (curMode != prevMode) {
            if (!this.isTransitionAllowed(prevMode, curMode)) {
              rep.pushErr(TR_ERR_MODE_TRANSITION, s, -1);
            }
            if (prevRegionIdx >= 0) {
              let prevReg = this.getRegion(prevRegionIdx);
              if (curTLo - modeEnterTime < prevReg.minDwell - tol) {
                rep.pushErr(TR_ERR_DWELL_TIME, s, -1);
              }
            }
            modeEnterTime = curTLo;
          }
        }

        // Per-variable finite, box containment, and Lipschitz jump checks
        let lim = w.maxVars if w.maxVars < reg.maxVars else reg.maxVars;
        for (let v: i32 = 0; v < lim; v += 1) {
          let off = s * w.maxVars + v;
          if (w.valSet[off] == 0u8) continue;
          let vLo = w.valLo[off];
          let vHi = w.valHi[off];
          if (!auditIsFinite(vLo) || !auditIsFinite(vHi) || vLo > vHi + tol) {
            rep.pushErr(TR_ERR_NON_FINITE, s, v);
            continue;
          }
          if (reg.hasBound[v] != 0u8) {
            if (vLo < reg.varLo[v] - tol || vHi > reg.varHi[v] + tol) {
              rep.pushErr(TR_ERR_OUT_OF_REGION, s, v);
            }
          }
          if (s > 0 && reg.hasSlope[v] != 0u8 && curMode == prevMode) {
            let pOff = (s - 1) * w.maxVars + v;
            if (w.valSet[pOff] != 0u8) {
              let dt = curTLo - prevTHi;
              if (dt < 0.0) dt = curTHi - prevTLo;
              if (dt > 0.0) {
                let d1 = auditAbsF64(vHi - w.valLo[pOff]);
                let d2 = auditAbsF64(w.valHi[pOff] - vLo);
                let dMax = d1 if d1 > d2 else d2;
                if (dMax > reg.maxSlope[v] * dt + tol) {
                  rep.pushErr(TR_ERR_JUMP_TOO_LARGE, s, v);
                }
              }
            }
          }
        }

        prevMode = curMode;
        prevRegionIdx = regIdx;
        prevTLo = curTLo;
        prevTHi = curTHi;
      }

      if (this.hasHorizon && prevTHi < this.horizonEnd - this.maxGap - tol) {
        rep.pushErr(TR_ERR_GAP_UNCOVERED, w.segCount - 1, -1);
      }
    }

    return rep;
  }
}
