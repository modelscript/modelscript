// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared domain enums, constants, ASCII byte parsing helpers, SoA mesh container,
// and local CUSUM/Page-Hinkley drift detector for `@modelscript/std/domain/fluids`.
import { alloc } from "../../mem/arena";

// ============================================================================
// Domain Enums & Constants
// ============================================================================

export enum NolteSmithRegime {
  ModeIStable = 0,
  ModeIIHeightGrowth = 1,
  ModeIIITipScreenout = 2,
  ModeIVNearWellboreScreenout = 3,
}

export enum ScreenoutAlarmLevel {
  Normal = 0,
  Watch = 1,
  Warning = 2,
  EmergencyShutdown = 3,
}

export enum PropagationMechanism {
  Los = 0,
  Reflected = 1,
  Diffracted = 2,
  DeepShadow = 3,
}

export enum PatchKind {
  Inlet = 0,
  Outlet = 1,
  WallYMin = 2,
  WallYMax = 3,
  WallZMin = 4,
  WallZMax = 5,
  FixedSupport = 6,
  LoadSurface = 7,
  WallBody = 8,
}

export enum PatchMode {
  Fea = 0,
  Cfd = 1,
}

export enum UnstructuredBcKind {
  Farfield = 0,
  SlipWall = 1,
  Inlet = 2,
  Outlet = 3,
  NoSlipWall = 4,
}

export enum LbmTurbulenceKind {
  Laminar = 0,
  SmagorinskyLes = 1,
}

export enum FluidsFluxKind {
  Rusanov = 0,
  Hllc = 1,
}

export enum FluidsLbmCellKind {
  Fluid = 0,
  ObstacleSolid = 1,
  ChannelWall = 2,
  VelocityInlet = 3,
  PressureOutlet = 4,
}

export enum FluidsDriftSeverity {
  None = 0,
  Low = 1,
  Medium = 2,
  High = 3,
  Critical = 4,
}

export const FVM_MIN_DENSITY: f64 = 1.0e-8;
export const FVM_MIN_PRESSURE: f64 = 1.0e-6;
export const SPEED_OF_LIGHT_MPS: f64 = 299792458.0;
export const GRAVITY_MPS2: f64 = 9.80665;

// ============================================================================
// Zero-GC ASCII Byte Parsing Helpers (fluids-prefixed to avoid collisions)
// ============================================================================

export function fluidsAsciiLower(b: i32): i32 {
  return (b + 32) if (b >= 65 && b <= 90) else b;
}

export function fluidsAsciiUpper(b: i32): i32 {
  return (b - 32) if (b >= 97 && b <= 122) else b;
}

export function fluidsIsWs(b: i32): bool {
  return b == 32 || b == 9 || b == 10 || b == 13;
}

export function fluidsIsDigit(b: i32): bool {
  return b >= 48 && b <= 57;
}

export function fluidsTrimSpanStart(buf: u8*, start: i32, end: i32): i32 {
  let i: i32 = start;
  unsafe {
    while (i < end && fluidsIsWs(buf[i] as i32)) i += 1;
  }
  return i;
}

export function fluidsTrimSpanEnd(buf: u8*, start: i32, end: i32): i32 {
  let e: i32 = end;
  unsafe {
    while (e > start && fluidsIsWs(buf[e - 1] as i32)) e -= 1;
  }
  return e;
}

export function fluidsSpanEqUpper(buf: u8*, start: i32, end: i32, lit: u8*, litLen: i32): bool {
  let s: i32 = fluidsTrimSpanStart(buf, start, end);
  let e: i32 = fluidsTrimSpanEnd(buf, s, end);
  if (e - s != litLen) return false;
  unsafe {
    for (let i: i32 = 0; i < litLen; i += 1) {
      if (fluidsAsciiUpper(buf[s + i] as i32) != fluidsAsciiUpper(lit[i] as i32)) return false;
    }
  }
  return true;
}

export function fluidsSpanStartsWithUpper(buf: u8*, start: i32, end: i32, lit: u8*, litLen: i32): bool {
  let s: i32 = fluidsTrimSpanStart(buf, start, end);
  if (end - s < litLen) return false;
  unsafe {
    for (let i: i32 = 0; i < litLen; i += 1) {
      if (fluidsAsciiUpper(buf[s + i] as i32) != fluidsAsciiUpper(lit[i] as i32)) return false;
    }
  }
  return true;
}

export function fluidsSpanContainsUpper(buf: u8*, start: i32, end: i32, lit: u8*, litLen: i32): bool {
  if (litLen <= 0) return true;
  if (end - start < litLen) return false;
  let lim: i32 = end - litLen;
  unsafe {
    for (let i: i32 = start; i <= lim; i += 1) {
      let ok: bool = true;
      for (let j: i32 = 0; j < litLen; j += 1) {
        if (fluidsAsciiUpper(buf[i + j] as i32) != fluidsAsciiUpper(lit[j] as i32)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

export struct FluidsParsedI32 {
  val: i32;
  ok: bool;
}

export struct FluidsParsedF64 {
  val: f64;
  ok: bool;
}

export function fluidsParseI32Bytes(buf: u8*, start: i32, end: i32): FluidsParsedI32 {
  let i: i32 = fluidsTrimSpanStart(buf, start, end);
  let e: i32 = fluidsTrimSpanEnd(buf, i, end);
  if (i >= e) return FluidsParsedI32 { val: 0, ok: false };
  let neg: bool = false;
  unsafe {
    let ch0: i32 = buf[i] as i32;
    if (ch0 == 45) {
      neg = true;
      i += 1;
    } else if (ch0 == 43) {
      i += 1;
    }
    if (i >= e || !fluidsIsDigit(buf[i] as i32)) {
      return FluidsParsedI32 { val: 0, ok: false };
    }
    let acc: i32 = 0;
    while (i < e && fluidsIsDigit(buf[i] as i32)) {
      acc = acc * 10 + ((buf[i] as i32) - 48);
      i += 1;
    }
    return FluidsParsedI32 { val: (-acc) if neg else acc, ok: true };
  }
}

export function fluidsParseF64Bytes(buf: u8*, start: i32, end: i32): FluidsParsedF64 {
  let i: i32 = fluidsTrimSpanStart(buf, start, end);
  let e: i32 = fluidsTrimSpanEnd(buf, i, end);
  if (i >= e) return FluidsParsedF64 { val: 0.0, ok: false };
  let neg: bool = false;
  unsafe {
    let ch0: i32 = buf[i] as i32;
    if (ch0 == 45) {
      neg = true;
      i += 1;
    } else if (ch0 == 43) {
      i += 1;
    }

    let hasDigit: bool = false;
    let val: f64 = 0.0;
    while (i < e && fluidsIsDigit(buf[i] as i32)) {
      hasDigit = true;
      val = val * 10.0 + (((buf[i] as i32) - 48) as f64);
      i += 1;
    }
    if (i < e && (buf[i] as i32) == 46) {
      i += 1;
      let scale: f64 = 0.1;
      while (i < e && fluidsIsDigit(buf[i] as i32)) {
        hasDigit = true;
        val += (((buf[i] as i32) - 48) as f64) * scale;
        scale *= 0.1;
        i += 1;
      }
    }
    if (!hasDigit) return FluidsParsedF64 { val: 0.0, ok: false };
    if (i < e && ((buf[i] as i32) == 101 || (buf[i] as i32) == 69)) {
      i += 1;
      let expNeg: bool = false;
      if (i < e && (buf[i] as i32) == 45) {
        expNeg = true;
        i += 1;
      } else if (i < e && (buf[i] as i32) == 43) {
        i += 1;
      }
      let expVal: i32 = 0;
      while (i < e && fluidsIsDigit(buf[i] as i32)) {
        expVal = expVal * 10 + ((buf[i] as i32) - 48);
        i += 1;
      }
      if (expVal > 308) expVal = 308;
      let p10: f64 = 1.0;
      for (let k: i32 = 0; k < expVal; k += 1) p10 *= 10.0;
      val = (val / p10) if expNeg else (val * p10);
    }
    return FluidsParsedF64 { val: (-val) if neg else val, ok: true };
  }
}

// ============================================================================
// SoA Tetrahedral Mesh Container (local fluids helper)
// ============================================================================

export class FluidsTetMeshSoA {
  numNodes: i32;
  numElems: i32;
  nodesPerElem: i32;
  x: f64*;
  y: f64*;
  z: f64*;
  conn: i32*;
}

export function fluidsTetMeshNew(numNodes: i32, numElems: i32, nodesPerElem: i32): FluidsTetMeshSoA {
  let nn: i32 = numNodes if numNodes > 0 else 1;
  let ne: i32 = numElems if numElems > 0 else 1;
  let npe: i32 = 10 if nodesPerElem == 10 else 4;
  unsafe {
    let m: FluidsTetMeshSoA = alloc(sizeof(FluidsTetMeshSoA)) as FluidsTetMeshSoA;
    m.numNodes = nn;
    m.numElems = ne;
    m.nodesPerElem = npe;
    m.x = alloc((nn as usize) * 8usize) as f64*;
    m.y = alloc((nn as usize) * 8usize) as f64*;
    m.z = alloc((nn as usize) * 8usize) as f64*;
    m.conn = alloc(((ne * npe) as usize) * 4usize) as i32*;
    return m;
  }
}

// ============================================================================
// Local CUSUM & Page-Hinkley Drift Detector (avoids importing domain/twin)
// ============================================================================

export class FluidsDriftDetector {
  numChannels: i32;
  expectedMean: f64*;
  expectedStd: f64*;
  minShift: f64*;
  threshold: f64*;
  sPos: f64*;
  sNeg: f64*;
  phSum: f64*;
  phMin: f64*;
  count: i32*;
  sumRes: f64*;
}

export function fluidsDriftDetectorNew(
  numChannels: i32,
  defaultStd: f64,
  defaultThreshold: f64
): FluidsDriftDetector {
  let nc: i32 = numChannels if numChannels > 0 else 1;
  let ncF: usize = (nc as usize) * 8usize;
  let ncI: usize = (nc as usize) * 4usize;
  unsafe {
    let d: FluidsDriftDetector = alloc(sizeof(FluidsDriftDetector)) as FluidsDriftDetector;
    d.numChannels = nc;
    d.expectedMean = alloc(ncF) as f64*;
    d.expectedStd = alloc(ncF) as f64*;
    d.minShift = alloc(ncF) as f64*;
    d.threshold = alloc(ncF) as f64*;
    d.sPos = alloc(ncF) as f64*;
    d.sNeg = alloc(ncF) as f64*;
    d.phSum = alloc(ncF) as f64*;
    d.phMin = alloc(ncF) as f64*;
    d.count = alloc(ncI) as i32*;
    d.sumRes = alloc(ncF) as f64*;
    let stdVal: f64 = defaultStd if defaultStd > 0.0 else 1.0;
    let thVal: f64 = defaultThreshold if defaultThreshold > 0.0 else 5.0;
    for (let c: i32 = 0; c < nc; c += 1) {
      d.expectedMean[c] = 0.0;
      d.expectedStd[c] = stdVal;
      d.minShift[c] = 1.5 * stdVal;
      d.threshold[c] = thVal;
      d.sPos[c] = 0.0;
      d.sNeg[c] = 0.0;
      d.phSum[c] = 0.0;
      d.phMin[c] = 0.0;
      d.count[c] = 0;
      d.sumRes[c] = 0.0;
    }
    return d;
  }
}

export function fluidsDriftReset(d: FluidsDriftDetector): void {
  unsafe {
    for (let c: i32 = 0; c < d.numChannels; c += 1) {
      d.sPos[c] = 0.0;
      d.sNeg[c] = 0.0;
      d.phSum[c] = 0.0;
      d.phMin[c] = 0.0;
      d.count[c] = 0;
      d.sumRes[c] = 0.0;
    }
  }
}

export function fluidsCusumUpdate(
  d: FluidsDriftDetector,
  residuals: f64*,
  outTriggerChannel: i32*
): FluidsDriftSeverity {
  let maxRatio: f64 = 0.0;
  let trigCh: i32 = -1;
  unsafe {
    for (let c: i32 = 0; c < d.numChannels; c += 1) {
      let r: f64 = residuals[c];
      let std: f64 = d.expectedStd[c];
      let slack: f64 = d.minShift[c] / (2.0 * std);
      let z: f64 = (r - d.expectedMean[c]) / std;
      let sp: f64 = d.sPos[c] + z - slack;
      let sn: f64 = d.sNeg[c] - z - slack;
      d.sPos[c] = sp if sp > 0.0 else 0.0;
      d.sNeg[c] = sn if sn > 0.0 else 0.0;
      d.count[c] += 1;
      d.sumRes[c] += r;
      let score: f64 = d.sPos[c] if d.sPos[c] > d.sNeg[c] else d.sNeg[c];
      let th: f64 = d.threshold[c];
      if (score >= th) {
        let ratio: f64 = score / th;
        if (ratio > maxRatio) {
          maxRatio = ratio;
          trigCh = c;
        }
      }
    }
    if ((outTriggerChannel as usize) != 0) outTriggerChannel[0] = trigCh;
  }
  if (trigCh < 0) return FluidsDriftSeverity.None;
  if (maxRatio >= 3.0) return FluidsDriftSeverity.Critical;
  if (maxRatio >= 2.0) return FluidsDriftSeverity.High;
  if (maxRatio >= 1.3) return FluidsDriftSeverity.Medium;
  return FluidsDriftSeverity.Low;
}

export function fluidsPageHinkleyUpdate(
  d: FluidsDriftDetector,
  channel: i32,
  val: f64,
  delta: f64,
  lambda: f64
): bool {
  if (channel < 0 || channel >= d.numChannels) return false;
  unsafe {
    d.count[channel] += 1;
    d.sumRes[channel] += val;
    let mean: f64 = d.sumRes[channel] / (d.count[channel] as f64);
    d.phSum[channel] += val - mean - delta;
    if (d.phSum[channel] < d.phMin[channel]) d.phMin[channel] = d.phSum[channel];
    return (d.phSum[channel] - d.phMin[channel]) > lambda;
  }
}
