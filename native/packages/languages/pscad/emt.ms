// SPDX-License-Identifier: AGPL-3.0-or-later
// PSCAD EMT Dommel (1969) trapezoidal companion-model nodal conductance builder & solver.
// Uses Modified Nodal Analysis (MNA) for ideal voltage sources (Rint == 0) and Norton equivalents
// for practical sources (Rint > 0), with pre-factored partial-pivoting LU decomposition.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { abs, sin } from "@modelscript/std/core/math";
import { PscadBranchKind, PscadCircuit, PscadSourceKind } from "./parser";

const EMT_TAU: f64 = 6.283185307179586;

export class PscadEmtSolver {
  circuit: PscadCircuit;
  dt: f64;
  time: f64;
  dim: i32;         // nNodes + nIdealVSrc
  nNodes: i32;
  nIdealVSrc: i32;
  srcRowMap: i32*;  // MNA row index for each ideal voltage source (-1 for Norton)

  // Companion-model branch parameters & history state
  brG: f64*;
  brHist: f64*;
  brPrevV: f64*;
  brPrevI: f64*;
  brClosed: i32*;

  // Dense MNA matrix A and factored LU + pivot vector
  matA: f64*;
  matLU: f64*;
  pivots: i32*;
  rhs: f64*;
  sol: f64*;
  factored: bool;
  initialized: bool;

  constructor(circuit: PscadCircuit, dt: f64) {
    this.circuit = circuit;
    this.dt = dt if dt > 0.0 else 1.0e-5;
    this.time = 0.0;
    this.nNodes = circuit.nNodes;
    this.nIdealVSrc = 0;
    this.factored = false;
    this.initialized = false;
    unsafe {
      this.srcRowMap = alloc(((circuit.nSources + 1) as usize) * 4) as i32*;
      for (let s: i32 = 0; s < circuit.nSources; s += 1) {
        let sk: i32 = circuit.srcKind[s];
        let isV: bool = sk == (PscadSourceKind.DcVoltage as i32) || sk == (PscadSourceKind.AcVoltage as i32);
        if (isV && circuit.srcRInt[s] <= 0.0) {
          this.srcRowMap[s] = this.nNodes + this.nIdealVSrc;
          this.nIdealVSrc += 1;
        } else {
          this.srcRowMap[s] = -1;
        }
      }
      this.dim = this.nNodes + this.nIdealVSrc;
      let nb: i32 = circuit.nBranches + 1;
      this.brG = alloc((nb as usize) * 8) as f64*;
      this.brHist = alloc((nb as usize) * 8) as f64*;
      this.brPrevV = alloc((nb as usize) * 8) as f64*;
      this.brPrevI = alloc((nb as usize) * 8) as f64*;
      this.brClosed = alloc((nb as usize) * 4) as i32*;
      for (let i: i32 = 0; i < circuit.nBranches; i += 1) {
        this.brG[i] = 0.0;
        this.brHist[i] = 0.0;
        this.brPrevV[i] = 0.0;
        this.brPrevI[i] = 0.0;
        this.brClosed[i] = circuit.brClosedInit[i];
      }
      let matSize: usize = ((this.dim * this.dim + 1) as usize) * 8;
      this.matA = alloc(matSize) as f64*;
      this.matLU = alloc(matSize) as f64*;
      this.pivots = alloc(((this.dim + 1) as usize) * 4) as i32*;
      this.rhs = alloc(((this.dim + 1) as usize) * 8) as f64*;
      this.sol = alloc(((this.dim + 1) as usize) * 8) as f64*;
      for (let i: i32 = 0; i < this.dim; i += 1) {
        this.rhs[i] = 0.0;
        this.sol[i] = 0.0;
      }
    }
    this.buildAndFactor();
  }

  private stampConductance(fromN: i32, toN: i32, g: f64): void {
    let n: i32 = this.dim;
    unsafe {
      if (fromN > 0) {
        let fi: i32 = fromN - 1;
        this.matA[fi * n + fi] += g;
      }
      if (toN > 0) {
        let ti: i32 = toN - 1;
        this.matA[ti * n + ti] += g;
      }
      if (fromN > 0 && toN > 0) {
        let fi: i32 = fromN - 1;
        let ti: i32 = toN - 1;
        this.matA[fi * n + ti] -= g;
        this.matA[ti * n + fi] -= g;
      }
    }
  }

  buildAndFactor(): void {
    let n: i32 = this.dim;
    let c = this.circuit;
    unsafe {
      for (let i: i32 = 0; i < n * n; i += 1) this.matA[i] = 0.0;

      // Companion conductances (Dommel trapezoidal rule)
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        let bk: i32 = c.brKind[i];
        let g: f64 = 0.0;
        if (bk == (PscadBranchKind.Resistor as i32)) {
          let r: f64 = c.brR[i];
          g = (1.0 / r) if r > 1.0e-12 else 1.0e12;
        } else if (bk == (PscadBranchKind.Inductor as i32)) {
          let l: f64 = c.brL[i];
          g = (this.dt / (2.0 * l)) if l > 1.0e-18 else 0.0;
        } else if (bk == (PscadBranchKind.Capacitor as i32)) {
          let cap: f64 = c.brC[i];
          g = (2.0 * cap) / this.dt;
        } else if (bk == (PscadBranchKind.Switch as i32)) {
          let rSw: f64 = c.brROn[i] if (this.brClosed[i] != 0) else c.brROff[i];
          g = (1.0 / rSw) if rSw > 1.0e-12 else 1.0e12;
        }
        this.brG[i] = g;
        this.stampConductance(c.brFrom[i], c.brTo[i], g);
      }

      // Source stamps (Norton or MNA ideal voltage source)
      for (let s: i32 = 0; s < c.nSources; s += 1) {
        let sk: i32 = c.srcKind[s];
        let isV: bool = sk == (PscadSourceKind.DcVoltage as i32) || sk == (PscadSourceKind.AcVoltage as i32);
        let posN: i32 = c.srcPos[s];
        let negN: i32 = c.srcNeg[s];
        if (isV) {
          let row: i32 = this.srcRowMap[s];
          if (row >= 0) {
            if (posN > 0) {
              let pi: i32 = posN - 1;
              this.matA[row * n + pi] += 1.0;
              this.matA[pi * n + row] += 1.0;
            }
            if (negN > 0) {
              let ni: i32 = negN - 1;
              this.matA[row * n + ni] -= 1.0;
              this.matA[ni * n + row] -= 1.0;
            }
          } else {
            let gSrc: f64 = 1.0 / c.srcRInt[s];
            this.stampConductance(posN, negN, gSrc);
          }
        }
      }

      // Copy A -> LU and perform partial-pivoting Doolittle LU factorization
      for (let i: i32 = 0; i < n * n; i += 1) this.matLU[i] = this.matA[i];
      for (let i: i32 = 0; i < n; i += 1) this.pivots[i] = i;

      for (let k: i32 = 0; k < n; k += 1) {
        let pivRow: i32 = k;
        let maxVal: f64 = abs(this.matLU[k * n + k]);
        for (let r: i32 = k + 1; r < n; r += 1) {
          let v: f64 = abs(this.matLU[r * n + k]);
          if (v > maxVal) {
            maxVal = v;
            pivRow = r;
          }
        }
        if (pivRow != k) {
          let tmpP: i32 = this.pivots[k];
          this.pivots[k] = this.pivots[pivRow];
          this.pivots[pivRow] = tmpP;
          for (let col: i32 = 0; col < n; col += 1) {
            let tmpV: f64 = this.matLU[k * n + col];
            this.matLU[k * n + col] = this.matLU[pivRow * n + col];
            this.matLU[pivRow * n + col] = tmpV;
          }
        }
        let diag: f64 = this.matLU[k * n + k];
        if (abs(diag) < 1.0e-18) {
          this.factored = false;
          return;
        }
        for (let r: i32 = k + 1; r < n; r += 1) {
          let factor: f64 = this.matLU[r * n + k] / diag;
          this.matLU[r * n + k] = factor;
          for (let col: i32 = k + 1; col < n; col += 1) {
            this.matLU[r * n + col] -= factor * this.matLU[k * n + col];
          }
        }
      }
      this.factored = true;
    }
  }

  private solveLU(): bool {
    if (!this.factored) return false;
    let n: i32 = this.dim;
    unsafe {
      // Forward substitution (L * y = P * rhs)
      for (let i: i32 = 0; i < n; i += 1) {
        let sum: f64 = this.rhs[this.pivots[i]];
        for (let j: i32 = 0; j < i; j += 1) {
          sum -= this.matLU[i * n + j] * this.sol[j];
        }
        this.sol[i] = sum;
      }
      // Back substitution (U * x = y)
      for (let i: i32 = n - 1; i >= 0; i -= 1) {
        let sum: f64 = this.sol[i];
        for (let j: i32 = i + 1; j < n; j += 1) {
          sum -= this.matLU[i * n + j] * this.sol[j];
        }
        let d: f64 = this.matLU[i * n + i];
        if (abs(d) < 1.0e-18) return false;
        this.sol[i] = sum / d;
      }
    }
    return true;
  }

  private evalSource(s: i32, t: f64): f64 {
    unsafe {
      let c = this.circuit;
      let sk: i32 = c.srcKind[s];
      let amp: f64 = c.srcAmp[s];
      if (sk == (PscadSourceKind.DcVoltage as i32) || sk == (PscadSourceKind.DcCurrent as i32)) {
        return amp;
      }
      return amp * sin(EMT_TAU * c.srcFreqHz[s] * t + c.srcPhaseRad[s]);
    }
  }

  private updateSwitchStates(tNext: f64): void {
    let c = this.circuit;
    let changed: bool = false;
    unsafe {
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        if (c.brKind[i] != (PscadBranchKind.Switch as i32)) continue;
        let tClose: f64 = c.brTClose[i];
        let tOpen: f64 = c.brTOpen[i];
        let want: i32 = c.brClosedInit[i];
        if (tClose >= 0.0 && tNext >= tClose) want = 1;
        if (tOpen >= 0.0 && tNext >= tOpen) want = 0;
        if (want != this.brClosed[i]) {
          this.brClosed[i] = want;
          changed = true;
        }
      }
    }
    if (changed) this.buildAndFactor();
  }

  setSwitchState(branchIdx: i32, closed: bool): void {
    if (branchIdx < 0 || branchIdx >= this.circuit.nBranches) return;
    unsafe {
      let want: i32 = 1 if closed else 0;
      if (this.brClosed[branchIdx] != want) {
        this.brClosed[branchIdx] = want;
        this.buildAndFactor();
      }
    }
  }

  // Exact t = 0+ circuit initialization for Dommel trapezoidal step response:
  // capacitors act as short circuits (v_C(0+) = 0, solves exact i_C(0+)) and
  // inductors act as open circuits (i_L(0+) = 0, solves exact v_L(0+)).
  private initZeroPlus(): void {
    this.initialized = true;
    let c = this.circuit;
    let hasReactive: bool = false;
    unsafe {
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        let bk: i32 = c.brKind[i];
        if (bk == (PscadBranchKind.Capacitor as i32) || bk == (PscadBranchKind.Inductor as i32)) {
          hasReactive = true;
          break;
        }
      }
      if (!hasReactive) return;

      let capRowStart: i32 = this.nNodes + this.nIdealVSrc;
      let nCap: i32 = 0;
      let capRows = alloc(((c.nBranches + 1) as usize) * 4) as i32*;
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        if (c.brKind[i] == (PscadBranchKind.Capacitor as i32)) {
          capRows[i] = capRowStart + nCap;
          nCap += 1;
        } else {
          capRows[i] = -1;
        }
      }
      let mDim: i32 = capRowStart + nCap;
      let a = alloc(((mDim * mDim + 1) as usize) * 8) as f64*;
      let b = alloc(((mDim + 1) as usize) * 8) as f64*;
      let x = alloc(((mDim + 1) as usize) * 8) as f64*;
      for (let i: i32 = 0; i < mDim * mDim; i += 1) a[i] = 0.0;
      for (let i: i32 = 0; i < mDim; i += 1) { b[i] = 0.0; x[i] = 0.0; }

      // Stamp resistors and switches (inductors open, capacitors as MNA V=0 rows)
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        let bk: i32 = c.brKind[i];
        let fn: i32 = c.brFrom[i];
        let tn: i32 = c.brTo[i];
        if (bk == (PscadBranchKind.Resistor as i32) || bk == (PscadBranchKind.Switch as i32)) {
          let r: f64 = c.brR[i];
          if (bk == (PscadBranchKind.Switch as i32)) {
            r = c.brROn[i] if (this.brClosed[i] != 0) else c.brROff[i];
          }
          let g: f64 = (1.0 / r) if r > 1.0e-12 else 1.0e12;
          if (fn > 0) a[(fn - 1) * mDim + (fn - 1)] += g;
          if (tn > 0) a[(tn - 1) * mDim + (tn - 1)] += g;
          if (fn > 0 && tn > 0) {
            a[(fn - 1) * mDim + (tn - 1)] -= g;
            a[(tn - 1) * mDim + (fn - 1)] -= g;
          }
        } else if (bk == (PscadBranchKind.Capacitor as i32)) {
          let row: i32 = capRows[i];
          if (fn > 0) {
            a[row * mDim + (fn - 1)] += 1.0;
            a[(fn - 1) * mDim + row] += 1.0;
          }
          if (tn > 0) {
            a[row * mDim + (tn - 1)] -= 1.0;
            a[(tn - 1) * mDim + row] -= 1.0;
          }
        }
      }

      // Stamp sources at t = 0+
      for (let s: i32 = 0; s < c.nSources; s += 1) {
        let sk: i32 = c.srcKind[s];
        let val: f64 = this.evalSource(s, 0.0);
        let posN: i32 = c.srcPos[s];
        let negN: i32 = c.srcNeg[s];
        let isV: bool = sk == (PscadSourceKind.DcVoltage as i32) || sk == (PscadSourceKind.AcVoltage as i32);
        if (isV) {
          let row: i32 = this.srcRowMap[s];
          if (row >= 0) {
            if (posN > 0) {
              a[row * mDim + (posN - 1)] += 1.0;
              a[(posN - 1) * mDim + row] += 1.0;
            }
            if (negN > 0) {
              a[row * mDim + (negN - 1)] -= 1.0;
              a[(negN - 1) * mDim + row] -= 1.0;
            }
            b[row] += val;
          } else {
            let gSrc: f64 = 1.0 / c.srcRInt[s];
            if (posN > 0) { a[(posN - 1) * mDim + (posN - 1)] += gSrc; b[posN - 1] += val * gSrc; }
            if (negN > 0) { a[(negN - 1) * mDim + (negN - 1)] += gSrc; b[negN - 1] -= val * gSrc; }
            if (posN > 0 && negN > 0) {
              a[(posN - 1) * mDim + (negN - 1)] -= gSrc;
              a[(negN - 1) * mDim + (posN - 1)] -= gSrc;
            }
          }
        } else {
          if (posN > 0) b[posN - 1] += val;
          if (negN > 0) b[negN - 1] -= val;
        }
      }

      // Gaussian elimination with partial pivoting (leaves isolated inductor-only nodes safely at 0)
      for (let k: i32 = 0; k < mDim; k += 1) {
        let piv: i32 = k;
        let maxV: f64 = abs(a[k * mDim + k]);
        for (let r: i32 = k + 1; r < mDim; r += 1) {
          let v: f64 = abs(a[r * mDim + k]);
          if (v > maxV) { maxV = v; piv = r; }
        }
        if (maxV < 1.0e-15) return;
        if (piv != k) {
          for (let col: i32 = k; col < mDim; col += 1) {
            let tmp: f64 = a[k * mDim + col];
            a[k * mDim + col] = a[piv * mDim + col];
            a[piv * mDim + col] = tmp;
          }
          let tb: f64 = b[k];
          b[k] = b[piv];
          b[piv] = tb;
        }
        let d: f64 = a[k * mDim + k];
        for (let r: i32 = k + 1; r < mDim; r += 1) {
          let fac: f64 = a[r * mDim + k] / d;
          for (let col: i32 = k + 1; col < mDim; col += 1) {
            a[r * mDim + col] -= fac * a[k * mDim + col];
          }
          b[r] -= fac * b[k];
        }
      }
      for (let i: i32 = mDim - 1; i >= 0; i -= 1) {
        let sum: f64 = b[i];
        for (let col: i32 = i + 1; col < mDim; col += 1) sum -= a[i * mDim + col] * x[col];
        x[i] = sum / a[i * mDim + i];
      }

      // Record exact initial branch currents (capacitors) and voltages (inductors)
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        let bk: i32 = c.brKind[i];
        let fn: i32 = c.brFrom[i];
        let tn: i32 = c.brTo[i];
        let vf: f64 = x[fn - 1] if (fn > 0) else 0.0;
        let vt: f64 = x[tn - 1] if (tn > 0) else 0.0;
        if (bk == (PscadBranchKind.Capacitor as i32)) {
          this.brPrevV[i] = 0.0;
          this.brPrevI[i] = x[capRows[i]];
        } else if (bk == (PscadBranchKind.Inductor as i32)) {
          this.brPrevV[i] = vf - vt;
          this.brPrevI[i] = 0.0;
        }
      }
    }
  }

  step(): bool {
    if (!this.initialized) this.initZeroPlus();
    let c = this.circuit;
    let tNext: f64 = this.time + this.dt;
    this.updateSwitchStates(tNext);
    let n: i32 = this.dim;

    unsafe {
      for (let i: i32 = 0; i < n; i += 1) this.rhs[i] = 0.0;

      // Update Dommel history current sources & stamp into RHS
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        let bk: i32 = c.brKind[i];
        let iHist: f64 = 0.0;
        if (bk == (PscadBranchKind.Inductor as i32)) {
          iHist = this.brPrevI[i] + this.brG[i] * this.brPrevV[i];
        } else if (bk == (PscadBranchKind.Capacitor as i32)) {
          iHist = -this.brPrevI[i] - this.brG[i] * this.brPrevV[i];
        }
        this.brHist[i] = iHist;
        if (iHist != 0.0) {
          let fn: i32 = c.brFrom[i];
          let tn: i32 = c.brTo[i];
          if (fn > 0) this.rhs[fn - 1] -= iHist;
          if (tn > 0) this.rhs[tn - 1] += iHist;
        }
      }

      // Stamp source injections at tNext
      for (let s: i32 = 0; s < c.nSources; s += 1) {
        let sk: i32 = c.srcKind[s];
        let val: f64 = this.evalSource(s, tNext);
        let posN: i32 = c.srcPos[s];
        let negN: i32 = c.srcNeg[s];
        let isV: bool = sk == (PscadSourceKind.DcVoltage as i32) || sk == (PscadSourceKind.AcVoltage as i32);
        if (isV) {
          let row: i32 = this.srcRowMap[s];
          if (row >= 0) {
            this.rhs[row] += val;
          } else {
            let iSrc: f64 = val / c.srcRInt[s];
            if (posN > 0) this.rhs[posN - 1] += iSrc;
            if (negN > 0) this.rhs[negN - 1] -= iSrc;
          }
        } else {
          if (posN > 0) this.rhs[posN - 1] += val;
          if (negN > 0) this.rhs[negN - 1] -= val;
        }
      }

      if (!this.solveLU()) return false;

      // Update branch voltages & currents for next Dommel history step
      for (let i: i32 = 0; i < c.nBranches; i += 1) {
        let vf: f64 = this.getNodeVoltage(c.brFrom[i]);
        let vt: f64 = this.getNodeVoltage(c.brTo[i]);
        let vb: f64 = vf - vt;
        let ib: f64 = this.brG[i] * vb + this.brHist[i];
        this.brPrevV[i] = vb;
        this.brPrevI[i] = ib;
      }
      this.time = tNext;
    }
    return true;
  }

  runSteps(nSteps: i32): bool {
    for (let i: i32 = 0; i < nSteps; i += 1) {
      if (!this.step()) return false;
    }
    return true;
  }

  getNodeVoltage(nodeNum: i32): f64 {
    if (nodeNum <= 0 || nodeNum > this.nNodes) return 0.0;
    unsafe {
      return this.sol[nodeNum - 1];
    }
  }

  getBranchVoltage(branchIdx: i32): f64 {
    if (branchIdx < 0 || branchIdx >= this.circuit.nBranches) return 0.0;
    unsafe {
      return this.brPrevV[branchIdx];
    }
  }

  getBranchCurrent(branchIdx: i32): f64 {
    if (branchIdx < 0 || branchIdx >= this.circuit.nBranches) return 0.0;
    unsafe {
      return this.brPrevI[branchIdx];
    }
  }

  getTime(): f64 {
    return this.time;
  }
}
