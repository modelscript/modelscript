// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_CLEANROOM_LIBERTY } from "../formats/liberty.js";
import type { PlacementResult } from "../pnr/floorplan-place.js";

export interface ElectroThermalOptions {
  gridNx?: number | undefined;
  gridNy?: number | undefined;
  ambientTempC?: number | undefined;
  vddV?: number | undefined;
  clockFreqMHz?: number | undefined;
  activityFactor?: number | undefined;
}

export interface ElectroThermalResult {
  gridNx: number;
  gridNy: number;
  ambientTempC: number;
  maxTempC: number;
  avgTempC: number;
  totalPowerMw: number;
  maxIrDropMv: number;
  tempGridC: Float64Array;
  irDropGridMv: Float64Array;
}

/**
 * Solves steady-state 2D silicon heat diffusion and power-grid IR-drop fields
 * across a placed chip die using SOR Gauss-Seidel finite-difference relaxation.
 */
export function runElectroThermalDieAnalysis(
  placement: PlacementResult,
  options?: ElectroThermalOptions,
): ElectroThermalResult {
  const nx = Math.max(4, Math.floor(options?.gridNx ?? 16));
  const ny = Math.max(4, Math.floor(options?.gridNy ?? 16));
  const ambientTempC = options?.ambientTempC ?? 25.0;
  const vdd = options?.vddV ?? 1.8;
  const freqHz = (options?.clockFreqMHz ?? 250) * 1e6;
  const alpha = options?.activityFactor ?? 0.25;

  const powerGridMw = new Float64Array(nx * ny);
  let totalPowerMw = 0;

  const dieW = Math.max(1, placement.dieWidthDb);
  const dieH = Math.max(1, placement.dieHeightDb);

  for (const cell of placement.cells) {
    const libCell = DEFAULT_CLEANROOM_LIBERTY.cells[cell.cellType];
    const leakMw = (libCell?.leakagePowerNw ?? 1.5) * 1e-6;
    // Effective switched capacitance ~4 fF * activity * Vdd^2 * f
    const dynMw = alpha * 4e-15 * vdd * vdd * freqHz * 1e3;
    const pMw = leakMw + dynMw;
    totalPowerMw += pMw;

    const gx = Math.max(0, Math.min(nx - 1, Math.floor((cell.xDb / dieW) * nx)));
    const gy = Math.max(0, Math.min(ny - 1, Math.floor((cell.yDb / dieH) * ny)));
    powerGridMw[gy * nx + gx] = powerGridMw[gy * nx + gx]! + pMw;
  }

  // Steady-state thermal relaxation: (4 + hCoeff) * T_ij - sum(T_nbr) = q_ij + hCoeff * T_amb
  const tempGridC = new Float64Array(nx * ny).fill(ambientTempC);
  const hCoeff = 0.35; // Substrate heatsink coupling
  const thermalGain = 320.0; // degC / mW per tile

  for (let iter = 0; iter < 60; iter++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = y * nx + x;
        const tL = x > 0 ? tempGridC[idx - 1]! : ambientTempC;
        const tR = x < nx - 1 ? tempGridC[idx + 1]! : ambientTempC;
        const tD = y > 0 ? tempGridC[idx - nx]! : ambientTempC;
        const tU = y < ny - 1 ? tempGridC[idx + nx]! : ambientTempC;
        const q = powerGridMw[idx]! * thermalGain;
        const nextT = (tL + tR + tD + tU + hCoeff * ambientTempC + q) / (4 + hCoeff);
        tempGridC[idx] = tempGridC[idx]! * 0.25 + nextT * 0.75;
      }
    }
  }

  // Power-grid IR drop relaxation (perimeter VDD rings clamped to 0 mV drop)
  const irDropGridMv = new Float64Array(nx * ny);
  const sheetResGain = 42.0; // mV per mA tile current
  for (let iter = 0; iter < 60; iter++) {
    for (let y = 1; y < ny - 1; y++) {
      for (let x = 1; x < nx - 1; x++) {
        const idx = y * nx + x;
        const iMa = powerGridMw[idx]! / Math.max(0.1, vdd);
        const vSum =
          irDropGridMv[idx - 1]! + irDropGridMv[idx + 1]! + irDropGridMv[idx - nx]! + irDropGridMv[idx + nx]!;
        irDropGridMv[idx] = (vSum + iMa * sheetResGain) * 0.25;
      }
    }
  }

  let maxTempC = ambientTempC;
  let sumTempC = 0;
  let maxIrDropMv = 0;
  for (let i = 0; i < nx * ny; i++) {
    const t = tempGridC[i]!;
    if (t > maxTempC) maxTempC = t;
    sumTempC += t;
    const ir = irDropGridMv[i]!;
    if (ir > maxIrDropMv) maxIrDropMv = ir;
  }

  return {
    gridNx: nx,
    gridNy: ny,
    ambientTempC,
    maxTempC: Number(maxTempC.toFixed(3)),
    avgTempC: Number((sumTempC / (nx * ny)).toFixed(3)),
    totalPowerMw: Number(totalPowerMw.toFixed(4)),
    maxIrDropMv: Number(maxIrDropMv.toFixed(4)),
    tempGridC,
    irDropGridMv,
  };
}
