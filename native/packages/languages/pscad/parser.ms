// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSCAD .pscx XML schematic/component/wire parser.
// Supports explicit <branch>/<source> elements as well as PSCAD <User classid="..."><paramlist>
// <param name="..." value="..."/></paramlist></User> and <Wire><vertex x="..." y="..."/></Wire>.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";

export enum PscadBranchKind {
  Resistor = 0,
  Inductor = 1,
  Capacitor = 2,
  Switch = 3,
}

export enum PscadSourceKind {
  DcVoltage = 0,
  AcVoltage = 1,
  DcCurrent = 2,
  AcCurrent = 3,
}

export class PscadCircuit {
  nNodes: i32; // Non-ground nodes are 1..nNodes; node 0 is ground.
  nBranches: i32;
  branchCap: i32;
  brKind: i32*;
  brFrom: i32*;
  brTo: i32*;
  brR: f64*;
  brL: f64*;
  brC: f64*;
  brROn: f64*;
  brROff: f64*;
  brTClose: f64*;
  brTOpen: f64*;
  brClosedInit: i32*;

  nSources: i32;
  sourceCap: i32;
  srcKind: i32*;
  srcPos: i32*;
  srcNeg: i32*;
  srcAmp: f64*;
  srcFreqHz: f64*;
  srcPhaseRad: f64*;
  srcRInt: f64*;

  nWires: i32;
  wireCap: i32;
  wireX1: i32*;
  wireY1: i32*;
  wireX2: i32*;
  wireY2: i32*;

  constructor() {
    this.nNodes = 0;
    this.nBranches = 0; this.branchCap = 64;
    this.nSources = 0; this.sourceCap = 16;
    this.nWires = 0; this.wireCap = 64;
    unsafe {
      this.brKind = alloc((this.branchCap as usize) * 4) as i32*;
      this.brFrom = alloc((this.branchCap as usize) * 4) as i32*;
      this.brTo = alloc((this.branchCap as usize) * 4) as i32*;
      this.brR = alloc((this.branchCap as usize) * 8) as f64*;
      this.brL = alloc((this.branchCap as usize) * 8) as f64*;
      this.brC = alloc((this.branchCap as usize) * 8) as f64*;
      this.brROn = alloc((this.branchCap as usize) * 8) as f64*;
      this.brROff = alloc((this.branchCap as usize) * 8) as f64*;
      this.brTClose = alloc((this.branchCap as usize) * 8) as f64*;
      this.brTOpen = alloc((this.branchCap as usize) * 8) as f64*;
      this.brClosedInit = alloc((this.branchCap as usize) * 4) as i32*;

      this.srcKind = alloc((this.sourceCap as usize) * 4) as i32*;
      this.srcPos = alloc((this.sourceCap as usize) * 4) as i32*;
      this.srcNeg = alloc((this.sourceCap as usize) * 4) as i32*;
      this.srcAmp = alloc((this.sourceCap as usize) * 8) as f64*;
      this.srcFreqHz = alloc((this.sourceCap as usize) * 8) as f64*;
      this.srcPhaseRad = alloc((this.sourceCap as usize) * 8) as f64*;
      this.srcRInt = alloc((this.sourceCap as usize) * 8) as f64*;

      this.wireX1 = alloc((this.wireCap as usize) * 4) as i32*;
      this.wireY1 = alloc((this.wireCap as usize) * 4) as i32*;
      this.wireX2 = alloc((this.wireCap as usize) * 4) as i32*;
      this.wireY2 = alloc((this.wireCap as usize) * 4) as i32*;
    }
  }

  noteNode(n: i32): void {
    if (n > this.nNodes) this.nNodes = n;
  }

  addBranch(kind: i32, fromNode: i32, toNode: i32, r: f64, l: f64, c: f64): i32 {
    this.noteNode(fromNode);
    this.noteNode(toNode);
    unsafe {
      if (this.nBranches >= this.branchCap) {
        let nc: i32 = this.branchCap * 2;
        let nk = alloc((nc as usize) * 4) as i32*;
        let nf = alloc((nc as usize) * 4) as i32*;
        let nt = alloc((nc as usize) * 4) as i32*;
        let nr = alloc((nc as usize) * 8) as f64*;
        let nl = alloc((nc as usize) * 8) as f64*;
        let ncc = alloc((nc as usize) * 8) as f64*;
        let nron = alloc((nc as usize) * 8) as f64*;
        let nroff = alloc((nc as usize) * 8) as f64*;
        let ntc = alloc((nc as usize) * 8) as f64*;
        let nto = alloc((nc as usize) * 8) as f64*;
        let nci = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.nBranches; i += 1) {
          nk[i] = this.brKind[i]; nf[i] = this.brFrom[i]; nt[i] = this.brTo[i];
          nr[i] = this.brR[i]; nl[i] = this.brL[i]; ncc[i] = this.brC[i];
          nron[i] = this.brROn[i]; nroff[i] = this.brROff[i];
          ntc[i] = this.brTClose[i]; nto[i] = this.brTOpen[i];
          nci[i] = this.brClosedInit[i];
        }
        this.brKind = nk; this.brFrom = nf; this.brTo = nt;
        this.brR = nr; this.brL = nl; this.brC = ncc;
        this.brROn = nron; this.brROff = nroff;
        this.brTClose = ntc; this.brTOpen = nto; this.brClosedInit = nci;
        this.branchCap = nc;
      }
      let idx: i32 = this.nBranches;
      this.brKind[idx] = kind;
      this.brFrom[idx] = fromNode;
      this.brTo[idx] = toNode;
      this.brR[idx] = r;
      this.brL[idx] = l;
      this.brC[idx] = c;
      this.brROn[idx] = r if r > 0.0 else 1.0e-3;
      this.brROff[idx] = 1.0e8;
      this.brTClose[idx] = -1.0;
      this.brTOpen[idx] = -1.0;
      this.brClosedInit[idx] = 1;
      this.nBranches = idx + 1;
      return idx;
    }
  }

  addSource(kind: i32, posNode: i32, negNode: i32, amp: f64, freqHz: f64, phaseRad: f64, rInt: f64): i32 {
    this.noteNode(posNode);
    this.noteNode(negNode);
    unsafe {
      if (this.nSources >= this.sourceCap) {
        let nc: i32 = this.sourceCap * 2;
        let nk = alloc((nc as usize) * 4) as i32*;
        let np = alloc((nc as usize) * 4) as i32*;
        let nn = alloc((nc as usize) * 4) as i32*;
        let na = alloc((nc as usize) * 8) as f64*;
        let nf = alloc((nc as usize) * 8) as f64*;
        let nph = alloc((nc as usize) * 8) as f64*;
        let nri = alloc((nc as usize) * 8) as f64*;
        for (let i: i32 = 0; i < this.nSources; i += 1) {
          nk[i] = this.srcKind[i]; np[i] = this.srcPos[i]; nn[i] = this.srcNeg[i];
          na[i] = this.srcAmp[i]; nf[i] = this.srcFreqHz[i];
          nph[i] = this.srcPhaseRad[i]; nri[i] = this.srcRInt[i];
        }
        this.srcKind = nk; this.srcPos = np; this.srcNeg = nn;
        this.srcAmp = na; this.srcFreqHz = nf;
        this.srcPhaseRad = nph; this.srcRInt = nri;
        this.sourceCap = nc;
      }
      let idx: i32 = this.nSources;
      this.srcKind[idx] = kind;
      this.srcPos[idx] = posNode;
      this.srcNeg[idx] = negNode;
      this.srcAmp[idx] = amp;
      this.srcFreqHz[idx] = freqHz;
      this.srcPhaseRad[idx] = phaseRad;
      this.srcRInt[idx] = rInt;
      this.nSources = idx + 1;
      return idx;
    }
  }

  addWire(x1: i32, y1: i32, x2: i32, y2: i32): void {
    unsafe {
      if (this.nWires >= this.wireCap) {
        let nc: i32 = this.wireCap * 2;
        let nx1 = alloc((nc as usize) * 4) as i32*;
        let ny1 = alloc((nc as usize) * 4) as i32*;
        let nx2 = alloc((nc as usize) * 4) as i32*;
        let ny2 = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.nWires; i += 1) {
          nx1[i] = this.wireX1[i]; ny1[i] = this.wireY1[i];
          nx2[i] = this.wireX2[i]; ny2[i] = this.wireY2[i];
        }
        this.wireX1 = nx1; this.wireY1 = ny1;
        this.wireX2 = nx2; this.wireY2 = ny2;
        this.wireCap = nc;
      }
      let idx: i32 = this.nWires;
      this.wireX1[idx] = x1; this.wireY1[idx] = y1;
      this.wireX2[idx] = x2; this.wireY2[idx] = y2;
      this.nWires = idx + 1;
    }
  }
}

function pxLower(c: i32): i32 {
  return (c + 32) if (c >= 65 && c <= 90) else c;
}

function pxEqCI(src: usize, start: i32, len: i32, lit: u8*): bool {
  unsafe {
    let n: i32 = 0;
    while (lit[n] != 0u8) n += 1;
    if (len != n) return false;
    let s = src as u8*;
    for (let i: i32 = 0; i < n; i += 1) {
      if (pxLower(s[start + i] as i32) != pxLower(lit[i] as i32)) return false;
    }
    return true;
  }
}

function pxContainsCI(src: usize, start: i32, len: i32, needle: u8*): bool {
  unsafe {
    let n: i32 = 0;
    while (needle[n] != 0u8) n += 1;
    if (n == 0) return true;
    if (n > len) return false;
    let s = src as u8*;
    for (let i: i32 = 0; i <= len - n; i += 1) {
      let ok: bool = true;
      for (let j: i32 = 0; j < n; j += 1) {
        if (pxLower(s[start + i + j] as i32) != pxLower(needle[j] as i32)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }
}

function pxParseF64WithUnit(src: usize, start: i32, len: i32): f64 {
  let end: i32 = start + len;
  let i: i32 = start;
  unsafe {
    let s = src as u8*;
    while (i < end && (s[i] == 32u8 || s[i] == 9u8)) i += 1;
    let neg: bool = false;
    if (i < end && s[i] == 45u8) { neg = true; i += 1; }
    else if (i < end && s[i] == 43u8) { i += 1; }
    let val: f64 = 0.0;
    while (i < end && s[i] >= 48u8 && s[i] <= 57u8) {
      val = val * 10.0 + ((s[i] - 48u8) as f64);
      i += 1;
    }
    if (i < end && s[i] == 46u8) {
      i += 1;
      let sc: f64 = 0.1;
      while (i < end && s[i] >= 48u8 && s[i] <= 57u8) {
        val += ((s[i] - 48u8) as f64) * sc;
        sc *= 0.1;
        i += 1;
      }
    }
    if (i < end && (s[i] == 101u8 || s[i] == 69u8)) {
      i += 1;
      let eneg: bool = false;
      if (i < end && s[i] == 45u8) { eneg = true; i += 1; }
      else if (i < end && s[i] == 43u8) { i += 1; }
      let ev: i32 = 0;
      while (i < end && s[i] >= 48u8 && s[i] <= 57u8) {
        ev = ev * 10 + ((s[i] - 48u8) as i32);
        i += 1;
      }
      let p10: f64 = 1.0;
      for (let k: i32 = 0; k < ev && k < 64; k += 1) p10 *= 10.0;
      val = (val / p10) if eneg else (val * p10);
    }
    while (i < end && (s[i] == 32u8 || s[i] == 9u8 || s[i] == 91u8)) i += 1;
    if (i < end) {
      let c: i32 = s[i] as i32;
      if (c == 107 || c == 75) val *= 1.0e3;       // k
      else if (c == 77) val *= 1.0e6;              // M
      else if (c == 109) val *= 1.0e-3;            // m
      else if (c == 117) val *= 1.0e-6;            // u
      else if (c == 110) val *= 1.0e-9;            // n
      else if (c == 112) val *= 1.0e-12;           // p
    }
    return -val if neg else val;
  }
}

function pxParseI32(src: usize, start: i32, len: i32): i32 {
  let v: f64 = pxParseF64WithUnit(src, start, len);
  return v as i32;
}

class PscadXmlParser {
  src: usize;
  len: i32;
  pos: i32;
  circuit: PscadCircuit;

  // Pending <User> component state
  inUser: bool;
  userClassS: i32;
  userClassL: i32;
  userFrom: i32;
  userTo: i32;
  userR: f64;
  userL: f64;
  userC: f64;
  userAmp: f64;
  userFreq: f64;
  userPhaseDeg: f64;
  userRInt: f64;
  userTClose: f64;
  userTOpen: f64;
  userROn: f64;
  userROff: f64;
  userClosedInit: i32;

  // Pending <Wire> state
  inWire: bool;
  wireHasFirst: bool;
  wirePrevX: i32;
  wirePrevY: i32;

  constructor(src: usize, len: i32, circuit: PscadCircuit) {
    this.src = src;
    this.len = len;
    this.pos = 0;
    this.circuit = circuit;
    this.inUser = false;
    this.userClassS = 0; this.userClassL = 0;
    this.userFrom = 1; this.userTo = 0;
    this.userR = 0.0; this.userL = 0.0; this.userC = 0.0;
    this.userAmp = 0.0; this.userFreq = 0.0; this.userPhaseDeg = 0.0; this.userRInt = 0.0;
    this.userTClose = -1.0; this.userTOpen = -1.0;
    this.userROn = 1.0e-3; this.userROff = 1.0e8;
    this.userClosedInit = 1;
    this.inWire = false;
    this.wireHasFirst = false;
    this.wirePrevX = 0; this.wirePrevY = 0;
  }

  resetUser(): void {
    this.userClassS = 0; this.userClassL = 0;
    this.userFrom = 1; this.userTo = 0;
    this.userR = 0.0; this.userL = 0.0; this.userC = 0.0;
    this.userAmp = 0.0; this.userFreq = 0.0; this.userPhaseDeg = 0.0; this.userRInt = 0.0;
    this.userTClose = -1.0; this.userTOpen = -1.0;
    this.userROn = 1.0e-3; this.userROff = 1.0e8;
    this.userClosedInit = 1;
  }

  flushUser(): void {
    if (!this.inUser) return;
    this.inUser = false;
    let PI: f64 = 3.141592653589793;
    unsafe {
      if (pxContainsCI(this.src, this.userClassS, this.userClassL, "resistor" as u8*)) {
        let _ = this.circuit.addBranch(PscadBranchKind.Resistor as i32, this.userFrom, this.userTo, this.userR, 0.0, 0.0);
      } else if (pxContainsCI(this.src, this.userClassS, this.userClassL, "inductor" as u8*)) {
        let _ = this.circuit.addBranch(PscadBranchKind.Inductor as i32, this.userFrom, this.userTo, 0.0, this.userL, 0.0);
      } else if (pxContainsCI(this.src, this.userClassS, this.userClassL, "capacitor" as u8*)) {
        let _ = this.circuit.addBranch(PscadBranchKind.Capacitor as i32, this.userFrom, this.userTo, 0.0, 0.0, this.userC);
      } else if (pxContainsCI(this.src, this.userClassS, this.userClassL, "fault" as u8*) ||
                 pxContainsCI(this.src, this.userClassS, this.userClassL, "switch" as u8*)) {
        let bi: i32 = this.circuit.addBranch(PscadBranchKind.Switch as i32, this.userFrom, this.userTo, this.userROn, 0.0, 0.0);
        this.circuit.brROn[bi] = this.userROn;
        this.circuit.brROff[bi] = this.userROff;
        this.circuit.brTClose[bi] = this.userTClose;
        this.circuit.brTOpen[bi] = this.userTOpen;
        this.circuit.brClosedInit[bi] = this.userClosedInit;
      } else if (pxContainsCI(this.src, this.userClassS, this.userClassL, "source" as u8*) ||
                 pxContainsCI(this.src, this.userClassS, this.userClassL, "vsrc" as u8*)) {
        let sk: i32 = (PscadSourceKind.AcVoltage as i32) if (this.userFreq > 0.0) else (PscadSourceKind.DcVoltage as i32);
        let _ = this.circuit.addSource(sk, this.userFrom, this.userTo, this.userAmp, this.userFreq, this.userPhaseDeg * PI / 180.0, this.userRInt);
      }
    }
  }

  parseAttr(endPos: i32, targetName: u8*, outS: i32*, outL: i32*): bool {
    let i: i32 = this.pos;
    unsafe {
      let s = this.src as u8*;
      while (i < endPos) {
        while (i < endPos && (s[i] == 32u8 || s[i] == 9u8 || s[i] == 10u8 || s[i] == 13u8 || s[i] == 47u8)) i += 1;
        if (i >= endPos) break;
        let ns: i32 = i;
        while (i < endPos && s[i] != 61u8 && s[i] != 32u8 && s[i] != 9u8 && s[i] != 47u8 && s[i] != 62u8) i += 1;
        let nl: i32 = i - ns;
        while (i < endPos && (s[i] == 32u8 || s[i] == 9u8)) i += 1;
        if (i >= endPos || s[i] != 61u8) continue;
        i += 1;
        while (i < endPos && (s[i] == 32u8 || s[i] == 9u8)) i += 1;
        if (i >= endPos) break;
        let qChar: u8 = s[i];
        if (qChar != 34u8 && qChar != 39u8) continue;
        i += 1;
        let vs: i32 = i;
        while (i < endPos && s[i] != qChar) i += 1;
        let vl: i32 = i - vs;
        if (i < endPos) i += 1;
        if (pxEqCI(this.src, ns, nl, targetName)) {
          outS[0] = vs;
          outL[0] = vl;
          return true;
        }
      }
    }
    return false;
  }

  parseAll(): void {
    unsafe {
      let s = this.src as u8*;
      let aS = alloc(4) as i32*;
      let aL = alloc(4) as i32*;
      let bS = alloc(4) as i32*;
      let bL = alloc(4) as i32*;
      let PI: f64 = 3.141592653589793;

      while (this.pos < this.len) {
        if (s[this.pos] != 60u8) {
          this.pos += 1;
          continue;
        }
        // Skip XML comment <!-- ... -->
        if (this.pos + 3 < this.len && s[this.pos + 1] == 33u8 && s[this.pos + 2] == 45u8 && s[this.pos + 3] == 45u8) {
          this.pos += 4;
          while (this.pos + 2 < this.len && !(s[this.pos] == 45u8 && s[this.pos + 1] == 45u8 && s[this.pos + 2] == 62u8)) {
            this.pos += 1;
          }
          this.pos += 3;
          continue;
        }
        // Skip XML declaration <? ... ?>
        if (this.pos + 1 < this.len && s[this.pos + 1] == 63u8) {
          this.pos += 2;
          while (this.pos + 1 < this.len && !(s[this.pos] == 63u8 && s[this.pos + 1] == 62u8)) this.pos += 1;
          this.pos += 2;
          continue;
        }
        this.pos += 1;
        let isClose: bool = false;
        if (this.pos < this.len && s[this.pos] == 47u8) {
          isClose = true;
          this.pos += 1;
        }
        let nameS: i32 = this.pos;
        while (this.pos < this.len && s[this.pos] != 32u8 && s[this.pos] != 9u8 && s[this.pos] != 10u8 && s[this.pos] != 13u8 && s[this.pos] != 47u8 && s[this.pos] != 62u8) {
          this.pos += 1;
        }
        let nameL: i32 = this.pos - nameS;
        let tagEnd: i32 = this.pos;
        while (tagEnd < this.len && s[tagEnd] != 62u8) tagEnd += 1;
        let isSelfClose: bool = tagEnd > this.pos && s[tagEnd - 1] == 47u8;

        if (isClose) {
          if (pxEqCI(this.src, nameS, nameL, "User" as u8*) || pxEqCI(this.src, nameS, nameL, "Component" as u8*)) {
            this.flushUser();
          } else if (pxEqCI(this.src, nameS, nameL, "Wire" as u8*)) {
            this.inWire = false;
            this.wireHasFirst = false;
          }
          this.pos = tagEnd + 1;
          continue;
        }

        if (pxEqCI(this.src, nameS, nameL, "User" as u8*) || pxEqCI(this.src, nameS, nameL, "Component" as u8*)) {
          this.resetUser();
          this.inUser = true;
          if (this.parseAttr(tagEnd, "classid" as u8*, aS, aL) || this.parseAttr(tagEnd, "type" as u8*, aS, aL)) {
            this.userClassS = aS[0];
            this.userClassL = aL[0];
          }
          if (this.parseAttr(tagEnd, "from" as u8*, aS, aL)) this.userFrom = pxParseI32(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "to" as u8*, aS, aL)) this.userTo = pxParseI32(this.src, aS[0], aL[0]);
          if (isSelfClose) this.flushUser();
        } else if (this.inUser && pxEqCI(this.src, nameS, nameL, "param" as u8*)) {
          if (this.parseAttr(tagEnd, "name" as u8*, aS, aL) && this.parseAttr(tagEnd, "value" as u8*, bS, bL)) {
            let v: f64 = pxParseF64WithUnit(this.src, bS[0], bL[0]);
            if (pxEqCI(this.src, aS[0], aL[0], "R" as u8*) || pxEqCI(this.src, aS[0], aL[0], "Resistance" as u8*)) {
              this.userR = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "L" as u8*) || pxEqCI(this.src, aS[0], aL[0], "Inductance" as u8*)) {
              this.userL = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "C" as u8*) || pxEqCI(this.src, aS[0], aL[0], "Capacitance" as u8*)) {
              this.userC = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "Vm" as u8*) || pxEqCI(this.src, aS[0], aL[0], "Amp" as u8*) || pxEqCI(this.src, aS[0], aL[0], "V" as u8*)) {
              this.userAmp = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "f" as u8*) || pxEqCI(this.src, aS[0], aL[0], "Freq" as u8*)) {
              this.userFreq = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "Ph" as u8*) || pxEqCI(this.src, aS[0], aL[0], "Phase" as u8*)) {
              this.userPhaseDeg = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "Rint" as u8*)) {
              this.userRInt = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "from" as u8*)) {
              this.userFrom = v as i32;
            } else if (pxEqCI(this.src, aS[0], aL[0], "to" as u8*)) {
              this.userTo = v as i32;
            } else if (pxEqCI(this.src, aS[0], aL[0], "Ron" as u8*)) {
              this.userROn = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "Roff" as u8*)) {
              this.userROff = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "tclose" as u8*)) {
              this.userTClose = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "topen" as u8*)) {
              this.userTOpen = v;
            } else if (pxEqCI(this.src, aS[0], aL[0], "closed" as u8*)) {
              this.userClosedInit = 1 if (v != 0.0) else 0;
            }
          }
        } else if (pxEqCI(this.src, nameS, nameL, "Wire" as u8*)) {
          this.inWire = true;
          this.wireHasFirst = false;
        } else if (this.inWire && pxEqCI(this.src, nameS, nameL, "vertex" as u8*)) {
          let vx: i32 = 0;
          let vy: i32 = 0;
          if (this.parseAttr(tagEnd, "x" as u8*, aS, aL)) vx = pxParseI32(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "y" as u8*, aS, aL)) vy = pxParseI32(this.src, aS[0], aL[0]);
          if (this.wireHasFirst) {
            this.circuit.addWire(this.wirePrevX, this.wirePrevY, vx, vy);
          }
          this.wirePrevX = vx;
          this.wirePrevY = vy;
          this.wireHasFirst = true;
        } else if (pxEqCI(this.src, nameS, nameL, "branch" as u8*)) {
          let fromN: i32 = 1;
          let toN: i32 = 0;
          let kind: i32 = PscadBranchKind.Resistor as i32;
          let rVal: f64 = 0.0;
          let lVal: f64 = 0.0;
          let cVal: f64 = 0.0;
          if (this.parseAttr(tagEnd, "from" as u8*, aS, aL)) fromN = pxParseI32(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "to" as u8*, aS, aL)) toN = pxParseI32(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "R" as u8*, aS, aL)) rVal = pxParseF64WithUnit(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "L" as u8*, aS, aL)) { lVal = pxParseF64WithUnit(this.src, aS[0], aL[0]); kind = PscadBranchKind.Inductor as i32; }
          if (this.parseAttr(tagEnd, "C" as u8*, aS, aL)) { cVal = pxParseF64WithUnit(this.src, aS[0], aL[0]); kind = PscadBranchKind.Capacitor as i32; }
          let _ = this.circuit.addBranch(kind, fromN, toN, rVal, lVal, cVal);
        } else if (pxEqCI(this.src, nameS, nameL, "source" as u8*)) {
          let posN: i32 = 1;
          let negN: i32 = 0;
          let amp: f64 = 1.0;
          let freq: f64 = 0.0;
          let phaseDeg: f64 = 0.0;
          let rInt: f64 = 0.0;
          if (this.parseAttr(tagEnd, "pos" as u8*, aS, aL) || this.parseAttr(tagEnd, "node" as u8*, aS, aL)) {
            posN = pxParseI32(this.src, aS[0], aL[0]);
          }
          if (this.parseAttr(tagEnd, "neg" as u8*, aS, aL)) negN = pxParseI32(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "amp" as u8*, aS, aL) || this.parseAttr(tagEnd, "Vm" as u8*, aS, aL)) {
            amp = pxParseF64WithUnit(this.src, aS[0], aL[0]);
          }
          if (this.parseAttr(tagEnd, "freq" as u8*, aS, aL) || this.parseAttr(tagEnd, "f" as u8*, aS, aL)) {
            freq = pxParseF64WithUnit(this.src, aS[0], aL[0]);
          }
          if (this.parseAttr(tagEnd, "phase" as u8*, aS, aL)) phaseDeg = pxParseF64WithUnit(this.src, aS[0], aL[0]);
          if (this.parseAttr(tagEnd, "Rint" as u8*, aS, aL)) rInt = pxParseF64WithUnit(this.src, aS[0], aL[0]);
          let sk: i32 = (PscadSourceKind.AcVoltage as i32) if (freq > 0.0) else (PscadSourceKind.DcVoltage as i32);
          let _ = this.circuit.addSource(sk, posN, negN, amp, freq, phaseDeg * PI / 180.0, rInt);
        }

        this.pos = tagEnd + 1;
      }
      this.flushUser();
    }
  }
}

export function pscadParsePscx(srcPtr: usize, srcLen: i32): PscadCircuit {
  let circuit = new PscadCircuit();
  let parser = new PscadXmlParser(srcPtr, srcLen, circuit);
  parser.parseAll();
  return circuit;
}
