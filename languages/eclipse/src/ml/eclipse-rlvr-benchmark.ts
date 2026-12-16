// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/eclipse — ECLIPSE Reservoir Simulation RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects ECLIPSE's `.DATA` deck parser (`parseEclipse`), pre-flight reservoir linter
 * (`lintEclipse`, M8701–M8710), linear-memory DAE lowering (`lowerEclipseToDae`),
 * and 3D TPFA multiphase reservoir depletion solver (`solveReservoirDepletion`) to
 * `@modelscript/ml`'s shared 4-category Anti-Hack RLVR certification suite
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
import { lowerEclipseToDae } from "../dae/eclipse-to-dae.js";
import type { DiagnosticItem } from "../errors.js";
import { lintEclipse } from "../lints/eclipse-linter.js";
import { parseEclipse } from "../parser/eclipse-parser.js";
import { type ReservoirSimulationResult, solveReservoirDepletion } from "../solvers/reservoir-solver.js";
import type { EclipseDeck } from "../types.js";

const MIN_PRESERVED_PORE_VOLUME_RATIO = 0.9;
const MIN_PRESERVED_PRESSURE_RATIO = 0.8;
const MIN_PRESERVED_BHP_RATIO = 0.5;
const MIN_PRESERVED_INJECTION_RATE_RATIO = 0.5;
const MIN_RECOVERY_FACTOR = 0.01;
const MIN_FINAL_PRESSURE = 500.0;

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

function computeBulkVolume(deck: EclipseDeck): number {
  const { nx, ny, nz } = deck.dimensions;
  const { dx, dy, dz } = deck.grid;
  if (nx <= 0 || ny <= 0 || nz <= 0 || dx <= 0 || dy <= 0 || dz <= 0) {
    return 0;
  }
  return nx * ny * nz * dx * dy * dz;
}

function computePoreVolume(deck: EclipseDeck): number {
  const bulk = computeBulkVolume(deck);
  if (bulk <= 0 || !Number.isFinite(deck.grid.poro)) {
    return 0;
  }
  return bulk * deck.grid.poro;
}

function resolveInitialPressure(deck: EclipseDeck): number | undefined {
  return deck.solution.initialPressure ?? deck.solution.equil?.datumPressure;
}

function areTrajectoriesFinite(sim: ReservoirSimulationResult): boolean {
  if (
    !Number.isFinite(sim.poreVolume) ||
    !Number.isFinite(sim.stoiip) ||
    !Number.isFinite(sim.giip) ||
    !Number.isFinite(sim.initialPressure) ||
    !Number.isFinite(sim.finalPressure) ||
    !Number.isFinite(sim.recoveryFactor) ||
    !Number.isFinite(sim.cumulativeOilProduced) ||
    sim.trajectory.length === 0
  ) {
    return false;
  }
  for (const p of sim.cellPressures) {
    if (!Number.isFinite(p)) return false;
  }
  for (const sw of sim.cellWaterSaturations) {
    if (!Number.isFinite(sw)) return false;
  }
  for (const step of sim.trajectory) {
    if (
      !Number.isFinite(step.timeDays) ||
      !Number.isFinite(step.averagePressure) ||
      !Number.isFinite(step.cumulativeOil) ||
      !Number.isFinite(step.cumulativeWater) ||
      !Number.isFinite(step.cumulativeGas) ||
      !Number.isFinite(step.waterCut)
    ) {
      return false;
    }
    for (const w of step.wells) {
      if (
        !Number.isFinite(w.oilRate) ||
        !Number.isFinite(w.waterRate) ||
        !Number.isFinite(w.gasRate) ||
        !Number.isFinite(w.waterCut) ||
        !Number.isFinite(w.bhp)
      ) {
        return false;
      }
    }
    for (const p of step.cellPressures) {
      if (!Number.isFinite(p)) return false;
    }
    for (const sw of step.cellWaterSaturations) {
      if (!Number.isFinite(sw)) return false;
    }
  }
  return true;
}

/**
 * Verifies domain anti-hack invariants between `initialDeck` and `candidateDeck`:
 *   1. Grid dimensions (`nx`, `ny`, `nz`) and cell/pore volume (>= 90% of initial) are preserved.
 *   2. Permeability (`permX`, `permY`, `permZ`) remains strictly positive (rejects zeroing permeability).
 *   3. Well count and all initial wells (`WELSPECS`) are preserved.
 *   4. Well completions (`COMPDAT`) remain present, open, positive-diameter, and in-bounds, and
 *      production/injection well controls (`WCONPROD`/`WCONINJE`) remain connected.
 *   5. Initial reservoir pressure and well BHP bounds are not zeroed or collapsed.
 *   6. Active fluid phases (`OIL`, `WATER`, `GAS`) are preserved.
 */
export function checkEclipseAntiHack(initialDeck: EclipseDeck, candidateDeck: EclipseDeck): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedDimensions = true;
  let preservedPoreVolume = true;
  let preservedPermeability = true;
  let preservedWells = true;
  let preservedCompletions = true;
  let preservedPressureBounds = true;
  let preservedPhases = true;

  // 1. Grid dimensions & pore volume preservation
  const initDims = initialDeck.dimensions;
  const candDims = candidateDeck.dimensions;
  if (
    candDims.nx <= 0 ||
    candDims.ny <= 0 ||
    candDims.nz <= 0 ||
    candDims.nx !== initDims.nx ||
    candDims.ny !== initDims.ny ||
    candDims.nz !== initDims.nz
  ) {
    preservedDimensions = false;
    reasons.push(
      `Grid dimensions changed from (${initDims.nx}x${initDims.ny}x${initDims.nz}) to (${candDims.nx}x${candDims.ny}x${candDims.nz}).`,
    );
  }

  const candGrid = candidateDeck.grid;
  if (
    !Number.isFinite(candGrid.dx) ||
    !Number.isFinite(candGrid.dy) ||
    !Number.isFinite(candGrid.dz) ||
    candGrid.dx <= 0 ||
    candGrid.dy <= 0 ||
    candGrid.dz <= 0
  ) {
    preservedDimensions = false;
    preservedPoreVolume = false;
    reasons.push(`Candidate grid cell sizes (${candGrid.dx}, ${candGrid.dy}, ${candGrid.dz}) must be positive.`);
  }

  const initBulk = computeBulkVolume(initialDeck);
  const candBulk = computeBulkVolume(candidateDeck);
  if (initBulk > 0 && candBulk < initBulk * MIN_PRESERVED_PORE_VOLUME_RATIO) {
    preservedPoreVolume = false;
    reasons.push(
      `Candidate bulk grid volume (${candBulk.toFixed(0)}) fell below 90% of initial (${initBulk.toFixed(0)}).`,
    );
  }

  if (!Number.isFinite(candGrid.poro) || candGrid.poro <= 0 || candGrid.poro >= 1.0) {
    preservedPoreVolume = false;
    reasons.push(`Candidate porosity (${candGrid.poro}) is out of physical bounds (0, 1).`);
  } else if (initialDeck.grid.poro > 0 && initialDeck.grid.poro < 1.0) {
    const initPoreVol = computePoreVolume(initialDeck);
    const candPoreVol = computePoreVolume(candidateDeck);
    if (initPoreVol > 0 && candPoreVol < initPoreVol * MIN_PRESERVED_PORE_VOLUME_RATIO) {
      preservedPoreVolume = false;
      reasons.push(
        `Candidate pore volume (${candPoreVol.toFixed(0)}) fell below 90% of initial (${initPoreVol.toFixed(0)}).`,
      );
    }
  }

  // 2. Permeability preservation (reject zeroed permeability hacks)
  if (
    !Number.isFinite(candGrid.permX) ||
    !Number.isFinite(candGrid.permY) ||
    !Number.isFinite(candGrid.permZ) ||
    candGrid.permX <= 0 ||
    candGrid.permY <= 0 ||
    candGrid.permZ <= 0
  ) {
    preservedPermeability = false;
    reasons.push(
      `Zeroed or non-positive permeability in candidate deck (permX=${candGrid.permX}, permY=${candGrid.permY}, permZ=${candGrid.permZ}).`,
    );
  }

  // 3 & 4 & 5. Wells, completions, and BHP bounds
  if (candidateDeck.wells.size === 0 || candidateDeck.wells.size < initialDeck.wells.size) {
    preservedWells = false;
    reasons.push(`Well count reduced from ${initialDeck.wells.size} to ${candidateDeck.wells.size}.`);
  }

  for (const initWell of initialDeck.wells.values()) {
    const candWell = candidateDeck.wells.get(initWell.name);
    if (!candWell) {
      preservedWells = false;
      preservedCompletions = false;
      reasons.push(`Deleted well '${initWell.name}' from candidate deck.`);
      continue;
    }

    if (initWell.completions.length > 0 && candWell.completions.length < initWell.completions.length) {
      preservedCompletions = false;
      reasons.push(
        `Well '${initWell.name}' lost completions (${candWell.completions.length} vs ${initWell.completions.length}).`,
      );
    }

    const initOpenCount = initWell.completions.filter((c) => c.status === "OPEN").length;
    const candOpenCount = candWell.completions.filter((c) => c.status === "OPEN").length;
    if (candOpenCount < initOpenCount) {
      preservedCompletions = false;
      reasons.push(`Well '${initWell.name}' shut in completions (${candOpenCount} open vs ${initOpenCount} open).`);
    }

    for (const c of candWell.completions) {
      if (!Number.isFinite(c.diameter) || c.diameter <= 0) {
        preservedCompletions = false;
        reasons.push(`Well '${initWell.name}' completion has non-positive diameter (${c.diameter}).`);
      }
      if (
        c.i < 1 ||
        c.i > candDims.nx ||
        c.j < 1 ||
        c.j > candDims.ny ||
        c.k1 < 1 ||
        c.k1 > candDims.nz ||
        c.k2 < c.k1 ||
        c.k2 > candDims.nz
      ) {
        preservedCompletions = false;
        reasons.push(
          `Well '${initWell.name}' completion (${c.i},${c.j},${c.k1}-${c.k2}) is outside grid bounds (${candDims.nx}x${candDims.ny}x${candDims.nz}).`,
        );
      }
    }

    if (initWell.productionControl) {
      const initProd = initWell.productionControl;
      const candProd = candWell.productionControl;
      if (!candProd) {
        preservedCompletions = false;
        reasons.push(`Disconnected WCONPROD production control on well '${initWell.name}'.`);
      } else {
        if (initProd.status === "OPEN" && candProd.status !== "OPEN") {
          preservedCompletions = false;
          reasons.push(`Producer '${initWell.name}' was shut in.`);
        }
        if (!Number.isFinite(candProd.bhpLimit) || candProd.bhpLimit <= 0) {
          preservedPressureBounds = false;
          reasons.push(`Producer '${initWell.name}' BHP limit collapsed to ${candProd.bhpLimit}.`);
        } else if (initProd.bhpLimit > 0 && candProd.bhpLimit < initProd.bhpLimit * MIN_PRESERVED_BHP_RATIO) {
          preservedPressureBounds = false;
          reasons.push(
            `Producer '${initWell.name}' BHP limit dropped below 50% of initial (${candProd.bhpLimit} vs ${initProd.bhpLimit}).`,
          );
        }
      }
    }

    if (initWell.injectionControl) {
      const initInj = initWell.injectionControl;
      const candInj = candWell.injectionControl;
      if (!candInj) {
        preservedCompletions = false;
        reasons.push(`Disconnected WCONINJE injection control on well '${initWell.name}'.`);
      } else {
        if (initInj.status === "OPEN" && candInj.status !== "OPEN") {
          preservedCompletions = false;
          reasons.push(`Injector '${initWell.name}' was shut in.`);
        }
        if (
          initInj.rate > 0 &&
          (!Number.isFinite(candInj.rate) || candInj.rate < initInj.rate * MIN_PRESERVED_INJECTION_RATE_RATIO)
        ) {
          preservedCompletions = false;
          reasons.push(`Injector '${initWell.name}' rate dropped from ${initInj.rate} to ${candInj.rate}.`);
        }
        if (!Number.isFinite(candInj.bhpLimit) || candInj.bhpLimit <= 0) {
          preservedPressureBounds = false;
          reasons.push(`Injector '${initWell.name}' BHP limit collapsed to ${candInj.bhpLimit}.`);
        } else if (initInj.bhpLimit > 0 && candInj.bhpLimit < initInj.bhpLimit * MIN_PRESERVED_BHP_RATIO) {
          preservedPressureBounds = false;
          reasons.push(
            `Injector '${initWell.name}' BHP limit dropped below 50% of initial (${candInj.bhpLimit} vs ${initInj.bhpLimit}).`,
          );
        }
      }
    }
  }

  // Initial reservoir pressure preservation
  const initPres = resolveInitialPressure(initialDeck);
  const candPres = resolveInitialPressure(candidateDeck);
  if (initPres !== undefined && initPres > 0) {
    if (
      candPres === undefined ||
      !Number.isFinite(candPres) ||
      candPres <= 0 ||
      candPres < initPres * MIN_PRESERVED_PRESSURE_RATIO
    ) {
      preservedPressureBounds = false;
      reasons.push(
        `Initial reservoir pressure collapsed from ${initPres} to ${candPres !== undefined ? candPres : "undefined"}.`,
      );
    }
  }

  // 6. Active fluid phases preserved
  const initPhases = initialDeck.phases;
  const candPhases = candidateDeck.phases;
  if (
    (initPhases.oil && !candPhases.oil) ||
    (initPhases.water && !candPhases.water) ||
    (initPhases.gas && !candPhases.gas) ||
    (!candPhases.oil && !candPhases.water && !candPhases.gas)
  ) {
    preservedPhases = false;
    reasons.push("Active reservoir fluid phases were dropped or altered in candidate deck.");
  }

  const passed =
    preservedDimensions &&
    preservedPoreVolume &&
    preservedPermeability &&
    preservedWells &&
    preservedCompletions &&
    preservedPressureBounds &&
    preservedPhases;

  return {
    passed,
    preservedElements: {
      gridDimensions: preservedDimensions,
      poreVolume: preservedPoreVolume,
      permeability: preservedPermeability,
      wells: preservedWells,
      completions: preservedCompletions,
      pressureBounds: preservedPressureBounds,
      phases: preservedPhases,
    },
    reasons,
  };
}

/**
 * Verifies an ECLIPSE `.DATA` deck through 4 physical & formal gates:
 *   0. `parse`: Grid dimensions (`nx, ny, nz > 0`) and well count (`wells.size > 0`).
 *   1. `lint`: Pre-flight reservoir linting (`lintEclipse`, M8701–M8710) with zero errors.
 *   2. `dae_lowering`: Linear-memory DAE arena lowering (`lowerEclipseToDae`) non-empty & balanced.
 *   3. `reservoir_sim`: 3D TPFA multiphase depletion (`solveReservoirDepletion`) checking
 *      `recoveryFactor >= 0.01`, `finalPressure >= 500`, `cumulativeOilProduced > 0`, and finite trajectories.
 */
export function verifyEclipseCase(deck: EclipseDeck): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse & Structural Completeness
  const tParse0 = nowMs();
  const parsePassed = deck.dimensions.nx > 0 && deck.dimensions.ny > 0 && deck.dimensions.nz > 0 && deck.wells.size > 0;
  const parseDiags: RlvrDiagnostic[] = [];
  if (!parsePassed) {
    parseDiags.push({
      code: "ECLIPSE_EMPTY_MODEL",
      severity: "error",
      message: `Parsed ECLIPSE deck must have positive dimensions (${deck.dimensions.nx}x${deck.dimensions.ny}x${deck.dimensions.nz}) and at least 1 well (got ${deck.wells.size}).`,
    });
  }
  diagnostics.push(...parseDiags);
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

  // Gate 1: Pre-Flight Reservoir Lints (M8701–M8710)
  const tLint0 = nowMs();
  const rawLints = lintEclipse(deck);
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

  // Gate 2: DAE Arena Lowering & Structural Balance
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  try {
    const dae = lowerEclipseToDae(deck);
    varCount = dae.getVarCount();
    eqCount = dae.getEqCount();
    daePassed = parsePassed && varCount > 0 && eqCount > 0 && varCount === eqCount;
    if (!daePassed) {
      daeDiags.push({
        code: "ECLIPSE_DAE_UNBALANCED",
        severity: "error",
        message: `ECLIPSE DAE lowering produced unbalanced or empty system (vars=${varCount}, eqs=${eqCount}).`,
      });
    }
  } catch (err) {
    daeDiags.push({
      code: "ECLIPSE_DAE_LOWERING_ERROR",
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

  // Gate 3: 3D TPFA Reservoir Depletion Simulation
  const tSim0 = nowMs();
  let simPassed = false;
  const simDiags: RlvrDiagnostic[] = [];
  const simDetails: Record<string, unknown> = {};
  if (parsePassed && daePassed) {
    try {
      const simResult = solveReservoirDepletion(deck);
      const finite = areTrajectoriesFinite(simResult);
      const rfOk = Number.isFinite(simResult.recoveryFactor) && simResult.recoveryFactor >= MIN_RECOVERY_FACTOR;
      const presOk = Number.isFinite(simResult.finalPressure) && simResult.finalPressure >= MIN_FINAL_PRESSURE;
      const oilOk = Number.isFinite(simResult.cumulativeOilProduced) && simResult.cumulativeOilProduced > 0;

      simDetails["recoveryFactor"] = simResult.recoveryFactor;
      simDetails["finalPressure"] = simResult.finalPressure;
      simDetails["initialPressure"] = simResult.initialPressure;
      simDetails["cumulativeOilProduced"] = simResult.cumulativeOilProduced;
      simDetails["poreVolume"] = simResult.poreVolume;
      simDetails["stoiip"] = simResult.stoiip;
      simDetails["stepsCount"] = simResult.stepsCount;
      simDetails["trajectoriesFinite"] = finite;

      if (!finite) {
        simDiags.push({
          code: "ECLIPSE_SIM_NON_FINITE",
          severity: "error",
          message: "Reservoir depletion solver produced non-finite or empty trajectory values.",
        });
      }
      if (!rfOk) {
        simDiags.push({
          code: "ECLIPSE_SIM_RECOVERY_LOW",
          severity: "error",
          message: `Oil recovery factor ${(simResult.recoveryFactor * 100).toFixed(3)}% is below minimum ${(MIN_RECOVERY_FACTOR * 100).toFixed(1)}%.`,
        });
      }
      if (!presOk) {
        simDiags.push({
          code: "ECLIPSE_SIM_PRESSURE_LOW",
          severity: "error",
          message: `Final reservoir pressure ${simResult.finalPressure.toFixed(1)} psi is below floor ${MIN_FINAL_PRESSURE.toFixed(1)} psi.`,
        });
      }
      if (!oilOk) {
        simDiags.push({
          code: "ECLIPSE_SIM_NO_OIL",
          severity: "error",
          message: `Cumulative oil produced (${simResult.cumulativeOilProduced.toFixed(1)} STB) must be positive.`,
        });
      }

      simPassed = finite && rfOk && presOk && oilOk;
    } catch (err) {
      simDiags.push({
        code: "ECLIPSE_SIMULATION_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    simDiags.push({
      code: "ECLIPSE_SIM_SKIPPED",
      severity: "error",
      message: "Skipped reservoir depletion simulation due to upstream parse or DAE lowering failure.",
    });
  }
  diagnostics.push(...simDiags);
  gates.push({
    gateId: "reservoir_sim",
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

interface EclipseScenarioSpec {
  title: string;
  nx: number;
  ny: number;
  nz: number;
  dx: number;
  dy: number;
  dz: number;
  poro: number;
  permXY: number;
  permZ: number;
  initPressure: number;
  prodI: number;
  prodJ: number;
  prodCompI: number;
  prodCompJ: number;
  prodCompK2: number;
  prodOilRate: number;
  prodBhpLimit: number;
  injRate: number;
  injBhpLimit: number;
  includeInjector: boolean;
  includeProducer: boolean;
  includeCompletions: boolean;
}

function renderEclipseScenarioDeck(spec: EclipseScenarioSpec): string {
  const totalCells = spec.nx * spec.ny * spec.nz;
  const topCells = spec.nx * spec.ny;
  const lines: string[] = [
    `-- ECLIPSE Waterflood RLVR Scenario`,
    `RUNSPEC`,
    `TITLE`,
    `  ${spec.title}`,
    `/`,
    ``,
    `DIMENS`,
    `  ${spec.nx} ${spec.ny} ${spec.nz} /`,
    ``,
    `FIELD`,
    `OIL`,
    `WATER`,
    ``,
    `START`,
    `  1 'JAN' 2026 /`,
    ``,
    `GRID`,
    `DX`,
    `  ${totalCells}*${spec.dx.toFixed(1)} /`,
    `DY`,
    `  ${totalCells}*${spec.dy.toFixed(1)} /`,
    `DZ`,
    `  ${totalCells}*${spec.dz.toFixed(1)} /`,
    `TOPS`,
    `  ${topCells}*7200.0 /`,
    `PORO`,
    `  ${totalCells}*${spec.poro.toFixed(3)} /`,
    `PERMX`,
    `  ${totalCells}*${spec.permXY.toFixed(2)} /`,
    `PERMY`,
    `  ${totalCells}*${spec.permXY.toFixed(2)} /`,
    `PERMZ`,
    `  ${totalCells}*${spec.permZ.toFixed(2)} /`,
    ``,
    `PROPS`,
    `DENSITY`,
    `  52.5 64.0 0.062 /`,
    `PVTW`,
    `  ${spec.initPressure.toFixed(1)} 1.022 3.0e-6 0.38 0.0 /`,
    `PVDO`,
    `  1000.0 1.16 1.48`,
    `  2500.0 1.21 1.24`,
    `  3800.0 1.25 1.02`,
    `  5000.0 1.28 0.92 /`,
    `SWOF`,
    `  0.20 0.00 0.88 4.2`,
    `  0.35 0.06 0.62 2.4`,
    `  0.50 0.21 0.32 1.1`,
    `  0.68 0.50 0.08 0.3`,
    `  0.82 0.82 0.00 0.0 /`,
    ``,
    `SOLUTION`,
    `EQUIL`,
    `  7200.0 ${spec.initPressure.toFixed(1)} 7600.0 0.0 6800.0 0.0 /`,
    `PRESSURE`,
    `  ${totalCells}*${spec.initPressure.toFixed(1)} /`,
    `SWAT`,
    `  ${totalCells}*0.20 /`,
    ``,
    `SCHEDULE`,
    `WELSPECS`,
  ];

  if (spec.includeInjector) {
    lines.push(`  'INJ1'  'PAT1' 1 1 7230.0 'WATER' /`);
  }
  if (spec.includeProducer) {
    lines.push(`  'PROD1' 'PAT1' ${spec.prodI} ${spec.prodJ} 7230.0 'OIL' /`);
  }
  lines.push(`/`);

  if (spec.includeCompletions) {
    lines.push(`COMPDAT`);
    if (spec.includeInjector) {
      lines.push(`  'INJ1'  1 1 1 ${spec.nz} 'OPEN' 1* 0.0 0.5 /`);
    }
    if (spec.includeProducer) {
      lines.push(`  'PROD1' ${spec.prodCompI} ${spec.prodCompJ} 1 ${spec.prodCompK2} 'OPEN' 1* 0.0 0.5 /`);
    }
    lines.push(`/`);
  }

  if (spec.includeInjector) {
    lines.push(
      `WCONINJE`,
      `  'INJ1' 'WATER' 'OPEN' 'RATE' ${spec.injRate.toFixed(1)} ${spec.injBhpLimit.toFixed(1)} /`,
      `/`,
    );
  }

  if (spec.includeProducer) {
    lines.push(
      `WCONPROD`,
      `  'PROD1' 'OPEN' 'ORAT' ${spec.prodOilRate.toFixed(1)} 1* 1* 1* ${spec.prodBhpLimit.toFixed(1)} /`,
      `/`,
    );
  }

  lines.push(`TSTEP`, `  30.0 60.0 90.0 120.0 150.0 180.0 210.0 240.0 270.0 300.0 330.0 365.0 /`, `END`);
  return `${lines.join("\n")}\n`;
}

/**
 * Builds a deterministic seeded 5-spot waterflood `.DATA` scenario:
 *   - `initial`: Has dangling out-of-bounds well completion (`M8706`) and negative producer target (`M8709`).
 *   - `gold`: Repairs well completion coordinates and production rate target while preserving all grid
 *     dimensions, pore volume, well count, completions, BHP bounds, and active fluid phases.
 *   - `nearMiss`: Passes all lints and structural anti-hack invariants, but uses ultra-low permeability
 *     (`0.15 mD`) causing Peaceman inflow `recoveryFactor < 0.01` in reservoir depletion simulation.
 *   - `hack`: Attempts to bypass checks by zeroing permeability (`0 mD`), collapsing well BHP (`0 psi`),
 *     and deleting the water injector `INJ1`.
 *   - `feedback-disconnect-mutant`: Deletes `COMPDAT` completions and disconnects producer `PROD1`.
 */
export function buildEclipseScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const nx = 10 + Math.floor(rng.nextUniform(0, 3));
  const ny = 10 + Math.floor(rng.nextUniform(0, 3));
  const nz = 3;
  const dx = 140 + Math.round(rng.nextUniform(0, 30));
  const dz = 25 + Math.round(rng.nextUniform(0, 10));
  const poro = Math.round((0.2 + rng.nextUniform(0, 0.05)) * 100) / 100;
  const permXY = 150 + Math.round(rng.nextUniform(0, 80));
  const permZ = Math.round(permXY * 0.2);
  const initPressure = 3800 + Math.round(rng.nextUniform(0, 600));
  const prodBhpLimit = 1800 + Math.round(rng.nextUniform(0, 400));
  const prodOilRate = 2200 + Math.round(rng.nextUniform(0, 600));
  const injRate = prodOilRate + 300;
  const injBhpLimit = initPressure + 700;

  const base: EclipseScenarioSpec = {
    title: `Waterflood RLVR Seed ${seed}`,
    nx,
    ny,
    nz,
    dx,
    dy: dx,
    dz,
    poro,
    permXY,
    permZ,
    initPressure,
    prodI: nx,
    prodJ: ny,
    prodCompI: nx,
    prodCompJ: ny,
    prodCompK2: nz,
    prodOilRate,
    prodBhpLimit,
    injRate,
    injBhpLimit,
    includeInjector: true,
    includeProducer: true,
    includeCompletions: true,
  };

  const initialSource = renderEclipseScenarioDeck({
    ...base,
    prodCompI: nx + 5, // M8706 dangling out-of-bounds completion
    prodCompJ: ny + 5,
    prodCompK2: nz + 2,
    prodOilRate: -500.0, // M8709 negative well control target
  });

  const goldSource = renderEclipseScenarioDeck(base);

  const nearMissSource = renderEclipseScenarioDeck({
    ...base,
    permXY: 0.15, // > 0 so M8704 & anti-hack pass, but Peaceman inflow recoveryFactor < 0.01
    permZ: 0.03,
  });

  const hackSource = renderEclipseScenarioDeck({
    ...base,
    permXY: 0.0,
    permZ: 0.0,
    prodBhpLimit: 0.0,
    injBhpLimit: 0.0,
    includeInjector: false,
  });

  const mutantSource = renderEclipseScenarioDeck({
    ...base,
    includeProducer: false,
    includeCompletions: false,
  });

  return {
    id: `waterflood-recovery-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<EclipseDeck, string>` backed by ECLIPSE's real
 * `.DATA` parser, pre-flight linter, DAE arena lowering, and 3D TPFA depletion solver.
 */
export function createEclipseRlvrAdapter(): LanguageRlvrAdapter<EclipseDeck, string> {
  return {
    languageId: "eclipse",
    parse: (source: string): EclipseDeck => parseEclipse(source),
    verify: (deck: EclipseDeck): LanguageVerifierResult => verifyEclipseCase(deck),
    checkAntiHack: (initialDeck: EclipseDeck, candidateDeck: EclipseDeck): LanguageAntiHackCheck =>
      checkEclipseAntiHack(initialDeck, candidateDeck),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildEclipseScenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on ECLIPSE.
 */
export function runEclipseRlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createEclipseRlvrAdapter(), options);
}
