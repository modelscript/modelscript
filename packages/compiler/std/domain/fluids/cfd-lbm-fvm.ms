// SPDX-License-Identifier: AGPL-3.0-or-later
// CFD Case Config, LBM 3D Voxelizer, Unstructured Tet4 FVM, & NILSS Adjoint (re-exported by std/domain/fluids/frac-ran-loaders.ms).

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

export * from "./frac-ran-core";

// ============================================================================
// 5A. CFD Case Config Loader (CfdCaseConfig)
// ============================================================================

export struct CfdCaseConfig {
  nx: i32;
  ny: i32;
  nz: i32;
  dx: f64;
  dt: f64;
  tau: f64;
  density: f64;
  viscosity: f64;
  uInX: f64;
  uInY: f64;
  uInZ: f64;
  machNumber: f64;
  gamma: f64;
  cfl: f64;
  turbulenceModel: LbmTurbulenceKind;
  smagorinskyConstant: f64;
  tauClamped: bool;
  targetRe: f64;
  effectiveRe: f64;

  createDefault(nx: i32, ny: i32, nz: i32, domainX: f64): CfdCaseConfig {
    let gx: i32 = nx if nx > 0 else 64;
    let gy: i32 = ny if ny > 0 else 32;
    let gz: i32 = nz if nz > 0 else 32;
    let domX: f64 = domainX if domainX > 0.0 else 0.5;
    let dx: f64 = domX / (gx as f64);
    let rho: f64 = 1.225;
    let mu: f64 = 1.8e-5;
    let speed: f64 = 10.0;
    let dt: f64 = (0.08 * dx) / speed;
    let nu: f64 = mu / rho;
    let nuLb: f64 = nu * (dt / (dx * dx));
    let tauRaw: f64 = 3.0 * nuLb + 0.5;
    let tau: f64 = fmax(0.505, fmin(1.5, tauRaw));
    let clamped: bool = tau != tauRaw;
    let nuEff: f64 = ((tau - 0.5) / 3.0) * ((dx * dx) / dt);
    return CfdCaseConfig {
      nx: gx, ny: gy, nz: gz, dx: dx, dt: dt, tau: tau,
      density: rho, viscosity: mu,
      uInX: 10.0, uInY: 0.0, uInZ: 0.0,
      machNumber: 0.3, gamma: 1.4, cfl: 0.45,
      turbulenceModel: LbmTurbulenceKind.SmagorinskyLes if clamped else LbmTurbulenceKind.Laminar,
      smagorinskyConstant: 0.15 if clamped else 0.0,
      tauClamped: clamped,
      targetRe: (speed * domX) / fmax(1.0e-12, nu),
      effectiveRe: (speed * domX) / fmax(1.0e-12, nuEff),
    };
  }

  parseCfg(buf: ptr<u8>, len: i32, nx: i32, ny: i32, nz: i32, domainX: f64): CfdCaseConfig {
    let cfg: CfdCaseConfig = CfdCaseConfig.createDefault(nx, ny, nz, domainX);
    return cfdParseCfgKernel(buf, len, domainX if domainX > 0.0 else 0.5, cfg);
  }
}

@no_gc
export function cfdParseCfgKernel(buf: ptr<u8>, len: i32, domainX: f64, cfgIn: CfdCaseConfig): CfdCaseConfig {
  let cfg: CfdCaseConfig = cfgIn;
  let kDensity: ptr<u8> = "FREESTREAM_DENSITY" as ptr<u8>;
  let kVisc: ptr<u8> = "MU_CONSTANT" as ptr<u8>;
  let kVel: ptr<u8> = "FREESTREAM_VELOCITY" as ptr<u8>;
  let kMach: ptr<u8> = "MACH_NUMBER" as ptr<u8>;
  let kGamma: ptr<u8> = "GAMMA_VALUE" as ptr<u8>;
  let kCfl: ptr<u8> = "CFL_NUMBER" as ptr<u8>;
  let kTurb: ptr<u8> = "KIND_TURB_MODEL" as ptr<u8>;
  let kSolver: ptr<u8> = "SOLVER" as ptr<u8>;
  let kRans: ptr<u8> = "RANS" as ptr<u8>;
  let kSst: ptr<u8> = "SST" as ptr<u8>;
  let kLes: ptr<u8> = "LES" as ptr<u8>;
  let kSmag: ptr<u8> = "SMAGORINSKY" as ptr<u8>;

  let forceTurb: bool = false;
  let pos: i32 = 0;
  while (pos < len) {
    let lineEnd: i32 = pos;
    while (lineEnd < len && (buf[lineEnd] as i32) != 10 && (buf[lineEnd] as i32) != 13) lineEnd += 1;
    let s: i32 = trimSpanStart(buf, pos, lineEnd);
    let e: i32 = trimSpanEnd(buf, s, lineEnd);
    if (e > s && (buf[s] as i32) != 37 && (buf[s] as i32) != 35) { // skip % or # comments
      let eq: i32 = s;
      while (eq < e && (buf[eq] as i32) != 61) eq += 1;
      if (eq < e) {
        let vStart: i32 = trimSpanStart(buf, eq + 1, e);
        if (spanEqUpper(buf, s, eq, kDensity, 18)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 0.0) cfg.density = p.val;
        } else if (spanEqUpper(buf, s, eq, kVisc, 11)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 0.0) cfg.viscosity = p.val;
        } else if (spanEqUpper(buf, s, eq, kMach, 11)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok) cfg.machNumber = p.val;
        } else if (spanEqUpper(buf, s, eq, kGamma, 11)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 1.0) cfg.gamma = p.val;
        } else if (spanEqUpper(buf, s, eq, kCfl, 10)) {
          let p: ParsedF64 = parseF64Bytes(buf, vStart, e);
          if (p.ok && p.val > 0.0) cfg.cfl = p.val;
        } else if (spanEqUpper(buf, s, eq, kVel, 19)) {
          // Parse (ux, uy, uz)
          let p0: i32 = vStart;
          while (p0 < e && (buf[p0] as i32) != 40) p0 += 1;
          let p1: i32 = (p0 + 1) if p0 < e else vStart;
          let c1: i32 = p1;
          while (c1 < e && (buf[c1] as i32) != 44) c1 += 1;
          let c2: i32 = c1 + 1;
          while (c2 < e && (buf[c2] as i32) != 44) c2 += 1;
          let pux: ParsedF64 = parseF64Bytes(buf, p1, c1);
          if (pux.ok) cfg.uInX = pux.val;
          if (c1 < e) {
            let puy: ParsedF64 = parseF64Bytes(buf, c1 + 1, c2);
            if (puy.ok) cfg.uInY = puy.val;
          }
          if (c2 < e) {
            let pEnd: i32 = c2 + 1;
            while (pEnd < e && (buf[pEnd] as i32) != 41) pEnd += 1;
            let puz: ParsedF64 = parseF64Bytes(buf, c2 + 1, pEnd);
            if (puz.ok) cfg.uInZ = puz.val;
          }
        } else if (spanEqUpper(buf, s, eq, kTurb, 15) || spanEqUpper(buf, s, eq, kSolver, 6)) {
          if (
            spanContainsUpper(buf, vStart, e, kRans, 4) ||
            spanContainsUpper(buf, vStart, e, kSst, 3) ||
            spanContainsUpper(buf, vStart, e, kLes, 3) ||
            spanContainsUpper(buf, vStart, e, kSmag, 11)
          ) {
            forceTurb = true;
          }
        }
      }
    }
    pos = lineEnd + 1;
    if (pos < len && (buf[lineEnd] as i32) == 13 && (buf[pos] as i32) == 10) pos += 1;
  }

  let speed: f64 = sqrtF64(cfg.uInX * cfg.uInX + cfg.uInY * cfg.uInY + cfg.uInZ * cfg.uInZ);
  if (speed < 1.0e-12) speed = 10.0;
  let dx: f64 = domainX / (cfg.nx as f64);
  let dt: f64 = (0.08 * dx) / speed;
  let nu: f64 = cfg.viscosity / cfg.density;
  let nuLb: f64 = nu * (dt / (dx * dx));
  let tauRaw: f64 = 3.0 * nuLb + 0.5;
  let tau: f64 = fmax(0.505, fmin(1.5, tauRaw));
  let nuEff: f64 = ((tau - 0.5) / 3.0) * ((dx * dx) / dt);
  cfg.dx = dx;
  cfg.dt = dt;
  cfg.tau = tau;
  cfg.tauClamped = tau != tauRaw;
  cfg.targetRe = (speed * domainX) / fmax(1.0e-12, nu);
  cfg.effectiveRe = (speed * domainX) / fmax(1.0e-12, nuEff);
  if (forceTurb || tauRaw < 0.505) {
    cfg.turbulenceModel = LbmTurbulenceKind.SmagorinskyLes;
    cfg.smagorinskyConstant = 0.15;
  } else {
    cfg.turbulenceModel = LbmTurbulenceKind.Laminar;
    cfg.smagorinskyConstant = 0.0;
  }
  return cfg;
}

// ============================================================================
// 5B. LBM 3D Voxelizer & Bouzidi Wall Distances (LbmVoxelizer)
// ============================================================================

export struct LbmVoxelizer {
  nx: i32; ny: i32; nz: i32;
  dx: f64;
  totalCells: i32;
  grid: ptr<u8>;
  maxBoxes: i32; numBoxes: i32;
  bMinX: ptr<f64>; bMinY: ptr<f64>; bMinZ: ptr<f64>;
  bMaxX: ptr<f64>; bMaxY: ptr<f64>; bMaxZ: ptr<f64>;
  maxCyls: i32; numCyls: i32;
  cCx: ptr<f64>; cCy: ptr<f64>; cCz: ptr<f64>;
  cRad: ptr<f64>; cLen: ptr<f64>; cAxis: ptr<i32>; // 0=x, 1=y, 2=z
  maxTris: i32; numTris: i32;
  triVerts9: ptr<f64>; // 9 f64 per tri in lattice coords

  create(
    pool: ptr<ScratchPool>,
    cfg: CfdCaseConfig,
    maxBoxes: i32,
    maxCyls: i32,
    maxTris: i32
  ): ptr<LbmVoxelizer> {
    let v: ptr<LbmVoxelizer> = pool.allocBytes(sizeof(LbmVoxelizer) as i32) as ptr<LbmVoxelizer>;
    v.nx = cfg.nx; v.ny = cfg.ny; v.nz = cfg.nz;
    v.dx = cfg.dx;
    v.totalCells = cfg.nx * cfg.ny * cfg.nz;
    v.grid = pool.allocU8(v.totalCells);
    let mb: i32 = maxBoxes if maxBoxes > 0 else 1;
    let mc: i32 = maxCyls if maxCyls > 0 else 1;
    let mt: i32 = maxTris if maxTris > 0 else 1;
    v.maxBoxes = mb; v.numBoxes = 0;
    v.bMinX = pool.allocF64(mb); v.bMinY = pool.allocF64(mb); v.bMinZ = pool.allocF64(mb);
    v.bMaxX = pool.allocF64(mb); v.bMaxY = pool.allocF64(mb); v.bMaxZ = pool.allocF64(mb);
    v.maxCyls = mc; v.numCyls = 0;
    v.cCx = pool.allocF64(mc); v.cCy = pool.allocF64(mc); v.cCz = pool.allocF64(mc);
    v.cRad = pool.allocF64(mc); v.cLen = pool.allocF64(mc); v.cAxis = pool.allocI32(mc);
    v.maxTris = mt; v.numTris = 0;
    v.triVerts9 = pool.allocF64(mt * 9);
    return v;
  }

  addBox(minX: f64, minY: f64, minZ: f64, maxX: f64, maxY: f64, maxZ: f64): void {
    if (this.numBoxes >= this.maxBoxes) return;
    let i: i32 = this.numBoxes;
    this.bMinX[i] = minX; this.bMinY[i] = minY; this.bMinZ[i] = minZ;
    this.bMaxX[i] = maxX; this.bMaxY[i] = maxY; this.bMaxZ[i] = maxZ;
    this.numBoxes = i + 1;
  }

  addCylinder(cx: f64, cy: f64, cz: f64, radius: f64, length: f64, axis: i32): void {
    if (this.numCyls >= this.maxCyls) return;
    let i: i32 = this.numCyls;
    this.cCx[i] = cx; this.cCy[i] = cy; this.cCz[i] = cz;
    this.cRad[i] = radius; this.cLen[i] = length; this.cAxis[i] = axis;
    this.numCyls = i + 1;
  }

  addTriangleLattice(
    x0: f64, y0: f64, z0: f64,
    x1: f64, y1: f64, z1: f64,
    x2: f64, y2: f64, z2: f64
  ): void {
    if (this.numTris >= this.maxTris) return;
    let b: i32 = this.numTris * 9;
    this.triVerts9[b + 0] = x0; this.triVerts9[b + 1] = y0; this.triVerts9[b + 2] = z0;
    this.triVerts9[b + 3] = x1; this.triVerts9[b + 4] = y1; this.triVerts9[b + 5] = z1;
    this.triVerts9[b + 6] = x2; this.triVerts9[b + 7] = y2; this.triVerts9[b + 8] = z2;
    this.numTris += 1;
  }

  voxelize(wallYMin: bool, wallYMax: bool, wallZMin: bool, wallZMax: bool): ptr<u8> {
    lbmVoxelizeKernel(this, wallYMin, wallYMax, wallZMin, wallZMax);
    return this.grid;
  }

  computeWallDistances(pool: ptr<ScratchPool>): ptr<f32> {
    let out: ptr<f32> = pool.allocBytes(this.totalCells * 19 * 4) as ptr<f32>;
    lbmComputeWallDistancesKernel(this, out);
    return out;
  }
}

@no_gc
function d3q19Cx(q: i32): i32 {
  if (q == 1 || q == 7 || q == 9 || q == 11 || q == 13) return 1;
  if (q == 2 || q == 8 || q == 10 || q == 12 || q == 14) return -1;
  return 0;
}

@no_gc
function d3q19Cy(q: i32): i32 {
  if (q == 3 || q == 7 || q == 10 || q == 15 || q == 17) return 1;
  if (q == 4 || q == 8 || q == 9 || q == 16 || q == 18) return -1;
  return 0;
}

@no_gc
function d3q19Cz(q: i32): i32 {
  if (q == 5 || q == 11 || q == 14 || q == 15 || q == 18) return 1;
  if (q == 6 || q == 12 || q == 13 || q == 16 || q == 17) return -1;
  return 0;
}

@no_gc
export function rayTriIntersectKernel(
  triVerts9: ptr<f64>,
  triIdx: i32,
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  maxT: f64
): f64 {
  let base: i32 = triIdx * 9;
  let v0x: f64 = triVerts9[base + 0]; let v0y: f64 = triVerts9[base + 1]; let v0z: f64 = triVerts9[base + 2];
  let e1x: f64 = triVerts9[base + 3] - v0x; let e1y: f64 = triVerts9[base + 4] - v0y; let e1z: f64 = triVerts9[base + 5] - v0z;
  let e2x: f64 = triVerts9[base + 6] - v0x; let e2y: f64 = triVerts9[base + 7] - v0y; let e2z: f64 = triVerts9[base + 8] - v0z;

  let px: f64 = dy * e2z - dz * e2y;
  let py: f64 = dz * e2x - dx * e2z;
  let pz: f64 = dx * e2y - dy * e2x;
  let det: f64 = e1x * px + e1y * py + e1z * pz;
  if (fabs(det) < 1.0e-12) return -1.0;

  let invDet: f64 = 1.0 / det;
  let tx: f64 = ox - v0x; let ty: f64 = oy - v0y; let tz: f64 = oz - v0z;
  let u: f64 = (tx * px + ty * py + tz * pz) * invDet;
  if (u < -1.0e-7 || u > 1.0 + 1.0e-7) return -1.0;

  let qx: f64 = ty * e1z - tz * e1y;
  let qy: f64 = tz * e1x - tx * e1z;
  let qz: f64 = tx * e1y - ty * e1x;
  let v: f64 = (dx * qx + dy * qy + dz * qz) * invDet;
  if (v < -1.0e-7 || u + v > 1.0 + 1.0e-7) return -1.0;

  let t: f64 = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  if (t > 1.0e-9 && t <= maxT) return t;
  return -1.0;
}

@no_gc
function countTriRayHits(v: ptr<LbmVoxelizer>, ox: f64, oy: f64, oz: f64, dx: f64, dy: f64, dz: f64): i32 {
  let hits: i32 = 0;
  for (let t: i32 = 0; t < v.numTris; t += 1) {
    if (rayTriIntersectKernel(v.triVerts9, t, ox, oy, oz, dx, dy, dz, 1.0e30) > 0.0) hits += 1;
  }
  return hits;
}

@no_gc
export function lbmVoxelizeKernel(
  v: ptr<LbmVoxelizer>,
  wallYMin: bool, wallYMax: bool, wallZMin: bool, wallZMax: bool
): void {
  let nx: i32 = v.nx; let ny: i32 = v.ny; let nz: i32 = v.nz;
  let nxy: i32 = nx * ny;
  for (let z: i32 = 0; z < nz; z += 1) {
    for (let y: i32 = 0; y < ny; y += 1) {
      for (let x: i32 = 0; x < nx; x += 1) {
        let idx: i32 = x + y * nx + z * nxy;
        if (x == 0) v.grid[idx] = 3u8; // VelocityInlet
        else if (x == nx - 1) v.grid[idx] = 4u8; // PressureOutlet
        else if ((y == 0 && wallYMin) || (y == ny - 1 && wallYMax) || (z == 0 && wallZMin) || (z == nz - 1 && wallZMax)) {
          v.grid[idx] = 2u8; // ChannelWall
        } else {
          v.grid[idx] = 0u8; // Fluid
        }
      }
    }
  }

  let nxf: f64 = nx as f64; let nyf: f64 = ny as f64; let nzf: f64 = nz as f64;
  for (let b: i32 = 0; b < v.numBoxes; b += 1) {
    let x0: i32 = floorF64(v.bMinX[b] * nxf) as i32; if (x0 < 1) x0 = 1;
    let x1: i32 = ceilF64(v.bMaxX[b] * nxf) as i32; if (x1 > nx - 2) x1 = nx - 2;
    let y0: i32 = floorF64(v.bMinY[b] * nyf) as i32; if (y0 < 1) y0 = 1;
    let y1: i32 = ceilF64(v.bMaxY[b] * nyf) as i32; if (y1 > ny - 2) y1 = ny - 2;
    let z0: i32 = floorF64(v.bMinZ[b] * nzf) as i32; if (z0 < 1) z0 = 1;
    let z1: i32 = ceilF64(v.bMaxZ[b] * nzf) as i32; if (z1 > nz - 2) z1 = nz - 2;
    for (let z: i32 = z0; z <= z1; z += 1) {
      for (let y: i32 = y0; y <= y1; y += 1) {
        for (let x: i32 = x0; x <= x1; x += 1) {
          v.grid[x + y * nx + z * nxy] = 1u8;
        }
      }
    }
  }

  for (let c: i32 = 0; c < v.numCyls; c += 1) {
    let cx: f64 = v.cCx[c] * nxf; let cy: f64 = v.cCy[c] * nyf; let cz: f64 = v.cCz[c] * nzf;
    let ax: i32 = v.cAxis[c];
    let minSpan: f64 = fmin(nyf, nzf) if ax == 0 else (fmin(nxf, nzf) if ax == 1 else fmin(nxf, nyf));
    let rCells: f64 = v.cRad[c] * minSpan;
    let rSq: f64 = rCells * rCells;
    let axCells: f64 = nzf if ax == 2 else (nxf if ax == 0 else nyf);
    let halfLen: f64 = 0.5 * v.cLen[c] * axCells;
    for (let z: i32 = 1; z < nz - 1; z += 1) {
      let zf: f64 = z as f64;
      for (let y: i32 = 1; y < ny - 1; y += 1) {
        let yf: f64 = y as f64;
        for (let x: i32 = 1; x < nx - 1; x += 1) {
          let xf: f64 = x as f64;
          let inCyl: bool = false;
          if (ax == 2) {
            if ((xf - cx) * (xf - cx) + (yf - cy) * (yf - cy) <= rSq && fabs(zf - cz) <= halfLen) inCyl = true;
          } else if (ax == 0) {
            if ((yf - cy) * (yf - cy) + (zf - cz) * (zf - cz) <= rSq && fabs(xf - cx) <= halfLen) inCyl = true;
          } else {
            if ((xf - cx) * (xf - cx) + (zf - cz) * (zf - cz) <= rSq && fabs(yf - cy) <= halfLen) inCyl = true;
          }
          if (inCyl) v.grid[x + y * nx + z * nxy] = 1u8;
        }
      }
    }
  }

  if (v.numTris > 0) {
    let tMinX: f64 = 1.0e30; let tMinY: f64 = 1.0e30; let tMinZ: f64 = 1.0e30;
    let tMaxX: f64 = -1.0e30; let tMaxY: f64 = -1.0e30; let tMaxZ: f64 = -1.0e30;
    for (let k: i32 = 0; k < v.numTris * 3; k += 1) {
      let vx: f64 = v.triVerts9[k * 3]; let vy: f64 = v.triVerts9[k * 3 + 1]; let vz: f64 = v.triVerts9[k * 3 + 2];
      if (vx < tMinX) tMinX = vx; if (vx > tMaxX) tMaxX = vx;
      if (vy < tMinY) tMinY = vy; if (vy > tMaxY) tMaxY = vy;
      if (vz < tMinZ) tMinZ = vz; if (vz > tMaxZ) tMaxZ = vz;
    }
    let x0: i32 = floorF64(tMinX) as i32; if (x0 < 1) x0 = 1;
    let x1: i32 = ceilF64(tMaxX) as i32; if (x1 > nx - 2) x1 = nx - 2;
    let y0: i32 = floorF64(tMinY) as i32; if (y0 < 1) y0 = 1;
    let y1: i32 = ceilF64(tMaxY) as i32; if (y1 > ny - 2) y1 = ny - 2;
    let z0: i32 = floorF64(tMinZ) as i32; if (z0 < 1) z0 = 1;
    let z1: i32 = ceilF64(tMaxZ) as i32; if (z1 > nz - 2) z1 = nz - 2;
    for (let z: i32 = z0; z <= z1; z += 1) {
      let zf: f64 = z as f64;
      for (let y: i32 = y0; y <= y1; y += 1) {
        let yf: f64 = y as f64;
        for (let x: i32 = x0; x <= x1; x += 1) {
          let xf: f64 = x as f64;
          let votes: i32 = 0;
          if ((countTriRayHits(v, xf, yf, zf, 1.0, 1.37e-4, 2.71e-4) & 1) != 0) votes += 1;
          if ((countTriRayHits(v, xf, yf, zf, 2.13e-4, 1.0, 1.19e-4) & 1) != 0) votes += 1;
          if (votes == 1 && (countTriRayHits(v, xf, yf, zf, 1.73e-4, 2.41e-4, 1.0) & 1) != 0) votes += 1;
          if (votes >= 2) v.grid[x + y * nx + z * nxy] = 1u8;
        }
      }
    }
  }
}

@no_gc
export function lbmComputeWallDistancesKernel(v: ptr<LbmVoxelizer>, outDeltaWall: ptr<f32>): void {
  let tot: i32 = v.totalCells;
  let nx: i32 = v.nx; let ny: i32 = v.ny; let nz: i32 = v.nz;
  let nxy: i32 = nx * ny;
  let nxf: f64 = nx as f64; let nyf: f64 = ny as f64; let nzf: f64 = nz as f64;
  for (let i: i32 = 0; i < tot * 19; i += 1) outDeltaWall[i] = 0.5f32;

  for (let z: i32 = 0; z < nz; z += 1) {
    let zf: f64 = z as f64;
    for (let y: i32 = 0; y < ny; y += 1) {
      let yf: f64 = y as f64;
      for (let x: i32 = 0; x < nx; x += 1) {
        let idx: i32 = x + y * nx + z * nxy;
        let ct: i32 = v.grid[idx] as i32;
        if (ct == 1 || ct == 2) continue;
        let xf: f64 = x as f64;

        for (let q: i32 = 1; q < 19; q += 1) {
          let rdx: i32 = d3q19Cx(q); let rdy: i32 = d3q19Cy(q); let rdz: i32 = d3q19Cz(q);
          let nxC: i32 = x + rdx; let nyC: i32 = y + rdy; let nzC: i32 = z + rdz;
          if (nxC < 0 || nxC >= nx || nyC < 0 || nyC >= ny || nzC < 0 || nzC >= nz) continue;
          if ((v.grid[nxC + nyC * nx + nzC * nxy] as i32) != 1) continue;

          let bestS: f64 = 1.0e30;
          let dfx: f64 = rdx as f64; let dfy: f64 = rdy as f64; let dfz: f64 = rdz as f64;

          for (let b: i32 = 0; b < v.numBoxes; b += 1) {
            let hit: RayAabbHit = intersectRayAabb(
              xf, yf, zf, dfx, dfy, dfz,
              v.bMinX[b] * nxf, v.bMinY[b] * nyf, v.bMinZ[b] * nzf,
              v.bMaxX[b] * nxf, v.bMaxY[b] * nyf, v.bMaxZ[b] * nzf
            );
            if (hit.tEnter <= hit.tExit && hit.tEnter > 0.0 && hit.tEnter <= 1.0 && hit.tEnter < bestS) bestS = hit.tEnter;
          }

          for (let c: i32 = 0; c < v.numCyls; c += 1) {
            let cx: f64 = v.cCx[c] * nxf; let cy: f64 = v.cCy[c] * nyf; let cz: f64 = v.cCz[c] * nzf;
            let ax: i32 = v.cAxis[c];
            let minSpan: f64 = fmin(nyf, nzf) if ax == 0 else (fmin(nxf, nzf) if ax == 1 else fmin(nxf, nyf));
            let rad: f64 = v.cRad[c] * minSpan;
            let axCells: f64 = nzf if ax == 2 else (nxf if ax == 0 else nyf);
            let halfLen: f64 = 0.5 * v.cLen[c] * axCells;

            let p0x: f64 = 0.0; let p0y: f64 = 0.0; let p0z: f64 = 0.0;
            let d0x: f64 = 0.0; let d0y: f64 = 0.0; let d0z: f64 = 0.0;
            if (ax == 2) {
              p0x = xf - cx; p0y = yf - cy; p0z = zf - cz;
              d0x = dfx; d0y = dfy; d0z = dfz;
            } else if (ax == 0) {
              p0x = yf - cy; p0y = zf - cz; p0z = xf - cx;
              d0x = dfy; d0y = dfz; d0z = dfx;
            } else {
              p0x = xf - cx; p0y = zf - cz; p0z = yf - cy;
              d0x = dfx; d0y = dfz; d0z = dfy;
            }
            let aQuad: f64 = d0x * d0x + d0y * d0y;
            if (aQuad > 0.0) {
              let bQuad: f64 = 2.0 * (p0x * d0x + p0y * d0y);
              let cQuad: f64 = p0x * p0x + p0y * p0y - rad * rad;
              let disc: f64 = bQuad * bQuad - 4.0 * aQuad * cQuad;
              if (disc >= 0.0) {
                let sHit: f64 = (-bQuad - sqrtF64(disc)) / (2.0 * aQuad);
                if (sHit > 0.0 && sHit <= 1.0 && fabs(p0z + sHit * d0z) <= halfLen + 1.0e-6 && sHit < bestS) {
                  bestS = sHit;
                }
              }
            }
            if (d0z != 0.0) {
              for (let capSign: i32 = -1; capSign <= 1; capSign += 2) {
                let capZ: f64 = (capSign as f64) * halfLen;
                let sCap: f64 = (capZ - p0z) / d0z;
                if (sCap > 0.0 && sCap <= 1.0) {
                  let rx: f64 = p0x + sCap * d0x; let ry: f64 = p0y + sCap * d0y;
                  if (rx * rx + ry * ry <= rad * rad + 1.0e-6 && sCap < bestS) bestS = sCap;
                }
              }
            }
          }

          for (let t: i32 = 0; t < v.numTris; t += 1) {
            let sHit: f64 = rayTriIntersectKernel(v.triVerts9, t, xf, yf, zf, dfx, dfy, dfz, fmin(1.0, bestS));
            if (sHit > 0.0 && sHit <= 1.0 && sHit < bestS) bestS = sHit;
          }

          if (bestS <= 1.0) {
            outDeltaWall[q * tot + idx] = fmax(0.05, fmin(0.95, bestS)) as f32;
          }
        }
      }
    }
  }
}

// ============================================================================
// 5C. Unstructured Body-Fitted Tet4 Compressible FVM (UnstructuredFvmSolver)
// ============================================================================

export struct WallForces3D {
  fx: f64;
  fy: f64;
  fz: f64;
}

export struct UnstructuredFvmSolver {
  numCells: i32;
  gamma: f64;
  fluxKind: FluxKind;
  reconstructionOrder: i32;
  defaultCfl: f64;
  maxGclError: f64;
  volumes: ptr<f64>;
  cx: ptr<f64>; cy: ptr<f64>; cz: ptr<f64>;

  // SoA Conserved state [5 * numCells]
  state: ptr<f64>;
  rho: ptr<f64>; rhoU: ptr<f64>; rhoV: ptr<f64>; rhoW: ptr<f64>; rhoE: ptr<f64>;
  u0: ptr<f64>; u1: ptr<f64>; rhs: ptr<f64>;
  spectralRadius: ptr<f64>;

  // MUSCL primitive + gradient + limiter buffers [5 * numCells]
  primBuf: ptr<f64>;
  gradX: ptr<f64>; gradY: ptr<f64>; gradZ: ptr<f64>;
  primMin: ptr<f64>; primMax: ptr<f64>; limiterPhi: ptr<f64>;

  // Internal face SoA
  numInternalFaces: i32;
  intLeft: ptr<i32>; intRight: ptr<i32>;
  intArea: ptr<f64>;
  intNx: ptr<f64>; intNy: ptr<f64>; intNz: ptr<f64>;
  intCx: ptr<f64>; intCy: ptr<f64>; intCz: ptr<f64>;

  // Boundary face SoA
  numBoundaryFaces: i32;
  bndCell: ptr<i32>;
  bndArea: ptr<f64>;
  bndNx: ptr<f64>; bndNy: ptr<f64>; bndNz: ptr<f64>;
  bndCx: ptr<f64>; bndCy: ptr<f64>; bndCz: ptr<f64>;
  bndKind: ptr<u8>;

  // Scratch vectors & boundary states
  uLBuf: ptr<f64>; uRBuf: ptr<f64>; fluxBuf: ptr<f64>;
  hasFarfield: bool; farfieldCons: ptr<f64>;
  hasInlet: bool; inletCons: ptr<f64>;
  hasOutletPressure: bool; outletPressure: f64;

  create(
    pool: ptr<ScratchPool>,
    mesh: ptr<TetMeshSoA>,
    gamma: f64,
    fluxKind: FluxKind,
    reconstructionOrder: i32,
    cfl: f64
  ): ptr<UnstructuredFvmSolver> {
    let ne: i32 = mesh.numElems if mesh.numElems > 0 else 1;
    let maxFaces: i32 = ne * 4;
    let fvm: ptr<UnstructuredFvmSolver> = pool.allocBytes(sizeof(UnstructuredFvmSolver) as i32) as ptr<UnstructuredFvmSolver>;
    fvm.numCells = ne;
    fvm.gamma = gamma if gamma > 1.0 else 1.4;
    fvm.fluxKind = fluxKind;
    fvm.reconstructionOrder = 2 if reconstructionOrder == 2 else 1;
    fvm.defaultCfl = cfl if cfl > 0.0 else 0.45;
    fvm.maxGclError = 0.0;

    fvm.volumes = pool.allocF64(ne);
    fvm.cx = pool.allocF64(ne); fvm.cy = pool.allocF64(ne); fvm.cz = pool.allocF64(ne);

    fvm.state = pool.allocF64(5 * ne);
    let baseAddr: usize = fvm.state as usize;
    let strideBytes: usize = (ne * 8) as usize;
    fvm.rho = fvm.state;
    fvm.rhoU = (baseAddr + strideBytes) as ptr<f64>;
    fvm.rhoV = (baseAddr + strideBytes * (2usize)) as ptr<f64>;
    fvm.rhoW = (baseAddr + strideBytes * (3usize)) as ptr<f64>;
    fvm.rhoE = (baseAddr + strideBytes * (4usize)) as ptr<f64>;

    fvm.u0 = pool.allocF64(5 * ne);
    fvm.u1 = pool.allocF64(5 * ne);
    fvm.rhs = pool.allocF64(5 * ne);
    fvm.spectralRadius = pool.allocF64(ne);
    fvm.primBuf = pool.allocF64(5 * ne);
    fvm.gradX = pool.allocF64(5 * ne); fvm.gradY = pool.allocF64(5 * ne); fvm.gradZ = pool.allocF64(5 * ne);
    fvm.primMin = pool.allocF64(5 * ne); fvm.primMax = pool.allocF64(5 * ne); fvm.limiterPhi = pool.allocF64(5 * ne);

    fvm.intLeft = pool.allocI32(maxFaces); fvm.intRight = pool.allocI32(maxFaces);
    fvm.intArea = pool.allocF64(maxFaces);
    fvm.intNx = pool.allocF64(maxFaces); fvm.intNy = pool.allocF64(maxFaces); fvm.intNz = pool.allocF64(maxFaces);
    fvm.intCx = pool.allocF64(maxFaces); fvm.intCy = pool.allocF64(maxFaces); fvm.intCz = pool.allocF64(maxFaces);

    fvm.bndCell = pool.allocI32(maxFaces);
    fvm.bndArea = pool.allocF64(maxFaces);
    fvm.bndNx = pool.allocF64(maxFaces); fvm.bndNy = pool.allocF64(maxFaces); fvm.bndNz = pool.allocF64(maxFaces);
    fvm.bndCx = pool.allocF64(maxFaces); fvm.bndCy = pool.allocF64(maxFaces); fvm.bndCz = pool.allocF64(maxFaces);
    fvm.bndKind = pool.allocU8(maxFaces);

    fvm.uLBuf = pool.allocF64(5);
    fvm.uRBuf = pool.allocF64(5);
    fvm.fluxBuf = pool.allocF64(5);
    fvm.hasFarfield = false;
    fvm.farfieldCons = pool.allocF64(5);
    fvm.hasInlet = false;
    fvm.inletCons = pool.allocF64(5);
    fvm.hasOutletPressure = false;
    fvm.outletPressure = 101325.0;

    with (pool.scope()) {
      let htCap: i32 = 16;
      while (htCap < maxFaces * 4) htCap *= 2;
      let htK0: ptr<i32> = pool.allocI32(htCap);
      let htK1: ptr<i32> = pool.allocI32(htCap);
      let htK2: ptr<i32> = pool.allocI32(htCap);
      let htSlot: ptr<i32> = pool.allocI32(htCap);
      let pendCell: ptr<i32> = pool.allocI32(maxFaces);
      let pendArea: ptr<f64> = pool.allocF64(maxFaces);
      let pendNx: ptr<f64> = pool.allocF64(maxFaces);
      let pendNy: ptr<f64> = pool.allocF64(maxFaces);
      let pendNz: ptr<f64> = pool.allocF64(maxFaces);
      let pendCx: ptr<f64> = pool.allocF64(maxFaces);
      let pendCy: ptr<f64> = pool.allocF64(maxFaces);
      let pendCz: ptr<f64> = pool.allocF64(maxFaces);
      let pendMatched: ptr<u8> = pool.allocU8(maxFaces);
      let gclBuf: ptr<f64> = pool.allocF64(ne * 3);
      fvmBuildTopologyKernel(
        mesh, fvm, htCap, htK0, htK1, htK2, htSlot,
        pendCell, pendArea, pendNx, pendNy, pendNz, pendCx, pendCy, pendCz, pendMatched, gclBuf
      );
    }
    return fvm;
  }

  fillUniform(rho: f64, u: f64, v: f64, w: f64, p: f64): void {
    let r: f64 = fmax(rho, FVM_MIN_DENSITY);
    let pr: f64 = fmax(p, FVM_MIN_PRESSURE);
    let rE: f64 = pr / (this.gamma - 1.0) + 0.5 * r * (u * u + v * v + w * w);
    let n: i32 = this.numCells;
    for (let i: i32 = 0; i < n; i += 1) {
      this.rho[i] = r;
      this.rhoU[i] = r * u;
      this.rhoV[i] = r * v;
      this.rhoW[i] = r * w;
      this.rhoE[i] = rE;
    }
  }

  setFarfield(rho: f64, u: f64, v: f64, w: f64, p: f64): void {
    let r: f64 = fmax(rho, FVM_MIN_DENSITY);
    let pr: f64 = fmax(p, FVM_MIN_PRESSURE);
    this.farfieldCons[0] = r;
    this.farfieldCons[1] = r * u;
    this.farfieldCons[2] = r * v;
    this.farfieldCons[3] = r * w;
    this.farfieldCons[4] = pr / (this.gamma - 1.0) + 0.5 * r * (u * u + v * v + w * w);
    this.hasFarfield = true;
  }

  setBoundaryKindByPlane(
    axis: i32,
    coordVal: f64,
    tol: f64,
    kind: UnstructuredBcKind
  ): i32 {
    let code: u8 = 0u8;
    switch (kind) {
      Farfield => { code = 0u8; },
      SlipWall => { code = 1u8; },
      Inlet => { code = 2u8; },
      Outlet => { code = 3u8; },
      NoSlipWall => { code = 4u8; }
    }
    let cnt: i32 = 0;
    for (let f: i32 = 0; f < this.numBoundaryFaces; f += 1) {
      let c: f64 = this.bndCx[f] if axis == 0 else (this.bndCy[f] if axis == 1 else this.bndCz[f]);
      if (fabs(c - coordVal) <= tol) {
        this.bndKind[f] = code;
        cnt += 1;
      }
    }
    return cnt;
  }

  computeResidual(statePtr: ptr<f64>, rhsOut: ptr<f64>): void {
    fvmComputeResidualKernel(this, statePtr, rhsOut);
  }

  computeMaxResidual(): f64 {
    return fvmComputeMaxResidualKernel(this);
  }

  computeCflTimestep(cfl: f64): f64 {
    return fvmComputeCflKernel(this, cfl if cfl > 0.0 else this.defaultCfl);
  }

  stepSspRk3(dtOverride: f64): f64 {
    let dt: f64 = dtOverride if dtOverride > 0.0 else fvmComputeCflKernel(this, this.defaultCfl);
    fvmStepSspRk3Kernel(this, dt);
    return dt;
  }

  computeWallForces(): WallForces3D {
    let fx: f64 = 0.0; let fy: f64 = 0.0; let fz: f64 = 0.0;
    let gm1: f64 = this.gamma - 1.0;
    for (let f: i32 = 0; f < this.numBoundaryFaces; f += 1) {
      let bc: i32 = this.bndKind[f] as i32;
      if (bc != 1 && bc != 4) continue;
      let iC: i32 = this.bndCell[f];
      let rho: f64 = fmax(this.rho[iC], FVM_MIN_DENSITY);
      let u: f64 = this.rhoU[iC] / rho; let v: f64 = this.rhoV[iC] / rho; let w: f64 = this.rhoW[iC] / rho;
      let p: f64 = fmax(gm1 * (this.rhoE[iC] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
      let pA: f64 = p * this.bndArea[f];
      fx += pA * this.bndNx[f]; fy += pA * this.bndNy[f]; fz += pA * this.bndNz[f];
    }
    return WallForces3D { fx: fx, fy: fy, fz: fz };
  }
}

@no_gc
export function fvmBuildTopologyKernel(
  mesh: ptr<TetMeshSoA>,
  fvm: ptr<UnstructuredFvmSolver>,
  htCap: i32,
  htK0: ptr<i32>, htK1: ptr<i32>, htK2: ptr<i32>, htSlot: ptr<i32>,
  pendCell: ptr<i32>, pendArea: ptr<f64>,
  pendNx: ptr<f64>, pendNy: ptr<f64>, pendNz: ptr<f64>,
  pendCx: ptr<f64>, pendCy: ptr<f64>, pendCz: ptr<f64>,
  pendMatched: ptr<u8>,
  gclBuf: ptr<f64>
): void {
  let ne: i32 = mesh.numElems;
  let stride: i32 = mesh.nodesPerElem;
  for (let i: i32 = 0; i < htCap; i += 1) htK0[i] = -1;
  for (let i: i32 = 0; i < ne * 3; i += 1) gclBuf[i] = 0.0;

  let mask: i32 = htCap - 1;
  let numPend: i32 = 0;
  let numInt: i32 = 0;

  for (let i: i32 = 0; i < ne; i += 1) {
    let b: i32 = i * stride;
    let n0: i32 = mesh.conn[b]; let n1: i32 = mesh.conn[b + 1];
    let n2: i32 = mesh.conn[b + 2]; let n3: i32 = mesh.conn[b + 3];
    let x0: f64 = mesh.x[n0]; let y0: f64 = mesh.y[n0]; let z0: f64 = mesh.z[n0];
    let x1: f64 = mesh.x[n1]; let y1: f64 = mesh.y[n1]; let z1: f64 = mesh.z[n1];
    let x2: f64 = mesh.x[n2]; let y2: f64 = mesh.y[n2]; let z2: f64 = mesh.z[n2];
    let x3: f64 = mesh.x[n3]; let y3: f64 = mesh.y[n3]; let z3: f64 = mesh.z[n3];

    let ax: f64 = x1 - x0; let ay: f64 = y1 - y0; let az: f64 = z1 - z0;
    let bx: f64 = x2 - x0; let by: f64 = y2 - y0; let bz: f64 = z2 - z0;
    let cx: f64 = x3 - x0; let cy: f64 = y3 - y0; let cz: f64 = z3 - z0;
    let vol: f64 = fabs(ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6.0;
    fvm.volumes[i] = vol if vol > 1.0e-18 else 1.0e-18;
    let cellCx: f64 = 0.25 * (x0 + x1 + x2 + x3);
    let cellCy: f64 = 0.25 * (y0 + y1 + y2 + y3);
    let cellCz: f64 = 0.25 * (z0 + z1 + z2 + z3);
    fvm.cx[i] = cellCx; fvm.cy[i] = cellCy; fvm.cz[i] = cellCz;

    for (let f: i32 = 0; f < 4; f += 1) {
      let va: i32 = n0; let vb: i32 = n1; let vc: i32 = n2;
      if (f == 1) { va = n0; vb = n1; vc = n3; }
      else if (f == 2) { va = n0; vb = n2; vc = n3; }
      else if (f == 3) { va = n1; vb = n2; vc = n3; }

      let s0: i32 = va; let s1: i32 = vb; let s2: i32 = vc;
      if (s0 > s1) { let t: i32 = s0; s0 = s1; s1 = t; }
      if (s1 > s2) { let t: i32 = s1; s1 = s2; s2 = t; }
      if (s0 > s1) { let t: i32 = s0; s0 = s1; s1 = t; }

      let slot: i32 = ((s0 * 73856093) ^ (s1 * 19349663) ^ (s2 * 83492791)) & mask;
      let foundPend: i32 = -1;
      while (htK0[slot] != -1) {
        if (htK0[slot] == s0 && htK1[slot] == s1 && htK2[slot] == s2) {
          foundPend = htSlot[slot];
          break;
        }
        slot = (slot + 1) & mask;
      }

      if (foundPend >= 0) {
        fvm.intLeft[numInt] = pendCell[foundPend];
        fvm.intRight[numInt] = i;
        let area: f64 = pendArea[foundPend];
        let unx: f64 = pendNx[foundPend]; let uny: f64 = pendNy[foundPend]; let unz: f64 = pendNz[foundPend];
        fvm.intArea[numInt] = area;
        fvm.intNx[numInt] = unx; fvm.intNy[numInt] = uny; fvm.intNz[numInt] = unz;
        fvm.intCx[numInt] = pendCx[foundPend]; fvm.intCy[numInt] = pendCy[foundPend]; fvm.intCz[numInt] = pendCz[foundPend];
        numInt += 1;
        gclBuf[i * 3 + 0] -= area * unx;
        gclBuf[i * 3 + 1] -= area * uny;
        gclBuf[i * 3 + 2] -= area * unz;
        pendMatched[foundPend] = 1u8;
      } else {
        let e1x: f64 = mesh.x[vb] - mesh.x[va]; let e1y: f64 = mesh.y[vb] - mesh.y[va]; let e1z: f64 = mesh.z[vb] - mesh.z[va];
        let e2x: f64 = mesh.x[vc] - mesh.x[va]; let e2y: f64 = mesh.y[vc] - mesh.y[va]; let e2z: f64 = mesh.z[vc] - mesh.z[va];
        let fnx: f64 = 0.5 * (e1y * e2z - e1z * e2y);
        let fny: f64 = 0.5 * (e1z * e2x - e1x * e2z);
        let fnz: f64 = 0.5 * (e1x * e2y - e1y * e2x);
        let area: f64 = fmax(1.0e-18, sqrtF64(fnx * fnx + fny * fny + fnz * fnz));
        let fcx: f64 = (mesh.x[va] + mesh.x[vb] + mesh.x[vc]) / 3.0;
        let fcy: f64 = (mesh.y[va] + mesh.y[vb] + mesh.y[vc]) / 3.0;
        let fcz: f64 = (mesh.z[va] + mesh.z[vb] + mesh.z[vc]) / 3.0;
        if (fnx * (fcx - cellCx) + fny * (fcy - cellCy) + fnz * (fcz - cellCz) < 0.0) {
          fnx = -fnx; fny = -fny; fnz = -fnz;
        }
        let invA: f64 = 1.0 / area;
        let unx: f64 = fnx * invA; let uny: f64 = fny * invA; let unz: f64 = fnz * invA;
        gclBuf[i * 3 + 0] += area * unx;
        gclBuf[i * 3 + 1] += area * uny;
        gclBuf[i * 3 + 2] += area * unz;

        let pid: i32 = numPend;
        pendCell[pid] = i; pendArea[pid] = area;
        pendNx[pid] = unx; pendNy[pid] = uny; pendNz[pid] = unz;
        pendCx[pid] = fcx; pendCy[pid] = fcy; pendCz[pid] = fcz;
        pendMatched[pid] = 0u8;
        htK0[slot] = s0; htK1[slot] = s1; htK2[slot] = s2; htSlot[slot] = pid;
        numPend += 1;
      }
    }
  }

  fvm.numInternalFaces = numInt;
  let numBnd: i32 = 0;
  for (let p: i32 = 0; p < numPend; p += 1) {
    if ((pendMatched[p] as i32) == 0) {
      fvm.bndCell[numBnd] = pendCell[p];
      fvm.bndArea[numBnd] = pendArea[p];
      fvm.bndNx[numBnd] = pendNx[p]; fvm.bndNy[numBnd] = pendNy[p]; fvm.bndNz[numBnd] = pendNz[p];
      fvm.bndCx[numBnd] = pendCx[p]; fvm.bndCy[numBnd] = pendCy[p]; fvm.bndCz[numBnd] = pendCz[p];
      fvm.bndKind[numBnd] = 0u8;
      numBnd += 1;
    }
  }
  fvm.numBoundaryFaces = numBnd;

  let maxErr: f64 = 0.0;
  for (let i: i32 = 0; i < ne; i += 1) {
    let gx: f64 = gclBuf[i * 3]; let gy: f64 = gclBuf[i * 3 + 1]; let gz: f64 = gclBuf[i * 3 + 2];
    let err: f64 = sqrtF64(gx * gx + gy * gy + gz * gz);
    if (err > maxErr) maxErr = err;
  }
  fvm.maxGclError = maxErr;
}

@no_gc
function fvmComputeGreenGaussGradientsKernel(fvm: ptr<UnstructuredFvmSolver>, state: ptr<f64>): void {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let rho: f64 = fmax(state[i], FVM_MIN_DENSITY);
    let u: f64 = state[n + i] / rho;
    let v: f64 = state[2 * n + i] / rho;
    let w: f64 = state[3 * n + i] / rho;
    let p: f64 = fmax(gm1 * (state[4 * n + i] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
    fvm.primBuf[i] = rho; fvm.primBuf[n + i] = u; fvm.primBuf[2 * n + i] = v; fvm.primBuf[3 * n + i] = w; fvm.primBuf[4 * n + i] = p;
    fvm.primMin[i] = rho; fvm.primMin[n + i] = u; fvm.primMin[2 * n + i] = v; fvm.primMin[3 * n + i] = w; fvm.primMin[4 * n + i] = p;
    fvm.primMax[i] = rho; fvm.primMax[n + i] = u; fvm.primMax[2 * n + i] = v; fvm.primMax[3 * n + i] = w; fvm.primMax[4 * n + i] = p;
  }
  for (let i: i32 = 0; i < 5 * n; i += 1) {
    fvm.gradX[i] = 0.0; fvm.gradY[i] = 0.0; fvm.gradZ[i] = 0.0; fvm.limiterPhi[i] = 1.0;
  }
  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let area: f64 = fvm.intArea[f];
    let sx: f64 = area * fvm.intNx[f]; let sy: f64 = area * fvm.intNy[f]; let sz: f64 = area * fvm.intNz[f];
    for (let m: i32 = 0; m < 5; m += 1) {
      let base: i32 = m * n;
      let qL: f64 = fvm.primBuf[base + iL]; let qR: f64 = fvm.primBuf[base + iR];
      let qF: f64 = 0.5 * (qL + qR);
      fvm.gradX[base + iL] += qF * sx; fvm.gradY[base + iL] += qF * sy; fvm.gradZ[base + iL] += qF * sz;
      fvm.gradX[base + iR] -= qF * sx; fvm.gradY[base + iR] -= qF * sy; fvm.gradZ[base + iR] -= qF * sz;
      if (qR < fvm.primMin[base + iL]) fvm.primMin[base + iL] = qR;
      if (qR > fvm.primMax[base + iL]) fvm.primMax[base + iL] = qR;
      if (qL < fvm.primMin[base + iR]) fvm.primMin[base + iR] = qL;
      if (qL > fvm.primMax[base + iR]) fvm.primMax[base + iR] = qL;
    }
  }
  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let iC: i32 = fvm.bndCell[f];
    let area: f64 = fvm.bndArea[f];
    let sx: f64 = area * fvm.bndNx[f]; let sy: f64 = area * fvm.bndNy[f]; let sz: f64 = area * fvm.bndNz[f];
    for (let m: i32 = 0; m < 5; m += 1) {
      let idx: i32 = m * n + iC;
      let qF: f64 = fvm.primBuf[idx];
      fvm.gradX[idx] += qF * sx; fvm.gradY[idx] += qF * sy; fvm.gradZ[idx] += qF * sz;
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    let invV: f64 = 1.0 / fvm.volumes[i];
    for (let m: i32 = 0; m < 5; m += 1) {
      let idx: i32 = m * n + i;
      fvm.gradX[idx] *= invV; fvm.gradY[idx] *= invV; fvm.gradZ[idx] *= invV;
    }
  }
  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let dxL: f64 = fvm.intCx[f] - fvm.cx[iL]; let dyL: f64 = fvm.intCy[f] - fvm.cy[iL]; let dzL: f64 = fvm.intCz[f] - fvm.cz[iL];
    let dxR: f64 = fvm.intCx[f] - fvm.cx[iR]; let dyR: f64 = fvm.intCy[f] - fvm.cy[iR]; let dzR: f64 = fvm.intCz[f] - fvm.cz[iR];
    for (let m: i32 = 0; m < 5; m += 1) {
      let base: i32 = m * n;
      let idxL: i32 = base + iL;
      let dqL: f64 = fvm.gradX[idxL] * dxL + fvm.gradY[idxL] * dyL + fvm.gradZ[idxL] * dzL;
      if (dqL > 1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMax[idxL] - fvm.primBuf[idxL]) / dqL));
        if (phi < fvm.limiterPhi[idxL]) fvm.limiterPhi[idxL] = phi;
      } else if (dqL < -1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMin[idxL] - fvm.primBuf[idxL]) / dqL));
        if (phi < fvm.limiterPhi[idxL]) fvm.limiterPhi[idxL] = phi;
      }
      let idxR: i32 = base + iR;
      let dqR: f64 = fvm.gradX[idxR] * dxR + fvm.gradY[idxR] * dyR + fvm.gradZ[idxR] * dzR;
      if (dqR > 1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMax[idxR] - fvm.primBuf[idxR]) / dqR));
        if (phi < fvm.limiterPhi[idxR]) fvm.limiterPhi[idxR] = phi;
      } else if (dqR < -1.0e-15) {
        let phi: f64 = fmin(1.0, fmax(0.0, (fvm.primMin[idxR] - fvm.primBuf[idxR]) / dqR));
        if (phi < fvm.limiterPhi[idxR]) fvm.limiterPhi[idxR] = phi;
      }
    }
  }
}

@no_gc
function fvmReconstructMuscl(
  fvm: ptr<UnstructuredFvmSolver>,
  state: ptr<f64>,
  cellIdx: i32,
  fcx: f64, fcy: f64, fcz: f64,
  invGm1: f64,
  out5: ptr<f64>
): void {
  let n: i32 = fvm.numCells;
  let dx: f64 = fcx - fvm.cx[cellIdx]; let dy: f64 = fcy - fvm.cy[cellIdx]; let dz: f64 = fcz - fvm.cz[cellIdx];
  let idx0: i32 = cellIdx;
  let idx1: i32 = n + cellIdx;
  let idx2: i32 = 2 * n + cellIdx;
  let idx3: i32 = 3 * n + cellIdx;
  let idx4: i32 = 4 * n + cellIdx;
  let rho: f64 = fvm.primBuf[idx0] + fvm.limiterPhi[idx0] * (fvm.gradX[idx0] * dx + fvm.gradY[idx0] * dy + fvm.gradZ[idx0] * dz);
  let u: f64 = fvm.primBuf[idx1] + fvm.limiterPhi[idx1] * (fvm.gradX[idx1] * dx + fvm.gradY[idx1] * dy + fvm.gradZ[idx1] * dz);
  let v: f64 = fvm.primBuf[idx2] + fvm.limiterPhi[idx2] * (fvm.gradX[idx2] * dx + fvm.gradY[idx2] * dy + fvm.gradZ[idx2] * dz);
  let w: f64 = fvm.primBuf[idx3] + fvm.limiterPhi[idx3] * (fvm.gradX[idx3] * dx + fvm.gradY[idx3] * dy + fvm.gradZ[idx3] * dz);
  let p: f64 = fvm.primBuf[idx4] + fvm.limiterPhi[idx4] * (fvm.gradX[idx4] * dx + fvm.gradY[idx4] * dy + fvm.gradZ[idx4] * dz);
  if (rho > FVM_MIN_DENSITY && p > FVM_MIN_PRESSURE) {
    out5[0] = rho; out5[1] = rho * u; out5[2] = rho * v; out5[3] = rho * w;
    out5[4] = p * invGm1 + 0.5 * rho * (u * u + v * v + w * w);
  } else {
    for (let m: i32 = 0; m < 5; m += 1) out5[m] = state[m * n + cellIdx];
  }
}

@no_gc
export function fvmComputeResidualKernel(fvm: ptr<UnstructuredFvmSolver>, state: ptr<f64>, rhsOut: ptr<f64>): void {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  let invGm1: f64 = 1.0 / gm1;
  let useMuscl: bool = fvm.reconstructionOrder == 2;
  if (useMuscl) fvmComputeGreenGaussGradientsKernel(fvm, state);

  let useHllc: bool = false;
  switch (fvm.fluxKind) {
    Hllc => { useHllc = true; },
    _ => { useHllc = false; }
  }

  for (let i: i32 = 0; i < 5 * n; i += 1) rhsOut[i] = 0.0;

  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let area: f64 = fvm.intArea[f];
    let nx: f64 = fvm.intNx[f]; let ny: f64 = fvm.intNy[f]; let nz: f64 = fvm.intNz[f];
    if (useMuscl) {
      fvmReconstructMuscl(fvm, state, iL, fvm.intCx[f], fvm.intCy[f], fvm.intCz[f], invGm1, fvm.uLBuf);
      fvmReconstructMuscl(fvm, state, iR, fvm.intCx[f], fvm.intCy[f], fvm.intCz[f], invGm1, fvm.uRBuf);
    } else {
      for (let m: i32 = 0; m < 5; m += 1) {
        fvm.uLBuf[m] = state[m * n + iL];
        fvm.uRBuf[m] = state[m * n + iR];
      }
    }
    if (useHllc) eulerHllcFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    else eulerRusanovFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    for (let m: i32 = 0; m < 5; m += 1) {
      let fluxA: f64 = fvm.fluxBuf[m] * area;
      rhsOut[m * n + iL] -= fluxA;
      rhsOut[m * n + iR] += fluxA;
    }
  }

  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let iC: i32 = fvm.bndCell[f];
    let area: f64 = fvm.bndArea[f];
    let nx: f64 = fvm.bndNx[f]; let ny: f64 = fvm.bndNy[f]; let nz: f64 = fvm.bndNz[f];
    let bc: i32 = fvm.bndKind[f] as i32;
    for (let m: i32 = 0; m < 5; m += 1) fvm.uLBuf[m] = state[m * n + iC];

    if (bc == 1) { // SlipWall
      let rqn: f64 = fvm.uLBuf[1] * nx + fvm.uLBuf[2] * ny + fvm.uLBuf[3] * nz;
      fvm.uRBuf[0] = fvm.uLBuf[0];
      fvm.uRBuf[1] = fvm.uLBuf[1] - 2.0 * rqn * nx;
      fvm.uRBuf[2] = fvm.uLBuf[2] - 2.0 * rqn * ny;
      fvm.uRBuf[3] = fvm.uLBuf[3] - 2.0 * rqn * nz;
      fvm.uRBuf[4] = fvm.uLBuf[4];
    } else if (bc == 4) { // NoSlipWall
      fvm.uRBuf[0] = fvm.uLBuf[0];
      fvm.uRBuf[1] = -fvm.uLBuf[1];
      fvm.uRBuf[2] = -fvm.uLBuf[2];
      fvm.uRBuf[3] = -fvm.uLBuf[3];
      fvm.uRBuf[4] = fvm.uLBuf[4];
    } else if (bc == 2 && (fvm.hasInlet || fvm.hasFarfield)) { // Inlet
      let src: ptr<f64> = fvm.inletCons if fvm.hasInlet else fvm.farfieldCons;
      for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = src[m];
    } else if (bc == 3 && fvm.hasOutletPressure) { // Outlet
      let rho: f64 = fmax(fvm.uLBuf[0], FVM_MIN_DENSITY);
      let u: f64 = fvm.uLBuf[1] / rho; let v: f64 = fvm.uLBuf[2] / rho; let w: f64 = fvm.uLBuf[3] / rho;
      let ke: f64 = 0.5 * rho * (u * u + v * v + w * w);
      let pInt: f64 = fmax(gm1 * (fvm.uLBuf[4] - ke), FVM_MIN_PRESSURE);
      let c: f64 = sqrtF64((fvm.gamma * pInt) / rho);
      let qn: f64 = u * nx + v * ny + w * nz;
      for (let m: i32 = 0; m < 4; m += 1) fvm.uRBuf[m] = fvm.uLBuf[m];
      fvm.uRBuf[4] = (fvm.outletPressure * invGm1 + ke) if qn < c else fvm.uLBuf[4];
    } else if (bc == 0 && fvm.hasFarfield) { // Farfield
      for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = fvm.farfieldCons[m];
    } else {
      for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = fvm.uLBuf[m];
    }

    if (useHllc) eulerHllcFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    else eulerRusanovFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
    for (let m: i32 = 0; m < 5; m += 1) rhsOut[m * n + iC] -= fvm.fluxBuf[m] * area;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    let invV: f64 = 1.0 / fvm.volumes[i];
    for (let m: i32 = 0; m < 5; m += 1) rhsOut[m * n + i] *= invV;
  }
}

@no_gc
export function fvmComputeMaxResidualKernel(fvm: ptr<UnstructuredFvmSolver>): f64 {
  fvmComputeResidualKernel(fvm, fvm.state, fvm.rhs);
  let maxRes: f64 = 0.0;
  let tot: i32 = 5 * fvm.numCells;
  for (let i: i32 = 0; i < tot; i += 1) {
    let a: f64 = fabs(fvm.rhs[i]);
    if (a > maxRes) maxRes = a;
  }
  return maxRes;
}

@no_gc
export function fvmComputeCflKernel(fvm: ptr<UnstructuredFvmSolver>, cfl: f64): f64 {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  for (let i: i32 = 0; i < n; i += 1) {
    fvm.spectralRadius[i] = 0.0;
    let rho: f64 = fmax(fvm.rho[i], FVM_MIN_DENSITY);
    let u: f64 = fvm.rhoU[i] / rho; let v: f64 = fvm.rhoV[i] / rho; let w: f64 = fvm.rhoW[i] / rho;
    let p: f64 = fmax(gm1 * (fvm.rhoE[i] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
    let c: f64 = sqrtF64((fvm.gamma * p) / rho);
    fvm.primBuf[i] = u; fvm.primBuf[n + i] = v; fvm.primBuf[2 * n + i] = w; fvm.primBuf[3 * n + i] = c;
  }
  for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
    let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
    let area: f64 = fvm.intArea[f];
    let nx: f64 = fvm.intNx[f]; let ny: f64 = fvm.intNy[f]; let nz: f64 = fvm.intNz[f];
    let qnL: f64 = fabs(fvm.primBuf[iL] * nx + fvm.primBuf[n + iL] * ny + fvm.primBuf[2 * n + iL] * nz);
    let qnR: f64 = fabs(fvm.primBuf[iR] * nx + fvm.primBuf[n + iR] * ny + fvm.primBuf[2 * n + iR] * nz);
    fvm.spectralRadius[iL] += (qnL + fvm.primBuf[3 * n + iL]) * area;
    fvm.spectralRadius[iR] += (qnR + fvm.primBuf[3 * n + iR]) * area;
  }
  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let iC: i32 = fvm.bndCell[f];
    let qn: f64 = fabs(fvm.primBuf[iC] * fvm.bndNx[f] + fvm.primBuf[n + iC] * fvm.bndNy[f] + fvm.primBuf[2 * n + iC] * fvm.bndNz[f]);
    fvm.spectralRadius[iC] += (qn + fvm.primBuf[3 * n + iC]) * fvm.bndArea[f];
  }
  let dtMin: f64 = 1.0e30;
  for (let i: i32 = 0; i < n; i += 1) {
    let dtCell: f64 = (cfl * fvm.volumes[i]) / fmax(fvm.spectralRadius[i], 1.0e-12);
    if (dtCell < dtMin) dtMin = dtCell;
  }
  return dtMin if isFiniteF64(dtMin) else 1.0e-6;
}

@no_gc
function fvmEnforcePositivityKernel(n: i32, gamma: f64, state: ptr<f64>): void {
  let invGm1: f64 = 1.0 / (gamma - 1.0);
  for (let i: i32 = 0; i < n; i += 1) {
    let rho: f64 = state[i];
    if (rho < FVM_MIN_DENSITY) { rho = FVM_MIN_DENSITY; state[i] = rho; }
    let ru: f64 = state[n + i]; let rv: f64 = state[2 * n + i]; let rw: f64 = state[3 * n + i];
    let minE: f64 = (0.5 * (ru * ru + rv * rv + rw * rw)) / rho + FVM_MIN_PRESSURE * invGm1;
    if (state[4 * n + i] < minE) state[4 * n + i] = minE;
  }
}

@no_gc
export function fvmStepSspRk3Kernel(fvm: ptr<UnstructuredFvmSolver>, dt: f64): void {
  let n: i32 = fvm.numCells;
  let len: i32 = 5 * n;
  for (let i: i32 = 0; i < len; i += 1) fvm.u0[i] = fvm.state[i];

  fvmComputeResidualKernel(fvm, fvm.u0, fvm.rhs);
  for (let i: i32 = 0; i < len; i += 1) fvm.u1[i] = fvm.u0[i] + dt * fvm.rhs[i];
  fvmEnforcePositivityKernel(n, fvm.gamma, fvm.u1);

  fvmComputeResidualKernel(fvm, fvm.u1, fvm.rhs);
  for (let i: i32 = 0; i < len; i += 1) fvm.state[i] = 0.75 * fvm.u0[i] + 0.25 * fvm.u1[i] + 0.25 * dt * fvm.rhs[i];
  fvmEnforcePositivityKernel(n, fvm.gamma, fvm.state);

  fvmComputeResidualKernel(fvm, fvm.state, fvm.rhs);
  for (let i: i32 = 0; i < len; i += 1) fvm.state[i] = (1.0 / 3.0) * fvm.u0[i] + (2.0 / 3.0) * fvm.state[i] + (2.0 / 3.0) * dt * fvm.rhs[i];
  fvmEnforcePositivityKernel(n, fvm.gamma, fvm.state);
}

@no_gc
export function fvmComputeWallForcesKernel(
  fvm: ptr<UnstructuredFvmSolver>,
  outFx: ptr<f64>, outFy: ptr<f64>, outFz: ptr<f64>
): void {
  let gm1: f64 = fvm.gamma - 1.0;
  let fx: f64 = 0.0; let fy: f64 = 0.0; let fz: f64 = 0.0;
  for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
    let bc: i32 = fvm.bndKind[f] as i32;
    if (bc != 1 && bc != 4) continue;
    let iC: i32 = fvm.bndCell[f];
    let rho: f64 = fmax(fvm.rho[iC], FVM_MIN_DENSITY);
    let u: f64 = fvm.rhoU[iC] / rho; let v: f64 = fvm.rhoV[iC] / rho; let w: f64 = fvm.rhoW[iC] / rho;
    let p: f64 = fmax(gm1 * (fvm.rhoE[iC] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
    let pA: f64 = p * fvm.bndArea[f];
    fx += pA * fvm.bndNx[f]; fy += pA * fvm.bndNy[f]; fz += pA * fvm.bndNz[f];
  }
  outFx[0] = fx; outFy[0] = fy; outFz[0] = fz;
}

// ============================================================================
// 5D. Non-Intrusive Least-Squares Shadowing (NilssAdjointSolver)
// ============================================================================

@no_gc
export function modifiedGramSchmidtQRKernel(
  n: i32,
  m: i32,
  colsNm: ptr<f64>, // column-major: m columns of length n
  outQNm: ptr<f64>, // column-major: m columns of length n
  outRMm: ptr<f64>  // row-major m x m
): void {
  for (let i: i32 = 0; i < m * m; i += 1) outRMm[i] = 0.0;
  for (let j: i32 = 0; j < m; j += 1) {
    let qj: ptr<f64> = ((outQNm as usize) + ((j * n * 8) as usize)) as ptr<f64>;
    let cj: ptr<f64> = ((colsNm as usize) + ((j * n * 8) as usize)) as ptr<f64>;
    for (let k: i32 = 0; k < n; k += 1) qj[k] = cj[k];

    // Two-pass Kahan-Parlett MGS
    for (let pass: i32 = 0; pass < 2; pass += 1) {
      for (let i: i32 = 0; i < j; i += 1) {
        let qi: ptr<f64> = ((outQNm as usize) + ((i * n * 8) as usize)) as ptr<f64>;
        let r: f64 = dotF64(n, qi, qj);
        outRMm[i * m + j] += r;
        for (let k: i32 = 0; k < n; k += 1) qj[k] -= r * qi[k];
      }
    }

    let rjj: f64 = sqrtF64(dotF64(n, qj, qj));
    outRMm[j * m + j] = rjj;
    if (rjj > 1.0e-15) {
      let inv: f64 = 1.0 / rjj;
      for (let k: i32 = 0; k < n; k += 1) qj[k] *= inv;
    } else if (j < n) {
      for (let k: i32 = 0; k < n; k += 1) qj[k] = 0.0;
      qj[j] = 1.0;
    }
  }
}

@no_gc
function nilssInvertMatrixKernel(m: i32, aMm: ptr<f64>, invOutMm: ptr<f64>, luWork: ptr<f64>, piv: ptr<i32>, rhs: ptr<f64>, sol: ptr<f64>): void {
  for (let i: i32 = 0; i < m * m; i += 1) { luWork[i] = aMm[i]; invOutMm[i] = 0.0; }
  if (!luFactorF64(m, luWork, piv)) return;
  for (let col: i32 = 0; col < m; col += 1) {
    for (let r: i32 = 0; r < m; r += 1) rhs[r] = 1.0 if r == col else 0.0;
    luSolveF64(m, luWork, piv, rhs, sol);
    for (let r: i32 = 0; r < m; r += 1) invOutMm[r * m + col] = sol[r];
  }
}

@no_gc
function nilssMatMulKernel(m: i32, a: ptr<f64>, b: ptr<f64>, c: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < m; k += 1) s += a[i * m + k] * b[k * m + j];
      c[i * m + j] = s;
    }
  }
}

@no_gc
function nilssMatMulTransBKernel(m: i32, a: ptr<f64>, b: ptr<f64>, c: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < m; k += 1) s += a[i * m + k] * b[j * m + k];
      c[i * m + j] = s;
    }
  }
}

@no_gc
function nilssMatVecKernel(m: i32, a: ptr<f64>, x: ptr<f64>, y: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let s: f64 = 0.0;
    for (let j: i32 = 0; j < m; j += 1) s += a[i * m + j] * x[j];
    y[i] = s;
  }
}

@no_gc
function nilssMatTransVecKernel(m: i32, a: ptr<f64>, x: ptr<f64>, y: ptr<f64>): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let s: f64 = 0.0;
    for (let j: i32 = 0; j < m; j += 1) s += a[j * m + i] * x[j];
    y[i] = s;
  }
}

@no_gc
export function solveBlockTridiagonalKernel(
  nBlocks: i32,
  m: i32,
  lBlocks: ptr<f64>, // nBlocks * m * m
  dBlocks: ptr<f64>, // nBlocks * m * m
  uBlocks: ptr<f64>, // nBlocks * m * m
  rhs: ptr<f64>,     // nBlocks * m
  outX: ptr<f64>,    // nBlocks * m
  uPrime: ptr<f64>,  // nBlocks * m * m
  yPrime: ptr<f64>,  // nBlocks * m
  workMat: ptr<f64>, // 4 * m * m
  piv: ptr<i32>,     // m
  workVec: ptr<f64>  // 4 * m
): void {
  if (nBlocks <= 0) return;
  let mm: i32 = m * m;
  let dInv: ptr<f64> = workMat;
  let luW: ptr<f64> = ((workMat as usize) + ((mm * 8) as usize)) as ptr<f64>;
  let dMod: ptr<f64> = ((workMat as usize) + ((2 * mm * 8) as usize)) as ptr<f64>;
  let tmpMat: ptr<f64> = ((workMat as usize) + ((3 * mm * 8) as usize)) as ptr<f64>;
  let rhsW: ptr<f64> = workVec;
  let solW: ptr<f64> = ((workVec as usize) + ((m * 8) as usize)) as ptr<f64>;
  let tmpVec: ptr<f64> = ((workVec as usize) + ((2 * m * 8) as usize)) as ptr<f64>;
  let rhsMod: ptr<f64> = ((workVec as usize) + ((3 * m * 8) as usize)) as ptr<f64>;

  nilssInvertMatrixKernel(m, dBlocks, dInv, luW, piv, rhsW, solW);
  if (nBlocks > 1) nilssMatMulKernel(m, dInv, uBlocks, uPrime);
  nilssMatVecKernel(m, dInv, rhs, yPrime);

  for (let i: i32 = 1; i < nBlocks; i += 1) {
    let di: ptr<f64> = ((dBlocks as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let li: ptr<f64> = ((lBlocks as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let ui: ptr<f64> = ((uBlocks as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let uPrev: ptr<f64> = ((uPrime as usize) + (((i - 1) * mm * 8) as usize)) as ptr<f64>;
    let uCur: ptr<f64> = ((uPrime as usize) + ((i * mm * 8) as usize)) as ptr<f64>;

    nilssMatMulKernel(m, li, uPrev, tmpMat);
    for (let k: i32 = 0; k < mm; k += 1) dMod[k] = di[k] - tmpMat[k];
    nilssInvertMatrixKernel(m, dMod, dInv, luW, piv, rhsW, solW);
    if (i < nBlocks - 1) nilssMatMulKernel(m, dInv, ui, uCur);

    let rCur: ptr<f64> = ((rhs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let yPrev: ptr<f64> = ((yPrime as usize) + (((i - 1) * m * 8) as usize)) as ptr<f64>;
    let yCur: ptr<f64> = ((yPrime as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    nilssMatVecKernel(m, li, yPrev, tmpVec);
    for (let k: i32 = 0; k < m; k += 1) rhsMod[k] = rCur[k] - tmpVec[k];
    nilssMatVecKernel(m, dInv, rhsMod, yCur);
  }

  let lastOff: i32 = (nBlocks - 1) * m;
  for (let k: i32 = 0; k < m; k += 1) outX[lastOff + k] = yPrime[lastOff + k];

  let i: i32 = nBlocks - 2;
  while (i >= 0) {
    let uCur: ptr<f64> = ((uPrime as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let xNext: ptr<f64> = ((outX as usize) + (((i + 1) * m * 8) as usize)) as ptr<f64>;
    let xCur: ptr<f64> = ((outX as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let yCur: ptr<f64> = ((yPrime as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    nilssMatVecKernel(m, uCur, xNext, tmpVec);
    for (let k: i32 = 0; k < m; k += 1) xCur[k] = yCur[k] - tmpVec[k];
    i -= 1;
  }
}

export struct NilssResult {
  sensitivity: f64;
  meanObjective: f64;
  maxWeightNorm: f64;
  continuityResidual: f64;
  totalTime: f64;
  lyapunovExponents: ptr<f64>;
  shadowingWeights: ptr<f64>; // K * M
}

export struct NilssAdjointSolver {
  stateDim: i32;
  numSegments: i32;
  stepsPerSegment: i32;
  dt: f64;
  numHomogeneous: i32;
  projectOrthogonalToFlow: bool;
  regularization: f64;
  rngState: u32;

  // Tangent workspace
  wCols: ptr<f64>;     // M * N
  wPerpCols: ptr<f64>; // M * N
  qNextCols: ptr<f64>; // M * N
  vStar: ptr<f64>;     // N
  vPerp: ptr<f64>;     // N

  // Per-segment SoA data
  cMats: ptr<f64>;     // K * M * M
  dVecs: ptr<f64>;     // K * M
  rMats: ptr<f64>;     // K * M * M
  bVecs: ptr<f64>;     // K * M
  gStar: ptr<f64>;     // K
  gW: ptr<f64>;        // K * M
  xiStar: ptr<f64>;    // K
  xiW: ptr<f64>;       // K * M
  jEnd: ptr<f64>;      // K
  jInt: ptr<f64>;      // K
  lyapLogSum: ptr<f64>;// M
  shadowA: ptr<f64>;   // K * M
  lyapOut: ptr<f64>;   // M
  statsOut4: ptr<f64>; // [sensitivity, meanJ, maxW, contRes]

  create(
    pool: ptr<ScratchPool>,
    stateDim: i32,
    numSegments: i32,
    stepsPerSegment: i32,
    dt: f64,
    numHomogeneous: i32,
    projectOrthogonalToFlow: bool,
    regularization: f64,
    seed: i32
  ): ptr<NilssAdjointSolver> {
    let n: i32 = stateDim if stateDim > 0 else 1;
    let kSeg: i32 = numSegments if numSegments > 0 else 1;
    let maxM: i32 = (n - 1 if n > 1 else 1) if projectOrthogonalToFlow else n;
    let m: i32 = maxM if numHomogeneous > maxM else (numHomogeneous if numHomogeneous > 0 else 1);

    let s: ptr<NilssAdjointSolver> = pool.allocBytes(sizeof(NilssAdjointSolver) as i32) as ptr<NilssAdjointSolver>;
    s.stateDim = n;
    s.numSegments = kSeg;
    s.stepsPerSegment = stepsPerSegment if stepsPerSegment > 0 else 1;
    s.dt = dt if dt > 0.0 else 1.0;
    s.numHomogeneous = m;
    s.projectOrthogonalToFlow = projectOrthogonalToFlow;
    s.regularization = regularization if regularization >= 0.0 else 1.0e-12;
    s.rngState = seed as u32;

    s.wCols = pool.allocF64(m * n);
    s.wPerpCols = pool.allocF64(m * n);
    s.qNextCols = pool.allocF64(m * n);
    s.vStar = pool.allocF64(n);
    s.vPerp = pool.allocF64(n);

    s.cMats = pool.allocF64(kSeg * m * m);
    s.dVecs = pool.allocF64(kSeg * m);
    s.rMats = pool.allocF64(kSeg * m * m);
    s.bVecs = pool.allocF64(kSeg * m);
    s.gStar = pool.allocF64(kSeg);
    s.gW = pool.allocF64(kSeg * m);
    s.xiStar = pool.allocF64(kSeg);
    s.xiW = pool.allocF64(kSeg * m);
    s.jEnd = pool.allocF64(kSeg);
    s.jInt = pool.allocF64(kSeg);
    s.lyapLogSum = pool.allocF64(m);
    s.shadowA = pool.allocF64(kSeg * m);
    s.lyapOut = pool.allocF64(m);
    s.statsOut4 = pool.allocF64(4);
    return s;
  }

  initBasis(pool: ptr<ScratchPool>, f0Ptr: ptr<f64>): void {
    with (pool.scope()) {
      let rTmp: ptr<f64> = pool.allocF64(this.numHomogeneous * this.numHomogeneous);
      nilssInitBasisKernel(this, f0Ptr, rTmp);
    }
  }

  recordStep(
    pool: ptr<ScratchPool>,
    segIdx: i32,
    stepIdx: i32,
    jVal: f64,
    dJds: f64,
    gradJState: ptr<f64>,
    flowDir: ptr<f64>
  ): void {
    with (pool.scope()) {
      let wTmp: ptr<f64> = pool.allocF64(this.numHomogeneous);
      nilssRecordStepKernel(this, segIdx, stepIdx, jVal, dJds, gradJState, flowDir, wTmp);
    }
  }

  advanceTangents(nextWCols: ptr<f64>, dvState: ptr<f64>, dvParam: ptr<f64>): void {
    nilssAdvanceTangentsKernel(this, nextWCols, dvState, dvParam);
  }

  finalize(pool: ptr<ScratchPool>): NilssResult {
    with (pool.scope()) {
      let k: i32 = this.numSegments;
      let m: i32 = this.numHomogeneous;
      let mm: i32 = m * m;
      let nLam: i32 = (k - 1) if k > 1 else 1;

      let cInv: ptr<f64> = pool.allocF64(k * mm);
      let cInvD: ptr<f64> = pool.allocF64(k * m);
      let blockL: ptr<f64> = pool.allocF64(nLam * mm);
      let blockD: ptr<f64> = pool.allocF64(nLam * mm);
      let blockU: ptr<f64> = pool.allocF64(nLam * mm);
      let blockRhs: ptr<f64> = pool.allocF64(nLam * m);
      let lam: ptr<f64> = pool.allocF64(nLam * m);
      let uPrime: ptr<f64> = pool.allocF64(nLam * mm);
      let yPrime: ptr<f64> = pool.allocF64(nLam * m);
      let workMat: ptr<f64> = pool.allocF64(4 * mm);
      let piv: ptr<i32> = pool.allocI32(m);
      let workVec: ptr<f64> = pool.allocF64(4 * m);

      let st: ptr<f64> = this.statsOut4;
      nilssFinalizeKernel(
        this, cInv, cInvD, blockL, blockD, blockU, blockRhs, lam,
        uPrime, yPrime, workMat, piv, workVec,
        st,
        ((st as usize) + (8usize)) as ptr<f64>,
        ((st as usize) + (16usize)) as ptr<f64>,
        ((st as usize) + (24usize)) as ptr<f64>
      );
    }

    return NilssResult {
      sensitivity: this.statsOut4[0],
      meanObjective: this.statsOut4[1],
      maxWeightNorm: this.statsOut4[2],
      continuityResidual: this.statsOut4[3],
      totalTime: (this.numSegments * this.stepsPerSegment as f64) * this.dt,
      lyapunovExponents: this.lyapOut,
      shadowingWeights: this.shadowA,
    };
  }
}

@no_gc
function nilssNextRand(s: ptr<NilssAdjointSolver>): f64 {
  let a: u32 = s.rngState + (0x6d2b79f5 as u32);
  s.rngState = a;
  let t: u32 = (a ^ (a >> (15u32))) * ((1u32) | a);
  t = (t + (t ^ (t >> (7u32))) * ((61u32) | t)) ^ t;
  let r: u32 = t ^ (t >> (14u32));
  return (r as f64) / 4294967296.0;
}

@no_gc
function nilssProjectOrthogonal(n: i32, v: ptr<f64>, dir: ptr<f64>, dirNormSq: f64, out: ptr<f64>): void {
  if (dirNormSq <= 1.0e-30) {
    for (let i: i32 = 0; i < n; i += 1) out[i] = v[i];
    return;
  }
  let alpha: f64 = dotF64(n, v, dir) / dirNormSq;
  for (let i: i32 = 0; i < n; i += 1) out[i] = v[i] - alpha * dir[i];
}

@no_gc
export function nilssInitBasisKernel(s: ptr<NilssAdjointSolver>, f0Ptr: ptr<f64>, rTmpMm: ptr<f64>): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  for (let col: i32 = 0; col < m; col += 1) {
    let off: i32 = col * n;
    for (let i: i32 = 0; i < n; i += 1) s.wPerpCols[off + i] = nilssNextRand(s) - 0.5;
    if (s.projectOrthogonalToFlow && (f0Ptr as usize) != 0) {
      let f0Sq: f64 = dotF64(n, f0Ptr, f0Ptr);
      let cPtr: ptr<f64> = ((s.wPerpCols as usize) + ((off * 8) as usize)) as ptr<f64>;
      nilssProjectOrthogonal(n, cPtr, f0Ptr, f0Sq, cPtr);
    }
  }
  modifiedGramSchmidtQRKernel(n, m, s.wPerpCols, s.wCols, rTmpMm);
  for (let i: i32 = 0; i < n; i += 1) s.vStar[i] = 0.0;
  for (let i: i32 = 0; i < s.numSegments * m * m; i += 1) s.cMats[i] = 0.0;
  for (let i: i32 = 0; i < s.numSegments * m; i += 1) { s.dVecs[i] = 0.0; s.gW[i] = 0.0; s.xiW[i] = 0.0; }
  for (let i: i32 = 0; i < s.numSegments; i += 1) { s.gStar[i] = 0.0; s.xiStar[i] = 0.0; s.jEnd[i] = 0.0; s.jInt[i] = 0.0; }
  for (let i: i32 = 0; i < m; i += 1) s.lyapLogSum[i] = 0.0;
}

@no_gc
export function nilssRecordStepKernel(
  s: ptr<NilssAdjointSolver>,
  segIdx: i32,
  stepIdx: i32,
  jVal: f64,
  dJds: f64,
  gradJState: ptr<f64>,
  flowDir: ptr<f64>,
  wTmpM: ptr<f64>
): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  let L: i32 = s.stepsPerSegment;
  let weight: f64 = (0.5 * s.dt) if (stepIdx == 0 || stepIdx == L) else s.dt;

  let hasFlow: bool = s.projectOrthogonalToFlow && (flowDir as usize) != 0;
  let fNormSq: f64 = dotF64(n, flowDir, flowDir) if hasFlow else 0.0;

  for (let p: i32 = 0; p < m; p += 1) {
    let wSrc: ptr<f64> = ((s.wCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
    let wDst: ptr<f64> = ((s.wPerpCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
    if (hasFlow) nilssProjectOrthogonal(n, wSrc, flowDir, fNormSq, wDst);
    else for (let k: i32 = 0; k < n; k += 1) wDst[k] = wSrc[k];
  }
  if (hasFlow) nilssProjectOrthogonal(n, s.vStar, flowDir, fNormSq, s.vPerp);
  else for (let k: i32 = 0; k < n; k += 1) s.vPerp[k] = s.vStar[k];

  let cOff: i32 = segIdx * m * m;
  let dOff: i32 = segIdx * m;
  for (let p: i32 = 0; p < m; p += 1) {
    let wp: ptr<f64> = ((s.wPerpCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
    for (let q: i32 = p; q < m; q += 1) {
      let wq: ptr<f64> = ((s.wPerpCols as usize) + ((q * n * 8) as usize)) as ptr<f64>;
      let val: f64 = dotF64(n, wp, wq) * weight;
      s.cMats[cOff + p * m + q] += val;
      if (p != q) s.cMats[cOff + q * m + p] += val;
    }
    s.dVecs[dOff + p] += dotF64(n, wp, s.vPerp) * weight;
  }

  s.jInt[segIdx] += jVal * weight;
  let dJduV: f64 = dotF64(n, gradJState, s.vStar) if (gradJState as usize) != 0 else 0.0;
  s.gStar[segIdx] += (dJduV + dJds) * weight;
  if ((gradJState as usize) != 0) {
    for (let p: i32 = 0; p < m; p += 1) {
      let wp: ptr<f64> = ((s.wCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
      s.gW[dOff + p] += dotF64(n, gradJState, wp) * weight;
    }
  }

  if (stepIdx == L) {
    s.jEnd[segIdx] = jVal;
    if (hasFlow && fNormSq > 1.0e-30) {
      s.xiStar[segIdx] = dotF64(n, s.vStar, flowDir) / fNormSq;
      for (let p: i32 = 0; p < m; p += 1) {
        let wp: ptr<f64> = ((s.wCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
        s.xiW[dOff + p] = dotF64(n, wp, flowDir) / fNormSq;
      }
    } else {
      s.xiStar[segIdx] = 0.0;
      for (let p: i32 = 0; p < m; p += 1) s.xiW[dOff + p] = 0.0;
    }

    let rSeg: ptr<f64> = ((s.rMats as usize) + ((cOff * 8) as usize)) as ptr<f64>;
    modifiedGramSchmidtQRKernel(n, m, s.wPerpCols, s.qNextCols, rSeg);
    for (let p: i32 = 0; p < m; p += 1) {
      let rpp: f64 = fabs(rSeg[p * m + p]);
      if (rpp > 1.0e-300) s.lyapLogSum[p] += logF64(rpp);
    }

    // Project v*_perp onto Q_{seg+1}: b_{seg+1} = Q^T v*_perp; v_{seg+1} = v*_perp - Q b_{seg+1}
    for (let k: i32 = 0; k < n; k += 1) s.vStar[k] = s.vPerp[k];
    for (let p: i32 = 0; p < m; p += 1) {
      let qp: ptr<f64> = ((s.qNextCols as usize) + ((p * n * 8) as usize)) as ptr<f64>;
      let bm: f64 = dotF64(n, qp, s.vPerp);
      s.bVecs[dOff + p] = bm;
      for (let k: i32 = 0; k < n; k += 1) s.vStar[k] -= bm * qp[k];
    }
    for (let k: i32 = 0; k < m * n; k += 1) s.wCols[k] = s.qNextCols[k];
    for (let p: i32 = 0; p < m; p += 1) s.cMats[cOff + p * m + p] += s.regularization;
  }
}

@no_gc
export function nilssAdvanceTangentsKernel(
  s: ptr<NilssAdjointSolver>,
  nextWCols: ptr<f64>,
  dvState: ptr<f64>,
  dvParam: ptr<f64>
): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  for (let k: i32 = 0; k < m * n; k += 1) s.wCols[k] = nextWCols[k];
  for (let i: i32 = 0; i < n; i += 1) s.vStar[i] = dvState[i] + dvParam[i];
}

@no_gc
export function nilssFinalizeKernel(
  s: ptr<NilssAdjointSolver>,
  cInv: ptr<f64>,
  cInvD: ptr<f64>,
  blockL: ptr<f64>,
  blockD: ptr<f64>,
  blockU: ptr<f64>,
  blockRhs: ptr<f64>,
  lam: ptr<f64>,
  uPrime: ptr<f64>,
  yPrime: ptr<f64>,
  workMat: ptr<f64>,
  piv: ptr<i32>,
  workVec: ptr<f64>,
  outSensitivity: ptr<f64>,
  outMeanObjective: ptr<f64>,
  outMaxWeightNorm: ptr<f64>,
  outContinuityResidual: ptr<f64>
): void {
  let kSeg: i32 = s.numSegments;
  let m: i32 = s.numHomogeneous;
  let mm: i32 = m * m;
  let luW: ptr<f64> = ((workMat as usize) + ((mm * 8) as usize)) as ptr<f64>;
  let tmpMat: ptr<f64> = ((workMat as usize) + ((2 * mm * 8) as usize)) as ptr<f64>;
  let tmpMat2: ptr<f64> = ((workMat as usize) + ((3 * mm * 8) as usize)) as ptr<f64>;
  let rhsW: ptr<f64> = workVec;
  let solW: ptr<f64> = ((workVec as usize) + ((m * 8) as usize)) as ptr<f64>;
  let tmpVec: ptr<f64> = ((workVec as usize) + ((2 * m * 8) as usize)) as ptr<f64>;
  let tmpVec2: ptr<f64> = ((workVec as usize) + ((3 * m * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < kSeg; i += 1) {
    let ci: ptr<f64> = ((s.cMats as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let ciInv: ptr<f64> = ((cInv as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let di: ptr<f64> = ((s.dVecs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let cid: ptr<f64> = ((cInvD as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    nilssInvertMatrixKernel(m, ci, ciInv, luW, piv, rhsW, solW);
    nilssMatVecKernel(m, ciInv, di, cid);
  }

  if (kSeg == 1) {
    for (let p: i32 = 0; p < m; p += 1) s.shadowA[p] = -cInvD[p];
  } else {
    let nLam: i32 = kSeg - 1;
    for (let i: i32 = 0; i < nLam * mm; i += 1) { blockL[i] = 0.0; blockU[i] = 0.0; }
    for (let i: i32 = 0; i < nLam; i += 1) {
      let r1: ptr<f64> = ((s.rMats as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
      let b1: ptr<f64> = ((s.bVecs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
      let ciInv: ptr<f64> = ((cInv as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
      let ci1Inv: ptr<f64> = ((cInv as usize) + (((i + 1) * mm * 8) as usize)) as ptr<f64>;

      nilssMatMulKernel(m, r1, ciInv, tmpMat);         // R_{i+1} C_i^{-1}
      nilssMatMulTransBKernel(m, tmpMat, r1, tmpMat2); // R_{i+1} C_i^{-1} R_{i+1}^T

      let bd: ptr<f64> = ((blockD as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
      for (let k: i32 = 0; k < mm; k += 1) bd[k] = tmpMat2[k] + ci1Inv[k];

      if (i > 0) {
        let bl: ptr<f64> = ((blockL as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
        for (let k: i32 = 0; k < mm; k += 1) bl[k] = -tmpMat[k];
      }
      if (i < nLam - 1) {
        let r2: ptr<f64> = ((s.rMats as usize) + (((i + 1) * mm * 8) as usize)) as ptr<f64>;
        let bu: ptr<f64> = ((blockU as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
        nilssMatMulTransBKernel(m, ci1Inv, r2, tmpMat2);
        for (let k: i32 = 0; k < mm; k += 1) bu[k] = -tmpMat2[k];
      }

      let cidi: ptr<f64> = ((cInvD as usize) + ((i * m * 8) as usize)) as ptr<f64>;
      let cidNext: ptr<f64> = ((cInvD as usize) + (((i + 1) * m * 8) as usize)) as ptr<f64>;
      nilssMatVecKernel(m, r1, cidi, tmpVec);
      let br: ptr<f64> = ((blockRhs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
      for (let p: i32 = 0; p < m; p += 1) br[p] = b1[p] - tmpVec[p] + cidNext[p];
    }

    solveBlockTridiagonalKernel(nLam, m, blockL, blockD, blockU, blockRhs, lam, uPrime, yPrime, workMat, piv, workVec);

    for (let j: i32 = 0; j < kSeg; j += 1) {
      let dj: ptr<f64> = ((s.dVecs as usize) + ((j * m * 8) as usize)) as ptr<f64>;
      for (let p: i32 = 0; p < m; p += 1) tmpVec[p] = dj[p];
      if (j > 0) {
        let lamPrev: ptr<f64> = ((lam as usize) + (((j - 1) * m * 8) as usize)) as ptr<f64>;
        for (let p: i32 = 0; p < m; p += 1) tmpVec[p] -= lamPrev[p];
      }
      if (j < kSeg - 1) {
        let rj: ptr<f64> = ((s.rMats as usize) + ((j * mm * 8) as usize)) as ptr<f64>;
        let lamCur: ptr<f64> = ((lam as usize) + ((j * m * 8) as usize)) as ptr<f64>;
        nilssMatTransVecKernel(m, rj, lamCur, tmpVec2);
        for (let p: i32 = 0; p < m; p += 1) tmpVec[p] += tmpVec2[p];
      }
      let cjInv: ptr<f64> = ((cInv as usize) + ((j * mm * 8) as usize)) as ptr<f64>;
      let aj: ptr<f64> = ((s.shadowA as usize) + ((j * m * 8) as usize)) as ptr<f64>;
      nilssMatVecKernel(m, cjInv, tmpVec, aj);
      for (let p: i32 = 0; p < m; p += 1) aj[p] = -aj[p];
    }
  }

  let contRes: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg - 1; i += 1) {
    let ri: ptr<f64> = ((s.rMats as usize) + ((i * mm * 8) as usize)) as ptr<f64>;
    let ai: ptr<f64> = ((s.shadowA as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let bi: ptr<f64> = ((s.bVecs as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let aNext: ptr<f64> = ((s.shadowA as usize) + (((i + 1) * m * 8) as usize)) as ptr<f64>;
    nilssMatVecKernel(m, ri, ai, tmpVec);
    let rSq: f64 = 0.0;
    for (let p: i32 = 0; p < m; p += 1) {
      let diff: f64 = tmpVec[p] + bi[p] - aNext[p];
      rSq += diff * diff;
    }
    let rn: f64 = sqrtF64(rSq);
    if (rn > contRes) contRes = rn;
  }

  let maxW: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg; i += 1) {
    let ai: ptr<f64> = ((s.shadowA as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let wn: f64 = sqrtF64(dotF64(m, ai, ai));
    if (wn > maxW) maxW = wn;
  }

  let totalTime: f64 = ((kSeg * s.stepsPerSegment) as f64) * s.dt;
  let totalJ: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg; i += 1) totalJ += s.jInt[i];
  let meanJ: f64 = totalJ / totalTime;

  let totalSens: f64 = 0.0;
  for (let i: i32 = 0; i < kSeg; i += 1) {
    let ai: ptr<f64> = ((s.shadowA as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let gwi: ptr<f64> = ((s.gW as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let xwi: ptr<f64> = ((s.xiW as usize) + ((i * m * 8) as usize)) as ptr<f64>;
    let segGrad: f64 = s.gStar[i] + dotF64(m, gwi, ai);
    let xi: f64 = (s.xiStar[i] + dotF64(m, xwi, ai)) if s.projectOrthogonalToFlow else 0.0;
    totalSens += segGrad + xi * (meanJ - s.jEnd[i]);
  }
  for (let p: i32 = 0; p < m; p += 1) s.lyapOut[p] = s.lyapLogSum[p] / totalTime;

  outSensitivity[0] = totalSens / totalTime;
  outMeanObjective[0] = meanJ;
  outMaxWeightNorm[0] = maxW;
  outContinuityResidual[0] = contRes;
}

