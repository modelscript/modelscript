// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EclipseDeck, EclipseWell } from "@modelscript/eclipse";
import type { ReservoirSimulationResult } from "@modelscript/eclipse/solvers";
import type { EconomicsAssumptions } from "../types.js";

const BBL_PER_SM3 = 6.289811;
const MSCF_PER_SM3 = 0.03531467;

export function getBblPerOilUnit(deck: EclipseDeck): number {
  return deck.units === "METRIC" ? BBL_PER_SM3 : 1.0;
}

export function getMscfPerGasUnit(deck: EclipseDeck): number {
  return deck.units === "METRIC" ? MSCF_PER_SM3 : 1.0;
}

export function cloneEclipseDeck(deck: EclipseDeck): EclipseDeck {
  const clonedWells = new Map<string, EclipseWell>();
  for (const [name, well] of deck.wells) {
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
      pvdo: deck.props.pvdo.map((e) => ({ ...e })),
      pvdg: deck.props.pvdg.map((e) => ({ ...e })),
      swof: deck.props.swof.map((e) => ({ ...e })),
      sgof: deck.props.sgof.map((e) => ({ ...e })),
    },
    solution: {
      ...deck.solution,
      ...(deck.solution.equil ? { equil: { ...deck.solution.equil } } : {}),
    },
    wells: clonedWells,
    timeSteps: [...deck.timeSteps],
    includes: [...deck.includes],
    ...(deck.includeGraph ? { includeGraph: [...deck.includeGraph] } : {}),
    ...(deck.compositional
      ? {
          compositional: {
            ...deck.compositional,
            components: [...deck.compositional.components],
            ...(deck.compositional.initialComposition
              ? { initialComposition: [...deck.compositional.initialComposition] }
              : {}),
          },
        }
      : {}),
    rawKeywords: [...deck.rawKeywords],
  };
}

export function computePeacemanWellIndex(deck: EclipseDeck, diameter: number): number {
  const isField = deck.units === "FIELD";
  const ro = 0.28 * Math.sqrt(deck.grid.dx * deck.grid.dx + deck.grid.dy * deck.grid.dy) * 0.5;
  const rw = (diameter || 0.5) / 2.0;
  const kAvg = Math.sqrt(Math.max(1e-4, deck.grid.permX) * Math.max(1e-4, deck.grid.permY));
  const factor = isField ? 0.00708 : 0.00852;
  return (factor * kAvg * deck.grid.dz) / Math.log(Math.max(1.1, ro / rw));
}

export function computeTrajectoryCashflowNpv(
  sim: ReservoirSimulationResult,
  deck: EclipseDeck,
  economics: EconomicsAssumptions,
  capexUsd: number,
  options?: {
    oilScale?: number;
    waterOpexPerBblOverride?: number;
    extraOpexPerOilBbl?: number;
  },
): number {
  const bblScale = getBblPerOilUnit(deck);
  const mscfScale = getMscfPerGasUnit(deck);
  const oilScale = options?.oilScale ?? 1.0;

  const royalty = economics.royaltyFraction ?? 0.0;
  const tax = economics.taxRate ?? 0.0;
  const gasPrice = economics.gasPriceUsdPerMscf ?? 0.0;
  const waterOpex = options?.waterOpexPerBblOverride ?? economics.variableWaterOpexUsdPerBbl ?? 2.0;
  const extraOpexPerOilBbl = options?.extraOpexPerOilBbl ?? 0.0;
  const discountRate = economics.discountRate ?? 0.1;

  let npv = -capexUsd;
  let prevDay = 0;
  let prevOil = 0;
  let prevWater = 0;
  let prevGas = 0;

  for (const step of sim.trajectory) {
    const dtDays = Math.max(0, step.timeDays - prevDay);
    const stepOilBbl = Math.max(0, step.cumulativeOil - prevOil) * bblScale * oilScale;
    const stepWaterBbl = Math.max(0, step.cumulativeWater - prevWater) * bblScale;
    const stepGasMscf = Math.max(0, step.cumulativeGas - prevGas) * mscfScale;

    const grossRevenue = (stepOilBbl * economics.oilPriceUsdPerBbl + stepGasMscf * gasPrice) * (1.0 - royalty);
    const stepOpex =
      economics.fixedOpexUsdPerYear * (dtDays / 365.0) + stepWaterBbl * waterOpex + stepOilBbl * extraOpexPerOilBbl;
    const netBeforeTax = grossRevenue - stepOpex;
    const netAfterTax = netBeforeTax > 0 ? netBeforeTax * (1.0 - tax) : netBeforeTax;

    const tYears = step.timeDays / 365.0;
    const df = 1.0 / Math.pow(1.0 + discountRate, tYears);
    npv += netAfterTax * df;

    prevDay = step.timeDays;
    prevOil = step.cumulativeOil;
    prevWater = step.cumulativeWater;
    prevGas = step.cumulativeGas;
  }

  return npv;
}
