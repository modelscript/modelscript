// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat SoA FMI 2.0 Co-Simulation Master Orchestrator (`@modelscript/std/exchange/fmi-master`).
// Supports Jacobi and Gauss-Seidel master stepping with algebraic loop relaxation
// and step-size halving zero-crossing rollback.

import { alloc } from "../mem/arena";
import { abs } from "../core/math";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";

export enum FmiStepMode {
  Jacobi = 0,
  GaussSeidel = 1,
}

export class FmiMaster {
  maxSlaves: i32;
  slaveCount: i32;
  maxConns: i32;
  connCount: i32;
  hasZeroCross: i32;
  relaxIters: i32;
  lastStepCount: i32;
  lastEventCount: i32;
  lastRelaxIters: i32;
  zeroCrossThresh: f64;
  minStep: f64;
  // Slave SoA arrays
  x0: f64*;
  x: f64*;
  xPrev: f64*;
  a: f64*;
  b: f64*;
  c: f64*;
  d: f64*;
  u: f64*;
  uPrev: f64*;
  uTmp: f64*;
  y: f64*;
  yPrev: f64*;
  yTmp: f64*;
  // Connection SoA arrays
  connSrc: i32*;
  connDst: i32*;
  connGain: f64*;

  constructor(maxSlaves: i32) {
    let cap: i32 = maxSlaves if maxSlaves > 0 else 16;
    let cCap: i32 = cap * 4;
    this.maxSlaves = cap;
    this.slaveCount = 0;
    this.maxConns = cCap;
    this.connCount = 0;
    this.hasZeroCross = 0;
    this.relaxIters = 24;
    this.lastStepCount = 0;
    this.lastEventCount = 0;
    this.lastRelaxIters = 0;
    this.zeroCrossThresh = 0.0;
    this.minStep = 1.0e-5;

    let fBytes: usize = (cap as usize) * 8usize;
    unsafe {
      this.x0 = alloc(fBytes) as f64*;
      this.x = alloc(fBytes) as f64*;
      this.xPrev = alloc(fBytes) as f64*;
      this.a = alloc(fBytes) as f64*;
      this.b = alloc(fBytes) as f64*;
      this.c = alloc(fBytes) as f64*;
      this.d = alloc(fBytes) as f64*;
      this.u = alloc(fBytes) as f64*;
      this.uPrev = alloc(fBytes) as f64*;
      this.uTmp = alloc(fBytes) as f64*;
      this.y = alloc(fBytes) as f64*;
      this.yPrev = alloc(fBytes) as f64*;
      this.yTmp = alloc(fBytes) as f64*;

      this.connSrc = alloc((cCap as usize) * 4usize) as i32*;
      this.connDst = alloc((cCap as usize) * 4usize) as i32*;
      this.connGain = alloc((cCap as usize) * 8usize) as f64*;
    }
  }
}

export function fmiMasterNew(maxSlaves: i32): FmiMaster {
  return new FmiMaster(maxSlaves);
}

export function fmiMasterAddSlave(m: FmiMaster, x0: f64, a: f64, b: f64, c: f64, d: f64): i32 {
  unsafe {
    if ((m as usize) == 0) return -1;
  }
  if (m.slaveCount >= m.maxSlaves) return -1;
  let idx: i32 = m.slaveCount;
  unsafe {
    m.x0[idx] = x0;
    m.x[idx] = x0;
    m.xPrev[idx] = x0;
    m.a[idx] = a;
    m.b[idx] = b;
    m.c[idx] = c;
    m.d[idx] = d;
    m.u[idx] = 0.0;
    m.uPrev[idx] = 0.0;
    m.uTmp[idx] = 0.0;
    let y0: f64 = c * x0;
    m.y[idx] = y0;
    m.yPrev[idx] = y0;
    m.yTmp[idx] = y0;
  }
  m.slaveCount = idx + 1;
  return idx;
}

function growConns(m: FmiMaster): void {
  let nc: i32 = m.maxConns * 2;
  unsafe {
    let nSrc: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nDst: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nGain: f64* = alloc((nc as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < m.connCount; i += 1) {
      nSrc[i] = m.connSrc[i];
      nDst[i] = m.connDst[i];
      nGain[i] = m.connGain[i];
    }
    m.connSrc = nSrc;
    m.connDst = nDst;
    m.connGain = nGain;
  }
  m.maxConns = nc;
}

export function fmiMasterConnect(m: FmiMaster, srcSlave: i32, dstSlave: i32, gain: f64): i32 {
  unsafe {
    if ((m as usize) == 0) return -1;
  }
  if (srcSlave < 0 || srcSlave >= m.slaveCount || dstSlave < 0 || dstSlave >= m.slaveCount) {
    return -1;
  }
  if (m.connCount >= m.maxConns) growConns(m);
  let idx: i32 = m.connCount;
  unsafe {
    m.connSrc[idx] = srcSlave;
    m.connDst[idx] = dstSlave;
    m.connGain[idx] = gain;
  }
  m.connCount = idx + 1;
  return idx;
}

export function fmiMasterSetStepEvent(m: FmiMaster, zeroCrossThresh: f64): void {
  unsafe {
    if ((m as usize) == 0) return;
  }
  m.hasZeroCross = 1;
  m.zeroCrossThresh = zeroCrossThresh;
}

export function fmiMasterSetMinStep(m: FmiMaster, minStep: f64): void {
  unsafe {
    if ((m as usize) == 0 || minStep <= 0.0) return;
  }
  m.minStep = minStep;
}

export function fmiMasterSetRelaxIters(m: FmiMaster, iters: i32): void {
  unsafe {
    if ((m as usize) == 0 || iters <= 0) return;
  }
  m.relaxIters = iters;
}

function relaxAlgebraicJacobi(m: FmiMaster): i32 {
  let n: i32 = m.slaveCount;
  let cCnt: i32 = m.connCount;
  let usedIters: i32 = 0;
  unsafe {
    for (let it: i32 = 0; it < m.relaxIters; it += 1) {
      usedIters += 1;
      for (let i: i32 = 0; i < n; i += 1) m.uTmp[i] = 0.0;
      for (let k: i32 = 0; k < cCnt; k += 1) {
        let dst: i32 = m.connDst[k];
        let src: i32 = m.connSrc[k];
        m.uTmp[dst] = m.uTmp[dst] + m.connGain[k] * m.y[src];
      }
      let maxDiff: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let yNew: f64 = m.c[i] * m.x[i] + m.d[i] * m.uTmp[i];
        let diff: f64 = abs(yNew - m.y[i]);
        if (diff > maxDiff) maxDiff = diff;
        m.yTmp[i] = yNew;
      }
      for (let i: i32 = 0; i < n; i += 1) {
        m.u[i] = m.uTmp[i];
        m.y[i] = m.yTmp[i];
      }
      if (maxDiff <= 1.0e-11) break;
    }
  }
  return usedIters;
}

function stepJacobi(m: FmiMaster, h: f64): i32 {
  let n: i32 = m.slaveCount;
  let iters: i32 = relaxAlgebraicJacobi(m);
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      m.x[i] = m.xPrev[i] + h * (m.a[i] * m.xPrev[i] + m.b[i] * m.u[i]);
    }
  }
  let iters2: i32 = relaxAlgebraicJacobi(m);
  return iters if iters > iters2 else iters2;
}

function stepGaussSeidel(m: FmiMaster, h: f64): i32 {
  let n: i32 = m.slaveCount;
  let cCnt: i32 = m.connCount;
  let usedIters: i32 = 0;
  unsafe {
    for (let it: i32 = 0; it < m.relaxIters; it += 1) {
      usedIters += 1;
      let maxDiff: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let ui: f64 = 0.0;
        for (let k: i32 = 0; k < cCnt; k += 1) {
          if (m.connDst[k] == i) {
            ui += m.connGain[k] * m.y[m.connSrc[k]];
          }
        }
        let xNew: f64 = m.xPrev[i] + h * (m.a[i] * m.xPrev[i] + m.b[i] * ui);
        let yNew: f64 = m.c[i] * xNew + m.d[i] * ui;
        let diff: f64 = abs(yNew - m.y[i]);
        if (diff > maxDiff) maxDiff = diff;
        m.u[i] = ui;
        m.x[i] = xNew;
        m.y[i] = yNew;
      }
      if (it > 0 && maxDiff <= 1.0e-11) break;
    }
  }
  return usedIters;
}

function emitCsvHeader(buf: ByteBuffer, n: i32): void {
  let sX: String = ",x";
  let sY: String = ",y";
  buf.writeByte(116); // 't'
  for (let i: i32 = 0; i < n; i += 1) {
    buf.writeView(sX);
    buf.writeDecimalI32(i);
    buf.writeView(sY);
    buf.writeDecimalI32(i);
  }
  buf.writeByte(10);
}

function emitCsvRow(buf: ByteBuffer, t: f64, m: FmiMaster): void {
  buf.writeDecimalF64(t, 6);
  let n: i32 = m.slaveCount;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      buf.writeByte(44);
      buf.writeDecimalF64(m.x[i], 6);
      buf.writeByte(44);
      buf.writeDecimalF64(m.y[i], 6);
    }
  }
  buf.writeByte(10);
}

export function fmiMasterRun(
  m: FmiMaster,
  mode: FmiStepMode,
  tEnd: f64,
  dt: f64,
  csvOut: ByteBuffer?
): i32 {
  unsafe {
    if ((m as usize) == 0) return -1;
  }
  if (dt <= 0.0 || tEnd < 0.0) return -1;
  let n: i32 = m.slaveCount;
  if (n <= 0) return -1;

  // Reset initial states and resolve t = 0 algebraic outputs.
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      m.x[i] = m.x0[i];
      m.u[i] = 0.0;
      m.y[i] = m.c[i] * m.x[i];
    }
  }
  m.lastRelaxIters = relaxAlgebraicJacobi(m);

  if (csvOut != null) {
    emitCsvHeader(csvOut, n);
    emitCsvRow(csvOut, 0.0, m);
  }

  let t: f64 = 0.0;
  let h: f64 = dt;
  let stepCount: i32 = 0;
  let eventCount: i32 = 0;
  let guard: i32 = 0;
  let thresh: f64 = m.zeroCrossThresh;

  while (t < tEnd - 1.0e-12 && guard < 1000000) {
    guard += 1;
    if (t + h > tEnd) h = tEnd - t;
    if (h <= 0.0) break;

    unsafe {
      for (let i: i32 = 0; i < n; i += 1) {
        m.xPrev[i] = m.x[i];
        m.uPrev[i] = m.u[i];
        m.yPrev[i] = m.y[i];
      }
    }

    let stepRelax: i32 = 0;
    if (mode == FmiStepMode.GaussSeidel) {
      stepRelax = stepGaussSeidel(m, h);
    } else {
      stepRelax = stepJacobi(m, h);
    }
    if (stepRelax > m.lastRelaxIters) m.lastRelaxIters = stepRelax;

    if (m.hasZeroCross != 0) {
      let crossed: bool = false;
      let hitExact: bool = false;
      unsafe {
        for (let i: i32 = 0; i < n; i += 1) {
          let d0: f64 = m.xPrev[i] - thresh;
          let d1: f64 = m.x[i] - thresh;
          if (d0 * d1 < 0.0) {
            crossed = true;
            break;
          }
          if (d0 != 0.0 && d1 == 0.0) {
            hitExact = true;
          }
        }
      }
      if (crossed) {
        if (h > m.minStep * 1.001) {
          unsafe {
            for (let i: i32 = 0; i < n; i += 1) {
              m.x[i] = m.xPrev[i];
              m.u[i] = m.uPrev[i];
              m.y[i] = m.yPrev[i];
            }
          }
          h = 0.5 * h;
          if (h < m.minStep) h = m.minStep;
          continue;
        }
        eventCount += 1;
      } else if (hitExact) {
        eventCount += 1;
      }
    }

    t += h;
    stepCount += 1;
    if (csvOut != null) emitCsvRow(csvOut, t, m);
    h = dt;
  }

  m.lastStepCount = stepCount;
  m.lastEventCount = eventCount;
  return stepCount;
}

export function fmiMasterStepCount(m: FmiMaster): i32 {
  unsafe {
    if ((m as usize) == 0) return 0;
  }
  return m.lastStepCount;
}

export function fmiMasterEventCount(m: FmiMaster): i32 {
  unsafe {
    if ((m as usize) == 0) return 0;
  }
  return m.lastEventCount;
}

export function fmiMasterLastRelaxIters(m: FmiMaster): i32 {
  unsafe {
    if ((m as usize) == 0) return 0;
  }
  return m.lastRelaxIters;
}

export function fmiMasterSlaveX(m: FmiMaster, idx: i32): f64 {
  unsafe {
    if ((m as usize) == 0) return 0.0;
  }
  if (idx < 0 || idx >= m.slaveCount) return 0.0;
  unsafe {
    return m.x[idx];
  }
}

export function fmiMasterSlaveY(m: FmiMaster, idx: i32): f64 {
  unsafe {
    if ((m as usize) == 0) return 0.0;
  }
  if (idx < 0 || idx >= m.slaveCount) return 0.0;
  unsafe {
    return m.y[idx];
  }
}
