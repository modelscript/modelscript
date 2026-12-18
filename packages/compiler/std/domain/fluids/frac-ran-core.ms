// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Niche Physics, Domain Loaders, & Chaotic Adjoint Kernels:
// 1. Hydraulic Fracturing Digital Twin:
//    - SlurryHydraulics, PerforationErosionModel, FracComplianceModel, ScreenoutDetector, ComplianceMhe
// 2. 5G/LTE RAN Coverage & Antenna Tilt Optimizer:
//    - RanCoverageSolver (3GPP TR 38.901, FSPL, ITU-R P.526 diffraction, SINR, downtilt optimization)
// 3. CAD Surface Patch Classifier & STEP Face Tessellator:
//    - SurfacePatchClassifier, StepFaceTessellator, enum PatchKind
// 4. Abaqus INP Parser:
//    - AbaqusInpParser (*NODE, *ELEMENT, *BOUNDARY, *CLOAD, *ELASTIC, *DENSITY -> SoA TetMeshSoA)
// 5. CFD Case Loader, LBM BVH/Primitive Voxelizer, Unstructured Compressible FVM, & NILSS Adjoint:
//    - CfdCaseConfig, LbmVoxelizer, UnstructuredFvmSolver, NilssAdjointSolver

import { ScratchPool } from "../../alloc/scratch-pool";
import { dotF64, luFactorF64, luSolveF64 } from "../../linalg/linalg";
import { floorF64 } from "../../math/ad/dual-unboxed";
import {
  atan2F64,
  ceilF64,
  cosF64,
  expF64,
  fabs,
  fmax,
  fmin,
  isFiniteF64,
  log10F64,
  logF64,
  MATH_PI,
  MATH_TWO_PI,
  powF64,
  roundF64,
  sinF64,
  sqrtF64,
} from "../../math/elementary";
import { eulerHllcFlux3D, eulerRusanovFlux3D, FluxKind } from "../../numeric/fem-cfd";
import { LbfgsbState } from "../../numeric/global-optim";
import { LbmCellKind, TetMeshSoA } from "../../numeric/meshing-fea-cfd";
import { DriftDetector, DriftSeverity } from "../twin/uq-twin";

// ============================================================================
// Type-Safe IDs & Domain Enums
// ============================================================================

export newtype ClusterId = i32;
export newtype SectorId = i32;
export newtype PatchId = i32;
export newtype FvmCellId = i32;
export newtype FvmFaceId = i32;

export enum NolteSmithRegime {
  ModeIStable = 0,
  ModeIIHeightGrowth = 1,
  ModeIIITipScreenout = 2,
  ModeIVNearWellboreScreenout = 3
}

export enum ScreenoutAlarmLevel {
  Normal = 0,
  Watch = 1,
  Warning = 2,
  EmergencyShutdown = 3
}

export enum PropagationMechanism {
  Los = 0,
  Reflected = 1,
  Diffracted = 2,
  DeepShadow = 3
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
  WallBody = 8
}

export enum PatchMode {
  Fea = 0,
  Cfd = 1
}

export enum UnstructuredBcKind {
  Farfield = 0,
  SlipWall = 1,
  Inlet = 2,
  Outlet = 3,
  NoSlipWall = 4
}

export enum LbmTurbulenceKind {
  Laminar = 0,
  SmagorinskyLes = 1
}

export const FVM_MIN_DENSITY: f64 = 1.0e-8;
export const FVM_MIN_PRESSURE: f64 = 1.0e-6;
export const SPEED_OF_LIGHT_MPS: f64 = 299792458.0;
export const GRAVITY_MPS2: f64 = 9.80665;

// ============================================================================
// Internal Zero-GC ASCII Byte Parsing Helpers
// ============================================================================

@no_gc
export function asciiLower(b: i32): i32 {
  return (b + 32) if (b >= 65 && b <= 90) else b;
}

@no_gc
export function asciiUpper(b: i32): i32 {
  return (b - 32) if (b >= 97 && b <= 122) else b;
}

@no_gc
export function isWs(b: i32): bool {
  return b == 32 || b == 9 || b == 10 || b == 13;
}

@no_gc
export function isDigit(b: i32): bool {
  return b >= 48 && b <= 57;
}

@no_gc
export function trimSpanStart(buf: ptr<u8>, start: i32, end: i32): i32 {
  let i: i32 = start;
  while (i < end && isWs(buf[i] as i32)) i += 1;
  return i;
}

@no_gc
export function trimSpanEnd(buf: ptr<u8>, start: i32, end: i32): i32 {
  let e: i32 = end;
  while (e > start && isWs(buf[e - 1] as i32)) e -= 1;
  return e;
}

@no_gc
export function spanEqUpper(buf: ptr<u8>, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  let s: i32 = trimSpanStart(buf, start, end);
  let e: i32 = trimSpanEnd(buf, s, end);
  if (e - s != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (asciiUpper(buf[s + i] as i32) != asciiUpper(lit[i] as i32)) return false;
  }
  return true;
}

@no_gc
export function spanStartsWithUpper(buf: ptr<u8>, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  let s: i32 = trimSpanStart(buf, start, end);
  if (end - s < litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (asciiUpper(buf[s + i] as i32) != asciiUpper(lit[i] as i32)) return false;
  }
  return true;
}

@no_gc
export function spanContainsUpper(buf: ptr<u8>, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  if (litLen <= 0) return true;
  if (end - start < litLen) return false;
  let lim: i32 = end - litLen;
  for (let i: i32 = start; i <= lim; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < litLen; j += 1) {
      if (asciiUpper(buf[i + j] as i32) != asciiUpper(lit[j] as i32)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export struct ParsedI32 {
  val: i32;
  ok: bool;
}

export struct ParsedF64 {
  val: f64;
  ok: bool;
}

@no_gc
export function parseI32Bytes(buf: ptr<u8>, start: i32, end: i32): ParsedI32 {
  let i: i32 = trimSpanStart(buf, start, end);
  let e: i32 = trimSpanEnd(buf, i, end);
  if (i >= e) return ParsedI32 { val: 0, ok: false };
  let neg: bool = false;
  let ch0: i32 = buf[i] as i32;
  if (ch0 == 45) { neg = true; i += 1; }
  else if (ch0 == 43) { i += 1; }
  if (i >= e || !isDigit(buf[i] as i32)) return ParsedI32 { val: 0, ok: false };
  let acc: i32 = 0;
  while (i < e && isDigit(buf[i] as i32)) {
    acc = acc * 10 + ((buf[i] as i32) - 48);
    i += 1;
  }
  return ParsedI32 { val: -acc if neg else acc, ok: true };
}

@no_gc
export function parseF64Bytes(buf: ptr<u8>, start: i32, end: i32): ParsedF64 {
  let i: i32 = trimSpanStart(buf, start, end);
  let e: i32 = trimSpanEnd(buf, i, end);
  if (i >= e) return ParsedF64 { val: 0.0, ok: false };
  let neg: bool = false;
  let ch0: i32 = buf[i] as i32;
  if (ch0 == 45) { neg = true; i += 1; }
  else if (ch0 == 43) { i += 1; }

  let hasDigit: bool = false;
  let val: f64 = 0.0;
  while (i < e && isDigit(buf[i] as i32)) {
    hasDigit = true;
    val = val * 10.0 + (((buf[i] as i32) - 48) as f64);
    i += 1;
  }
  if (i < e && (buf[i] as i32) == 46) {
    i += 1;
    let scale: f64 = 0.1;
    while (i < e && isDigit(buf[i] as i32)) {
      hasDigit = true;
      val += (((buf[i] as i32) - 48) as f64) * scale;
      scale *= 0.1;
      i += 1;
    }
  }
  if (!hasDigit) return ParsedF64 { val: 0.0, ok: false };
  if (i < e && ((buf[i] as i32) == 101 || (buf[i] as i32) == 69)) {
    i += 1;
    let expNeg: bool = false;
    if (i < e && (buf[i] as i32) == 45) { expNeg = true; i += 1; }
    else if (i < e && (buf[i] as i32) == 43) { i += 1; }
    let expVal: i32 = 0;
    while (i < e && isDigit(buf[i] as i32)) {
      expVal = expVal * 10 + ((buf[i] as i32) - 48);
      i += 1;
    }
    if (expVal > 308) expVal = 308;
    let p10: f64 = 1.0;
    for (let k: i32 = 0; k < expVal; k += 1) p10 *= 10.0;
    val = (val / p10) if expNeg else (val * p10);
  }
  return ParsedF64 { val: -val if neg else val, ok: true };
}

