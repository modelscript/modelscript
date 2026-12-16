// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EclipseCompletion, EclipseDeck, EclipseRelPermEntry, EclipseWell } from "@modelscript/eclipse";
import { solveReservoirDepletion } from "@modelscript/eclipse/solvers";
import type { EconomicsAssumptions, WorkoverCandidate, WorkoverEvaluation } from "../types.js";
import { cloneEclipseDeck, computePeacemanWellIndex, getBblPerOilUnit, getMscfPerGasUnit } from "./utils.js";

function expandCompletionsByLayer(well: EclipseWell, deck: EclipseDeck): void {
  const nz = Math.max(1, deck.dimensions.nz);
  const expanded: EclipseCompletion[] = [];

  for (const c of well.completions) {
    const baseWi = c.wellIndex > 0 ? c.wellIndex : computePeacemanWellIndex(deck, c.diameter);
    const kStart = Math.max(1, Math.min(nz, c.k1 || 1));
    const kEnd = Math.max(kStart, Math.min(nz, c.k2 || kStart));
    const nLayers = kEnd - kStart + 1;
    const wiPerLayer = baseWi / nLayers;

    for (let k = kStart; k <= kEnd; k++) {
      expanded.push({
        ...c,
        k1: k,
        k2: k,
        wellIndex: wiPerLayer,
      });
    }
  }

  well.completions = expanded;
}

function buildAdjustedSwof(deck: EclipseDeck, krwFactor: number, kroFactor: number): EclipseRelPermEntry[] {
  if (deck.props.swof.length > 0) {
    return deck.props.swof.map((entry) => ({
      ...entry,
      krPhase: Math.min(1.0, Math.max(0.0, entry.krPhase * krwFactor)),
      krowPhase: Math.min(1.0, Math.max(0.0, entry.krowPhase * kroFactor)),
    }));
  }

  const swc = deck.solution.initialSwat ?? 0.2;
  const maxSw = 0.85;
  const points = 8;
  const table: EclipseRelPermEntry[] = [];
  for (let i = 0; i <= points; i++) {
    const frac = i / points;
    const sw = swc + frac * (maxSw - swc);
    const sNorm = frac;
    table.push({
      saturation: sw,
      krPhase: Math.min(1.0, Math.pow(sNorm, 2) * krwFactor),
      krowPhase: Math.min(1.0, Math.pow(1 - sNorm, 2) * kroFactor),
      pcPhase: 0,
    });
  }
  return table;
}

function applyWorkoverToDeck(deck: EclipseDeck, candidate: WorkoverCandidate): boolean {
  const well = deck.wells.get(candidate.wellName);
  if (!well) return false;

  const nz = Math.max(1, deck.dimensions.nz);

  if (well.completions.length === 0) {
    well.completions.push({
      wellName: well.name,
      i: well.i || 1,
      j: well.j || 1,
      k1: 1,
      k2: nz,
      status: "OPEN",
      satTable: 1,
      wellIndex: computePeacemanWellIndex(deck, 0.5),
      diameter: 0.5,
    });
  }

  switch (candidate.kind) {
    case "water-shutoff": {
      expandCompletionsByLayer(well, deck);
      const targets = new Set(
        candidate.targetLayers && candidate.targetLayers.length > 0 ? candidate.targetLayers : [nz],
      );
      let openCount = 0;
      for (const c of well.completions) {
        if (targets.has(c.k1)) {
          c.status = "SHUT";
        } else if (c.status === "OPEN") {
          openCount++;
        }
      }
      // Guarantee at least one non-target layer remains open so the well produces
      if (openCount === 0 && well.completions.length > 0) {
        well.completions[0]!.status = "OPEN";
      }
      // Eliminating watered-out thief layer relieves near-wellbore water blockage
      // and restores effective drawdown across remaining oil-bearing intervals.
      for (const c of well.completions) {
        if (c.status === "OPEN") {
          c.wellIndex *= 1.25;
        }
      }
      deck.props.swof = buildAdjustedSwof(deck, 0.42, 1.12);
      return true;
    }

    case "gas-shutoff": {
      expandCompletionsByLayer(well, deck);
      const targets = new Set(
        candidate.targetLayers && candidate.targetLayers.length > 0 ? candidate.targetLayers : [1],
      );
      let openCount = 0;
      for (const c of well.completions) {
        if (targets.has(c.k1)) {
          c.status = "SHUT";
        } else if (c.status === "OPEN") {
          openCount++;
        }
      }
      if (openCount === 0 && well.completions.length > 0) {
        well.completions[well.completions.length - 1]!.status = "OPEN";
      }
      for (const c of well.completions) {
        if (c.status === "OPEN") {
          c.wellIndex *= 1.18;
        }
      }
      deck.props.swof = buildAdjustedSwof(deck, 0.9, 1.14);
      if (deck.props.sgof.length > 0) {
        deck.props.sgof = deck.props.sgof.map((entry) => ({
          ...entry,
          krPhase: entry.krPhase * 0.45,
        }));
      }
      return true;
    }

    case "acidizing": {
      // Hawkins formula productivity ratio: (ln(re/rw) + s_before) / (ln(re/rw) + s_after)
      const lnReRw = 6.5;
      const assumedSkinBefore = 5.0;
      const skinAfter = candidate.skinAfter ?? -1.5;
      const multiplier = Math.max(0.2, (lnReRw + assumedSkinBefore) / Math.max(1.0, lnReRw + skinAfter));
      for (const c of well.completions) {
        if (c.wellIndex <= 0) {
          c.wellIndex = computePeacemanWellIndex(deck, c.diameter);
        }
        if (c.status === "OPEN") {
          c.wellIndex *= multiplier;
        }
      }
      return true;
    }

    case "reperforation": {
      expandCompletionsByLayer(well, deck);
      const targetLayers =
        candidate.targetLayers && candidate.targetLayers.length > 0
          ? candidate.targetLayers
          : Array.from({ length: nz }, (_, idx) => idx + 1);

      const existingByLayer = new Map<number, EclipseCompletion>();
      for (const c of well.completions) {
        existingByLayer.set(c.k1, c);
      }

      let addedOrOpened = 0;
      const refDiameter = well.completions[0]?.diameter ?? 0.5;
      const layerDefaultWi = computePeacemanWellIndex(deck, refDiameter) / nz;

      for (const layer of targetLayers) {
        if (layer < 1 || layer > nz) continue;
        const existing = existingByLayer.get(layer);
        if (existing) {
          if (existing.status === "SHUT") {
            existing.status = "OPEN";
            addedOrOpened++;
          }
        } else {
          well.completions.push({
            wellName: well.name,
            i: well.i || 1,
            j: well.j || 1,
            k1: layer,
            k2: layer,
            status: "OPEN",
            satTable: 1,
            wellIndex: layerDefaultWi,
            diameter: refDiameter,
          });
          addedOrOpened++;
        }
      }

      // If all target layers were already open, deep-penetrating reperforation improves shot density
      if (addedOrOpened === 0) {
        for (const c of well.completions) {
          if (c.status === "OPEN") {
            c.wellIndex *= 1.25;
          }
        }
      }
      return true;
    }
  }
}

/**
 * Evaluate and rank well intervention / workover candidates against a baseline simulation.
 */
export function evaluateWorkoverCandidates(
  baseDeck: EclipseDeck,
  candidates: WorkoverCandidate[],
  economics: EconomicsAssumptions,
  options?: { totalDays?: number; stepDays?: number },
): WorkoverEvaluation[] {
  const totalDays = options?.totalDays ?? 365;
  const stepDays = options?.stepDays ?? 30;

  const baseSim = solveReservoirDepletion(cloneEclipseDeck(baseDeck), {
    totalDays,
    stepDays,
  });

  const bblScale = getBblPerOilUnit(baseDeck);
  const mscfScale = getMscfPerGasUnit(baseDeck);
  const royalty = economics.royaltyFraction ?? 0.0;
  const tax = economics.taxRate ?? 0.0;
  const gasPrice = economics.gasPriceUsdPerMscf ?? 0.0;
  const waterOpex = economics.variableWaterOpexUsdPerBbl ?? 2.0;
  const discountRate = economics.discountRate ?? 0.1;

  const baseFinalWc = baseSim.trajectory[baseSim.trajectory.length - 1]?.waterCut ?? 0;

  const evaluations: WorkoverEvaluation[] = [];

  for (const candidate of candidates) {
    const candDeck = cloneEclipseDeck(baseDeck);
    const applied = applyWorkoverToDeck(candDeck, candidate);
    const candSim = applied ? solveReservoirDepletion(candDeck, { totalDays, stepDays }) : baseSim;

    const incrementalOilBbl = (candSim.cumulativeOilProduced - baseSim.cumulativeOilProduced) * bblScale;
    const candFinalWc = candSim.trajectory[candSim.trajectory.length - 1]?.waterCut ?? baseFinalWc;
    const waterCutDelta = candFinalWc - baseFinalWc;

    let discountedNet = 0;
    let cumUndiscountedNet = 0;
    let paybackDays = candidate.capexUsd <= 0 ? 0 : Number.POSITIVE_INFINITY;
    let prevDay = 0;
    let prevBaseOil = 0;
    let prevBaseWater = 0;
    let prevBaseGas = 0;
    let prevCandOil = 0;
    let prevCandWater = 0;
    let prevCandGas = 0;

    const nSteps = Math.min(baseSim.trajectory.length, candSim.trajectory.length);
    for (let i = 0; i < nSteps; i++) {
      const bStep = baseSim.trajectory[i]!;
      const cStep = candSim.trajectory[i]!;

      const dOilBbl = (cStep.cumulativeOil - prevCandOil - (bStep.cumulativeOil - prevBaseOil)) * bblScale;
      const dWaterBbl = (cStep.cumulativeWater - prevCandWater - (bStep.cumulativeWater - prevBaseWater)) * bblScale;
      const dGasMscf = (cStep.cumulativeGas - prevCandGas - (bStep.cumulativeGas - prevBaseGas)) * mscfScale;

      const grossRevDelta = (dOilBbl * economics.oilPriceUsdPerBbl + dGasMscf * gasPrice) * (1.0 - royalty);
      const opexDelta = dWaterBbl * waterOpex;
      const netBeforeTax = grossRevDelta - opexDelta;
      const netAfterTax = netBeforeTax > 0 ? netBeforeTax * (1.0 - tax) : netBeforeTax;

      const tYears = cStep.timeDays / 365.0;
      const df = 1.0 / Math.pow(1.0 + discountRate, tYears);
      discountedNet += netAfterTax * df;

      const prevCum = cumUndiscountedNet;
      cumUndiscountedNet += netAfterTax;
      if (
        !Number.isFinite(paybackDays) &&
        candidate.capexUsd > 0 &&
        cumUndiscountedNet >= candidate.capexUsd &&
        netAfterTax > 0
      ) {
        const frac = (candidate.capexUsd - prevCum) / netAfterTax;
        paybackDays = prevDay + Math.max(0, Math.min(1, frac)) * (cStep.timeDays - prevDay);
      }

      prevDay = cStep.timeDays;
      prevBaseOil = bStep.cumulativeOil;
      prevBaseWater = bStep.cumulativeWater;
      prevBaseGas = bStep.cumulativeGas;
      prevCandOil = cStep.cumulativeOil;
      prevCandWater = cStep.cumulativeWater;
      prevCandGas = cStep.cumulativeGas;
    }

    if (!Number.isFinite(paybackDays) && candidate.capexUsd > 0 && cumUndiscountedNet > 0 && totalDays > 0) {
      const avgDailyNet = cumUndiscountedNet / totalDays;
      paybackDays = candidate.capexUsd / avgDailyNet;
    }

    const npvUsd = -candidate.capexUsd + discountedNet;

    evaluations.push({
      candidateId: candidate.id,
      wellName: candidate.wellName,
      kind: candidate.kind,
      incrementalOilBbl,
      waterCutDelta,
      npvUsd,
      paybackDays,
      recommended: npvUsd > 0,
    });
  }

  evaluations.sort((a, b) => b.npvUsd - a.npvUsd);
  return evaluations;
}
