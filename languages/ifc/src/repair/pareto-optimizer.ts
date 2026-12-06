// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Multi-Objective Building Envelope Pareto Optimizer.
 *
 * Sweeps candidate glazing (`Pset_WindowCommon.ThermalTransmittance`), opaque wall
 * insulation (`Pset_WallCommon.ThermalTransmittance`), and WWR scaling factors,
 * evaluates each design via `lowerIfcToThermalDae` (heating/cooling energy proxy),
 * retrofit embodied carbon (kgCO2e), and retrofit cost ($), gates feasibility via
 * `verifyIfcBuildingCodes` (`envelope`, `egress`, `fire`), computes the 3-objective
 * non-dominated Pareto front, and applies the utopia-closest solution via `writeback.ts`.
 */

import { lowerIfcToThermalDae } from "../dae/thermal-lowerer.js";
import { extractParamList, extractParamNumber, extractParamRef } from "../ifc-utils.js";
import { indexIfcDocument } from "../indexing.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcVerificationWitness } from "../types.js";
import {
  extractCodeFactsFromIndex,
  resolveCodeThresholds,
  verifyIfcBuildingCodes,
  type CodeThresholds,
  type ResolvedCodeThresholds,
} from "../verification/index.js";
import { resizeIfcElement, updateIfcPropertyValue } from "../writeback.js";

const DEFAULT_WINDOW_U_VALUES = [0.8, 1.1, 1.3, 1.8] as const;
const DEFAULT_WALL_U_VALUES = [0.15, 0.22, 0.3, 0.4] as const;
const DEFAULT_WWR_SCALE_FACTORS = [0.35, 0.5, 0.75, 1.0] as const;

/** Options configuring {@link optimizeIfcEnvelopePareto}. */
export interface ParetoOptimizerOptions {
  /** Candidate window thermal transmittance values (W/m²K) to sweep. */
  windowUValues?: number[] | undefined;
  /** Candidate external wall thermal transmittance values (W/m²K) to sweep. */
  wallUValues?: number[] | undefined;
  /** Candidate WWR area scaling factors relative to baseline window area. */
  wwrScaleFactors?: number[] | undefined;
  /** Building-code thresholds for feasibility gating (`envelope`, `egress`, `fire`). */
  thresholds?: CodeThresholds | undefined;
  /** Outdoor design temperature in Kelvin for `lowerIfcToThermalDae` (default: `283.15` K). */
  outdoorTempK?: number | undefined;
  /** Equivalent full-load heating/cooling hours per year (default: `2200`). */
  equivalentFullLoadHours?: number | undefined;
  /** Annual solar irradiation proxy in kWh/(m²·yr) on glazed area (default: `650`). */
  annualSolarIrradianceKwhM2?: number | undefined;
  /** Whether to run Z3 subprocess during feasibility gating (default: `false`). */
  useZ3?: boolean | undefined;
}

/** Three minimization objectives evaluated for each envelope retrofit candidate. */
export interface IfcParetoObjectives {
  /** Annual heating/cooling thermal energy proxy (kWh/yr) from `lowerIfcToThermalDae`. */
  annualEnergyKwh: number;
  /** Retrofit embodied carbon footprint (kgCO2e). */
  embodiedCarbonKgCo2e: number;
  /** Estimated retrofit capital expenditure (USD). */
  retrofitCostUsd: number;
}

/** Single evaluated design candidate in the envelope retrofit sweep. */
export interface IfcParetoCandidate {
  id: string;
  windowU: number;
  wallU: number;
  wwrScaleFactor: number;
  wwr: number;
  totalExternalWallAreaM2: number;
  totalExternalWindowAreaM2: number;
  totalConductanceWPerK: number;
  totalDesignHeatFluxW: number;
  objectives: IfcParetoObjectives;
  feasible: boolean;
  envelopePassed: boolean;
  egressPassed: boolean;
  firePassed: boolean;
  witnesses: IfcVerificationWitness[];
  utopiaDistance?: number | undefined;
}

/** Result returned by {@link optimizeIfcEnvelopePareto}. */
export interface IfcParetoResult {
  candidates: IfcParetoCandidate[];
  paretoFront: IfcParetoCandidate[];
  recommended: IfcParetoCandidate;
  recommendedText: string;
  gatingMode: "full" | "envelope-fallback" | "unconstrained-fallback";
  baseline: {
    windowU: number;
    wallU: number;
    wwr: number;
    totalExternalWallAreaM2: number;
    totalExternalWindowAreaM2: number;
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function findPropertyPsetName(
  index: IfcDocumentIndex,
  entityId: number,
  propCandidates: string[],
  fallbackPset: string,
): string {
  const psets = index.propertySetsByElementId.get(entityId) ?? [];
  const lowerTargets = new Set(propCandidates.map((p) => p.toLowerCase()));
  for (const pset of psets) {
    for (const [key, prop] of Object.entries(pset.properties)) {
      if (lowerTargets.has(key.toLowerCase()) || lowerTargets.has(prop.name.toLowerCase())) {
        return pset.name;
      }
    }
  }
  return fallbackPset;
}

function findOpeningIdsForFiller(index: IfcDocumentIndex, fillerId: number): number[] {
  const ids: number[] = [];
  for (const [opId, fillIds] of index.fillsByOpeningId) {
    if (fillIds.includes(fillerId)) ids.push(opId);
  }
  return ids;
}

function extractFirstWindowExtrusionDims(
  index: IfcDocumentIndex,
  ent: IfcEntityRecord,
): { width?: number | undefined; height?: number | undefined } {
  const shapeId = extractParamRef(ent.args[6]);
  const shapeEnt = shapeId !== undefined ? index.entitiesById.get(shapeId) : undefined;
  if (!shapeEnt) return {};
  for (const repRef of extractParamList(shapeEnt.args[2])) {
    const repId = extractParamRef(repRef);
    const repEnt = repId !== undefined ? index.entitiesById.get(repId) : undefined;
    if (!repEnt) continue;
    for (const itemRef of extractParamList(repEnt.args[3])) {
      const itemId = extractParamRef(itemRef);
      const itemEnt = itemId !== undefined ? index.entitiesById.get(itemId) : undefined;
      if (!itemEnt || itemEnt.type !== "IFCEXTRUDEDAREASOLID") continue;
      const height = extractParamNumber(itemEnt.args[3]);
      const profId = extractParamRef(itemEnt.args[0]);
      const profEnt = profId !== undefined ? index.entitiesById.get(profId) : undefined;
      const width =
        profEnt && profEnt.type === "IFCRECTANGLEPROFILEDEF" ? extractParamNumber(profEnt.args[3]) : undefined;
      return { width, height };
    }
  }
  return {};
}

function applyWwrScale(text: string, wwrScaleFactor: number): string {
  if (Math.abs(wwrScaleFactor - 1.0) < 1e-9) return text;
  const index = indexIfcDocument(text);
  const facts = extractCodeFactsFromIndex(index);
  if (facts.externalWindows.length === 0) return text;

  const linearScale = Math.sqrt(Math.max(0.05, wwrScaleFactor));
  const lenScale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  let updated = text;

  for (const win of facts.externalWindows) {
    const winEnt = index.entitiesById.get(win.entityId);
    if (!winEnt) continue;
    const extDims = extractFirstWindowExtrusionDims(index, winEnt);
    const curH = (extractParamNumber(winEnt.args[8]) ?? extDims.height ?? 1.5 / lenScale) * lenScale;
    const curW = (extractParamNumber(winEnt.args[9]) ?? extDims.width ?? 2.0 / lenScale) * lenScale;
    const newW = Math.max(0.3, round4(curW * linearScale));
    const newH = Math.max(0.3, round4(curH * linearScale));

    const res = resizeIfcElement(updated, win.entityId, { width: newW, height: newH });
    updated = res.text;

    for (const opId of findOpeningIdsForFiller(index, win.entityId)) {
      const opRes = resizeIfcElement(updated, opId, { width: newW, depth: newH });
      updated = opRes.text;
    }
  }

  return updated;
}

function applyEnvelopeUValues(text: string, windowU: number, wallU: number): string {
  let updated = text;
  const index = indexIfcDocument(updated);
  const facts = extractCodeFactsFromIndex(index);

  for (const win of facts.externalWindows) {
    const psetName = findPropertyPsetName(index, win.entityId, ["ThermalTransmittance", "UValue"], "Pset_WindowCommon");
    updated = updateIfcPropertyValue(
      updated,
      win.entityId,
      psetName,
      "ThermalTransmittance",
      windowU,
      "IFCTHERMALTRANSMITTANCEMEASURE",
    ).text;
  }

  for (const wall of facts.externalWalls) {
    const psetName = findPropertyPsetName(index, wall.entityId, ["ThermalTransmittance", "UValue"], "Pset_WallCommon");
    updated = updateIfcPropertyValue(
      updated,
      wall.entityId,
      psetName,
      "ThermalTransmittance",
      wallU,
      "IFCTHERMALTRANSMITTANCEMEASURE",
    ).text;
  }

  return updated;
}

function evaluateObjectives(
  daeResult: ReturnType<typeof lowerIfcToThermalDae>,
  totalWallAreaM2: number,
  totalWindowAreaM2: number,
  windowU: number,
  wallU: number,
  wwrScaleFactor: number,
  baselineWindowU: number,
  baselineWallU: number,
  equivalentFullLoadHours: number,
  annualSolarIrradianceKwhM2: number,
): IfcParetoObjectives {
  let weightedDeltaTSum = 0;

  for (const zone of daeResult.zones) {
    weightedDeltaTSum +=
      zone.totalConductanceWPerK * Math.max(4.0, Math.abs(zone.initialTempK - daeResult.outdoorTempK));
  }

  // Conduction load proxy driven directly by DAEBuilder thermal network conductances
  const effectiveConductionKw = weightedDeltaTSum / 1000;
  const conductionEnergyKwh = effectiveConductionKw * equivalentFullLoadHours;

  // Solar gain & glazing cooling/heating balance proxy:
  // Triple low-e glazing (lower U) rejects excess summer cooling load while retaining passive heat.
  const shgc = Math.min(0.75, Math.max(0.24, 0.22 + 0.14 * windowU));
  const netCoolingSolarPenalty = 0.42 * shgc * totalWindowAreaM2 * annualSolarIrradianceKwhM2;
  const annualEnergyKwh = round2(Math.max(1.0, conductionEnergyKwh + netCoolingSolarPenalty));

  // Embodied carbon (kgCO2e): glazing assembly + exterior wall insulation thickness delta
  const glazingCarbonPerM2 = 24.0 + Math.max(0, 2.2 - windowU) * 32.0;
  const windowEmbodiedCarbon = totalWindowAreaM2 * glazingCarbonPerM2;

  const deltaRWall = Math.max(0, 1 / Math.max(0.05, wallU) - 1 / Math.max(0.1, baselineWallU));
  const wallInsulationCarbon = totalWallAreaM2 * deltaRWall * 9.5;
  const framingAdjustmentCarbon = Math.abs(wwrScaleFactor - 1.0) > 1e-6 ? totalWindowAreaM2 * 6.0 : 0;
  const embodiedCarbonKgCo2e = round2(windowEmbodiedCarbon + wallInsulationCarbon + framingAdjustmentCarbon);

  // Retrofit cost ($): glazing unit replacement + insulation retrofit + opening reframing
  const windowCostPerM2 =
    windowU < baselineWindowU - 1e-6 || Math.abs(wwrScaleFactor - 1.0) > 1e-6
      ? 240.0 + Math.max(0, 2.2 - windowU) * 260.0
      : 40.0;
  const windowCost = totalWindowAreaM2 * windowCostPerM2;

  const wallRetrofitCostPerM2 = wallU < baselineWallU - 1e-6 ? 25.0 + deltaRWall * 42.0 : 0.0;
  const wallCost = totalWallAreaM2 * wallRetrofitCostPerM2;

  const reframingCost = Math.abs(wwrScaleFactor - 1.0) > 1e-6 ? 350.0 : 0.0;
  const retrofitCostUsd = round2(windowCost + wallCost + reframingCost);

  return {
    annualEnergyKwh,
    embodiedCarbonKgCo2e,
    retrofitCostUsd,
  };
}

/** Returns `true` if candidate `a` strictly Pareto-dominates candidate `b` (minimization). */
function strictlyDominates(a: IfcParetoObjectives, b: IfcParetoObjectives): boolean {
  const noWorse =
    a.annualEnergyKwh <= b.annualEnergyKwh &&
    a.embodiedCarbonKgCo2e <= b.embodiedCarbonKgCo2e &&
    a.retrofitCostUsd <= b.retrofitCostUsd;
  if (!noWorse) return false;
  return (
    a.annualEnergyKwh < b.annualEnergyKwh ||
    a.embodiedCarbonKgCo2e < b.embodiedCarbonKgCo2e ||
    a.retrofitCostUsd < b.retrofitCostUsd
  );
}

function computeParetoFront(pool: IfcParetoCandidate[]): IfcParetoCandidate[] {
  const front: IfcParetoCandidate[] = [];
  for (let i = 0; i < pool.length; i++) {
    const cand = pool[i]!;
    let dominated = false;
    for (let j = 0; j < pool.length; j++) {
      if (i === j) continue;
      if (strictlyDominates(pool[j]!.objectives, cand.objectives)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) {
      front.push(cand);
    }
  }
  return front;
}

function selectUtopiaClosest(front: IfcParetoCandidate[]): IfcParetoCandidate {
  if (front.length === 1) {
    front[0]!.utopiaDistance = 0;
    return front[0]!;
  }

  let minE = Infinity;
  let maxE = -Infinity;
  let minC = Infinity;
  let maxC = -Infinity;
  let minCost = Infinity;
  let maxCost = -Infinity;

  for (const c of front) {
    const o = c.objectives;
    if (o.annualEnergyKwh < minE) minE = o.annualEnergyKwh;
    if (o.annualEnergyKwh > maxE) maxE = o.annualEnergyKwh;
    if (o.embodiedCarbonKgCo2e < minC) minC = o.embodiedCarbonKgCo2e;
    if (o.embodiedCarbonKgCo2e > maxC) maxC = o.embodiedCarbonKgCo2e;
    if (o.retrofitCostUsd < minCost) minCost = o.retrofitCostUsd;
    if (o.retrofitCostUsd > maxCost) maxCost = o.retrofitCostUsd;
  }

  const spanE = maxE - minE;
  const spanC = maxC - minC;
  const spanCost = maxCost - minCost;

  let best = front[0]!;
  let bestDist = Infinity;

  for (const c of front) {
    const o = c.objectives;
    const ne = spanE > 1e-9 ? (o.annualEnergyKwh - minE) / spanE : 0;
    const nc = spanC > 1e-9 ? (o.embodiedCarbonKgCo2e - minC) / spanC : 0;
    const ncost = spanCost > 1e-9 ? (o.retrofitCostUsd - minCost) / spanCost : 0;
    const dist = round4(Math.hypot(ne, nc, ncost));
    c.utopiaDistance = dist;
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }

  return best;
}

/**
 * Performs a multi-objective Pareto envelope retrofit optimization over candidate
 * glazing U-values, wall insulation U-values, and WWR scaling factors.
 */
export async function optimizeIfcEnvelopePareto(
  text: string,
  options: ParetoOptimizerOptions = {},
): Promise<IfcParetoResult> {
  const windowUValues =
    options.windowUValues && options.windowUValues.length > 0
      ? [...options.windowUValues]
      : [...DEFAULT_WINDOW_U_VALUES];
  const wallUValues =
    options.wallUValues && options.wallUValues.length > 0 ? [...options.wallUValues] : [...DEFAULT_WALL_U_VALUES];
  const wwrScaleFactors =
    options.wwrScaleFactors && options.wwrScaleFactors.length > 0
      ? [...options.wwrScaleFactors]
      : [...DEFAULT_WWR_SCALE_FACTORS];

  const thresholds: ResolvedCodeThresholds = resolveCodeThresholds(options.thresholds);
  const equivalentFullLoadHours = options.equivalentFullLoadHours ?? 2200;
  const annualSolarIrradianceKwhM2 = options.annualSolarIrradianceKwhM2 ?? 650;
  const useZ3 = options.useZ3 ?? false;

  const baseIndex = indexIfcDocument(text);
  const baseFacts = extractCodeFactsFromIndex(baseIndex);
  const baseWinU = baseFacts.externalWindows.find((w) => w.uValue !== undefined)?.uValue ?? 2.2;
  const baseWallU = baseFacts.externalWalls.find((w) => w.uValue !== undefined)?.uValue ?? 0.45;
  const baseWwr =
    baseFacts.totalExternalWallAreaM2 > 0
      ? round4(baseFacts.totalExternalWindowAreaM2 / baseFacts.totalExternalWallAreaM2)
      : 0;

  const candidates: IfcParetoCandidate[] = [];
  let candidateCounter = 0;

  // Group by WWR scale factor so geometry resizing executes once per scale level
  for (const wwrScaleFactor of wwrScaleFactors) {
    const scaledText = applyWwrScale(text, wwrScaleFactor);

    for (const windowU of windowUValues) {
      for (const wallU of wallUValues) {
        candidateCounter += 1;
        const candidateText = applyEnvelopeUValues(scaledText, windowU, wallU);
        const candidateIndex = indexIfcDocument(candidateText);
        const candidateFacts = extractCodeFactsFromIndex(candidateIndex);

        const witnesses = await verifyIfcBuildingCodes(candidateIndex, {
          rules: ["envelope", "egress", "fire"],
          thresholds,
          useZ3,
        });

        const envelopePassed = witnesses.find((w) => w.category === "envelope")?.passed ?? false;
        const egressPassed = witnesses.find((w) => w.category === "egress")?.passed ?? false;
        const firePassed = witnesses.find((w) => w.category === "fire")?.passed ?? false;
        const feasible = envelopePassed && egressPassed && firePassed;

        const dae = lowerIfcToThermalDae(
          candidateIndex,
          options.outdoorTempK !== undefined ? { outdoorTempK: options.outdoorTempK } : undefined,
        );
        const totalConductanceWPerK = round4(dae.zones.reduce((sum, z) => sum + z.totalConductanceWPerK, 0));

        const wwr =
          candidateFacts.totalExternalWallAreaM2 > 0
            ? round4(candidateFacts.totalExternalWindowAreaM2 / candidateFacts.totalExternalWallAreaM2)
            : 0;

        const objectives = evaluateObjectives(
          dae,
          candidateFacts.totalExternalWallAreaM2,
          candidateFacts.totalExternalWindowAreaM2,
          windowU,
          wallU,
          wwrScaleFactor,
          baseWinU,
          baseWallU,
          equivalentFullLoadHours,
          annualSolarIrradianceKwhM2,
        );

        candidates.push({
          id: `cand-${candidateCounter}`,
          windowU,
          wallU,
          wwrScaleFactor,
          wwr,
          totalExternalWallAreaM2: round4(candidateFacts.totalExternalWallAreaM2),
          totalExternalWindowAreaM2: round4(candidateFacts.totalExternalWindowAreaM2),
          totalConductanceWPerK,
          totalDesignHeatFluxW: round2(dae.totalDesignHeatFluxW),
          objectives,
          feasible,
          envelopePassed,
          egressPassed,
          firePassed,
          witnesses,
        });
      }
    }
  }

  let pool = candidates.filter((c) => c.feasible);
  let gatingMode: IfcParetoResult["gatingMode"] = "full";
  if (pool.length === 0) {
    const envPool = candidates.filter((c) => c.envelopePassed);
    if (envPool.length > 0) {
      pool = envPool;
      gatingMode = "envelope-fallback";
    } else {
      pool = candidates;
      gatingMode = "unconstrained-fallback";
    }
  }

  const paretoFront = computeParetoFront(pool);
  paretoFront.sort((a, b) => a.objectives.annualEnergyKwh - b.objectives.annualEnergyKwh);

  const recommended = selectUtopiaClosest(paretoFront);
  const recommendedText = applyEnvelopeUValues(
    applyWwrScale(text, recommended.wwrScaleFactor),
    recommended.windowU,
    recommended.wallU,
  );

  return {
    candidates,
    paretoFront,
    recommended,
    recommendedText,
    gatingMode,
    baseline: {
      windowU: baseWinU,
      wallU: baseWallU,
      wwr: baseWwr,
      totalExternalWallAreaM2: round4(baseFacts.totalExternalWallAreaM2),
      totalExternalWindowAreaM2: round4(baseFacts.totalExternalWindowAreaM2),
    },
  };
}
