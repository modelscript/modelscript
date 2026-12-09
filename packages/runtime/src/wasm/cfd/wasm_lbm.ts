// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly Lattice Boltzmann Method (LBM D3Q19) Fluid Dynamics Kernel.
 *
 * Implements:
 * - High-speed SoA linear memory streaming & BGK / Smagorinsky LES collision
 * - Canonical D3Q19 velocity indexing matching CfdFieldArena & WGSL
 * - Zou-He velocity inlet & constant-pressure outlet boundary conditions
 * - Periodic, specular free-slip, and no-slip domain boundary modes
 * - Guo (2002) Boussinesq thermal buoyancy forcing
 * - Bouzidi curved boundary condition interpolation & momentum exchange
 * - Zero GC allocations during simulation steps
 */

// Canonical D3Q19 Lattice constants
// 8:(-1,-1,0), 10:(-1,1,0), 12:(-1,0,-1), 14:(-1,0,1), 16:(0,-1,-1), 18:(0,-1,1)
const CX: StaticArray<i32> = [0, 1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0];
const CY: StaticArray<i32> = [0, 0, 0, 1, -1, 0, 0, 1, -1, -1, 1, 0, 0, 0, 0, 1, -1, 1, -1];
const CZ: StaticArray<i32> = [0, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, -1, -1, 1, 1, -1, -1, 1];

// Opposite direction indices
const OPP: StaticArray<i32> = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15, 18, 17];

// Specular reflection direction tables for free-slip domain boundaries
const REFL_X: StaticArray<i32> = [0, 2, 1, 3, 4, 5, 6, 10, 9, 8, 7, 14, 13, 12, 11, 15, 16, 17, 18];
const REFL_Y: StaticArray<i32> = [0, 1, 2, 4, 3, 5, 6, 9, 10, 7, 8, 11, 12, 13, 14, 18, 17, 16, 15];
const REFL_Z: StaticArray<i32> = [0, 1, 2, 3, 4, 6, 5, 7, 8, 9, 10, 13, 14, 11, 12, 17, 18, 15, 16];

// Lattice weights
const W: StaticArray<f64> = [
  1.0 / 3.0,
  1.0 / 18.0, 1.0 / 18.0, 1.0 / 18.0, 1.0 / 18.0, 1.0 / 18.0, 1.0 / 18.0,
  1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0,
  1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0,
  1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0,
];

// Cell type constants matching LbmCellType
export const LBM_CELL_FLUID: u8 = 0;
export const LBM_CELL_OBSTACLE_SOLID: u8 = 1;
export const LBM_CELL_CHANNEL_WALL: u8 = 2;
export const LBM_CELL_VELOCITY_INLET: u8 = 3;
export const LBM_CELL_PRESSURE_OUTLET: u8 = 4;

// Domain boundary modes for Fluid cells at domain faces
export const LBM_BC_FREE_SLIP: i32 = 0;
export const LBM_BC_PERIODIC: i32 = 1;
export const LBM_BC_NO_SLIP: i32 = 2;

const FEQS = new StaticArray<f64>(19);
const FPOST = new StaticArray<f64>(19);

@inline
function computeFeqs(rho: f64, ux: f64, uy: f64, uz: f64, feqs: StaticArray<f64>): void {
  const uSq = ux * ux + uy * uy + uz * uz;
  const oneMinus15uSq = 1.0 - 1.5 * uSq;

  unchecked((feqs[0] = (1.0 / 3.0) * rho * oneMinus15uSq));

  const rhoOver18 = (1.0 / 18.0) * rho;
  const qx = 4.5 * ux * ux, cx3 = 3.0 * ux;
  const qy = 4.5 * uy * uy, cy3 = 3.0 * uy;
  const qz = 4.5 * uz * uz, cz3 = 3.0 * uz;

  unchecked((feqs[1] = rhoOver18 * (oneMinus15uSq + qx + cx3)));
  unchecked((feqs[2] = rhoOver18 * (oneMinus15uSq + qx - cx3)));
  unchecked((feqs[3] = rhoOver18 * (oneMinus15uSq + qy + cy3)));
  unchecked((feqs[4] = rhoOver18 * (oneMinus15uSq + qy - cy3)));
  unchecked((feqs[5] = rhoOver18 * (oneMinus15uSq + qz + cz3)));
  unchecked((feqs[6] = rhoOver18 * (oneMinus15uSq + qz - cz3)));

  const rhoOver36 = (1.0 / 36.0) * rho;
  const u_xy_p = ux + uy, u_xy_m = ux - uy;
  const u_xz_p = ux + uz, u_xz_m = ux - uz;
  const u_yz_p = uy + uz, u_yz_m = uy - uz;

  // 7:(1,1,0), 8:(-1,-1,0), 9:(1,-1,0), 10:(-1,1,0)
  unchecked((feqs[7]  = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_p * u_xy_p + 3.0 * u_xy_p)));
  unchecked((feqs[8]  = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_p * u_xy_p - 3.0 * u_xy_p)));
  unchecked((feqs[9]  = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_m * u_xy_m + 3.0 * u_xy_m)));
  unchecked((feqs[10] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_m * u_xy_m - 3.0 * u_xy_m)));

  // 11:(1,0,1), 12:(-1,0,-1), 13:(1,0,-1), 14:(-1,0,1)
  unchecked((feqs[11] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_p * u_xz_p + 3.0 * u_xz_p)));
  unchecked((feqs[12] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_p * u_xz_p - 3.0 * u_xz_p)));
  unchecked((feqs[13] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_m * u_xz_m + 3.0 * u_xz_m)));
  unchecked((feqs[14] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_m * u_xz_m - 3.0 * u_xz_m)));

  // 15:(0,1,1), 16:(0,-1,-1), 17:(0,1,-1), 18:(0,-1,1)
  unchecked((feqs[15] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_p * u_yz_p + 3.0 * u_yz_p)));
  unchecked((feqs[16] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_p * u_yz_p - 3.0 * u_yz_p)));
  unchecked((feqs[17] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_m * u_yz_m + 3.0 * u_yz_m)));
  unchecked((feqs[18] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_m * u_yz_m - 3.0 * u_yz_m)));
}

@inline
function computeLesOmega(
  f1: f64, f2: f64, f3: f64, f4: f64, f5: f64, f6: f64,
  f7: f64, f8: f64, f9: f64, f10: f64, f11: f64, f12: f64,
  f13: f64, f14: f64, f15: f64, f16: f64, f17: f64, f18: f64,
  feqs: StaticArray<f64>,
  rho: f64,
  tau0: f64,
  CsSq: f64,
): f64 {
  const fneq1 = f1 - unchecked(feqs[1]);
  const fneq2 = f2 - unchecked(feqs[2]);
  const fneq3 = f3 - unchecked(feqs[3]);
  const fneq4 = f4 - unchecked(feqs[4]);
  const fneq5 = f5 - unchecked(feqs[5]);
  const fneq6 = f6 - unchecked(feqs[6]);
  const fneq7 = f7 - unchecked(feqs[7]);
  const fneq8 = f8 - unchecked(feqs[8]);
  const fneq9 = f9 - unchecked(feqs[9]);
  const fneq10 = f10 - unchecked(feqs[10]);
  const fneq11 = f11 - unchecked(feqs[11]);
  const fneq12 = f12 - unchecked(feqs[12]);
  const fneq13 = f13 - unchecked(feqs[13]);
  const fneq14 = f14 - unchecked(feqs[14]);
  const fneq15 = f15 - unchecked(feqs[15]);
  const fneq16 = f16 - unchecked(feqs[16]);
  const fneq17 = f17 - unchecked(feqs[17]);
  const fneq18 = f18 - unchecked(feqs[18]);

  const piXX = (fneq1 + fneq2) + (fneq7 + fneq8 + fneq9 + fneq10) + (fneq11 + fneq12 + fneq13 + fneq14);
  const piYY = (fneq3 + fneq4) + (fneq7 + fneq8 + fneq9 + fneq10) + (fneq15 + fneq16 + fneq17 + fneq18);
  const piZZ = (fneq5 + fneq6) + (fneq11 + fneq12 + fneq13 + fneq14) + (fneq15 + fneq16 + fneq17 + fneq18);
  const piXY = fneq7 + fneq8 - fneq9 - fneq10;
  const piZX = fneq11 + fneq12 - fneq13 - fneq14;
  const piYZ = fneq15 + fneq16 - fneq17 - fneq18;

  const piMag = Math.sqrt(
    2.0 * (piXX * piXX + piYY * piYY + piZZ * piZZ + 2.0 * (piXY * piXY + piYZ * piYZ + piZX * piZX)),
  );
  const sqrt2: f64 = 1.4142135623730951;
  const deltaTau = 0.5 * (Math.sqrt(tau0 * tau0 + 18.0 * sqrt2 * CsSq * (piMag / Math.max(1e-6, rho))) - tau0);
  return 1.0 / (tau0 + deltaTau);
}

@inline
function guoForceTerm(i: i32, ux: f64, uy: f64, uz: f64, fxF: f64, fyF: f64, fzF: f64): f64 {
  const cx = unchecked(CX[i]) as f64;
  const cy = unchecked(CY[i]) as f64;
  const cz = unchecked(CZ[i]) as f64;
  const cu = cx * ux + cy * uy + cz * uz;
  return unchecked(W[i]) * (
    (3.0 * (cx - ux) + 9.0 * cu * cx) * fxF +
    (3.0 * (cy - uy) + 9.0 * cu * cy) * fyF +
    (3.0 * (cz - uz) + 9.0 * cu * cz) * fzF
  );
}

function lbm_d3q19_step_impl(
  nx: i32,
  ny: i32,
  nz: i32,
  cellTypesPtr: usize,
  srcPtr: usize,
  dstPtr: usize,
  rhoPtr: usize,
  vxPtr: usize,
  vyPtr: usize,
  vzPtr: usize,
  deltaWallPtr: usize,
  forceOutPtr: usize,
  dt: f64,
  dx: f64,
  omega0: f64,
  tau: f64,
  uInletX: f64,
  uInletY: f64,
  uInletZ: f64,
  useLES: i32,
  CsSq: f64,
  useCurved: i32,
  bcX: i32,
  bcY: i32,
  bcZ: i32,
  useBuoyancy: i32,
  tempPtr: usize,
  ambientTempK: f64,
  buoyScaleX: f64,
  buoyScaleY: f64,
  buoyScaleZ: f64,
): void {
  const totalCells = nx * ny * nz;
  const tcUsize = totalCells as usize;
  const feqs = FEQS;
  const fPost = FPOST;

  let dragLatX: f64 = 0.0;
  let dragLatY: f64 = 0.0;
  let dragLatZ: f64 = 0.0;

  const velScale = dx / dt;
  const invVelScale = dt / dx;

  // Pass 1: Local macroscopic moment recovery & BGK / Smagorinsky LES collision
  for (let z: i32 = 0; z < nz; z++) {
    const zBase = z * nx * ny;
    for (let y: i32 = 0; y < ny; y++) {
      const yBase = zBase + y * nx;
      for (let x: i32 = 0; x < nx; x++) {
        const cellIdx = yBase + x;
        const cellUsize = cellIdx as usize;
        const cType = load<u8>(cellTypesPtr + cellUsize);

        if (cType == LBM_CELL_OBSTACLE_SOLID || cType == LBM_CELL_CHANNEL_WALL) {
          continue;
        }

        const f0  = load<f64>(srcPtr + (((0 * tcUsize + cellUsize) as usize) << 3));
        const f1  = load<f64>(srcPtr + (((1 * tcUsize + cellUsize) as usize) << 3));
        const f2  = load<f64>(srcPtr + (((2 * tcUsize + cellUsize) as usize) << 3));
        const f3  = load<f64>(srcPtr + (((3 * tcUsize + cellUsize) as usize) << 3));
        const f4  = load<f64>(srcPtr + (((4 * tcUsize + cellUsize) as usize) << 3));
        const f5  = load<f64>(srcPtr + (((5 * tcUsize + cellUsize) as usize) << 3));
        const f6  = load<f64>(srcPtr + (((6 * tcUsize + cellUsize) as usize) << 3));
        const f7  = load<f64>(srcPtr + (((7 * tcUsize + cellUsize) as usize) << 3));
        const f8  = load<f64>(srcPtr + (((8 * tcUsize + cellUsize) as usize) << 3));
        const f9  = load<f64>(srcPtr + (((9 * tcUsize + cellUsize) as usize) << 3));
        const f10 = load<f64>(srcPtr + (((10 * tcUsize + cellUsize) as usize) << 3));
        const f11 = load<f64>(srcPtr + (((11 * tcUsize + cellUsize) as usize) << 3));
        const f12 = load<f64>(srcPtr + (((12 * tcUsize + cellUsize) as usize) << 3));
        const f13 = load<f64>(srcPtr + (((13 * tcUsize + cellUsize) as usize) << 3));
        const f14 = load<f64>(srcPtr + (((14 * tcUsize + cellUsize) as usize) << 3));
        const f15 = load<f64>(srcPtr + (((15 * tcUsize + cellUsize) as usize) << 3));
        const f16 = load<f64>(srcPtr + (((16 * tcUsize + cellUsize) as usize) << 3));
        const f17 = load<f64>(srcPtr + (((17 * tcUsize + cellUsize) as usize) << 3));
        const f18 = load<f64>(srcPtr + (((18 * tcUsize + cellUsize) as usize) << 3));

        let rho = f0 + f1 + f2 + f3 + f4 + f5 + f6 + f7 + f8 + f9 + f10 + f11 + f12 + f13 + f14 + f15 + f16 + f17 + f18;
        let jx = (f1 - f2) + (f7 - f8 + f9 - f10) + (f11 - f12 + f13 - f14);
        let jy = (f3 - f4) + (f7 - f8 - f9 + f10) + (f15 - f16 + f17 - f18);
        let jz = (f5 - f6) + (f11 - f12 - f13 + f14) + (f15 - f16 - f17 + f18);

        let fxForce: f64 = 0.0;
        let fyForce: f64 = 0.0;
        let fzForce: f64 = 0.0;

        if (cType == LBM_CELL_VELOCITY_INLET) {
          let blockedAhead = false;
          if (x + 1 < nx) {
            const aheadType = load<u8>(cellTypesPtr + ((cellIdx + 1) as usize));
            blockedAhead = aheadType == LBM_CELL_OBSTACLE_SOLID || aheadType == LBM_CELL_CHANNEL_WALL;
          }
          if (blockedAhead) {
            rho = 1.0;
          } else {
            const rho0 = f0 + f3 + f4 + f5 + f6 + f15 + f16 + f17 + f18;
            const rhoM = f2 + f8 + f10 + f12 + f14;
            rho = (rho0 + 2.0 * rhoM) / Math.max(0.1, 1.0 - uInletX);
          }
          jx = rho * uInletX;
          jy = rho * uInletY;
          jz = rho * uInletZ;
        } else {
          if (cType == LBM_CELL_PRESSURE_OUTLET) {
            rho = 1.0;
          }
          if (useBuoyancy != 0 && tempPtr != 0) {
            const dT = load<f64>(tempPtr + (cellUsize << 3)) - ambientTempK;
            fxForce = rho * buoyScaleX * dT;
            fyForce = rho * buoyScaleY * dT;
            fzForce = rho * buoyScaleZ * dT;
            jx += 0.5 * fxForce;
            jy += 0.5 * fyForce;
            jz += 0.5 * fzForce;
          }
        }

        const invRho = rho > 1e-12 ? 1.0 / rho : 1e12;
        const ux = jx * invRho;
        const uy = jy * invRho;
        const uz = jz * invRho;

        store<f64>(rhoPtr + (cellUsize << 3), rho);
        store<f64>(vxPtr + (cellUsize << 3), ux * velScale);
        store<f64>(vyPtr + (cellUsize << 3), uy * velScale);
        store<f64>(vzPtr + (cellUsize << 3), uz * velScale);

        computeFeqs(rho, ux, uy, uz, feqs);

        let omegaLoc = omega0;
        if (useLES != 0) {
          omegaLoc = computeLesOmega(
            f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, f13, f14, f15, f16, f17, f18,
            feqs, rho, tau, CsSq,
          );
        }

        const forceCoeff = 1.0 - 0.5 * omegaLoc;
        const hasForce = useBuoyancy != 0 && tempPtr != 0 && cType != LBM_CELL_VELOCITY_INLET;

        store<f64>(srcPtr + (((0 * tcUsize + cellUsize) as usize) << 3), f0 - omegaLoc * (f0 - unchecked(feqs[0])) + (hasForce ? forceCoeff * guoForceTerm(0, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((1 * tcUsize + cellUsize) as usize) << 3), f1 - omegaLoc * (f1 - unchecked(feqs[1])) + (hasForce ? forceCoeff * guoForceTerm(1, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((2 * tcUsize + cellUsize) as usize) << 3), f2 - omegaLoc * (f2 - unchecked(feqs[2])) + (hasForce ? forceCoeff * guoForceTerm(2, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((3 * tcUsize + cellUsize) as usize) << 3), f3 - omegaLoc * (f3 - unchecked(feqs[3])) + (hasForce ? forceCoeff * guoForceTerm(3, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((4 * tcUsize + cellUsize) as usize) << 3), f4 - omegaLoc * (f4 - unchecked(feqs[4])) + (hasForce ? forceCoeff * guoForceTerm(4, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((5 * tcUsize + cellUsize) as usize) << 3), f5 - omegaLoc * (f5 - unchecked(feqs[5])) + (hasForce ? forceCoeff * guoForceTerm(5, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((6 * tcUsize + cellUsize) as usize) << 3), f6 - omegaLoc * (f6 - unchecked(feqs[6])) + (hasForce ? forceCoeff * guoForceTerm(6, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((7 * tcUsize + cellUsize) as usize) << 3), f7 - omegaLoc * (f7 - unchecked(feqs[7])) + (hasForce ? forceCoeff * guoForceTerm(7, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((8 * tcUsize + cellUsize) as usize) << 3), f8 - omegaLoc * (f8 - unchecked(feqs[8])) + (hasForce ? forceCoeff * guoForceTerm(8, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((9 * tcUsize + cellUsize) as usize) << 3), f9 - omegaLoc * (f9 - unchecked(feqs[9])) + (hasForce ? forceCoeff * guoForceTerm(9, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((10 * tcUsize + cellUsize) as usize) << 3), f10 - omegaLoc * (f10 - unchecked(feqs[10])) + (hasForce ? forceCoeff * guoForceTerm(10, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((11 * tcUsize + cellUsize) as usize) << 3), f11 - omegaLoc * (f11 - unchecked(feqs[11])) + (hasForce ? forceCoeff * guoForceTerm(11, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((12 * tcUsize + cellUsize) as usize) << 3), f12 - omegaLoc * (f12 - unchecked(feqs[12])) + (hasForce ? forceCoeff * guoForceTerm(12, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((13 * tcUsize + cellUsize) as usize) << 3), f13 - omegaLoc * (f13 - unchecked(feqs[13])) + (hasForce ? forceCoeff * guoForceTerm(13, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((14 * tcUsize + cellUsize) as usize) << 3), f14 - omegaLoc * (f14 - unchecked(feqs[14])) + (hasForce ? forceCoeff * guoForceTerm(14, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((15 * tcUsize + cellUsize) as usize) << 3), f15 - omegaLoc * (f15 - unchecked(feqs[15])) + (hasForce ? forceCoeff * guoForceTerm(15, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((16 * tcUsize + cellUsize) as usize) << 3), f16 - omegaLoc * (f16 - unchecked(feqs[16])) + (hasForce ? forceCoeff * guoForceTerm(16, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((17 * tcUsize + cellUsize) as usize) << 3), f17 - omegaLoc * (f17 - unchecked(feqs[17])) + (hasForce ? forceCoeff * guoForceTerm(17, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
        store<f64>(srcPtr + (((18 * tcUsize + cellUsize) as usize) << 3), f18 - omegaLoc * (f18 - unchecked(feqs[18])) + (hasForce ? forceCoeff * guoForceTerm(18, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0));
      }
    }
  }

  // Pass 2: Streaming, Bouzidi curved wall interpolation, and momentum exchange
  for (let z: i32 = 0; z < nz; z++) {
    const zBase = z * nx * ny;
    for (let y: i32 = 0; y < ny; y++) {
      const yBase = zBase + y * nx;
      for (let x: i32 = 0; x < nx; x++) {
        const cellIdx = yBase + x;
        const cellUsize = cellIdx as usize;
        const cType = load<u8>(cellTypesPtr + cellUsize);

        if (cType == LBM_CELL_OBSTACLE_SOLID || cType == LBM_CELL_CHANNEL_WALL) {
          continue;
        }

        const rho = load<f64>(rhoPtr + (cellUsize << 3));
        const ux = load<f64>(vxPtr + (cellUsize << 3)) * invVelScale;
        const uy = load<f64>(vyPtr + (cellUsize << 3)) * invVelScale;
        const uz = load<f64>(vzPtr + (cellUsize << 3)) * invVelScale;
        const uSq = ux * ux + uy * uy + uz * uz;

        for (let i: i32 = 0; i < 19; i++) {
          unchecked((fPost[i] = load<f64>(srcPtr + ((((i as usize) * tcUsize + cellUsize) as usize) << 3))));
        }

        for (let i: i32 = 0; i < 19; i++) {
          const cx = unchecked(CX[i]);
          const cy = unchecked(CY[i]);
          const cz = unchecked(CZ[i]);
          const nxCoord = x + cx;
          const nyCoord = y + cy;
          const nzCoord = z + cz;

          if (nxCoord < 0 || nxCoord >= nx || nyCoord < 0 || nyCoord >= ny || nzCoord < 0 || nzCoord >= nz) {
            const oppI = unchecked(OPP[i]);
            if (nxCoord >= nx && cType == LBM_CELL_PRESSURE_OUTLET) {
              const cuOpp = (unchecked(CX[oppI]) as f64) * ux + (unchecked(CY[oppI]) as f64) * uy + (unchecked(CZ[oppI]) as f64) * uz;
              store<f64>(
                dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 3),
                unchecked(W[oppI]) * rho * (1.0 + 3.0 * cuOpp + 4.5 * cuOpp * cuOpp - 1.5 * uSq),
              );
            } else if (nxCoord < 0 && cType == LBM_CELL_VELOCITY_INLET) {
              const uInSq = uInletX * uInletX + uInletY * uInletY + uInletZ * uInletZ;
              const cuOpp = (unchecked(CX[oppI]) as f64) * uInletX + (unchecked(CY[oppI]) as f64) * uInletY + (unchecked(CZ[oppI]) as f64) * uInletZ;
              store<f64>(
                dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 3),
                unchecked(W[oppI]) * rho * (1.0 + 3.0 * cuOpp + 4.5 * cuOpp * cuOpp - 1.5 * uInSq),
              );
            } else {
              let tx = nxCoord;
              let ty = nyCoord;
              let tz = nzCoord;
              let outDir = i;
              let isNoSlip = false;

              if (tx < 0 || tx >= nx) {
                if (bcX == LBM_BC_PERIODIC) {
                  tx = tx < 0 ? tx + nx : tx - nx;
                } else if (bcX == LBM_BC_NO_SLIP) {
                  isNoSlip = true;
                } else {
                  tx = x;
                  outDir = unchecked(REFL_X[outDir]);
                }
              }
              if (!isNoSlip && (ty < 0 || ty >= ny)) {
                if (bcY == LBM_BC_PERIODIC) {
                  ty = ty < 0 ? ty + ny : ty - ny;
                } else if (bcY == LBM_BC_NO_SLIP) {
                  isNoSlip = true;
                } else {
                  ty = y;
                  outDir = unchecked(REFL_Y[outDir]);
                }
              }
              if (!isNoSlip && (tz < 0 || tz >= nz)) {
                if (bcZ == LBM_BC_PERIODIC) {
                  tz = tz < 0 ? tz + nz : tz - nz;
                } else if (bcZ == LBM_BC_NO_SLIP) {
                  isNoSlip = true;
                } else {
                  tz = z;
                  outDir = unchecked(REFL_Z[outDir]);
                }
              }

              if (isNoSlip) {
                store<f64>(dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 3), unchecked(fPost[i]));
              } else {
                const tIdx = tx + ty * nx + tz * nx * ny;
                const tUsize = tIdx as usize;
                const tType = load<u8>(cellTypesPtr + tUsize);
                if (tType == LBM_CELL_OBSTACLE_SOLID || tType == LBM_CELL_CHANNEL_WALL) {
                  store<f64>(dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 3), unchecked(fPost[i]));
                } else {
                  store<f64>(dstPtr + ((((outDir as usize) * tcUsize + tUsize) as usize) << 3), unchecked(fPost[i]));
                }
              }
            }
            continue;
          }

          const targetIdx = nxCoord + nyCoord * nx + nzCoord * nx * ny;
          const targetUsize = targetIdx as usize;
          const targetType = load<u8>(cellTypesPtr + targetUsize);

          if (targetType == LBM_CELL_OBSTACLE_SOLID || targetType == LBM_CELL_CHANNEL_WALL) {
            let fRefl = unchecked(fPost[i]);

            if (useCurved != 0 && targetType == LBM_CELL_OBSTACLE_SOLID && deltaWallPtr != 0) {
              const delta = load<f64>(deltaWallPtr + ((((i as usize) * tcUsize + cellUsize) as usize) << 3));
              if (delta < 0.5) {
                const bx = x - cx;
                const by = y - cy;
                const bz = z - cz;
                if (bx >= 0 && bx < nx && by >= 0 && by < ny && bz >= 0 && bz < nz) {
                  const bIdx = bx + by * nx + bz * nx * ny;
                  const bType = load<u8>(cellTypesPtr + (bIdx as usize));
                  if (bType != LBM_CELL_OBSTACLE_SOLID && bType != LBM_CELL_CHANNEL_WALL) {
                    const fBPost = load<f64>(srcPtr + ((((i as usize) * tcUsize + (bIdx as usize)) as usize) << 3));
                    fRefl = 2.0 * delta * unchecked(fPost[i]) + (1.0 - 2.0 * delta) * fBPost;
                  }
                }
              } else {
                const oppI = unchecked(OPP[i]);
                fRefl = (1.0 / (2.0 * delta)) * unchecked(fPost[i]) + ((2.0 * delta - 1.0) / (2.0 * delta)) * unchecked(fPost[oppI]);
              }
            }

            const oppI = unchecked(OPP[i]);
            store<f64>(dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 3), fRefl);

            if (targetType == LBM_CELL_OBSTACLE_SOLID) {
              const fNet = unchecked(fPost[i]) + fRefl;
              dragLatX += (cx as f64) * fNet;
              dragLatY += (cy as f64) * fNet;
              dragLatZ += (cz as f64) * fNet;
            }
          } else {
            store<f64>(dstPtr + ((((i as usize) * tcUsize + targetUsize) as usize) << 3), unchecked(fPost[i]));
          }
        }
      }
    }
  }

  store<f64>(forceOutPtr + 0, dragLatX);
  store<f64>(forceOutPtr + 8, dragLatY);
  store<f64>(forceOutPtr + 16, dragLatZ);
}

/**
 * Performs a single time step of 3D LBM D3Q19 simulation in f64 linear memory.
 */
export function lbm_d3q19_step(
  nx: i32,
  ny: i32,
  nz: i32,
  cellTypesPtr: usize,
  srcPtr: usize,
  dstPtr: usize,
  rhoPtr: usize,
  vxPtr: usize,
  vyPtr: usize,
  vzPtr: usize,
  deltaWallPtr: usize,
  forceOutPtr: usize,
  dt: f64,
  dx: f64,
  omega0: f64,
  tau: f64,
  uInletX: f64,
  uInletY: f64,
  uInletZ: f64,
  useLES: i32,
  CsSq: f64,
  useCurved: i32,
): void {
  lbm_d3q19_step_impl(
    nx, ny, nz, cellTypesPtr, srcPtr, dstPtr, rhoPtr, vxPtr, vyPtr, vzPtr,
    deltaWallPtr, forceOutPtr, dt, dx, omega0, tau, uInletX, uInletY, uInletZ,
    useLES, CsSq, useCurved, LBM_BC_FREE_SLIP, LBM_BC_FREE_SLIP, LBM_BC_FREE_SLIP,
    0, 0, 0.0, 0.0, 0.0, 0.0,
  );
}

/**
 * Extended f64 LBM D3Q19 step with domain boundary modes and Guo (2002) Boussinesq buoyancy forcing.
 */
export function lbm_d3q19_step_ext(
  nx: i32,
  ny: i32,
  nz: i32,
  cellTypesPtr: usize,
  srcPtr: usize,
  dstPtr: usize,
  rhoPtr: usize,
  vxPtr: usize,
  vyPtr: usize,
  vzPtr: usize,
  deltaWallPtr: usize,
  forceOutPtr: usize,
  dt: f64,
  dx: f64,
  omega0: f64,
  tau: f64,
  uInletX: f64,
  uInletY: f64,
  uInletZ: f64,
  useLES: i32,
  CsSq: f64,
  useCurved: i32,
  bcX: i32,
  bcY: i32,
  bcZ: i32,
  useBuoyancy: i32,
  tempPtr: usize,
  ambientTempK: f64,
  buoyScaleX: f64,
  buoyScaleY: f64,
  buoyScaleZ: f64,
): void {
  lbm_d3q19_step_impl(
    nx, ny, nz, cellTypesPtr, srcPtr, dstPtr, rhoPtr, vxPtr, vyPtr, vzPtr,
    deltaWallPtr, forceOutPtr, dt, dx, omega0, tau, uInletX, uInletY, uInletZ,
    useLES, CsSq, useCurved, bcX, bcY, bcZ, useBuoyancy, tempPtr, ambientTempK,
    buoyScaleX, buoyScaleY, buoyScaleZ,
  );
}

function lbm_d3q19_step_f32_impl(
  nx: i32,
  ny: i32,
  nz: i32,
  cellTypesPtr: usize,
  isCellTypesU32: i32,
  srcPtr: usize,
  dstPtr: usize,
  rhoPtr: usize,
  vxPtr: usize,
  vyPtr: usize,
  vzPtr: usize,
  deltaWallPtr: usize,
  forceOutPtr: usize,
  dt: f64,
  dx: f64,
  omega0: f64,
  tau: f64,
  uInletX: f64,
  uInletY: f64,
  uInletZ: f64,
  useLES: i32,
  CsSq: f64,
  useCurved: i32,
  bcX: i32,
  bcY: i32,
  bcZ: i32,
  useBuoyancy: i32,
  tempPtr: usize,
  ambientTempK: f64,
  buoyScaleX: f64,
  buoyScaleY: f64,
  buoyScaleZ: f64,
): void {
  const totalCells = nx * ny * nz;
  const tcUsize = totalCells as usize;
  const feqs = FEQS;
  const fPost = FPOST;

  let dragLatX: f64 = 0.0;
  let dragLatY: f64 = 0.0;
  let dragLatZ: f64 = 0.0;

  const velScale = dx / dt;
  const invVelScale = dt / dx;

  // Pass 1: Local macroscopic moment recovery & BGK / Smagorinsky LES collision
  for (let z: i32 = 0; z < nz; z++) {
    const zBase = z * nx * ny;
    for (let y: i32 = 0; y < ny; y++) {
      const yBase = zBase + y * nx;
      for (let x: i32 = 0; x < nx; x++) {
        const cellIdx = yBase + x;
        const cellUsize = cellIdx as usize;
        const cType: u8 = isCellTypesU32 != 0
          ? (load<u32>(cellTypesPtr + (cellUsize << 2)) as u8)
          : load<u8>(cellTypesPtr + cellUsize);

        if (cType == LBM_CELL_OBSTACLE_SOLID || cType == LBM_CELL_CHANNEL_WALL) {
          continue;
        }

        const f0  = load<f32>(srcPtr + (((0 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f1  = load<f32>(srcPtr + (((1 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f2  = load<f32>(srcPtr + (((2 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f3  = load<f32>(srcPtr + (((3 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f4  = load<f32>(srcPtr + (((4 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f5  = load<f32>(srcPtr + (((5 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f6  = load<f32>(srcPtr + (((6 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f7  = load<f32>(srcPtr + (((7 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f8  = load<f32>(srcPtr + (((8 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f9  = load<f32>(srcPtr + (((9 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f10 = load<f32>(srcPtr + (((10 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f11 = load<f32>(srcPtr + (((11 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f12 = load<f32>(srcPtr + (((12 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f13 = load<f32>(srcPtr + (((13 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f14 = load<f32>(srcPtr + (((14 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f15 = load<f32>(srcPtr + (((15 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f16 = load<f32>(srcPtr + (((16 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f17 = load<f32>(srcPtr + (((17 * tcUsize + cellUsize) as usize) << 2)) as f64;
        const f18 = load<f32>(srcPtr + (((18 * tcUsize + cellUsize) as usize) << 2)) as f64;

        let rho = f0 + f1 + f2 + f3 + f4 + f5 + f6 + f7 + f8 + f9 + f10 + f11 + f12 + f13 + f14 + f15 + f16 + f17 + f18;
        let jx = (f1 - f2) + (f7 - f8 + f9 - f10) + (f11 - f12 + f13 - f14);
        let jy = (f3 - f4) + (f7 - f8 - f9 + f10) + (f15 - f16 + f17 - f18);
        let jz = (f5 - f6) + (f11 - f12 - f13 + f14) + (f15 - f16 - f17 + f18);

        let fxForce: f64 = 0.0;
        let fyForce: f64 = 0.0;
        let fzForce: f64 = 0.0;

        if (cType == LBM_CELL_VELOCITY_INLET) {
          let blockedAhead = false;
          if (x + 1 < nx) {
            const aheadUsize = (cellIdx + 1) as usize;
            const aheadType: u8 = isCellTypesU32 != 0
              ? (load<u32>(cellTypesPtr + (aheadUsize << 2)) as u8)
              : load<u8>(cellTypesPtr + aheadUsize);
            blockedAhead = aheadType == LBM_CELL_OBSTACLE_SOLID || aheadType == LBM_CELL_CHANNEL_WALL;
          }
          if (blockedAhead) {
            rho = 1.0;
          } else {
            const rho0 = f0 + f3 + f4 + f5 + f6 + f15 + f16 + f17 + f18;
            const rhoM = f2 + f8 + f10 + f12 + f14;
            rho = (rho0 + 2.0 * rhoM) / Math.max(0.1, 1.0 - uInletX);
          }
          jx = rho * uInletX;
          jy = rho * uInletY;
          jz = rho * uInletZ;
        } else {
          if (cType == LBM_CELL_PRESSURE_OUTLET) {
            rho = 1.0;
          }
          if (useBuoyancy != 0 && tempPtr != 0) {
            const dT = (load<f32>(tempPtr + (cellUsize << 2)) as f64) - ambientTempK;
            fxForce = rho * buoyScaleX * dT;
            fyForce = rho * buoyScaleY * dT;
            fzForce = rho * buoyScaleZ * dT;
            jx += 0.5 * fxForce;
            jy += 0.5 * fyForce;
            jz += 0.5 * fzForce;
          }
        }

        const invRho = rho > 1e-12 ? 1.0 / rho : 1e12;
        const ux = jx * invRho;
        const uy = jy * invRho;
        const uz = jz * invRho;

        store<f32>(rhoPtr + (cellUsize << 2), <f32>rho);
        store<f32>(vxPtr + (cellUsize << 2), <f32>(ux * velScale));
        store<f32>(vyPtr + (cellUsize << 2), <f32>(uy * velScale));
        store<f32>(vzPtr + (cellUsize << 2), <f32>(uz * velScale));

        computeFeqs(rho, ux, uy, uz, feqs);

        let omegaLoc = omega0;
        if (useLES != 0) {
          omegaLoc = computeLesOmega(
            f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, f13, f14, f15, f16, f17, f18,
            feqs, rho, tau, CsSq,
          );
        }

        const forceCoeff = 1.0 - 0.5 * omegaLoc;
        const hasForce = useBuoyancy != 0 && tempPtr != 0 && cType != LBM_CELL_VELOCITY_INLET;

        store<f32>(srcPtr + (((0 * tcUsize + cellUsize) as usize) << 2), <f32>(f0 - omegaLoc * (f0 - unchecked(feqs[0])) + (hasForce ? forceCoeff * guoForceTerm(0, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((1 * tcUsize + cellUsize) as usize) << 2), <f32>(f1 - omegaLoc * (f1 - unchecked(feqs[1])) + (hasForce ? forceCoeff * guoForceTerm(1, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((2 * tcUsize + cellUsize) as usize) << 2), <f32>(f2 - omegaLoc * (f2 - unchecked(feqs[2])) + (hasForce ? forceCoeff * guoForceTerm(2, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((3 * tcUsize + cellUsize) as usize) << 2), <f32>(f3 - omegaLoc * (f3 - unchecked(feqs[3])) + (hasForce ? forceCoeff * guoForceTerm(3, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((4 * tcUsize + cellUsize) as usize) << 2), <f32>(f4 - omegaLoc * (f4 - unchecked(feqs[4])) + (hasForce ? forceCoeff * guoForceTerm(4, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((5 * tcUsize + cellUsize) as usize) << 2), <f32>(f5 - omegaLoc * (f5 - unchecked(feqs[5])) + (hasForce ? forceCoeff * guoForceTerm(5, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((6 * tcUsize + cellUsize) as usize) << 2), <f32>(f6 - omegaLoc * (f6 - unchecked(feqs[6])) + (hasForce ? forceCoeff * guoForceTerm(6, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((7 * tcUsize + cellUsize) as usize) << 2), <f32>(f7 - omegaLoc * (f7 - unchecked(feqs[7])) + (hasForce ? forceCoeff * guoForceTerm(7, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((8 * tcUsize + cellUsize) as usize) << 2), <f32>(f8 - omegaLoc * (f8 - unchecked(feqs[8])) + (hasForce ? forceCoeff * guoForceTerm(8, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((9 * tcUsize + cellUsize) as usize) << 2), <f32>(f9 - omegaLoc * (f9 - unchecked(feqs[9])) + (hasForce ? forceCoeff * guoForceTerm(9, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((10 * tcUsize + cellUsize) as usize) << 2), <f32>(f10 - omegaLoc * (f10 - unchecked(feqs[10])) + (hasForce ? forceCoeff * guoForceTerm(10, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((11 * tcUsize + cellUsize) as usize) << 2), <f32>(f11 - omegaLoc * (f11 - unchecked(feqs[11])) + (hasForce ? forceCoeff * guoForceTerm(11, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((12 * tcUsize + cellUsize) as usize) << 2), <f32>(f12 - omegaLoc * (f12 - unchecked(feqs[12])) + (hasForce ? forceCoeff * guoForceTerm(12, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((13 * tcUsize + cellUsize) as usize) << 2), <f32>(f13 - omegaLoc * (f13 - unchecked(feqs[13])) + (hasForce ? forceCoeff * guoForceTerm(13, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((14 * tcUsize + cellUsize) as usize) << 2), <f32>(f14 - omegaLoc * (f14 - unchecked(feqs[14])) + (hasForce ? forceCoeff * guoForceTerm(14, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((15 * tcUsize + cellUsize) as usize) << 2), <f32>(f15 - omegaLoc * (f15 - unchecked(feqs[15])) + (hasForce ? forceCoeff * guoForceTerm(15, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((16 * tcUsize + cellUsize) as usize) << 2), <f32>(f16 - omegaLoc * (f16 - unchecked(feqs[16])) + (hasForce ? forceCoeff * guoForceTerm(16, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((17 * tcUsize + cellUsize) as usize) << 2), <f32>(f17 - omegaLoc * (f17 - unchecked(feqs[17])) + (hasForce ? forceCoeff * guoForceTerm(17, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
        store<f32>(srcPtr + (((18 * tcUsize + cellUsize) as usize) << 2), <f32>(f18 - omegaLoc * (f18 - unchecked(feqs[18])) + (hasForce ? forceCoeff * guoForceTerm(18, ux, uy, uz, fxForce, fyForce, fzForce) : 0.0)));
      }
    }
  }

  // Pass 2: Streaming, Bouzidi curved wall interpolation, and momentum exchange
  for (let z: i32 = 0; z < nz; z++) {
    const zBase = z * nx * ny;
    for (let y: i32 = 0; y < ny; y++) {
      const yBase = zBase + y * nx;
      for (let x: i32 = 0; x < nx; x++) {
        const cellIdx = yBase + x;
        const cellUsize = cellIdx as usize;
        const cType: u8 = isCellTypesU32 != 0
          ? (load<u32>(cellTypesPtr + (cellUsize << 2)) as u8)
          : load<u8>(cellTypesPtr + cellUsize);

        if (cType == LBM_CELL_OBSTACLE_SOLID || cType == LBM_CELL_CHANNEL_WALL) {
          continue;
        }

        const rho = load<f32>(rhoPtr + (cellUsize << 2)) as f64;
        const ux = load<f32>(vxPtr + (cellUsize << 2)) as f64 * invVelScale;
        const uy = load<f32>(vyPtr + (cellUsize << 2)) as f64 * invVelScale;
        const uz = load<f32>(vzPtr + (cellUsize << 2)) as f64 * invVelScale;
        const uSq = ux * ux + uy * uy + uz * uz;

        for (let i: i32 = 0; i < 19; i++) {
          unchecked((fPost[i] = load<f32>(srcPtr + ((((i as usize) * tcUsize + cellUsize) as usize) << 2)) as f64));
        }

        for (let i: i32 = 0; i < 19; i++) {
          const cx = unchecked(CX[i]);
          const cy = unchecked(CY[i]);
          const cz = unchecked(CZ[i]);
          const nxCoord = x + cx;
          const nyCoord = y + cy;
          const nzCoord = z + cz;

          if (nxCoord < 0 || nxCoord >= nx || nyCoord < 0 || nyCoord >= ny || nzCoord < 0 || nzCoord >= nz) {
            const oppI = unchecked(OPP[i]);
            if (nxCoord >= nx && cType == LBM_CELL_PRESSURE_OUTLET) {
              const cuOpp = (unchecked(CX[oppI]) as f64) * ux + (unchecked(CY[oppI]) as f64) * uy + (unchecked(CZ[oppI]) as f64) * uz;
              store<f32>(
                dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 2),
                <f32>(unchecked(W[oppI]) * rho * (1.0 + 3.0 * cuOpp + 4.5 * cuOpp * cuOpp - 1.5 * uSq)),
              );
            } else if (nxCoord < 0 && cType == LBM_CELL_VELOCITY_INLET) {
              const uInSq = uInletX * uInletX + uInletY * uInletY + uInletZ * uInletZ;
              const cuOpp = (unchecked(CX[oppI]) as f64) * uInletX + (unchecked(CY[oppI]) as f64) * uInletY + (unchecked(CZ[oppI]) as f64) * uInletZ;
              store<f32>(
                dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 2),
                <f32>(unchecked(W[oppI]) * rho * (1.0 + 3.0 * cuOpp + 4.5 * cuOpp * cuOpp - 1.5 * uInSq)),
              );
            } else {
              let tx = nxCoord;
              let ty = nyCoord;
              let tz = nzCoord;
              let outDir = i;
              let isNoSlip = false;

              if (tx < 0 || tx >= nx) {
                if (bcX == LBM_BC_PERIODIC) {
                  tx = tx < 0 ? tx + nx : tx - nx;
                } else if (bcX == LBM_BC_NO_SLIP) {
                  isNoSlip = true;
                } else {
                  tx = x;
                  outDir = unchecked(REFL_X[outDir]);
                }
              }
              if (!isNoSlip && (ty < 0 || ty >= ny)) {
                if (bcY == LBM_BC_PERIODIC) {
                  ty = ty < 0 ? ty + ny : ty - ny;
                } else if (bcY == LBM_BC_NO_SLIP) {
                  isNoSlip = true;
                } else {
                  ty = y;
                  outDir = unchecked(REFL_Y[outDir]);
                }
              }
              if (!isNoSlip && (tz < 0 || tz >= nz)) {
                if (bcZ == LBM_BC_PERIODIC) {
                  tz = tz < 0 ? tz + nz : tz - nz;
                } else if (bcZ == LBM_BC_NO_SLIP) {
                  isNoSlip = true;
                } else {
                  tz = z;
                  outDir = unchecked(REFL_Z[outDir]);
                }
              }

              if (isNoSlip) {
                store<f32>(dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 2), <f32>unchecked(fPost[i]));
              } else {
                const tIdx = tx + ty * nx + tz * nx * ny;
                const tUsize = tIdx as usize;
                const tType: u8 = isCellTypesU32 != 0
                  ? (load<u32>(cellTypesPtr + (tUsize << 2)) as u8)
                  : load<u8>(cellTypesPtr + tUsize);
                if (tType == LBM_CELL_OBSTACLE_SOLID || tType == LBM_CELL_CHANNEL_WALL) {
                  store<f32>(dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 2), <f32>unchecked(fPost[i]));
                } else {
                  store<f32>(dstPtr + ((((outDir as usize) * tcUsize + tUsize) as usize) << 2), <f32>unchecked(fPost[i]));
                }
              }
            }
            continue;
          }

          const targetIdx = nxCoord + nyCoord * nx + nzCoord * nx * ny;
          const targetUsize = targetIdx as usize;
          const targetType: u8 = isCellTypesU32 != 0
            ? (load<u32>(cellTypesPtr + (targetUsize << 2)) as u8)
            : load<u8>(cellTypesPtr + targetUsize);

          if (targetType == LBM_CELL_OBSTACLE_SOLID || targetType == LBM_CELL_CHANNEL_WALL) {
            let fRefl = unchecked(fPost[i]);

            if (useCurved != 0 && targetType == LBM_CELL_OBSTACLE_SOLID && deltaWallPtr != 0) {
              const delta = load<f32>(deltaWallPtr + ((((i as usize) * tcUsize + cellUsize) as usize) << 2)) as f64;
              if (delta < 0.5) {
                const bx = x - cx;
                const by = y - cy;
                const bz = z - cz;
                if (bx >= 0 && bx < nx && by >= 0 && by < ny && bz >= 0 && bz < nz) {
                  const bIdx = bx + by * nx + bz * nx * ny;
                  const bType: u8 = isCellTypesU32 != 0
                    ? (load<u32>(cellTypesPtr + ((bIdx as usize) << 2)) as u8)
                    : load<u8>(cellTypesPtr + (bIdx as usize));
                  if (bType != LBM_CELL_OBSTACLE_SOLID && bType != LBM_CELL_CHANNEL_WALL) {
                    const fBPost = load<f32>(srcPtr + ((((i as usize) * tcUsize + (bIdx as usize)) as usize) << 2)) as f64;
                    fRefl = 2.0 * delta * unchecked(fPost[i]) + (1.0 - 2.0 * delta) * fBPost;
                  }
                }
              } else {
                const oppI = unchecked(OPP[i]);
                fRefl = (1.0 / (2.0 * delta)) * unchecked(fPost[i]) + ((2.0 * delta - 1.0) / (2.0 * delta)) * unchecked(fPost[oppI]);
              }
            }

            const oppI = unchecked(OPP[i]);
            store<f32>(dstPtr + ((((oppI as usize) * tcUsize + cellUsize) as usize) << 2), <f32>fRefl);

            if (targetType == LBM_CELL_OBSTACLE_SOLID) {
              const fNet = unchecked(fPost[i]) + fRefl;
              dragLatX += (cx as f64) * fNet;
              dragLatY += (cy as f64) * fNet;
              dragLatZ += (cz as f64) * fNet;
            }
          } else {
            store<f32>(dstPtr + ((((i as usize) * tcUsize + targetUsize) as usize) << 2), <f32>unchecked(fPost[i]));
          }
        }
      }
    }
  }

  store<f64>(forceOutPtr + 0, dragLatX);
  store<f64>(forceOutPtr + 8, dragLatY);
  store<f64>(forceOutPtr + 16, dragLatZ);
}

/**
 * High-speed LBM D3Q19 time step for 32-bit float SoA arenas (matching CfdFieldArena and WebGPU buffers).
 */
export function lbm_d3q19_step_f32(
  nx: i32,
  ny: i32,
  nz: i32,
  cellTypesPtr: usize,
  isCellTypesU32: i32,
  srcPtr: usize,
  dstPtr: usize,
  rhoPtr: usize,
  vxPtr: usize,
  vyPtr: usize,
  vzPtr: usize,
  deltaWallPtr: usize,
  forceOutPtr: usize,
  dt: f64,
  dx: f64,
  omega0: f64,
  tau: f64,
  uInletX: f64,
  uInletY: f64,
  uInletZ: f64,
  useLES: i32,
  CsSq: f64,
  useCurved: i32,
): void {
  lbm_d3q19_step_f32_impl(
    nx, ny, nz, cellTypesPtr, isCellTypesU32, srcPtr, dstPtr, rhoPtr, vxPtr, vyPtr, vzPtr,
    deltaWallPtr, forceOutPtr, dt, dx, omega0, tau, uInletX, uInletY, uInletZ,
    useLES, CsSq, useCurved, LBM_BC_FREE_SLIP, LBM_BC_FREE_SLIP, LBM_BC_FREE_SLIP,
    0, 0, 0.0, 0.0, 0.0, 0.0,
  );
}

/**
 * Extended f32 LBM D3Q19 step with domain boundary modes and Guo (2002) Boussinesq buoyancy forcing.
 */
export function lbm_d3q19_step_f32_ext(
  nx: i32,
  ny: i32,
  nz: i32,
  cellTypesPtr: usize,
  isCellTypesU32: i32,
  srcPtr: usize,
  dstPtr: usize,
  rhoPtr: usize,
  vxPtr: usize,
  vyPtr: usize,
  vzPtr: usize,
  deltaWallPtr: usize,
  forceOutPtr: usize,
  dt: f64,
  dx: f64,
  omega0: f64,
  tau: f64,
  uInletX: f64,
  uInletY: f64,
  uInletZ: f64,
  useLES: i32,
  CsSq: f64,
  useCurved: i32,
  bcX: i32,
  bcY: i32,
  bcZ: i32,
  useBuoyancy: i32,
  tempPtr: usize,
  ambientTempK: f64,
  buoyScaleX: f64,
  buoyScaleY: f64,
  buoyScaleZ: f64,
): void {
  lbm_d3q19_step_f32_impl(
    nx, ny, nz, cellTypesPtr, isCellTypesU32, srcPtr, dstPtr, rhoPtr, vxPtr, vyPtr, vzPtr,
    deltaWallPtr, forceOutPtr, dt, dx, omega0, tau, uInletX, uInletY, uInletZ,
    useLES, CsSq, useCurved, bcX, bcY, bcZ, useBuoyancy, tempPtr, ambientTempK,
    buoyScaleX, buoyScaleY, buoyScaleZ,
  );
}
