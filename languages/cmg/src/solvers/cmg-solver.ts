// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — Multi-Mode 3D TPFA CMG Reservoir Solver (IMEX / GEM / STARS + Dual-Porosity).
 *
 * - IMEX: 3D finite-volume TPFA multiphase Darcy flow & Peaceman well inflow.
 * - GEM: Peng-Robinson / Soave-Redlich-Kwong EOS Z-factor, Wilson K-value Rachford-Rice flash,
 *   3D TPFA flow, and component molar depletion.
 * - STARS: 3D thermal energy balance (conduction + Darcy enthalpy convection, steam latent/sensible heat,
 *   Arrhenius reaction kinetics, viscosity-temperature coupling) and Warren-Root matrix-fracture transfer.
 */

import type { CmgDeck, CmgSimulatorMode, CmgUnitSystem } from "../types.js";

const MAX_TPFA_CELLS = 5000;

export interface CmgSolverOptions {
  totalDays?: number | undefined;
  stepDays?: number | undefined;
  totalCompressibility?: number | undefined;
}

export interface CmgWellSample {
  wellName: string;
  type: "PRODUCER" | "INJECTOR";
  oilRate: number;
  waterRate: number;
  gasRate: number;
  bhp: number;
}

export interface CmgStepRecord {
  timeDays: number;
  averagePressure: number;
  averageTemperature: number;
  cumulativeOil: number;
  cumulativeWater: number;
  cumulativeGas: number;
  waterCut: number;
  wells: CmgWellSample[];
  cellPressures: number[];
  cellWaterSaturations: number[];
  cellTemperatures?: number[] | undefined;
  cellMatrixPressures?: number[] | undefined;
  zFactor?: number | undefined;
  vaporFraction?: number | undefined;
  componentMoles?: Record<string, number> | undefined;
  reactionHeatRate?: number | undefined;
  matrixPressure?: number | undefined;
  fracturePressure?: number | undefined;
  matrixFractureTransferRate?: number | undefined;
}

export interface CmgSimulationResult {
  title: string;
  mode: CmgSimulatorMode;
  units: CmgUnitSystem;
  eos?: "PR" | "SRK" | undefined;
  dualPorosity: boolean;
  dualPermeability: boolean;
  poreVolume: number;
  stoiip: number;
  initialPressure: number;
  finalPressure: number;
  initialTemperature: number;
  finalTemperature: number;
  recoveryFactor: number;
  cumulativeOilProduced: number;
  cumulativeWaterProduced: number;
  cumulativeGasProduced: number;
  stepsCount: number;
  trajectory: CmgStepRecord[];
  cellPressures: number[];
  cellWaterSaturations: number[];
  cellTemperatures?: number[] | undefined;
  cellMatrixPressures?: number[] | undefined;
  componentMoles?: Record<string, number> | undefined;
  finalZFactor?: number | undefined;
  finalVaporFraction?: number | undefined;
  finalMatrixPressure?: number | undefined;
  finalFracturePressure?: number | undefined;
}

function clamp(val: number, lo: number, hi: number): number {
  if (val < lo) return lo;
  if (val > hi) return hi;
  return val;
}

function toKelvin(temp: number, tempUnit: "C" | "F" | "K" | undefined): number {
  if (tempUnit === "K") return Math.max(1.0, temp);
  if (tempUnit === "F") return Math.max(1.0, ((temp - 32.0) * 5.0) / 9.0 + 273.15);
  return Math.max(1.0, temp + 273.15);
}

function fromKelvin(tempK: number, tempUnit: "C" | "F" | "K" | undefined): number {
  if (tempUnit === "K") return tempK;
  if (tempUnit === "F") return ((tempK - 273.15) * 9.0) / 5.0 + 32.0;
  return tempK - 273.15;
}

function solveRachfordRice(z: number[], kVals: number[]): { vaporFrac: number; x: number[]; y: number[] } {
  if (z.length === 0) return { vaporFrac: 0.0, x: [], y: [] };

  const rr = (v: number): number => {
    let sum = 0.0;
    for (let i = 0; i < z.length; i++) {
      const zi = z[i] ?? 0.0;
      const ki = kVals[i] ?? 1.0;
      sum += (zi * (ki - 1.0)) / Math.max(1e-9, 1.0 + v * (ki - 1.0));
    }
    return sum;
  };

  const f0 = rr(0.0);
  const f1 = rr(1.0);
  let v = 0.0;
  if (f0 <= 0.0) {
    v = 0.0;
  } else if (f1 >= 0.0) {
    v = 1.0;
  } else {
    let lo = 0.0;
    let hi = 1.0;
    for (let iter = 0; iter < 32; iter++) {
      const mid = 0.5 * (lo + hi);
      if (rr(mid) > 0.0) lo = mid;
      else hi = mid;
    }
    v = 0.5 * (lo + hi);
  }

  const x: number[] = [];
  const y: number[] = [];
  for (let i = 0; i < z.length; i++) {
    const zi = z[i] ?? 0.0;
    const ki = kVals[i] ?? 1.0;
    const xi = zi / Math.max(1e-9, 1.0 + v * (ki - 1.0));
    x.push(xi);
    y.push(ki * xi);
  }
  return { vaporFrac: v, x, y };
}

function computeCubicEosZ(
  eos: "PR" | "SRK",
  pKpa: number,
  tK: number,
  components: { moleFraction: number; pcKpa: number; tcK: number; acentric: number }[],
): number {
  if (components.length === 0) return 0.85;
  const omegaA = eos === "PR" ? 0.45724 : 0.42748;
  const omegaB = eos === "PR" ? 0.0778 : 0.08664;

  let aMix = 0.0;
  let bMix = 0.0;
  for (const c of components) {
    const tr = Math.max(0.1, tK / Math.max(50.0, c.tcK));
    const m =
      eos === "PR"
        ? 0.37464 + 1.54226 * c.acentric - 0.26992 * c.acentric * c.acentric
        : 0.48 + 1.574 * c.acentric - 0.176 * c.acentric * c.acentric;
    const alpha = Math.pow(1.0 + m * (1.0 - Math.sqrt(tr)), 2);
    const ai = omegaA * ((c.tcK * c.tcK) / Math.max(100.0, c.pcKpa)) * alpha;
    const bi = omegaB * (c.tcK / Math.max(100.0, c.pcKpa));
    aMix += c.moleFraction * Math.sqrt(Math.max(0.0, ai));
    bMix += c.moleFraction * bi;
  }
  aMix = aMix * aMix;

  const pSafe = Math.max(10.0, pKpa);
  const A = (aMix * pSafe) / Math.max(1.0, tK * tK);
  const B = (bMix * pSafe) / Math.max(1.0, tK);

  // Solve Z^3 + c2*Z^2 + c1*Z + c0 = 0 via damped Newton from Z0 = 0.9
  const c2 = eos === "PR" ? -(1.0 - B) : -1.0;
  const c1 = eos === "PR" ? A - 3.0 * B * B - 2.0 * B : A - B - B * B;
  const c0 = eos === "PR" ? -(A * B - B * B - B * B * B) : -(A * B);

  let z = 0.9;
  for (let iter = 0; iter < 20; iter++) {
    const f = z * z * z + c2 * z * z + c1 * z + c0;
    const df = 3.0 * z * z + 2.0 * c2 * z + c1;
    if (Math.abs(df) < 1e-12) break;
    const step = Math.max(-0.25, Math.min(0.25, f / df));
    z = Math.max(B + 0.05, Math.min(1.5, z - step));
  }
  return Math.max(0.15, Math.min(1.5, z));
}

function buildTimeGrid(deck: CmgDeck, options?: CmgSolverOptions): number[] {
  if (options?.totalDays && options.totalDays > 0) {
    const step = options.stepDays && options.stepDays > 0 ? options.stepDays : 30.0;
    const steps: number[] = [];
    for (let d = step; d <= options.totalDays; d += step) {
      steps.push(d);
    }
    if (steps.length === 0 || steps[steps.length - 1]! < options.totalDays) {
      steps.push(options.totalDays);
    }
    return steps;
  }

  if (deck.dates.length >= 2) {
    const t0 = Date.parse(deck.dates[0]!);
    if (!Number.isNaN(t0)) {
      const days: number[] = [];
      for (let i = 1; i < deck.dates.length; i++) {
        const ti = Date.parse(deck.dates[i]!);
        if (!Number.isNaN(ti) && ti > t0) {
          days.push((ti - t0) / 86400000.0);
        }
      }
      if (days.length > 0) return days;
    }
  }

  return [30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 365];
}

function resolveSolverDimensions(ni: number, nj: number, nk: number): { nx: number; ny: number; nz: number } {
  let nx = Math.max(1, Math.floor(ni));
  let ny = Math.max(1, Math.floor(nj));
  let nz = Math.max(1, Math.floor(nk));

  while (nx * ny * nz > MAX_TPFA_CELLS) {
    if (nx >= ny && nx >= nz && nx > 1) {
      nx = Math.max(1, Math.floor(nx / 2));
    } else if (ny >= nx && ny >= nz && ny > 1) {
      ny = Math.max(1, Math.floor(ny / 2));
    } else if (nz > 1) {
      nz = Math.max(1, Math.floor(nz / 2));
    } else {
      break;
    }
  }

  return { nx, ny, nz };
}

export function solveCmgReservoir(deck: CmgDeck, options?: CmgSolverOptions): CmgSimulationResult {
  const isField = deck.units === "FIELD";
  const bblPerFt3 = 1.0 / 5.614583;
  const { grid } = deck;

  const rawNi = Math.max(1, Math.floor(grid.ni));
  const rawNj = Math.max(1, Math.floor(grid.nj));
  const rawNk = Math.max(1, Math.floor(grid.nk));
  const { nx, ny, nz } = resolveSolverDimensions(rawNi, rawNj, rawNk);
  const totalCells = nx * ny * nz;
  const isCoarsened = nx !== rawNi || ny !== rawNj || nz !== rawNk;
  const scaleX = rawNi / nx;
  const scaleY = rawNj / ny;
  const scaleZ = rawNk / nz;

  const vBulkTotal = Math.max(1e-3, grid.di * grid.dj * grid.dk * (rawNi * rawNj * rawNk));
  const effPoro = Math.max(1e-4, grid.poro);
  const vPore = isField ? vBulkTotal * effPoro * bblPerFt3 : vBulkTotal * effPoro;
  const vPoreCellDefault = vPore / totalCells;

  const swc = Math.max(0.05, Math.min(0.85, deck.initialSwat));
  const maxSw = 0.85;
  const boi = 1.2;
  const stoiip = (vPore * (1.0 - swc)) / boi;

  const initP = deck.initialPressure;
  const minP = isField ? 100.0 : 500.0;
  const initTK = toKelvin(deck.initialTemp, deck.tempUnit);
  let pres = initP;
  let tempK = initTK;

  // Dual-porosity state
  const isDual = grid.dualPorosity || grid.dualPermeability;
  let pMatrix = initP;
  let pFracture = initP;
  const fs = grid.fractureSpacing ?? { dx: 10.0, dy: 10.0, dz: 10.0 };
  const shapeFactor =
    4.0 *
    (1.0 / Math.max(1e-4, fs.dx * fs.dx) + 1.0 / Math.max(1e-4, fs.dy * fs.dy) + 1.0 / Math.max(1e-4, fs.dz * fs.dz));
  const matrixPoro = grid.matrixPoro ?? effPoro * 0.9;
  const fracPoro = grid.fracturePoro ?? Math.max(0.005, effPoro * 0.1);
  const matrixFracRatio = matrixPoro / Math.max(1e-6, matrixPoro + fracPoro);
  const vpMatrix = vPore * matrixFracRatio;
  const vpFracture = Math.max(1e-3, vPore - vpMatrix);

  const ct = options?.totalCompressibility ?? (isField ? 1.5e-5 : 2.0e-6); // 1/psi or 1/kPa
  const cDarcyWell = isField ? 0.00708 : 8.527e-5; // rb/(d*cP*psi) or m3/(d*cP*kPa)
  const cDarcyFace = isField ? 0.001127 : 8.527e-5; // linear Darcy transmissibility factor
  const kAvg = Math.sqrt(Math.max(1e-4, grid.permI * grid.permJ));
  const roDefault = 0.28 * Math.sqrt(grid.di * grid.di + grid.dj * grid.dj) * 0.5;
  const rw = isField ? 0.25 : 0.1;
  const defaultWi = (cDarcyWell * kAvg * grid.dk) / Math.log(Math.max(1.1, roDefault / rw));

  // STARS thermal capacitance & conduction parameters
  const rockCp = deck.rockHeatCapacity ?? (isField ? 35.0 : 2.35e6); // J/(m3*K) in SI, BTU/(ft3*F) in FIELD
  const totalThermalCap = isField ? vBulkTotal * rockCp : vBulkTotal * ((1.0 - effPoro) * rockCp + effPoro * 4.184e6);
  const rhoCpFluid = isField ? 350.0 : 4.184e6; // BTU/(rb*F) or J/(m3*K)
  const lambdaRock = isField ? 33.6 : 2.16e5; // BTU/(d*ft*F) or J/(d*m*K)
  const tempDiffFactor = isField ? 9.0 / 5.0 : 1.0;

  // 3D TPFA Cell Initialization
  const cellP = new Float64Array(totalCells);
  const cellPMat = new Float64Array(isDual ? totalCells : 0);
  const cellSw = new Float64Array(totalCells);
  const cellTempK = new Float64Array(totalCells);
  const cellVp = new Float64Array(totalCells);
  const cellVpMat = new Float64Array(isDual ? totalCells : 0);
  const cellVpFrac = new Float64Array(isDual ? totalCells : 0);
  const cellVBulk = new Float64Array(totalCells);
  const cellHeatCap = new Float64Array(totalCells);
  const cellKx = new Float64Array(totalCells);
  const cellKy = new Float64Array(totalCells);
  const cellTx = new Float64Array(totalCells);
  const cellTy = new Float64Array(totalCells);
  const cellTz = new Float64Array(totalCells);
  const cellAx = new Float64Array(totalCells);
  const cellAy = new Float64Array(totalCells);
  const cellAz = new Float64Array(totalCells);

  for (let idx = 0; idx < totalCells; idx++) {
    cellP[idx] = initP;
    if (isDual) cellPMat[idx] = initP;
    cellSw[idx] = swc;
    cellTempK[idx] = initTK;

    const dxCell = Math.max(1e-3, (!isCoarsened ? grid.diArray?.[idx] : undefined) ?? grid.di * scaleX);
    const dyCell = Math.max(1e-3, (!isCoarsened ? grid.djArray?.[idx] : undefined) ?? grid.dj * scaleY);
    const dzCell = Math.max(1e-3, (!isCoarsened ? grid.dkArray?.[idx] : undefined) ?? grid.dk * scaleZ);
    const vBulkCell = dxCell * dyCell * dzCell;
    cellVBulk[idx] = vBulkCell;

    const poroCell = clamp((!isCoarsened ? grid.poroArray?.[idx] : undefined) ?? effPoro, 1e-4, 0.99);
    const vpCell = Math.max(1e-3, isField ? vBulkCell * poroCell * bblPerFt3 : vBulkCell * poroCell);
    cellVp[idx] = vpCell;
    if (isDual) {
      const vpM = vpCell * matrixFracRatio;
      cellVpMat[idx] = vpM;
      cellVpFrac[idx] = Math.max(1e-3, vpCell - vpM);
    }

    cellHeatCap[idx] = Math.max(
      1.0,
      isField ? vBulkCell * rockCp : vBulkCell * ((1.0 - poroCell) * rockCp + poroCell * 4.184e6),
    );

    const kx = Math.max(1e-4, (!isCoarsened ? grid.permIArray?.[idx] : undefined) ?? grid.permI);
    const ky = Math.max(1e-4, (!isCoarsened ? grid.permJArray?.[idx] : undefined) ?? grid.permJ);
    const kz = Math.max(1e-4, (!isCoarsened ? grid.permKArray?.[idx] : undefined) ?? grid.permK);
    cellKx[idx] = kx;
    cellKy[idx] = ky;

    cellAx[idx] = (dyCell * dzCell) / dxCell;
    cellAy[idx] = (dxCell * dzCell) / dyCell;
    cellAz[idx] = (dxCell * dyCell) / dzCell;

    cellTx[idx] = cDarcyFace * kx * (cellAx[idx] ?? 1.0);
    cellTy[idx] = cDarcyFace * ky * (cellAy[idx] ?? 1.0);
    cellTz[idx] = cDarcyFace * kz * (cellAz[idx] ?? 1.0);
  }

  // Build 3D TPFA internal face list with harmonic geometric & thermal transmissibilities
  const cellIndex = (i: number, j: number, k: number): number => i + j * nx + k * nx * ny;
  const faceCellA: number[] = [];
  const faceCellB: number[] = [];
  const faceGeomT: number[] = [];
  const faceThermalCond: number[] = [];

  const pushFace = (cA: number, cB: number, tA: number, tB: number, gA: number, gB: number): void => {
    faceCellA.push(cA);
    faceCellB.push(cB);
    faceGeomT.push((2.0 * tA * tB) / Math.max(1e-12, tA + tB));
    faceThermalCond.push(lambdaRock * ((2.0 * gA * gB) / Math.max(1e-12, gA + gB)) * tempDiffFactor);
  };

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const cA = cellIndex(i, j, k);
        if (i + 1 < nx) {
          const cB = cellIndex(i + 1, j, k);
          pushFace(cA, cB, cellTx[cA] ?? 0, cellTx[cB] ?? 0, cellAx[cA] ?? 0, cellAx[cB] ?? 0);
        }
        if (j + 1 < ny) {
          const cB = cellIndex(i, j + 1, k);
          pushFace(cA, cB, cellTy[cA] ?? 0, cellTy[cB] ?? 0, cellAy[cA] ?? 0, cellAy[cB] ?? 0);
        }
        if (k + 1 < nz) {
          const cB = cellIndex(i, j, k + 1);
          pushFace(cA, cB, cellTz[cA] ?? 0, cellTz[cB] ?? 0, cellAz[cA] ?? 0, cellAz[cB] ?? 0);
        }
      }
    }
  }
  const nFaces = faceCellA.length;

  // Map wells & perforations to 3D cells
  const wellList = Array.from(deck.wells.values());
  const wellCellIndices = new Map<string, { cellIdx: number; wi: number }[]>();

  for (const w of wellList) {
    const perfCells: { cellIdx: number; wi: number }[] = [];
    const perfs =
      w.perforations && w.perforations.length > 0 ? w.perforations : [{ i: w.i, j: w.j, k1: w.k1, k2: w.k2 }];
    for (const p of perfs) {
      const ci = clamp(Math.floor((Math.max(1, p.i) - 1) / scaleX), 0, nx - 1);
      const cj = clamp(Math.floor((Math.max(1, p.j) - 1) / scaleY), 0, ny - 1);
      const kStart = clamp(Math.floor((Math.max(1, p.k1) - 1) / scaleZ), 0, nz - 1);
      const kEnd = clamp(Math.floor((Math.max(1, p.k2) - 1) / scaleZ), kStart, nz - 1);
      const nLayers = kEnd - kStart + 1;
      const explicitWi = p.wellIndex && p.wellIndex > 0 ? p.wellIndex / nLayers : undefined;

      for (let ck = kStart; ck <= kEnd; ck++) {
        const cIdx = cellIndex(ci, cj, ck);
        const layerWi = explicitWi ?? (defaultWi * Math.max(1, p.k2 - p.k1 + 1)) / nLayers;
        perfCells.push({ cellIdx: cIdx, wi: Math.max(1e-6, layerWi) });
      }
    }
    wellCellIndices.set(w.name, perfCells);
  }

  // GEM compositional initialization
  const zSum = deck.components.reduce((acc, c) => acc + Math.max(0, c.moleFraction), 0);
  const normComps = deck.components.map((c) => ({
    name: c.name,
    moleFraction: zSum > 0 ? Math.max(0, c.moleFraction) / zSum : 1.0 / Math.max(1, deck.components.length),
    mw: c.mw ?? 28.0,
    pcKpa: c.pc ? (isField ? c.pc * 6.89476 : c.pc) : 4500.0,
    tcK: c.tc ? (isField ? ((c.tc - 32.0) * 5.0) / 9.0 + 273.15 : c.tc > 150 ? c.tc : c.tc + 273.15) : 310.0,
    acentric: c.acentric ?? 0.12,
  }));

  const initTotalMoles = vPore * (1.0 - swc) * (isField ? 2.5 : 15.0);
  const compMoles: Record<string, number> = {};
  for (const c of normComps) {
    compMoles[c.name] = initTotalMoles * c.moleFraction;
  }

  const timeGrid = buildTimeGrid(deck, options);
  const trajectory: CmgStepRecord[] = [];

  let cumOil = 0.0;
  let cumWater = 0.0;
  let cumGas = 0.0;
  let currentDay = 0.0;
  let lastZ = 1.0;
  let lastVaporFrac = 0.0;

  const muOilBase = deck.mode === "STARS" ? 25.0 : 1.5;
  const muWat = 0.5;
  const computeMuOil = (tCellK: number): number =>
    deck.mode === "STARS"
      ? Math.max(0.2, muOilBase * Math.exp(2200.0 * (1.0 / Math.max(200.0, tCellK) - 1.0 / initTK)))
      : muOilBase;

  const computeRelPerm = (swVal: number): { krw: number; kro: number } => {
    const swNorm = clamp((swVal - swc) / Math.max(0.1, maxSw - swc), 0.0, 1.0);
    return {
      krw: Math.pow(swNorm, 2.0),
      kro: Math.pow(1.0 - swNorm, 2.0),
    };
  };

  for (const targetDay of timeGrid) {
    const dtDays = Math.max(0.0, targetDay - currentDay);
    currentDay = targetDay;
    const nSub = Math.max(1, Math.ceil(dtDays / 5.0));
    const subDt = dtDays / nSub;

    let stepOil = 0.0;
    let stepWater = 0.0;
    let stepGas = 0.0;
    let latestWells: CmgWellSample[] = [];
    let latestRxnHeat = 0.0;
    let latestTransfer = 0.0;

    for (let sub = 0; sub < nSub; sub++) {
      const pRef = isDual ? pFracture : pres;
      const pKpa = isField ? pRef * 6.89476 : pRef;
      const muOil = computeMuOil(tempK);

      // Global saturation & relative permeability baseline
      const recFrac = stoiip > 0 ? (cumOil + stepOil) / stoiip : 0.0;
      const sw = Math.min(maxSw, swc + (maxSw - swc) * Math.min(1.0, recFrac / 0.6));
      const { krw, kro } = computeRelPerm(sw);
      const mobW = krw / muWat;
      const mobO = kro / muOil;
      const waterCut = mobW + mobO > 0 ? mobW / (mobW + mobO) : 0.0;

      // GEM EOS & flash split
      let vaporFrac = 0.0;
      let zVec = normComps.map((c) => c.moleFraction);
      let flashX = zVec;
      let flashY = zVec;

      if (deck.mode === "GEM" && normComps.length > 0) {
        const curTotMoles = normComps.reduce((acc, c) => acc + (compMoles[c.name] ?? 0.0), 0.0);
        if (curTotMoles > 1e-6) {
          zVec = normComps.map((c) => (compMoles[c.name] ?? 0.0) / curTotMoles);
        }
        const kVals = normComps.map((c) => {
          const kWilson =
            (c.pcKpa / Math.max(50.0, pKpa)) * Math.exp(5.373 * (1.0 + c.acentric) * (1.0 - c.tcK / tempK));
          return Math.max(1e-3, Math.min(1e3, kWilson));
        });
        const flash = solveRachfordRice(zVec, kVals);
        vaporFrac = flash.vaporFrac;
        flashX = flash.x;
        flashY = flash.y;
        lastVaporFrac = vaporFrac;
        lastZ = computeCubicEosZ(
          deck.eos ?? "PR",
          pKpa,
          tempK,
          normComps.map((c, idx) => ({
            moleFraction: zVec[idx] ?? c.moleFraction,
            pcKpa: c.pcKpa,
            tcK: c.tcK,
            acentric: c.acentric,
          })),
        );
      }

      let subOil = 0.0;
      let subWater = 0.0;
      let subGas = 0.0;
      let subWaterInj = 0.0;
      let subSteamHeat = 0.0;
      const subSamples: CmgWellSample[] = [];

      const cellWellResSource = new Float64Array(totalCells);
      const cellWaterSource = new Float64Array(totalCells);
      const cellProdResSink = new Float64Array(totalCells);
      const cellHeatSource = new Float64Array(totalCells);

      for (const w of wellList) {
        const perfs = wellCellIndices.get(w.name) ?? [];
        const totalWi = perfs.reduce((acc, p) => acc + p.wi, 0);

        // Local perforation pressure, saturation, and temperature
        const avgPerfP =
          perfs.length > 0
            ? 0.5 * pRef + 0.5 * (perfs.reduce((acc, p) => acc + (cellP[p.cellIdx] ?? pRef), 0) / perfs.length)
            : pRef;
        const avgPerfSw =
          perfs.length > 0 ? perfs.reduce((acc, p) => acc + (cellSw[p.cellIdx] ?? sw), 0) / perfs.length : sw;
        const avgPerfTK =
          perfs.length > 0 ? perfs.reduce((acc, p) => acc + (cellTempK[p.cellIdx] ?? tempK), 0) / perfs.length : tempK;

        if (w.type === "PRODUCER") {
          const bhpLimit = w.operateMode === "BHP" ? w.targetValue : isField ? 1500.0 : 10000.0;
          const dP = Math.max(0.0, avgPerfP - bhpLimit);
          const perfRel = computeRelPerm(Math.max(sw, avgPerfSw));
          const muOilWell = computeMuOil(avgPerfTK);
          const mobility = perfRel.kro / Math.max(0.05, muOilWell * boi);
          const maxOil = totalWi * dP * mobility;
          const qOil = w.operateMode === "STO" ? Math.min(w.targetValue, maxOil) : maxOil;

          const perfMobW = perfRel.krw / muWat;
          const perfMobO = perfRel.kro / muOilWell;
          const effWaterCut = perfMobW + perfMobO > 0 ? Math.max(waterCut, perfMobW / (perfMobW + perfMobO)) : waterCut;

          const qWater = effWaterCut > 1e-4 ? (qOil * effWaterCut) / Math.max(1e-3, 1.0 - effWaterCut) : 0.0;
          const baseGor = deck.mode === "GEM" ? (isField ? 1.2 : 120.0) * (0.5 + vaporFrac) : isField ? 0.5 : 80.0;
          const qGas = qOil * baseGor;

          const actualBhp =
            w.operateMode === "STO" && qOil < maxOil && totalWi * mobility > 0
              ? avgPerfP - qOil / (totalWi * mobility)
              : bhpLimit;

          subOil += qOil * subDt;
          subWater += qWater * subDt;
          subGas += qGas * subDt;

          const qResTotalRate = boi * qOil + qWater;
          for (const perf of perfs) {
            const wFrac = totalWi > 0 ? perf.wi / totalWi : 1.0 / Math.max(1, perfs.length);
            cellWellResSource[perf.cellIdx] = (cellWellResSource[perf.cellIdx] ?? 0) - qResTotalRate * wFrac;
            cellWaterSource[perf.cellIdx] = (cellWaterSource[perf.cellIdx] ?? 0) - qWater * wFrac;
            cellProdResSink[perf.cellIdx] = (cellProdResSink[perf.cellIdx] ?? 0) + qResTotalRate * wFrac;
          }

          subSamples.push({
            wellName: w.name,
            type: w.type,
            oilRate: qOil,
            waterRate: qWater,
            gasRate: qGas,
            bhp: actualBhp,
          });
        } else {
          // INJECTOR
          const qInj =
            w.operateMode === "STW" || w.operateMode === "STEAM" || w.operateMode === "STO" || w.operateMode === "STG"
              ? Math.max(0.0, w.targetValue)
              : totalWi * Math.max(0.0, w.targetValue - avgPerfP) * 0.2;
          subWaterInj += qInj * subDt;

          for (const perf of perfs) {
            const wFrac = totalWi > 0 ? perf.wi / totalWi : 1.0 / Math.max(1, perfs.length);
            cellWellResSource[perf.cellIdx] = (cellWellResSource[perf.cellIdx] ?? 0) + qInj * wFrac;
            cellWaterSource[perf.cellIdx] = (cellWaterSource[perf.cellIdx] ?? 0) + qInj * wFrac;
          }

          if (
            deck.mode === "STARS" &&
            (w.operateMode === "STEAM" || w.injTemp !== undefined || w.steamQuality !== undefined)
          ) {
            const injTK = w.injTemp !== undefined ? toKelvin(w.injTemp, deck.tempUnit) : tempK + 180.0;
            const qual = Math.max(0.0, Math.min(1.0, w.steamQuality ?? 0.7));
            for (const perf of perfs) {
              const wFrac = totalWi > 0 ? perf.wi / totalWi : 1.0 / Math.max(1, perfs.length);
              const cellTK = cellTempK[perf.cellIdx] ?? tempK;
              const qHeatRate = isField
                ? qInj * wFrac * (350.0 * Math.max(0.0, ((injTK - cellTK) * 9.0) / 5.0) + qual * 3.5e5)
                : qInj * wFrac * (4.184e6 * Math.max(0.0, injTK - cellTK) + qual * 2.257e9);
              cellHeatSource[perf.cellIdx] = (cellHeatSource[perf.cellIdx] ?? 0) + qHeatRate;
              subSteamHeat += qHeatRate * subDt;
            }
          }

          subSamples.push({
            wellName: w.name,
            type: w.type,
            oilRate: 0.0,
            waterRate: -qInj,
            gasRate: 0.0,
            bhp: w.operateMode === "BHP" ? w.targetValue : avgPerfP + 500.0,
          });
        }
      }

      // STARS reaction kinetics (per-cell Arrhenius)
      let subRxnHeat = 0.0;
      const cellRxnHeatRate = new Float64Array(deck.mode === "STARS" && deck.reactions.length > 0 ? totalCells : 0);
      if (deck.mode === "STARS" && deck.reactions.length > 0) {
        const rGas = 8.314;
        for (let i = 0; i < totalCells; i++) {
          const tCellK = cellTempK[i] ?? tempK;
          const vCell = cellVBulk[i] ?? vBulkTotal / totalCells;
          let rxnRateSum = 0.0;
          for (const rxn of deck.reactions) {
            const ea = rxn.activationEnergy ?? 50000.0;
            const freq = rxn.frequencyFactor ?? 1.0e5;
            const dh = rxn.enthalpy ?? 2.0e5;
            const kArr = freq * Math.exp(-ea / Math.max(1.0, rGas * tCellK));
            rxnRateSum += Math.min(1.0e8 / totalCells, kArr * Math.abs(dh) * vCell * 1e-3);
          }
          cellRxnHeatRate[i] = rxnRateSum;
          subRxnHeat += rxnRateSum * subDt;
        }
        latestRxnHeat = subDt > 0 ? subRxnHeat / subDt : 0.0;
      }

      // Update GEM component molar inventory
      if (deck.mode === "GEM" && normComps.length > 0) {
        const molarWithdraw = subOil * (isField ? 1.8 : 8.0) + subGas * (isField ? 0.5 : 0.04);
        for (let idx = 0; idx < normComps.length; idx++) {
          const c = normComps[idx]!;
          const splitFrac =
            (1.0 - vaporFrac) * (flashX[idx] ?? c.moleFraction) + vaporFrac * (flashY[idx] ?? c.moleFraction);
          const cur = compMoles[c.name] ?? 0.0;
          compMoles[c.name] = Math.max(0.0, cur - molarWithdraw * splitFrac);
        }
      }

      // Global Material Balance & Dual-Porosity Baseline Update
      const netVoidage = boi * subOil + subWater - subWaterInj;
      const dtSafe = Math.max(1e-6, subDt);
      if (isDual) {
        const kMatrix = Math.max(1e-3, grid.permI * 0.05);
        const transferCoeff = (shapeFactor * cDarcyWell * kMatrix * vBulkTotal) / Math.max(0.1, muOil);
        const cMat = (vpMatrix * ct) / dtSafe;
        const cFrac = (vpFracture * ct) / dtSafe;
        const qNetRate = netVoidage / dtSafe;
        const rhsFrac = cFrac * pFracture - qNetRate;
        const rhsMat = cMat * pMatrix;
        const det = cMat * cFrac + transferCoeff * (cMat + cFrac);

        const nextPMat = ((cFrac + transferCoeff) * rhsMat + transferCoeff * rhsFrac) / Math.max(1e-12, det);
        const nextPFrac = ((cMat + transferCoeff) * rhsFrac + transferCoeff * rhsMat) / Math.max(1e-12, det);

        pMatrix = Math.max(minP, nextPMat);
        pFracture = Math.max(minP, nextPFrac);
        latestTransfer = transferCoeff * (pMatrix - pFracture);
        pres = (vpMatrix * pMatrix + vpFracture * pFracture) / Math.max(1e-3, vpMatrix + vpFracture);
      } else {
        const dP = netVoidage / Math.max(1e-3, vPore * ct);
        pres = Math.max(minP, pres - dP);
      }

      // 3D Two-Point Flux Approximation (TPFA) Pressure, Saturation, Dual-Porosity & Thermal Solve
      const faceTotalT = new Float64Array(nFaces);
      const faceWaterT = new Float64Array(nFaces);

      if (nFaces > 0) {
        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const geomT = faceGeomT[f] ?? 0.0;
          const upCell = (cellP[cA] ?? 0.0) >= (cellP[cB] ?? 0.0) ? cA : cB;
          const swUp = cellSw[upCell] ?? swc;
          const tUp = cellTempK[upCell] ?? initTK;
          const relUp = computeRelPerm(swUp);
          const muOilUp = computeMuOil(tUp);

          const tOil = geomT * (relUp.kro / Math.max(0.05, muOilUp * boi));
          const tWat = geomT * (relUp.krw / muWat);

          faceWaterT[f] = tWat;
          faceTotalT[f] = boi * tOil + tWat;
        }

        const diag = new Float64Array(totalCells);
        const rhs = new Float64Array(totalCells);
        const cellAlpha = new Float64Array(isDual ? totalCells : 0);
        const cellCMat = new Float64Array(isDual ? totalCells : 0);

        for (let i = 0; i < totalCells; i++) {
          if (isDual) {
            const kMatCell = Math.max(1e-3, (cellKx[i] ?? grid.permI) * 0.05);
            const muCell = computeMuOil(cellTempK[i] ?? initTK);
            const alpha = (shapeFactor * cDarcyWell * kMatCell * (cellVBulk[i] ?? 1.0)) / Math.max(0.1, muCell);
            const cMatCell = ((cellVpMat[i] ?? 1e-3) * ct) / dtSafe;
            const cFracCell = ((cellVpFrac[i] ?? 1e-3) * ct) / dtSafe;
            const effTransfer = (cMatCell * alpha) / Math.max(1e-12, cMatCell + alpha);

            cellAlpha[i] = alpha;
            cellCMat[i] = cMatCell;
            diag[i] = cFracCell + effTransfer;
            rhs[i] =
              cFracCell * (cellP[i] ?? initP) + effTransfer * (cellPMat[i] ?? initP) + (cellWellResSource[i] ?? 0.0);
          } else {
            const accum = ((cellVp[i] ?? vPoreCellDefault) * ct) / dtSafe;
            diag[i] = accum;
            rhs[i] = accum * (cellP[i] ?? initP) + (cellWellResSource[i] ?? 0.0);
          }
        }

        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const tTot = faceTotalT[f] ?? 0.0;
          diag[cA] = (diag[cA] ?? 0.0) + tTot;
          diag[cB] = (diag[cB] ?? 0.0) + tTot;
        }

        // Gauss-Seidel / damped SOR iterations for 3D elliptic pressure field
        const nIter = 12;
        for (let iter = 0; iter < nIter; iter++) {
          const offDiagSum = new Float64Array(totalCells);
          for (let f = 0; f < nFaces; f++) {
            const cA = faceCellA[f] ?? 0;
            const cB = faceCellB[f] ?? 0;
            const tTot = faceTotalT[f] ?? 0.0;
            offDiagSum[cA] = (offDiagSum[cA] ?? 0.0) + tTot * (cellP[cB] ?? 0.0);
            offDiagSum[cB] = (offDiagSum[cB] ?? 0.0) + tTot * (cellP[cA] ?? 0.0);
          }
          for (let i = 0; i < totalCells; i++) {
            const pNew = ((rhs[i] ?? 0.0) + (offDiagSum[i] ?? 0.0)) / Math.max(1e-9, diag[i] ?? 1.0);
            cellP[i] = Math.max(minP, 0.25 * (cellP[i] ?? initP) + 0.75 * pNew);
          }
        }

        // Anchor spatial average to global material balance pressure while preserving 3D TPFA gradients
        const targetMeanP = isDual ? pFracture : pres;
        let sumCellP = 0.0;
        for (let i = 0; i < totalCells; i++) sumCellP += cellP[i] ?? 0.0;
        const shiftP = targetMeanP - sumCellP / totalCells;
        for (let i = 0; i < totalCells; i++) {
          cellP[i] = Math.max(minP, (cellP[i] ?? initP) + shiftP);
        }

        // Update 3D Warren-Root matrix cell pressures
        if (isDual) {
          let sumMatP = 0.0;
          for (let i = 0; i < totalCells; i++) {
            const cMatCell = cellCMat[i] ?? 1.0;
            const alpha = cellAlpha[i] ?? 0.0;
            const nextMat =
              (cMatCell * (cellPMat[i] ?? initP) + alpha * (cellP[i] ?? pFracture)) / Math.max(1e-12, cMatCell + alpha);
            cellPMat[i] = Math.max(minP, nextMat);
            sumMatP += cellPMat[i] ?? 0.0;
          }
          const shiftMat = pMatrix - sumMatP / totalCells;
          for (let i = 0; i < totalCells; i++) {
            cellPMat[i] = Math.max(minP, (cellPMat[i] ?? initP) + shiftMat);
          }
        }

        // Explicit upwind 3D water saturation update
        const netWaterFlux = new Float64Array(totalCells);
        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const qWatAB = (faceWaterT[f] ?? 0.0) * ((cellP[cA] ?? 0.0) - (cellP[cB] ?? 0.0));
          netWaterFlux[cA] = (netWaterFlux[cA] ?? 0.0) - qWatAB;
          netWaterFlux[cB] = (netWaterFlux[cB] ?? 0.0) + qWatAB;
        }
        for (let i = 0; i < totalCells; i++) {
          const vpCell = isDual
            ? Math.max(cellVpFrac[i] ?? 1e-3, 0.25 * (cellVp[i] ?? vPoreCellDefault))
            : (cellVp[i] ?? vPoreCellDefault);
          const dSw = (((netWaterFlux[i] ?? 0.0) + (cellWaterSource[i] ?? 0.0)) * subDt) / Math.max(1e-3, vpCell);
          cellSw[i] = clamp((cellSw[i] ?? swc) + dSw, swc, maxSw);
        }
      } else {
        // Single-cell fallback (1x1x1)
        const targetMeanP = isDual ? pFracture : pres;
        cellP[0] = targetMeanP;
        if (isDual) cellPMat[0] = pMatrix;
        cellSw[0] = sw;
      }

      // Update STARS 3D thermal field (implicit conduction + upwind Darcy enthalpy convection)
      if (deck.mode === "STARS") {
        if (nFaces > 0) {
          const dT = new Float64Array(totalCells);
          const tDiag = new Float64Array(totalCells);
          const tRhs = new Float64Array(totalCells);
          const faceQConv = new Float64Array(nFaces);

          for (let i = 0; i < totalCells; i++) {
            const curDT = (cellTempK[i] ?? initTK) - initTK;
            dT[i] = curDT;
            const cap = cellHeatCap[i] ?? 1.0;
            const accum = cap / dtSafe;
            const lossCoeff = cap * 1e-4;
            const prodAdv = rhoCpFluid * (cellProdResSink[i] ?? 0.0) * tempDiffFactor;
            tDiag[i] = accum + lossCoeff + prodAdv;
            tRhs[i] = accum * curDT + ((cellHeatSource[i] ?? 0.0) + (cellRxnHeatRate[i] ?? 0.0)) / tempDiffFactor;
          }

          for (let f = 0; f < nFaces; f++) {
            const cA = faceCellA[f] ?? 0;
            const cB = faceCellB[f] ?? 0;
            const cond = (faceThermalCond[f] ?? 0.0) / tempDiffFactor;
            const qDarcyAB = (faceTotalT[f] ?? 0.0) * ((cellP[cA] ?? 0.0) - (cellP[cB] ?? 0.0));
            const qConvAB = rhoCpFluid * qDarcyAB;
            faceQConv[f] = qConvAB;

            tDiag[cA] = (tDiag[cA] ?? 0.0) + cond + Math.max(0.0, qConvAB);
            tDiag[cB] = (tDiag[cB] ?? 0.0) + cond + Math.max(0.0, -qConvAB);
          }

          for (let iter = 0; iter < 10; iter++) {
            const tOff = new Float64Array(totalCells);
            for (let f = 0; f < nFaces; f++) {
              const cA = faceCellA[f] ?? 0;
              const cB = faceCellB[f] ?? 0;
              const cond = (faceThermalCond[f] ?? 0.0) / tempDiffFactor;
              const qConvAB = faceQConv[f] ?? 0.0;
              tOff[cA] = (tOff[cA] ?? 0.0) + (cond + Math.max(0.0, -qConvAB)) * (dT[cB] ?? 0.0);
              tOff[cB] = (tOff[cB] ?? 0.0) + (cond + Math.max(0.0, qConvAB)) * (dT[cA] ?? 0.0);
            }
            for (let i = 0; i < totalCells; i++) {
              const nextDT = ((tRhs[i] ?? 0.0) + (tOff[i] ?? 0.0)) / Math.max(1e-9, tDiag[i] ?? 1.0);
              dT[i] = Math.max(0.0, 0.25 * (dT[i] ?? 0.0) + 0.75 * nextDT);
            }
          }

          let sumTK = 0.0;
          for (let i = 0; i < totalCells; i++) {
            const updatedTK = clamp(initTK + (dT[i] ?? 0.0), 200.0, 1200.0);
            cellTempK[i] = updatedTK;
            sumTK += updatedTK;
          }
          tempK = sumTK / totalCells;
        } else {
          const heatLoss = totalThermalCap * 1e-4 * (tempK - initTK) * subDt;
          const netHeat = subSteamHeat + subRxnHeat - heatLoss;
          tempK = clamp(tempK + netHeat / Math.max(1.0, totalThermalCap), 200.0, 1200.0);
          cellTempK[0] = tempK;
        }
      }

      stepOil += subOil;
      stepWater += subWater;
      stepGas += subGas;
      latestWells = subSamples;
    }

    cumOil += stepOil;
    cumWater += stepWater;
    cumGas += stepGas;

    const overallWc = cumOil + cumWater > 0 ? cumWater / (cumOil + cumWater) : 0.0;
    const cellTempsOut =
      deck.mode === "STARS" ? Array.from(cellTempK, (tk) => fromKelvin(tk, deck.tempUnit)) : undefined;
    const cellMatOut = isDual ? Array.from(cellPMat) : undefined;

    const stepRec: CmgStepRecord = {
      timeDays: currentDay,
      averagePressure: pres,
      averageTemperature: fromKelvin(tempK, deck.tempUnit),
      cumulativeOil: cumOil,
      cumulativeWater: cumWater,
      cumulativeGas: cumGas,
      waterCut: overallWc,
      wells: latestWells,
      cellPressures: Array.from(cellP),
      cellWaterSaturations: Array.from(cellSw),
      ...(cellTempsOut !== undefined ? { cellTemperatures: cellTempsOut } : {}),
      ...(cellMatOut !== undefined ? { cellMatrixPressures: cellMatOut } : {}),
      ...(deck.mode === "GEM"
        ? {
            zFactor: lastZ,
            vaporFraction: lastVaporFrac,
            componentMoles: { ...compMoles },
          }
        : {}),
      ...(deck.mode === "STARS" ? { reactionHeatRate: latestRxnHeat } : {}),
      ...(isDual
        ? {
            matrixPressure: pMatrix,
            fracturePressure: pFracture,
            matrixFractureTransferRate: latestTransfer,
          }
        : {}),
    };
    trajectory.push(stepRec);
  }

  const finalCellTemps =
    deck.mode === "STARS" ? Array.from(cellTempK, (tk) => fromKelvin(tk, deck.tempUnit)) : undefined;
  const finalCellMatP = isDual ? Array.from(cellPMat) : undefined;

  return {
    title: deck.title,
    mode: deck.mode,
    units: deck.units,
    ...(deck.eos !== undefined ? { eos: deck.eos } : {}),
    dualPorosity: grid.dualPorosity,
    dualPermeability: grid.dualPermeability,
    poreVolume: vPore,
    stoiip,
    initialPressure: initP,
    finalPressure: pres,
    initialTemperature: deck.initialTemp,
    finalTemperature: fromKelvin(tempK, deck.tempUnit),
    recoveryFactor: stoiip > 0 ? cumOil / stoiip : 0.0,
    cumulativeOilProduced: cumOil,
    cumulativeWaterProduced: cumWater,
    cumulativeGasProduced: cumGas,
    stepsCount: trajectory.length,
    trajectory,
    cellPressures: Array.from(cellP),
    cellWaterSaturations: Array.from(cellSw),
    ...(finalCellTemps !== undefined ? { cellTemperatures: finalCellTemps } : {}),
    ...(finalCellMatP !== undefined ? { cellMatrixPressures: finalCellMatP } : {}),
    ...(deck.mode === "GEM"
      ? {
          componentMoles: { ...compMoles },
          finalZFactor: lastZ,
          finalVaporFraction: lastVaporFrac,
        }
      : {}),
    ...(isDual
      ? {
          finalMatrixPressure: pMatrix,
          finalFracturePressure: pFracture,
        }
      : {}),
  };
}
