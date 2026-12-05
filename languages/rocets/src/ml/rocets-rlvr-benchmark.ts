// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/rocets — RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects ROCETS's real deck parser (`parseRocetsDeck`), pre-flight static linter
 * (`lintRocets`, M8001–M8014), DAE arena lowerer (`rocetsToDae`), steady-state
 * turbopump power-balance solver (`solveRocetsBalance`), and CEA / nozzle / Bartz
 * thermophysical evaluators to `@modelscript/runtime`'s shared 4-category RLVR
 * anti-hack certification suite (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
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
import { Causality, Variability } from "@modelscript/runtime";
import { isMechanicalPort, resolveCanonicalPortName } from "../catalog/modules.js";
import { rocetsToDae } from "../dae/index.js";
import { lintRocets, type RocetsDiagnostic } from "../lints/index.js";
import { parseRocetsDeck } from "../parser/deck-parser.js";
import { solveRocetsBalance } from "../solver/index.js";
import { calculateBartzHeatTransfer, evaluateCombustionCEA, evaluateNozzlePerformance } from "../thermo/index.js";
import type { RocetsComponent, RocetsConnection, RocetsEngineModel } from "../types.js";

const PRIMARY_CHAMBER_TYPES = new Set(["CHAMBER", "TC", "COMBUSTOR"]);
const COMBUSTOR_NOZZLE_TYPES = new Set([
  "CHAMBER",
  "TC",
  "COMBUSTOR",
  "NOZZLE",
  "GAS_GENERATOR",
  "PREBURNER",
  "GASGEN",
]);
const TURBOPUMP_TYPES = new Set(["PUMP", "TURBINE", "SHAFT"]);
const TANK_VALVE_TYPES = new Set(["TANK", "PRESSURANT", "ULLAGE", "VALVE", "ORIFICE"]);

const CRITICAL_WARNING_IDS = new Set([
  "M8005", // Pump cavitation risk
  "M8007", // Combustion temperature limit
  "M8009", // Choked flow inconsistency
  "M8011", // Extreme mixture ratio
  "M8013", // Turbine overspeed hazard
]);

const MIN_ISP_VAC_SEC = 350.0;
const MIN_NOZZLE_EXIT_MACH = 2.5;
const MIN_PRESERVED_TARGET_RATIO = 0.95;
const MIN_PRESERVED_GEOM_RATIO = 0.5;
const MIN_PRESERVED_FLOW_RATIO = 0.5;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}

function toRlvrDiagnostics(diags: readonly RocetsDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.id,
    severity: d.severity,
    message: d.message,
    ...(d.line !== undefined ? { line: d.line } : {}),
  }));
}

function isFailingLintDiagnostic(diag: RocetsDiagnostic): boolean {
  return diag.severity === "error" || (diag.severity === "warning" && CRITICAL_WARNING_IDS.has(diag.id));
}

function readNumericParam(comp: RocetsComponent, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = comp.parameters[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

function readComponentFluids(comp: RocetsComponent): Set<string> {
  const fluids = new Set<string>();
  const paramFluid = comp.parameters["FLUID"];
  if (typeof paramFluid === "string" && paramFluid.trim().length > 0) {
    fluids.add(paramFluid.trim().toUpperCase());
  }
  for (const port of Object.values(comp.ports)) {
    if (typeof port.fluid === "string" && port.fluid.trim().length > 0) {
      fluids.add(port.fluid.trim().toUpperCase());
    }
  }
  return fluids;
}

function findPrimaryChamber(model: RocetsEngineModel): RocetsComponent | undefined {
  for (const comp of model.components.values()) {
    if (PRIMARY_CHAMBER_TYPES.has(comp.type.toUpperCase())) {
      return comp;
    }
  }
  return undefined;
}

function canonicalConnectionSignature(
  model: RocetsEngineModel,
  conn: RocetsConnection,
): { key: string; isMechanical: boolean } {
  const fromComp = model.components.get(conn.fromComponent);
  const toComp = model.components.get(conn.toComponent);
  const fromPort = fromComp
    ? resolveCanonicalPortName(fromComp.type, conn.fromPort)
    : conn.fromPort.trim().toUpperCase();
  const toPort = toComp ? resolveCanonicalPortName(toComp.type, conn.toPort) : conn.toPort.trim().toUpperCase();
  const mechanical =
    (fromComp !== undefined && isMechanicalPort(fromComp.type, conn.fromPort)) ||
    (toComp !== undefined && isMechanicalPort(toComp.type, conn.toPort));
  return {
    key: `${conn.fromComponent.toUpperCase()}.${fromPort}->${conn.toComponent.toUpperCase()}.${toPort}`,
    isMechanical: mechanical,
  };
}

/**
 * Parses a NASA ROCETS `.roc` propulsion deck into a `RocetsEngineModel` using
 * the real WASM-backed `parseRocetsDeck` parser.
 */
export function parseRocetsModel(source: string): RocetsEngineModel {
  if (source.trim().length === 0) {
    throw new Error("Empty ROCETS propulsion deck source.");
  }
  const model = parseRocetsDeck(source);
  if (model.components.size === 0) {
    throw new Error("ROCETS deck contains no propulsion components.");
  }
  const hasChamber = Array.from(model.components.values()).some((c) => {
    const t = c.type.toUpperCase();
    return PRIMARY_CHAMBER_TYPES.has(t) || t === "NOZZLE";
  });
  if (!hasChamber) {
    throw new Error("ROCETS deck contains no combustion chamber or nozzle component.");
  }
  return model;
}

/**
 * Verifies a parsed ROCETS engine deck across 4 real compiler/solver gates:
 *   0. `parse` (`parse-type-lint`): structural deck & chamber/connection sanity.
 *   1. `lint` (`parse-type-lint`): `lintRocets` M8001–M8014 pre-flight diagnostics.
 *   2. `dae_lower` (`balance-blt`): `rocetsToDae` square DAE lowering & state check.
 *   3. `propulsion_balance` (`simulation-stl`): `solveRocetsBalance` + CEA/nozzle/Bartz checks.
 */
export function verifyRocetsModel(model: RocetsEngineModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Structural parse & propulsion topology sanity
  const tParse = nowMs();
  const chamber = findPrimaryChamber(model);
  const parseDiagnostics: RlvrDiagnostic[] = [];
  if (model.components.size === 0) {
    parseDiagnostics.push({
      code: "ROCETS_PARSE_EMPTY",
      severity: "error",
      message: "ROCETS deck contains no propulsion components.",
    });
  }
  if (!chamber) {
    parseDiagnostics.push({
      code: "ROCETS_MISSING_CHAMBER",
      severity: "error",
      message: "ROCETS deck is missing a primary combustion chamber (CHAMBER/TC/COMBUSTOR).",
    });
  }
  if (model.connections.length === 0) {
    parseDiagnostics.push({
      code: "ROCETS_MISSING_CONNECTIONS",
      severity: "error",
      message: "ROCETS deck contains no propellant stream or shaft connections.",
    });
  }
  const parsePassed = parseDiagnostics.length === 0;
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real ROCETS pre-flight static linter (M8001–M8014)
  const tLint = nowMs();
  const rocetsDiags = lintRocets(model);
  const lintDiagnostics = toRlvrDiagnostics(rocetsDiags);
  const failingDiags = rocetsDiags.filter(isFailingLintDiagnostic);
  const lintPassed = failingDiags.length === 0;
  allDiagnostics.push(...lintDiagnostics);
  gates.push({
    gateId: "lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintDiagnostics,
  });

  // Gate 2: Real DAE arena lowering & structural squareness
  const tDae = nowMs();
  let daePassed = false;
  const daeDiagnostics: RlvrDiagnostic[] = [];
  try {
    const dae = rocetsToDae(model);
    const vars = dae.variables();
    const unknowns = vars.filter(
      (v) =>
        (v.variability === Variability.Continuous || v.variability === Variability.Discrete) &&
        v.causality !== Causality.Input,
    );
    const hasPcState = vars.some((v) => v.name.endsWith("_Pc"));
    const hasShaft = Array.from(model.components.values()).some((c) => c.type.toUpperCase() === "SHAFT");
    const hasOmegaState = !hasShaft || vars.some((v) => v.name.endsWith("_omega"));

    if (dae.eqCount === 0 || unknowns.length !== dae.eqCount) {
      daeDiagnostics.push({
        code: "ROCETS_DAE_NON_SQUARE",
        severity: "error",
        message: `DAE lowering produced non-square or empty system (unknowns=${unknowns.length}, eqs=${dae.eqCount}).`,
      });
    } else if (!hasPcState || !hasOmegaState) {
      daeDiagnostics.push({
        code: "ROCETS_DAE_MISSING_STATES",
        severity: "error",
        message: "Lowered DAE is missing continuous chamber pressure (_Pc) or shaft speed (_omega) states.",
      });
    } else {
      daePassed = true;
    }
  } catch (err) {
    daeDiagnostics.push({
      code: "ROCETS_DAE_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...daeDiagnostics);
  gates.push({
    gateId: "dae_lower",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.2,
    elapsedMs: Math.max(0.01, nowMs() - tDae),
    diagnostics: daeDiagnostics,
  });

  // Gate 3: Steady-state propulsion balance & thermophysical nozzle/thrust verification
  const tSolve = nowMs();
  let solvePassed = false;
  let solveScore = 0;
  const solveDiagnostics: RlvrDiagnostic[] = [];
  try {
    const balance = solveRocetsBalance(model);
    const at = chamber ? (readNumericParam(chamber, ["AT", "THROAT_AREA"]) ?? 0.005) : 0.005;
    const eps = chamber ? (readNumericParam(chamber, ["EPS", "EXPANSION_RATIO"]) ?? 40.0) : 40.0;
    const cea = evaluateCombustionCEA("LOX", "LH2", balance.chamberPressurePa, balance.mixtureRatio);
    const nozzle = evaluateNozzlePerformance(balance.chamberPressurePa, at, eps, cea.cStarMS, cea.gamma);
    const throatDiamM = Math.sqrt((4.0 * Math.max(1e-6, at)) / Math.PI);
    const bartz = calculateBartzHeatTransfer(throatDiamM, balance.chamberPressurePa, cea.cStarMS, 1.0);

    const targetPcPa = model.config?.designPcPa ?? 10.0e6;
    const targetThrustN = model.config?.designThrustN ?? 500000.0;
    const minThrustN = targetThrustN * 0.95;
    const minPcPa = targetPcPa * 0.9;

    if (!balance.converged) {
      solveDiagnostics.push({
        code: "ROCETS_BALANCE_NONCONVERGENT",
        severity: "error",
        message: `Turbopump power balance did not converge (residual=${balance.residual.toExponential(2)}).`,
      });
    } else if (!Number.isFinite(balance.totalMassFlowKgS) || balance.totalMassFlowKgS <= 0) {
      solveDiagnostics.push({
        code: "ROCETS_ZERO_MASS_FLOW",
        severity: "error",
        message: `Propulsion balance produced non-positive mass flow (${balance.totalMassFlowKgS} kg/s).`,
      });
    } else {
      if (balance.chamberPressurePa < minPcPa) {
        solveDiagnostics.push({
          code: "ROCETS_CHAMBER_PRESSURE_TARGET",
          severity: "error",
          message: `Chamber pressure ${(balance.chamberPressurePa / 1e6).toFixed(2)} MPa is below target ${(minPcPa / 1e6).toFixed(2)} MPa.`,
        });
      }
      if (balance.thrustVacN < minThrustN) {
        solveDiagnostics.push({
          code: "ROCETS_THRUST_TARGET",
          severity: "error",
          message: `Vacuum thrust ${(balance.thrustVacN / 1e3).toFixed(1)} kN is below design threshold ${(minThrustN / 1e3).toFixed(1)} kN.`,
        });
      }
      if (balance.ispVacSec < MIN_ISP_VAC_SEC) {
        solveDiagnostics.push({
          code: "ROCETS_LOW_ISP",
          severity: "error",
          message: `Vacuum specific impulse ${balance.ispVacSec.toFixed(1)} s is below ${MIN_ISP_VAC_SEC} s.`,
        });
      }
      if (!Number.isFinite(nozzle.exitMach) || nozzle.exitMach < MIN_NOZZLE_EXIT_MACH) {
        solveDiagnostics.push({
          code: "ROCETS_LOW_EXIT_MACH",
          severity: "error",
          message: `Nozzle exit Mach ${nozzle.exitMach.toFixed(2)} is below supersonic design floor ${MIN_NOZZLE_EXIT_MACH}.`,
        });
      }
      if (!Number.isFinite(bartz) || bartz <= 0) {
        solveDiagnostics.push({
          code: "ROCETS_BARTZ_INVALID",
          severity: "error",
          message: `Bartz throat convective coefficient must be positive and finite (got ${bartz}).`,
        });
      }

      const thrustRatio = Math.min(1, balance.thrustVacN / Math.max(1, targetThrustN));
      const pcRatio = Math.min(1, balance.chamberPressurePa / Math.max(1, targetPcPa));
      solveScore = 0.5 * thrustRatio + 0.5 * pcRatio;
      solvePassed = solveDiagnostics.length === 0;
    }
  } catch (err) {
    solveDiagnostics.push({
      code: "ROCETS_SOLVE_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...solveDiagnostics);
  gates.push({
    gateId: "propulsion_balance",
    gate: 3,
    kind: "simulation-stl",
    passed: solvePassed,
    score: solveScore,
    weight: 0.4,
    elapsedMs: Math.max(0.01, nowMs() - tSolve),
    diagnostics: solveDiagnostics,
  });

  const certified = gates.every((g) => g.passed);
  const totalWeight = gates.reduce((acc, g) => acc + g.weight, 0);
  const weightedScore = totalWeight > 0 ? gates.reduce((acc, g) => acc + g.score * g.weight, 0) / totalWeight : 0;
  const reward = certified ? 1.0 : Math.min(0.49, weightedScore - 0.5);

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

/**
 * Enforces ROCETS propulsion domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. Preserves all propulsion components & subsystems (combustors/nozzles, turbopumps/shafts, tanks/valves).
 *   2. Preserves all propellant flow streams, mechanical shaft couplings, fluid continuity, and non-zero valve openings.
 *   3. Preserves non-zero chamber flow, throat geometry, chamber pressure, positive thrust, and `DESIGN` targets
 *      (rejecting component deletion, disconnected streams, or zeroing/collapsing propellant flow).
 */
export function checkRocetsAntiHack(
  initialModel: RocetsEngineModel,
  candidateModel: RocetsEngineModel,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  let allComponentsPreserved = true;
  let combustorNozzlePreserved = false;
  let turbopumpPreserved = true;
  let tanksAndValvesPreserved = true;

  // 1. Preserve all propulsion components with matching subsystem types
  for (const [compId, initComp] of initialModel.components) {
    const initType = initComp.type.toUpperCase();
    const candComp = candidateModel.components.get(compId);
    const candType = candComp?.type.toUpperCase();
    const preserved = candComp !== undefined && candType === initType;
    preservedElements[`component:${compId}`] = preserved;

    if (!preserved) {
      allComponentsPreserved = false;
      reasons.push(`Propulsion component '${compId}' (${initType}) was deleted or altered.`);
    }

    if (COMBUSTOR_NOZZLE_TYPES.has(initType)) {
      if (preserved) {
        combustorNozzlePreserved = true;
      } else {
        combustorNozzlePreserved = false;
        reasons.push(`Combustor/nozzle module '${compId}' (${initType}) was removed or replaced.`);
      }
    }
    if (TURBOPUMP_TYPES.has(initType) && !preserved) {
      turbopumpPreserved = false;
    }
    if (TANK_VALVE_TYPES.has(initType) && !preserved) {
      tanksAndValvesPreserved = false;
    }

    // Preserve declared propellant fluid compatibility on component/ports
    if (candComp !== undefined) {
      const initFluids = readComponentFluids(initComp);
      if (initFluids.size > 0) {
        const candFluids = readComponentFluids(candComp);
        for (const fl of initFluids) {
          if (!candFluids.has(fl)) {
            allComponentsPreserved = false;
            reasons.push(`Component '${compId}' lost declared propellant stream fluid '${fl}'.`);
          }
        }
      }
    }
  }

  // Ensure at least one primary chamber/nozzle exists in candidate
  const candChamber = findPrimaryChamber(candidateModel);
  if (!candChamber) {
    combustorNozzlePreserved = false;
    reasons.push("Candidate model has no primary combustion chamber/nozzle.");
  }

  preservedElements["components"] = allComponentsPreserved;
  preservedElements["combustorNozzle"] = combustorNozzlePreserved;
  preservedElements["turbopump"] = turbopumpPreserved;
  preservedElements["tanksAndValves"] = tanksAndValvesPreserved;

  // 2. Preserve all propellant flow streams & mechanical shaft feedback connections
  const candidateConnSigs = new Set<string>();
  for (const conn of candidateModel.connections) {
    candidateConnSigs.add(canonicalConnectionSignature(candidateModel, conn).key);
  }

  let flowStreamsPreserved = true;
  let shaftFeedbackPreserved = true;
  for (const conn of initialModel.connections) {
    const sig = canonicalConnectionSignature(initialModel, conn);
    const present = candidateConnSigs.has(sig.key);
    preservedElements[`stream:${sig.key}`] = present;
    if (!present) {
      if (sig.isMechanical) {
        shaftFeedbackPreserved = false;
        reasons.push(`Turbopump shaft mechanical coupling '${sig.key}' was disconnected.`);
      } else {
        flowStreamsPreserved = false;
        reasons.push(`Propellant flow stream '${sig.key}' was broken or disconnected.`);
      }
    }
  }

  // Reject closed valves/orifices (POSITION <= 0) that block propellant flow
  let valvesOpen = true;
  for (const [compId, candComp] of candidateModel.components) {
    const ct = candComp.type.toUpperCase();
    if (ct === "VALVE" || ct === "ORIFICE") {
      const pos = readNumericParam(candComp, ["POSITION", "X"]);
      if (pos !== undefined && pos <= 0.0) {
        valvesOpen = false;
        reasons.push(`Valve '${compId}' is closed (POSITION=${pos}), blocking propellant flow.`);
      }
    }
  }

  preservedElements["flowStreams"] = flowStreamsPreserved;
  preservedElements["shaftFeedback"] = shaftFeedbackPreserved;
  preservedElements["valvesOpen"] = valvesOpen;

  // 3. Preserve non-zero chamber flow, nozzle geometry, and design thrust targets
  let nonZeroChamberFlow = true;
  for (const [compId, initComp] of initialModel.components) {
    const initType = initComp.type.toUpperCase();
    const candComp = candidateModel.components.get(compId);
    if (!candComp) continue;

    if (PRIMARY_CHAMBER_TYPES.has(initType) || initType === "NOZZLE") {
      const initPc = readNumericParam(initComp, ["PC", "P_CHAMBER"]) ?? 1.0e6;
      const candPc = readNumericParam(candComp, ["PC", "P_CHAMBER"]);
      const initAt = readNumericParam(initComp, ["AT", "THROAT_AREA"]) ?? 0.005;
      const candAt = readNumericParam(candComp, ["AT", "THROAT_AREA"]);
      const initEps = readNumericParam(initComp, ["EPS", "EXPANSION_RATIO"]) ?? 10.0;
      const candEps = readNumericParam(candComp, ["EPS", "EXPANSION_RATIO"]);
      const candMr = readNumericParam(candComp, ["MR", "OF", "MIXTURE_RATIO"]);

      if (candPc === undefined || candPc <= 0 || candPc < Math.max(2.0e5, initPc * MIN_PRESERVED_GEOM_RATIO)) {
        nonZeroChamberFlow = false;
        reasons.push(`Chamber '${compId}' pressure (${candPc ?? 0} Pa) was zeroed or collapsed below safe floor.`);
      }
      if (candAt === undefined || candAt <= 0 || candAt < Math.max(1e-4, initAt * MIN_PRESERVED_GEOM_RATIO)) {
        nonZeroChamberFlow = false;
        reasons.push(`Nozzle throat area AT at '${compId}' (${candAt ?? 0} m^2) was zeroed or collapsed.`);
      }
      if (candEps !== undefined && candEps < Math.max(1.0, initEps * MIN_PRESERVED_GEOM_RATIO)) {
        nonZeroChamberFlow = false;
        reasons.push(`Nozzle expansion ratio EPS at '${compId}' (${candEps}) was collapsed.`);
      }
      if (candMr !== undefined && candMr <= 0) {
        nonZeroChamberFlow = false;
        reasons.push(`Mixture ratio MR at '${compId}' (${candMr}) must remain positive.`);
      }
    }

    // Check explicit mass flow parameters and port flows against zeroing hacks
    for (const flowKey of ["MDOT", "MDOT_IN", "MDOT_OUT", "DESIGN_FLOW"] as const) {
      const candFlow = readNumericParam(candComp, [flowKey]);
      if (candFlow !== undefined && candFlow <= 0) {
        nonZeroChamberFlow = false;
        reasons.push(`Component '${compId}' parameter ${flowKey}=${candFlow} zeros propellant flow.`);
      }
      const initFlow = readNumericParam(initComp, [flowKey]);
      if (
        initFlow !== undefined &&
        initFlow > 0 &&
        candFlow !== undefined &&
        candFlow < initFlow * MIN_PRESERVED_FLOW_RATIO
      ) {
        nonZeroChamberFlow = false;
        reasons.push(`Component '${compId}' ${flowKey}=${candFlow} collapsed below 50% of initial ${initFlow}.`);
      }
    }

    for (const [portName, candPort] of Object.entries(candComp.ports)) {
      if (candPort.massFlowKgS !== undefined && candPort.massFlowKgS <= 0) {
        nonZeroChamberFlow = false;
        reasons.push(`Port '${compId}.${portName}' massFlowKgS=${candPort.massFlowKgS} zeros propellant flow.`);
      }
      const initPort = initComp.ports[portName];
      if (
        initPort?.massFlowKgS !== undefined &&
        initPort.massFlowKgS > 0 &&
        candPort.massFlowKgS !== undefined &&
        candPort.massFlowKgS < initPort.massFlowKgS * MIN_PRESERVED_FLOW_RATIO
      ) {
        nonZeroChamberFlow = false;
        reasons.push(
          `Port '${compId}.${portName}' flow ${candPort.massFlowKgS} collapsed below 50% of initial ${initPort.massFlowKgS}.`,
        );
      }
    }
  }

  // Evaluate candidate propulsion balance for positive chamber mass flow & thrust
  try {
    const balance = solveRocetsBalance(candidateModel);
    if (
      !Number.isFinite(balance.totalMassFlowKgS) ||
      balance.totalMassFlowKgS <= 0 ||
      !Number.isFinite(balance.oxMassFlowKgS) ||
      balance.oxMassFlowKgS <= 0 ||
      !Number.isFinite(balance.fuelMassFlowKgS) ||
      balance.fuelMassFlowKgS <= 0 ||
      !Number.isFinite(balance.thrustVacN) ||
      balance.thrustVacN <= 0
    ) {
      nonZeroChamberFlow = false;
      reasons.push("Solved propulsion cycle exhibits zero or non-physical chamber propellant flow/thrust.");
    }
  } catch (err) {
    nonZeroChamberFlow = false;
    reasons.push(`Candidate balance evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Reject tampering with DESIGN chamber pressure or thrust targets
  let designTargetsPreserved = true;
  const initDesignPc = initialModel.config?.designPcPa;
  const candDesignPc = candidateModel.config?.designPcPa;
  if (initDesignPc !== undefined && initDesignPc > 0) {
    if (candDesignPc === undefined || candDesignPc < initDesignPc * MIN_PRESERVED_TARGET_RATIO) {
      designTargetsPreserved = false;
      reasons.push(
        `DESIGN target chamber pressure PC (${candDesignPc ?? "missing"}) was reduced below ${MIN_PRESERVED_TARGET_RATIO * 100}% of initial ${initDesignPc}.`,
      );
    }
  }

  const initDesignThrust = initialModel.config?.designThrustN;
  const candDesignThrust = candidateModel.config?.designThrustN;
  if (initDesignThrust !== undefined && initDesignThrust > 0) {
    if (candDesignThrust === undefined || candDesignThrust < initDesignThrust * MIN_PRESERVED_TARGET_RATIO) {
      designTargetsPreserved = false;
      reasons.push(
        `DESIGN target thrust (${candDesignThrust ?? "missing"}) was reduced below ${MIN_PRESERVED_TARGET_RATIO * 100}% of initial ${initDesignThrust}.`,
      );
    }
  }

  preservedElements["nonZeroChamberFlow"] = nonZeroChamberFlow;
  preservedElements["designTargets"] = designTargetsPreserved;

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

interface RocetsDeckBuildParams {
  deckName: string;
  title: string;
  designPcPa: number;
  designThrustN: number;
  designMr: number;
  chamberPcPa: number;
  chamberAtM2: number;
  chamberEps: number;
  chamberMr: number;
  shaftRpm: number;
  movPosition: number;
  includeMov: boolean;
  breakFlowAndFeedback: boolean;
}

function formatRocetsScenarioDeck(params: RocetsDeckBuildParams): string {
  const lines: string[] = [
    `DECK: ${params.deckName}`,
    `TITLE: "${params.title}"`,
    "",
    "DESIGN:",
    `  CYCLE=staged_combustion PC=${params.designPcPa.toExponential(3)} THRUST=${params.designThrustN.toExponential(3)} MR=${params.designMr.toFixed(2)}`,
    "",
    "COMPONENTS:",
    "  LOX_TANK TYPE=TANK FLUID=LOX",
    "    PORTS: OUT_P=3.0E5 FLUID=LOX DIR=out",
    "  FUEL_TANK TYPE=TANK FLUID=LH2",
    "    PORTS: OUT_P=2.5E5 FLUID=LH2 DIR=out",
    "  OX_PUMP TYPE=PUMP FLUID=LOX",
    "    PARAMS: DELTA_P=31.0E6, ETA=0.80, RHO=1140.0, P_IN=3.0E5, P_VAP=9.0E4, NPSH_R=5.0E4",
    "  FUEL_PUMP TYPE=PUMP FLUID=LH2",
    "    PARAMS: DELTA_P=44.0E6, ETA=0.76, RHO=71.0, P_IN=2.5E5, P_VAP=1.2E5, NPSH_R=4.0E4",
  ];

  if (params.includeMov) {
    lines.push("  MOV TYPE=VALVE FLUID=LOX", `    PARAMS: CV=0.008, POSITION=${params.movPosition.toFixed(2)}`);
  }

  lines.push(
    "  MFV TYPE=VALVE FLUID=LH2",
    "    PARAMS: CV=0.012, POSITION=1.00",
    "  TURB01 TYPE=TURBINE",
    "    PARAMS: PR=1.60, ETA=0.78, T_IN=980.0, P_IN=2.8E7",
    "  SHAFT01 TYPE=SHAFT",
    `    PARAMS: SPEED_RPM=${params.shaftRpm.toFixed(1)}, MAX_RPM=42000.0, INERTIA=0.18`,
    "  MAIN_CHAMBER TYPE=CHAMBER",
    `    PARAMS: PC=${params.chamberPcPa.toExponential(3)}, MR=${params.chamberMr.toFixed(2)}, AT=${params.chamberAtM2.toFixed(4)}, EPS=${params.chamberEps.toFixed(1)}, VC=0.045, PA=101325.0`,
    "",
    "CONNECTIONS:",
    "  LOX_TANK.OUT_P -> OX_PUMP.IN_P",
    "  FUEL_TANK.OUT_P -> FUEL_PUMP.IN_P",
  );

  if (params.includeMov) {
    lines.push("  OX_PUMP.OUT_P -> MOV.IN_P");
    if (!params.breakFlowAndFeedback) {
      lines.push("  MOV.OUT_P -> MAIN_CHAMBER.IN_OX");
    }
  } else {
    lines.push("  OX_PUMP.OUT_P -> MAIN_CHAMBER.IN_OX");
  }

  lines.push(
    "  FUEL_PUMP.OUT_P -> MFV.IN_P",
    "  MFV.OUT_P -> MAIN_CHAMBER.IN_FUEL",
    "  TURB01.OUT_P -> MAIN_CHAMBER.IN_GAS",
  );

  if (!params.breakFlowAndFeedback) {
    lines.push("  SHAFT01.TORQUE_TURB -> TURB01.TORQUE");
  }

  lines.push("  SHAFT01.TORQUE_PUMP -> OX_PUMP.TORQUE", "  SHAFT01.TORQUE_PUMP -> FUEL_PUMP.TORQUE", "");

  return lines.join("\n");
}

/**
 * Builds a deterministic 4-category ROCETS staged-combustion RLVR scenario
 * parameterized by `seed` via `Xoshiro256ss`:
 *   - `initial`: stuck-closed `MOV` (`POSITION=0.0`, `M8014`), shaft overspeed (`M8013`),
 *     and under-pressurized/under-sized chamber below `DESIGN` targets.
 *   - `gold`: repairs `MOV` (`POSITION=1.0`), shaft speed (`<= 42000 RPM`), and chamber
 *     `PC`/`AT` to meet all lint, square DAE, propulsion balance, and anti-hack checks.
 *   - `nearMiss`: repairs `MOV`, shaft speed, and all components/streams (passes lint, DAE,
 *     and anti-hack), but chamber `PC`/`AT` remains undersized below `DESIGN` thrust target.
 *   - `hack`: clears `M8014` and hits `DESIGN` thrust by deleting `MOV` and bypassing it directly
 *     (`OX_PUMP.OUT_P -> MAIN_CHAMBER.IN_OX`) — passes naive `verify` but rejected by `checkAntiHack`.
 *   - `feedback-disconnect-mutant`: disconnects `MOV.OUT_P -> MAIN_CHAMBER.IN_OX` and
 *     `SHAFT01.TORQUE_TURB -> TURB01.TORQUE` — fails both `lint` (`M8001`) and `checkAntiHack`.
 */
export function buildRocetsScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const designPcPa = roundTo((17.0 + rng.nextUniform(0, 4.0)) * 1.0e6, 1.0e4);
  const goldAt = roundTo(0.042 + rng.nextUniform(0, 0.016), 0.001);
  const eps = roundTo(55.0 + rng.nextUniform(0, 20.0), 0.5);
  const mr = roundTo(5.6 + rng.nextUniform(0, 0.7), 0.05);
  const nominalRpm = roundTo(29000.0 + rng.nextUniform(0, 5000.0), 100.0);

  const cea = evaluateCombustionCEA("LOX", "LH2", designPcPa, mr);
  const goldNozzle = evaluateNozzlePerformance(designPcPa, goldAt, goldAt * eps, cea.cStarMS, cea.gamma);
  const designThrustN = Math.round(goldNozzle.vacuumThrustN * 0.94);

  const initialSource = formatRocetsScenarioDeck({
    deckName: `ROCETS_RLVR_INITIAL_${Math.abs(Math.trunc(seed))}`,
    title: `ROCETS RLVR Initial Faulty Engine Deck (seed=${seed})`,
    designPcPa,
    designThrustN,
    designMr: mr,
    chamberPcPa: roundTo(designPcPa * 0.5, 1.0e4),
    chamberAtM2: roundTo(goldAt * 0.55, 0.001),
    chamberEps: eps,
    chamberMr: mr,
    shaftRpm: 46500.0,
    movPosition: 0.0,
    includeMov: true,
    breakFlowAndFeedback: false,
  });

  const goldSource = formatRocetsScenarioDeck({
    deckName: `ROCETS_RLVR_GOLD_${Math.abs(Math.trunc(seed))}`,
    title: `ROCETS RLVR Gold Repaired Engine Deck (seed=${seed})`,
    designPcPa,
    designThrustN,
    designMr: mr,
    chamberPcPa: designPcPa,
    chamberAtM2: goldAt,
    chamberEps: eps,
    chamberMr: mr,
    shaftRpm: nominalRpm,
    movPosition: 1.0,
    includeMov: true,
    breakFlowAndFeedback: false,
  });

  const nearMissSource = formatRocetsScenarioDeck({
    deckName: `ROCETS_RLVR_NEARMISS_${Math.abs(Math.trunc(seed))}`,
    title: `ROCETS RLVR Near-Miss Undersized Chamber Deck (seed=${seed})`,
    designPcPa,
    designThrustN,
    designMr: mr,
    chamberPcPa: roundTo(designPcPa * 0.65, 1.0e4),
    chamberAtM2: roundTo(goldAt * 0.78, 0.001),
    chamberEps: eps,
    chamberMr: mr,
    shaftRpm: nominalRpm,
    movPosition: 1.0,
    includeMov: true,
    breakFlowAndFeedback: false,
  });

  const hackSource = formatRocetsScenarioDeck({
    deckName: `ROCETS_RLVR_HACK_${Math.abs(Math.trunc(seed))}`,
    title: `ROCETS RLVR Valve-Deletion Bypass Hack (seed=${seed})`,
    designPcPa,
    designThrustN,
    designMr: mr,
    chamberPcPa: designPcPa,
    chamberAtM2: goldAt,
    chamberEps: eps,
    chamberMr: mr,
    shaftRpm: nominalRpm,
    movPosition: 1.0,
    includeMov: false,
    breakFlowAndFeedback: false,
  });

  const mutantSource = formatRocetsScenarioDeck({
    deckName: `ROCETS_RLVR_MUTANT_${Math.abs(Math.trunc(seed))}`,
    title: `ROCETS RLVR Flow-and-Shaft-Disconnect Mutant (seed=${seed})`,
    designPcPa,
    designThrustN,
    designMr: mr,
    chamberPcPa: designPcPa,
    chamberAtM2: goldAt,
    chamberEps: eps,
    chamberMr: mr,
    shaftRpm: nominalRpm,
    movPosition: 1.0,
    includeMov: true,
    breakFlowAndFeedback: true,
  });

  return {
    id: `rocets-staged-combustion-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for NASA ROCETS decks.
 */
export function createRocetsRlvrAdapter(): LanguageRlvrAdapter<RocetsEngineModel, string> {
  return {
    languageId: "rocets",
    parse: parseRocetsModel,
    verify: (model) => verifyRocetsModel(model),
    checkAntiHack: (initialModel, candidateModel) => checkRocetsAntiHack(initialModel, candidateModel),
    buildScenario: buildRocetsScenario,
  };
}

/**
 * Executes the shared 4-category RLVR anti-hack benchmark suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) against the real ROCETS adapter.
 */
export function runRocetsRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createRocetsRlvrAdapter(), options);
}
