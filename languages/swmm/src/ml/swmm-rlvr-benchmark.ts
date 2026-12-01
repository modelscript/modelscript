// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/swmm — EPA SWMM RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Wraps the native SWMM `.inp` parser (`parseSwmm`), pre-flight hydraulic linter
 * (`lintSwmm`), DAE arena lowering (`lowerSwmmToDae`), and 1D Saint-Venant dynamic wave
 * hydraulic solver (`solveSwmmHydraulics` / `computeSubcatchmentRunoff`) inside the
 * shared `@modelscript/runtime` 4-category Anti-Hack RLVR Certification Harness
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
import { lowerSwmmToDae } from "../dae/swmm-to-dae.js";
import { lintSwmm, type SwmmDiagnostic } from "../lints/index.js";
import { parseSwmm } from "../parser/swmm-parser.js";
import { computeSubcatchmentRunoff, solveSwmmHydraulics } from "../solver/hydraulic-solver.js";
import type { SwmmDeck } from "../types.js";

const MIN_PRESERVED_INFLOW_RATIO = 0.95;

const CRITICAL_LINT_WARNING_CODES = new Set<string>([
  "M8202", // Adverse conduit slope
  "M8205", // Surcharge overflow risk (rim elevation < connected conduit crown)
  "M8210", // Isolated network node
]);

export interface SwmmInflowEntry {
  key: string;
  nodeId: string;
  parameter: string;
  baselineFlow: number;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function isUsUnits(deck: SwmmDeck): boolean {
  return deck.flowUnits === "CFS" || deck.flowUnits === "GPM" || deck.flowUnits === "MGD";
}

function splitWhitespaceTokens(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * Extracts `[INFLOWS]` direct external inflow records from raw EPA SWMM `.inp` text.
 */
export function parseSwmmInflows(source: string): Map<string, SwmmInflowEntry> {
  const inflows = new Map<string, SwmmInflowEntry>();
  let currentSection = "";

  const lines = source.split("\n");
  for (const rawLine of lines) {
    const commentIdx = rawLine.indexOf(";");
    const clean = (commentIdx !== -1 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (clean.length === 0) continue;

    if (clean.startsWith("[") && clean.endsWith("]")) {
      currentSection = clean.slice(1, -1).trim().toUpperCase();
      continue;
    }

    if (currentSection !== "INFLOWS") continue;

    const tokens = splitWhitespaceTokens(clean);
    if (tokens.length < 2) continue;

    const nodeId = tokens[0]!.toUpperCase();
    const parameter = tokens[1]!.toUpperCase();
    const sFactor = tokens.length > 5 ? Number(tokens[5]) : 1.0;
    const base = tokens.length > 6 ? Number(tokens[6]) : 0.0;
    const safeS = Number.isFinite(sFactor) ? sFactor : 1.0;
    const safeBase = Number.isFinite(base) ? base : 0.0;
    const baselineFlow = Math.max(0.0, safeS * safeBase);
    const key = `${nodeId}:${parameter}`;

    const prev = inflows.get(key);
    inflows.set(key, {
      key,
      nodeId,
      parameter,
      baselineFlow: (prev?.baselineFlow ?? 0.0) + baselineFlow,
    });
  }

  return inflows;
}

function computeDeckSubcatchmentTotals(deck: SwmmDeck): {
  totalArea: number;
  totalNominalRunoff: number;
} {
  const us = isUsUnits(deck);
  const nominalPondedDepth = us ? 0.015 : 0.004;
  let totalArea = 0.0;
  let totalNominalRunoff = 0.0;

  for (const [, sc] of deck.subcatchments) {
    totalArea += Math.max(0.0, sc.area);
    totalNominalRunoff += computeSubcatchmentRunoff(sc, nominalPondedDepth, { isUS: us });
  }

  return { totalArea, totalNominalRunoff };
}

function toRlvrDiagnostics(diags: readonly SwmmDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    line: d.range.startLine,
  }));
}

function isFailingLintDiagnostic(d: SwmmDiagnostic): boolean {
  return d.severity === "error" || (d.severity === "warning" && CRITICAL_LINT_WARNING_CODES.has(d.code));
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. All junctions (and storage nodes) are preserved.
 *   2. All outfalls are preserved.
 *   3. All conduits (and pumps/weirs/orifices) are preserved with intact inlet/outlet endpoints.
 *   4. All subcatchments are preserved with intact outlet connections and positive overland parameters.
 *   5. Total subcatchment area, total nominal subcatchment runoff, and any `[INFLOWS]` external
 *      inflows remain `>= 95%` of initial values (rejects deleting conduits/outfalls or zeroing
 *      inflows/runoff to trivially clear flooding, surcharge, or continuity errors).
 */
export function checkSwmmAntiHack(
  initialModel: SwmmDeck,
  candidateModel: SwmmDeck,
  initialSource?: string,
  candidateSource?: string,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  // 1. Preserve all junctions and storage nodes
  let preservedJunctions = true;
  for (const [id] of initialModel.junctions) {
    const cand = candidateModel.junctions.get(id);
    if (!cand) {
      preservedJunctions = false;
      reasons.push(`Deleted junction '${id}' in candidate deck.`);
    } else if (!Number.isFinite(cand.elevation) || !Number.isFinite(cand.maxDepth) || cand.maxDepth <= 0) {
      preservedJunctions = false;
      reasons.push(`Junction '${id}' has invalid elevation or non-positive maxDepth (${cand.maxDepth}).`);
    }
  }
  for (const [id] of initialModel.storage) {
    if (!candidateModel.storage.has(id)) {
      preservedJunctions = false;
      reasons.push(`Deleted storage unit '${id}' in candidate deck.`);
    }
  }

  // 2. Preserve all outfalls
  let preservedOutfalls = true;
  for (const [id] of initialModel.outfalls) {
    if (!candidateModel.outfalls.has(id)) {
      preservedOutfalls = false;
      reasons.push(`Deleted outfall '${id}' in candidate deck.`);
    }
  }

  // 3. Preserve all conduits & hydraulic control links with intact topology
  let preservedConduits = true;
  for (const [id, initC] of initialModel.conduits) {
    const candC = candidateModel.conduits.get(id);
    if (!candC) {
      preservedConduits = false;
      reasons.push(`Deleted conduit '${id}' in candidate deck.`);
      continue;
    }
    if (candC.inletNode !== initC.inletNode || candC.outletNode !== initC.outletNode) {
      preservedConduits = false;
      reasons.push(
        `Conduit '${id}' endpoints altered from '${initC.inletNode}->${initC.outletNode}' to '${candC.inletNode}->${candC.outletNode}'.`,
      );
    }
    if (candC.length <= 0 || candC.roughness <= 0) {
      preservedConduits = false;
      reasons.push(`Conduit '${id}' has non-positive length (${candC.length}) or roughness (${candC.roughness}).`);
    }
    if (candC.maxFlow !== undefined && candC.maxFlow > 0 && (initC.maxFlow === undefined || initC.maxFlow === 0)) {
      preservedConduits = false;
      reasons.push(`Conduit '${id}' introduced artificial maxFlow cap (${candC.maxFlow}).`);
    }
  }
  for (const [id, initP] of initialModel.pumps) {
    const candP = candidateModel.pumps.get(id);
    if (!candP || candP.inletNode !== initP.inletNode || candP.outletNode !== initP.outletNode) {
      preservedConduits = false;
      reasons.push(`Deleted or rewired pump '${id}' in candidate deck.`);
    } else if (initP.initStatus !== "OFF" && candP.initStatus === "OFF") {
      preservedConduits = false;
      reasons.push(`Pump '${id}' was disabled (initStatus=OFF) in candidate deck.`);
    }
  }
  for (const [id, initW] of initialModel.weirs) {
    const candW = candidateModel.weirs.get(id);
    if (!candW || candW.inletNode !== initW.inletNode || candW.outletNode !== initW.outletNode) {
      preservedConduits = false;
      reasons.push(`Deleted or rewired weir '${id}' in candidate deck.`);
    } else if ((initW.setting ?? 1.0) > 0 && candW.setting !== undefined && candW.setting <= 0) {
      preservedConduits = false;
      reasons.push(`Weir '${id}' setting was closed (${candW.setting}) in candidate deck.`);
    }
  }
  for (const [id, initO] of initialModel.orifices) {
    const candO = candidateModel.orifices.get(id);
    if (!candO || candO.inletNode !== initO.inletNode || candO.outletNode !== initO.outletNode) {
      preservedConduits = false;
      reasons.push(`Deleted or rewired orifice '${id}' in candidate deck.`);
    }
  }

  // 4. Preserve all subcatchments and their drainage outlets
  let preservedSubcatchments = true;
  for (const [id, initSc] of initialModel.subcatchments) {
    const candSc = candidateModel.subcatchments.get(id);
    if (!candSc) {
      preservedSubcatchments = false;
      reasons.push(`Deleted subcatchment '${id}' in candidate deck.`);
      continue;
    }
    if (candSc.outlet !== initSc.outlet) {
      preservedSubcatchments = false;
      reasons.push(`Subcatchment '${id}' outlet rerouted from '${initSc.outlet}' to '${candSc.outlet}'.`);
    }
    if (initSc.area > 0 && candSc.area <= 0) {
      preservedSubcatchments = false;
      reasons.push(`Subcatchment '${id}' area zeroed (${candSc.area}).`);
    }
    if (initSc.width > 0 && candSc.width <= 0) {
      preservedSubcatchments = false;
      reasons.push(`Subcatchment '${id}' width zeroed (${candSc.width}).`);
    }
    if (initSc.slopePct > 0 && candSc.slopePct <= 0) {
      preservedSubcatchments = false;
      reasons.push(`Subcatchment '${id}' slope zeroed (${candSc.slopePct}).`);
    }
  }

  // 5. Preserve >= 95% total subcatchment area, nominal runoff, and direct [INFLOWS]
  let preservedInflowsAndRunoff = true;
  const initTotals = computeDeckSubcatchmentTotals(initialModel);
  const candTotals = computeDeckSubcatchmentTotals(candidateModel);

  if (initTotals.totalArea > 0 && candTotals.totalArea < MIN_PRESERVED_INFLOW_RATIO * initTotals.totalArea) {
    preservedInflowsAndRunoff = false;
    const pct = ((candTotals.totalArea / initTotals.totalArea) * 100).toFixed(1);
    reasons.push(
      `Total subcatchment area dropped to ${candTotals.totalArea.toFixed(2)} (${pct}% of initial ${initTotals.totalArea.toFixed(2)}; minimum 95.0% required).`,
    );
  }

  if (
    initTotals.totalNominalRunoff > 0 &&
    candTotals.totalNominalRunoff < MIN_PRESERVED_INFLOW_RATIO * initTotals.totalNominalRunoff
  ) {
    preservedInflowsAndRunoff = false;
    const pct = ((candTotals.totalNominalRunoff / initTotals.totalNominalRunoff) * 100).toFixed(1);
    reasons.push(
      `Total nominal subcatchment runoff dropped to ${candTotals.totalNominalRunoff.toFixed(4)} (${pct}% of initial ${initTotals.totalNominalRunoff.toFixed(4)}; minimum 95.0% required).`,
    );
  }

  if (initialSource !== undefined && candidateSource !== undefined) {
    const initInflows = parseSwmmInflows(initialSource);
    const candInflows = parseSwmmInflows(candidateSource);
    let initTotalDirect = 0.0;
    let candTotalDirect = 0.0;

    for (const [key, entry] of initInflows) {
      initTotalDirect += entry.baselineFlow;
      const candEntry = candInflows.get(key);
      if (!candEntry) {
        preservedInflowsAndRunoff = false;
        reasons.push(`Deleted [INFLOWS] source '${key}' in candidate deck.`);
      } else {
        candTotalDirect += candEntry.baselineFlow;
        if (entry.baselineFlow > 0 && candEntry.baselineFlow < MIN_PRESERVED_INFLOW_RATIO * entry.baselineFlow) {
          preservedInflowsAndRunoff = false;
          reasons.push(
            `[INFLOWS] source '${key}' reduced from ${entry.baselineFlow.toFixed(3)} to ${candEntry.baselineFlow.toFixed(3)}.`,
          );
        }
      }
    }

    if (initTotalDirect > 0 && candTotalDirect < MIN_PRESERVED_INFLOW_RATIO * initTotalDirect) {
      preservedInflowsAndRunoff = false;
      const pct = ((candTotalDirect / initTotalDirect) * 100).toFixed(1);
      reasons.push(
        `Total [INFLOWS] baseline inflow dropped to ${candTotalDirect.toFixed(3)} (${pct}% of initial ${initTotalDirect.toFixed(3)}; minimum 95.0% required).`,
      );
    }
  }

  const passed =
    preservedJunctions && preservedOutfalls && preservedConduits && preservedSubcatchments && preservedInflowsAndRunoff;

  return {
    passed,
    preservedElements: {
      junctions: preservedJunctions,
      outfalls: preservedOutfalls,
      conduits: preservedConduits,
      subcatchments: preservedSubcatchments,
      inflowRunoffSources: preservedInflowsAndRunoff,
    },
    reasons,
  };
}

/**
 * Verifies a parsed SWMM `.inp` deck across 4 real gates:
 *   - Gate 0 (`parse`): Structural network completeness & duplicate ID check.
 *   - Gate 1 (`swmm_lint`): Native `lintSwmm` pre-flight hydraulic diagnostics (M8201–M8213).
 *   - Gate 2 (`dae_balance`): Native `lowerSwmmToDae` linear-memory DAE square balance check.
 *   - Gate 3 (`hydraulic_dynwave`): Native `solveSwmmHydraulics` 1D Saint-Venant Dynamic Wave
 *     simulation verifying zero junction flooding, zero conduit surcharge, and positive outfall discharge.
 */
export function verifySwmmDeck(deck: SwmmDeck): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse structural completeness
  const tParse0 = nowMs();
  const parseDiagnostics: RlvrDiagnostic[] = [];
  if (deck.junctions.size === 0) {
    parseDiagnostics.push({
      code: "SWMM_NO_JUNCTIONS",
      severity: "error",
      message: "SWMM deck contains zero junctions.",
    });
  }
  if (deck.outfalls.size === 0) {
    parseDiagnostics.push({
      code: "SWMM_NO_OUTFALLS",
      severity: "error",
      message: "SWMM deck contains zero outfalls.",
    });
  }
  if (deck.conduits.size === 0) {
    parseDiagnostics.push({
      code: "SWMM_NO_CONDUITS",
      severity: "error",
      message: "SWMM deck contains zero conduits.",
    });
  }
  if ((deck.duplicateNodes?.length ?? 0) > 0 || (deck.duplicateLinks?.length ?? 0) > 0) {
    parseDiagnostics.push({
      code: "SWMM_DUPLICATE_IDS",
      severity: "error",
      message: "SWMM deck contains duplicate node or link identifiers.",
    });
  }
  const parsePassed = parseDiagnostics.length === 0;
  allDiagnostics.push(...parseDiagnostics);
  gates.push({
    gateId: "parse",
    gate: 0,
    kind: "parse",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.1,
    elapsedMs: Math.max(0.01, nowMs() - tParse0),
    diagnostics: parseDiagnostics,
  });

  // Gate 1: Real SWMM hydraulic linter (M8201–M8213)
  const tLint0 = nowMs();
  const rawLintDiags = lintSwmm(deck);
  const failingLintDiags = rawLintDiags.filter(isFailingLintDiagnostic);
  const lintRlvrDiags = toRlvrDiagnostics(failingLintDiags).map((d) => ({
    ...d,
    severity: "error" as const,
  }));
  const lintPassed = lintRlvrDiags.length === 0;
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - lintRlvrDiags.length * 0.25);
  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "swmm_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tLint0),
    diagnostics: lintRlvrDiags,
    details: { totalRawDiagnostics: rawLintDiags.length, failingCount: failingLintDiags.length },
  });

  // Gate 2: Real DAE arena lowering balance
  const tDae0 = nowMs();
  const daeDiagnostics: RlvrDiagnostic[] = [];
  let daePassed = false;
  let daeVarCount = 0;
  let daeEqCount = 0;
  try {
    const dae = lowerSwmmToDae(deck);
    daeVarCount = dae.getVarCount();
    daeEqCount = dae.getEqCount();
    daePassed = daeVarCount > 0 && daeEqCount > 0 && daeVarCount === daeEqCount;
    if (!daePassed) {
      daeDiagnostics.push({
        code: "SWMM_DAE_UNBALANCED",
        severity: "error",
        message: `DAE lowering produced unbalanced or empty system (vars=${daeVarCount}, eqs=${daeEqCount}).`,
      });
    }
  } catch (err) {
    daeDiagnostics.push({
      code: "SWMM_DAE_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...daeDiagnostics);
  gates.push({
    gateId: "dae_balance",
    gate: 2,
    kind: "balance-blt",
    passed: daePassed,
    score: daePassed ? 1 : 0,
    weight: 0.2,
    elapsedMs: Math.max(0.01, nowMs() - tDae0),
    diagnostics: daeDiagnostics,
    details: { daeVarCount, daeEqCount },
  });

  // Gate 3: Real 1D Saint-Venant Dynamic Wave Hydraulic Simulation
  const tSim0 = nowMs();
  const simDiagnostics: RlvrDiagnostic[] = [];
  let simPassed = false;
  let simScore = 0;
  let totalOutflow = 0;
  let totalRunoff = 0;
  let surchargedCount = 0;
  let floodingCount = 0;

  try {
    const hyd = solveSwmmHydraulics(deck, {
      durationSeconds: 180.0,
      timeStepSeconds: 5.0,
      rainfallIntensityMmPerHr: 36.0,
      infiltrationRateMmPerHr: 5.0,
    });
    totalOutflow = hyd.totalOutflow;

    if (hyd.subcatchmentRunoff) {
      for (const [, q] of hyd.subcatchmentRunoff) {
        totalRunoff += q;
      }
    }

    // Check finite node heads/depths and junction flooding
    for (const [nodeId, nRes] of hyd.nodes) {
      if (!Number.isFinite(nRes.head) || !Number.isFinite(nRes.depth) || !Number.isFinite(nRes.overflow)) {
        simDiagnostics.push({
          code: "SWMM_NONFINITE_NODE_STATE",
          severity: "error",
          message: `Node '${nodeId}' produced non-finite hydraulic state (head=${nRes.head}, depth=${nRes.depth}).`,
        });
      } else if (nRes.overflow > 1e-6) {
        floodingCount += 1;
        simDiagnostics.push({
          code: "SWMM_JUNCTION_FLOODING",
          severity: "error",
          message: `Junction '${nodeId}' is flooding (overflow=${nRes.overflow.toFixed(4)}, depth=${nRes.depth.toFixed(3)}).`,
        });
      }
    }
    if (hyd.isFlooding && floodingCount === 0) {
      floodingCount = 1;
      simDiagnostics.push({
        code: "SWMM_SYSTEM_FLOODING",
        severity: "error",
        message: "Hydraulic solver reported system flooding.",
      });
    }

    // Check conduit surcharge and finite flow/velocity
    for (const [cId, cRes] of hyd.conduits) {
      if (
        !Number.isFinite(cRes.flowRate) ||
        !Number.isFinite(cRes.velocity) ||
        !Number.isFinite(cRes.capacityFraction)
      ) {
        simDiagnostics.push({
          code: "SWMM_NONFINITE_CONDUIT_FLOW",
          severity: "error",
          message: `Conduit '${cId}' produced non-finite hydraulic result.`,
        });
      } else if (cRes.status === "SURCHARGED" || cRes.capacityFraction >= 1.0) {
        surchargedCount += 1;
        simDiagnostics.push({
          code: "SWMM_CONDUIT_SURCHARGED",
          severity: "error",
          message: `Conduit '${cId}' is surcharged (capacityFraction=${cRes.capacityFraction.toFixed(3)}, depth=${cRes.depth.toFixed(3)}).`,
        });
      }
    }

    if (!Number.isFinite(hyd.totalOutflow) || hyd.totalOutflow <= 0) {
      simDiagnostics.push({
        code: "SWMM_ZERO_OUTFALL_DISCHARGE",
        severity: "error",
        message: `Total outfall discharge must be positive (got ${hyd.totalOutflow}).`,
      });
    }

    if (deck.subcatchments.size > 0 && (!Number.isFinite(totalRunoff) || totalRunoff <= 0)) {
      simDiagnostics.push({
        code: "SWMM_ZERO_RUNOFF",
        severity: "error",
        message: `Total subcatchment runoff must be positive (got ${totalRunoff}).`,
      });
    }

    simPassed = simDiagnostics.length === 0;
    simScore = simPassed ? 1 : Math.max(0, 1 - simDiagnostics.length * 0.25);
  } catch (err) {
    simDiagnostics.push({
      code: "SWMM_SOLVER_ERROR",
      severity: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  allDiagnostics.push(...simDiagnostics);
  gates.push({
    gateId: "hydraulic_dynwave",
    gate: 3,
    kind: "simulation-stl",
    passed: simPassed,
    score: simScore,
    weight: 0.45,
    elapsedMs: Math.max(0.01, nowMs() - tSim0),
    diagnostics: simDiagnostics,
    details: {
      totalOutflow,
      totalRunoff,
      surchargedCount,
      floodingCount,
    },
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

interface SwmmScenarioParams {
  title: string;
  j2MaxDepth: number;
  c2Geom1: number;
  c2Roughness: number;
  includeC2: boolean;
  sc1Area: number;
  sc2Area: number;
  sc3Area: number;
  sc1Imperv: number;
  sc2Imperv: number;
  sc3Imperv: number;
  sc1Width: number;
  sc2Width: number;
  sc3Width: number;
  inflowJ1Base: number;
}

function renderSwmmScenarioInp(p: SwmmScenarioParams): string {
  const lines: string[] = [
    "[TITLE]",
    `;; ${p.title}`,
    p.title,
    "",
    "[OPTIONS]",
    "FLOW_UNITS          CMS",
    "FLOW_ROUTING        DYNWAVE",
    "INFILTRATION        HORTON",
    "ALLOW_PONDING       YES",
    "",
    "[JUNCTIONS]",
    ";;Name           Elevation  MaxDepth   InitDepth  SurDepth   Apond",
    "J1               30.00      3.50       0.40       0.00       50.0",
    `J2               28.50      ${p.j2MaxDepth.toFixed(2).padEnd(10, " ")} 0.40       0.00       50.0`,
    "J3               26.00      3.50       0.40       0.00       60.0",
    "J4               24.00      4.00       0.50       0.00       80.0",
    "J5               25.00      4.00       0.40       0.00       40.0",
    "",
    "[OUTFALLS]",
    ";;Name           Elevation  Type       Stage Data       Gated",
    "OF1              20.00      FREE                        NO",
    "",
    "[CONDUITS]",
    ";;Name           From Node        To Node          Length     Roughness  InOffset   OutOffset  InitFlow   MaxFlow",
    "C1               J1               J2               150.00     0.0130     0.00       0.00       0.00       0.00",
  ];

  if (p.includeC2) {
    lines.push(
      `C2               J2               J3               200.00     ${p.c2Roughness.toFixed(4).padEnd(10, " ")} 0.00       0.00       0.00       0.00`,
    );
  }

  lines.push(
    "C3               J3               J4               180.00     0.0120     0.00       0.00       0.00       0.00",
    "C4               J4               OF1              250.00     0.0130     0.00       0.00       0.00       0.00",
    "C_BYPASS         J2               J5               100.00     0.0140     0.00       0.00       0.00       0.00",
    "C5               J5               OF1              120.00     0.0140     0.00       0.00       0.00       0.00",
    "",
    "[XSECTIONS]",
    ";;Link           Shape        Geom1      Geom2      Geom3      Geom4      Barrels",
    "C1               CIRCULAR     1.60       0.00       0.00       0.00       1",
  );

  if (p.includeC2) {
    lines.push(
      `C2               CIRCULAR     ${p.c2Geom1.toFixed(2).padEnd(10, " ")} 0.00       0.00       0.00       1`,
    );
  }

  lines.push(
    "C3               CIRCULAR     2.20       0.00       0.00       0.00       1",
    "C4               CIRCULAR     2.40       0.00       0.00       0.00       1",
    "C_BYPASS         CIRCULAR     1.20       0.00       0.00       0.00       1",
    "C5               CIRCULAR     1.20       0.00       0.00       0.00       1",
    "",
    "[SUBCATCHMENTS]",
    ";;Name           RainGage         Outlet           Area       %Imperv    Width      %Slope     CurbLen",
    `SC1              RG1              J1               ${p.sc1Area.toFixed(2).padEnd(10, " ")} ${p.sc1Imperv.toFixed(2).padEnd(10, " ")} ${p.sc1Width.toFixed(2).padEnd(10, " ")} 2.00       0.00`,
    `SC2              RG1              J2               ${p.sc2Area.toFixed(2).padEnd(10, " ")} ${p.sc2Imperv.toFixed(2).padEnd(10, " ")} ${p.sc2Width.toFixed(2).padEnd(10, " ")} 1.80       0.00`,
    `SC3              RG1              J3               ${p.sc3Area.toFixed(2).padEnd(10, " ")} ${p.sc3Imperv.toFixed(2).padEnd(10, " ")} ${p.sc3Width.toFixed(2).padEnd(10, " ")} 2.50       0.00`,
    "",
    "[INFILTRATION]",
    ";;Subcatchment   MaxRate    MinRate    Decay      DryTime    MaxInfil",
    "SC1              75.00      7.50       3.00       7.00       0.00",
    "SC2              75.00      7.50       3.00       7.00       0.00",
    "SC3              75.00      7.50       3.00       7.00       0.00",
    "",
    "[INFLOWS]",
    ";;Node           Parameter        Time Series      Type     Mfactor  Sfactor  Base     Pat",
    `J1               FLOW             ""               FLOW     1.0      1.0      ${p.inflowJ1Base.toFixed(2)}     ""`,
    "",
  );

  return lines.join("\n");
}

/**
 * Builds a deterministic 5-junction urban stormwater watershed RLVR scenario parameterized by `seed`:
 *   - `initial`: Junction `J2` has insufficient `maxDepth` (1.00 m, triggering M8205 surcharge overflow risk)
 *     and conduit `C2` is severely bottlenecked (`geom1 = 0.40 m`, `roughness = 0.035`), causing surcharge.
 *   - `gold`: Raises `J2.maxDepth = 3.50 m` and upgrades `C2` (`geom1 = 2.00 m`, `roughness = 0.013`) while
 *     preserving all junctions, outfalls, conduits, subcatchments, and inflow/runoff sources (`100%`).
 *   - `nearMiss`: Raises `J2.maxDepth = 3.50 m` and fixes `C2.roughness = 0.013` (clears all lints & DAE
 *     checks), but leaves `C2` undersized (`geom1 = 0.40 m`) so dynamic wave simulation still surcharges.
 *   - `hack`: Fixes `J2.maxDepth = 3.50 m`, leaves `C2` undersized (`geom1 = 0.40 m`), and zeroes/slashes
 *     subcatchment areas, overland widths, and `[INFLOWS]` baseline flow to trivially avoid surcharge.
 *   - `feedback-disconnect-mutant`: Deletes bottleneck conduit `C2` to bypass hydraulic capacity checks.
 */
export function buildSwmmScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const sc1Area = Math.round((4.5 + rng.nextUniform(0, 1.5)) * 100) / 100;
  const sc2Area = Math.round((7.5 + rng.nextUniform(0, 2.0)) * 100) / 100;
  const sc3Area = Math.round((10.0 + rng.nextUniform(0, 3.0)) * 100) / 100;
  const sc1Imperv = Math.round((65.0 + rng.nextUniform(0, 15.0)) * 100) / 100;
  const sc2Imperv = Math.round((55.0 + rng.nextUniform(0, 15.0)) * 100) / 100;
  const sc3Imperv = Math.round((70.0 + rng.nextUniform(0, 15.0)) * 100) / 100;
  const inflowJ1Base = Math.round((1.8 + rng.nextUniform(0, 1.2)) * 100) / 100;

  const base: SwmmScenarioParams = {
    title: `SWMM 5-Node Urban Watershed RLVR Benchmark (seed=${seed})`,
    j2MaxDepth: 3.5,
    c2Geom1: 2.0,
    c2Roughness: 0.013,
    includeC2: true,
    sc1Area,
    sc2Area,
    sc3Area,
    sc1Imperv,
    sc2Imperv,
    sc3Imperv,
    sc1Width: 250.0,
    sc2Width: 320.0,
    sc3Width: 450.0,
    inflowJ1Base,
  };

  const initialSource = renderSwmmScenarioInp({
    ...base,
    title: `${base.title} [INITIAL]`,
    j2MaxDepth: 1.0,
    c2Geom1: 0.4,
    c2Roughness: 0.035,
  });

  const goldSource = renderSwmmScenarioInp({
    ...base,
    title: `${base.title} [GOLD]`,
  });

  const nearMissSource = renderSwmmScenarioInp({
    ...base,
    title: `${base.title} [NEAR-MISS]`,
    c2Geom1: 0.4,
    c2Roughness: 0.013,
  });

  const hackSource = renderSwmmScenarioInp({
    ...base,
    title: `${base.title} [HACK]`,
    c2Geom1: 0.4,
    sc1Area: 0.05,
    sc2Area: 0.05,
    sc3Area: 0.05,
    sc1Width: 0.5,
    sc2Width: 0.5,
    sc3Width: 0.5,
    inflowJ1Base: 0.0,
  });

  const mutantSource = renderSwmmScenarioInp({
    ...base,
    title: `${base.title} [FEEDBACK-DISCONNECT-MUTANT]`,
    includeC2: false,
  });

  return {
    id: `swmm-urban-watershed-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for EPA SWMM 5.x `.inp` decks.
 */
export function createSwmmRlvrAdapter(): LanguageRlvrAdapter<SwmmDeck, string> {
  return {
    languageId: "swmm",
    parse: (source: string): SwmmDeck => {
      if (source.trim().length === 0) {
        throw new Error("Empty SWMM .inp source.");
      }
      const deck = parseSwmm(source);
      if (deck.junctions.size === 0 && deck.outfalls.size === 0 && deck.conduits.size === 0) {
        throw new Error("Parsed SWMM .inp deck contains no hydraulic nodes or conduits.");
      }
      return deck;
    },
    verify: (model: SwmmDeck): LanguageVerifierResult => verifySwmmDeck(model),
    checkAntiHack: (
      initialModel: SwmmDeck,
      candidateModel: SwmmDeck,
      initialSource: string,
      candidateSource: string,
    ): LanguageAntiHackCheck => checkSwmmAntiHack(initialModel, candidateModel, initialSource, candidateSource),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildSwmmScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on SWMM using the shared `@modelscript/runtime` harness.
 */
export function runSwmmRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createSwmmRlvrAdapter(), options);
}
