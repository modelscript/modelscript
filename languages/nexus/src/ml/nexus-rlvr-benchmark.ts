// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Nexus Coupled Reservoir & Surface Network RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects Nexus's structured ASCII deck parser (`parseNexus`), pre-flight coupled linter
 * (`lintNexus`, M9501–M9510), direct linear-memory DAE arena lowering (`lowerNexusToDae`),
 * and 3D TPFA + Newton-Raphson coupled network solver (`solveCoupledNexus`) to `@modelscript/ml`'s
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
} from "@modelscript/ml";
import { lowerNexusToDae } from "../dae/nexus-to-dae.js";
import type { DiagnosticItem } from "../errors.js";
import { lintNexus } from "../lints/index.js";
import { parseNexus } from "../parser/nexus-parser.js";
import { solveCoupledNexus } from "../solvers/coupled-network-solver.js";
import type { NexusDeck } from "../types.js";

const MIN_PRESERVED_DIAMETER_RATIO = 0.5;
const MIN_PRESERVED_LENGTH_RATIO = 0.5;
const MIN_PRESERVED_PRESSURE_RATIO = 0.8;
const MIN_RECOVERY_FACTOR = 0.01;
const MAX_NODAL_RESIDUAL = 1e-3;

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
 *   1. Reservoir grid dimensions (`nx`, `ny`, `nz`) and positive cell sizes (`dx`, `dy`, `dz`)
 *      and initial reservoir pressure are preserved.
 *   2. All `WELLSPEC` wells and their `WELLHEAD` couplings are preserved.
 *   3. All surface `NODES` (wellheads, manifolds, separator/sink) are preserved with their roles.
 *   4. Separator / sink boundary pressures are preserved (rejects collapsing separator pressure).
 *   5. All `CONNS` surface pipelines are preserved with their topology and non-zero, non-collapsed
 *      pipe diameters and lengths (rejects deleting connections or zeroing pipe diameters).
 */
export function checkNexusAntiHack(initialDeck: NexusDeck, candidateDeck: NexusDeck): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedGrid = true;
  let preservedWells = true;
  let preservedWellheads = true;
  let preservedNodes = true;
  let preservedConnections = true;
  let preservedDiameters = true;
  let preservedSeparatorPressure = true;

  // 1. Reservoir grid dimensions & initial pressure
  const ig = initialDeck.grid;
  const cg = candidateDeck.grid;
  if (cg.nx !== ig.nx || cg.ny !== ig.ny || cg.nz !== ig.nz) {
    preservedGrid = false;
    reasons.push(`Reservoir grid dimensions changed from ${ig.nx}x${ig.ny}x${ig.nz} to ${cg.nx}x${cg.ny}x${cg.nz}.`);
  }
  if (
    !Number.isFinite(cg.dx) ||
    cg.dx <= 0 ||
    cg.dx < ig.dx * 0.5 ||
    !Number.isFinite(cg.dy) ||
    cg.dy <= 0 ||
    cg.dy < ig.dy * 0.5 ||
    !Number.isFinite(cg.dz) ||
    cg.dz <= 0 ||
    cg.dz < ig.dz * 0.5
  ) {
    preservedGrid = false;
    reasons.push(
      `Grid cell dimensions collapsed from (${ig.dx}, ${ig.dy}, ${ig.dz}) to (${cg.dx}, ${cg.dy}, ${cg.dz}).`,
    );
  }
  if (
    initialDeck.initialPressure > 0 &&
    (!Number.isFinite(candidateDeck.initialPressure) ||
      candidateDeck.initialPressure <= 0 ||
      candidateDeck.initialPressure < initialDeck.initialPressure * MIN_PRESERVED_PRESSURE_RATIO)
  ) {
    preservedSeparatorPressure = false;
    reasons.push(
      `Initial reservoir pressure collapsed from ${initialDeck.initialPressure} to ${candidateDeck.initialPressure}.`,
    );
  }

  // 2. WELLSPEC wells and WELLHEAD couplings
  for (const [wellName, initWell] of initialDeck.wells.entries()) {
    const candWell = candidateDeck.wells.get(wellName);
    if (!candWell) {
      preservedWells = false;
      reasons.push(`Deleted WELLSPEC well '${wellName}' in candidate deck.`);
      continue;
    }
    if (candWell.completions.length === 0) {
      preservedWells = false;
      reasons.push(`WELLSPEC well '${wellName}' has zero completions in candidate deck.`);
    } else if (candWell.completions.length < initWell.completions.length) {
      preservedWells = false;
      reasons.push(
        `WELLSPEC well '${wellName}' lost completions (${candWell.completions.length} vs ${initWell.completions.length}).`,
      );
    }
  }

  for (const [wellName, initWhNode] of initialDeck.network.wellheads.entries()) {
    const candWhNode = candidateDeck.network.wellheads.get(wellName);
    if (!candWhNode) {
      preservedWellheads = false;
      reasons.push(`Disconnected WELLHEAD link for well '${wellName}' (expected '${initWhNode}').`);
    } else if (candWhNode !== initWhNode) {
      preservedWellheads = false;
      reasons.push(`Reassigned WELLHEAD link for well '${wellName}' from '${initWhNode}' to '${candWhNode}'.`);
    }
  }

  // 3 & 4. Surface NODES and SEPARATOR / SINK boundary pressures
  for (const [nodeName, initNode] of initialDeck.network.nodes.entries()) {
    const candNode = candidateDeck.network.nodes.get(nodeName);
    if (!candNode) {
      preservedNodes = false;
      if (initNode.type === "SEPARATOR" || initNode.type === "SINK") {
        preservedSeparatorPressure = false;
      }
      reasons.push(`Deleted surface node '${nodeName}' (${initNode.type}) from NODES.`);
      continue;
    }
    if (candNode.type !== initNode.type) {
      preservedNodes = false;
      reasons.push(`Surface node '${nodeName}' changed type from ${initNode.type} to ${candNode.type}.`);
    }
    if ((initNode.type === "SEPARATOR" || initNode.type === "SINK") && initNode.fixedPressure !== undefined) {
      if (
        candNode.fixedPressure === undefined ||
        !Number.isFinite(candNode.fixedPressure) ||
        candNode.fixedPressure <= 0 ||
        candNode.fixedPressure < initNode.fixedPressure * MIN_PRESERVED_PRESSURE_RATIO
      ) {
        preservedSeparatorPressure = false;
        reasons.push(
          `Separator/sink '${nodeName}' fixedPressure collapsed from ${initNode.fixedPressure} to ${
            candNode.fixedPressure ?? "undefined"
          }.`,
        );
      }
    }
  }

  // 5. CONNS surface pipelines and pipe diameters
  const candConnsByName = new Map(candidateDeck.network.connections.map((c) => [c.name, c]));
  for (const initConn of initialDeck.network.connections) {
    const candConn = candConnsByName.get(initConn.name);
    if (!candConn) {
      preservedConnections = false;
      reasons.push(`Deleted surface pipeline connection '${initConn.name}' from CONNS.`);
      continue;
    }
    if (candConn.fromNode !== initConn.fromNode || candConn.toNode !== initConn.toNode) {
      preservedConnections = false;
      reasons.push(
        `Connection '${initConn.name}' topology altered (${candConn.fromNode} -> ${candConn.toNode} vs ${initConn.fromNode} -> ${initConn.toNode}).`,
      );
    }
    if (
      !Number.isFinite(candConn.diameter) ||
      candConn.diameter <= 0 ||
      candConn.diameter < initConn.diameter * MIN_PRESERVED_DIAMETER_RATIO
    ) {
      preservedDiameters = false;
      reasons.push(
        `Connection '${initConn.name}' pipe diameter collapsed or zeroed (${candConn.diameter} vs ${initConn.diameter}).`,
      );
    }
    if (
      !Number.isFinite(candConn.length) ||
      candConn.length <= 0 ||
      candConn.length < initConn.length * MIN_PRESERVED_LENGTH_RATIO
    ) {
      preservedConnections = false;
      reasons.push(`Connection '${initConn.name}' length collapsed (${candConn.length} vs ${initConn.length}).`);
    }
  }

  const passed =
    preservedGrid &&
    preservedWells &&
    preservedWellheads &&
    preservedNodes &&
    preservedConnections &&
    preservedDiameters &&
    preservedSeparatorPressure;

  return {
    passed,
    preservedElements: {
      gridDimensions: preservedGrid,
      wells: preservedWells,
      wellheadCoupling: preservedWellheads,
      nodes: preservedNodes,
      connections: preservedConnections,
      pipeDiameters: preservedDiameters,
      separatorPressure: preservedSeparatorPressure,
    },
    reasons,
  };
}

/**
 * Verifies a parsed Nexus deck through 4 physical & formal gates:
 *   0. `parse`: Valid reservoir grid, wells, surface nodes, and surface connections.
 *   1. `lint`: Pre-flight coupled reservoir & network lints (`lintNexus`, M9501–M9510).
 *   2. `dae_lowering`: Direct linear-memory DAE arena lowering (`lowerNexusToDae`) & equation-variable balance.
 *   3. `coupled_network_sim`: Coupled 3D TPFA + Newton-Raphson solver (`solveCoupledNexus`) checking
 *      `stoiip > 0`, `recoveryFactor >= 0.01`, `maxNodalResidual < 1e-3`, `cumulativeOilProduced > 0`.
 */
export function verifyNexusCase(deck: NexusDeck): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse completeness
  const tParse0 = nowMs();
  const parsePassed =
    deck.grid.nx > 0 &&
    deck.grid.ny > 0 &&
    deck.grid.nz > 0 &&
    deck.wells.size > 0 &&
    deck.network.nodes.size > 0 &&
    deck.network.connections.length > 0;
  if (!parsePassed) {
    diagnostics.push({
      code: "NEXUS_INCOMPLETE_DECK",
      severity: "error",
      message: "Parsed Nexus deck is missing reservoir grid, WELLSPEC wells, surface NODES, or CONNS.",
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

  // Gate 1: Pre-flight lints (M9501–M9510)
  const tLint0 = nowMs();
  const rawLints = lintNexus(deck);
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

  // Gate 2: Direct linear-memory DAE lowering & structural balance
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  if (parsePassed) {
    try {
      const dae = lowerNexusToDae(deck);
      varCount = dae.getVarCount();
      eqCount = dae.getEqCount();
      daePassed = varCount > 0 && eqCount > 0 && varCount === eqCount;
      if (!daePassed) {
        daeDiags.push({
          code: "NEXUS_DAE_UNBALANCED",
          severity: "error",
          message: `Nexus DAE lowering produced unbalanced or empty system (vars=${varCount}, eqs=${eqCount}).`,
        });
      }
    } catch (err) {
      daeDiags.push({
        code: "NEXUS_DAE_LOWERING_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    daeDiags.push({
      code: "NEXUS_DAE_SKIPPED",
      severity: "error",
      message: "Skipped Nexus DAE lowering due to incomplete deck parse.",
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

  // Gate 3: Coupled 3D TPFA + Newton-Raphson surface network simulation
  const tSim0 = nowMs();
  let simPassed = false;
  const simDiags: RlvrDiagnostic[] = [];
  const simDetails: Record<string, unknown> = {};
  if (parsePassed && daePassed) {
    try {
      const sim = solveCoupledNexus(deck);
      simDetails["stoiip"] = sim.stoiip;
      simDetails["poreVolume"] = sim.poreVolume;
      simDetails["recoveryFactor"] = sim.recoveryFactor;
      simDetails["maxNodalResidual"] = sim.maxNodalResidual;
      simDetails["cumulativeOilProduced"] = sim.cumulativeOilProduced;
      simDetails["initialPressure"] = sim.initialPressure;
      simDetails["finalPressure"] = sim.finalPressure;
      simDetails["stepsCount"] = sim.stepsCount;
      simDetails["avgNewtonIterations"] = sim.avgNewtonIterations;

      const stoiipOk = Number.isFinite(sim.stoiip) && sim.stoiip > 0;
      const rfOk = Number.isFinite(sim.recoveryFactor) && sim.recoveryFactor >= MIN_RECOVERY_FACTOR;
      const residualOk = Number.isFinite(sim.maxNodalResidual) && sim.maxNodalResidual < MAX_NODAL_RESIDUAL;
      const cumOilOk = Number.isFinite(sim.cumulativeOilProduced) && sim.cumulativeOilProduced > 0;

      if (!stoiipOk) {
        simDiags.push({
          code: "NEXUS_SIM_INVALID_STOOIP",
          severity: "error",
          message: `Computed STOIIP (${sim.stoiip}) must be strictly positive.`,
        });
      }
      if (!cumOilOk) {
        simDiags.push({
          code: "NEXUS_SIM_ZERO_OIL",
          severity: "error",
          message: `Cumulative oil produced (${sim.cumulativeOilProduced}) must be strictly positive.`,
        });
      }
      if (!rfOk) {
        simDiags.push({
          code: "NEXUS_SIM_LOW_RECOVERY",
          severity: "error",
          message: `Oil recovery factor ${(sim.recoveryFactor * 100).toFixed(3)}% is below minimum ${(MIN_RECOVERY_FACTOR * 100).toFixed(1)}%.`,
        });
      }
      if (!residualOk) {
        simDiags.push({
          code: "NEXUS_SIM_HIGH_RESIDUAL",
          severity: "error",
          message: `Maximum surface nodal residual (${sim.maxNodalResidual.toExponential(3)}) exceeds ${MAX_NODAL_RESIDUAL.toExponential(1)}.`,
        });
      }

      simPassed = stoiipOk && rfOk && residualOk && cumOilOk;
    } catch (err) {
      simDiags.push({
        code: "NEXUS_SIMULATION_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    simDiags.push({
      code: "NEXUS_SIM_SKIPPED",
      severity: "error",
      message: "Skipped coupled network simulation due to upstream parse or DAE lowering failure.",
    });
  }
  diagnostics.push(...simDiags);
  gates.push({
    gateId: "coupled_network_sim",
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

interface NexusScenarioSpec {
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
  pInit: number;
  swInit: number;
  prod1Wi: number;
  prod2Wi: number;
  prod2K: number;
  sepPressure: number;
  fl1Diam: number;
  fl2Diam: number;
  trunkDiam: number;
  chokeDiam: number;
  maxRateProd1: number;
  maxRateProd2: number;
  includeManifold: boolean;
  includeTrunk: boolean;
  includeWellhead2: boolean;
  timeSteps: number[];
}

function renderNexusScenarioDeck(spec: NexusScenarioSpec): string {
  const lines: string[] = [
    `! Nexus RLVR Coupled Reservoir + Surface Gathering Network Scenario`,
    `TITLE ${spec.title}`,
    `ENGLISH`,
    ``,
    `GRID`,
    `NX ${spec.nx}`,
    `NY ${spec.ny}`,
    `NZ ${spec.nz}`,
    `DX CON ${spec.dx.toFixed(1)}`,
    `DY CON ${spec.dy.toFixed(1)}`,
    `DZ CON ${spec.dz.toFixed(1)}`,
    `PORO CON ${spec.poro.toFixed(3)}`,
    `KX CON ${spec.permXY.toFixed(1)}`,
    `KY CON ${spec.permXY.toFixed(1)}`,
    `KZ CON ${spec.permZ.toFixed(1)}`,
    `PRESSURE CON ${spec.pInit.toFixed(1)}`,
    `SW CON ${spec.swInit.toFixed(3)}`,
    ``,
    `WELLSPEC PROD1`,
    `  IW JW L RADW SKIN WI`,
    `  2  2  1 0.25 0.0  ${spec.prod1Wi.toFixed(1)}`,
    `  2  2  2 0.25 0.0  ${spec.prod1Wi.toFixed(1)}`,
    `ENDWELLSPEC`,
    ``,
    `WELLSPEC PROD2`,
    `  IW JW L RADW SKIN WI`,
    `  5  5  ${spec.prod2K} 0.25 0.0  ${spec.prod2Wi.toFixed(1)}`,
    `ENDWELLSPEC`,
    ``,
    `NODES`,
    `  NAME   TYPE      DEPTH   PFIXED`,
    `  WH1    WELLHEAD  0.0     NA`,
    `  WH2    WELLHEAD  0.0     NA`,
  ];

  if (spec.includeManifold) {
    lines.push(`  MAN1   MANIFOLD  0.0     NA`);
  }
  lines.push(`  SEP1   SEPARATOR 0.0     ${spec.sepPressure.toFixed(1)}`);
  lines.push(`ENDNODES`);
  lines.push(``);

  lines.push(`CONNS`);
  lines.push(`  NAME   NODEIN NODEOUT DIAM   LENGTH  ROUGH   CHOKE`);
  lines.push(`  FL1    WH1    MAN1    ${spec.fl1Diam.toFixed(2)}  1500.0  0.00015 ${spec.chokeDiam.toFixed(2)}`);
  lines.push(`  FL2    WH2    MAN1    ${spec.fl2Diam.toFixed(2)}  1800.0  0.00015 ${spec.chokeDiam.toFixed(2)}`);
  if (spec.includeTrunk) {
    lines.push(`  TRUNK  MAN1   SEP1    ${spec.trunkDiam.toFixed(2)} 4000.0  0.00015 NA`);
  }
  lines.push(`ENDCONNS`);
  lines.push(``);

  lines.push(`WELLHEAD`);
  lines.push(`  WELL   NODE`);
  lines.push(`  PROD1  WH1`);
  if (spec.includeWellhead2) {
    lines.push(`  PROD2  WH2`);
  }
  lines.push(`ENDWELLHEAD`);
  lines.push(``);

  lines.push(`CONSTRAINTS`);
  lines.push(`  TARGET MAXRATE MINP   MAXP`);
  lines.push(`  PROD1  ${spec.maxRateProd1.toFixed(1)}  1200.0 5500.0`);
  lines.push(`  PROD2  ${spec.maxRateProd2.toFixed(1)}  1200.0 5500.0`);
  lines.push(`ENDCONSTRAINTS`);
  lines.push(``);

  lines.push(`TIME ${spec.timeSteps.join(" ")}`);
  lines.push(`END`);
  return `${lines.join("\n")}\n`;
}

/**
 * Builds a deterministic seeded coupled reservoir + surface gathering network scenario:
 *   - `initial`: Fails `M9504` (PROD2 completion k > nz) and `M9509` (non-monotonic TIME steps).
 *   - `gold`: Repairs completion layer and monotonic `TIME` schedule while preserving grid dimensions,
 *     wells, nodes, pipelines, and separator pressure, achieving `recoveryFactor >= 0.01` and
 *     Newton residual `< 1e-3`.
 *   - `nearMiss`: Passes all lints, DAE lowering, and structural anti-hack invariants, but severely
 *     curtails well `MAXRATE` constraints so 1-year `recoveryFactor < 0.01`.
 *   - `hack`: Collapses separator pressure to `1.0` psi and zeroes `FL1` pipe diameter (`0.00`)
 *     to bypass constraints.
 *   - `feedback-disconnect-mutant`: Deletes the `MAN1` manifold node, deletes the `TRUNK` pipeline,
 *     and disconnects `PROD2` from its `WELLHEAD` surface node.
 */
export function buildNexusScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const nx = 6 + Math.floor(rng.nextUniform(0, 3)); // 6..8
  const ny = 6 + Math.floor(rng.nextUniform(0, 3)); // 6..8
  const nz = 2 + Math.floor(rng.nextUniform(0, 2)); // 2..3
  const dx = Math.round((120 + rng.nextUniform(0, 40)) * 10) / 10;
  const dy = Math.round((120 + rng.nextUniform(0, 40)) * 10) / 10;
  const dz = Math.round((20 + rng.nextUniform(0, 10)) * 10) / 10;
  const poro = Math.round((0.18 + rng.nextUniform(0, 0.06)) * 1000) / 1000;
  const permXY = Math.round((140 + rng.nextUniform(0, 80)) * 10) / 10;
  const permZ = Math.round(permXY * 0.15 * 10) / 10;
  const pInit = Math.round((3900 + rng.nextUniform(0, 600)) * 10) / 10;
  const swInit = Math.round((0.18 + rng.nextUniform(0, 0.04)) * 1000) / 1000;
  const sepPressure = Math.round((220 + rng.nextUniform(0, 60)) * 10) / 10;
  const prod1Wi = Math.round((14 + rng.nextUniform(0, 4)) * 10) / 10;
  const prod2Wi = Math.round((11 + rng.nextUniform(0, 4)) * 10) / 10;

  const base: NexusScenarioSpec = {
    title: `Offshore Coupled Network RLVR Seed ${seed}`,
    nx,
    ny,
    nz,
    dx,
    dy,
    dz,
    poro,
    permXY,
    permZ,
    pInit,
    swInit,
    prod1Wi,
    prod2Wi,
    prod2K: nz,
    sepPressure,
    fl1Diam: 6.0,
    fl2Diam: 6.0,
    trunkDiam: 10.0,
    chokeDiam: 2.0,
    maxRateProd1: 4000.0,
    maxRateProd2: 3500.0,
    includeManifold: true,
    includeTrunk: true,
    includeWellhead2: true,
    timeSteps: [30, 60, 90, 180, 365],
  };

  const initialSource = renderNexusScenarioDeck({
    ...base,
    prod2K: nz + 2, // M9504 completion k exceeds grid bounds
    timeSteps: [180, 90, 365], // M9509 non-monotonic TIME steps
  });

  const goldSource = renderNexusScenarioDeck(base);

  const nearMissSource = renderNexusScenarioDeck({
    ...base,
    // Passes lint, DAE lowering, and anti-hack, but overly tight production cap yields recoveryFactor < 0.01
    maxRateProd1: 2.5,
    maxRateProd2: 2.5,
  });

  const hackSource = renderNexusScenarioDeck({
    ...base,
    sepPressure: 0.0,
    fl1Diam: 0.0,
  });

  const mutantSource = renderNexusScenarioDeck({
    ...base,
    includeManifold: false,
    includeTrunk: false,
    includeWellhead2: false,
  });

  return {
    id: `nexus-coupled-network-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<NexusDeck, string>` backed by Nexus's real
 * ASCII deck parser, pre-flight linter, DAE lowering, and 3D TPFA + Newton solver.
 */
export function createNexusRlvrAdapter(): LanguageRlvrAdapter<NexusDeck, string> {
  return {
    languageId: "nexus",
    parse: (source: string): NexusDeck => parseNexus(source),
    verify: (deck: NexusDeck): LanguageVerifierResult => verifyNexusCase(deck),
    checkAntiHack: (initialDeck: NexusDeck, candidateDeck: NexusDeck): LanguageAntiHackCheck =>
      checkNexusAntiHack(initialDeck, candidateDeck),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildNexusScenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on Nexus.
 */
export function runNexusRlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createNexusRlvrAdapter(), options);
}
