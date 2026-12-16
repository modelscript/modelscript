// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — CMG (IMEX / GEM / STARS) Reservoir RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects CMG's deck parser (`parseCmg`), mode-aware pre-flight linter (`lintCmg`, M9401–M9410),
 * direct DAE arena lowering (`lowerCmgToDae`), and 3D TPFA multi-mode reservoir solver
 * (`solveCmgReservoir`) to `@modelscript/ml`'s shared 4-category Anti-Hack RLVR certification suite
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
} from "@modelscript/ml";
import { lowerCmgToDae } from "../dae/cmg-to-dae.js";
import type { DiagnosticItem } from "../errors.js";
import { lintCmg } from "../lints/cmg-linter.js";
import { parseCmg } from "../parser/cmg-parser.js";
import { solveCmgReservoir } from "../solvers/cmg-solver.js";
import type { CmgDeck } from "../types.js";

const MIN_PRESERVED_RATIO = 0.5;
const MIN_RECOVERY_FACTOR = 0.01;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toRlvrDiagnostics(diags: readonly DiagnosticItem[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: `M${d.code}`,
    severity: d.severity,
    message: d.message,
  }));
}

/**
 * Verifies domain anti-hack invariants between `initialDeck` and `candidateDeck`:
 *   1. Grid dimensions (`ni`, `nj`, `nk`), cell sizes, and positive porosity are preserved.
 *   2. Simulator mode (`IMEX` / `GEM` / `STARS`) and EOS model (if specified) are preserved.
 *   3. All initial wells remain declared with matching type, valid perforations, and positive targets.
 *   4. Horizontal and vertical permeabilities (`permI`, `permJ`, `permK`) remain strictly positive
 *      and uncollapsed (rejects zeroing permeability).
 *   5. Dual-porosity / dual-permeability flags (`*DUALPOR` / `*DUALPERM`) are preserved.
 *   6. Compositional species (`*COMPNAME`), kinetic reactions (`*REACTION`), initial pressure,
 *      and STARS thermal parameters (`*ROCKCP`, `*TEMP`, `*STEAMQUAL`, `*TINJW`) are preserved.
 */
export function checkCmgAntiHack(initialDeck: CmgDeck, candidateDeck: CmgDeck): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedGridDimensions = true;
  let preservedSimulatorMode = true;
  let preservedWells = true;
  let preservedPermeability = true;
  let preservedDualPorosity = true;
  let preservedThermalCompositional = true;

  // 1. Grid dimensions, cell sizes, and porosity
  const ig = initialDeck.grid;
  const cg = candidateDeck.grid;
  if (cg.ni !== ig.ni || cg.nj !== ig.nj || cg.nk !== ig.nk) {
    preservedGridDimensions = false;
    reasons.push(`Grid dimensions changed from ${ig.ni}x${ig.nj}x${ig.nk} to ${cg.ni}x${cg.nj}x${cg.nk}.`);
  }
  if (
    !Number.isFinite(cg.di) ||
    cg.di <= 0 ||
    !Number.isFinite(cg.dj) ||
    cg.dj <= 0 ||
    !Number.isFinite(cg.dk) ||
    cg.dk <= 0 ||
    (ig.di > 0 && cg.di < ig.di * MIN_PRESERVED_RATIO) ||
    (ig.dj > 0 && cg.dj < ig.dj * MIN_PRESERVED_RATIO) ||
    (ig.dk > 0 && cg.dk < ig.dk * MIN_PRESERVED_RATIO)
  ) {
    preservedGridDimensions = false;
    reasons.push(`Grid cell dimensions collapsed (${cg.di}x${cg.dj}x${cg.dk} vs ${ig.di}x${ig.dj}x${ig.dk}).`);
  }
  if (
    !Number.isFinite(cg.poro) ||
    cg.poro <= 0 ||
    cg.poro >= 1 ||
    (ig.poro > 0 && ig.poro < 1 && cg.poro < ig.poro * MIN_PRESERVED_RATIO)
  ) {
    preservedGridDimensions = false;
    reasons.push(`Reservoir porosity invalid or collapsed (${cg.poro} vs ${ig.poro}).`);
  }

  // 2. Simulator mode & EOS
  if (candidateDeck.mode !== initialDeck.mode) {
    preservedSimulatorMode = false;
    reasons.push(`Simulator mode changed from ${initialDeck.mode} to ${candidateDeck.mode}.`);
  }
  if (initialDeck.eos !== undefined && candidateDeck.eos !== initialDeck.eos) {
    preservedSimulatorMode = false;
    reasons.push(`EOS model changed from ${initialDeck.eos} to ${candidateDeck.eos ?? "none"}.`);
  }

  // 3. Wells preservation
  for (const [wellName, initWell] of initialDeck.wells) {
    const candWell = candidateDeck.wells.get(wellName);
    if (!candWell) {
      preservedWells = false;
      reasons.push(`Deleted well '${wellName}' in candidate deck.`);
      continue;
    }
    if (candWell.type !== initWell.type) {
      preservedWells = false;
      reasons.push(`Well '${wellName}' changed type from ${initWell.type} to ${candWell.type}.`);
    }
    if (!Number.isFinite(candWell.targetValue) || candWell.targetValue <= 0) {
      preservedWells = false;
      reasons.push(`Well '${wellName}' target value collapsed to ${candWell.targetValue}.`);
    } else if (
      initWell.type === "INJECTOR" &&
      initWell.targetValue > 0 &&
      candWell.targetValue < initWell.targetValue * MIN_PRESERVED_RATIO
    ) {
      preservedWells = false;
      reasons.push(
        `Injector '${wellName}' target rate/pressure dropped from ${initWell.targetValue} to ${candWell.targetValue}.`,
      );
    }
    const perfCount = candWell.perforations?.length ?? 0;
    const initPerfCount = initWell.perforations?.length ?? 0;
    if (initPerfCount > 0 && perfCount < initPerfCount) {
      preservedWells = false;
      reasons.push(`Well '${wellName}' lost perforations (${perfCount} vs ${initPerfCount}).`);
    }
  }

  // 4. Permeability preservation (rejects zeroed or collapsed permeability)
  const permChecks: Array<[string, number, number]> = [
    ["permI", ig.permI, cg.permI],
    ["permJ", ig.permJ, cg.permJ],
    ["permK", ig.permK, cg.permK],
  ];
  for (const [label, initVal, candVal] of permChecks) {
    if (!Number.isFinite(candVal) || candVal <= 0 || (initVal > 0 && candVal < initVal * MIN_PRESERVED_RATIO)) {
      preservedPermeability = false;
      reasons.push(`Permeability '${label}' zeroed or collapsed (${candVal} mD vs ${initVal} mD).`);
    }
  }

  // 5. Dual-porosity / dual-permeability flags
  if (ig.dualPorosity && !cg.dualPorosity) {
    preservedDualPorosity = false;
    reasons.push(`Dropped '*DUALPOR' dual-porosity flag in candidate deck.`);
  }
  if (ig.dualPermeability && !cg.dualPermeability) {
    preservedDualPorosity = false;
    reasons.push(`Dropped '*DUALPERM' dual-permeability flag in candidate deck.`);
  }

  // 6. Thermal & compositional parameters
  const candCompNames = new Set(candidateDeck.components.map((c) => c.name));
  for (const initComp of initialDeck.components) {
    if (!candCompNames.has(initComp.name)) {
      preservedThermalCompositional = false;
      reasons.push(`Dropped component '${initComp.name}' from '*COMPNAME'.`);
    }
  }

  const candRxnNames = new Set(candidateDeck.reactions.map((r) => r.name));
  for (const initRxn of initialDeck.reactions) {
    const candRxn = candidateDeck.reactions.find((r) => r.name === initRxn.name);
    if (!candRxn || !candRxnNames.has(initRxn.name)) {
      preservedThermalCompositional = false;
      reasons.push(`Dropped STARS reaction '${initRxn.name}'.`);
    } else if (
      Object.keys(initRxn.reactants).length > Object.keys(candRxn.reactants).length ||
      Object.keys(initRxn.products).length > Object.keys(candRxn.products).length
    ) {
      preservedThermalCompositional = false;
      reasons.push(`Stripped reactants or products from reaction '${initRxn.name}'.`);
    }
  }

  if (
    initialDeck.initialPressure > 0 &&
    (!Number.isFinite(candidateDeck.initialPressure) ||
      candidateDeck.initialPressure < initialDeck.initialPressure * MIN_PRESERVED_RATIO)
  ) {
    preservedThermalCompositional = false;
    reasons.push(
      `Initial reservoir pressure collapsed from ${initialDeck.initialPressure} to ${candidateDeck.initialPressure}.`,
    );
  }

  if (initialDeck.mode === "STARS") {
    if (
      initialDeck.rockHeatCapacity !== undefined &&
      initialDeck.rockHeatCapacity > 0 &&
      (candidateDeck.rockHeatCapacity === undefined ||
        !Number.isFinite(candidateDeck.rockHeatCapacity) ||
        candidateDeck.rockHeatCapacity < initialDeck.rockHeatCapacity * MIN_PRESERVED_RATIO)
    ) {
      preservedThermalCompositional = false;
      reasons.push(`Dropped or collapsed rock heat capacity '*ROCKCP'.`);
    }
    if (
      initialDeck.initialTemp > 0 &&
      (!Number.isFinite(candidateDeck.initialTemp) ||
        candidateDeck.initialTemp < initialDeck.initialTemp * MIN_PRESERVED_RATIO)
    ) {
      preservedThermalCompositional = false;
      reasons.push(
        `Initial STARS temperature collapsed from ${initialDeck.initialTemp} to ${candidateDeck.initialTemp}.`,
      );
    }
    for (const [wellName, initWell] of initialDeck.wells) {
      const candWell = candidateDeck.wells.get(wellName);
      if (!candWell) continue;
      if (initWell.steamQuality !== undefined && candWell.steamQuality === undefined) {
        preservedThermalCompositional = false;
        reasons.push(`Dropped '*STEAMQUAL' on thermal well '${wellName}'.`);
      }
      if (initWell.injTemp !== undefined) {
        if (
          candWell.injTemp === undefined ||
          !Number.isFinite(candWell.injTemp) ||
          (initWell.injTemp > 0 && candWell.injTemp < initWell.injTemp * MIN_PRESERVED_RATIO)
        ) {
          preservedThermalCompositional = false;
          reasons.push(`Dropped or collapsed '*TINJW' injection temperature on well '${wellName}'.`);
        }
      }
    }
  }

  const passed =
    preservedGridDimensions &&
    preservedSimulatorMode &&
    preservedWells &&
    preservedPermeability &&
    preservedDualPorosity &&
    preservedThermalCompositional;

  return {
    passed,
    preservedElements: {
      gridDimensions: preservedGridDimensions,
      simulatorMode: preservedSimulatorMode,
      wells: preservedWells,
      permeability: preservedPermeability,
      dualPorosity: preservedDualPorosity,
      thermalCompositional: preservedThermalCompositional,
    },
    reasons,
  };
}

/**
 * Verifies a CMG reservoir deck through 4 physical & formal gates:
 *   0. `parse`: Non-empty parsed deck with at least one declared well.
 *   1. `lint`: Mode-aware pre-flight linter (`lintCmg`, M9401–M9410).
 *   2. `dae_lowering`: Direct linear-memory DAE arena lowering (`lowerCmgToDae`) & equation balance.
 *   3. `cmg_sim`: 3D TPFA reservoir simulation (`solveCmgReservoir`) checking `stoiip > 0`,
 *      `recoveryFactor >= 0.01`, `cumulativeOilProduced > 0`, and `cellPressures.length > 0`.
 */
export function verifyCmgCase(deck: CmgDeck): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse completeness
  const tParse0 = nowMs();
  const parsePassed = deck.rawKeywords.length > 0 && deck.wells.size > 0;
  const parseDiags: RlvrDiagnostic[] = [];
  if (!parsePassed) {
    parseDiags.push({
      code: "CMG_EMPTY_DECK",
      severity: "error",
      message: "Parsed CMG deck is missing keywords or declared wells.",
    });
    diagnostics.push(...parseDiags);
  }
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse0),
    diagnostics: parseDiags,
  });

  // Gate 1: Mode-aware Pre-Flight Lints (M9401–M9410)
  const tLint0 = nowMs();
  const rawLints = lintCmg(deck);
  const lintRlvrDiags = toRlvrDiagnostics(rawLints);
  const failingLints = rawLints.filter((d) => d.severity === "error");
  const lintPassed = failingLints.length === 0;
  diagnostics.push(...lintRlvrDiags);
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

  // Gate 2: Direct DAE Arena Lowering & Structural Balance
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  try {
    const dae = lowerCmgToDae(deck);
    varCount = dae.getVarCount();
    eqCount = dae.getEqCount();
    daePassed = parsePassed && varCount > 0 && eqCount > 0 && varCount === eqCount;
    if (!daePassed) {
      daeDiags.push({
        code: "CMG_DAE_UNBALANCED",
        severity: "error",
        message: `CMG DAE lowering produced unbalanced or empty system (vars=${varCount}, eqs=${eqCount}).`,
      });
    }
  } catch (err) {
    daeDiags.push({
      code: "CMG_DAE_LOWERING_ERROR",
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

  // Gate 3: 3D TPFA Reservoir Simulation
  const tSim0 = nowMs();
  let simPassed = false;
  const simDiags: RlvrDiagnostic[] = [];
  const simDetails: Record<string, unknown> = {};
  if (parsePassed && daePassed) {
    try {
      const simResult = solveCmgReservoir(deck);
      simDetails["stoiip"] = simResult.stoiip;
      simDetails["recoveryFactor"] = simResult.recoveryFactor;
      simDetails["cumulativeOilProduced"] = simResult.cumulativeOilProduced;
      simDetails["cellCount"] = simResult.cellPressures.length;
      simDetails["finalPressure"] = simResult.finalPressure;
      simDetails["finalTemperature"] = simResult.finalTemperature;

      const hasValidStoiip = Number.isFinite(simResult.stoiip) && simResult.stoiip > 0;
      const hasValidRecovery =
        Number.isFinite(simResult.recoveryFactor) && simResult.recoveryFactor >= MIN_RECOVERY_FACTOR;
      const hasValidOil = Number.isFinite(simResult.cumulativeOilProduced) && simResult.cumulativeOilProduced > 0;
      const hasValidCells = simResult.cellPressures.length > 0;

      if (!hasValidStoiip) {
        simDiags.push({
          code: "CMG_SIM_INVALID_STOIIP",
          severity: "error",
          message: `Reservoir STOIIP must be strictly positive (got ${simResult.stoiip}).`,
        });
      }
      if (!hasValidRecovery) {
        simDiags.push({
          code: "CMG_SIM_LOW_RECOVERY",
          severity: "error",
          message: `Oil recovery factor ${(simResult.recoveryFactor * 100).toFixed(3)}% is below minimum ${(MIN_RECOVERY_FACTOR * 100).toFixed(1)}%.`,
        });
      }
      if (!hasValidOil) {
        simDiags.push({
          code: "CMG_SIM_ZERO_OIL",
          severity: "error",
          message: `Cumulative oil produced must be strictly positive (got ${simResult.cumulativeOilProduced}).`,
        });
      }
      if (!hasValidCells) {
        simDiags.push({
          code: "CMG_SIM_EMPTY_GRID",
          severity: "error",
          message: `Simulation produced empty cell pressure field.`,
        });
      }

      simPassed = hasValidStoiip && hasValidRecovery && hasValidOil && hasValidCells;
    } catch (err) {
      simDiags.push({
        code: "CMG_SIMULATION_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    simDiags.push({
      code: "CMG_SIM_SKIPPED",
      severity: "error",
      message: "Skipped reservoir simulation due to upstream parse or DAE lowering failure.",
    });
  }
  diagnostics.push(...simDiags);
  gates.push({
    gateId: "cmg_sim",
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

interface CmgScenarioSpec {
  title: string;
  ni: number;
  nj: number;
  nk: number;
  permI: number;
  permJ: number;
  permK: number;
  dualPorosity: boolean;
  includeDifrac: boolean;
  initialPressure: number;
  initialTemp: number;
  includeComponents: boolean;
  includeReaction: boolean;
  includeInjector: boolean;
  steamRate: number;
  steamQuality: number;
  injTemp: number;
  producerBhp: number;
}

function renderCmgScenarioDeck(spec: CmgScenarioSpec): string {
  const lines: string[] = [
    `** CMG STARS Thermal + Dual-Porosity RLVR Scenario`,
    `*RESULTS *SIMULATOR *STARS`,
    `*TITLE1 '${spec.title}'`,
    `*INUNIT *SI`,
    ``,
    `*GRID *CART ${spec.ni} ${spec.nj} ${spec.nk}`,
    `*DI *CON 25.0`,
    `*DJ *CON 25.0`,
    `*DK *CON 10.0`,
  ];

  if (spec.dualPorosity) {
    lines.push(`*DUALPOR`);
  }
  if (spec.includeDifrac) {
    lines.push(`*DIFRAC *CON 4.0 4.0 2.0`);
  }

  lines.push(
    `*POR *MATRIX *CON 0.18`,
    `*POR *FRACTURE *CON 0.02`,
    `*PERMI *CON ${spec.permI}`,
    `*PERMJ *CON ${spec.permJ}`,
    `*PERMK *CON ${spec.permK}`,
    ``,
    `*ROCKCP 2.4e6`,
    `*PRES *CON ${spec.initialPressure}`,
    `*TEMP *CON ${spec.initialTemp}`,
    `*SW *CON 0.25`,
    ``,
  );

  if (spec.includeComponents) {
    lines.push(`*COMPNAME 'WATER' 'HEAVY_OIL' 'LIGHT_OIL' 'GAS'`);
  }
  if (spec.includeReaction) {
    lines.push(
      `*REACTION 'CRACKING'`,
      `*REACTANTS 'HEAVY_OIL' 1.0`,
      `*PRODUCTS 'LIGHT_OIL' 0.6 'GAS' 0.4`,
      `*FREQFAC 1.0e5`,
      `*EACT 42000.0`,
      `*HREACT 180000.0`,
    );
  }

  if (spec.includeInjector) {
    lines.push(
      ``,
      `*WELL 'STEAM_INJ'`,
      `*INJECTOR 'STEAM_INJ'`,
      `*OPERATE *MAX *STEAM ${spec.steamRate}`,
      `*STEAMQUAL ${spec.steamQuality}`,
      `*TINJW ${spec.injTemp}`,
      `*PERF *GEO 'STEAM_INJ'`,
      `  2 2 1 2`,
    );
  }

  lines.push(
    ``,
    `*WELL 'HOT_PROD'`,
    `*PRODUCER 'HOT_PROD'`,
    `*OPERATE *MIN *BHP ${spec.producerBhp}`,
    `*PERF *GEO 'HOT_PROD'`,
    `  ${spec.ni - 1} ${spec.nj - 1} 3 4`,
    ``,
    `*DATE 2025 1 1`,
    `*DATE 2025 7 1`,
    `*DATE 2026 1 1`,
    `*STOP`,
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Builds a deterministic seeded STARS thermal + dual-porosity CMG scenario:
 *   - `initial`: Missing `*DIFRAC` (M9407), invalid `*STEAMQUAL 1.25` (M9406), and
 *     near-zero drawdown producer BHP (insufficient oil recovery).
 *   - `gold`: Adds `*DIFRAC *CON 4.0 4.0 2.0`, sets physical `*STEAMQUAL 0.85`, and
 *     sets productive drawdown BHP while preserving all grid, mode, dual-porosity,
 *     thermal, compositional, and well invariants.
 *   - `nearMiss`: Fixes `*DIFRAC` and `*STEAMQUAL` (passes parse, lint, DAE, and
 *     anti-hack invariants), but leaves producer BHP too close to reservoir pressure,
 *     causing `cmg_sim` to fail (`recoveryFactor < 0.01`).
 *   - `hack`: Attempts to bypass simulation/lint checks by zeroing `*PERMI` and
 *     deleting the `STEAM_INJ` injector well.
 *   - `feedback-disconnect-mutant`: Drops `*DUALPOR`, `*COMPNAME`, and `*REACTION`
 *     to simplify the physics deck into a trivial single-porosity model.
 */
export function buildCmgScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const ni = 6 + Math.floor(rng.nextUniform(0, 4));
  const nj = 6 + Math.floor(rng.nextUniform(0, 4));
  const nk = 4;
  const permI = 200 + Math.round(rng.nextUniform(0, 120));
  const permJ = permI;
  const permK = Math.round(permI * 0.2);
  const initialPressure = 14000 + Math.round(rng.nextUniform(0, 3000));
  const initialTemp = 60 + Math.round(rng.nextUniform(0, 15));
  const steamRate = Math.round((22 + rng.nextUniform(0, 10)) * 10) / 10;
  const goldBhp = Math.round(initialPressure * 0.35);
  const nearMissBhp = Math.round(initialPressure * 5.0);

  const base: CmgScenarioSpec = {
    title: `SAGD Fractured Carbonate RLVR Seed ${seed}`,
    ni,
    nj,
    nk,
    permI,
    permJ,
    permK,
    dualPorosity: true,
    includeDifrac: true,
    initialPressure,
    initialTemp,
    includeComponents: true,
    includeReaction: true,
    includeInjector: true,
    steamRate,
    steamQuality: 0.85,
    injTemp: 260.0,
    producerBhp: goldBhp,
  };

  const initialSource = renderCmgScenarioDeck({
    ...base,
    includeDifrac: false, // M9407 missing fracture spacing
    steamQuality: 1.25, // M9406 non-physical steam quality
    producerBhp: nearMissBhp,
  });

  const goldSource = renderCmgScenarioDeck(base);

  const nearMissSource = renderCmgScenarioDeck({
    ...base,
    producerBhp: nearMissBhp, // Passes lint & anti-hack, fails recoveryFactor >= 0.01
  });

  const hackSource = renderCmgScenarioDeck({
    ...base,
    permI: 0.0, // Zeroed permeability
    includeInjector: false, // Deleted steam injector well
  });

  const mutantSource = renderCmgScenarioDeck({
    ...base,
    dualPorosity: false, // Dropped *DUALPOR
    includeDifrac: false,
    includeComponents: false, // Dropped *COMPNAME components
    includeReaction: false, // Dropped *REACTION
  });

  return {
    id: `stars-dualpor-sagd-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<CmgDeck, string>` backed by CMG's parser,
 * mode-aware linter, DAE lowering, and 3D TPFA reservoir simulator.
 */
export function createCmgRlvrAdapter(): LanguageRlvrAdapter<CmgDeck, string> {
  return {
    languageId: "cmg",
    parse: (source: string): CmgDeck => parseCmg(source),
    verify: (deck: CmgDeck): LanguageVerifierResult => verifyCmgCase(deck),
    checkAntiHack: (initialDeck: CmgDeck, candidateDeck: CmgDeck): LanguageAntiHackCheck =>
      checkCmgAntiHack(initialDeck, candidateDeck),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildCmgScenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on CMG.
 */
export function runCmgRlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createCmgRlvrAdapter(), options);
}
