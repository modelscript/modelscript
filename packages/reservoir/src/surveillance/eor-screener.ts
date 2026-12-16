// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EclipseDeck, EclipseRelPermEntry } from "@modelscript/eclipse";
import { solveReservoirDepletion } from "@modelscript/eclipse/solvers";
import type { EconomicsAssumptions, EorStrategyResult } from "../types.js";
import { cloneEclipseDeck, computePeacemanWellIndex, computeTrajectoryCashflowNpv, getBblPerOilUnit } from "./utils.js";

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function estimateHeterogeneityFactor(deck: EclipseDeck): number {
  const isDual = Boolean(
    deck.grid.dualPorosity || deck.grid.dualPermeability || (deck.grid.sigma && deck.grid.sigma > 0),
  );
  let kContrast = 1.0;

  if (deck.grid.permXArray && deck.grid.permXArray.length > 1) {
    let kMin = Number.POSITIVE_INFINITY;
    let kMax = 0;
    for (const k of deck.grid.permXArray) {
      if (k > 0) {
        if (k < kMin) kMin = k;
        if (k > kMax) kMax = k;
      }
    }
    if (Number.isFinite(kMin) && kMin > 0) {
      kContrast = Math.max(kContrast, kMax / kMin);
    }
  }
  const kz = Math.max(1e-3, deck.grid.permZ);
  const kx = Math.max(1e-3, deck.grid.permX);
  kContrast = Math.max(kContrast, kx / kz);

  const base = isDual ? 0.55 : 0.12;
  const contrastTerm = Math.min(0.4, 0.14 * Math.log10(Math.max(1.0, kContrast)));
  return clamp(base + contrastTerm, 0.1, 0.95);
}

function ensureActiveInjector(deck: EclipseDeck, fluidType: "WATER" | "GAS", defaultRateBpd: number): void {
  let hasInjector = false;
  for (const w of deck.wells.values()) {
    if (w.injectionControl) {
      w.injectionControl.status = "OPEN";
      w.injectionControl.fluidType = fluidType;
      if (w.injectionControl.rate <= 0) {
        w.injectionControl.rate = defaultRateBpd;
      }
      hasInjector = true;
    }
  }

  if (!hasInjector) {
    const refPres = deck.solution.initialPressure ?? 3500;
    deck.wells.set("EOR_INJ1", {
      name: "EOR_INJ1",
      group: "G1",
      i: 1,
      j: 1,
      refDepth: deck.grid.tops || 7000,
      preferredPhase: fluidType,
      completions: [
        {
          wellName: "EOR_INJ1",
          i: 1,
          j: 1,
          k1: 1,
          k2: Math.max(1, deck.dimensions.nz),
          status: "OPEN",
          satTable: 1,
          wellIndex: computePeacemanWellIndex(deck, 0.5),
          diameter: 0.5,
        },
      ],
      injectionControl: {
        fluidType,
        status: "OPEN",
        controlMode: "RATE",
        rate: defaultRateBpd,
        bhpLimit: refPres * 1.35,
      },
    });
  }
}

function buildEorSwof(
  deck: EclipseDeck,
  maxSwTarget: number,
  krwScale: number,
  kroScale: number,
): EclipseRelPermEntry[] {
  const swc = deck.solution.initialSwat ?? deck.props.swof[0]?.saturation ?? 0.2;
  const clampedMaxSw = Math.max(swc + 0.15, Math.min(0.95, maxSwTarget));

  if (deck.props.swof.length >= 2) {
    const origMin = deck.props.swof[0]!.saturation;
    const origMax = deck.props.swof[deck.props.swof.length - 1]!.saturation;
    const origSpan = Math.max(1e-4, origMax - origMin);
    const newSpan = clampedMaxSw - origMin;

    return deck.props.swof.map((entry) => {
      const frac = (entry.saturation - origMin) / origSpan;
      return {
        saturation: origMin + frac * newSpan,
        krPhase: clamp(entry.krPhase * krwScale, 0, 1),
        krowPhase: clamp(entry.krowPhase * kroScale, 0, 1),
        pcPhase: entry.pcPhase,
      };
    });
  }

  const points = 8;
  const table: EclipseRelPermEntry[] = [];
  for (let i = 0; i <= points; i++) {
    const sNorm = i / points;
    table.push({
      saturation: swc + sNorm * (clampedMaxSw - swc),
      krPhase: clamp(Math.pow(sNorm, 2) * krwScale, 0, 1),
      krowPhase: clamp(Math.pow(1 - sNorm, 2) * kroScale, 0, 1),
      pcPhase: 0,
    });
  }
  return table;
}

function scaleOilViscosity(deck: EclipseDeck, factor: number): void {
  if (deck.props.pvdo.length === 0) {
    const p = deck.solution.initialPressure ?? 3500;
    deck.props.pvdo = [
      { pressure: 500, fvf: 1.1, viscosity: Math.max(0.25, 1.5 * factor) },
      { pressure: p, fvf: 1.25, viscosity: Math.max(0.25, 1.0 * factor) },
    ];
    return;
  }
  deck.props.pvdo = deck.props.pvdo.map((e) => ({
    ...e,
    viscosity: Math.max(0.2, e.viscosity * factor),
  }));
}

function evaluateSingleEorRun(
  deck: EclipseDeck,
  economics: EconomicsAssumptions,
  capexUsd: number,
  extraOpexPerOilBbl: number,
  sweepEfficiency: number,
  fractureBypassRatio: number,
  strategy: EorStrategyResult["strategy"],
  totalDays: number,
  stepDays: number,
  wagRatio?: number,
): EorStrategyResult {
  const sim = solveReservoirDepletion(deck, { totalDays, stepDays });
  const bblScale = getBblPerOilUnit(deck);
  const stoiipBbl = sim.stoiip * bblScale;

  // Couple volumetric sweep efficiency (penalized by fracture bypass) to recovery
  const sweepMultiplier = 0.55 + 0.55 * sweepEfficiency;
  const cumulativeOilBbl = Math.min(stoiipBbl * 0.95, sim.cumulativeOilProduced * bblScale * sweepMultiplier);
  const recoveryFactor = stoiipBbl > 0 ? cumulativeOilBbl / stoiipBbl : 0;

  const npvUsd = computeTrajectoryCashflowNpv(sim, deck, economics, capexUsd, {
    oilScale: sweepMultiplier,
    extraOpexPerOilBbl,
  });

  return {
    strategy,
    ...(wagRatio !== undefined ? { wagRatio } : {}),
    cumulativeOilBbl,
    recoveryFactor,
    sweepEfficiency,
    fractureBypassRatio,
    capexUsd,
    npvUsd,
    rank: 0,
  };
}

/**
 * Screen EOR / IOR strategies ("waterflood", "miscible-co2", "wag", "thermal-steam")
 * across recovery factor, sweep efficiency, fracture bypass, and discounted NPV.
 */
export function screenEorStrategies(
  baseDeck: EclipseDeck,
  economics: EconomicsAssumptions,
  options?: { totalDays?: number; stepDays?: number; wagRatios?: number[] },
): EorStrategyResult[] {
  const totalDays = options?.totalDays ?? 730;
  const stepDays = options?.stepDays ?? 30;
  const wagRatios = options?.wagRatios && options.wagRatios.length > 0 ? options.wagRatios : [0.5, 1.0, 2.0];

  const baseProbe = solveReservoirDepletion(cloneEclipseDeck(baseDeck), {
    totalDays: stepDays,
    stepDays,
  });
  const bblScale = getBblPerOilUnit(baseDeck);
  const stoiipBbl = Math.max(1, baseProbe.stoiip * bblScale);
  const defaultInjRate = Math.max(100, (stoiipBbl * 0.002) / bblScale);

  const hetFactor = estimateHeterogeneityFactor(baseDeck);
  const muO = baseDeck.props.pvdo[0]?.viscosity ?? 1.2;
  const muW = baseDeck.props.pvtw?.muw ?? 0.5;
  const mobilityRatio = 0.4 / Math.max(0.1, muW) / (0.8 / Math.max(0.1, muO));
  const baseMaxSw = baseDeck.props.swof[baseDeck.props.swof.length - 1]?.saturation ?? 0.85;

  const results: EorStrategyResult[] = [];

  // 1. Waterflood
  {
    const deck = cloneEclipseDeck(baseDeck);
    ensureActiveInjector(deck, "WATER", defaultInjRate);
    const fractureBypassRatio = clamp(
      0.14 + 0.48 * hetFactor + 0.06 * Math.min(2.0, Math.max(0, mobilityRatio - 1.0)),
      0.08,
      0.8,
    );
    const sweepEfficiency = clamp(
      (1.0 - 0.55 * fractureBypassRatio) * Math.max(0.4, 1.0 / (1.0 + 0.14 * Math.max(0, mobilityRatio - 1.0))),
      0.25,
      0.9,
    );
    deck.props.swof = buildEorSwof(deck, baseMaxSw, 1.0 + 0.35 * hetFactor, 1.0);
    const capexUsd = economics.capexUsd;
    results.push(
      evaluateSingleEorRun(
        deck,
        economics,
        capexUsd,
        1.5,
        sweepEfficiency,
        fractureBypassRatio,
        "waterflood",
        totalDays,
        stepDays,
      ),
    );
  }

  // 2. Miscible CO2
  {
    const deck = cloneEclipseDeck(baseDeck);
    ensureActiveInjector(deck, "GAS", defaultInjRate);
    const fractureBypassRatio = clamp(0.08 + 0.28 * hetFactor, 0.05, 0.65);
    const sweepEfficiency = clamp((1.0 - 0.42 * fractureBypassRatio) * 0.82, 0.35, 0.92);
    deck.props.swof = buildEorSwof(deck, Math.min(0.94, baseMaxSw + 0.1), 0.85, 1.1);
    scaleOilViscosity(deck, 0.48);
    const capexUsd = economics.capexUsd * 1.35 + stoiipBbl * 1.2;
    results.push(
      evaluateSingleEorRun(
        deck,
        economics,
        capexUsd,
        6.5,
        sweepEfficiency,
        fractureBypassRatio,
        "miscible-co2",
        totalDays,
        stepDays,
      ),
    );
  }

  // 3. WAG (sweep wagRatios to pick optimal sweep/NPV)
  {
    let bestWag: EorStrategyResult | undefined;
    for (const wagRatio of wagRatios) {
      const deck = cloneEclipseDeck(baseDeck);
      ensureActiveInjector(deck, "WATER", defaultInjRate);

      // Optimal WAG mobility control peaks around water-to-gas ratio ~ 1.0
      const balance = Math.exp(-0.5 * Math.pow(Math.log(Math.max(0.1, wagRatio)) / 0.85, 2));
      const fractureBypassRatio = clamp(0.04 + 0.16 * hetFactor + 0.07 * (1.0 - balance), 0.03, 0.55);
      const sweepEfficiency = clamp((1.0 - 0.35 * fractureBypassRatio) * (0.76 + 0.16 * balance), 0.4, 0.95);

      deck.props.swof = buildEorSwof(
        deck,
        Math.min(0.94, baseMaxSw + 0.06 + 0.06 * balance),
        0.6 + 0.15 * (1.0 - balance),
        1.08 + 0.08 * balance,
      );
      scaleOilViscosity(deck, 0.5 + 0.15 * (1.0 - balance));

      const capexUsd = economics.capexUsd * 1.28 + stoiipBbl * 0.9;
      const extraOpex = 4.2 + 1.4 / Math.max(0.25, wagRatio);
      const candidate = evaluateSingleEorRun(
        deck,
        economics,
        capexUsd,
        extraOpex,
        sweepEfficiency,
        fractureBypassRatio,
        "wag",
        totalDays,
        stepDays,
        wagRatio,
      );

      if (
        !bestWag ||
        candidate.npvUsd > bestWag.npvUsd ||
        (candidate.npvUsd === bestWag.npvUsd && candidate.sweepEfficiency > bestWag.sweepEfficiency)
      ) {
        bestWag = candidate;
      }
    }
    if (bestWag) {
      results.push(bestWag);
    }
  }

  // 4. Thermal Steam
  {
    const deck = cloneEclipseDeck(baseDeck);
    ensureActiveInjector(deck, "WATER", defaultInjRate);
    const fractureBypassRatio = clamp(0.16 + 0.52 * hetFactor, 0.1, 0.85);
    const viscosityBenefit = muO > 5.0 ? 0.82 : muO > 2.0 ? 0.68 : 0.54;
    const sweepEfficiency = clamp((1.0 - 0.52 * fractureBypassRatio) * viscosityBenefit, 0.22, 0.85);
    deck.props.swof = buildEorSwof(
      deck,
      Math.min(0.9, baseMaxSw + 0.05),
      1.0 + 0.25 * hetFactor,
      muO > 5.0 ? 1.15 : 0.95,
    );
    scaleOilViscosity(deck, muO > 5.0 ? 0.18 : 0.6);
    const capexUsd = economics.capexUsd * 1.65 + stoiipBbl * 2.0;
    results.push(
      evaluateSingleEorRun(
        deck,
        economics,
        capexUsd,
        11.0,
        sweepEfficiency,
        fractureBypassRatio,
        "thermal-steam",
        totalDays,
        stepDays,
      ),
    );
  }

  results.sort((a, b) => b.npvUsd - a.npvUsd);
  for (let i = 0; i < results.length; i++) {
    results[i]!.rank = i + 1;
  }

  return results;
}
