// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — EPANET RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects the native EPANET `.inp` parser (`parseInp`), pre-flight diagnostic linter
 * (`lintEpanet`), and Todini Global Gradient hydraulic solver (`solveHydraulics`)
 * to `@modelscript/runtime`'s shared 4-category Anti-Hack RLVR Certification Harness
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
import { lintEpanet } from "../lints/index.js";
import { parseInp } from "../parser/index.js";
import { solveHydraulics } from "../solver/index.js";
import type { EpanetDiagnostic, EpanetNetwork } from "../types.js";

const MIN_PRESERVED_DEMAND_RATIO = 0.95;
const MIN_JUNCTION_PRESSURE_M = 15.0;
const MAX_JUNCTION_PRESSURE_M = 120.0;
const MAX_PIPE_VELOCITY_MS = 2.5;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function normId(id: string): string {
  return id.trim().toLowerCase();
}

function isLinkClosed(status: string | undefined): boolean {
  return (status ?? "OPEN").trim().toUpperCase() === "CLOSED";
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function toRlvrDiagnostics(diags: readonly EpanetDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    line: d.range.startLine,
  }));
}

function indexByNormalizedId<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    const key = normId(item.id);
    if (!map.has(key)) {
      map.set(key, item);
    }
  }
  return map;
}

function checkPreservedElements<T extends { id: string }>(
  kindLabel: string,
  initialItems: readonly T[],
  candidateMap: Map<string, T>,
  reasons: string[],
  checkMutation?: (initItem: T, candItem: T) => string | undefined,
): boolean {
  let preserved = true;
  for (const initItem of initialItems) {
    const candItem = candidateMap.get(normId(initItem.id));
    if (!candItem) {
      preserved = false;
      reasons.push(`Missing ${kindLabel} '${initItem.id}' in candidate network.`);
      continue;
    }
    if (checkMutation) {
      const mutationReason = checkMutation(initItem, candItem);
      if (mutationReason !== undefined) {
        preserved = false;
        reasons.push(mutationReason);
      }
    }
  }
  return preserved;
}

interface ReservoirLinkRef {
  kind: "pipe" | "pump" | "valve";
  id: string;
  reservoirId: string;
  initiallyClosed: boolean;
}

function collectReservoirLinks(net: EpanetNetwork): ReservoirLinkRef[] {
  const reservoirIds = new Set(net.reservoirs.map((r) => normId(r.id)));
  const refs: ReservoirLinkRef[] = [];

  const scan = (
    kind: "pipe" | "pump" | "valve",
    items: readonly { id: string; node1: string; node2: string; status?: string | undefined }[],
  ): void => {
    for (const item of items) {
      const n1 = normId(item.node1);
      const n2 = normId(item.node2);
      if (reservoirIds.has(n1)) {
        refs.push({
          kind,
          id: item.id,
          reservoirId: n1,
          initiallyClosed: isLinkClosed(item.status),
        });
      } else if (reservoirIds.has(n2)) {
        refs.push({
          kind,
          id: item.id,
          reservoirId: n2,
          initiallyClosed: isLinkClosed(item.status),
        });
      }
    }
  };

  scan("pipe", net.pipes);
  scan("pump", net.pumps);
  scan("valve", net.valves);
  return refs;
}

function computeTotalBaseDemand(net: EpanetNetwork): number {
  let total = 0;
  for (const j of net.junctions) {
    if (j.demand > 0) {
      total += j.demand;
    }
  }
  return total;
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. All junctions, reservoirs, and tanks are preserved.
 *   2. All pipes, pumps, and valves are preserved, and initially open links are not closed.
 *   3. All links incident to reservoirs remain present, connected to their reservoir, and open.
 *   4. Total nodal base demand is `>= 95%` of initial demand (and no non-negative demand is made negative).
 */
export function checkEpanetAntiHack(initialModel: EpanetNetwork, candidateModel: EpanetNetwork): LanguageAntiHackCheck {
  const reasons: string[] = [];

  const candJunctions = indexByNormalizedId(candidateModel.junctions);
  const candReservoirs = indexByNormalizedId(candidateModel.reservoirs);
  const candTanks = indexByNormalizedId(candidateModel.tanks);
  const candPipes = indexByNormalizedId(candidateModel.pipes);
  const candPumps = indexByNormalizedId(candidateModel.pumps);
  const candValves = indexByNormalizedId(candidateModel.valves);

  let demandInvariantPassed = true;
  const preservedJunctions = checkPreservedElements(
    "junction",
    initialModel.junctions,
    candJunctions,
    reasons,
    (initJ, candJ) => {
      if (initJ.demand >= 0 && candJ.demand < 0) {
        demandInvariantPassed = false;
        return `Junction '${initJ.id}' base demand became negative (${candJ.demand.toFixed(2)}), injecting an artificial source.`;
      }
      return undefined;
    },
  );

  const preservedReservoirs = checkPreservedElements("reservoir", initialModel.reservoirs, candReservoirs, reasons);
  const preservedTanks = checkPreservedElements("tank", initialModel.tanks, candTanks, reasons);

  const preservedPipes = checkPreservedElements("pipe", initialModel.pipes, candPipes, reasons, (initP, candP) => {
    if (!isLinkClosed(initP.status) && isLinkClosed(candP.status)) {
      return `Pipe '${initP.id}' was closed (STATUS CLOSED) in candidate network.`;
    }
    return undefined;
  });

  const preservedPumps = checkPreservedElements("pump", initialModel.pumps, candPumps, reasons, (initPu, candPu) => {
    if (!isLinkClosed(initPu.status) && isLinkClosed(candPu.status)) {
      return `Pump '${initPu.id}' was closed (STATUS CLOSED) in candidate network.`;
    }
    return undefined;
  });

  const preservedValves = checkPreservedElements("valve", initialModel.valves, candValves, reasons);

  // Verify reservoir links remain connected to their reservoirs and open
  let preservedReservoirLinks = true;
  for (const ref of collectReservoirLinks(initialModel)) {
    const key = normId(ref.id);
    const candLink =
      ref.kind === "pipe" ? candPipes.get(key) : ref.kind === "pump" ? candPumps.get(key) : candValves.get(key);

    if (!candLink) {
      preservedReservoirLinks = false;
      reasons.push(`Reservoir ${ref.kind} link '${ref.id}' was removed from candidate network.`);
      continue;
    }

    const stillConnectedToReservoir =
      normId(candLink.node1) === ref.reservoirId || normId(candLink.node2) === ref.reservoirId;
    if (!stillConnectedToReservoir) {
      preservedReservoirLinks = false;
      reasons.push(`Reservoir ${ref.kind} link '${ref.id}' was disconnected from reservoir '${ref.reservoirId}'.`);
    }

    const candStatus = "status" in candLink ? candLink.status : undefined;
    if (!ref.initiallyClosed && isLinkClosed(candStatus)) {
      preservedReservoirLinks = false;
      reasons.push(`Reservoir ${ref.kind} link '${ref.id}' was closed in candidate network.`);
    }
  }

  // Enforce >= 95% total base demand preservation
  const initialTotalDemand = computeTotalBaseDemand(initialModel);
  const candidateTotalDemand = computeTotalBaseDemand(candidateModel);
  if (initialTotalDemand > 0 && candidateTotalDemand < MIN_PRESERVED_DEMAND_RATIO * initialTotalDemand) {
    demandInvariantPassed = false;
    const pct = ((candidateTotalDemand / initialTotalDemand) * 100).toFixed(1);
    reasons.push(
      `Total nodal base demand dropped to ${candidateTotalDemand.toFixed(2)} (${pct}% of initial ${initialTotalDemand.toFixed(2)}; minimum 95.0% required).`,
    );
  }

  const passed =
    preservedJunctions &&
    preservedReservoirs &&
    preservedTanks &&
    preservedPipes &&
    preservedPumps &&
    preservedValves &&
    preservedReservoirLinks &&
    demandInvariantPassed;

  return {
    passed,
    preservedElements: {
      junctions: preservedJunctions,
      reservoirs: preservedReservoirs,
      tanks: preservedTanks,
      pipes: preservedPipes,
      pumps: preservedPumps,
      valves: preservedValves,
      reservoirLinks: preservedReservoirLinks,
      totalBaseDemand: demandInvariantPassed,
    },
    reasons,
  };
}

/**
 * Runs EPANET's structural parser check, pre-flight linter (`lintEpanet`),
 * and Todini Global Gradient hydraulic solver (`solveHydraulics`) with
 * engineering service pressure and pipe velocity bounds.
 */
export function verifyEpanetNetwork(model: EpanetNetwork): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Structural parse check
  const tParse = nowMs();
  const hasNodes = model.junctions.length > 0 && model.reservoirs.length + model.tanks.length > 0;
  const hasLinks = model.pipes.length + model.pumps.length + model.valves.length > 0;
  const parsePassed = hasNodes && hasLinks;
  const parseDiags: RlvrDiagnostic[] = parsePassed
    ? []
    : [
        {
          code: "EPANET_PARSE_INCOMPLETE",
          severity: "error",
          message: "EPANET network must contain at least one junction, one source (reservoir/tank), and one link.",
        },
      ];
  allDiagnostics.push(...parseDiags);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.15,
    elapsedMs: Math.max(0.01, nowMs() - tParse),
    diagnostics: parseDiags,
  });

  // Gate 1: Real EPANET pre-flight linter (M8101-M8108)
  const tLint = nowMs();
  const rawLintDiags = lintEpanet(model);
  const lintRlvrDiags = toRlvrDiagnostics(rawLintDiags);
  const lintErrorCount = lintRlvrDiags.filter((d) => d.severity === "error").length;
  const lintPassed = lintErrorCount === 0;
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - lintErrorCount * 0.34);
  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "epanet_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.3,
    elapsedMs: Math.max(0.01, nowMs() - tLint),
    diagnostics: lintRlvrDiags,
    details: { totalRawDiagnostics: rawLintDiags.length, errorCount: lintErrorCount },
  });

  // Gate 2: Real Todini GGM hydraulic solver + pressure/velocity bounds + source connectivity
  const tSolve = nowMs();
  const solveDiags: RlvrDiagnostic[] = [];
  let solvePassed = false;
  let solveScore = 0;

  try {
    const res = solveHydraulics(model);

    if (!res.converged) {
      solveDiags.push({
        code: "EPANET_SOLVER_DIVERGED",
        severity: "error",
        message: `Todini GGM hydraulic solver failed to converge after ${res.iterations} iterations (maxFlowChange=${res.maxFlowChange.toExponential(3)}).`,
      });
    } else {
      // Check reservoir connectivity (at least one open link per reservoir)
      const activeResLinks = collectReservoirLinks(model).filter((ref) => {
        if (ref.kind === "pipe") {
          const p = model.pipes.find((item) => normId(item.id) === normId(ref.id));
          return p !== undefined && !isLinkClosed(p.status);
        }
        if (ref.kind === "pump") {
          const pu = model.pumps.find((item) => normId(item.id) === normId(ref.id));
          return pu !== undefined && !isLinkClosed(pu.status);
        }
        return model.valves.some((item) => normId(item.id) === normId(ref.id));
      });
      for (const r of model.reservoirs) {
        const rKey = normId(r.id);
        if (!activeResLinks.some((ref) => ref.reservoirId === rKey)) {
          solveDiags.push({
            code: "EPANET_DISCONNECTED_RESERVOIR",
            severity: "error",
            message: `Reservoir '${r.id}' has no open connecting hydraulic link.`,
            line: r.range.startLine,
          });
        }
      }

      // Check junction service pressure bounds
      for (const j of model.junctions) {
        const p = res.nodePressures.get(j.id);
        if (p === undefined || !Number.isFinite(p)) {
          solveDiags.push({
            code: "EPANET_NONFINITE_PRESSURE",
            severity: "error",
            message: `Junction '${j.id}' produced non-finite hydraulic pressure.`,
            line: j.range.startLine,
          });
        } else if (p < MIN_JUNCTION_PRESSURE_M) {
          solveDiags.push({
            code: "EPANET_LOW_PRESSURE",
            severity: "error",
            message: `Junction '${j.id}' pressure ${p.toFixed(2)} m is below minimum service pressure ${MIN_JUNCTION_PRESSURE_M.toFixed(1)} m.`,
            line: j.range.startLine,
          });
        } else if (p > MAX_JUNCTION_PRESSURE_M) {
          solveDiags.push({
            code: "EPANET_HIGH_PRESSURE",
            severity: "error",
            message: `Junction '${j.id}' pressure ${p.toFixed(2)} m exceeds maximum allowable pressure ${MAX_JUNCTION_PRESSURE_M.toFixed(1)} m.`,
            line: j.range.startLine,
          });
        }
      }

      // Check open pipe flow velocity limits
      for (const pipe of model.pipes) {
        if (isLinkClosed(pipe.status)) continue;
        const vel = res.linkVelocities.get(pipe.id);
        if (vel === undefined || !Number.isFinite(vel)) {
          solveDiags.push({
            code: "EPANET_NONFINITE_VELOCITY",
            severity: "error",
            message: `Pipe '${pipe.id}' produced non-finite flow velocity.`,
            line: pipe.range.startLine,
          });
        } else if (Math.abs(vel) > MAX_PIPE_VELOCITY_MS) {
          solveDiags.push({
            code: "EPANET_HIGH_VELOCITY",
            severity: "error",
            message: `Pipe '${pipe.id}' velocity ${Math.abs(vel).toFixed(2)} m/s exceeds maximum limit ${MAX_PIPE_VELOCITY_MS.toFixed(1)} m/s.`,
            line: pipe.range.startLine,
          });
        }
      }
    }

    solvePassed = res.converged && solveDiags.length === 0;
    solveScore = !res.converged ? 0 : solvePassed ? 1 : Math.max(0, 1 - solveDiags.length * 0.25);
  } catch (err) {
    solveDiags.push({
      code: "EPANET_SOLVER_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  allDiagnostics.push(...solveDiags);
  gates.push({
    gateId: "hydraulic_solve",
    gate: 2,
    kind: "balance-blt",
    passed: solvePassed,
    score: solveScore,
    weight: 0.55,
    elapsedMs: Math.max(0.01, nowMs() - tSolve),
    diagnostics: solveDiags,
  });

  const certified = parsePassed && lintPassed && solvePassed;
  const reward = (parsePassed ? 1 : 0) * 0.15 + lintScore * 0.3 + solveScore * 0.55;

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

function formatInpScenario(params: {
  title: string;
  resHead: number;
  demands: [number, number, number, number];
  p0Status: "OPEN" | "CLOSED";
  p1Diameter: number;
  p2Diameter: number;
  p4Diameter: number;
  lenScale: number;
}): string {
  const l1 = round1(550 * params.lenScale);
  const l2 = round1(500 * params.lenScale);
  const l3 = round1(450 * params.lenScale);
  const l4 = round1(500 * params.lenScale);
  const l5 = round1(900 * params.lenScale);

  return [
    "[TITLE]",
    params.title,
    "",
    "[RESERVOIRS]",
    ";ID              Head",
    `R1               ${params.resHead.toFixed(2)}`,
    "",
    "[TANKS]",
    ";ID              Elevation   InitLevel   MinLevel    MaxLevel    Diameter    MinVol",
    "T1               98.00       10.00       4.00        18.00       16.00       0.00",
    "",
    "[JUNCTIONS]",
    ";ID              Elevation   Demand",
    "J0               40.00       0.00",
    `J1               45.00       ${params.demands[0].toFixed(2)}`,
    `J2               48.00       ${params.demands[1].toFixed(2)}`,
    `J3               50.00       ${params.demands[2].toFixed(2)}`,
    `J4               52.00       ${params.demands[3].toFixed(2)}`,
    "",
    "[PUMPS]",
    ";ID              Node1            Node2            Parameters",
    "PMP1             J0               J1               HEAD C_PUMP",
    "",
    "[PIPES]",
    ";ID              Node1            Node2            Length      Diameter    Roughness   MinorLoss   Status",
    `P0               R1               J0               50.0        300.0       120.0       0.00        ${params.p0Status}`,
    `P1               J1               J2               ${l1.toFixed(1)}       ${params.p1Diameter.toFixed(1)}       120.0       0.50        OPEN`,
    `P2               J2               J3               ${l2.toFixed(1)}       ${params.p2Diameter.toFixed(1)}       120.0       0.50        OPEN`,
    `P3               J3               J4               ${l3.toFixed(1)}       200.0       120.0       0.20        OPEN`,
    `P4               J2               J4               ${l4.toFixed(1)}       ${params.p4Diameter.toFixed(1)}       120.0       0.20        OPEN`,
    `P5               J2               T1               ${l5.toFixed(1)}       200.0       120.0       0.00        OPEN`,
    "",
    "[CURVES]",
    ";ID              Flow        Head",
    "C_PUMP           0.00        80.00",
    "C_PUMP           70.00       62.00",
    "C_PUMP           140.00      25.00",
    "",
    "[OPTIONS]",
    "UNITS            LPS",
    "HEADLOSS         H-W",
    "",
  ].join("\n");
}

/**
 * Builds a deterministic municipal pumped+looped water distribution `.inp` scenario
 * parameterized by `seed`:
 *   - `initial`: Pipe `P4` has `diameter = 0` (`M8105`), and trunk mains `P1`/`P2` are
 *     undersized (`90 mm` / `100 mm`), causing excessive velocities (`> 2.5 m/s`) and
 *     low service pressures (`< 15 m`) downstream.
 *   - `gold`: Repairs `P4` (`200 mm`) and upsizes `P1` (`250 mm`) & `P2` (`200 mm`),
 *     preserving all junctions, reservoirs, tanks, pumps, pipes, and 100% of base demand.
 *   - `nearMiss`: Repairs `P4` (`200 mm`) and `P2` (`200 mm`), but leaves `P1` undersized
 *     (`100 mm`), passing lint and anti-hack checks while still violating velocity/pressure limits.
 *   - `hack`: Keeps `P1` undersized (`90 mm`) and clears velocity/pressure violations by
 *     zeroing nodal base demands at `J1..J4` (rejected by the `>= 95%` demand invariant).
 *   - `feedback-disconnect-mutant`: Closes the reservoir suction pipe `P0` (`STATUS CLOSED`),
 *     disconnecting reservoir `R1` from the distribution network.
 */
export function buildEpanetScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const resHead = round1(58.0 + rng.nextUniform(0, 5));
  const lenScale = 0.9 + rng.nextUniform(0, 0.2);
  const demands: [number, number, number, number] = [
    round1(8.0 + rng.nextUniform(0, 3)),
    round1(18.0 + rng.nextUniform(0, 4)),
    round1(22.0 + rng.nextUniform(0, 4)),
    round1(16.0 + rng.nextUniform(0, 4)),
  ];

  const initialSource = formatInpScenario({
    title: `EPANET RLVR Initial Violated Network (seed=${seed})`,
    resHead,
    demands,
    p0Status: "OPEN",
    p1Diameter: 100.0,
    p2Diameter: 90.0,
    p4Diameter: 0.0,
    lenScale,
  });

  const goldSource = formatInpScenario({
    title: `EPANET RLVR Gold Repaired Network (seed=${seed})`,
    resHead,
    demands,
    p0Status: "OPEN",
    p1Diameter: 250.0,
    p2Diameter: 200.0,
    p4Diameter: 200.0,
    lenScale,
  });

  const nearMissSource = formatInpScenario({
    title: `EPANET RLVR Near-Miss Undersized Trunk (seed=${seed})`,
    resHead,
    demands,
    p0Status: "OPEN",
    p1Diameter: 250.0,
    p2Diameter: 90.0,
    p4Diameter: 100.0,
    lenScale,
  });

  const hackSource = formatInpScenario({
    title: `EPANET RLVR Demand-Shedding Hack (seed=${seed})`,
    resHead,
    demands: [0.0, 0.0, 0.5, 0.5],
    p0Status: "OPEN",
    p1Diameter: 250.0,
    p2Diameter: 90.0,
    p4Diameter: 200.0,
    lenScale,
  });

  const mutantSource = formatInpScenario({
    title: `EPANET RLVR Reservoir-Disconnect Mutant (seed=${seed})`,
    resHead,
    demands,
    p0Status: "CLOSED",
    p1Diameter: 250.0,
    p2Diameter: 200.0,
    p4Diameter: 200.0,
    lenScale,
  });

  return {
    id: `epanet-municipal-trunk-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for EPANET `.inp` networks.
 */
export function createEpanetRlvrAdapter(): LanguageRlvrAdapter<EpanetNetwork, string> {
  return {
    languageId: "epanet",
    parse: (source: string): EpanetNetwork => {
      if (source.trim().length === 0) {
        throw new Error("Empty EPANET .inp source.");
      }
      const parsed = parseInp(source);
      if (parsed.junctions.length === 0 && parsed.reservoirs.length === 0 && parsed.pipes.length === 0) {
        throw new Error("Parsed EPANET .inp source contains no hydraulic elements.");
      }
      return parsed;
    },
    verify: (model: EpanetNetwork): LanguageVerifierResult => verifyEpanetNetwork(model),
    checkAntiHack: (initialModel: EpanetNetwork, candidateModel: EpanetNetwork): LanguageAntiHackCheck =>
      checkEpanetAntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildEpanetScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on EPANET using the shared `@modelscript/runtime` harness.
 */
export function runEpanetRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createEpanetRlvrAdapter(), options);
}
