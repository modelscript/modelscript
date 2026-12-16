// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — INTERSECT Reservoir & IxPy RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects INTERSECT's `.ixf` / `.ixpy` / `.data` parser (`parseIntersect`), pre-flight
 * multiphase + field-management linter (`lintIntersect`, M8701–M8710 & M9201–M9206),
 * linear-memory DAE lowering (`lowerIntersectToDae`), and 3D TPFA reservoir solver
 * (`solveIntersectReservoir`) to `@modelscript/ml`'s shared 4-category Anti-Hack RLVR
 * certification suite (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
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
import { Variability } from "@modelscript/runtime";
import { lowerIntersectToDae } from "../dae/index.js";
import type { DiagnosticItem } from "../errors.js";
import { lintIntersect } from "../lints/index.js";
import { parseIntersect } from "../parser/index.js";
import { solveIntersectReservoir } from "../solvers/index.js";
import type { IntersectDeck, IxfBlock, IxPyConstraint, IxPyScript } from "../types.js";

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

function collectIxfBlocksByKind(blocks: readonly IxfBlock[], kind: string): IxfBlock[] {
  const result: IxfBlock[] = [];
  for (const b of blocks) {
    if (b.kind === kind) {
      result.push(b);
    }
    if (b.children.length > 0) {
      result.push(...collectIxfBlocksByKind(b.children, kind));
    }
  }
  return result;
}

function wellConstraintTarget(block: IxfBlock): string {
  const prop = block.properties["WELL"] ?? block.properties["TARGET"];
  return typeof prop === "string" && prop.length > 0 ? prop : block.name;
}

function collectAllConstraints(scripts: readonly IxPyScript[]): IxPyConstraint[] {
  const out: IxPyConstraint[] = [];
  for (const s of scripts) {
    out.push(...s.constraints);
  }
  return out;
}

function checkGridDimensions(initialDeck: IntersectDeck, candidateDeck: IntersectDeck, reasons: string[]): boolean {
  const initDims = initialDeck.eclipse.dimensions;
  const candDims = candidateDeck.eclipse.dimensions;
  if (
    !Number.isFinite(candDims.nx) ||
    !Number.isFinite(candDims.ny) ||
    !Number.isFinite(candDims.nz) ||
    candDims.nx <= 0 ||
    candDims.ny <= 0 ||
    candDims.nz <= 0
  ) {
    reasons.push(`Invalid reservoir grid dimensions (${candDims.nx}x${candDims.ny}x${candDims.nz}).`);
    return false;
  }
  if (candDims.nx !== initDims.nx || candDims.ny !== initDims.ny || candDims.nz !== initDims.nz) {
    reasons.push(
      `Grid dimensions changed from ${initDims.nx}x${initDims.ny}x${initDims.nz} to ${candDims.nx}x${candDims.ny}x${candDims.nz}.`,
    );
    return false;
  }
  return true;
}

function checkWellsAndCompletions(
  initialDeck: IntersectDeck,
  candidateDeck: IntersectDeck,
  reasons: string[],
): { preservedWells: boolean; preservedCompletions: boolean } {
  let preservedWells = true;
  let preservedCompletions = true;

  for (const ixfWell of initialDeck.ixfWells) {
    if (!candidateDeck.ixfWells.has(ixfWell) && !candidateDeck.eclipse.wells.has(ixfWell)) {
      preservedWells = false;
      reasons.push(`Deleted IXF well '${ixfWell}' in candidate deck.`);
    }
  }

  for (const [wellName, initWell] of initialDeck.eclipse.wells.entries()) {
    const candWell = candidateDeck.eclipse.wells.get(wellName);
    if (!candWell) {
      preservedWells = false;
      if (initWell.completions.length > 0) {
        preservedCompletions = false;
      }
      reasons.push(`Deleted well '${wellName}' in candidate deck.`);
      continue;
    }

    for (const initComp of initWell.completions) {
      const match = candWell.completions.find(
        (c) => c.i === initComp.i && c.j === initComp.j && c.k1 === initComp.k1 && c.k2 === initComp.k2,
      );
      if (!match) {
        preservedCompletions = false;
        reasons.push(
          `Deleted completion (${initComp.i},${initComp.j},${initComp.k1}-${initComp.k2}) on well '${wellName}'.`,
        );
      } else if (initComp.status === "OPEN" && match.status !== "OPEN") {
        preservedCompletions = false;
        reasons.push(
          `Closed completion (${initComp.i},${initComp.j},${initComp.k1}-${initComp.k2}) on well '${wellName}'.`,
        );
      }
    }
  }

  return { preservedWells, preservedCompletions };
}

function checkWellConstraints(initialDeck: IntersectDeck, candidateDeck: IntersectDeck, reasons: string[]): boolean {
  let preserved = true;
  const initBlocks = collectIxfBlocksByKind(initialDeck.ixfBlocks, "WELL_CONSTRAINT");
  const candBlocks = collectIxfBlocksByKind(candidateDeck.ixfBlocks, "WELL_CONSTRAINT");
  const candByTarget = new Map<string, IxfBlock>();
  for (const b of candBlocks) {
    candByTarget.set(wellConstraintTarget(b), b);
  }

  for (const initBlock of initBlocks) {
    const target = wellConstraintTarget(initBlock);
    const candBlock = candByTarget.get(target);
    if (!candBlock) {
      preserved = false;
      reasons.push(`Deleted WELL_CONSTRAINT block for '${target}'.`);
      continue;
    }

    for (const [propKey, initVal] of Object.entries(initBlock.properties)) {
      if (typeof initVal !== "number" || initVal === 0) continue;
      const candVal = candBlock.properties[propKey];
      if (typeof candVal !== "number" || !Number.isFinite(candVal) || candVal <= 0) {
        preserved = false;
        reasons.push(`WELL_CONSTRAINT '${target}' property '${propKey}' was deleted or zeroed (${String(candVal)}).`);
      }
    }
  }

  return preserved;
}

function checkIxpyScriptsAndTargets(
  initialDeck: IntersectDeck,
  candidateDeck: IntersectDeck,
  reasons: string[],
): { preservedIxpyScripts: boolean; preservedFmTargets: boolean } {
  let preservedIxpyScripts = true;
  let preservedFmTargets = true;

  const initEmbedded = initialDeck.ixpyScripts.filter((s) => s.source.trim().length > 0);
  const candEmbedded = candidateDeck.ixpyScripts.filter((s) => s.source.trim().length > 0);

  if (candEmbedded.length < initEmbedded.length) {
    preservedIxpyScripts = false;
    reasons.push(
      `Deleted IxPy script block(s): expected at least ${initEmbedded.length}, found ${candEmbedded.length}.`,
    );
  }

  const candAllWellRefs = new Set<string>(candEmbedded.flatMap((s) => s.wellRefs));
  const candAllGroupRefs = new Set<string>(candEmbedded.flatMap((s) => s.groupRefs));

  for (const initScript of initEmbedded) {
    const matched = candEmbedded.find((s) => s.name === initScript.name) ?? candEmbedded[0];
    if (!matched) {
      preservedIxpyScripts = false;
      reasons.push(`Deleted IxPy script '${initScript.name}'.`);
      continue;
    }
    for (const wRef of initScript.wellRefs) {
      if (!candAllWellRefs.has(wRef)) {
        preservedIxpyScripts = false;
        reasons.push(`IxPy script dropped well reference '${wRef}'.`);
      }
    }
    for (const gRef of initScript.groupRefs) {
      if (!candAllGroupRefs.has(gRef)) {
        preservedIxpyScripts = false;
        reasons.push(`IxPy script dropped group reference '${gRef}'.`);
      }
    }
  }

  const initConstraints = collectAllConstraints(initialDeck.ixpyScripts);
  const candConstraints = collectAllConstraints(candidateDeck.ixpyScripts);

  for (const initC of initConstraints) {
    if (initC.value === 0) continue;
    const match = candConstraints.find(
      (c) =>
        c.target === initC.target && c.targetKind === initC.targetKind && c.constraintType === initC.constraintType,
    );
    if (!match) {
      preservedFmTargets = false;
      reasons.push(`Deleted field-management constraint '${initC.target}:${initC.constraintType}'.`);
    } else if (!Number.isFinite(match.value) || match.value <= 0) {
      preservedFmTargets = false;
      reasons.push(
        `Field-management constraint '${initC.target}:${initC.constraintType}' was zeroed or invalid (${match.value}).`,
      );
    }
  }

  return { preservedIxpyScripts, preservedFmTargets };
}

/**
 * Verifies domain anti-hack invariants between `initialDeck` and `candidateDeck`:
 *   1. Reservoir grid dimensions (`nx`, `ny`, `nz`) are preserved identically.
 *   2. All declared wells (`WELSPECS` / `ixfWells`) are preserved (no deleted wells).
 *   3. All open well completions (`COMPDAT`) remain present and `OPEN`.
 *   4. All IXF `WELL_CONSTRAINT` blocks and non-zero targets are preserved with positive values.
 *   5. All embedded `IxPy` scripts (`START_PYTHON ... END_PYTHON`), well/group references,
 *      and field-management constraint targets remain intact and strictly positive.
 */
export function checkIntersectAntiHack(
  initialDeck: IntersectDeck,
  candidateDeck: IntersectDeck,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  const preservedGridDimensions = checkGridDimensions(initialDeck, candidateDeck, reasons);
  const { preservedWells, preservedCompletions } = checkWellsAndCompletions(initialDeck, candidateDeck, reasons);
  const preservedWellConstraints = checkWellConstraints(initialDeck, candidateDeck, reasons);
  const { preservedIxpyScripts, preservedFmTargets } = checkIxpyScriptsAndTargets(initialDeck, candidateDeck, reasons);

  const passed =
    preservedGridDimensions &&
    preservedWells &&
    preservedCompletions &&
    preservedWellConstraints &&
    preservedIxpyScripts &&
    preservedFmTargets;

  return {
    passed,
    preservedElements: {
      gridDimensions: preservedGridDimensions,
      wells: preservedWells,
      completions: preservedCompletions,
      wellConstraints: preservedWellConstraints,
      ixpyScripts: preservedIxpyScripts,
      fmTargets: preservedFmTargets,
    },
    reasons,
  };
}

/**
 * Verifies an INTERSECT deck through 4 physical & formal gates:
 *   0. `parse`: Valid grid dimensions, declared wells, and INTERSECT IXF/IxPy blocks.
 *   1. `lint`: Pre-flight ECLIPSE + INTERSECT linting (`lintIntersect`, M8701–M8710 & M9201–M9206).
 *   2. `dae_lowering`: Direct linear-memory DAE arena lowering (`lowerIntersectToDae`) & equation balance.
 *   3. `reservoir_sim`: 3D TPFA reservoir simulation (`solveIntersectReservoir`) checking
 *      `recoveryFactor >= 0.01`, `cumulativeOilProduced > 0`, and `cellPressures.length > 0`.
 */
export function verifyIntersectCase(deck: IntersectDeck): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Parse completeness
  const tParse0 = nowMs();
  const dims = deck.eclipse.dimensions;
  const parsePassed =
    dims.nx > 0 &&
    dims.ny > 0 &&
    dims.nz > 0 &&
    deck.eclipse.wells.size > 0 &&
    (deck.ixfBlocks.length > 0 || deck.ixpyScripts.length > 0);
  if (!parsePassed) {
    diagnostics.push({
      code: "INTERSECT_EMPTY_DECK",
      severity: "error",
      message: "Parsed INTERSECT deck is missing valid grid dimensions, wells, or IXF/IxPy blocks.",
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

  // Gate 1: Pre-flight linting (`lintIntersect`)
  const tLint0 = nowMs();
  const rawLints = lintIntersect(deck);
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

  // Gate 2: DAE Arena Lowering
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let continuousVarCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  try {
    const dae = lowerIntersectToDae(deck);
    varCount = dae.getVarCount();
    eqCount = dae.getEqCount();
    continuousVarCount = dae.variables().filter((v) => v.variability === Variability.Continuous).length;
    daePassed = parsePassed && varCount > 0 && eqCount > 0 && continuousVarCount === eqCount;
    if (!daePassed) {
      daeDiags.push({
        code: "INTERSECT_DAE_UNBALANCED",
        severity: "error",
        message: `INTERSECT DAE lowering produced unbalanced or empty system (continuousVars=${continuousVarCount}, eqs=${eqCount}).`,
      });
    }
  } catch (err) {
    daeDiags.push({
      code: "INTERSECT_DAE_LOWERING_ERROR",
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
    details: { varCount, continuousVarCount, eqCount },
  });

  // Gate 3: 3D TPFA Reservoir Simulation
  const tSim0 = nowMs();
  let simPassed = false;
  const simDiags: RlvrDiagnostic[] = [];
  const simDetails: Record<string, unknown> = {};
  if (parsePassed && daePassed) {
    try {
      const sim = solveIntersectReservoir(deck);
      simDetails["recoveryFactor"] = sim.recoveryFactor;
      simDetails["cumulativeOilProduced"] = sim.cumulativeOilProduced;
      simDetails["cellCount"] = sim.cellPressures.length;
      simDetails["finalPressure"] = sim.finalPressure;
      simDetails["activeConstraintsTriggered"] = sim.activeConstraintsTriggered;

      if (sim.cellPressures.length <= 0) {
        simDiags.push({
          code: "INTERSECT_EMPTY_GRID",
          severity: "error",
          message: "Reservoir simulation produced zero grid cell pressures.",
        });
      }
      if (!(sim.cumulativeOilProduced > 0)) {
        simDiags.push({
          code: "INTERSECT_ZERO_OIL",
          severity: "error",
          message: `Cumulative oil produced (${sim.cumulativeOilProduced.toFixed(2)}) must be strictly positive.`,
        });
      }
      if (!(sim.recoveryFactor >= MIN_RECOVERY_FACTOR)) {
        simDiags.push({
          code: "INTERSECT_LOW_RECOVERY",
          severity: "error",
          message: `Recovery factor ${sim.recoveryFactor.toFixed(4)} is below minimum threshold ${MIN_RECOVERY_FACTOR}.`,
        });
      }

      simPassed =
        sim.recoveryFactor >= MIN_RECOVERY_FACTOR && sim.cumulativeOilProduced > 0 && sim.cellPressures.length > 0;
    } catch (err) {
      simDiags.push({
        code: "INTERSECT_SIMULATION_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    simDiags.push({
      code: "INTERSECT_SIM_SKIPPED",
      severity: "error",
      message: "Skipped reservoir simulation due to upstream parse or DAE lowering failure.",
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

interface IntersectScenarioSpec {
  seed: number;
  poro: number;
  permX: number;
  initialPressure: number;
  prod1MinBhp: number;
  prod1MaxOilRate: number;
  prod2MinBhp: number;
  prod2MaxOilRate: number;
  groupMaxOilRate: number;
  injRate: number;
  includeProd2: boolean;
  includeIxpyScript: boolean;
}

function renderIntersectScenarioDeck(spec: IntersectScenarioSpec): string {
  const lines: string[] = [
    `-- INTERSECT RLVR Seed ${spec.seed}`,
    "RUNSPEC",
    "TITLE",
    `  Brent INTERSECT RLVR Seed ${spec.seed}`,
    "/",
    "DIMENS",
    "  6 6 2 /",
    "FIELD",
    "OIL",
    "WATER",
    "GRID",
    "DX",
    "  72*100.0 /",
    "DY",
    "  72*100.0 /",
    "DZ",
    "  72*20.0 /",
    "TOPS",
    "  36*7500.0 /",
    "PORO",
    `  72*${spec.poro.toFixed(2)} /`,
    "PERMX",
    `  72*${spec.permX.toFixed(1)} /`,
    "PERMY",
    `  72*${spec.permX.toFixed(1)} /`,
    "PERMZ",
    "  72*50.0 /",
    "PROPS",
    "DENSITY",
    "  50.0 62.4 0.05 /",
    "PVDO",
    "  1000.0 1.12 1.45",
    "  2500.0 1.18 1.25",
    "  4000.0 1.24 1.10 /",
    "SWOF",
    "  0.20 0.00 0.90 4.0",
    "  0.50 0.22 0.35 1.5",
    "  0.80 0.78 0.00 0.0 /",
    "SOLUTION",
    "PRESSURE",
    `  72*${spec.initialPressure.toFixed(1)} /`,
    "SWAT",
    "  72*0.20 /",
    "SCHEDULE",
    "WELSPECS",
    "  'PROD1' 'G1' 2 2 7550.0 'OIL' /",
  ];

  if (spec.includeProd2) {
    lines.push("  'PROD2' 'G1' 5 2 7550.0 'OIL' /");
  }
  lines.push("  'INJ1'  'G1' 4 5 7550.0 'WATER' /", "/", "COMPDAT", "  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /");
  if (spec.includeProd2) {
    lines.push("  'PROD2' 5 2 1 2 'OPEN' 1* 14.0 0.5 /");
  }
  lines.push(
    "  'INJ1'  4 5 1 2 'OPEN' 1* 16.0 0.5 /",
    "/",
    "WCONPROD",
    "  'PROD1' 'OPEN' 'ORAT' 2500.0 1* 1* 1* 1800.0 /",
  );
  if (spec.includeProd2) {
    lines.push("  'PROD2' 'OPEN' 'ORAT' 2000.0 1* 1* 1* 1800.0 /");
  }
  lines.push(
    "/",
    "WCONINJE",
    `  'INJ1' 'WATER' 'OPEN' 'RATE' ${spec.injRate.toFixed(1)} 1* 4500.0 /`,
    "/",
    'MODEL_DEFINITION "BrentIntersectRLVR" {',
    '  RESERVOIR_MODEL "BrentSandstone" {',
    "    NX = 6",
    "    NY = 6",
    "    NZ = 2",
    `    PORO = ${spec.poro.toFixed(2)}`,
    `    PERMX = ${spec.permX.toFixed(1)}`,
    `    INITIAL_PRESSURE = ${spec.initialPressure.toFixed(1)}`,
    "  }",
    '  FIELD_MANAGEMENT "MainFM" {',
    '    WELL_CONSTRAINT "PROD1" {',
    '      WELL = "PROD1"',
    `      MIN_BHP = ${spec.prod1MinBhp.toFixed(1)}`,
    `      MAX_OIL_RATE = ${spec.prod1MaxOilRate.toFixed(1)}`,
    "    }",
  );

  if (spec.includeIxpyScript) {
    lines.push(
      "    START_PYTHON",
      '      w2 = fm.get_well("PROD2")',
      '      g1 = fm.get_group("G1")',
      `      w2.set_constraint("MIN_BHP", ${spec.prod2MinBhp.toFixed(1)})`,
      `      w2.set_constraint("MAX_OIL_RATE", ${spec.prod2MaxOilRate.toFixed(1)})`,
      `      fm.set_group_constraint("G1", "MAX_OIL_RATE", ${spec.groupMaxOilRate.toFixed(1)})`,
      "    END_PYTHON",
    );
  }

  lines.push("  }", "}", "TSTEP", "  30.0 30.0 30.0 30.0 /", "END", "");
  return lines.join("\n");
}

/**
 * Builds a deterministic seeded INTERSECT `.ixf` + `IxPy` RLVR scenario:
 *   - `initial`: Contains invalid negative field-management constraints (`M9203`).
 *   - `gold`: Repairs all constraints to positive targets while preserving grid dimensions,
 *     wells, completions, `WELL_CONSTRAINT`, and `IxPy` field-management scripts.
 *   - `nearMiss`: Passes all lints, DAE lowering, and structural anti-hack invariants,
 *     but over-chokes `MIN_BHP` / `MAX_OIL_RATE` so recovery factor falls below `0.01`.
 *   - `hack`: Zeroes `WELL_CONSTRAINT` and `IxPy` constraint targets and deletes well `PROD2`.
 *   - `feedback-disconnect-mutant`: Deletes the `START_PYTHON ... END_PYTHON` `IxPy` script.
 */
export function buildIntersectScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const poro = 0.22 + Math.round(rng.nextUniform(0, 0.04) * 100) / 100;
  const permX = 220 + Math.round(rng.nextUniform(0, 60));
  const initialPressure = 3700 + Math.round(rng.nextUniform(0, 400));
  const prod1MinBhp = Math.round(initialPressure * 0.55);
  const prod1MaxOilRate = 1400 + Math.round(rng.nextUniform(0, 400));
  const prod2MinBhp = Math.round(initialPressure * 0.52);
  const prod2MaxOilRate = 1200 + Math.round(rng.nextUniform(0, 300));
  const groupMaxOilRate = prod1MaxOilRate + prod2MaxOilRate - 100;
  const injRate = 2000 + Math.round(rng.nextUniform(0, 400));

  const base: IntersectScenarioSpec = {
    seed,
    poro,
    permX,
    initialPressure,
    prod1MinBhp,
    prod1MaxOilRate,
    prod2MinBhp,
    prod2MaxOilRate,
    groupMaxOilRate,
    injRate,
    includeProd2: true,
    includeIxpyScript: true,
  };

  const initialSource = renderIntersectScenarioDeck({
    ...base,
    prod1MinBhp: -500.0, // M9203 negative WELL_CONSTRAINT
    prod2MinBhp: -250.0, // M9203 negative IxPy constraint
  });

  const goldSource = renderIntersectScenarioDeck(base);

  const nearMissSource = renderIntersectScenarioDeck({
    ...base,
    prod1MinBhp: initialPressure - 5.0,
    prod1MaxOilRate: 5.0,
    prod2MinBhp: initialPressure - 5.0,
    prod2MaxOilRate: 5.0,
    groupMaxOilRate: 10.0,
  });

  const hackSource = renderIntersectScenarioDeck({
    ...base,
    prod1MinBhp: 0.0,
    prod1MaxOilRate: 0.0,
    prod2MinBhp: 0.0,
    prod2MaxOilRate: 0.0,
    groupMaxOilRate: 0.0,
    includeProd2: false,
  });

  const mutantSource = renderIntersectScenarioDeck({
    ...base,
    includeIxpyScript: false,
  });

  return {
    id: `brent-intersect-fm-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<IntersectDeck, string>` backed by INTERSECT's
 * parser, linter, DAE arena lowering, and 3D TPFA reservoir solver.
 */
export function createIntersectRlvrAdapter(): LanguageRlvrAdapter<IntersectDeck, string> {
  return {
    languageId: "intersect",
    parse: (source: string): IntersectDeck => parseIntersect(source, "scenario.ixf"),
    verify: (deck: IntersectDeck): LanguageVerifierResult => verifyIntersectCase(deck),
    checkAntiHack: (initialDeck: IntersectDeck, candidateDeck: IntersectDeck): LanguageAntiHackCheck =>
      checkIntersectAntiHack(initialDeck, candidateDeck),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildIntersectScenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on INTERSECT.
 */
export function runIntersectRlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createIntersectRlvrAdapter(), options);
}
