// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat SoA FMI 2.0 Co-Simulation Master Orchestrator (Jacobi / Gauss-Seidel + Zero-Crossing Rollback).

import { stdAlloc } from "../alloc/arena";
import { absF64, floorF64 } from "../math/ad-dual-unboxed";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufI32,
  stdBufStr,
} from "../text/buf";

export enum FmiStepMode {
  Jacobi = 0,
  GaussSeidel = 1,
}

export struct FmiMaster {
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
  x0: ptr<f64>;
  x: ptr<f64>;
  xPrev: ptr<f64>;
  a: ptr<f64>;
  b: ptr<f64>;
  c: ptr<f64>;
  d: ptr<f64>;
  u: ptr<f64>;
  uPrev: ptr<f64>;
  uTmp: ptr<f64>;
  y: ptr<f64>;
  yPrev: ptr<f64>;
  yTmp: ptr<f64>;
  // Connection SoA arrays
  connSrc: ptr<i32>;
  connDst: ptr<i32>;
  connGain: ptr<f64>;
}

function emitF64Csv(buf: usize, val: f64): void {
  if (val != val) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val > 1.0e308) {
    stdBufStr(buf, "1.0e308" as ptr<u8>);
    return;
  }
  if (val < -1.0e308) {
    stdBufStr(buf, "-1.0e308" as ptr<u8>);
    return;
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
  }
  if (val == 0.0 || val < 1.0e-15) {
    stdBufStr(buf, "0.0" as ptr<u8>);
    return;
  }
  if (val >= 1.0e9 || val < 1.0e-5) {
    let exp: i32 = 0;
    let m: f64 = val;
    while (m >= 10.0 && exp < 320) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -320) {
      m *= 10.0;
      exp -= 1;
    }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) {
      rounded *= 0.1;
      exp += 1;
    }
    let lead: i32 = floorF64(rounded) as i32;
    stdBufI32(buf, lead);
    stdBufByte(buf, 46);
    let fPart: i32 = ((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart <= 0) {
      stdBufByte(buf, 48);
    } else {
      if (fPart > 999999) fPart = 999999;
      let div: i32 = 100000;
      while (div >= 1) {
        let dg: i32 = (fPart / div) % 10;
        stdBufByte(buf, 48 + dg);
        if (fPart % div == 0) break;
        div /= 10;
      }
    }
    stdBufByte(buf, 101);
    if (exp < 0) {
      stdBufByte(buf, 45);
      exp = -exp;
    } else {
      stdBufByte(buf, 43);
    }
    stdBufI32(buf, exp);
    return;
  }
  let rVal: f64 = val + 0.5e-6;
  let intPart: i32 = floorF64(rVal) as i32;
  stdBufI32(buf, intPart);
  let frac: f64 = rVal - (intPart as f64);
  stdBufByte(buf, 46);
  if (frac < 0.000001) {
    stdBufByte(buf, 48);
    return;
  }
  let scaled: i32 = (frac * 1000000.0) as i32;
  if (scaled <= 0) {
    stdBufByte(buf, 48);
    return;
  }
  if (scaled > 999999) scaled = 999999;
  let div: i32 = 100000;
  while (div >= 1) {
    let dg: i32 = (scaled / div) % 10;
    stdBufByte(buf, 48 + dg);
    if (scaled % div == 0) break;
    div /= 10;
  }
}

export fn fmiMasterNew(maxSlaves: i32): usize {
  let cap: i32 = maxSlaves > 0 ? maxSlaves : 16;
  let cCap: i32 = cap * 4;
  let mp: usize = stdAlloc(sizeof(FmiMaster));
  if (mp == 0) return 0;
  let m: FmiMaster = changetype<FmiMaster>(mp);
  m.maxSlaves = cap;
  m.slaveCount = 0;
  m.maxConns = cCap;
  m.connCount = 0;
  m.hasZeroCross = 0;
  m.relaxIters = 24;
  m.lastStepCount = 0;
  m.lastEventCount = 0;
  m.lastRelaxIters = 0;
  m.zeroCrossThresh = 0.0;
  m.minStep = 1.0e-5;

  let fBytes: i32 = cap * 8;
  m.x0 = stdAlloc(fBytes) as ptr<f64>;
  m.x = stdAlloc(fBytes) as ptr<f64>;
  m.xPrev = stdAlloc(fBytes) as ptr<f64>;
  m.a = stdAlloc(fBytes) as ptr<f64>;
  m.b = stdAlloc(fBytes) as ptr<f64>;
  m.c = stdAlloc(fBytes) as ptr<f64>;
  m.d = stdAlloc(fBytes) as ptr<f64>;
  m.u = stdAlloc(fBytes) as ptr<f64>;
  m.uPrev = stdAlloc(fBytes) as ptr<f64>;
  m.uTmp = stdAlloc(fBytes) as ptr<f64>;
  m.y = stdAlloc(fBytes) as ptr<f64>;
  m.yPrev = stdAlloc(fBytes) as ptr<f64>;
  m.yTmp = stdAlloc(fBytes) as ptr<f64>;

  m.connSrc = stdAlloc(cCap * 4) as ptr<i32>;
  m.connDst = stdAlloc(cCap * 4) as ptr<i32>;
  m.connGain = stdAlloc(cCap * 8) as ptr<f64>;
  return mp;
}

export fn fmiMasterAddSlave(mPtr: usize, x0: f64, a: f64, b: f64, c: f64, d: f64): i32 {
  if (mPtr == 0) return -1;
  let m: FmiMaster = changetype<FmiMaster>(mPtr);
  if (m.slaveCount >= m.maxSlaves) return -1;
  let idx: i32 = m.slaveCount;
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
  m.y[idx] = c * x0;
  m.yPrev[idx] = m.y[idx];
  m.yTmp[idx] = m.y[idx];
  m.slaveCount = idx + 1;
  return idx;
}

function growConns(m: FmiMaster): void {
  let nc: i32 = m.maxConns * 2;
  let nSrc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nDst: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nGain: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  for (let i: i32 = 0; i < m.connCount; i += 1) {
    nSrc[i] = m.connSrc[i];
    nDst[i] = m.connDst[i];
    nGain[i] = m.connGain[i];
  }
  m.connSrc = nSrc;
  m.connDst = nDst;
  m.connGain = nGain;
  m.maxConns = nc;
}

export fn fmiMasterConnect(mPtr: usize, srcSlave: i32, dstSlave: i32, gain: f64): i32 {
  if (mPtr == 0) return -1;
  let m: FmiMaster = changetype<FmiMaster>(mPtr);
  if (srcSlave < 0 || srcSlave >= m.slaveCount || dstSlave < 0 || dstSlave >= m.slaveCount) {
    return -1;
  }
  if (m.connCount >= m.maxConns) growConns(m);
  let idx: i32 = m.connCount;
  m.connSrc[idx] = srcSlave;
  m.connDst[idx] = dstSlave;
  m.connGain[idx] = gain;
  m.connCount = idx + 1;
  return idx;
}

export fn fmiMasterSetStepEvent(mPtr: usize, zeroCrossThresh: f64): void {
  if (mPtr == 0) return;
  let m: FmiMaster = changetype<FmiMaster>(mPtr);
  m.hasZeroCross = 1;
  m.zeroCrossThresh = zeroCrossThresh;
}

export fn fmiMasterSetMinStep(mPtr: usize, minStep: f64): void {
  if (mPtr == 0 || minStep <= 0.0) return;
  changetype<FmiMaster>(mPtr).minStep = minStep;
}

export fn fmiMasterSetRelaxIters(mPtr: usize, iters: i32): void {
  if (mPtr == 0 || iters <= 0) return;
  changetype<FmiMaster>(mPtr).relaxIters = iters;
}

function relaxAlgebraicJacobi(m: FmiMaster): i32 {
  let n: i32 = m.slaveCount;
  let cCnt: i32 = m.connCount;
  let usedIters: i32 = 0;
  for (let it: i32 = 0; it < m.relaxIters; it += 1) {
    usedIters += 1;
    for (let i: i32 = 0; i < n; i += 1) m.uTmp[i] = 0.0;
    for (let k: i32 = 0; k < cCnt; k += 1) {
      m.uTmp[m.connDst[k]] += m.connGain[k] * m.y[m.connSrc[k]];
    }
    let maxDiff: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let yNew: f64 = m.c[i] * m.x[i] + m.d[i] * m.uTmp[i];
      let diff: f64 = absF64(yNew - m.y[i]);
      if (diff > maxDiff) maxDiff = diff;
      m.yTmp[i] = yNew;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      m.u[i] = m.uTmp[i];
      m.y[i] = m.yTmp[i];
    }
    if (maxDiff <= 1.0e-11) break;
  }
  return usedIters;
}

function stepJacobi(m: FmiMaster, h: f64): i32 {
  let n: i32 = m.slaveCount;
  let iters: i32 = relaxAlgebraicJacobi(m);
  for (let i: i32 = 0; i < n; i += 1) {
    m.x[i] = m.xPrev[i] + h * (m.a[i] * m.xPrev[i] + m.b[i] * m.u[i]);
  }
  let iters2: i32 = relaxAlgebraicJacobi(m);
  return iters > iters2 ? iters : iters2;
}

function stepGaussSeidel(m: FmiMaster, h: f64): i32 {
  let n: i32 = m.slaveCount;
  let cCnt: i32 = m.connCount;
  let usedIters: i32 = 0;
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
      let diff: f64 = absF64(yNew - m.y[i]);
      if (diff > maxDiff) maxDiff = diff;
      m.u[i] = ui;
      m.x[i] = xNew;
      m.y[i] = yNew;
    }
    if (it > 0 && maxDiff <= 1.0e-11) break;
  }
  return usedIters;
}

function emitCsvHeader(buf: usize, n: i32): void {
  stdBufByte(buf, 116); // 't'
  for (let i: i32 = 0; i < n; i += 1) {
    stdBufStr(buf, ",x" as ptr<u8>);
    stdBufI32(buf, i);
    stdBufStr(buf, ",y" as ptr<u8>);
    stdBufI32(buf, i);
  }
  stdBufByte(buf, 10);
}

function emitCsvRow(buf: usize, t: f64, m: FmiMaster): void {
  emitF64Csv(buf, t);
  let n: i32 = m.slaveCount;
  for (let i: i32 = 0; i < n; i += 1) {
    stdBufByte(buf, 44);
    emitF64Csv(buf, m.x[i]);
    stdBufByte(buf, 44);
    emitF64Csv(buf, m.y[i]);
  }
  stdBufByte(buf, 10);
}

export fn fmiMasterRun(
  mPtr: usize,
  mode: FmiStepMode,
  tEnd: f64,
  dt: f64,
  csvOut: ptr<Buf>
): i32 {
  if (mPtr == 0 || dt <= 0.0 || tEnd < 0.0) return -1;
  let m: FmiMaster = changetype<FmiMaster>(mPtr);
  let n: i32 = m.slaveCount;
  if (n <= 0) return -1;

  // Reset initial states & resolve t = 0 algebraic outputs
  for (let i: i32 = 0; i < n; i += 1) {
    m.x[i] = m.x0[i];
    m.u[i] = 0.0;
    m.y[i] = m.c[i] * m.x[i];
  }
  m.lastRelaxIters = relaxAlgebraicJacobi(m);

  let csv: usize = csvOut as usize;
  if (csv != 0) {
    emitCsvHeader(csv, n);
    emitCsvRow(csv, 0.0, m);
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

    for (let i: i32 = 0; i < n; i += 1) {
      m.xPrev[i] = m.x[i];
      m.uPrev[i] = m.u[i];
      m.yPrev[i] = m.y[i];
    }

    let stepRelax: i32 = 0;
    match (mode) {
      Jacobi => {
        stepRelax = stepJacobi(m, h);
      },
      GaussSeidel => {
        stepRelax = stepGaussSeidel(m, h);
      },
      _ => {
        stepRelax = stepJacobi(m, h);
      }
    }
    if (stepRelax > m.lastRelaxIters) m.lastRelaxIters = stepRelax;

    if (m.hasZeroCross != 0) {
      let crossed: bool = false;
      let hitExact: bool = false;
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
      if (crossed) {
        if (h > m.minStep * 1.001) {
          for (let i: i32 = 0; i < n; i += 1) {
            m.x[i] = m.xPrev[i];
            m.u[i] = m.uPrev[i];
            m.y[i] = m.yPrev[i];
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
    if (csv != 0) emitCsvRow(csv, t, m);
    h = dt;
  }

  m.lastStepCount = stepCount;
  m.lastEventCount = eventCount;
  return stepCount;
}

export fn fmiMasterStepCount(mPtr: usize): i32 {
  return mPtr != 0 ? changetype<FmiMaster>(mPtr).lastStepCount : 0;
}

export fn fmiMasterEventCount(mPtr: usize): i32 {
  return mPtr != 0 ? changetype<FmiMaster>(mPtr).lastEventCount : 0;
}

export fn fmiMasterLastRelaxIters(mPtr: usize): i32 {
  return mPtr != 0 ? changetype<FmiMaster>(mPtr).lastRelaxIters : 0;
}

export fn fmiMasterSlaveX(mPtr: usize, idx: i32): f64 {
  if (mPtr == 0 || idx < 0) return 0.0;
  let m: FmiMaster = changetype<FmiMaster>(mPtr);
  if (idx >= m.slaveCount) return 0.0;
  return m.x[idx];
}

export fn fmiMasterSlaveY(mPtr: usize, idx: i32): f64 {
  if (mPtr == 0 || idx < 0) return 0.0;
  let m: FmiMaster = changetype<FmiMaster>(mPtr);
  if (idx >= m.slaveCount) return 0.0;
  return m.y[idx];
}
