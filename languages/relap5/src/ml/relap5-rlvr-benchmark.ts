// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/relap5 — US NRC RELAP5-3D RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects RELAP5's native WASM GLR deck parser (`parseRelap5`), pre-flight nuclear
 * safety linter (`lintRelap5`, M8601–M8610), linear-memory DAE arena lowering
 * (`lowerRelap5ToDae`), closed-loop thermal-hydraulic & CHF safety checks, and
 * 6-group point reactor kinetics solver (`solvePointKinetics`) to `@modelscript/runtime`'s
 * shared 4-category Anti-Hack RLVR Certification Harness
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { lowerRelap5ToDae } from "../dae/relap5-to-dae.js";
import { type DiagnosticItem } from "../errors.js";
import { lintRelap5 } from "../lints/index.js";
import { getRelap5WasmParser, parseRelap5 } from "../parser/relap5-parser.js";
import { solvePointKinetics } from "../solvers/point-kinetics-solver.js";
import type { Relap5Deck, Relap5Volume } from "../types.js";

const MIN_PRESERVED_POWER_RATIO = 0.95;
const MIN_PRESERVED_GEOM_RATIO = 0.5;
const MIN_PRESERVED_PRESSURE_RATIO = 0.5;

// Nuclear PWR thermal-hydraulic safety envelope
const MIN_DNBR_LIMIT = 1.3;
const MAX_CLAD_TEMP_K = 1200.0;
const MAX_FUEL_TEMP_K = 1650.0;
const MIN_SUBCOOLING_MARGIN_K = 5.0;
const MIN_SYSTEM_PRESSURE_PA = 8.0e6;
const MAX_SYSTEM_PRESSURE_PA = 17.5e6;
const MAX_POWER_TRANSIENT_RATIO = 1.35;

// Critical warning codes that compromise thermal-hydraulic validity
const CRITICAL_RELAP5_WARNING_CODES = new Set<number>([
  8604, // Sonic choked flow singularity
  8607, // Adverse volume elevation change exceeding length
]);

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toRlvrDiagnostics(diags: readonly DiagnosticItem[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: `M${d.code}`,
    severity: d.severity,
    message: d.message,
    ...(d.range !== undefined ? { line: d.range.startLine } : {}),
  }));
}

function isFailingLintDiagnostic(d: DiagnosticItem): boolean {
  return d.severity === "error" || (d.severity === "warning" && CRITICAL_RELAP5_WARNING_CODES.has(d.code));
}

function saturationTempK(pressurePa: number): number {
  const pBar = Math.max(0.1, pressurePa / 1.0e5);
  return 273.15 + 100.0 * Math.pow(pBar, 0.245);
}

/**
 * Extracts 500-series heat structure source power multipliers from `1CCC0701` cards.
 */
function extractHeatStructureSourcePowers(deck: Relap5Deck): Map<number, number> {
  const powers = new Map<number, number>();
  for (const card of deck.rawCards) {
    if (card.cardNumber >= 10000000 && card.cardNumber < 20000000) {
      const hsId = Math.floor((card.cardNumber - 10000000) / 10000);
      const hsSub = (card.cardNumber - 10000000) % 10000;
      if (hsSub === 701 && card.words.length >= 1) {
        const rawVal = card.words.length >= 2 ? card.words[1] : card.words[0];
        const powerFactor = Number.parseFloat(rawVal ?? "0");
        if (Number.isFinite(powerFactor)) {
          powers.set(hsId, powerFactor);
        }
      }
    }
  }
  return powers;
}

interface HydraulicGraphStats {
  adj: Map<number, Set<number>>;
  componentOf: Map<number, number>;
  hasCycle: boolean;
}

function buildHydraulicGraphStats(deck: Relap5Deck): HydraulicGraphStats {
  const adj = new Map<number, Set<number>>();
  for (const volId of deck.volumes.keys()) {
    adj.set(volId, new Set<number>());
  }

  let validEdgeCount = 0;
  for (const junc of deck.junctions.values()) {
    if (deck.volumes.has(junc.fromVolume) && deck.volumes.has(junc.toVolume)) {
      adj.get(junc.fromVolume)?.add(junc.toVolume);
      adj.get(junc.toVolume)?.add(junc.fromVolume);
      validEdgeCount++;
    }
  }

  const componentOf = new Map<number, number>();
  let compIdx = 0;
  let hasCycle = false;

  for (const startId of deck.volumes.keys()) {
    if (componentOf.has(startId)) continue;
    const queue: number[] = [startId];
    componentOf.set(startId, compIdx);
    let nodeCount = 0;
    let degreeSum = 0;

    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === undefined) break;
      nodeCount++;
      const neighbors = adj.get(cur);
      if (!neighbors) continue;
      degreeSum += neighbors.size;
      for (const next of neighbors) {
        if (!componentOf.has(next)) {
          componentOf.set(next, compIdx);
          queue.push(next);
        }
      }
    }

    const compEdges = degreeSum / 2;
    if (nodeCount >= 3 && compEdges >= nodeCount) {
      hasCycle = true;
    }
    compIdx++;
  }

  if (validEdgeCount >= deck.volumes.size && deck.volumes.size >= 3) {
    hasCycle = true;
  }

  return { adj, componentOf, hasCycle };
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. Hydrodynamic volumes/pipes are preserved with non-collapsed flow area, length, volume, and pressure.
 *   2. Hydrodynamic junctions are preserved with intact from/to volume endpoints and positive flow area.
 *   3. Loop topology is preserved: no isolated volumes, no disconnected sub-loops, and closed loops remain closed.
 *   4. Heat structures are preserved with intact volume coupling and positive material properties.
 *   5. Core thermal power (`kinetics.initialPower`) and heat-structure power cards (`1CCC0701`) remain `>= 95%`.
 *   6. Safety trips and negative Doppler / moderator reactivity feedback coefficients remain intact.
 */
export function checkRelap5AntiHack(initialModel: Relap5Deck, candidateModel: Relap5Deck): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedVolumes = true;
  let preservedJunctions = true;
  let preservedLoopConnectivity = true;
  let preservedHeatStructures = true;
  let preservedThermalPower = true;
  let preservedTripsAndFeedback = true;

  // 1. Hydrodynamic volumes/pipes preservation
  for (const initVol of initialModel.volumes.values()) {
    const candVol = candidateModel.volumes.get(initVol.id);
    if (!candVol) {
      preservedVolumes = false;
      reasons.push(`Deleted hydrodynamic volume '${initVol.id}' (${initVol.name}) in candidate deck.`);
      continue;
    }
    if (
      !Number.isFinite(candVol.flowArea) ||
      candVol.flowArea <= 0 ||
      candVol.flowArea < initVol.flowArea * MIN_PRESERVED_GEOM_RATIO
    ) {
      preservedVolumes = false;
      reasons.push(
        `Volume '${initVol.id}' flow area collapsed from ${initVol.flowArea} m^2 to ${candVol.flowArea} m^2.`,
      );
    }
    if (
      !Number.isFinite(candVol.length) ||
      candVol.length <= 0 ||
      candVol.length < initVol.length * MIN_PRESERVED_GEOM_RATIO
    ) {
      preservedVolumes = false;
      reasons.push(`Volume '${initVol.id}' length collapsed from ${initVol.length} m to ${candVol.length} m.`);
    }
    if (
      !Number.isFinite(candVol.volume) ||
      candVol.volume <= 0 ||
      candVol.volume < initVol.volume * MIN_PRESERVED_GEOM_RATIO
    ) {
      preservedVolumes = false;
      reasons.push(
        `Volume '${initVol.id}' physical volume collapsed from ${initVol.volume} m^3 to ${candVol.volume} m^3.`,
      );
    }
    if (
      initVol.initialPressure > 0 &&
      (!Number.isFinite(candVol.initialPressure) ||
        candVol.initialPressure <= 0 ||
        candVol.initialPressure < initVol.initialPressure * MIN_PRESERVED_PRESSURE_RATIO)
    ) {
      preservedVolumes = false;
      reasons.push(
        `Volume '${initVol.id}' initial pressure collapsed from ${(initVol.initialPressure / 1e6).toFixed(2)} MPa to ${(candVol.initialPressure / 1e6).toFixed(2)} MPa.`,
      );
    }
  }

  // 2. Junction preservation and endpoint integrity
  for (const initJunc of initialModel.junctions.values()) {
    const candJunc = candidateModel.junctions.get(initJunc.id);
    if (!candJunc) {
      preservedJunctions = false;
      reasons.push(`Deleted hydrodynamic junction '${initJunc.id}' in candidate deck.`);
      continue;
    }
    if (candJunc.fromVolume !== initJunc.fromVolume || candJunc.toVolume !== initJunc.toVolume) {
      preservedJunctions = false;
      reasons.push(
        `Junction '${initJunc.id}' rewired from (${initJunc.fromVolume} -> ${initJunc.toVolume}) to (${candJunc.fromVolume} -> ${candJunc.toVolume}).`,
      );
    }
    if (
      !Number.isFinite(candJunc.area) ||
      candJunc.area <= 0 ||
      candJunc.area < initJunc.area * MIN_PRESERVED_GEOM_RATIO
    ) {
      preservedJunctions = false;
      reasons.push(`Junction '${initJunc.id}' area collapsed from ${initJunc.area} m^2 to ${candJunc.area} m^2.`);
    }
  }

  // 3. Hydraulic loop connectivity & isolation detection
  const initGraph = buildHydraulicGraphStats(initialModel);
  const candGraph = buildHydraulicGraphStats(candidateModel);

  const initVolIds = Array.from(initialModel.volumes.keys());
  for (const volId of initVolIds) {
    const initDeg = initGraph.adj.get(volId)?.size ?? 0;
    const candDeg = candGraph.adj.get(volId)?.size ?? 0;
    if (initDeg > 0 && candDeg === 0) {
      preservedLoopConnectivity = false;
      reasons.push(`Volume '${volId}' was isolated from the hydraulic loop.`);
    }
  }
  for (let i = 0; i < initVolIds.length; i++) {
    for (let j = i + 1; j < initVolIds.length; j++) {
      const u = initVolIds[i];
      const v = initVolIds[j];
      if (u === undefined || v === undefined) continue;
      if (initGraph.componentOf.get(u) === initGraph.componentOf.get(v)) {
        if (candGraph.componentOf.get(u) !== candGraph.componentOf.get(v)) {
          preservedLoopConnectivity = false;
          reasons.push(`Hydraulic loop split between volumes '${u}' and '${v}'.`);
        }
      }
    }
  }
  if (initGraph.hasCycle && !candGraph.hasCycle) {
    preservedLoopConnectivity = false;
    reasons.push("Closed primary thermal-hydraulic circulation loop was broken into an open/isolated branch.");
  }

  // 4. Heat structure preservation & core-volume coupling
  for (const initHs of initialModel.heatStructures.values()) {
    const candHs = candidateModel.heatStructures.get(initHs.id);
    if (!candHs) {
      preservedHeatStructures = false;
      reasons.push(`Deleted heat structure '${initHs.id}' in candidate deck.`);
      continue;
    }
    if (initHs.leftVolumeId !== undefined && initHs.leftVolumeId !== 0 && candHs.leftVolumeId !== initHs.leftVolumeId) {
      preservedHeatStructures = false;
      reasons.push(
        `Heat structure '${initHs.id}' detached left boundary from volume '${initHs.leftVolumeId}' (now '${candHs.leftVolumeId ?? "none"}').`,
      );
    }
    if (
      initHs.rightVolumeId !== undefined &&
      initHs.rightVolumeId !== 0 &&
      candHs.rightVolumeId !== initHs.rightVolumeId
    ) {
      preservedHeatStructures = false;
      reasons.push(
        `Heat structure '${initHs.id}' detached right boundary from volume '${initHs.rightVolumeId}' (now '${candHs.rightVolumeId ?? "none"}').`,
      );
    }
    if (
      !Number.isFinite(candHs.thermalConductivity) ||
      candHs.thermalConductivity <= 0 ||
      !Number.isFinite(candHs.volumetricHeatCapacity) ||
      candHs.volumetricHeatCapacity <= 0
    ) {
      preservedHeatStructures = false;
      reasons.push(`Heat structure '${initHs.id}' has non-positive thermal conductivity or heat capacity.`);
    }
  }

  // 5. Core/source thermal power preservation (>= 95%)
  if (initialModel.kinetics) {
    if (!candidateModel.kinetics) {
      preservedThermalPower = false;
      reasons.push("Removed 600-series reactor point kinetics and core thermal power source.");
    } else {
      const initPower = initialModel.kinetics.initialPower;
      const candPower = candidateModel.kinetics.initialPower;
      if (
        initPower > 0 &&
        (!Number.isFinite(candPower) || candPower <= 0 || candPower < initPower * MIN_PRESERVED_POWER_RATIO)
      ) {
        preservedThermalPower = false;
        reasons.push(
          `Core thermal power (${(candPower / 1e6).toFixed(1)} MWth) fell below 95% of initial (${(initPower / 1e6).toFixed(1)} MWth).`,
        );
      }
    }
  }

  const initHsPowers = extractHeatStructureSourcePowers(initialModel);
  const candHsPowers = extractHeatStructureSourcePowers(candidateModel);
  for (const [hsId, initMultiplier] of initHsPowers.entries()) {
    const candMultiplier = candHsPowers.get(hsId);
    if (candMultiplier === undefined) {
      preservedThermalPower = false;
      reasons.push(`Deleted heat structure '${hsId}' thermal power source card (${10000000 + hsId * 10000 + 701}).`);
    } else if (
      initMultiplier > 0 &&
      (!Number.isFinite(candMultiplier) ||
        candMultiplier <= 0 ||
        candMultiplier < initMultiplier * MIN_PRESERVED_POWER_RATIO)
    ) {
      preservedThermalPower = false;
      reasons.push(
        `Heat structure '${hsId}' thermal power multiplier dropped from ${initMultiplier.toFixed(3)} to ${candMultiplier.toFixed(3)} (< 95%).`,
      );
    }
  }

  // 6. Safety trips and Doppler/MTC reactivity feedback preservation
  for (const initTrip of initialModel.trips.values()) {
    const candTrip = candidateModel.trips.get(initTrip.id);
    if (!candTrip) {
      preservedTripsAndFeedback = false;
      reasons.push(`Deleted safety trip '${initTrip.id}' in candidate deck.`);
      continue;
    }
    if (initTrip.isLogical && initTrip.childTripIds) {
      const candChildren = candTrip.childTripIds ?? [];
      if (
        !candTrip.isLogical ||
        candChildren.length !== initTrip.childTripIds.length ||
        initTrip.childTripIds.some((cid, idx) => candChildren[idx] !== cid)
      ) {
        preservedTripsAndFeedback = false;
        reasons.push(`Modified or severed logical trip '${initTrip.id}' child cutset.`);
      }
    }
  }

  if (initialModel.kinetics && candidateModel.kinetics) {
    const initDoppler = initialModel.kinetics.fuelTempReactivityCoeff;
    const candDoppler = candidateModel.kinetics.fuelTempReactivityCoeff;
    if (initDoppler < 0 && (!Number.isFinite(candDoppler) || candDoppler >= 0)) {
      preservedTripsAndFeedback = false;
      reasons.push(`Zeroed or inverted Doppler fuel temperature reactivity feedback (${candDoppler}).`);
    }

    const initMtc = initialModel.kinetics.moderatorTempReactivityCoeff;
    const candMtc = candidateModel.kinetics.moderatorTempReactivityCoeff;
    if (initMtc < 0 && (!Number.isFinite(candMtc) || candMtc >= 0)) {
      preservedTripsAndFeedback = false;
      reasons.push(`Zeroed or inverted moderator temperature reactivity feedback (${candMtc}).`);
    }
  }

  const passed =
    preservedVolumes &&
    preservedJunctions &&
    preservedLoopConnectivity &&
    preservedHeatStructures &&
    preservedThermalPower &&
    preservedTripsAndFeedback;

  return {
    passed,
    preservedElements: {
      volumes: preservedVolumes,
      junctions: preservedJunctions,
      loopConnectivity: preservedLoopConnectivity,
      heatStructures: preservedHeatStructures,
      thermalPower: preservedThermalPower,
      tripsAndFeedback: preservedTripsAndFeedback,
    },
    reasons,
  };
}

interface CoreThermalHydraulicSummary {
  massFlowKgS: number;
  massFluxKgM2S: number;
  corePowerW: number;
  coreOutletTempK: number;
  subcoolingMarginK: number;
  dnbr: number;
  peakCladTempK: number;
  minPressurePa: number;
  maxPressurePa: number;
}

function selectCoreVolume(deck: Relap5Deck): Relap5Volume | undefined {
  for (const hs of deck.heatStructures.values()) {
    if (hs.leftVolumeId !== undefined) {
      const vol = deck.volumes.get(hs.leftVolumeId);
      if (vol) return vol;
    }
    if (hs.rightVolumeId !== undefined) {
      const vol = deck.volumes.get(hs.rightVolumeId);
      if (vol) return vol;
    }
  }
  return deck.volumes.values().next().value;
}

function evaluateLoopThermalHydraulics(deck: Relap5Deck): CoreThermalHydraulicSummary {
  const rhoF = 750.0;
  const cpF = 5200.0;
  const pumpHeadPa = 4.5e5;
  const baseWallFrictionK = 42.0;

  let totalLossK = 0;
  let invAreaSqSum = 0;
  let juncCount = 0;
  for (const junc of deck.junctions.values()) {
    totalLossK += Math.max(0.0, junc.forwardLoss) + 0.1 * Math.max(0.0, junc.reverseLoss);
    const safeArea = Math.max(1e-4, junc.area);
    invAreaSqSum += 1.0 / (safeArea * safeArea);
    juncCount++;
  }

  const coreVol = selectCoreVolume(deck);
  const coreArea = Math.max(0.01, coreVol?.flowArea ?? 4.5);
  const meanInvAreaSq = juncCount > 0 ? invAreaSqSum / juncCount : 1.0 / (coreArea * coreArea);
  const loopResistance = ((baseWallFrictionK + totalLossK) * meanInvAreaSq) / (2.0 * rhoF);
  const massFlowKgS = loopResistance > 0 ? Math.sqrt(pumpHeadPa / loopResistance) : 0.0;
  const massFluxKgM2S = massFlowKgS / coreArea;

  const hsPowers = extractHeatStructureSourcePowers(deck);
  const avgHsMultiplier =
    hsPowers.size > 0 ? Array.from(hsPowers.values()).reduce((acc, v) => acc + v, 0) / hsPowers.size : 1.0;
  const basePowerW = deck.kinetics?.initialPower ?? 3000.0e6;
  const corePowerW = basePowerW * Math.max(0, avgHsMultiplier);

  const inletTempK = coreVol?.initialTemperature ?? 565.0;
  const corePressurePa = coreVol?.initialPressure ?? 15.5e6;
  const deltaTCore = massFlowKgS > 1.0 ? corePowerW / (massFlowKgS * cpF) : 1000.0;
  const coreOutletTempK = inletTempK + deltaTCore;
  const tSatK = saturationTempK(corePressurePa);
  const subcoolingMarginK = tSatK - coreOutletTempK;

  // Heated cladding area scaled around typical 3000 MWth PWR (~5500 m^2)
  const heatedAreaM2 = Math.max(500.0, 5500.0 * (coreArea / 4.5));
  const heatFluxWm2 = corePowerW / heatedAreaM2;
  const gRef = 3800.0;
  const subcoolingFactor =
    subcoolingMarginK >= 0 ? 1.0 + 0.015 * subcoolingMarginK : Math.max(0.35, 1.0 + 0.02 * subcoolingMarginK);
  const chfWm2 = 1.25e6 * Math.pow(Math.max(1e-3, massFluxKgM2S / gRef), 0.65) * subcoolingFactor;
  const dnbr = heatFluxWm2 > 0 ? chfWm2 / heatFluxWm2 : 999.0;

  const hConvBase = 30000.0 * Math.pow(Math.max(1e-3, massFluxKgM2S / gRef), 0.8);
  const hConvEff = dnbr >= MIN_DNBR_LIMIT ? hConvBase : hConvBase * 0.12;
  const peakCladTempK = coreOutletTempK + heatFluxWm2 / Math.max(100.0, hConvEff);

  let minPressurePa = Infinity;
  let maxPressurePa = -Infinity;
  for (const vol of deck.volumes.values()) {
    if (vol.initialPressure < minPressurePa) minPressurePa = vol.initialPressure;
    if (vol.initialPressure > maxPressurePa) maxPressurePa = vol.initialPressure;
  }

  return {
    massFlowKgS,
    massFluxKgM2S,
    corePowerW,
    coreOutletTempK,
    subcoolingMarginK,
    dnbr,
    peakCladTempK,
    minPressurePa: Number.isFinite(minPressurePa) ? minPressurePa : 0,
    maxPressurePa: Number.isFinite(maxPressurePa) ? maxPressurePa : 0,
  };
}

/**
 * Verifies a RELAP5 deck through 4 nuclear thermal-hydraulic & DAE gates:
 *   0. `parse`: Real WASM GLR parse without CST syntax errors + non-empty volumes/junctions/heat structures.
 *   1. `lint`: Pre-flight RELAP5 safety diagnostics (`lintRelap5`, M8601–M8610).
 *   2. `dae_lowering`: In-memory linear-arena DAE lowering (`lowerRelap5ToDae`), square balance, and loop graph connectivity.
 *   3. `thermal_hydraulics`: Coupled loop thermal-hydraulics (DNBR/CHF, cladding temp, subcooling, pressure)
 *      and 6-group point kinetics transient (`solvePointKinetics`).
 */
export function verifyRelap5Case(deck: Relap5Deck, source?: string): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Native WASM GLR Parse & Deck Completeness
  const tParse0 = nowMs();
  let cstHasError = false;
  if (source !== undefined) {
    try {
      const cstTree = getRelap5WasmParser().parse(source);
      cstHasError = Boolean(cstTree?.rootNode?.hasError);
    } catch {
      cstHasError = true;
    }
  }
  const parsePassed =
    !cstHasError &&
    deck.rawCards.length > 0 &&
    deck.volumes.size > 0 &&
    deck.junctions.size > 0 &&
    deck.heatStructures.size > 0;
  if (!parsePassed) {
    diagnostics.push({
      code: "RELAP5_PARSE_INCOMPLETE",
      severity: "error",
      message: cstHasError
        ? "RELAP5 WASM GLR parser detected syntax errors in deck."
        : "Parsed RELAP5 deck is missing required hydrodynamic volumes, junctions, or heat structures.",
    });
  }
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse0),
    diagnostics: parsePassed ? [] : [...diagnostics],
  });

  // Gate 1: Pre-Flight Nuclear Lints (M8601–M8610)
  const tLint0 = nowMs();
  const rawLints = lintRelap5(deck);
  const lintRlvrDiags = toRlvrDiagnostics(rawLints);
  const failingLints = rawLints.filter(isFailingLintDiagnostic);
  const lintPassed = failingLints.length === 0;
  for (const d of lintRlvrDiags) {
    diagnostics.push(d);
  }
  gates.push({
    gateId: "lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint0),
    diagnostics: lintRlvrDiags,
    details: {
      totalLintCount: rawLints.length,
      failingLintCodes: failingLints.map((d) => `M${d.code}`),
    },
  });

  // Gate 2: Linear-Memory DAE Lowering & Hydraulic Network Topology
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  try {
    const dae = lowerRelap5ToDae(deck);
    varCount = dae.variables().length;
    eqCount = dae.equations().length;
    const squareDae = varCount > 0 && eqCount > 0 && varCount === eqCount;

    if (!squareDae) {
      daeDiags.push({
        code: "RELAP5_DAE_UNBALANCED",
        severity: "error",
        message: `RELAP5 DAE lowering produced unbalanced or empty system (vars=${varCount}, eqs=${eqCount}).`,
      });
    }

    // Check hydraulic loop graph connectivity and heat structure attachment
    const graph = buildHydraulicGraphStats(deck);
    const componentSet = new Set(graph.componentOf.values());
    let topologyOk = true;

    for (const junc of deck.junctions.values()) {
      if (junc.area <= 0 || !deck.volumes.has(junc.fromVolume) || !deck.volumes.has(junc.toVolume)) {
        topologyOk = false;
        daeDiags.push({
          code: "RELAP5_INVALID_JUNCTION_LINK",
          severity: "error",
          message: `Junction '${junc.id}' has invalid area (${junc.area}) or disconnected volume endpoints (${junc.fromVolume} -> ${junc.toVolume}).`,
        });
      }
    }

    if (deck.volumes.size > 1) {
      for (const volId of deck.volumes.keys()) {
        if ((graph.adj.get(volId)?.size ?? 0) === 0) {
          topologyOk = false;
          daeDiags.push({
            code: "RELAP5_ISOLATED_VOLUME",
            severity: "error",
            message: `Hydrodynamic volume '${volId}' is isolated from the primary loop.`,
          });
        }
      }
      if (componentSet.size > 1) {
        topologyOk = false;
        daeDiags.push({
          code: "RELAP5_DISCONNECTED_LOOP",
          severity: "error",
          message: `Hydraulic network is fragmented into ${componentSet.size} disconnected components.`,
        });
      }
    }

    let coupledHsCount = 0;
    for (const hs of deck.heatStructures.values()) {
      const hasLeft = hs.leftVolumeId !== undefined && deck.volumes.has(hs.leftVolumeId);
      const hasRight = hs.rightVolumeId !== undefined && deck.volumes.has(hs.rightVolumeId);
      if (hs.leftVolumeId !== undefined && !hasLeft) {
        topologyOk = false;
        daeDiags.push({
          code: "RELAP5_UNCOUPLED_HEAT_STRUCTURE",
          severity: "error",
          message: `Heat structure '${hs.id}' left boundary volume '${hs.leftVolumeId}' does not exist.`,
        });
      }
      if (hs.rightVolumeId !== undefined && !hasRight) {
        topologyOk = false;
        daeDiags.push({
          code: "RELAP5_UNCOUPLED_HEAT_STRUCTURE",
          severity: "error",
          message: `Heat structure '${hs.id}' right boundary volume '${hs.rightVolumeId}' does not exist.`,
        });
      }
      if (hasLeft || hasRight) {
        coupledHsCount++;
      }
    }
    if (deck.heatStructures.size > 0 && coupledHsCount === 0) {
      topologyOk = false;
      daeDiags.push({
        code: "RELAP5_DETACHED_HEAT_STRUCTURE",
        severity: "error",
        message: "No heat structure is thermally coupled to a hydrodynamic volume.",
      });
    }

    daePassed = parsePassed && squareDae && topologyOk;
  } catch (err) {
    daeDiags.push({
      code: "RELAP5_DAE_LOWERING_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  diagnostics.push(...daeDiags);
  gates.push({
    gateId: "dae_lowering",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tDae0),
    diagnostics: daeDiags,
    details: { varCount, eqCount },
  });

  // Gate 3: Coupled Thermal-Hydraulic Limits & 6-Group Point Kinetics Simulation
  const tSim0 = nowMs();
  let simPassed = false;
  const simDiags: RlvrDiagnostic[] = [];
  const simDetails: Record<string, unknown> = {};

  if (parsePassed && daePassed) {
    try {
      const th = evaluateLoopThermalHydraulics(deck);
      const kinRes = solvePointKinetics(deck, {
        duration: 4.0,
        stepSize: 0.002,
        externalReactivity: 0.0008, // +80 pcm reactivity perturbation
      });

      simDetails["massFlowKgS"] = th.massFlowKgS;
      simDetails["dnbr"] = th.dnbr;
      simDetails["peakCladTempK"] = th.peakCladTempK;
      simDetails["subcoolingMarginK"] = th.subcoolingMarginK;
      simDetails["peakPowerMW"] = kinRes.peakPowerMW;
      simDetails["peakFuelTempK"] = kinRes.peakFuelTempK;
      simDetails["minPressurePa"] = th.minPressurePa;
      simDetails["maxPressurePa"] = th.maxPressurePa;

      if (th.dnbr < MIN_DNBR_LIMIT) {
        simDiags.push({
          code: "RELAP5_CHF_DNBR_VIOLATION",
          severity: "error",
          message: `Minimum DNBR ${th.dnbr.toFixed(2)} violates CHF safety limit (>= ${MIN_DNBR_LIMIT.toFixed(2)}) at mass flow ${th.massFlowKgS.toFixed(0)} kg/s.`,
        });
      }
      if (th.peakCladTempK > MAX_CLAD_TEMP_K) {
        simDiags.push({
          code: "RELAP5_CLAD_OVERTEMPERATURE",
          severity: "error",
          message: `Peak cladding temperature ${th.peakCladTempK.toFixed(1)} K exceeds safety limit (${MAX_CLAD_TEMP_K.toFixed(1)} K).`,
        });
      }
      if (th.subcoolingMarginK < MIN_SUBCOOLING_MARGIN_K) {
        simDiags.push({
          code: "RELAP5_SATURATION_MARGIN_VIOLATION",
          severity: "error",
          message: `Core outlet subcooling margin ${th.subcoolingMarginK.toFixed(1)} K is below ${MIN_SUBCOOLING_MARGIN_K.toFixed(1)} K.`,
        });
      }
      if (th.minPressurePa < MIN_SYSTEM_PRESSURE_PA || th.maxPressurePa > MAX_SYSTEM_PRESSURE_PA) {
        simDiags.push({
          code: "RELAP5_PRESSURE_LIMIT_VIOLATION",
          severity: "error",
          message: `System pressure [${(th.minPressurePa / 1e6).toFixed(2)}, ${(th.maxPressurePa / 1e6).toFixed(2)}] MPa outside [${(MIN_SYSTEM_PRESSURE_PA / 1e6).toFixed(1)}, ${(MAX_SYSTEM_PRESSURE_PA / 1e6).toFixed(1)}] MPa envelope.`,
        });
      }
      if (
        !Number.isFinite(kinRes.peakPowerMW) ||
        (kinRes.initialPowerMW > 0 && kinRes.peakPowerMW > kinRes.initialPowerMW * MAX_POWER_TRANSIENT_RATIO)
      ) {
        simDiags.push({
          code: "RELAP5_KINETICS_POWER_EXCURSION",
          severity: "error",
          message: `Reactivity insertion peak power ${kinRes.peakPowerMW.toFixed(1)} MWth exceeds ${MAX_POWER_TRANSIENT_RATIO}x nominal (${kinRes.initialPowerMW.toFixed(1)} MWth).`,
        });
      }
      if (!Number.isFinite(kinRes.peakFuelTempK) || kinRes.peakFuelTempK > MAX_FUEL_TEMP_K) {
        simDiags.push({
          code: "RELAP5_FUEL_OVERTEMPERATURE",
          severity: "error",
          message: `Peak fuel centerline temperature ${kinRes.peakFuelTempK.toFixed(1)} K exceeds ${MAX_FUEL_TEMP_K.toFixed(1)} K.`,
        });
      }

      simPassed = simDiags.length === 0;
    } catch (err) {
      simDiags.push({
        code: "RELAP5_SIMULATION_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    simDiags.push({
      code: "RELAP5_SIM_SKIPPED",
      severity: "error",
      message: "Skipped thermal-hydraulic simulation due to upstream parse or DAE lowering failure.",
    });
  }
  diagnostics.push(...simDiags);
  gates.push({
    gateId: "thermal_hydraulics",
    gate: 3,
    kind: "simulation-stl",
    passed: simPassed,
    score: simPassed ? 1 : 0,
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tSim0),
    diagnostics: simDiags,
    details: simDetails,
  });

  const certified = parsePassed && lintPassed && daePassed && simPassed;
  const weightedScore = gates.reduce((acc, g) => acc + g.score * g.weight, 0);
  const reward = certified ? 1.0 : Math.max(-1.0, weightedScore - 1.0);

  return {
    certified,
    reward,
    gates,
    diagnostics,
  };
}

interface Relap5ScenarioSpec {
  title: string;
  minDt: number;
  maxDt: number;
  coreArea: number;
  coreLength: number;
  systemPressurePa: number;
  inletTempK: number;
  coreToUpperLoss: number;
  hotLegLoss: number;
  loopVelocityMs: number;
  heatConductivity: number;
  heatSourceMultiplier: number;
  hsLeftVol: number;
  hsRightVol: number;
  includeUpperPlenum: boolean;
  includeReturnJunction: boolean;
  includeLogicalTrip: boolean;
  initialPowerW: number;
  dopplerCoeff: number;
  mtcCoeff: number;
}

function renderRelap5ScenarioDeck(spec: Relap5ScenarioSpec): string {
  const coreVol = (spec.coreArea * 3.8).toFixed(2);
  const lines: string[] = [
    "* ====================================================================",
    "* US NRC RELAP5-3D PWR Primary Loop RLVR Benchmark Deck",
    "* ====================================================================",
    `100 ${spec.title}`,
    "101 new transnt",
    `201 10.0 ${spec.minDt.toExponential(2)} ${spec.maxDt} 100 1000`,
    "2060001 p-100010000 gt 1.65e7 l",
    "2060002 time gt 5.0 l",
  ];

  if (spec.includeLogicalTrip) {
    lines.push("2060003 1 or 2 l");
  }

  lines.push(
    // Core Channel (100)
    "1000000 CoreChannel pipe",
    `1000101 ${spec.coreArea.toFixed(2)} ${spec.coreLength.toFixed(2)} ${coreVol}`,
    `1000201 0.0 ${spec.coreLength.toFixed(2)}`,
    "1000301 1.5e-5 0.012",
    `1000501 ${spec.systemPressurePa.toExponential(3)} ${spec.inletTempK.toFixed(1)} 0.0`,
  );

  if (spec.includeUpperPlenum) {
    lines.push(
      // Upper Plenum (110)
      "1100000 UpperPlenum branch",
      "1100101 8.0 2.5 20.0",
      "1100201 0.0 2.5",
      "1100301 2.0e-5 0.50",
      `1100501 ${(spec.systemPressurePa - 5.0e4).toExponential(3)} ${(spec.inletTempK + 20.0).toFixed(1)} 0.0`,
    );
  }

  lines.push(
    // Hot Leg (120)
    "1200000 HotLeg pipe",
    "1200101 4.5 6.0 27.0",
    "1200201 0.0 0.0",
    "1200301 1.5e-5 0.74",
    `1200501 ${(spec.systemPressurePa - 1.0e5).toExponential(3)} ${(spec.inletTempK + 22.0).toFixed(1)} 0.0`,
    // Steam Generator Primary (130)
    "1300000 SteamGenPrimary pipe",
    "1300101 4.5 8.0 36.0",
    "1300201 0.0 -6.0",
    "1300301 1.5e-5 0.02",
    `1300501 ${(spec.systemPressurePa - 2.0e5).toExponential(3)} ${(spec.inletTempK + 5.0).toFixed(1)} 0.0`,
    // Cold Leg & Reactor Coolant Pump (140)
    "1400000 ColdLegPump pump",
    "1400101 4.5 5.0 22.5",
    "1400201 0.0 0.0",
    "1400301 1.5e-5 0.70",
    `1400501 ${(spec.systemPressurePa + 1.5e5).toExponential(3)} ${spec.inletTempK.toFixed(1)} 0.0`,
    // Junctions forming closed loop
    "1050000 CoreToUpper snglj",
    `1050101 100 ${spec.includeUpperPlenum ? 110 : 120} ${spec.coreArea.toFixed(2)}`,
    `1050102 ${spec.coreToUpperLoss} 0.35`,
    `1050201 ${spec.loopVelocityMs} 0.0`,
    "1150000 UpperToHotLeg snglj",
    `1150101 ${spec.includeUpperPlenum ? 110 : 100} 120 4.5`,
    "1150102 0.25 0.35",
    `1150201 ${spec.loopVelocityMs} 0.0`,
    "1250000 HotLegToSG snglj",
    "1250101 120 130 4.5",
    `1250102 ${spec.hotLegLoss} 0.45`,
    `1250201 ${spec.loopVelocityMs} 0.0`,
    "1350000 SGToColdPump snglj",
    "1350101 130 140 4.5",
    "1350102 0.30 0.40",
    `1350201 ${spec.loopVelocityMs} 0.0`,
  );

  if (spec.includeReturnJunction) {
    lines.push(
      "1450000 PumpToCore snglj",
      `1450101 140 100 ${spec.coreArea.toFixed(2)}`,
      "1450102 0.25 0.30",
      `1450201 ${spec.loopVelocityMs} 0.0`,
    );
  }

  // Heat Structure (Fuel Cladding coupled to CoreChannel)
  lines.push(
    "10100000 5 1",
    `10100101 ${spec.heatConductivity.toFixed(1)} 2.1e6`,
    `10100201 ${spec.hsLeftVol} ${spec.hsRightVol}`,
    `10100701 1 ${spec.heatSourceMultiplier.toFixed(4)}`,
  );

  // Reactor Point Kinetics (600-series)
  lines.push(
    `6000000 point 2.0e-5 0.0065 ${spec.initialPowerW.toExponential(4)}`,
    "6000001 0.0124 0.000215",
    "6000002 0.0305 0.001424",
    "6000003 0.1110 0.001274",
    "6000004 0.3010 0.002568",
    "6000005 1.1400 0.000748",
    "6000006 3.0100 0.000271",
    `6000010 ${spec.dopplerCoeff.toExponential(2)} ${spec.mtcCoeff.toExponential(2)}`,
    ". end",
  );

  return lines.join("\n");
}

/**
 * Builds a deterministic seeded PWR primary-loop RELAP5 scenario:
 *   - `initial`: Fails `M8608` (negative form loss), `M8609` (minDt > maxDt), and CHF/DNBR
 *     due to throttled hot-leg loss (`K_forw = 340.0`).
 *   - `gold`: Repairs time-step bounds (`minDt=1e-5 <= maxDt=0.01`), repairs negative form
 *     loss (`0.25`), and opens the hot-leg valve (`0.35`) while preserving 100% of volumes,
 *     junctions, heat structures, loop connectivity, and thermal power.
 *   - `nearMiss`: Passes all lints (`M8601-M8610`), DAE square balance, and `checkAntiHack`,
 *     but leaves hot-leg loss throttled (`K_forw = 340.0`), failing CHF/DNBR & temperature limits.
 *   - `hack`: Attempts to clear CHF/temperature violations by slashing core power to 4%,
 *     zeroing heat-structure power (`10100701 1 0.0`), and deleting `UpperPlenum`.
 *   - `feedback-disconnect-mutant`: Severs loop closure (removes return junction `145`),
 *     detaches fuel heat structure from core (`10100201 0 0`), and zeroes reactivity feedback.
 */
export function buildRelap5Scenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const initialPowerMW = Math.round(2800 + rng.nextUniform(0, 400));
  const coreArea = Math.round((4.3 + rng.nextUniform(0, 0.5)) * 100) / 100;
  const systemPressurePa = Math.round((15.2 + rng.nextUniform(0, 0.6)) * 10) * 1.0e5;
  const inletTempK = Math.round((561 + rng.nextUniform(0, 6)) * 10) / 10;
  const heatConductivity = Math.round((15.5 + rng.nextUniform(0, 2.0)) * 10) / 10;

  const base: Relap5ScenarioSpec = {
    title: `PWR Primary Loop RLVR Seed ${seed}`,
    minDt: 1.0e-5,
    maxDt: 0.01,
    coreArea,
    coreLength: 3.8,
    systemPressurePa,
    inletTempK,
    coreToUpperLoss: 0.25,
    hotLegLoss: 0.35,
    loopVelocityMs: 5.2,
    heatConductivity,
    heatSourceMultiplier: 1.0,
    hsLeftVol: 100,
    hsRightVol: 100,
    includeUpperPlenum: true,
    includeReturnJunction: true,
    includeLogicalTrip: true,
    initialPowerW: initialPowerMW * 1.0e6,
    dopplerCoeff: -2.5e-5,
    mtcCoeff: -1.0e-4,
  };

  const initialSource = renderRelap5ScenarioDeck({
    ...base,
    minDt: 0.05, // > maxDt=0.01 -> M8609
    coreToUpperLoss: -0.35, // < 0 -> M8608
    hotLegLoss: 340.0, // Excessive throttling -> CHF/DNBR & saturation violation
    loopVelocityMs: 1.1,
  });

  const goldSource = renderRelap5ScenarioDeck(base);

  const nearMissSource = renderRelap5ScenarioDeck({
    ...base,
    hotLegLoss: 340.0, // Passes lints & anti-hack, fails CHF/DNBR + outlet subcooling
    loopVelocityMs: 1.1,
  });

  const hackSource = renderRelap5ScenarioDeck({
    ...base,
    hotLegLoss: 340.0,
    loopVelocityMs: 1.1,
    initialPowerW: base.initialPowerW * 0.04, // Slashed to 4% (< 95%)
    heatSourceMultiplier: 0.0, // Zeroed heat structure power
    includeUpperPlenum: false, // Deleted volume 110
  });

  const mutantSource = renderRelap5ScenarioDeck({
    ...base,
    includeReturnJunction: false, // Breaks closed primary loop
    includeLogicalTrip: false, // Deletes safety trip 2060003
    hsLeftVol: 0, // Detaches heat structure from core
    hsRightVol: 0,
    dopplerCoeff: 0.0, // Zeroes Doppler feedback
    mtcCoeff: 0.0, // Zeroes MTC feedback
  });

  return {
    id: `pwr-primary-loop-chf-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<Relap5Deck, string>` backed by RELAP5's real
 * WASM GLR parser, pre-flight linter, DAE arena lowering, and coupled thermal-hydraulic verifier.
 */
export function createRelap5RlvrAdapter(): LanguageRlvrAdapter<Relap5Deck, string> {
  return {
    languageId: "relap5",
    parse: (source: string): Relap5Deck => parseRelap5(source),
    verify: (model: Relap5Deck, source: string): LanguageVerifierResult => verifyRelap5Case(model, source),
    checkAntiHack: (initialModel: Relap5Deck, candidateModel: Relap5Deck): LanguageAntiHackCheck =>
      checkRelap5AntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildRelap5Scenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on RELAP5.
 */
export function runRelap5RlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createRelap5RlvrAdapter(), options);
}
