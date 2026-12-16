// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/reservoir — Infill Well Placement & Trajectory Optimization.
 *
 * Evaluates vertical, deviated, and horizontal infill well candidates in 3D ECLIPSE
 * reservoir grids, accounting for Discrete Fracture Network (DFN) intersection angles
 * (90 deg perpendicular maximizes fracture drainage efficiency), Peaceman completion
 * well indices, coupled 3D TPFA depletion via `solveReservoirDepletion`, and discounted
 * cash-flow NPV ranking.
 */

import {
  solveReservoirDepletion,
  type EclipseCompletion,
  type EclipseDeck,
  type EclipseWell,
} from "@modelscript/eclipse";
import type { EconomicsAssumptions, InfillPlacementResult, WellTrajectorySpec } from "../types.js";

interface CellCoord {
  i: number;
  j: number;
  k: number;
}

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * Steps along the 3D segment `(heelI, heelJ, heelK) -> (toeI, toeJ, toeK)` inside
 * `dimensions` and returns unique intersected 1-based `(i, j, k)` grid cells in order.
 */
function traceIntersectedCells(spec: WellTrajectorySpec, nx: number, ny: number, nz: number): CellCoord[] {
  const i0 = clampInt(spec.heelI, 1, nx);
  const j0 = clampInt(spec.heelJ, 1, ny);
  const k0 = clampInt(spec.heelK, 1, nz);
  const i1 = clampInt(spec.toeI, 1, nx);
  const j1 = clampInt(spec.toeJ, 1, ny);
  const k1 = clampInt(spec.toeK, 1, nz);

  const di = Math.abs(i1 - i0);
  const dj = Math.abs(j1 - j0);
  const dk = Math.abs(k1 - k0);
  const nSteps = Math.max(1, Math.max(di, dj, dk) * 4);

  const seen = new Set<string>();
  const cells: CellCoord[] = [];

  for (let s = 0; s <= nSteps; s++) {
    const t = s / nSteps;
    const ci = clampInt(i0 + t * (i1 - i0), 1, nx);
    const cj = clampInt(j0 + t * (j1 - j0), 1, ny);
    const ck = clampInt(k0 + t * (k1 - k0), 1, nz);
    const key = `${ci},${cj},${ck}`;
    if (!seen.has(key)) {
      seen.add(key);
      cells.push({ i: ci, j: cj, k: ck });
    }
  }

  return cells;
}

/**
 * Computes acute intersection angle in `[0, 90]` degrees between a trajectory
 * azimuth and the dominant DFN fracture strike.
 */
function computeFractureIntersectionAngleDeg(azimuthDeg: number, dfnStrikeDeg: number): number {
  const diff = Math.abs((((azimuthDeg - dfnStrikeDeg) % 180) + 180) % 180);
  return diff > 90 ? 180 - diff : diff;
}

/**
 * Deep-clones an `EclipseDeck` well map and mutable completion arrays so
 * `solveReservoirDepletion` runs never mutate the caller's `baseDeck`.
 */
function cloneEclipseDeck(deck: EclipseDeck): EclipseDeck {
  const clonedWells = new Map<string, EclipseWell>();
  for (const [name, well] of deck.wells.entries()) {
    clonedWells.set(name, {
      ...well,
      completions: well.completions.map((c) => ({ ...c })),
      ...(well.productionControl ? { productionControl: { ...well.productionControl } } : {}),
      ...(well.injectionControl ? { injectionControl: { ...well.injectionControl } } : {}),
    });
  }

  return {
    ...deck,
    dimensions: { ...deck.dimensions },
    phases: { ...deck.phases },
    grid: {
      ...deck.grid,
      ...(deck.grid.poroArray ? { poroArray: [...deck.grid.poroArray] } : {}),
      ...(deck.grid.permXArray ? { permXArray: [...deck.grid.permXArray] } : {}),
      ...(deck.grid.permYArray ? { permYArray: [...deck.grid.permYArray] } : {}),
      ...(deck.grid.permZArray ? { permZArray: [...deck.grid.permZArray] } : {}),
    },
    props: {
      ...deck.props,
      density: { ...deck.props.density },
      ...(deck.props.pvtw ? { pvtw: { ...deck.props.pvtw } } : {}),
      pvdo: deck.props.pvdo.map((p) => ({ ...p })),
      pvdg: deck.props.pvdg.map((p) => ({ ...p })),
      swof: deck.props.swof.map((s) => ({ ...s })),
      sgof: deck.props.sgof.map((s) => ({ ...s })),
    },
    solution: {
      ...deck.solution,
      ...(deck.solution.equil ? { equil: { ...deck.solution.equil } } : {}),
    },
    wells: clonedWells,
    timeSteps: [...deck.timeSteps],
    includes: [...deck.includes],
    rawKeywords: [...deck.rawKeywords],
  };
}

function inferProducerBhpLimit(deck: EclipseDeck): number {
  for (const well of deck.wells.values()) {
    if (well.productionControl && well.productionControl.status === "OPEN") {
      return well.productionControl.bhpLimit;
    }
  }
  const initP = deck.solution.initialPressure ?? 4000.0;
  return Math.max(250.0, initP * 0.45);
}

function computeCompletionWellIndex(
  deck: EclipseDeck,
  cell: CellCoord,
  spec: WellTrajectorySpec,
  totalCellsCompleted: number,
  fractureIntersectionAngleDeg: number,
): number {
  const isField = deck.units === "FIELD";
  const factor = isField ? 0.00708 : 0.00852;
  const nx = Math.max(1, deck.dimensions.nx);
  const ny = Math.max(1, deck.dimensions.ny);
  const dx = Math.max(1e-3, deck.grid.dx);
  const dy = Math.max(1e-3, deck.grid.dy);
  const dz = Math.max(1e-3, deck.grid.dz);

  const flatIdx = cell.i - 1 + (cell.j - 1) * nx + (cell.k - 1) * nx * ny;
  const kx = Math.max(1e-4, deck.grid.permXArray?.[flatIdx] ?? deck.grid.permX);
  const ky = Math.max(1e-4, deck.grid.permYArray?.[flatIdx] ?? deck.grid.permY);
  const kAvg = Math.sqrt(kx * ky);

  const ro = 0.28 * Math.sqrt(dx * dx + dy * dy) * 0.5;
  const rw = 0.25;
  const baseCellWi = (factor * kAvg * dz) / Math.log(Math.max(1.1, ro / rw));

  const angleRad = (fractureIntersectionAngleDeg * Math.PI) / 180.0;
  if (spec.kind === "vertical") {
    // Vertical wells do not cut laterally across vertical fracture swarms.
    return baseCellWi * 0.45;
  }

  const lateralPerCell =
    spec.lateralLengthFt > 0 ? Math.max(dz, spec.lateralLengthFt / Math.max(1, totalCellsCompleted)) : Math.max(dx, dz);
  const lengthRatio = Math.min(4.0, Math.max(1.0, lateralPerCell / dz));
  // Fracture drainage efficiency peaks when trajectory is perpendicular (90 deg) to DFN strike.
  const fractureEfficiency = 0.3 + 1.2 * Math.sin(angleRad);

  return baseCellWi * lengthRatio * fractureEfficiency;
}

function formatComdatSnippet(
  wellName: string,
  group: string,
  heel: CellCoord,
  refDepth: number,
  completions: EclipseCompletion[],
): string {
  const lines: string[] = [
    "WELSPECS",
    `  '${wellName}' '${group}' ${heel.i} ${heel.j} ${refDepth.toFixed(1)} 'OIL' /`,
    "/",
    "COMPDAT",
  ];
  for (const c of completions) {
    lines.push(
      `  '${wellName}' ${c.i} ${c.j} ${c.k1} ${c.k2} '${c.status}' ${c.satTable} ${c.wellIndex.toFixed(3)} ${c.diameter.toFixed(3)} /`,
    );
  }
  lines.push("/");
  return lines.join("\n");
}

function computeIncrementalNpv(
  baseTrajectory: ReturnType<typeof solveReservoirDepletion>["trajectory"],
  candTrajectory: ReturnType<typeof solveReservoirDepletion>["trajectory"],
  economics: EconomicsAssumptions,
  drillingCostUsd: number,
): number {
  const discountRate = economics.discountRate ?? 0.1;
  const royalty = economics.royaltyFraction ?? 0.0;
  const taxRate = economics.taxRate ?? 0.0;
  const gasPrice = economics.gasPriceUsdPerMscf ?? 0.0;
  const waterOpex = economics.variableWaterOpexUsdPerBbl ?? 0.0;

  let npv = -(economics.capexUsd + drillingCostUsd);
  let prevDay = 0;
  let prevBaseOil = 0;
  let prevCandOil = 0;
  let prevBaseWater = 0;
  let prevCandWater = 0;
  let prevBaseGas = 0;
  let prevCandGas = 0;

  const nSteps = Math.min(baseTrajectory.length, candTrajectory.length);
  for (let s = 0; s < nSteps; s++) {
    const baseStep = baseTrajectory[s]!;
    const candStep = candTrajectory[s]!;

    const incOil = candStep.cumulativeOil - prevCandOil - (baseStep.cumulativeOil - prevBaseOil);
    const incWater = candStep.cumulativeWater - prevCandWater - (baseStep.cumulativeWater - prevBaseWater);
    const incGas = candStep.cumulativeGas - prevCandGas - (baseStep.cumulativeGas - prevBaseGas);

    const dtYears = Math.max(0, candStep.timeDays - prevDay) / 365.0;
    const tMidYears = (candStep.timeDays + prevDay) / (2.0 * 365.0);

    const grossRev = incOil * economics.oilPriceUsdPerBbl + incGas * gasPrice;
    const netRev = grossRev * (1.0 - royalty);
    const opex = economics.fixedOpexUsdPerYear * dtYears + Math.max(0, incWater) * waterOpex;
    const preTax = netRev - opex;
    const afterTax = preTax > 0 ? preTax * (1.0 - taxRate) : preTax;
    const df = 1.0 / Math.pow(1.0 + discountRate, tMidYears);

    npv += afterTax * df;

    prevDay = candStep.timeDays;
    prevBaseOil = baseStep.cumulativeOil;
    prevCandOil = candStep.cumulativeOil;
    prevBaseWater = baseStep.cumulativeWater;
    prevCandWater = candStep.cumulativeWater;
    prevBaseGas = baseStep.cumulativeGas;
    prevCandGas = candStep.cumulativeGas;
  }

  return npv;
}

/**
 * Evaluates candidate vertical, deviated, and horizontal infill wells against a
 * base `EclipseDeck`, scores DFN intersection alignment, runs 3D depletion simulation,
 * computes incremental oil recovery & discounted NPV, and returns candidates ranked
 * descending by `npvUsd`.
 */
export function optimizeInfillPlacement(
  baseDeck: EclipseDeck,
  dfnStrikeDeg: number,
  candidates: WellTrajectorySpec[],
  economics: EconomicsAssumptions,
  options?: { totalDays?: number; stepDays?: number },
): InfillPlacementResult[] {
  const simOptions = {
    totalDays: options?.totalDays ?? 365.0,
    stepDays: options?.stepDays ?? 30.0,
  };

  const baseSim = solveReservoirDepletion(cloneEclipseDeck(baseDeck), simOptions);
  const nx = Math.max(1, baseDeck.dimensions.nx);
  const ny = Math.max(1, baseDeck.dimensions.ny);
  const nz = Math.max(1, baseDeck.dimensions.nz);
  const defaultBhpLimit = inferProducerBhpLimit(baseDeck);

  const results: InfillPlacementResult[] = candidates.map((spec) => {
    const cells = traceIntersectedCells(spec, nx, ny, nz);
    const fractureIntersectionAngleDeg = computeFractureIntersectionAngleDeg(spec.azimuthDeg, dfnStrikeDeg);

    const completions: EclipseCompletion[] = cells.map((cell) => ({
      wellName: spec.name,
      i: cell.i,
      j: cell.j,
      k1: cell.k,
      k2: cell.k,
      status: "OPEN",
      satTable: 1,
      wellIndex: computeCompletionWellIndex(baseDeck, cell, spec, cells.length, fractureIntersectionAngleDeg),
      diameter: 0.5,
    }));

    const heelCell = cells[0] ?? {
      i: clampInt(spec.heelI, 1, nx),
      j: clampInt(spec.heelJ, 1, ny),
      k: clampInt(spec.heelK, 1, nz),
    };
    const refDepth = baseDeck.grid.tops + (heelCell.k - 1) * baseDeck.grid.dz;
    const group = "INFILL";

    const candDeck = cloneEclipseDeck(baseDeck);
    const infillWell: EclipseWell = {
      name: spec.name,
      group,
      i: heelCell.i,
      j: heelCell.j,
      refDepth,
      preferredPhase: "OIL",
      completions,
      productionControl: {
        status: "OPEN",
        controlMode: "BHP",
        oilRate: 0,
        waterRate: 0,
        gasRate: 0,
        liquidRate: 0,
        bhpLimit: defaultBhpLimit,
      },
    };
    candDeck.wells.set(spec.name, infillWell);

    const candSim = solveReservoirDepletion(candDeck, simOptions);
    const incrementalOilBbl = candSim.cumulativeOilProduced - baseSim.cumulativeOilProduced;
    const npvUsd = computeIncrementalNpv(baseSim.trajectory, candSim.trajectory, economics, spec.drillingCostUsd);

    return {
      wellName: spec.name,
      kind: spec.kind,
      azimuthDeg: spec.azimuthDeg,
      fractureIntersectionAngleDeg,
      completedCells: cells.length,
      incrementalOilBbl,
      npvUsd,
      comdatSnippet: formatComdatSnippet(spec.name, group, heelCell, refDepth, completions),
      rank: 0,
    };
  });

  results.sort((a, b) => b.npvUsd - a.npvUsd);
  for (let i = 0; i < results.length; i++) {
    results[i]!.rank = i + 1;
  }

  return results;
}
