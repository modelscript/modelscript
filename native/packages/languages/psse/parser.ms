// SPDX-License-Identifier: AGPL-3.0-or-later
// PSS/E .raw (v33 / v34) parser: case header, buses, loads, fixed shunts,
// generators, transmission branches, and 2-winding / 3-winding transformers.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";

export const PSSE_BUS_PQ: i32 = 1;
export const PSSE_BUS_PV: i32 = 2;
export const PSSE_BUS_SLACK: i32 = 3;
export const PSSE_BUS_ISOLATED: i32 = 4;

const PSSE_PI: f64 = 3.141592653589793;

export class PsseCase {
  version: i32; // 33, 34, etc.
  sbase: f64;
  baseFreqHz: f64;

  nBuses: i32;
  busCap: i32;
  busIds: i32*;
  busTypes: i32*;
  busBaseKv: f64*;
  busVm: f64*;
  busVaRad: f64*;
  busPGenMw: f64*;
  busQGenMvar: f64*;
  busPLoadMw: f64*;
  busQLoadMvar: f64*;
  busGShuntPu: f64*;
  busBShuntPu: f64*;

  nBranches: i32;
  branchCap: i32;
  brFrom: i32*;   // Dense bus index 0..nBuses-1
  brTo: i32*;     // Dense bus index 0..nBuses-1
  brR: f64*;
  brX: f64*;
  brB: f64*;
  brTap: f64*;
  brShiftRad: f64*;
  brInService: i32*;

  constructor() {
    this.version = 33;
    this.sbase = 100.0;
    this.baseFreqHz = 60.0;
    this.nBuses = 0; this.busCap = 64;
    this.nBranches = 0; this.branchCap = 128;
    unsafe {
      this.busIds = alloc((this.busCap as usize) * 4) as i32*;
      this.busTypes = alloc((this.busCap as usize) * 4) as i32*;
      this.busBaseKv = alloc((this.busCap as usize) * 8) as f64*;
      this.busVm = alloc((this.busCap as usize) * 8) as f64*;
      this.busVaRad = alloc((this.busCap as usize) * 8) as f64*;
      this.busPGenMw = alloc((this.busCap as usize) * 8) as f64*;
      this.busQGenMvar = alloc((this.busCap as usize) * 8) as f64*;
      this.busPLoadMw = alloc((this.busCap as usize) * 8) as f64*;
      this.busQLoadMvar = alloc((this.busCap as usize) * 8) as f64*;
      this.busGShuntPu = alloc((this.busCap as usize) * 8) as f64*;
      this.busBShuntPu = alloc((this.busCap as usize) * 8) as f64*;

      this.brFrom = alloc((this.branchCap as usize) * 4) as i32*;
      this.brTo = alloc((this.branchCap as usize) * 4) as i32*;
      this.brR = alloc((this.branchCap as usize) * 8) as f64*;
      this.brX = alloc((this.branchCap as usize) * 8) as f64*;
      this.brB = alloc((this.branchCap as usize) * 8) as f64*;
      this.brTap = alloc((this.branchCap as usize) * 8) as f64*;
      this.brShiftRad = alloc((this.branchCap as usize) * 8) as f64*;
      this.brInService = alloc((this.branchCap as usize) * 4) as i32*;
    }
  }

  addBus(id: i32, busType: i32, baseKv: f64, vm: f64, vaRad: f64): i32 {
    unsafe {
      if (this.nBuses >= this.busCap) {
        let nc: i32 = this.busCap * 2;
        let ni = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let nbk = alloc((nc as usize) * 8) as f64*;
        let nvm = alloc((nc as usize) * 8) as f64*;
        let nva = alloc((nc as usize) * 8) as f64*;
        let npg = alloc((nc as usize) * 8) as f64*;
        let nqg = alloc((nc as usize) * 8) as f64*;
        let npl = alloc((nc as usize) * 8) as f64*;
        let nql = alloc((nc as usize) * 8) as f64*;
        let ng = alloc((nc as usize) * 8) as f64*;
        let nb = alloc((nc as usize) * 8) as f64*;
        for (let i: i32 = 0; i < this.nBuses; i += 1) {
          ni[i] = this.busIds[i]; nt[i] = this.busTypes[i]; nbk[i] = this.busBaseKv[i];
          nvm[i] = this.busVm[i]; nva[i] = this.busVaRad[i];
          npg[i] = this.busPGenMw[i]; nqg[i] = this.busQGenMvar[i];
          npl[i] = this.busPLoadMw[i]; nql[i] = this.busQLoadMvar[i];
          ng[i] = this.busGShuntPu[i]; nb[i] = this.busBShuntPu[i];
        }
        this.busIds = ni; this.busTypes = nt; this.busBaseKv = nbk;
        this.busVm = nvm; this.busVaRad = nva;
        this.busPGenMw = npg; this.busQGenMvar = nqg;
        this.busPLoadMw = npl; this.busQLoadMvar = nql;
        this.busGShuntPu = ng; this.busBShuntPu = nb;
        this.busCap = nc;
      }
      let idx: i32 = this.nBuses;
      this.busIds[idx] = id;
      this.busTypes[idx] = busType;
      this.busBaseKv[idx] = baseKv;
      this.busVm[idx] = vm if vm > 0.0 else 1.0;
      this.busVaRad[idx] = vaRad;
      this.busPGenMw[idx] = 0.0;
      this.busQGenMvar[idx] = 0.0;
      this.busPLoadMw[idx] = 0.0;
      this.busQLoadMvar[idx] = 0.0;
      this.busGShuntPu[idx] = 0.0;
      this.busBShuntPu[idx] = 0.0;
      this.nBuses = idx + 1;
      return idx;
    }
  }

  findBusIndex(extBusId: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.nBuses; i += 1) {
        if (this.busIds[i] == extBusId) return i;
      }
    }
    return -1;
  }

  addBranch(fromIdx: i32, toIdx: i32, r: f64, x: f64, b: f64, tap: f64, shiftRad: f64, inService: i32): i32 {
    unsafe {
      if (this.nBranches >= this.branchCap) {
        let nc: i32 = this.branchCap * 2;
        let nf = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let nr = alloc((nc as usize) * 8) as f64*;
        let nx = alloc((nc as usize) * 8) as f64*;
        let nb = alloc((nc as usize) * 8) as f64*;
        let ntap = alloc((nc as usize) * 8) as f64*;
        let nsh = alloc((nc as usize) * 8) as f64*;
        let nis = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.nBranches; i += 1) {
          nf[i] = this.brFrom[i]; nt[i] = this.brTo[i];
          nr[i] = this.brR[i]; nx[i] = this.brX[i]; nb[i] = this.brB[i];
          ntap[i] = this.brTap[i]; nsh[i] = this.brShiftRad[i]; nis[i] = this.brInService[i];
        }
        this.brFrom = nf; this.brTo = nt;
        this.brR = nr; this.brX = nx; this.brB = nb;
        this.brTap = ntap; this.brShiftRad = nsh; this.brInService = nis;
        this.branchCap = nc;
      }
      let idx: i32 = this.nBranches;
      this.brFrom[idx] = fromIdx;
      this.brTo[idx] = toIdx;
      this.brR[idx] = r;
      this.brX[idx] = x;
      this.brB[idx] = b;
      this.brTap[idx] = tap if tap > 0.0 else 1.0;
      this.brShiftRad[idx] = shiftRad;
      this.brInService[idx] = inService;
      this.nBranches = idx + 1;
      return idx;
    }
  }
}

function rawParseF64(src: usize, start: i32, end: i32): f64 {
  let p: i32 = start;
  unsafe {
    let s = src as u8*;
    while (p < end && (s[p] == 32u8 || s[p] == 9u8 || s[p] == 39u8)) p += 1;
    if (p >= end) return 0.0;
    let neg: bool = false;
    if (s[p] == 45u8) { neg = true; p += 1; }
    else if (s[p] == 43u8) { p += 1; }
    let val: f64 = 0.0;
    while (p < end && s[p] >= 48u8 && s[p] <= 57u8) {
      val = val * 10.0 + ((s[p] - 48u8) as f64);
      p += 1;
    }
    if (p < end && s[p] == 46u8) {
      p += 1;
      let sc: f64 = 0.1;
      while (p < end && s[p] >= 48u8 && s[p] <= 57u8) {
        val += ((s[p] - 48u8) as f64) * sc;
        sc *= 0.1;
        p += 1;
      }
    }
    if (p < end && (s[p] == 101u8 || s[p] == 69u8)) {
      p += 1;
      let eneg: bool = false;
      if (p < end && s[p] == 45u8) { eneg = true; p += 1; }
      else if (p < end && s[p] == 43u8) { p += 1; }
      let ev: i32 = 0;
      while (p < end && s[p] >= 48u8 && s[p] <= 57u8) {
        ev = ev * 10 + ((s[p] - 48u8) as i32);
        p += 1;
      }
      let p10: f64 = 1.0;
      for (let k: i32 = 0; k < ev && k < 64; k += 1) p10 *= 10.0;
      val = (val / p10) if eneg else (val * p10);
    }
    return -val if neg else val;
  }
}

function rawParseI32(src: usize, start: i32, end: i32): i32 {
  let v: f64 = rawParseF64(src, start, end);
  return v as i32;
}

// Splits a CSV line (respecting single-quoted strings and stopping at '/') into token ranges.
function rawSplitFields(src: usize, lineS: i32, lineE: i32, outS: i32*, outE: i32*, maxFields: i32): i32 {
  let count: i32 = 0;
  let i: i32 = lineS;
  unsafe {
    let s = src as u8*;
    // Strip inline '/' comment outside quotes
    let effE: i32 = lineE;
    let inQ: bool = false;
    for (let k: i32 = lineS; k < lineE; k += 1) {
      if (s[k] == 39u8) inQ = !inQ;
      else if (!inQ && s[k] == 47u8) {
        effE = k;
        break;
      }
    }
    let tokS: i32 = i;
    inQ = false;
    while (i <= effE && count < maxFields) {
      let atEnd: bool = i == effE;
      if (!atEnd && s[i] == 39u8) {
        inQ = !inQ;
        i += 1;
        continue;
      }
      if (atEnd || (!inQ && s[i] == 44u8)) {
        outS[count] = tokS;
        outE[count] = i;
        count += 1;
        tokS = i + 1;
      }
      i += 1;
    }
  }
  return count;
}

function rawIsZeroSentinel(src: usize, lineS: i32, lineE: i32): bool {
  unsafe {
    let s = src as u8*;
    let p: i32 = lineS;
    while (p < lineE && (s[p] == 32u8 || s[p] == 9u8)) p += 1;
    if (p >= lineE) return false;
    if (s[p] == 48u8) {
      let q: i32 = p + 1;
      while (q < lineE && (s[q] == 32u8 || s[q] == 9u8)) q += 1;
      if (q >= lineE || s[q] == 47u8 || s[q] == 44u8) return true;
    }
  }
  return false;
}

function rawIsEndMarker(src: usize, lineS: i32, lineE: i32): bool {
  unsafe {
    let s = src as u8*;
    let p: i32 = lineS;
    while (p < lineE && (s[p] == 32u8 || s[p] == 9u8)) p += 1;
    if (p >= lineE) return false;
    return s[p] == 81u8 || s[p] == 113u8; // 'Q' or 'q'
  }
}

export function psseParseRaw(srcPtr: usize, srcLen: i32): PsseCase {
  let psse = new PsseCase();
  let pos: i32 = 0;
  let lineNo: i32 = 0;
  let section: i32 = 0; // 0=bus, 1=load, 2=fixed shunt, 3=gen, 4=branch, 5=transformer, 6+=other
  let xfmrSub: i32 = 0;
  let xfmrFrom: i32 = -1;
  let xfmrTo: i32 = -1;
  let xfmrIs3W: bool = false;
  let xfmrStat: i32 = 1;
  let xfmrR: f64 = 0.0;
  let xfmrX: f64 = 0.0;
  let xfmrTap1: f64 = 1.0;
  let xfmrShiftDeg: f64 = 0.0;
  let xfmrTap2: f64 = 1.0;

  unsafe {
    let s = srcPtr as u8*;
    let tokS = alloc(32 * 4) as i32*;
    let tokE = alloc(32 * 4) as i32*;

    while (pos < srcLen) {
      let lineS: i32 = pos;
      while (pos < srcLen && s[pos] != 10u8) pos += 1;
      let lineE: i32 = pos;
      if (lineE > lineS && s[lineE - 1] == 13u8) lineE -= 1;
      if (pos < srcLen && s[pos] == 10u8) pos += 1;

      if (lineNo == 0) {
        let nf: i32 = rawSplitFields(srcPtr, lineS, lineE, tokS, tokE, 8);
        if (nf >= 2) {
          let sb: f64 = rawParseF64(srcPtr, tokS[1], tokE[1]);
          if (sb > 0.0) psse.sbase = sb;
        }
        if (nf >= 3) {
          let rev: i32 = rawParseI32(srcPtr, tokS[2], tokE[2]);
          if (rev > 0) psse.version = rev;
        }
        if (nf >= 6) {
          let freq: f64 = rawParseF64(srcPtr, tokS[5], tokE[5]);
          if (freq > 0.0) psse.baseFreqHz = freq;
        }
        lineNo += 1;
        continue;
      }
      if (lineNo == 1 || lineNo == 2) {
        lineNo += 1;
        continue;
      }
      lineNo += 1;

      // Skip blank lines
      let nonWs: i32 = lineS;
      while (nonWs < lineE && (s[nonWs] == 32u8 || s[nonWs] == 9u8)) nonWs += 1;
      if (nonWs >= lineE) continue;

      if (rawIsEndMarker(srcPtr, lineS, lineE)) break;

      if (xfmrSub == 0 && rawIsZeroSentinel(srcPtr, lineS, lineE)) {
        section += 1;
        continue;
      }

      let nf: i32 = rawSplitFields(srcPtr, lineS, lineE, tokS, tokE, 30);
      if (nf <= 0) continue;

      if (section == 0 && nf >= 9) {
        // Bus data
        let busId: i32 = rawParseI32(srcPtr, tokS[0], tokE[0]);
        let baseKv: f64 = rawParseF64(srcPtr, tokS[2], tokE[2]);
        let busType: i32 = rawParseI32(srcPtr, tokS[3], tokE[3]);
        let vm: f64 = rawParseF64(srcPtr, tokS[7], tokE[7]);
        let vaDeg: f64 = rawParseF64(srcPtr, tokS[8], tokE[8]);
        let _ = psse.addBus(busId, busType, baseKv, vm, vaDeg * PSSE_PI / 180.0);
      } else if (section == 1 && nf >= 7) {
        // Load data
        let busId: i32 = rawParseI32(srcPtr, tokS[0], tokE[0]);
        let status: i32 = rawParseI32(srcPtr, tokS[2], tokE[2]);
        if (status != 0) {
          let bi: i32 = psse.findBusIndex(busId);
          if (bi >= 0) {
            psse.busPLoadMw[bi] += rawParseF64(srcPtr, tokS[5], tokE[5]);
            psse.busQLoadMvar[bi] += rawParseF64(srcPtr, tokS[6], tokE[6]);
          }
        }
      } else if (section == 2 && nf >= 5) {
        // Fixed shunt data
        let busId: i32 = rawParseI32(srcPtr, tokS[0], tokE[0]);
        let status: i32 = rawParseI32(srcPtr, tokS[2], tokE[2]);
        if (status != 0) {
          let bi: i32 = psse.findBusIndex(busId);
          if (bi >= 0) {
            psse.busGShuntPu[bi] += rawParseF64(srcPtr, tokS[3], tokE[3]) / psse.sbase;
            psse.busBShuntPu[bi] += rawParseF64(srcPtr, tokS[4], tokE[4]) / psse.sbase;
          }
        }
      } else if (section == 3 && nf >= 7) {
        // Generator data
        let busId: i32 = rawParseI32(srcPtr, tokS[0], tokE[0]);
        let stat: i32 = 1;
        if (nf >= 15) stat = rawParseI32(srcPtr, tokS[14], tokE[14]);
        if (stat != 0) {
          let bi: i32 = psse.findBusIndex(busId);
          if (bi >= 0) {
            psse.busPGenMw[bi] += rawParseF64(srcPtr, tokS[2], tokE[2]);
            psse.busQGenMvar[bi] += rawParseF64(srcPtr, tokS[3], tokE[3]);
            let vs: f64 = rawParseF64(srcPtr, tokS[6], tokE[6]);
            if (vs > 0.0 && (psse.busTypes[bi] == PSSE_BUS_PV || psse.busTypes[bi] == PSSE_BUS_SLACK)) {
              psse.busVm[bi] = vs;
            }
          }
        }
      } else if (section == 4 && nf >= 6) {
        // Branch data
        let fId: i32 = rawParseI32(srcPtr, tokS[0], tokE[0]);
        let tId: i32 = rawParseI32(srcPtr, tokS[1], tokE[1]);
        let r: f64 = rawParseF64(srcPtr, tokS[3], tokE[3]);
        let x: f64 = rawParseF64(srcPtr, tokS[4], tokE[4]);
        let b: f64 = rawParseF64(srcPtr, tokS[5], tokE[5]);
        let st: i32 = 1;
        if (nf >= 14) st = rawParseI32(srcPtr, tokS[13], tokE[13]);
        let fi: i32 = psse.findBusIndex(fId);
        let ti: i32 = psse.findBusIndex(tId);
        if (fi >= 0 && ti >= 0) {
          let _ = psse.addBranch(fi, ti, r, x, b, 1.0, 0.0, st);
        }
      } else if (section == 5) {
        // Transformer data (2-winding: 4 lines, 3-winding: 5 lines)
        if (xfmrSub == 0 && nf >= 3) {
          let fId: i32 = rawParseI32(srcPtr, tokS[0], tokE[0]);
          let tId: i32 = rawParseI32(srcPtr, tokS[1], tokE[1]);
          let kId: i32 = rawParseI32(srcPtr, tokS[2], tokE[2]);
          xfmrFrom = psse.findBusIndex(fId);
          xfmrTo = psse.findBusIndex(tId);
          xfmrIs3W = kId != 0;
          xfmrStat = rawParseI32(srcPtr, tokS[11], tokE[11]) if nf >= 12 else 1;
          xfmrR = 0.0; xfmrX = 0.0; xfmrTap1 = 1.0; xfmrShiftDeg = 0.0; xfmrTap2 = 1.0;
          xfmrSub = 1;
        } else if (xfmrSub == 1) {
          if (nf >= 2) {
            xfmrR = rawParseF64(srcPtr, tokS[0], tokE[0]);
            xfmrX = rawParseF64(srcPtr, tokS[1], tokE[1]);
          }
          xfmrSub = 2;
        } else if (xfmrSub == 2) {
          if (nf >= 1) xfmrTap1 = rawParseF64(srcPtr, tokS[0], tokE[0]);
          if (nf >= 3) xfmrShiftDeg = rawParseF64(srcPtr, tokS[2], tokE[2]);
          xfmrSub = 3;
        } else if (xfmrSub == 3) {
          if (nf >= 1) xfmrTap2 = rawParseF64(srcPtr, tokS[0], tokE[0]);
          if (xfmrIs3W) {
            xfmrSub = 4;
          } else {
            let effTap: f64 = 1.0;
            if (xfmrTap1 > 0.0 && xfmrTap2 > 0.0) effTap = xfmrTap1 / xfmrTap2;
            else if (xfmrTap1 > 0.0) effTap = xfmrTap1;
            if (xfmrFrom >= 0 && xfmrTo >= 0) {
              let _ = psse.addBranch(xfmrFrom, xfmrTo, xfmrR, xfmrX, 0.0, effTap, xfmrShiftDeg * PSSE_PI / 180.0, xfmrStat);
            }
            xfmrSub = 0;
          }
        } else if (xfmrSub == 4) {
          xfmrSub = 0;
        }
      }
    }
  }
  return psse;
}
