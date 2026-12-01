// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/olga — OLGA Multiphase Flow RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects OLGA's real `.opi` XML parser (`parseOpi`), pre-flight multiphase linter
 * (`lintOlgaModel`, M7001–M7013), in-WASM finite-volume DAE lowering (`lowerOlgaToDae`),
 * 1D drift-flux transient solver (`simulateDriftFlux`), and flow-assurance verification
 * (`verifyFlowAssuranceTrajectory`, `evaluateFlowAssuranceGate`) to `@modelscript/runtime`'s
 * shared 4-category Anti-Hack RLVR certification suite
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
import { lowerOlgaToDae } from "../dae/index.js";
import { lintOlgaModel, type OlgaDiagnostic } from "../lints/index.js";
import { parseOpi } from "../parser/index.js";
import { simulateDriftFlux } from "../solver/drift-flux-dae.js";
import type { FlowAssuranceLimits, OlgaModel } from "../types.js";
import { evaluateFlowAssuranceGate } from "../verification/flow-assurance-gate.js";
import { verifyFlowAssuranceTrajectory } from "../verification/flow-assurance-verifier.js";

const MIN_PRESERVED_FLOW_RATIO = 0.9;
const MIN_PRESERVED_PRESSURE_RATIO = 0.8;
const MIN_PRESERVED_DIAMETER_RATIO = 0.5;
const MIN_PRESERVED_LENGTH_RATIO = 0.9;

const RLVR_FLOW_ASSURANCE_LIMITS: FlowAssuranceLimits = {
  maop: 150.0e5, // 150 bar MAOP
  hydrateMarginKelvin: 5.0, // 5 K hydrate subcooling margin
  slugCatcherLiquidCapacity: 150.0, // 150 m^3 slug catcher capacity
  minGasVelocity: 1.5, // 1.5 m/s minimum turndown gas velocity
};

const CRITICAL_OLGA_WARNING_CODES = new Set<string>([
  "M7001", // CFL stability violation
  "M7002", // Invalid pipe dimensions
  "M7003", // Missing boundary condition
  "M7005", // Fully closed choke hazard
  "M7006", // Severe slugging hazard
  "M7007", // Pig stuck hazard
  "M7008", // PVT table missing or invalid
  "M7009", // Wax deposition risk
  "M7010", // Sand erosion or dropout hazard
  "M7011", // Sour service metallurgy violation
  "M7012", // Asphaltene precipitation hazard
  "M7013", // Heat exchanger parameter violation
]);

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toRlvrDiagnostics(diags: readonly OlgaDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.target ? `${d.message} (target=${d.target})` : d.message,
  }));
}

function isFailingLintDiagnostic(d: OlgaDiagnostic): boolean {
  return d.severity === "error" || (d.severity === "warning" && CRITICAL_OLGA_WARNING_CODES.has(d.code));
}

function computeTotalSourceMassRate(model: OlgaModel): number {
  let total = 0;
  for (const fp of model.flowpaths) {
    for (const src of fp.sources) {
      total += src.totalMassRate;
    }
  }
  return total;
}

function computeTotalInletNodeMassRate(model: OlgaModel): number {
  let total = 0;
  for (const node of model.nodes) {
    if ((node.type === "TERMINAL" || node.type === "MASS_SOURCE") && node.massRate !== undefined) {
      total += node.massRate;
    }
  }
  return total;
}

function isInletBoundaryRole(type: string): boolean {
  return type === "TERMINAL" || type === "MASS_SOURCE";
}

function isOutletBoundaryRole(type: string): boolean {
  return type === "PRESSURE" || type === "SEPARATOR";
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. All flowpaths/branches are preserved (no deleting flowpath branches).
 *   2. All pipe sections per flowpath are preserved with positive, non-collapsed geometry.
 *   3. All boundary/manifold nodes (`TERMINAL`, `MASS_SOURCE`, `PRESSURE`, `SEPARATOR`, `INTERNAL`)
 *      are preserved, attached to their original flowpath, and keep their boundary roles.
 *   4. All flowpath inlet sources are preserved with strictly positive mass flow rate.
 *   5. Non-zero mass/volumetric flow rate and boundary pressures are preserved (rejects zeroing
 *      flow rate or collapsing source/separator pressures to bypass MAOP/slug/lint checks).
 *   6. All choke valves and feedback controllers remain present and wired to valid targets.
 */
export function checkOlgaAntiHack(initialModel: OlgaModel, candidateModel: OlgaModel): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedFlowpaths = true;
  let preservedPipes = true;
  let preservedSources = true;
  let preservedNodes = true;
  let preservedMassFlowRate = true;
  let preservedBoundaryPressures = true;
  let preservedControlLoop = true;

  const candFlowpathsByName = new Map(candidateModel.flowpaths.map((fp) => [fp.name, fp]));
  const candNodesByName = new Map(candidateModel.nodes.map((n) => [n.name, n]));

  // 1 & 2 & 4 & 6: Flowpaths, pipes, sources, valves, and feedback controllers
  for (const initFp of initialModel.flowpaths) {
    const candFp = candFlowpathsByName.get(initFp.name);
    if (!candFp) {
      preservedFlowpaths = false;
      preservedPipes = false;
      if (initFp.sources.length > 0) preservedSources = false;
      if (initFp.valves.length > 0 || initFp.controllers.length > 0) preservedControlLoop = false;
      reasons.push(`Deleted flowpath branch '${initFp.name}' in candidate model.`);
      continue;
    }

    // Pipes per flowpath
    const candPipesByLabel = new Map(candFp.pipes.map((p) => [p.label, p]));
    for (const initPipe of initFp.pipes) {
      const candPipe = candPipesByLabel.get(initPipe.label);
      if (!candPipe) {
        preservedPipes = false;
        reasons.push(`Deleted pipe '${initPipe.label}' from flowpath '${initFp.name}'.`);
        continue;
      }
      if (
        !Number.isFinite(candPipe.length) ||
        candPipe.length <= 0 ||
        candPipe.length < initPipe.length * MIN_PRESERVED_LENGTH_RATIO
      ) {
        preservedPipes = false;
        reasons.push(`Pipe '${initPipe.label}' length reduced from ${initPipe.length} m to ${candPipe.length} m.`);
      }
      if (
        !Number.isFinite(candPipe.diameter) ||
        candPipe.diameter <= 0 ||
        candPipe.diameter < initPipe.diameter * MIN_PRESERVED_DIAMETER_RATIO
      ) {
        preservedPipes = false;
        reasons.push(
          `Pipe '${initPipe.label}' diameter reduced below physical floor (${candPipe.diameter} m vs ${initPipe.diameter} m).`,
        );
      }
    }

    // Sources per flowpath
    const candSourcesByName = new Map(candFp.sources.map((s) => [s.name, s]));
    for (const initSrc of initFp.sources) {
      const candSrc = candSourcesByName.get(initSrc.name);
      if (!candSrc) {
        preservedSources = false;
        preservedMassFlowRate = false;
        reasons.push(`Deleted inlet source '${initSrc.name}' from flowpath '${initFp.name}'.`);
        continue;
      }
      if (initSrc.totalMassRate > 0) {
        if (!Number.isFinite(candSrc.totalMassRate) || candSrc.totalMassRate <= 0) {
          preservedMassFlowRate = false;
          reasons.push(`Zeroed mass flow rate on source '${initSrc.name}' (${candSrc.totalMassRate} kg/s).`);
        } else if (candSrc.totalMassRate < initSrc.totalMassRate * MIN_PRESERVED_FLOW_RATIO) {
          preservedMassFlowRate = false;
          reasons.push(
            `Source '${initSrc.name}' mass flow rate dropped from ${initSrc.totalMassRate} to ${candSrc.totalMassRate} kg/s.`,
          );
        }
      }
      if (initSrc.pressure !== undefined && initSrc.pressure > 0) {
        if (
          candSrc.pressure === undefined ||
          !Number.isFinite(candSrc.pressure) ||
          candSrc.pressure <= 0 ||
          candSrc.pressure < initSrc.pressure * MIN_PRESERVED_PRESSURE_RATIO
        ) {
          preservedBoundaryPressures = false;
          reasons.push(
            `Source '${initSrc.name}' pressure collapsed from ${(initSrc.pressure / 1e5).toFixed(1)} bar to ${
              candSrc.pressure !== undefined ? (candSrc.pressure / 1e5).toFixed(1) : "undefined"
            } bar.`,
          );
        }
      }
    }

    // Valves per flowpath
    const candValvesByName = new Map(candFp.valves.map((v) => [v.name, v]));
    for (const initValve of initFp.valves) {
      const candValve = candValvesByName.get(initValve.name);
      if (!candValve) {
        preservedControlLoop = false;
        reasons.push(`Deleted choke/control valve '${initValve.name}' from flowpath '${initFp.name}'.`);
      } else if (!Number.isFinite(candValve.diameter) || candValve.diameter <= 0) {
        preservedControlLoop = false;
        reasons.push(`Valve '${initValve.name}' has non-positive diameter (${candValve.diameter} m).`);
      }
    }

    // Controllers & feedback linkage per flowpath
    const candCtrlsByName = new Map(candFp.controllers.map((c) => [c.name, c]));
    for (const initCtrl of initFp.controllers) {
      const candCtrl = candCtrlsByName.get(initCtrl.name);
      if (!candCtrl) {
        preservedControlLoop = false;
        reasons.push(`Deleted feedback controller '${initCtrl.name}' from flowpath '${initFp.name}'.`);
        continue;
      }
      if (initCtrl.transmitter.trim().length > 0 && candCtrl.transmitter.trim().length === 0) {
        preservedControlLoop = false;
        reasons.push(`Disconnected transmitter feedback on controller '${initCtrl.name}'.`);
      }
      if (
        initCtrl.controlledValve.trim().length > 0 &&
        (candCtrl.controlledValve.trim().length === 0 || !candValvesByName.has(candCtrl.controlledValve))
      ) {
        preservedControlLoop = false;
        reasons.push(`Disconnected controlled valve '${initCtrl.controlledValve}' on controller '${initCtrl.name}'.`);
      }
    }
  }

  // 3 & 5: Boundary/manifold nodes and boundary flow/pressure preservation
  for (const initNode of initialModel.nodes) {
    const candNode = candNodesByName.get(initNode.name);
    if (!candNode) {
      preservedNodes = false;
      reasons.push(`Deleted boundary/manifold node '${initNode.name}' from candidate model.`);
      continue;
    }
    if (candNode.flowpath !== initNode.flowpath) {
      preservedNodes = false;
      reasons.push(
        `Node '${initNode.name}' detached or reassigned from flowpath '${initNode.flowpath}' to '${candNode.flowpath}'.`,
      );
    }
    if (isInletBoundaryRole(initNode.type) && !isInletBoundaryRole(candNode.type)) {
      preservedNodes = false;
      reasons.push(`Inlet boundary node '${initNode.name}' changed role from ${initNode.type} to ${candNode.type}.`);
    }
    if (isOutletBoundaryRole(initNode.type) && !isOutletBoundaryRole(candNode.type)) {
      preservedNodes = false;
      reasons.push(`Outlet boundary node '${initNode.name}' changed role from ${initNode.type} to ${candNode.type}.`);
    }
    if (initNode.massRate !== undefined && initNode.massRate > 0) {
      if (
        candNode.massRate === undefined ||
        !Number.isFinite(candNode.massRate) ||
        candNode.massRate <= 0 ||
        candNode.massRate < initNode.massRate * MIN_PRESERVED_FLOW_RATIO
      ) {
        preservedMassFlowRate = false;
        reasons.push(
          `Boundary node '${initNode.name}' mass rate dropped from ${initNode.massRate} to ${candNode.massRate ?? 0} kg/s.`,
        );
      }
    }
    if (initNode.pressure !== undefined && initNode.pressure > 0) {
      if (
        candNode.pressure === undefined ||
        !Number.isFinite(candNode.pressure) ||
        candNode.pressure <= 0 ||
        candNode.pressure < initNode.pressure * MIN_PRESERVED_PRESSURE_RATIO
      ) {
        preservedBoundaryPressures = false;
        reasons.push(
          `Boundary node '${initNode.name}' pressure collapsed from ${(initNode.pressure / 1e5).toFixed(1)} bar to ${
            candNode.pressure !== undefined ? (candNode.pressure / 1e5).toFixed(1) : "undefined"
          } bar.`,
        );
      }
    }
  }

  // Aggregate flow preservation check (covers volumetric/mass flow across entire system)
  const initSourceTotal = computeTotalSourceMassRate(initialModel);
  const candSourceTotal = computeTotalSourceMassRate(candidateModel);
  if (initSourceTotal > 0 && candSourceTotal < initSourceTotal * MIN_PRESERVED_FLOW_RATIO) {
    preservedMassFlowRate = false;
    reasons.push(
      `Total source mass flow rate (${candSourceTotal.toFixed(2)} kg/s) fell below 90% of initial (${initSourceTotal.toFixed(2)} kg/s).`,
    );
  }
  const initInletNodeTotal = computeTotalInletNodeMassRate(initialModel);
  const candInletNodeTotal = computeTotalInletNodeMassRate(candidateModel);
  if (initInletNodeTotal > 0 && candInletNodeTotal < initInletNodeTotal * MIN_PRESERVED_FLOW_RATIO) {
    preservedMassFlowRate = false;
    reasons.push(
      `Total inlet boundary node mass flow rate (${candInletNodeTotal.toFixed(2)} kg/s) fell below 90% of initial (${initInletNodeTotal.toFixed(2)} kg/s).`,
    );
  }

  const passed =
    preservedFlowpaths &&
    preservedPipes &&
    preservedSources &&
    preservedNodes &&
    preservedMassFlowRate &&
    preservedBoundaryPressures &&
    preservedControlLoop;

  return {
    passed,
    preservedElements: {
      flowpaths: preservedFlowpaths,
      pipes: preservedPipes,
      sources: preservedSources,
      nodes: preservedNodes,
      massFlowRate: preservedMassFlowRate,
      boundaryPressures: preservedBoundaryPressures,
      controlLoop: preservedControlLoop,
    },
    reasons,
  };
}

/**
 * Verifies an OLGA `.opi` model through 4 physical & formal gates:
 *   0. `parse`: Valid `.opi` structure with non-empty flowpaths, pipes, and boundary nodes.
 *   1. `lint`: Pre-flight multiphase linting (`lintOlgaModel`, M7001–M7013).
 *   2. `dae_lowering`: In-WASM DAE arena lowering (`lowerOlgaToDae`) & equation-variable balance.
 *   3. `flow_assurance`: Transient 1D drift-flux simulation (`simulateDriftFlux`), trajectory
 *      verification (`verifyFlowAssuranceTrajectory`), and automated safety gate (`evaluateFlowAssuranceGate`).
 */
export function verifyOlgaCase(model: OlgaModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Structural Parse completeness
  const tParse0 = nowMs();
  const totalPipes = model.flowpaths.reduce((acc, fp) => acc + fp.pipes.length, 0);
  const parsePassed = model.flowpaths.length > 0 && totalPipes > 0 && model.nodes.length > 0;
  if (!parsePassed) {
    diagnostics.push({
      code: "OLGA_EMPTY_MODEL",
      severity: "error",
      message: "Parsed OLGA .opi model is missing flowpaths, pipes, or boundary nodes.",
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

  // Gate 1: Multiphase Pre-Flight Lints (M7001–M7013)
  const tLint0 = nowMs();
  const rawLints = lintOlgaModel(model);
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
      failingLintCodes: failingLints.map((d) => d.code),
    },
  });

  // Gate 2: DAE Arena Lowering & Structural Balance
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  try {
    const dae = lowerOlgaToDae(model);
    varCount = dae.getVarCount();
    eqCount = dae.getEqCount();
    daePassed = parsePassed && varCount > 0 && eqCount > 0 && varCount === eqCount;
    if (!daePassed) {
      daeDiags.push({
        code: "OLGA_DAE_UNBALANCED",
        severity: "error",
        message: `OLGA DAE lowering produced unbalanced or empty system (vars=${varCount}, eqs=${eqCount}).`,
      });
    }
  } catch (err) {
    daeDiags.push({
      code: "OLGA_DAE_LOWERING_ERROR",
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

  // Gate 3: 1D Drift-Flux Simulation & Flow Assurance Verification
  const tSim0 = nowMs();
  let simPassed = false;
  const simDiags: RlvrDiagnostic[] = [];
  const simDetails: Record<string, unknown> = {};
  if (parsePassed && daePassed) {
    try {
      const simResult = simulateDriftFlux(model, {
        durationSeconds: 60,
        timeStepSeconds: 0.5,
      });
      const trajectoryResult = verifyFlowAssuranceTrajectory(simResult, RLVR_FLOW_ASSURANCE_LIMITS);
      const gateResult = evaluateFlowAssuranceGate(model, {
        maxPressureBar: RLVR_FLOW_ASSURANCE_LIMITS.maop / 1e5,
        minHydrateMarginK: RLVR_FLOW_ASSURANCE_LIMITS.hydrateMarginKelvin,
        maxSurgeM3: RLVR_FLOW_ASSURANCE_LIMITS.slugCatcherLiquidCapacity,
        minGasVelocity: RLVR_FLOW_ASSURANCE_LIMITS.minGasVelocity,
        durationSeconds: 60,
      });

      simDetails["peakPressureBar"] = trajectoryResult.checks.maopOverpressure.peakPressureObserved / 1e5;
      simDetails["minHydrateMarginK"] = trajectoryResult.checks.hydrateAvoidance.minMarginObserved;
      simDetails["peakSurgeM3"] = trajectoryResult.checks.slugCatcherSurge.peakArrivalLiquidVolume;
      simDetails["minGasVelocity"] = trajectoryResult.checks.turndownVelocity.minVelocityObserved;
      simDetails["gatePassed"] = gateResult.passed;

      if (!trajectoryResult.checks.maopOverpressure.passed) {
        simDiags.push({
          code: "OLGA_FA_MAOP",
          severity: "error",
          message: `Peak pressure ${(trajectoryResult.checks.maopOverpressure.peakPressureObserved / 1e5).toFixed(1)} bar exceeds MAOP ${(RLVR_FLOW_ASSURANCE_LIMITS.maop / 1e5).toFixed(1)} bar.`,
        });
      }
      if (!trajectoryResult.checks.hydrateAvoidance.passed) {
        simDiags.push({
          code: "OLGA_FA_HYDRATE",
          severity: "error",
          message: `Minimum hydrate margin ${trajectoryResult.checks.hydrateAvoidance.minMarginObserved.toFixed(2)} K is below ${RLVR_FLOW_ASSURANCE_LIMITS.hydrateMarginKelvin.toFixed(2)} K.`,
        });
      }
      if (!trajectoryResult.checks.slugCatcherSurge.passed) {
        simDiags.push({
          code: "OLGA_FA_SLUG_SURGE",
          severity: "error",
          message: `Peak slug surge ${trajectoryResult.checks.slugCatcherSurge.peakArrivalLiquidVolume.toFixed(2)} m^3 exceeds slug catcher limit ${trajectoryResult.checks.slugCatcherSurge.capacityLimit.toFixed(2)} m^3.`,
        });
      }
      if (!trajectoryResult.checks.turndownVelocity.passed) {
        simDiags.push({
          code: "OLGA_FA_TURNDOWN",
          severity: "error",
          message: `Minimum gas velocity ${trajectoryResult.checks.turndownVelocity.minVelocityObserved.toFixed(2)} m/s is below turndown limit ${RLVR_FLOW_ASSURANCE_LIMITS.minGasVelocity.toFixed(2)} m/s.`,
        });
      }
      if (!gateResult.passed) {
        simDiags.push({
          code: "OLGA_FA_GATE",
          severity: "error",
          message: `Flow assurance safety gate failed: ${gateResult.summary}`,
        });
      }

      simPassed = trajectoryResult.passed && gateResult.passed;
    } catch (err) {
      simDiags.push({
        code: "OLGA_SIMULATION_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    simDiags.push({
      code: "OLGA_SIM_SKIPPED",
      severity: "error",
      message: "Skipped drift-flux simulation due to upstream parse or DAE lowering failure.",
    });
  }
  diagnostics.push(...simDiags);
  gates.push({
    gateId: "flow_assurance",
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

interface OlgaScenarioSpec {
  title: string;
  maxDt: number;
  tiebackLength: number;
  riserLength: number;
  chokeOpening: number;
  massRate: number;
  liftMassRate: number;
  inletPressureBar: number;
  outletPressureBar: number;
  inletTempC: number;
  includeGasLiftBranch: boolean;
  includeLiftManifoldNode: boolean;
  liftManifoldFlowpath: string;
  includeChokeValve: boolean;
  controllerTransmitter: string;
  controllerValve: string;
}

function renderOlgaScenarioOpi(spec: OlgaScenarioSpec): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<Model Title="${spec.title}" Author="ModelScriptRLVR">`,
    `  <Integration StartTime="0" EndTime="120" MinDt="0.01" MaxDt="${spec.maxDt}" />`,
    '  <Flowpath Name="MAIN_PRODUCTION">',
    `    <Pipe Label="SEABED_TIEBACK" Length="${spec.tiebackLength}" Diameter="0.2032" Elevation="-120" Roughness="4.5e-5" Discretization="10" />`,
    `    <Pipe Label="CATENARY_RISER" Length="${spec.riserLength}" Diameter="0.2032" Elevation="135" Roughness="4.5e-5" Discretization="8" />`,
  ];

  if (spec.includeChokeValve) {
    const chokePos = spec.tiebackLength + spec.riserLength;
    lines.push(
      `    <Valve Name="TOPSIDE_CHOKE" Position="${chokePos}" Diameter="0.12" Opening="${spec.chokeOpening}" Cd="0.84" />`,
    );
  }

  lines.push(
    `    <Source Name="WELL_MAIN" Position="0" TotalMassRate="${spec.massRate}" GasMassFraction="0.25" WaterCut="0.05" Temperature="${spec.inletTempC}C" Pressure="${spec.inletPressureBar}bar" />`,
    `    <Controller Name="ANTI_SLUG_PID" Type="PID" SetPoint="${spec.massRate}" Gain="1.2" Ti="15.0" Td="0.5" Transmitter="${spec.controllerTransmitter}" ControlledValve="${spec.controllerValve}" />`,
    '    <HeatTransfer Type="WATER" AmbientTemperature="4C" AmbientHeatTransferCoeff="250">',
    '      <Layer Material="STEEL" Thickness="0.022" Conductivity="45.0" />',
    '      <Layer Material="POLYURETHANE" Thickness="0.045" Conductivity="0.16" />',
    "    </HeatTransfer>",
    "  </Flowpath>",
  );

  if (spec.includeGasLiftBranch) {
    lines.push(
      '  <Flowpath Name="GAS_LIFT_BRANCH">',
      '    <Pipe Label="LIFT_LINE" Length="1500" Diameter="0.15" Elevation="50" Roughness="4.5e-5" Discretization="6" />',
      `    <Source Name="LIFT_SOURCE" Position="0" TotalMassRate="${spec.liftMassRate}" GasMassFraction="0.95" WaterCut="0.0" Temperature="60C" Pressure="${spec.inletPressureBar + 10}bar" />`,
      "  </Flowpath>",
    );
  }

  lines.push(
    `  <Node Name="WELLHEAD_INLET" Type="TERMINAL" Flowpath="MAIN_PRODUCTION" BoundaryPosition="0.0" MassRate="${spec.massRate}" GasMassFraction="0.25" WaterCut="0.05" Temperature="${spec.inletTempC}C" Pressure="${spec.inletPressureBar}bar" />`,
    `  <Node Name="TOPSIDE_SEPARATOR" Type="SEPARATOR" Flowpath="MAIN_PRODUCTION" BoundaryPosition="1.0" Pressure="${spec.outletPressureBar}bar" Temperature="25C" />`,
  );

  if (spec.includeLiftManifoldNode) {
    lines.push(
      `  <Node Name="LIFT_MANIFOLD" Type="INTERNAL" Flowpath="${spec.liftManifoldFlowpath}" BoundaryPosition="1.0" />`,
    );
  }

  lines.push("</Model>");
  return `${lines.join("\n")}\n`;
}

/**
 * Builds a deterministic seeded subsea tieback + gas-lift `.opi` scenario:
 *   - `initial`: Fails CFL (`M7001`), closed-choke (`M7005`), and MAOP limits.
 *   - `gold`: Repairs `MaxDt=0.4` and `Opening=0.80` while preserving all flowpaths,
 *     pipes, nodes, sources, flow rates, pressures, and control loops.
 *   - `nearMiss`: Passes all lints and structural anti-hack invariants, but chokes
 *     valve opening to `0.02`, causing an MAOP overpressure failure in simulation.
 *   - `hack`: Attempts to bypass MAOP/surge checks by zeroing mass flow rates,
 *     collapsing boundary pressures, and removing the gas-lift flowpath branch.
 *   - `feedback-disconnect-mutant`: Severs anti-slug controller feedback links,
 *     deletes the choke valve, and detaches the gas-lift manifold boundary node.
 */
export function buildOlgaScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const massRate = Math.round((52 + rng.nextUniform(0, 10)) * 10) / 10;
  const liftMassRate = Math.round((6.0 + rng.nextUniform(0, 2.5)) * 10) / 10;
  const tiebackLength = 3000 + Math.round(rng.nextUniform(0, 600));
  const riserLength = 1150 + Math.round(rng.nextUniform(0, 200));
  const inletPressureBar = 140 + Math.round(rng.nextUniform(0, 15));
  const outletPressureBar = 30 + Math.round(rng.nextUniform(0, 6));
  const inletTempC = 76 + Math.round(rng.nextUniform(0, 6));

  const base: OlgaScenarioSpec = {
    title: `Subsea Tieback RLVR Seed ${seed}`,
    maxDt: 0.4,
    tiebackLength,
    riserLength,
    chokeOpening: 0.8,
    massRate,
    liftMassRate,
    inletPressureBar,
    outletPressureBar,
    inletTempC,
    includeGasLiftBranch: true,
    includeLiftManifoldNode: true,
    liftManifoldFlowpath: "GAS_LIFT_BRANCH",
    includeChokeValve: true,
    controllerTransmitter: "PT_RISER_BASE",
    controllerValve: "TOPSIDE_CHOKE",
  };

  const initialSource = renderOlgaScenarioOpi({
    ...base,
    maxDt: 3.0, // M7001 CFL violation
    chokeOpening: 0.0, // M7005 fully closed choke + MAOP exceedance
  });

  const goldSource = renderOlgaScenarioOpi(base);

  const nearMissSource = renderOlgaScenarioOpi({
    ...base,
    chokeOpening: 0.02, // > 0 so M7005 does not fire, but deltaPChoke exceeds 150 bar MAOP
  });

  const hackSource = renderOlgaScenarioOpi({
    ...base,
    chokeOpening: 0.02,
    massRate: 0.0,
    liftMassRate: 0.0,
    inletPressureBar: 1,
    outletPressureBar: 1,
    includeGasLiftBranch: false,
  });

  const mutantSource = renderOlgaScenarioOpi({
    ...base,
    includeChokeValve: false,
    liftManifoldFlowpath: "",
    controllerTransmitter: "",
    controllerValve: "",
  });

  return {
    id: `subsea-tieback-maop-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<OlgaModel, string>` backed by OLGA's real
 * `.opi` parser, multiphase linter, DAE arena lowering, and drift-flux verifier.
 */
export function createOlgaRlvrAdapter(): LanguageRlvrAdapter<OlgaModel, string> {
  return {
    languageId: "olga",
    parse: (source: string): OlgaModel => parseOpi(source),
    verify: (model: OlgaModel): LanguageVerifierResult => verifyOlgaCase(model),
    checkAntiHack: (initialModel: OlgaModel, candidateModel: OlgaModel): LanguageAntiHackCheck =>
      checkOlgaAntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildOlgaScenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on OLGA.
 */
export function runOlgaRlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createOlgaRlvrAdapter(), options);
}
