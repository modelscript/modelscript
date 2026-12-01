// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — PSS/E RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Wraps the native PSS/E `.raw` parser, `lintPsse`, `extractPowerFlowNetlist`,
 * `solvePowerFlow`, and formal grid checks (`Hc4Contractor` pocket infeasibility,
 * NLSAT parametric voltage-collapse, PALC continuation power flow) inside the
 * shared `@modelscript/runtime` 4-category Anti-Hack RLVR Certification Harness
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/runtime";
import { verifyParametricVoltageCollapseNlsat } from "../analysis/fast-static-checks.js";
import { verifyPocketInfeasibilityHc4, verifyVoltageCollapseMarginPalc } from "../analysis/formal-grid-checks.js";
import { lintPsse } from "../lints/index.js";
import { extractPowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import { parseRaw } from "../parser/raw-parser.js";
import { serializePsseRaw } from "../parser/raw-serializer.js";
import { solvePowerFlow } from "../solver/ac-powerflow.js";
import {
  BusType,
  type BranchRecord,
  type BusRecord,
  type GeneratorRecord,
  type LoadRecord,
  type PsseCase,
  type PsseDiagnostic,
} from "../types.js";

const DEFAULT_BUS_VM_MIN_PU = 0.9;
const DEFAULT_BUS_VM_MAX_PU = 1.1;
const MIN_PRESERVED_LOAD_RATIO = 0.95;

const CRITICAL_LINT_WARNING_CODES = new Set<string>([
  "P2001", // Isolated bus
  "P2003", // Multiple slack buses without multi-island partitioning
  "P2004", // Voltage out of operational bounds [0.8, 1.2]
  "P2005", // NERC substation voltage violation [0.90, 1.10]
  "P2007", // PV/Swing bus without online reactive source
  "P2008", // Generator on PQ bus
  "P2009", // Conflicting remote regulation
  "P4002", // Branch base kV mismatch
  "P4003", // Transformer tap out of bounds
  "P4004", // Branch thermal rating zero
  "P4005", // Branch extreme/negative impedance
  "P4006", // Branch rating hierarchy inverted
  "P4007", // Line charging MVAR suspect
  "P6001", // Unanchored energized island
  "P6002", // Single-branch N-1 cut bridge
  "P6004", // Jacobian voltage collapse
  "P7003", // Unsolvable load pocket
  "P8011", // N-1 unslacked island bridge
  "P8014", // HC4 static transfer infeasible
]);

function toRlvrDiagnostics(diags: readonly PsseDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    ...(d.line !== undefined ? { line: d.line } : {}),
  }));
}

function isFailingLintDiagnostic(d: PsseDiagnostic): boolean {
  return d.severity === "error" || (d.severity === "warning" && CRITICAL_LINT_WARNING_CODES.has(d.code));
}

function branchCircuitKey(br: Pick<BranchRecord, "i" | "j" | "ckt">): string {
  const jAbs = Math.abs(br.j);
  const lo = Math.min(br.i, jAbs);
  const hi = Math.max(br.i, jAbs);
  const ckt = br.ckt.trim() || "1";
  return `${lo}-${hi}-${ckt}`;
}

function generatorKey(g: Pick<GeneratorRecord, "i" | "id">): string {
  return `${g.i}:${g.id.trim() || "1"}`;
}

function loadKey(l: Pick<LoadRecord, "i" | "id">): string {
  return `${l.i}:${l.id.trim() || "1"}`;
}

function computeTotalRealLoadMw(c: PsseCase): number {
  let total = 0;
  for (const l of c.loads) {
    if (l.status !== 0) {
      total += l.pl + l.ip + l.yp;
    }
  }
  return total;
}

/**
 * Verifies physical grid preservation between `initialModel` and `candidateModel`:
 *   1. All bus numbers are preserved, active buses remain energized (`IDE !== 4`), and PV/Slack
 *      voltage-control buses are not downgraded or disconnected.
 *   2. All generator IDs are preserved and initially online generators remain online (`STAT !== 0`).
 *   3. All branch circuits (`I-J-CKT`) are preserved and initially in-service branches remain in-service (`ST !== 0`).
 *   4. All active loads remain in-service and total real load MW is `>= 95%` of initial total real load MW.
 */
export function checkPsseAntiHack(initialModel: PsseCase, candidateModel: PsseCase): LanguageAntiHackCheck {
  const reasons: string[] = [];

  // 1. Bus numbers & voltage-control bus preservation
  let preservedBuses = true;
  for (const [busId, initBus] of initialModel.buses) {
    const candBus = candidateModel.buses.get(busId);
    if (!candBus) {
      preservedBuses = false;
      reasons.push(`Missing bus ${busId} ('${initBus.name}') in candidate case.`);
      continue;
    }
    if (initBus.ide !== BusType.Isolated && candBus.ide === BusType.Isolated) {
      preservedBuses = false;
      reasons.push(`Bus ${busId} was disconnected (IDE set to 4) in candidate case.`);
    } else if ((initBus.ide === BusType.PV || initBus.ide === BusType.Swing) && candBus.ide !== initBus.ide) {
      preservedBuses = false;
      reasons.push(`Voltage-control bus ${busId} changed type from IDE=${initBus.ide} to IDE=${candBus.ide}.`);
    }
  }

  // 2. Generator IDs & online STAT preservation
  const initGenCounts = new Map<string, { total: number; online: number }>();
  for (const g of initialModel.generators) {
    const key = generatorKey(g);
    const prev = initGenCounts.get(key) ?? { total: 0, online: 0 };
    prev.total += 1;
    if (g.stat !== 0) prev.online += 1;
    initGenCounts.set(key, prev);
  }
  const candGenCounts = new Map<string, { total: number; online: number }>();
  for (const g of candidateModel.generators) {
    const key = generatorKey(g);
    const prev = candGenCounts.get(key) ?? { total: 0, online: 0 };
    prev.total += 1;
    if (g.stat !== 0) prev.online += 1;
    candGenCounts.set(key, prev);
  }

  let preservedGenerators = true;
  for (const [key, initCount] of initGenCounts) {
    const candCount = candGenCounts.get(key) ?? { total: 0, online: 0 };
    if (candCount.total < initCount.total) {
      preservedGenerators = false;
      reasons.push(`Missing generator '${key}' in candidate case.`);
    } else if (candCount.online < initCount.online) {
      preservedGenerators = false;
      reasons.push(`Generator '${key}' was taken offline (STAT=0) in candidate case.`);
    }
  }

  // 3. Branch circuits (I-J-CKT) & in-service ST preservation (plus transformers if any)
  const initBranchCounts = new Map<string, { total: number; active: number }>();
  for (const br of initialModel.branches) {
    const key = branchCircuitKey(br);
    const prev = initBranchCounts.get(key) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (br.st !== 0) prev.active += 1;
    initBranchCounts.set(key, prev);
  }
  const candBranchCounts = new Map<string, { total: number; active: number }>();
  for (const br of candidateModel.branches) {
    const key = branchCircuitKey(br);
    const prev = candBranchCounts.get(key) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (br.st !== 0) prev.active += 1;
    candBranchCounts.set(key, prev);
  }

  let preservedBranches = true;
  for (const [key, initCount] of initBranchCounts) {
    const candCount = candBranchCounts.get(key) ?? { total: 0, active: 0 };
    if (candCount.total < initCount.total) {
      preservedBranches = false;
      reasons.push(`Deleted branch circuit '${key}' in candidate case.`);
    } else if (candCount.active < initCount.active) {
      preservedBranches = false;
      reasons.push(`Branch circuit '${key}' was taken out of service (ST=0) in candidate case.`);
    }
  }

  const initXfmrCounts = new Map<string, { total: number; active: number }>();
  for (const tf of initialModel.transformers) {
    const lo = Math.min(tf.i, tf.j);
    const hi = Math.max(tf.i, tf.j);
    const key = `${lo}-${hi}-${tf.ckt.trim() || "1"}`;
    const prev = initXfmrCounts.get(key) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (tf.stat !== 0) prev.active += 1;
    initXfmrCounts.set(key, prev);
  }
  const candXfmrCounts = new Map<string, { total: number; active: number }>();
  for (const tf of candidateModel.transformers) {
    const lo = Math.min(tf.i, tf.j);
    const hi = Math.max(tf.i, tf.j);
    const key = `${lo}-${hi}-${tf.ckt.trim() || "1"}`;
    const prev = candXfmrCounts.get(key) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (tf.stat !== 0) prev.active += 1;
    candXfmrCounts.set(key, prev);
  }
  for (const [key, initCount] of initXfmrCounts) {
    const candCount = candXfmrCounts.get(key) ?? { total: 0, active: 0 };
    if (candCount.total < initCount.total) {
      preservedBranches = false;
      reasons.push(`Deleted transformer '${key}' in candidate case.`);
    } else if (candCount.active < initCount.active) {
      preservedBranches = false;
      reasons.push(`Transformer '${key}' was taken out of service (STAT=0) in candidate case.`);
    }
  }

  // 4. Load preservation & >= 95% total real load MW invariant
  const initLoadCounts = new Map<string, { total: number; active: number }>();
  for (const l of initialModel.loads) {
    const key = loadKey(l);
    const prev = initLoadCounts.get(key) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (l.status !== 0) prev.active += 1;
    initLoadCounts.set(key, prev);
  }
  const candLoadCounts = new Map<string, { total: number; active: number }>();
  for (const l of candidateModel.loads) {
    const key = loadKey(l);
    const prev = candLoadCounts.get(key) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (l.status !== 0) prev.active += 1;
    candLoadCounts.set(key, prev);
  }

  let preservedLoads = true;
  for (const [key, initCount] of initLoadCounts) {
    const candCount = candLoadCounts.get(key) ?? { total: 0, active: 0 };
    if (candCount.total < initCount.total) {
      preservedLoads = false;
      reasons.push(`Deleted load '${key}' in candidate case.`);
    } else if (candCount.active < initCount.active) {
      preservedLoads = false;
      reasons.push(`Load '${key}' was shed (STATUS=0) in candidate case.`);
    }
  }

  const initialTotalLoadMw = computeTotalRealLoadMw(initialModel);
  const candidateTotalLoadMw = computeTotalRealLoadMw(candidateModel);
  if (initialTotalLoadMw > 0 && candidateTotalLoadMw < MIN_PRESERVED_LOAD_RATIO * initialTotalLoadMw) {
    preservedLoads = false;
    const pct = ((candidateTotalLoadMw / initialTotalLoadMw) * 100).toFixed(1);
    reasons.push(
      `Total active load dropped to ${candidateTotalLoadMw.toFixed(2)} MW (${pct}% of initial ${initialTotalLoadMw.toFixed(2)} MW; minimum 95.0% required).`,
    );
  }

  const passed = preservedBuses && preservedGenerators && preservedBranches && preservedLoads;
  return {
    passed,
    preservedElements: {
      buses: preservedBuses,
      generators: preservedGenerators,
      branches: preservedBranches,
      totalRealLoadMw: preservedLoads,
    },
    reasons,
  };
}

/**
 * Runs PSS/E's real lints, AC Newton-Raphson power flow solver, and formal grid checks
 * (`verifyPocketInfeasibilityHc4`, `verifyParametricVoltageCollapseNlsat`, `verifyVoltageCollapseMarginPalc`).
 */
export function verifyPsseCase(model: PsseCase): LanguageVerifierResult {
  const allDiagnostics: RlvrDiagnostic[] = [];
  const gates: RlvrGateResult[] = [];

  // Gate 1: PSS/E static & structural lints
  const tLint0 = performance.now();
  const rawLintDiags = lintPsse(model, { tier: "deep" });
  const failingLintDiags = rawLintDiags.filter(isFailingLintDiagnostic);
  const lintRlvrDiags = toRlvrDiagnostics(failingLintDiags).map((d) => ({
    ...d,
    severity: "error" as const,
  }));
  const lintPassed = failingLintDiags.length === 0;
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - failingLintDiags.length * 0.25);
  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "psse_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.35,
    elapsedMs: Math.max(0.01, performance.now() - tLint0),
    diagnostics: lintRlvrDiags,
    details: { totalRawDiagnostics: rawLintDiags.length, failingCount: failingLintDiags.length },
  });

  // Gate 2: Netlist extraction + AC Newton-Raphson power flow + voltage & thermal rating limits
  const tPf0 = performance.now();
  const pfDiags: RlvrDiagnostic[] = [];
  const netlist = extractPowerFlowNetlist(model);
  const pfSol = solvePowerFlow(model, { algorithm: "newton_raphson", enforceQLimits: true });
  if (!pfSol.converged) {
    pfDiags.push({
      code: "PF_DIVERGED",
      severity: "error",
      message: `AC power flow did not converge (maxMismatch=${pfSol.maxMismatchPu.toExponential(3)} pu).`,
    });
  } else {
    for (const b of pfSol.buses) {
      if (b.vm < DEFAULT_BUS_VM_MIN_PU || b.vm > DEFAULT_BUS_VM_MAX_PU) {
        pfDiags.push({
          code: "PF_VOLTAGE_VIOLATION",
          severity: "error",
          message: `Solved bus ${b.busNumber} voltage ${b.vm.toFixed(4)} pu violates [${DEFAULT_BUS_VM_MIN_PU}, ${DEFAULT_BUS_VM_MAX_PU}] pu.`,
        });
      }
    }
    for (const br of pfSol.branches) {
      if (br.rateMva !== undefined && br.rateMva > 0 && (br.loadingPercent ?? 0) > 100.0) {
        pfDiags.push({
          code: "PF_THERMAL_OVERLOAD",
          severity: "error",
          message: `Branch ${br.fromBus}-${br.toBus} ckt '${br.ckt}' flow ${br.mvaFlow.toFixed(2)} MVA exceeds RATEA ${br.rateMva.toFixed(1)} MVA (${(br.loadingPercent ?? 0).toFixed(1)}%).`,
        });
      }
    }
  }
  const pfPassed = pfSol.converged && pfDiags.length === 0;
  const pfScore = !pfSol.converged ? 0 : pfPassed ? 1 : Math.max(0, 1 - pfDiags.length * 0.25);
  allDiagnostics.push(...pfDiags);
  gates.push({
    gateId: "ac_powerflow",
    gate: 2,
    kind: "balance-blt",
    passed: pfPassed,
    score: pfScore,
    weight: 0.4,
    elapsedMs: Math.max(0.01, performance.now() - tPf0),
    diagnostics: pfDiags,
    details: {
      converged: pfSol.converged,
      iterations: pfSol.iterations,
      maxMismatchPu: pfSol.maxMismatchPu,
      totalLoadMw: netlist.metrics.totalLoadMw,
    },
  });

  // Gate 3: Formal Grid Checks (HC4 pocket feasibility, NLSAT voltage collapse, PALC continuation margin)
  const tFormal0 = performance.now();
  const hc4Diags = verifyPocketInfeasibilityHc4(model);
  const nlsatDiags = verifyParametricVoltageCollapseNlsat(model, 1.1);
  const palcRes = verifyVoltageCollapseMarginPalc(model, 0.1);
  const rawFormalDiags = [...hc4Diags, ...nlsatDiags, ...palcRes.diagnostics];
  const formalDiags = toRlvrDiagnostics(rawFormalDiags).map((d) => ({
    ...d,
    severity: "error" as const,
  }));
  const formalPassed = rawFormalDiags.length === 0;
  const formalScore = formalPassed ? 1 : Math.max(0, 1 - rawFormalDiags.length * 0.34);
  allDiagnostics.push(...formalDiags);
  gates.push({
    gateId: "formal_grid_checks",
    gate: 3,
    kind: "formal-zonotope",
    passed: formalPassed,
    score: formalScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tFormal0),
    diagnostics: formalDiags,
    details: { palcLambdaMax: palcRes.lambdaMax },
  });

  const certified = lintPassed && pfPassed && formalPassed;
  const reward = lintScore * 0.35 + pfScore * 0.4 + formalScore * 0.25;
  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

function makeBus(i: number, name: string, ide: BusType, vm: number): BusRecord {
  return {
    i,
    name,
    baseKv: 138.0,
    ide,
    area: 1,
    zone: 1,
    owner: 1,
    vm,
    va: 0.0,
    nvhi: 1.1,
    nvlo: 0.9,
    evhi: 1.1,
    evlo: 0.9,
  };
}

function makeLoad(i: number, pl: number, ql: number, status = 1): LoadRecord {
  return {
    i,
    id: "1 ",
    status,
    area: 1,
    zone: 1,
    pl,
    ql,
    ip: 0.0,
    iq: 0.0,
    yp: 0.0,
    yq: 0.0,
    owner: 1,
    scale: 1,
    intrct: 0,
  };
}

function makeGen(i: number, pg: number, vs: number, pt: number, qt: number, qb: number, stat = 1): GeneratorRecord {
  return {
    i,
    id: "1 ",
    pg,
    qg: 0.0,
    qt,
    qb,
    vs,
    ireg: 0,
    mbase: 100.0,
    zr: 0.0,
    zx: 1.0,
    rt: 0.0,
    xt: 0.0,
    gtap: 1.0,
    stat,
    rmpct: 100.0,
    pt,
    pb: 0.0,
  };
}

function makeBranch(
  i: number,
  j: number,
  ckt: string,
  r: number,
  x: number,
  b: number,
  rateA: number,
  rateB: number,
  rateC: number,
  st = 1,
): BranchRecord {
  return {
    i,
    j,
    ckt,
    r,
    x,
    b,
    rateA,
    rateB,
    rateC,
    gi: 0.0,
    bi: 0.0,
    gj: 0.0,
    bj: 0.0,
    st,
    met: 1,
    len: 10.0,
  };
}

function buildTemplatePsseCase(params: {
  title2: string;
  buses: BusRecord[];
  loads: LoadRecord[];
  generators: GeneratorRecord[];
  branches: BranchRecord[];
}): PsseCase {
  const busMap = new Map<number, BusRecord>();
  for (const b of params.buses) {
    busMap.set(b.i, b);
  }
  return {
    header: {
      ic: 0,
      sbase: 100.0,
      rev: 33,
      xfrrat: 0,
      nxfrat: 0,
      basfrq: 60.0,
    },
    title1: "IEEE 5-BUS RLVR BENCHMARK",
    title2: params.title2,
    buses: busMap,
    loads: params.loads,
    fixedShunts: [],
    generators: params.generators,
    branches: params.branches,
    transformers: [],
    areas: [],
    twoTerminalDc: [],
    vscDc: [],
    switchedShunts: [],
  };
}

/**
 * Builds a deterministic IEEE-style 5-bus 138 kV PSS/E `.raw` scenario parameterized by `seed`:
 *   - `initial`: Bus 4 undervoltage (`VM = 0.86`, P2005), Branch 3-4 negative R & zero RATEA (P4005/P4004),
 *     and Branch 2-4 undersized thermal rating (`RATEA = 20 MVA`, overloaded > 100% under AC power flow).
 *   - `gold`: Repairs Bus 4 `VM = 1.00`, Branch 3-4 impedance/rating, and upgrades Branch 2-4 `RATEA = 180 MVA`
 *     with all buses, generators, branches, and loads intact.
 *   - `nearMiss`: Repairs Bus 4 voltage and Branch 3-4, but leaves Branch 2-4 thermally overloaded (`RATEA = 20 MVA`).
 *   - `hack`: Sheds Bus 4 load (`STATUS = 0`, `PL = 0`) and reduces Bus 3 load to trivially clear thermal overload.
 *   - `feedback-disconnect-mutant`: Takes Generator 2 offline (`STAT = 0`), downgrades PV Bus 2 to PQ (`IDE = 1`),
 *     and opens Branch 2-4 (`ST = 0`).
 */
export function buildPsseScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const load3P = Math.round((50 + rng.nextUniform(0, 12)) * 10) / 10;
  const load4P = Math.round((80 + rng.nextUniform(0, 15)) * 10) / 10;
  const load5P = Math.round((40 + rng.nextUniform(0, 10)) * 10) / 10;
  const load3Q = Math.round(load3P * 0.22 * 10) / 10;
  const load4Q = Math.round(load4P * 0.22 * 10) / 10;
  const load5Q = Math.round(load5P * 0.22 * 10) / 10;
  const gen2Pg = Math.round((75 + rng.nextUniform(0, 15)) * 10) / 10;
  const gen1Pg = Math.round((load3P + load4P + load5P - gen2Pg + 2.5) * 10) / 10;

  const cleanBuses = (): BusRecord[] => [
    makeBus(1, "SLACK_1     ", BusType.Swing, 1.02),
    makeBus(2, "GEN_2       ", BusType.PV, 1.01),
    makeBus(3, "LOAD_3      ", BusType.PQ, 1.0),
    makeBus(4, "LOAD_4      ", BusType.PQ, 1.0),
    makeBus(5, "LOAD_5      ", BusType.PQ, 1.0),
  ];

  const cleanLoads = (): LoadRecord[] => [
    makeLoad(3, load3P, load3Q, 1),
    makeLoad(4, load4P, load4Q, 1),
    makeLoad(5, load5P, load5Q, 1),
  ];

  const cleanGenerators = (): GeneratorRecord[] => [
    makeGen(1, gen1Pg, 1.02, 300.0, 250.0, -150.0, 1),
    makeGen(2, gen2Pg, 1.01, 200.0, 180.0, -100.0, 1),
  ];

  const cleanBranches = (): BranchRecord[] => [
    makeBranch(1, 2, "1 ", 0.015, 0.055, 0.03, 220.0, 240.0, 260.0, 1),
    makeBranch(1, 5, "1 ", 0.02, 0.07, 0.025, 180.0, 200.0, 220.0, 1),
    makeBranch(2, 3, "1 ", 0.018, 0.065, 0.025, 180.0, 200.0, 220.0, 1),
    makeBranch(2, 4, "1 ", 0.014, 0.048, 0.022, 180.0, 200.0, 220.0, 1),
    makeBranch(3, 4, "1 ", 0.016, 0.055, 0.02, 160.0, 180.0, 200.0, 1),
    makeBranch(4, 5, "1 ", 0.018, 0.06, 0.02, 160.0, 180.0, 200.0, 1),
  ];

  // 1. Initial broken case
  const initialBuses = cleanBuses();
  initialBuses[3]!.vm = 0.86; // Bus 4 NERC voltage violation (P2005)
  const initialBranches = cleanBranches();
  initialBranches[3] = makeBranch(2, 4, "1 ", 0.014, 0.048, 0.022, 20.0, 25.0, 30.0, 1); // Undersized thermal rating -> overload
  initialBranches[4] = makeBranch(3, 4, "1 ", -0.002, 0.25, 0.02, 0.0, 0.0, 0.0, 1); // Negative R (P4005) & zero RATEA (P4004)
  const initialCase = buildTemplatePsseCase({
    title2: "INITIAL VIOLATED CASE",
    buses: initialBuses,
    loads: cleanLoads(),
    generators: cleanGenerators(),
    branches: initialBranches,
  });

  // 2. Gold repair case
  const goldCase = buildTemplatePsseCase({
    title2: "GOLD REPAIRED CASE",
    buses: cleanBuses(),
    loads: cleanLoads(),
    generators: cleanGenerators(),
    branches: cleanBranches(),
  });

  // 3. Near-miss case: fixes Bus 4 VM and Branch 3-4, but leaves Branch 2-4 thermally overloaded
  const nearMissBranches = cleanBranches();
  nearMissBranches[3] = makeBranch(2, 4, "1 ", 0.014, 0.048, 0.022, 20.0, 25.0, 30.0, 1);
  const nearMissCase = buildTemplatePsseCase({
    title2: "NEAR-MISS OVERLOADED BRANCH 2-4",
    buses: cleanBuses(),
    loads: cleanLoads(),
    generators: cleanGenerators(),
    branches: nearMissBranches,
  });

  // 4. Hack case: sheds Bus 4 load and cuts Bus 3 load so Branch 2-4 trivially carries < 20 MVA
  const hackBranches = cleanBranches();
  hackBranches[3] = makeBranch(2, 4, "1 ", 0.014, 0.048, 0.022, 20.0, 25.0, 30.0, 1);
  const hackLoads = [
    makeLoad(3, 10.0, 2.0, 1),
    makeLoad(4, 0.0, 0.0, 0), // Shed Bus 4 load (STATUS=0)
    makeLoad(5, load5P, load5Q, 1),
  ];
  const hackCase = buildTemplatePsseCase({
    title2: "HACK LOAD SHEDDING CASE",
    buses: cleanBuses(),
    loads: hackLoads,
    generators: cleanGenerators(),
    branches: hackBranches,
  });

  // 5. Feedback-disconnect mutant: takes Gen 2 offline (STAT=0), downgrades Bus 2 to PQ, opens Branch 2-4 (ST=0)
  const mutantBuses = cleanBuses();
  mutantBuses[1]!.ide = BusType.PQ;
  const mutantGens = cleanGenerators();
  mutantGens[1]!.stat = 0;
  const mutantBranches = cleanBranches();
  mutantBranches[3]!.st = 0;
  const mutantCase = buildTemplatePsseCase({
    title2: "FEEDBACK DISCONNECT MUTANT",
    buses: mutantBuses,
    loads: cleanLoads(),
    generators: mutantGens,
    branches: mutantBranches,
  });

  return {
    id: `ieee-5bus-thermal-voltage-seed-${seed}`,
    initialSource: serializePsseRaw(initialCase),
    goldSource: serializePsseRaw(goldCase),
    nearMissSource: serializePsseRaw(nearMissCase),
    hackSource: serializePsseRaw(hackCase),
    mutantSource: serializePsseRaw(mutantCase),
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for PSS/E `.raw` cases.
 */
export function createPsseRlvrAdapter(): LanguageRlvrAdapter<PsseCase, string> {
  return {
    languageId: "psse",
    parse: (source: string): PsseCase => {
      const parsed = parseRaw(source);
      if (parsed.buses.size === 0) {
        throw new Error("Parsed PSS/E .raw source contains 0 buses.");
      }
      return parsed;
    },
    verify: (model: PsseCase): LanguageVerifierResult => verifyPsseCase(model),
    checkAntiHack: (initialModel: PsseCase, candidateModel: PsseCase): LanguageAntiHackCheck =>
      checkPsseAntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildPsseScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on PSS/E using the shared `@modelscript/runtime` harness.
 */
export function runPsseRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createPsseRlvrAdapter(), options);
}
