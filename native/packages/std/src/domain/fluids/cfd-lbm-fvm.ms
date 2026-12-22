// SPDX-License-Identifier: AGPL-3.0-or-later
// CFD Case Config Loader, LBM 3D Voxelizer & Bouzidi Wall Distances,
// Unstructured Body-Fitted Tet4 Compressible FVM (Rusanov/HLLC + MUSCL + SSP-RK3),
// and Non-Intrusive Least-Squares Shadowing (NILSS) Chaotic Adjoint Solver.
// Reuses `@modelscript/std/math/{stats,dense}` (`dotF64`, `matInv`).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { abs, ceil, floor, isFinite, log, max, min, sqrt } from "../../core/math";
import { matInv } from "../../math/dense";
import { dotF64 } from "../../math/stats";
import {
  FVM_MIN_DENSITY,
  FVM_MIN_PRESSURE,
  FluidsFluxKind,
  FluidsParsedF64,
  FluidsTetMeshSoA,
  LbmTurbulenceKind,
  UnstructuredBcKind,
  fluidsParseF64Bytes,
  fluidsSpanContainsUpper,
  fluidsSpanEqUpper,
  fluidsTrimSpanEnd,
  fluidsTrimSpanStart,
} from "./frac-ran-core";
import { RayAabbHit, intersectRayAabb } from "./ran-coverage";

// ============================================================================
// Local 3D Compressible Euler Numerical Fluxes (Rusanov & HLLC)
// ============================================================================

export function fluidsEulerRusanovFlux3D(
  uL5: f64*,
  uR5: f64*,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  out5: f64*
): void {
  let gm1: f64 = gamma - 1.0;
  unsafe {
    let rhoL: f64 = max(uL5[0], FVM_MIN_DENSITY);
    let uLx: f64 = uL5[1] / rhoL;
    let uLy: f64 = uL5[2] / rhoL;
    let uLz: f64 = uL5[3] / rhoL;
    let rEL: f64 = uL5[4];
    let pL: f64 = max(gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz)), FVM_MIN_PRESSURE);
    let cL: f64 = sqrt((gamma * pL) / rhoL);
    let qnL: f64 = uLx * nx + uLy * ny + uLz * nz;

    let rhoR: f64 = max(uR5[0], FVM_MIN_DENSITY);
    let uRx: f64 = uR5[1] / rhoR;
    let uRy: f64 = uR5[2] / rhoR;
    let uRz: f64 = uR5[3] / rhoR;
    let rER: f64 = uR5[4];
    let pR: f64 = max(gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz)), FVM_MIN_PRESSURE);
    let cR: f64 = sqrt((gamma * pR) / rhoR);
    let qnR: f64 = uRx * nx + uRy * ny + uRz * nz;

    let lamMax: f64 = max(abs(qnL) + cL, abs(qnR) + cR);
    let fL0: f64 = rhoL * qnL;
    let fL1: f64 = rhoL * uLx * qnL + pL * nx;
    let fL2: f64 = rhoL * uLy * qnL + pL * ny;
    let fL3: f64 = rhoL * uLz * qnL + pL * nz;
    let fL4: f64 = (rEL + pL) * qnL;

    let fR0: f64 = rhoR * qnR;
    let fR1: f64 = rhoR * uRx * qnR + pR * nx;
    let fR2: f64 = rhoR * uRy * qnR + pR * ny;
    let fR3: f64 = rhoR * uRz * qnR + pR * nz;
    let fR4: f64 = (rER + pR) * qnR;

    out5[0] = 0.5 * (fL0 + fR0) - 0.5 * lamMax * (uR5[0] - uL5[0]);
    out5[1] = 0.5 * (fL1 + fR1) - 0.5 * lamMax * (uR5[1] - uL5[1]);
    out5[2] = 0.5 * (fL2 + fR2) - 0.5 * lamMax * (uR5[2] - uL5[2]);
    out5[3] = 0.5 * (fL3 + fR3) - 0.5 * lamMax * (uR5[3] - uL5[3]);
    out5[4] = 0.5 * (fL4 + fR4) - 0.5 * lamMax * (rER - rEL);
  }
}

export function fluidsEulerHllcFlux3D(
  uL5: f64*,
  uR5: f64*,
  nx: f64,
  ny: f64,
  nz: f64,
  gamma: f64,
  out5: f64*
): void {
  let gm1: f64 = gamma - 1.0;
  unsafe {
    let rhoL: f64 = max(uL5[0], FVM_MIN_DENSITY);
    let uLx: f64 = uL5[1] / rhoL;
    let uLy: f64 = uL5[2] / rhoL;
    let uLz: f64 = uL5[3] / rhoL;
    let rEL: f64 = uL5[4];
    let pL: f64 = max(gm1 * (rEL - 0.5 * rhoL * (uLx * uLx + uLy * uLy + uLz * uLz)), FVM_MIN_PRESSURE);
    let cL: f64 = sqrt((gamma * pL) / rhoL);
    let qnL: f64 = uLx * nx + uLy * ny + uLz * nz;
    let hl: f64 = (rEL + pL) / rhoL;

    let rhoR: f64 = max(uR5[0], FVM_MIN_DENSITY);
    let uRx: f64 = uR5[1] / rhoR;
    let uRy: f64 = uR5[2] / rhoR;
    let uRz: f64 = uR5[3] / rhoR;
    let rER: f64 = uR5[4];
    let pR: f64 = max(gm1 * (rER - 0.5 * rhoR * (uRx * uRx + uRy * uRy + uRz * uRz)), FVM_MIN_PRESSURE);
    let cR: f64 = sqrt((gamma * pR) / rhoR);
    let qnR: f64 = uRx * nx + uRy * ny + uRz * nz;
    let hr: f64 = (rER + pR) / rhoR;

    let srL: f64 = sqrt(rhoL);
    let srR: f64 = sqrt(rhoR);
    let invSr: f64 = 1.0 / (srL + srR);
    let uT: f64 = (srL * uLx + srR * uRx) * invSr;
    let vT: f64 = (srL * uLy + srR * uRy) * invSr;
    let wT: f64 = (srL * uLz + srR * uRz) * invSr;
    let hT: f64 = (srL * hl + srR * hr) * invSr;
    let cT: f64 = sqrt(max(gm1 * (hT - 0.5 * (uT * uT + vT * vT + wT * wT)), 1.0e-12));
    let qnT: f64 = uT * nx + vT * ny + wT * nz;

    let sL: f64 = min(qnL - cL, qnT - cT);
    let sR: f64 = max(qnR + cR, qnT + cT);

    if (sL >= 0.0) {
      out5[0] = rhoL * qnL;
      out5[1] = rhoL * uLx * qnL + pL * nx;
      out5[2] = rhoL * uLy * qnL + pL * ny;
      out5[3] = rhoL * uLz * qnL + pL * nz;
      out5[4] = (rEL + pL) * qnL;
      return;
    }
    if (sR <= 0.0) {
      out5[0] = rhoR * qnR;
      out5[1] = rhoR * uRx * qnR + pR * nx;
      out5[2] = rhoR * uRy * qnR + pR * ny;
      out5[3] = rhoR * uRz * qnR + pR * nz;
      out5[4] = (rER + pR) * qnR;
      return;
    }

    let denom: f64 = rhoL * (sL - qnL) - rhoR * (sR - qnR);
    let sStar: f64 = ((pR - pL + rhoL * qnL * (sL - qnL) - rhoR * qnR * (sR - qnR)) / denom) if abs(denom) > 1.0e-30 else (0.5 * (qnL + qnR));

    if (sStar >= 0.0) {
      let fL0: f64 = rhoL * qnL;
      let fL1: f64 = rhoL * uLx * qnL + pL * nx;
      let fL2: f64 = rhoL * uLy * qnL + pL * ny;
      let fL3: f64 = rhoL * uLz * qnL + pL * nz;
      let fL4: f64 = (rEL + pL) * qnL;
      let dSL: f64 = sL - sStar;
      let dQnL: f64 = sL - qnL;
      let fac: f64 = ((rhoL * dQnL) / dSL) if abs(dSL) > 1.0e-30 else rhoL;
      let pTerm: f64 = (pL / (rhoL * dQnL)) if abs(dQnL) > 1.0e-30 else 0.0;
      out5[0] = fL0 + sL * (fac - rhoL);
      out5[1] = fL1 + sL * (fac * (uLx + (sStar - qnL) * nx) - rhoL * uLx);
      out5[2] = fL2 + sL * (fac * (uLy + (sStar - qnL) * ny) - rhoL * uLy);
      out5[3] = fL3 + sL * (fac * (uLz + (sStar - qnL) * nz) - rhoL * uLz);
      out5[4] = fL4 + sL * (fac * (rEL / rhoL + (sStar - qnL) * (sStar + pTerm)) - rEL);
    } else {
      let fR0: f64 = rhoR * qnR;
      let fR1: f64 = rhoR * uRx * qnR + pR * nx;
      let fR2: f64 = rhoR * uRy * qnR + pR * ny;
      let fR3: f64 = rhoR * uRz * qnR + pR * nz;
      let fR4: f64 = (rER + pR) * qnR;
      let dSR: f64 = sR - sStar;
      let dQnR: f64 = sR - qnR;
      let fac: f64 = ((rhoR * dQnR) / dSR) if abs(dSR) > 1.0e-30 else rhoR;
      let pTerm: f64 = (pR / (rhoR * dQnR)) if abs(dQnR) > 1.0e-30 else 0.0;
      out5[0] = fR0 + sR * (fac - rhoR);
      out5[1] = fR1 + sR * (fac * (uRx + (sStar - qnR) * nx) - rhoR * uRx);
      out5[2] = fR2 + sR * (fac * (uRy + (sStar - qnR) * ny) - rhoR * uRy);
      out5[3] = fR3 + sR * (fac * (uRz + (sStar - qnR) * nz) - rhoR * uRz);
      out5[4] = fR4 + sR * (fac * (rER / rhoR + (sStar - qnR) * (sStar + pTerm)) - rER);
    }
  }
}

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
}

export function cfdCaseConfigDefault(nx: i32, ny: i32, nz: i32, domainX: f64): CfdCaseConfig {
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
  let tau: f64 = max(0.505, min(1.5, tauRaw));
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
    targetRe: (speed * domX) / max(1.0e-12, nu),
    effectiveRe: (speed * domX) / max(1.0e-12, nuEff),
  };
}

export function cfdParseCfgKernel(buf: u8*, len: i32, domainX: f64, cfgIn: CfdCaseConfig): CfdCaseConfig {
  let cfg: CfdCaseConfig = cfgIn;
  let kDensity: u8* = "FREESTREAM_DENSITY" as u8*;
  let kVisc: u8* = "MU_CONSTANT" as u8*;
  let kVel: u8* = "FREESTREAM_VELOCITY" as u8*;
  let kMach: u8* = "MACH_NUMBER" as u8*;
  let kGamma: u8* = "GAMMA_VALUE" as u8*;
  let kCfl: u8* = "CFL_NUMBER" as u8*;
  let kTurb: u8* = "KIND_TURB_MODEL" as u8*;
  let kSolver: u8* = "SOLVER" as u8*;
  let kRans: u8* = "RANS" as u8*;
  let kSst: u8* = "SST" as u8*;
  let kLes: u8* = "LES" as u8*;
  let kSmag: u8* = "SMAGORINSKY" as u8*;

  let forceTurb: bool = false;
  let pos: i32 = 0;
  unsafe {
    while (pos < len) {
      let lineEnd: i32 = pos;
      while (lineEnd < len && (buf[lineEnd] as i32) != 10 && (buf[lineEnd] as i32) != 13) lineEnd += 1;
      let s: i32 = fluidsTrimSpanStart(buf, pos, lineEnd);
      let e: i32 = fluidsTrimSpanEnd(buf, s, lineEnd);
      if (e > s && (buf[s] as i32) != 37 && (buf[s] as i32) != 35) {
        let eq: i32 = s;
        while (eq < e && (buf[eq] as i32) != 61) eq += 1;
        if (eq < e) {
          let vStart: i32 = fluidsTrimSpanStart(buf, eq + 1, e);
          if (fluidsSpanEqUpper(buf, s, eq, kDensity, 18)) {
            let p: FluidsParsedF64 = fluidsParseF64Bytes(buf, vStart, e);
            if (p.ok && p.val > 0.0) cfg.density = p.val;
          } else if (fluidsSpanEqUpper(buf, s, eq, kVisc, 11)) {
            let p: FluidsParsedF64 = fluidsParseF64Bytes(buf, vStart, e);
            if (p.ok && p.val > 0.0) cfg.viscosity = p.val;
          } else if (fluidsSpanEqUpper(buf, s, eq, kMach, 11)) {
            let p: FluidsParsedF64 = fluidsParseF64Bytes(buf, vStart, e);
            if (p.ok) cfg.machNumber = p.val;
          } else if (fluidsSpanEqUpper(buf, s, eq, kGamma, 11)) {
            let p: FluidsParsedF64 = fluidsParseF64Bytes(buf, vStart, e);
            if (p.ok && p.val > 1.0) cfg.gamma = p.val;
          } else if (fluidsSpanEqUpper(buf, s, eq, kCfl, 10)) {
            let p: FluidsParsedF64 = fluidsParseF64Bytes(buf, vStart, e);
            if (p.ok && p.val > 0.0) cfg.cfl = p.val;
          } else if (fluidsSpanEqUpper(buf, s, eq, kVel, 19)) {
            let p0: i32 = vStart;
            while (p0 < e && (buf[p0] as i32) != 40) p0 += 1;
            let p1: i32 = (p0 + 1) if p0 < e else vStart;
            let c1: i32 = p1;
            while (c1 < e && (buf[c1] as i32) != 44) c1 += 1;
            let c2: i32 = c1 + 1;
            while (c2 < e && (buf[c2] as i32) != 44) c2 += 1;
            let pux: FluidsParsedF64 = fluidsParseF64Bytes(buf, p1, c1);
            if (pux.ok) cfg.uInX = pux.val;
            if (c1 < e) {
              let puy: FluidsParsedF64 = fluidsParseF64Bytes(buf, c1 + 1, c2);
              if (puy.ok) cfg.uInY = puy.val;
            }
            if (c2 < e) {
              let pEnd: i32 = c2 + 1;
              while (pEnd < e && (buf[pEnd] as i32) != 41) pEnd += 1;
              let puz: FluidsParsedF64 = fluidsParseF64Bytes(buf, c2 + 1, pEnd);
              if (puz.ok) cfg.uInZ = puz.val;
            }
          } else if (fluidsSpanEqUpper(buf, s, eq, kTurb, 15) || fluidsSpanEqUpper(buf, s, eq, kSolver, 6)) {
            if (
              fluidsSpanContainsUpper(buf, vStart, e, kRans, 4) ||
              fluidsSpanContainsUpper(buf, vStart, e, kSst, 3) ||
              fluidsSpanContainsUpper(buf, vStart, e, kLes, 3) ||
              fluidsSpanContainsUpper(buf, vStart, e, kSmag, 11)
            ) {
              forceTurb = true;
            }
          }
        }
      }
      pos = lineEnd + 1;
      if (pos < len && (buf[lineEnd] as i32) == 13 && (buf[pos] as i32) == 10) pos += 1;
    }
  }

  let speed: f64 = sqrt(cfg.uInX * cfg.uInX + cfg.uInY * cfg.uInY + cfg.uInZ * cfg.uInZ);
  if (speed < 1.0e-12) speed = 10.0;
  let dx: f64 = domainX / (cfg.nx as f64);
  let dt: f64 = (0.08 * dx) / speed;
  let nu: f64 = cfg.viscosity / cfg.density;
  let nuLb: f64 = nu * (dt / (dx * dx));
  let tauRaw: f64 = 3.0 * nuLb + 0.5;
  let tau: f64 = max(0.505, min(1.5, tauRaw));
  let nuEff: f64 = ((tau - 0.5) / 3.0) * ((dx * dx) / dt);
  cfg.dx = dx;
  cfg.dt = dt;
  cfg.tau = tau;
  cfg.tauClamped = tau != tauRaw;
  cfg.targetRe = (speed * domainX) / max(1.0e-12, nu);
  cfg.effectiveRe = (speed * domainX) / max(1.0e-12, nuEff);
  if (forceTurb || tauRaw < 0.505) {
    cfg.turbulenceModel = LbmTurbulenceKind.SmagorinskyLes;
    cfg.smagorinskyConstant = 0.15;
  } else {
    cfg.turbulenceModel = LbmTurbulenceKind.Laminar;
    cfg.smagorinskyConstant = 0.0;
  }
  return cfg;
}

export function cfdParseCfg(buf: u8*, len: i32, nx: i32, ny: i32, nz: i32, domainX: f64): CfdCaseConfig {
  let domX: f64 = domainX if domainX > 0.0 else 0.5;
  let cfg: CfdCaseConfig = cfdCaseConfigDefault(nx, ny, nz, domX);
  return cfdParseCfgKernel(buf, len, domX, cfg);
}

// ============================================================================
// 5B. LBM 3D Voxelizer & Bouzidi Wall Distances (LbmVoxelizer)
// ============================================================================

export class LbmVoxelizer {
  nx: i32;
  ny: i32;
  nz: i32;
  dx: f64;
  totalCells: i32;
  grid: u8*;
  maxBoxes: i32;
  numBoxes: i32;
  bMinX: f64*;
  bMinY: f64*;
  bMinZ: f64*;
  bMaxX: f64*;
  bMaxY: f64*;
  bMaxZ: f64*;
  maxCyls: i32;
  numCyls: i32;
  cCx: f64*;
  cCy: f64*;
  cCz: f64*;
  cRad: f64*;
  cLen: f64*;
  cAxis: i32*;
  maxTris: i32;
  numTris: i32;
  triVerts9: f64*;
}

export function lbmVoxelizerNew(
  cfg: CfdCaseConfig,
  maxBoxes: i32,
  maxCyls: i32,
  maxTris: i32
): LbmVoxelizer {
  let mb: i32 = maxBoxes if maxBoxes > 0 else 1;
  let mc: i32 = maxCyls if maxCyls > 0 else 1;
  let mt: i32 = maxTris if maxTris > 0 else 1;
  let mbF: usize = (mb as usize) * 8usize;
  let mcF: usize = (mc as usize) * 8usize;
  unsafe {
    let v: LbmVoxelizer = alloc(sizeof(LbmVoxelizer)) as LbmVoxelizer;
    v.nx = cfg.nx;
    v.ny = cfg.ny;
    v.nz = cfg.nz;
    v.dx = cfg.dx;
    v.totalCells = cfg.nx * cfg.ny * cfg.nz;
    v.grid = alloc(v.totalCells as usize) as u8*;
    v.maxBoxes = mb; v.numBoxes = 0;
    v.bMinX = alloc(mbF) as f64*; v.bMinY = alloc(mbF) as f64*; v.bMinZ = alloc(mbF) as f64*;
    v.bMaxX = alloc(mbF) as f64*; v.bMaxY = alloc(mbF) as f64*; v.bMaxZ = alloc(mbF) as f64*;
    v.maxCyls = mc; v.numCyls = 0;
    v.cCx = alloc(mcF) as f64*; v.cCy = alloc(mcF) as f64*; v.cCz = alloc(mcF) as f64*;
    v.cRad = alloc(mcF) as f64*; v.cLen = alloc(mcF) as f64*;
    v.cAxis = alloc((mc as usize) * 4usize) as i32*;
    v.maxTris = mt; v.numTris = 0;
    v.triVerts9 = alloc(((mt * 9) as usize) * 8usize) as f64*;
    return v;
  }
}

export function lbmAddBox(
  v: LbmVoxelizer,
  minX: f64, minY: f64, minZ: f64,
  maxX: f64, maxY: f64, maxZ: f64
): void {
  if (v.numBoxes >= v.maxBoxes) return;
  let i: i32 = v.numBoxes;
  unsafe {
    v.bMinX[i] = minX; v.bMinY[i] = minY; v.bMinZ[i] = minZ;
    v.bMaxX[i] = maxX; v.bMaxY[i] = maxY; v.bMaxZ[i] = maxZ;
  }
  v.numBoxes = i + 1;
}

export function lbmAddCylinder(
  v: LbmVoxelizer,
  cx: f64, cy: f64, cz: f64,
  radius: f64, length: f64, axis: i32
): void {
  if (v.numCyls >= v.maxCyls) return;
  let i: i32 = v.numCyls;
  unsafe {
    v.cCx[i] = cx; v.cCy[i] = cy; v.cCz[i] = cz;
    v.cRad[i] = radius; v.cLen[i] = length; v.cAxis[i] = axis;
  }
  v.numCyls = i + 1;
}

export function lbmAddTriangleLattice(
  v: LbmVoxelizer,
  x0: f64, y0: f64, z0: f64,
  x1: f64, y1: f64, z1: f64,
  x2: f64, y2: f64, z2: f64
): void {
  if (v.numTris >= v.maxTris) return;
  let b: i32 = v.numTris * 9;
  unsafe {
    v.triVerts9[b + 0] = x0; v.triVerts9[b + 1] = y0; v.triVerts9[b + 2] = z0;
    v.triVerts9[b + 3] = x1; v.triVerts9[b + 4] = y1; v.triVerts9[b + 5] = z1;
    v.triVerts9[b + 6] = x2; v.triVerts9[b + 7] = y2; v.triVerts9[b + 8] = z2;
  }
  v.numTris += 1;
}

function d3q19Cx(q: i32): i32 {
  if (q == 1 || q == 7 || q == 9 || q == 11 || q == 13) return 1;
  if (q == 2 || q == 8 || q == 10 || q == 12 || q == 14) return -1;
  return 0;
}

function d3q19Cy(q: i32): i32 {
  if (q == 3 || q == 7 || q == 10 || q == 15 || q == 17) return 1;
  if (q == 4 || q == 8 || q == 9 || q == 16 || q == 18) return -1;
  return 0;
}

function d3q19Cz(q: i32): i32 {
  if (q == 5 || q == 11 || q == 14 || q == 15 || q == 18) return 1;
  if (q == 6 || q == 12 || q == 13 || q == 16 || q == 17) return -1;
  return 0;
}

export function rayTriIntersectKernel(
  triVerts9: f64*,
  triIdx: i32,
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  maxT: f64
): f64 {
  let base: i32 = triIdx * 9;
  unsafe {
    let v0x: f64 = triVerts9[base + 0]; let v0y: f64 = triVerts9[base + 1]; let v0z: f64 = triVerts9[base + 2];
    let e1x: f64 = triVerts9[base + 3] - v0x; let e1y: f64 = triVerts9[base + 4] - v0y; let e1z: f64 = triVerts9[base + 5] - v0z;
    let e2x: f64 = triVerts9[base + 6] - v0x; let e2y: f64 = triVerts9[base + 7] - v0y; let e2z: f64 = triVerts9[base + 8] - v0z;

    let px: f64 = dy * e2z - dz * e2y;
    let py: f64 = dz * e2x - dx * e2z;
    let pz: f64 = dx * e2y - dy * e2x;
    let det: f64 = e1x * px + e1y * py + e1z * pz;
    if (abs(det) < 1.0e-12) return -1.0;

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
  }
  return -1.0;
}

function countTriRayHits(v: LbmVoxelizer, ox: f64, oy: f64, oz: f64, dx: f64, dy: f64, dz: f64): i32 {
  let hits: i32 = 0;
  for (let t: i32 = 0; t < v.numTris; t += 1) {
    if (rayTriIntersectKernel(v.triVerts9, t, ox, oy, oz, dx, dy, dz, 1.0e30) > 0.0) hits += 1;
  }
  return hits;
}

export function lbmVoxelizeKernel(
  v: LbmVoxelizer,
  wallYMin: bool, wallYMax: bool, wallZMin: bool, wallZMax: bool
): void {
  let nx: i32 = v.nx; let ny: i32 = v.ny; let nz: i32 = v.nz;
  let nxy: i32 = nx * ny;
  unsafe {
    for (let z: i32 = 0; z < nz; z += 1) {
      for (let y: i32 = 0; y < ny; y += 1) {
        for (let x: i32 = 0; x < nx; x += 1) {
          let idx: i32 = x + y * nx + z * nxy;
          if (x == 0) {
            v.grid[idx] = 3 as u8;
          } else if (x == nx - 1) {
            v.grid[idx] = 4 as u8;
          } else if ((y == 0 && wallYMin) || (y == ny - 1 && wallYMax) || (z == 0 && wallZMin) || (z == nz - 1 && wallZMax)) {
            v.grid[idx] = 2 as u8;
          } else {
            v.grid[idx] = 0 as u8;
          }
        }
      }
    }

    let nxf: f64 = nx as f64; let nyf: f64 = ny as f64; let nzf: f64 = nz as f64;
    for (let b: i32 = 0; b < v.numBoxes; b += 1) {
      let x0: i32 = floor(v.bMinX[b] * nxf) as i32; if (x0 < 1) x0 = 1;
      let x1: i32 = ceil(v.bMaxX[b] * nxf) as i32; if (x1 > nx - 2) x1 = nx - 2;
      let y0: i32 = floor(v.bMinY[b] * nyf) as i32; if (y0 < 1) y0 = 1;
      let y1: i32 = ceil(v.bMaxY[b] * nyf) as i32; if (y1 > ny - 2) y1 = ny - 2;
      let z0: i32 = floor(v.bMinZ[b] * nzf) as i32; if (z0 < 1) z0 = 1;
      let z1: i32 = ceil(v.bMaxZ[b] * nzf) as i32; if (z1 > nz - 2) z1 = nz - 2;
      for (let z: i32 = z0; z <= z1; z += 1) {
        for (let y: i32 = y0; y <= y1; y += 1) {
          for (let x: i32 = x0; x <= x1; x += 1) {
            v.grid[x + y * nx + z * nxy] = 1 as u8;
          }
        }
      }
    }

    for (let c: i32 = 0; c < v.numCyls; c += 1) {
      let cx: f64 = v.cCx[c] * nxf; let cy: f64 = v.cCy[c] * nyf; let cz: f64 = v.cCz[c] * nzf;
      let ax: i32 = v.cAxis[c];
      let minSpan: f64 = min(nyf, nzf) if ax == 0 else (min(nxf, nzf) if ax == 1 else min(nxf, nyf));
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
              if ((xf - cx) * (xf - cx) + (yf - cy) * (yf - cy) <= rSq && abs(zf - cz) <= halfLen) inCyl = true;
            } else if (ax == 0) {
              if ((yf - cy) * (yf - cy) + (zf - cz) * (zf - cz) <= rSq && abs(xf - cx) <= halfLen) inCyl = true;
            } else {
              if ((xf - cx) * (xf - cx) + (zf - cz) * (zf - cz) <= rSq && abs(yf - cy) <= halfLen) inCyl = true;
            }
            if (inCyl) v.grid[x + y * nx + z * nxy] = 1 as u8;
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
      let x0: i32 = floor(tMinX) as i32; if (x0 < 1) x0 = 1;
      let x1: i32 = ceil(tMaxX) as i32; if (x1 > nx - 2) x1 = nx - 2;
      let y0: i32 = floor(tMinY) as i32; if (y0 < 1) y0 = 1;
      let y1: i32 = ceil(tMaxY) as i32; if (y1 > ny - 2) y1 = ny - 2;
      let z0: i32 = floor(tMinZ) as i32; if (z0 < 1) z0 = 1;
      let z1: i32 = ceil(tMaxZ) as i32; if (z1 > nz - 2) z1 = nz - 2;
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
            if (votes >= 2) v.grid[x + y * nx + z * nxy] = 1 as u8;
          }
        }
      }
    }
  }
}

export function lbmComputeWallDistancesKernel(v: LbmVoxelizer, outDeltaWall: f32*): void {
  let tot: i32 = v.totalCells;
  let nx: i32 = v.nx; let ny: i32 = v.ny; let nz: i32 = v.nz;
  let nxy: i32 = nx * ny;
  let nxf: f64 = nx as f64; let nyf: f64 = ny as f64; let nzf: f64 = nz as f64;
  unsafe {
    for (let i: i32 = 0; i < tot * 19; i += 1) outDeltaWall[i] = 0.5 as f32;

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
              let minSpan: f64 = min(nyf, nzf) if ax == 0 else (min(nxf, nzf) if ax == 1 else min(nxf, nyf));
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
                  let sHit: f64 = (-bQuad - sqrt(disc)) / (2.0 * aQuad);
                  if (sHit > 0.0 && sHit <= 1.0 && abs(p0z + sHit * d0z) <= halfLen + 1.0e-6 && sHit < bestS) {
                    bestS = sHit;
                  }
                }
              }
              if (d0z != 0.0) {
                let sNeg: f64 = (-halfLen - p0z) / d0z;
                if (sNeg > 0.0 && sNeg <= 1.0) {
                  let rx: f64 = p0x + sNeg * d0x; let ry: f64 = p0y + sNeg * d0y;
                  if (rx * rx + ry * ry <= rad * rad + 1.0e-6 && sNeg < bestS) bestS = sNeg;
                }
                let sPos: f64 = (halfLen - p0z) / d0z;
                if (sPos > 0.0 && sPos <= 1.0) {
                  let rx: f64 = p0x + sPos * d0x; let ry: f64 = p0y + sPos * d0y;
                  if (rx * rx + ry * ry <= rad * rad + 1.0e-6 && sPos < bestS) bestS = sPos;
                }
              }
            }

            for (let t: i32 = 0; t < v.numTris; t += 1) {
              let sHit: f64 = rayTriIntersectKernel(v.triVerts9, t, xf, yf, zf, dfx, dfy, dfz, min(1.0, bestS));
              if (sHit > 0.0 && sHit <= 1.0 && sHit < bestS) bestS = sHit;
            }

            if (bestS <= 1.0) {
              outDeltaWall[q * tot + idx] = max(0.05, min(0.95, bestS)) as f32;
            }
          }
        }
      }
    }
  }
}

export function lbmComputeWallDistances(v: LbmVoxelizer): f32* {
  unsafe {
    let out: f32* = alloc(((v.totalCells * 19) as usize) * 4usize) as f32*;
    lbmComputeWallDistancesKernel(v, out);
    return out;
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

export class UnstructuredFvmSolver {
  numCells: i32;
  gamma: f64;
  fluxKind: FluidsFluxKind;
  reconstructionOrder: i32;
  defaultCfl: f64;
  maxGclError: f64;
  volumes: f64*;
  cx: f64*;
  cy: f64*;
  cz: f64*;
  state: f64*;
  rho: f64*;
  rhoU: f64*;
  rhoV: f64*;
  rhoW: f64*;
  rhoE: f64*;
  u0: f64*;
  u1: f64*;
  rhs: f64*;
  spectralRadius: f64*;
  primBuf: f64*;
  gradX: f64*;
  gradY: f64*;
  gradZ: f64*;
  primMin: f64*;
  primMax: f64*;
  limiterPhi: f64*;
  numInternalFaces: i32;
  intLeft: i32*;
  intRight: i32*;
  intArea: f64*;
  intNx: f64*;
  intNy: f64*;
  intNz: f64*;
  intCx: f64*;
  intCy: f64*;
  intCz: f64*;
  numBoundaryFaces: i32;
  bndCell: i32*;
  bndArea: f64*;
  bndNx: f64*;
  bndNy: f64*;
  bndNz: f64*;
  bndCx: f64*;
  bndCy: f64*;
  bndCz: f64*;
  bndKind: u8*;
  uLBuf: f64*;
  uRBuf: f64*;
  fluxBuf: f64*;
  hasFarfield: bool;
  farfieldCons: f64*;
  hasInlet: bool;
  inletCons: f64*;
  hasOutletPressure: bool;
  outletPressure: f64;
}

export function fvmBuildTopologyKernel(
  mesh: FluidsTetMeshSoA,
  fvm: UnstructuredFvmSolver,
  htCap: i32,
  htK0: i32*, htK1: i32*, htK2: i32*, htSlot: i32*,
  pendCell: i32*, pendArea: f64*,
  pendNx: f64*, pendNy: f64*, pendNz: f64*,
  pendCx: f64*, pendCy: f64*, pendCz: f64*,
  pendMatched: u8*,
  gclBuf: f64*
): void {
  let ne: i32 = mesh.numElems;
  let stride: i32 = mesh.nodesPerElem;
  let mask: i32 = htCap - 1;
  let numPend: i32 = 0;
  let numInt: i32 = 0;

  unsafe {
    for (let i: i32 = 0; i < htCap; i += 1) htK0[i] = -1;
    for (let i: i32 = 0; i < ne * 3; i += 1) gclBuf[i] = 0.0;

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
      let vol: f64 = abs(ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6.0;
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
          pendMatched[foundPend] = 1 as u8;
        } else {
          let e1x: f64 = mesh.x[vb] - mesh.x[va]; let e1y: f64 = mesh.y[vb] - mesh.y[va]; let e1z: f64 = mesh.z[vb] - mesh.z[va];
          let e2x: f64 = mesh.x[vc] - mesh.x[va]; let e2y: f64 = mesh.y[vc] - mesh.y[va]; let e2z: f64 = mesh.z[vc] - mesh.z[va];
          let fnx: f64 = 0.5 * (e1y * e2z - e1z * e2y);
          let fny: f64 = 0.5 * (e1z * e2x - e1x * e2z);
          let fnz: f64 = 0.5 * (e1x * e2y - e1y * e2x);
          let area: f64 = max(1.0e-18, sqrt(fnx * fnx + fny * fny + fnz * fnz));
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
          pendMatched[pid] = 0 as u8;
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
        fvm.bndKind[numBnd] = 0 as u8;
        numBnd += 1;
      }
    }
    fvm.numBoundaryFaces = numBnd;

    let maxErr: f64 = 0.0;
    for (let i: i32 = 0; i < ne; i += 1) {
      let gx: f64 = gclBuf[i * 3]; let gy: f64 = gclBuf[i * 3 + 1]; let gz: f64 = gclBuf[i * 3 + 2];
      let err: f64 = sqrt(gx * gx + gy * gy + gz * gz);
      if (err > maxErr) maxErr = err;
    }
    fvm.maxGclError = maxErr;
  }
}

@alloc(ManualScratch)
export function unstructuredFvmNew(
  mesh: FluidsTetMeshSoA,
  gamma: f64,
  fluxKind: FluidsFluxKind,
  reconstructionOrder: i32,
  cfl: f64
): UnstructuredFvmSolver {
  let ne: i32 = mesh.numElems if mesh.numElems > 0 else 1;
  let maxFaces: i32 = ne * 4;
  let neF: usize = (ne as usize) * 8usize;
  let ne5F: usize = ((5 * ne) as usize) * 8usize;
  let mfF: usize = (maxFaces as usize) * 8usize;
  let mfI: usize = (maxFaces as usize) * 4usize;

  unsafe {
    let fvm: UnstructuredFvmSolver = alloc(sizeof(UnstructuredFvmSolver)) as UnstructuredFvmSolver;
    fvm.numCells = ne;
    fvm.gamma = gamma if gamma > 1.0 else 1.4;
    fvm.fluxKind = fluxKind;
    fvm.reconstructionOrder = 2 if reconstructionOrder == 2 else 1;
    fvm.defaultCfl = cfl if cfl > 0.0 else 0.45;
    fvm.maxGclError = 0.0;

    fvm.volumes = alloc(neF) as f64*;
    fvm.cx = alloc(neF) as f64*; fvm.cy = alloc(neF) as f64*; fvm.cz = alloc(neF) as f64*;

    fvm.state = alloc(ne5F) as f64*;
    let baseAddr: usize = fvm.state as usize;
    fvm.rho = fvm.state;
    fvm.rhoU = (baseAddr + neF) as f64*;
    fvm.rhoV = (baseAddr + neF * 2usize) as f64*;
    fvm.rhoW = (baseAddr + neF * 3usize) as f64*;
    fvm.rhoE = (baseAddr + neF * 4usize) as f64*;

    fvm.u0 = alloc(ne5F) as f64*;
    fvm.u1 = alloc(ne5F) as f64*;
    fvm.rhs = alloc(ne5F) as f64*;
    fvm.spectralRadius = alloc(neF) as f64*;
    fvm.primBuf = alloc(ne5F) as f64*;
    fvm.gradX = alloc(ne5F) as f64*; fvm.gradY = alloc(ne5F) as f64*; fvm.gradZ = alloc(ne5F) as f64*;
    fvm.primMin = alloc(ne5F) as f64*; fvm.primMax = alloc(ne5F) as f64*; fvm.limiterPhi = alloc(ne5F) as f64*;

    fvm.intLeft = alloc(mfI) as i32*; fvm.intRight = alloc(mfI) as i32*;
    fvm.intArea = alloc(mfF) as f64*;
    fvm.intNx = alloc(mfF) as f64*; fvm.intNy = alloc(mfF) as f64*; fvm.intNz = alloc(mfF) as f64*;
    fvm.intCx = alloc(mfF) as f64*; fvm.intCy = alloc(mfF) as f64*; fvm.intCz = alloc(mfF) as f64*;

    fvm.bndCell = alloc(mfI) as i32*;
    fvm.bndArea = alloc(mfF) as f64*;
    fvm.bndNx = alloc(mfF) as f64*; fvm.bndNy = alloc(mfF) as f64*; fvm.bndNz = alloc(mfF) as f64*;
    fvm.bndCx = alloc(mfF) as f64*; fvm.bndCy = alloc(mfF) as f64*; fvm.bndCz = alloc(mfF) as f64*;
    fvm.bndKind = alloc(maxFaces as usize) as u8*;

    fvm.uLBuf = alloc(40usize) as f64*;
    fvm.uRBuf = alloc(40usize) as f64*;
    fvm.fluxBuf = alloc(40usize) as f64*;
    fvm.hasFarfield = false;
    fvm.farfieldCons = alloc(40usize) as f64*;
    fvm.hasInlet = false;
    fvm.inletCons = alloc(40usize) as f64*;
    fvm.hasOutletPressure = false;
    fvm.outletPressure = 101325.0;

    let saved: usize = scratchMark();
    let htCap: i32 = 16;
    while (htCap < maxFaces * 4) htCap = htCap * 2;
    let htI: usize = (htCap as usize) * 4usize;
    let htK0: i32* = scratchAlloc(htI) as i32*;
    let htK1: i32* = scratchAlloc(htI) as i32*;
    let htK2: i32* = scratchAlloc(htI) as i32*;
    let htSlot: i32* = scratchAlloc(htI) as i32*;
    let pendCell: i32* = scratchAlloc(mfI) as i32*;
    let pendArea: f64* = scratchAlloc(mfF) as f64*;
    let pendNx: f64* = scratchAlloc(mfF) as f64*;
    let pendNy: f64* = scratchAlloc(mfF) as f64*;
    let pendNz: f64* = scratchAlloc(mfF) as f64*;
    let pendCx: f64* = scratchAlloc(mfF) as f64*;
    let pendCy: f64* = scratchAlloc(mfF) as f64*;
    let pendCz: f64* = scratchAlloc(mfF) as f64*;
    let pendMatched: u8* = scratchAlloc(maxFaces as usize) as u8*;
    let gclBuf: f64* = scratchAlloc(((ne * 3) as usize) * 8usize) as f64*;
    fvmBuildTopologyKernel(
      mesh, fvm, htCap, htK0, htK1, htK2, htSlot,
      pendCell, pendArea, pendNx, pendNy, pendNz, pendCx, pendCy, pendCz, pendMatched, gclBuf
    );
    scratchReset(saved);
    return fvm;
  }
}

export function fvmFillUniform(fvm: UnstructuredFvmSolver, rho: f64, u: f64, v: f64, w: f64, p: f64): void {
  let r: f64 = max(rho, FVM_MIN_DENSITY);
  let pr: f64 = max(p, FVM_MIN_PRESSURE);
  let rE: f64 = pr / (fvm.gamma - 1.0) + 0.5 * r * (u * u + v * v + w * w);
  let n: i32 = fvm.numCells;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      fvm.rho[i] = r;
      fvm.rhoU[i] = r * u;
      fvm.rhoV[i] = r * v;
      fvm.rhoW[i] = r * w;
      fvm.rhoE[i] = rE;
    }
  }
}

export function fvmSetFarfield(fvm: UnstructuredFvmSolver, rho: f64, u: f64, v: f64, w: f64, p: f64): void {
  let r: f64 = max(rho, FVM_MIN_DENSITY);
  let pr: f64 = max(p, FVM_MIN_PRESSURE);
  unsafe {
    fvm.farfieldCons[0] = r;
    fvm.farfieldCons[1] = r * u;
    fvm.farfieldCons[2] = r * v;
    fvm.farfieldCons[3] = r * w;
    fvm.farfieldCons[4] = pr / (fvm.gamma - 1.0) + 0.5 * r * (u * u + v * v + w * w);
  }
  fvm.hasFarfield = true;
}

export function fvmSetBoundaryKindByPlane(
  fvm: UnstructuredFvmSolver,
  axis: i32,
  coordVal: f64,
  tol: f64,
  kind: UnstructuredBcKind
): i32 {
  let code: u8 = (kind as i32) as u8;
  let cnt: i32 = 0;
  unsafe {
    for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
      let c: f64 = fvm.bndCx[f] if axis == 0 else (fvm.bndCy[f] if axis == 1 else fvm.bndCz[f]);
      if (abs(c - coordVal) <= tol) {
        fvm.bndKind[f] = code;
        cnt += 1;
      }
    }
  }
  return cnt;
}

function fvmComputeGreenGaussGradientsKernel(fvm: UnstructuredFvmSolver, state: f64*): void {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let rho: f64 = max(state[i], FVM_MIN_DENSITY);
      let u: f64 = state[n + i] / rho;
      let v: f64 = state[2 * n + i] / rho;
      let w: f64 = state[3 * n + i] / rho;
      let p: f64 = max(gm1 * (state[4 * n + i] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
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
          let phi: f64 = min(1.0, max(0.0, (fvm.primMax[idxL] - fvm.primBuf[idxL]) / dqL));
          if (phi < fvm.limiterPhi[idxL]) fvm.limiterPhi[idxL] = phi;
        } else if (dqL < -1.0e-15) {
          let phi: f64 = min(1.0, max(0.0, (fvm.primMin[idxL] - fvm.primBuf[idxL]) / dqL));
          if (phi < fvm.limiterPhi[idxL]) fvm.limiterPhi[idxL] = phi;
        }
        let idxR: i32 = base + iR;
        let dqR: f64 = fvm.gradX[idxR] * dxR + fvm.gradY[idxR] * dyR + fvm.gradZ[idxR] * dzR;
        if (dqR > 1.0e-15) {
          let phi: f64 = min(1.0, max(0.0, (fvm.primMax[idxR] - fvm.primBuf[idxR]) / dqR));
          if (phi < fvm.limiterPhi[idxR]) fvm.limiterPhi[idxR] = phi;
        } else if (dqR < -1.0e-15) {
          let phi: f64 = min(1.0, max(0.0, (fvm.primMin[idxR] - fvm.primBuf[idxR]) / dqR));
          if (phi < fvm.limiterPhi[idxR]) fvm.limiterPhi[idxR] = phi;
        }
      }
    }
  }
}

function fvmReconstructMuscl(
  fvm: UnstructuredFvmSolver,
  state: f64*,
  cellIdx: i32,
  fcx: f64, fcy: f64, fcz: f64,
  invGm1: f64,
  out5: f64*
): void {
  let n: i32 = fvm.numCells;
  unsafe {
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
}

export function fvmComputeResidualKernel(fvm: UnstructuredFvmSolver, state: f64*, rhsOut: f64*): void {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  let invGm1: f64 = 1.0 / gm1;
  let useMuscl: bool = fvm.reconstructionOrder == 2;
  if (useMuscl) fvmComputeGreenGaussGradientsKernel(fvm, state);
  let useHllc: bool = (fvm.fluxKind as i32) == (FluidsFluxKind.Hllc as i32);

  unsafe {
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
      if (useHllc) {
        fluidsEulerHllcFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
      } else {
        fluidsEulerRusanovFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
      }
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

      if (bc == 1) {
        let rqn: f64 = fvm.uLBuf[1] * nx + fvm.uLBuf[2] * ny + fvm.uLBuf[3] * nz;
        fvm.uRBuf[0] = fvm.uLBuf[0];
        fvm.uRBuf[1] = fvm.uLBuf[1] - 2.0 * rqn * nx;
        fvm.uRBuf[2] = fvm.uLBuf[2] - 2.0 * rqn * ny;
        fvm.uRBuf[3] = fvm.uLBuf[3] - 2.0 * rqn * nz;
        fvm.uRBuf[4] = fvm.uLBuf[4];
      } else if (bc == 4) {
        fvm.uRBuf[0] = fvm.uLBuf[0];
        fvm.uRBuf[1] = -fvm.uLBuf[1];
        fvm.uRBuf[2] = -fvm.uLBuf[2];
        fvm.uRBuf[3] = -fvm.uLBuf[3];
        fvm.uRBuf[4] = fvm.uLBuf[4];
      } else if (bc == 2 && (fvm.hasInlet || fvm.hasFarfield)) {
        let src: f64* = fvm.inletCons if fvm.hasInlet else fvm.farfieldCons;
        for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = src[m];
      } else if (bc == 3 && fvm.hasOutletPressure) {
        let rho: f64 = max(fvm.uLBuf[0], FVM_MIN_DENSITY);
        let u: f64 = fvm.uLBuf[1] / rho; let v: f64 = fvm.uLBuf[2] / rho; let w: f64 = fvm.uLBuf[3] / rho;
        let ke: f64 = 0.5 * rho * (u * u + v * v + w * w);
        let pInt: f64 = max(gm1 * (fvm.uLBuf[4] - ke), FVM_MIN_PRESSURE);
        let c: f64 = sqrt((fvm.gamma * pInt) / rho);
        let qn: f64 = u * nx + v * ny + w * nz;
        for (let m: i32 = 0; m < 4; m += 1) fvm.uRBuf[m] = fvm.uLBuf[m];
        fvm.uRBuf[4] = (fvm.outletPressure * invGm1 + ke) if qn < c else fvm.uLBuf[4];
      } else if (bc == 0 && fvm.hasFarfield) {
        for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = fvm.farfieldCons[m];
      } else {
        for (let m: i32 = 0; m < 5; m += 1) fvm.uRBuf[m] = fvm.uLBuf[m];
      }

      if (useHllc) {
        fluidsEulerHllcFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
      } else {
        fluidsEulerRusanovFlux3D(fvm.uLBuf, fvm.uRBuf, nx, ny, nz, fvm.gamma, fvm.fluxBuf);
      }
      for (let m: i32 = 0; m < 5; m += 1) rhsOut[m * n + iC] -= fvm.fluxBuf[m] * area;
    }

    for (let i: i32 = 0; i < n; i += 1) {
      let invV: f64 = 1.0 / fvm.volumes[i];
      for (let m: i32 = 0; m < 5; m += 1) rhsOut[m * n + i] *= invV;
    }
  }
}

export function fvmComputeMaxResidualKernel(fvm: UnstructuredFvmSolver): f64 {
  fvmComputeResidualKernel(fvm, fvm.state, fvm.rhs);
  let maxRes: f64 = 0.0;
  let tot: i32 = 5 * fvm.numCells;
  unsafe {
    for (let i: i32 = 0; i < tot; i += 1) {
      let a: f64 = abs(fvm.rhs[i]);
      if (a > maxRes) maxRes = a;
    }
  }
  return maxRes;
}

export function fvmComputeCflKernel(fvm: UnstructuredFvmSolver, cfl: f64): f64 {
  let n: i32 = fvm.numCells;
  let gm1: f64 = fvm.gamma - 1.0;
  let dtMin: f64 = 1.0e30;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      fvm.spectralRadius[i] = 0.0;
      let rho: f64 = max(fvm.rho[i], FVM_MIN_DENSITY);
      let u: f64 = fvm.rhoU[i] / rho; let v: f64 = fvm.rhoV[i] / rho; let w: f64 = fvm.rhoW[i] / rho;
      let p: f64 = max(gm1 * (fvm.rhoE[i] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
      let c: f64 = sqrt((fvm.gamma * p) / rho);
      fvm.primBuf[i] = u; fvm.primBuf[n + i] = v; fvm.primBuf[2 * n + i] = w; fvm.primBuf[3 * n + i] = c;
    }
    for (let f: i32 = 0; f < fvm.numInternalFaces; f += 1) {
      let iL: i32 = fvm.intLeft[f]; let iR: i32 = fvm.intRight[f];
      let area: f64 = fvm.intArea[f];
      let nx: f64 = fvm.intNx[f]; let ny: f64 = fvm.intNy[f]; let nz: f64 = fvm.intNz[f];
      let qnL: f64 = abs(fvm.primBuf[iL] * nx + fvm.primBuf[n + iL] * ny + fvm.primBuf[2 * n + iL] * nz);
      let qnR: f64 = abs(fvm.primBuf[iR] * nx + fvm.primBuf[n + iR] * ny + fvm.primBuf[2 * n + iR] * nz);
      fvm.spectralRadius[iL] += (qnL + fvm.primBuf[3 * n + iL]) * area;
      fvm.spectralRadius[iR] += (qnR + fvm.primBuf[3 * n + iR]) * area;
    }
    for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
      let iC: i32 = fvm.bndCell[f];
      let qn: f64 = abs(fvm.primBuf[iC] * fvm.bndNx[f] + fvm.primBuf[n + iC] * fvm.bndNy[f] + fvm.primBuf[2 * n + iC] * fvm.bndNz[f]);
      fvm.spectralRadius[iC] += (qn + fvm.primBuf[3 * n + iC]) * fvm.bndArea[f];
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let dtCell: f64 = (cfl * fvm.volumes[i]) / max(fvm.spectralRadius[i], 1.0e-12);
      if (dtCell < dtMin) dtMin = dtCell;
    }
  }
  return dtMin if isFinite(dtMin) else 1.0e-6;
}

function fvmEnforcePositivityKernel(n: i32, gamma: f64, state: f64*): void {
  let invGm1: f64 = 1.0 / (gamma - 1.0);
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let rho: f64 = state[i];
      if (rho < FVM_MIN_DENSITY) {
        rho = FVM_MIN_DENSITY;
        state[i] = rho;
      }
      let ru: f64 = state[n + i]; let rv: f64 = state[2 * n + i]; let rw: f64 = state[3 * n + i];
      let minE: f64 = (0.5 * (ru * ru + rv * rv + rw * rw)) / rho + FVM_MIN_PRESSURE * invGm1;
      if (state[4 * n + i] < minE) state[4 * n + i] = minE;
    }
  }
}

export function fvmStepSspRk3Kernel(fvm: UnstructuredFvmSolver, dt: f64): void {
  let n: i32 = fvm.numCells;
  let len: i32 = 5 * n;
  unsafe {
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
}

export function fvmStepSspRk3(fvm: UnstructuredFvmSolver, dtOverride: f64): f64 {
  let dt: f64 = dtOverride if dtOverride > 0.0 else fvmComputeCflKernel(fvm, fvm.defaultCfl);
  fvmStepSspRk3Kernel(fvm, dt);
  return dt;
}

export function fvmComputeWallForcesKernel(
  fvm: UnstructuredFvmSolver,
  outFx: f64*, outFy: f64*, outFz: f64*
): void {
  let gm1: f64 = fvm.gamma - 1.0;
  let fx: f64 = 0.0; let fy: f64 = 0.0; let fz: f64 = 0.0;
  unsafe {
    for (let f: i32 = 0; f < fvm.numBoundaryFaces; f += 1) {
      let bc: i32 = fvm.bndKind[f] as i32;
      if (bc != 1 && bc != 4) continue;
      let iC: i32 = fvm.bndCell[f];
      let rho: f64 = max(fvm.rho[iC], FVM_MIN_DENSITY);
      let u: f64 = fvm.rhoU[iC] / rho; let v: f64 = fvm.rhoV[iC] / rho; let w: f64 = fvm.rhoW[iC] / rho;
      let p: f64 = max(gm1 * (fvm.rhoE[iC] - 0.5 * rho * (u * u + v * v + w * w)), FVM_MIN_PRESSURE);
      let pA: f64 = p * fvm.bndArea[f];
      fx += pA * fvm.bndNx[f]; fy += pA * fvm.bndNy[f]; fz += pA * fvm.bndNz[f];
    }
    outFx[0] = fx; outFy[0] = fy; outFz[0] = fz;
  }
}

@alloc(ManualScratch)
export function fvmComputeWallForces(fvm: UnstructuredFvmSolver): WallForces3D {
  let fx: f64 = 0.0; let fy: f64 = 0.0; let fz: f64 = 0.0;
  let saved: usize = scratchMark();
  unsafe {
    let buf: f64* = scratchAlloc(24usize) as f64*;
    fvmComputeWallForcesKernel(
      fvm,
      buf,
      ((buf as usize) + 8usize) as f64*,
      ((buf as usize) + 16usize) as f64*
    );
    fx = buf[0]; fy = buf[1]; fz = buf[2];
  }
  scratchReset(saved);
  return WallForces3D { fx: fx, fy: fy, fz: fz };
}

// ============================================================================
// 5D. Non-Intrusive Least-Squares Shadowing (NilssAdjointSolver)
// ============================================================================

export function modifiedGramSchmidtQRKernel(
  n: i32,
  m: i32,
  colsNm: f64*,
  outQNm: f64*,
  outRMm: f64*
): void {
  let ni: isize = n as isize;
  unsafe {
    for (let i: i32 = 0; i < m * m; i += 1) outRMm[i] = 0.0;
    for (let j: i32 = 0; j < m; j += 1) {
      let qj: f64* = ((outQNm as usize) + ((j * n * 8) as usize)) as f64*;
      let cj: f64* = ((colsNm as usize) + ((j * n * 8) as usize)) as f64*;
      for (let k: i32 = 0; k < n; k += 1) qj[k] = cj[k];

      for (let pass: i32 = 0; pass < 2; pass += 1) {
        for (let i: i32 = 0; i < j; i += 1) {
          let qi: f64* = ((outQNm as usize) + ((i * n * 8) as usize)) as f64*;
          let r: f64 = dotF64(qi, qj, ni);
          outRMm[i * m + j] += r;
          for (let k: i32 = 0; k < n; k += 1) qj[k] -= r * qi[k];
        }
      }

      let rjj: f64 = sqrt(max(0.0, dotF64(qj, qj, ni)));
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
}

function nilssInvertMatrixKernel(m: i32, aMm: f64*, invOutMm: f64*, workMatInv: f64*): void {
  unsafe {
    if (!matInv(aMm, invOutMm, workMatInv, m as isize)) {
      for (let i: i32 = 0; i < m * m; i += 1) invOutMm[i] = 0.0;
    }
  }
}

function nilssMatMulKernel(m: i32, a: f64*, b: f64*, c: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < m; j += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < m; k += 1) s += a[i * m + k] * b[k * m + j];
        c[i * m + j] = s;
      }
    }
  }
}

function nilssMatMulTransBKernel(m: i32, a: f64*, b: f64*, c: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < m; j += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < m; k += 1) s += a[i * m + k] * b[j * m + k];
        c[i * m + j] = s;
      }
    }
  }
}

function nilssMatVecKernel(m: i32, a: f64*, x: f64*, y: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < m; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) s += a[i * m + j] * x[j];
      y[i] = s;
    }
  }
}

function nilssMatTransVecKernel(m: i32, a: f64*, x: f64*, y: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < m; i += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < m; j += 1) s += a[j * m + i] * x[j];
      y[i] = s;
    }
  }
}

export function solveBlockTridiagonalKernel(
  nBlocks: i32,
  m: i32,
  lBlocks: f64*,
  dBlocks: f64*,
  uBlocks: f64*,
  rhs: f64*,
  outX: f64*,
  uPrime: f64*,
  yPrime: f64*,
  workMat: f64*,
  workVec: f64*
): void {
  if (nBlocks <= 0) return;
  let mm: i32 = m * m;
  let mmB: usize = (mm * 8) as usize;
  let mB: usize = (m * 8) as usize;
  unsafe {
    let dInv: f64* = workMat;
    let invW: f64* = ((workMat as usize) + mmB) as f64*;
    let dMod: f64* = ((workMat as usize) + mmB * 3usize) as f64*;
    let tmpMat: f64* = ((workMat as usize) + mmB * 4usize) as f64*;
    let tmpVec: f64* = workVec;
    let rhsMod: f64* = ((workVec as usize) + mB) as f64*;

    nilssInvertMatrixKernel(m, dBlocks, dInv, invW);
    if (nBlocks > 1) nilssMatMulKernel(m, dInv, uBlocks, uPrime);
    nilssMatVecKernel(m, dInv, rhs, yPrime);

    for (let i: i32 = 1; i < nBlocks; i += 1) {
      let di: f64* = ((dBlocks as usize) + ((i * mm * 8) as usize)) as f64*;
      let li: f64* = ((lBlocks as usize) + ((i * mm * 8) as usize)) as f64*;
      let ui: f64* = ((uBlocks as usize) + ((i * mm * 8) as usize)) as f64*;
      let uPrev: f64* = ((uPrime as usize) + (((i - 1) * mm * 8) as usize)) as f64*;
      let uCur: f64* = ((uPrime as usize) + ((i * mm * 8) as usize)) as f64*;

      nilssMatMulKernel(m, li, uPrev, tmpMat);
      for (let k: i32 = 0; k < mm; k += 1) dMod[k] = di[k] - tmpMat[k];
      nilssInvertMatrixKernel(m, dMod, dInv, invW);
      if (i < nBlocks - 1) nilssMatMulKernel(m, dInv, ui, uCur);

      let rCur: f64* = ((rhs as usize) + ((i * m * 8) as usize)) as f64*;
      let yPrev: f64* = ((yPrime as usize) + (((i - 1) * m * 8) as usize)) as f64*;
      let yCur: f64* = ((yPrime as usize) + ((i * m * 8) as usize)) as f64*;
      nilssMatVecKernel(m, li, yPrev, tmpVec);
      for (let k: i32 = 0; k < m; k += 1) rhsMod[k] = rCur[k] - tmpVec[k];
      nilssMatVecKernel(m, dInv, rhsMod, yCur);
    }

    let lastOff: i32 = (nBlocks - 1) * m;
    for (let k: i32 = 0; k < m; k += 1) outX[lastOff + k] = yPrime[lastOff + k];

    let i: i32 = nBlocks - 2;
    while (i >= 0) {
      let uCur: f64* = ((uPrime as usize) + ((i * mm * 8) as usize)) as f64*;
      let xNext: f64* = ((outX as usize) + (((i + 1) * m * 8) as usize)) as f64*;
      let xCur: f64* = ((outX as usize) + ((i * m * 8) as usize)) as f64*;
      let yCur: f64* = ((yPrime as usize) + ((i * m * 8) as usize)) as f64*;
      nilssMatVecKernel(m, uCur, xNext, tmpVec);
      for (let k: i32 = 0; k < m; k += 1) xCur[k] = yCur[k] - tmpVec[k];
      i -= 1;
    }
  }
}

export struct NilssResult {
  sensitivity: f64;
  meanObjective: f64;
  maxWeightNorm: f64;
  continuityResidual: f64;
  totalTime: f64;
  lyapunovExponents: f64*;
  shadowingWeights: f64*;
}

export class NilssAdjointSolver {
  stateDim: i32;
  numSegments: i32;
  stepsPerSegment: i32;
  dt: f64;
  numHomogeneous: i32;
  projectOrthogonalToFlow: bool;
  regularization: f64;
  rngState: u32;
  wCols: f64*;
  wPerpCols: f64*;
  qNextCols: f64*;
  vStar: f64*;
  vPerp: f64*;
  cMats: f64*;
  dVecs: f64*;
  rMats: f64*;
  bVecs: f64*;
  gStar: f64*;
  gW: f64*;
  xiStar: f64*;
  xiW: f64*;
  jEnd: f64*;
  jInt: f64*;
  lyapLogSum: f64*;
  shadowA: f64*;
  lyapOut: f64*;
  statsOut4: f64*;
}

export function nilssAdjointNew(
  stateDim: i32,
  numSegments: i32,
  stepsPerSegment: i32,
  dt: f64,
  numHomogeneous: i32,
  projectOrthogonalToFlow: bool,
  regularization: f64,
  seed: i32
): NilssAdjointSolver {
  let n: i32 = stateDim if stateDim > 0 else 1;
  let kSeg: i32 = numSegments if numSegments > 0 else 1;
  let maxM: i32 = (n - 1 if n > 1 else 1) if projectOrthogonalToFlow else n;
  let m: i32 = maxM if numHomogeneous > maxM else (numHomogeneous if numHomogeneous > 0 else 1);
  let mnF: usize = ((m * n) as usize) * 8usize;
  let nF: usize = (n as usize) * 8usize;
  let kmmF: usize = ((kSeg * m * m) as usize) * 8usize;
  let kmF: usize = ((kSeg * m) as usize) * 8usize;
  let kF: usize = (kSeg as usize) * 8usize;
  let mF: usize = (m as usize) * 8usize;

  unsafe {
    let s: NilssAdjointSolver = alloc(sizeof(NilssAdjointSolver)) as NilssAdjointSolver;
    s.stateDim = n;
    s.numSegments = kSeg;
    s.stepsPerSegment = stepsPerSegment if stepsPerSegment > 0 else 1;
    s.dt = dt if dt > 0.0 else 1.0;
    s.numHomogeneous = m;
    s.projectOrthogonalToFlow = projectOrthogonalToFlow;
    s.regularization = regularization if regularization >= 0.0 else 1.0e-12;
    s.rngState = seed as u32;

    s.wCols = alloc(mnF) as f64*;
    s.wPerpCols = alloc(mnF) as f64*;
    s.qNextCols = alloc(mnF) as f64*;
    s.vStar = alloc(nF) as f64*;
    s.vPerp = alloc(nF) as f64*;

    s.cMats = alloc(kmmF) as f64*;
    s.dVecs = alloc(kmF) as f64*;
    s.rMats = alloc(kmmF) as f64*;
    s.bVecs = alloc(kmF) as f64*;
    s.gStar = alloc(kF) as f64*;
    s.gW = alloc(kmF) as f64*;
    s.xiStar = alloc(kF) as f64*;
    s.xiW = alloc(kmF) as f64*;
    s.jEnd = alloc(kF) as f64*;
    s.jInt = alloc(kF) as f64*;
    s.lyapLogSum = alloc(mF) as f64*;
    s.shadowA = alloc(kmF) as f64*;
    s.lyapOut = alloc(mF) as f64*;
    s.statsOut4 = alloc(32usize) as f64*;
    return s;
  }
}

function nilssNextRand(s: NilssAdjointSolver): f64 {
  let a: u32 = s.rngState + (0x6d2b79f5 as u32);
  s.rngState = a;
  let t: u32 = (a ^ (a >> (15 as u32))) * ((1 as u32) | a);
  t = (t + (t ^ (t >> (7 as u32))) * ((61 as u32) | t)) ^ t;
  let r: u32 = t ^ (t >> (14 as u32));
  return (r as f64) / 4294967296.0;
}

function nilssProjectOrthogonal(n: i32, v: f64*, dir: f64*, dirNormSq: f64, out: f64*): void {
  unsafe {
    if (dirNormSq <= 1.0e-30) {
      for (let i: i32 = 0; i < n; i += 1) out[i] = v[i];
      return;
    }
    let alpha: f64 = dotF64(v, dir, n as isize) / dirNormSq;
    for (let i: i32 = 0; i < n; i += 1) out[i] = v[i] - alpha * dir[i];
  }
}

export function nilssInitBasisKernel(s: NilssAdjointSolver, f0Ptr: f64*, rTmpMm: f64*): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  unsafe {
    for (let col: i32 = 0; col < m; col += 1) {
      let off: i32 = col * n;
      for (let i: i32 = 0; i < n; i += 1) s.wPerpCols[off + i] = nilssNextRand(s) - 0.5;
      if (s.projectOrthogonalToFlow && (f0Ptr as usize) != 0) {
        let f0Sq: f64 = dotF64(f0Ptr, f0Ptr, n as isize);
        let cPtr: f64* = ((s.wPerpCols as usize) + ((off * 8) as usize)) as f64*;
        nilssProjectOrthogonal(n, cPtr, f0Ptr, f0Sq, cPtr);
      }
    }
    modifiedGramSchmidtQRKernel(n, m, s.wPerpCols, s.wCols, rTmpMm);
    for (let i: i32 = 0; i < n; i += 1) s.vStar[i] = 0.0;
    for (let i: i32 = 0; i < s.numSegments * m * m; i += 1) s.cMats[i] = 0.0;
    for (let i: i32 = 0; i < s.numSegments * m; i += 1) {
      s.dVecs[i] = 0.0;
      s.gW[i] = 0.0;
      s.xiW[i] = 0.0;
    }
    for (let i: i32 = 0; i < s.numSegments; i += 1) {
      s.gStar[i] = 0.0;
      s.xiStar[i] = 0.0;
      s.jEnd[i] = 0.0;
      s.jInt[i] = 0.0;
    }
    for (let i: i32 = 0; i < m; i += 1) s.lyapLogSum[i] = 0.0;
  }
}

@alloc(ManualScratch)
export function nilssInitBasis(s: NilssAdjointSolver, f0Ptr: f64*): void {
  let saved: usize = scratchMark();
  unsafe {
    let rTmp: f64* = scratchAlloc(((s.numHomogeneous * s.numHomogeneous) as usize) * 8usize) as f64*;
    nilssInitBasisKernel(s, f0Ptr, rTmp);
  }
  scratchReset(saved);
}

export function nilssRecordStepKernel(
  s: NilssAdjointSolver,
  segIdx: i32,
  stepIdx: i32,
  jVal: f64,
  dJds: f64,
  gradJState: f64*,
  flowDir: f64*
): void {
  let n: i32 = s.stateDim;
  let ni: isize = n as isize;
  let m: i32 = s.numHomogeneous;
  let L: i32 = s.stepsPerSegment;
  let weight: f64 = (0.5 * s.dt) if (stepIdx == 0 || stepIdx == L) else s.dt;

  let hasFlow: bool = s.projectOrthogonalToFlow && (flowDir as usize) != 0;
  unsafe {
    let fNormSq: f64 = dotF64(flowDir, flowDir, ni) if hasFlow else 0.0;

    for (let p: i32 = 0; p < m; p += 1) {
      let wSrc: f64* = ((s.wCols as usize) + ((p * n * 8) as usize)) as f64*;
      let wDst: f64* = ((s.wPerpCols as usize) + ((p * n * 8) as usize)) as f64*;
      if (hasFlow) nilssProjectOrthogonal(n, wSrc, flowDir, fNormSq, wDst);
      else for (let k: i32 = 0; k < n; k += 1) wDst[k] = wSrc[k];
    }
    if (hasFlow) nilssProjectOrthogonal(n, s.vStar, flowDir, fNormSq, s.vPerp);
    else for (let k: i32 = 0; k < n; k += 1) s.vPerp[k] = s.vStar[k];

    let cOff: i32 = segIdx * m * m;
    let dOff: i32 = segIdx * m;
    for (let p: i32 = 0; p < m; p += 1) {
      let wp: f64* = ((s.wPerpCols as usize) + ((p * n * 8) as usize)) as f64*;
      for (let q: i32 = p; q < m; q += 1) {
        let wq: f64* = ((s.wPerpCols as usize) + ((q * n * 8) as usize)) as f64*;
        let val: f64 = dotF64(wp, wq, ni) * weight;
        s.cMats[cOff + p * m + q] += val;
        if (p != q) s.cMats[cOff + q * m + p] += val;
      }
      s.dVecs[dOff + p] += dotF64(wp, s.vPerp, ni) * weight;
    }

    s.jInt[segIdx] += jVal * weight;
    let dJduV: f64 = dotF64(gradJState, s.vStar, ni) if (gradJState as usize) != 0 else 0.0;
    s.gStar[segIdx] += (dJduV + dJds) * weight;
    if ((gradJState as usize) != 0) {
      for (let p: i32 = 0; p < m; p += 1) {
        let wp: f64* = ((s.wCols as usize) + ((p * n * 8) as usize)) as f64*;
        s.gW[dOff + p] += dotF64(gradJState, wp, ni) * weight;
      }
    }

    if (stepIdx == L) {
      s.jEnd[segIdx] = jVal;
      if (hasFlow && fNormSq > 1.0e-30) {
        s.xiStar[segIdx] = dotF64(s.vStar, flowDir, ni) / fNormSq;
        for (let p: i32 = 0; p < m; p += 1) {
          let wp: f64* = ((s.wCols as usize) + ((p * n * 8) as usize)) as f64*;
          s.xiW[dOff + p] = dotF64(wp, flowDir, ni) / fNormSq;
        }
      } else {
        s.xiStar[segIdx] = 0.0;
        for (let p: i32 = 0; p < m; p += 1) s.xiW[dOff + p] = 0.0;
      }

      let rSeg: f64* = ((s.rMats as usize) + ((cOff * 8) as usize)) as f64*;
      modifiedGramSchmidtQRKernel(n, m, s.wPerpCols, s.qNextCols, rSeg);
      for (let p: i32 = 0; p < m; p += 1) {
        let rpp: f64 = abs(rSeg[p * m + p]);
        if (rpp > 1.0e-300) s.lyapLogSum[p] += log(rpp);
      }

      for (let k: i32 = 0; k < n; k += 1) s.vStar[k] = s.vPerp[k];
      for (let p: i32 = 0; p < m; p += 1) {
        let qp: f64* = ((s.qNextCols as usize) + ((p * n * 8) as usize)) as f64*;
        let bm: f64 = dotF64(qp, s.vPerp, ni);
        s.bVecs[dOff + p] = bm;
        for (let k: i32 = 0; k < n; k += 1) s.vStar[k] -= bm * qp[k];
      }
      for (let k: i32 = 0; k < m * n; k += 1) s.wCols[k] = s.qNextCols[k];
      for (let p: i32 = 0; p < m; p += 1) s.cMats[cOff + p * m + p] += s.regularization;
    }
  }
}

export function nilssAdvanceTangentsKernel(
  s: NilssAdjointSolver,
  nextWCols: f64*,
  dvState: f64*,
  dvParam: f64*
): void {
  let n: i32 = s.stateDim;
  let m: i32 = s.numHomogeneous;
  unsafe {
    for (let k: i32 = 0; k < m * n; k += 1) s.wCols[k] = nextWCols[k];
    for (let i: i32 = 0; i < n; i += 1) s.vStar[i] = dvState[i] + dvParam[i];
  }
}

export function nilssFinalizeKernel(
  s: NilssAdjointSolver,
  cInv: f64*,
  cInvD: f64*,
  blockL: f64*,
  blockD: f64*,
  blockU: f64*,
  blockRhs: f64*,
  lam: f64*,
  uPrime: f64*,
  yPrime: f64*,
  workMat: f64*,
  workVec: f64*,
  outSensitivity: f64*,
  outMeanObjective: f64*,
  outMaxWeightNorm: f64*,
  outContinuityResidual: f64*
): void {
  let kSeg: i32 = s.numSegments;
  let m: i32 = s.numHomogeneous;
  let mi: isize = m as isize;
  let mm: i32 = m * m;
  let mmB: usize = (mm * 8) as usize;
  let mB: usize = (m * 8) as usize;

  unsafe {
    let invW: f64* = ((workMat as usize) + mmB) as f64*;
    let tmpMat: f64* = ((workMat as usize) + mmB * 3usize) as f64*;
    let tmpMat2: f64* = ((workMat as usize) + mmB * 4usize) as f64*;
    let tmpVec: f64* = workVec;
    let tmpVec2: f64* = ((workVec as usize) + mB) as f64*;

    for (let i: i32 = 0; i < kSeg; i += 1) {
      let ci: f64* = ((s.cMats as usize) + ((i * mm * 8) as usize)) as f64*;
      let ciInv: f64* = ((cInv as usize) + ((i * mm * 8) as usize)) as f64*;
      let di: f64* = ((s.dVecs as usize) + ((i * m * 8) as usize)) as f64*;
      let cid: f64* = ((cInvD as usize) + ((i * m * 8) as usize)) as f64*;
      nilssInvertMatrixKernel(m, ci, ciInv, invW);
      nilssMatVecKernel(m, ciInv, di, cid);
    }

    if (kSeg == 1) {
      for (let p: i32 = 0; p < m; p += 1) s.shadowA[p] = -cInvD[p];
    } else {
      let nLam: i32 = kSeg - 1;
      for (let i: i32 = 0; i < nLam * mm; i += 1) {
        blockL[i] = 0.0;
        blockU[i] = 0.0;
      }
      for (let i: i32 = 0; i < nLam; i += 1) {
        let r1: f64* = ((s.rMats as usize) + ((i * mm * 8) as usize)) as f64*;
        let b1: f64* = ((s.bVecs as usize) + ((i * m * 8) as usize)) as f64*;
        let ciInv: f64* = ((cInv as usize) + ((i * mm * 8) as usize)) as f64*;
        let ci1Inv: f64* = ((cInv as usize) + (((i + 1) * mm * 8) as usize)) as f64*;

        nilssMatMulKernel(m, r1, ciInv, tmpMat);
        nilssMatMulTransBKernel(m, tmpMat, r1, tmpMat2);

        let bd: f64* = ((blockD as usize) + ((i * mm * 8) as usize)) as f64*;
        for (let k: i32 = 0; k < mm; k += 1) bd[k] = tmpMat2[k] + ci1Inv[k];

        if (i > 0) {
          let bl: f64* = ((blockL as usize) + ((i * mm * 8) as usize)) as f64*;
          for (let k: i32 = 0; k < mm; k += 1) bl[k] = -tmpMat[k];
        }
        if (i < nLam - 1) {
          let r2: f64* = ((s.rMats as usize) + (((i + 1) * mm * 8) as usize)) as f64*;
          let bu: f64* = ((blockU as usize) + ((i * mm * 8) as usize)) as f64*;
          nilssMatMulTransBKernel(m, ci1Inv, r2, tmpMat2);
          for (let k: i32 = 0; k < mm; k += 1) bu[k] = -tmpMat2[k];
        }

        let cidi: f64* = ((cInvD as usize) + ((i * m * 8) as usize)) as f64*;
        let cidNext: f64* = ((cInvD as usize) + (((i + 1) * m * 8) as usize)) as f64*;
        nilssMatVecKernel(m, r1, cidi, tmpVec);
        let br: f64* = ((blockRhs as usize) + ((i * m * 8) as usize)) as f64*;
        for (let p: i32 = 0; p < m; p += 1) br[p] = b1[p] - tmpVec[p] + cidNext[p];
      }

      solveBlockTridiagonalKernel(nLam, m, blockL, blockD, blockU, blockRhs, lam, uPrime, yPrime, workMat, workVec);

      for (let j: i32 = 0; j < kSeg; j += 1) {
        let dj: f64* = ((s.dVecs as usize) + ((j * m * 8) as usize)) as f64*;
        for (let p: i32 = 0; p < m; p += 1) tmpVec[p] = dj[p];
        if (j > 0) {
          let lamPrev: f64* = ((lam as usize) + (((j - 1) * m * 8) as usize)) as f64*;
          for (let p: i32 = 0; p < m; p += 1) tmpVec[p] -= lamPrev[p];
        }
        if (j < kSeg - 1) {
          let rj: f64* = ((s.rMats as usize) + ((j * mm * 8) as usize)) as f64*;
          let lamCur: f64* = ((lam as usize) + ((j * m * 8) as usize)) as f64*;
          nilssMatTransVecKernel(m, rj, lamCur, tmpVec2);
          for (let p: i32 = 0; p < m; p += 1) tmpVec[p] += tmpVec2[p];
        }
        let cjInv: f64* = ((cInv as usize) + ((j * mm * 8) as usize)) as f64*;
        let aj: f64* = ((s.shadowA as usize) + ((j * m * 8) as usize)) as f64*;
        nilssMatVecKernel(m, cjInv, tmpVec, aj);
        for (let p: i32 = 0; p < m; p += 1) aj[p] = -aj[p];
      }
    }

    let contRes: f64 = 0.0;
    for (let i: i32 = 0; i < kSeg - 1; i += 1) {
      let ri: f64* = ((s.rMats as usize) + ((i * mm * 8) as usize)) as f64*;
      let ai: f64* = ((s.shadowA as usize) + ((i * m * 8) as usize)) as f64*;
      let bi: f64* = ((s.bVecs as usize) + ((i * m * 8) as usize)) as f64*;
      let aNext: f64* = ((s.shadowA as usize) + (((i + 1) * m * 8) as usize)) as f64*;
      nilssMatVecKernel(m, ri, ai, tmpVec);
      let rSq: f64 = 0.0;
      for (let p: i32 = 0; p < m; p += 1) {
        let diff: f64 = tmpVec[p] + bi[p] - aNext[p];
        rSq += diff * diff;
      }
      let rn: f64 = sqrt(rSq);
      if (rn > contRes) contRes = rn;
    }

    let maxW: f64 = 0.0;
    for (let i: i32 = 0; i < kSeg; i += 1) {
      let ai: f64* = ((s.shadowA as usize) + ((i * m * 8) as usize)) as f64*;
      let wn: f64 = sqrt(max(0.0, dotF64(ai, ai, mi)));
      if (wn > maxW) maxW = wn;
    }

    let totalTime: f64 = ((kSeg * s.stepsPerSegment) as f64) * s.dt;
    let totalJ: f64 = 0.0;
    for (let i: i32 = 0; i < kSeg; i += 1) totalJ += s.jInt[i];
    let meanJ: f64 = totalJ / totalTime;

    let totalSens: f64 = 0.0;
    for (let i: i32 = 0; i < kSeg; i += 1) {
      let ai: f64* = ((s.shadowA as usize) + ((i * m * 8) as usize)) as f64*;
      let gwi: f64* = ((s.gW as usize) + ((i * m * 8) as usize)) as f64*;
      let xwi: f64* = ((s.xiW as usize) + ((i * m * 8) as usize)) as f64*;
      let segGrad: f64 = s.gStar[i] + dotF64(gwi, ai, mi);
      let xi: f64 = (s.xiStar[i] + dotF64(xwi, ai, mi)) if s.projectOrthogonalToFlow else 0.0;
      totalSens += segGrad + xi * (meanJ - s.jEnd[i]);
    }
    for (let p: i32 = 0; p < m; p += 1) s.lyapOut[p] = s.lyapLogSum[p] / totalTime;

    outSensitivity[0] = totalSens / totalTime;
    outMeanObjective[0] = meanJ;
    outMaxWeightNorm[0] = maxW;
    outContinuityResidual[0] = contRes;
  }
}

@alloc(ManualScratch)
export function nilssFinalize(s: NilssAdjointSolver): NilssResult {
  let k: i32 = s.numSegments;
  let m: i32 = s.numHomogeneous;
  let mm: i32 = m * m;
  let nLam: i32 = (k - 1) if k > 1 else 1;
  let kmmF: usize = ((k * mm) as usize) * 8usize;
  let kmF: usize = ((k * m) as usize) * 8usize;
  let nmmF: usize = ((nLam * mm) as usize) * 8usize;
  let nmF: usize = ((nLam * m) as usize) * 8usize;

  let saved: usize = scratchMark();
  unsafe {
    let cInv: f64* = scratchAlloc(kmmF) as f64*;
    let cInvD: f64* = scratchAlloc(kmF) as f64*;
    let blockL: f64* = scratchAlloc(nmmF) as f64*;
    let blockD: f64* = scratchAlloc(nmmF) as f64*;
    let blockU: f64* = scratchAlloc(nmmF) as f64*;
    let blockRhs: f64* = scratchAlloc(nmF) as f64*;
    let lam: f64* = scratchAlloc(nmF) as f64*;
    let uPrime: f64* = scratchAlloc(nmmF) as f64*;
    let yPrime: f64* = scratchAlloc(nmF) as f64*;
    let workMat: f64* = scratchAlloc(((5 * mm) as usize) * 8usize) as f64*;
    let workVec: f64* = scratchAlloc(((4 * m) as usize) * 8usize) as f64*;
    let st: f64* = s.statsOut4;
    nilssFinalizeKernel(
      s, cInv, cInvD, blockL, blockD, blockU, blockRhs, lam,
      uPrime, yPrime, workMat, workVec,
      st,
      ((st as usize) + 8usize) as f64*,
      ((st as usize) + 16usize) as f64*,
      ((st as usize) + 24usize) as f64*
    );
  }
  scratchReset(saved);

  unsafe {
    return NilssResult {
      sensitivity: s.statsOut4[0],
      meanObjective: s.statsOut4[1],
      maxWeightNorm: s.statsOut4[2],
      continuityResidual: s.statsOut4[3],
      totalTime: ((s.numSegments * s.stepsPerSegment) as f64) * s.dt,
      lyapunovExponents: s.lyapOut,
      shadowingWeights: s.shadowA,
    };
  }
}
