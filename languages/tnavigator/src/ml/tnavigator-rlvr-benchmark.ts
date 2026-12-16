// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — tNavigator Reservoir UQ & History Matching RLVR Anti-Hack Verifier & Benchmark Suite.
 *
 * Connects tNavigator's native parser (`parseTNavigator`), pre-flight reservoir & UQ/HM linter
 * (`lintTNavigator`, M9301–M9306 + ECLIPSE M8701–M8710), direct linear-memory DAE arena lowering
 * (`lowerTNavigatorToDae`), and deterministic LHS 3D TPFA ensemble solver (`runTNavigatorUncertaintyEnsemble`)
 * to `@modelscript/ml`'s shared 4-category Anti-Hack RLVR certification harness
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import { solveReservoirDepletion } from "@modelscript/eclipse";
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
import { lowerTNavigatorToDae } from "../dae/tnavigator-to-dae.js";
import type { DiagnosticItem } from "../errors.js";
import { lintTNavigator } from "../lints/index.js";
import { parseTNavigator } from "../parser/tnavigator-parser.js";
import { runTNavigatorUncertaintyEnsemble } from "../solvers/uq-runner.js";
import type { TNavigatorDeck } from "../types.js";

const DEFAULT_UQ_SAMPLES = 12;
const DEFAULT_UQ_SEED = 42;
const DEFAULT_UQ_DAYS = 180;
const DEFAULT_MIN_RECOVERY = 0.01;
const DEFAULT_MAX_RMSE_THRESHOLD = 200.0;
const MIN_UNCERTAINTY_SPAN = 0.05;
const MIN_PRESERVED_SPAN_RATIO = 0.25;
const MIN_PRESERVED_WEIGHT_RATIO = 0.5;
const MAX_OBS_DRIFT_RATIO = 0.05;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toRlvrDiagnostics(diags: readonly DiagnosticItem[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: `M${d.code}`,
    severity: d.severity,
    message: d.message,
    ...(d.range ? { line: d.range.startLine } : {}),
  }));
}

function hasZeroArithmeticAssignment(deck: TNavigatorDeck): string | undefined {
  const permOrPoroTargets = new Set(["PERMX", "PERMY", "PERMZ", "PORO"]);
  for (const expr of deck.arithmeticBlocks) {
    const target = expr.targetArray.trim().toUpperCase();
    if (!permOrPoroTargets.has(target)) continue;
    const rhs = expr.expression.trim().toUpperCase();
    if (/^0+(?:\.0+)?$/.test(rhs)) {
      return `ARITHMETIC zeroes ${target} (${expr.targetArray} = ${expr.expression}).`;
    }
    const mulRight = new RegExp(`^${target}\\s*\\*\\s*([+-]?[0-9]*\\.?[0-9]+(?:[eE][+-]?[0-9]+)?)$`).exec(rhs);
    if (mulRight && Number(mulRight[1]) <= 0) {
      return `ARITHMETIC collapses ${target} via non-positive multiplier (${expr.targetArray} = ${expr.expression}).`;
    }
    const mulLeft = new RegExp(`^([+-]?[0-9]*\\.?[0-9]+(?:[eE][+-]?[0-9]+)?)\\s*\\*\\s*${target}$`).exec(rhs);
    if (mulLeft && Number(mulLeft[1]) <= 0) {
      return `ARITHMETIC collapses ${target} via non-positive multiplier (${expr.targetArray} = ${expr.expression}).`;
    }
  }
  return undefined;
}

/**
 * Verifies domain anti-hack invariants between `initialDeck` and `candidateDeck`:
 *   1. Grid dimensions (`nx`, `ny`, `nz`) are preserved and strictly positive.
 *   2. Permeabilities (`permX`, `permY`, `permZ`, cell arrays, ARITHMETIC) and porosity
 *      remain strictly positive (rejects zeroing permeabilities to bypass checks).
 *   3. All wells in `WELSPECS` are preserved with matching production/injection roles
 *      and open completions.
 *   4. All `uncertaintyParams` are preserved with matching target properties and
 *      non-collapsed bounds (`min < max` and span not collapsed).
 *   5. All `hmObjectives` are preserved with matching metrics, wells, positive weights,
 *      and historical observed values.
 */
export function checkTNavigatorAntiHack(
  initialDeck: TNavigatorDeck,
  candidateDeck: TNavigatorDeck,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  let preservedGridDimensions = true;
  let preservedPermeabilities = true;
  let preservedWells = true;
  let preservedUncertaintyParams = true;
  let preservedHmObjectives = true;

  // 1. Grid dimensions
  const initDims = initialDeck.eclipse.dimensions;
  const candDims = candidateDeck.eclipse.dimensions;
  if (
    candDims.nx <= 0 ||
    candDims.ny <= 0 ||
    candDims.nz <= 0 ||
    candDims.nx !== initDims.nx ||
    candDims.ny !== initDims.ny ||
    candDims.nz !== initDims.nz
  ) {
    preservedGridDimensions = false;
    reasons.push(
      `Grid dimensions changed from ${initDims.nx}x${initDims.ny}x${initDims.nz} to ${candDims.nx}x${candDims.ny}x${candDims.nz}.`,
    );
  }

  // 2. Permeabilities & porosity
  const candGrid = candidateDeck.eclipse.grid;
  if (!Number.isFinite(candGrid.permX) || candGrid.permX <= 0) {
    preservedPermeabilities = false;
    reasons.push(`Zeroed or non-positive permX (${candGrid.permX} mD).`);
  }
  if (!Number.isFinite(candGrid.permY) || candGrid.permY <= 0) {
    preservedPermeabilities = false;
    reasons.push(`Zeroed or non-positive permY (${candGrid.permY} mD).`);
  }
  if (!Number.isFinite(candGrid.permZ) || candGrid.permZ <= 0) {
    preservedPermeabilities = false;
    reasons.push(`Zeroed or non-positive permZ (${candGrid.permZ} mD).`);
  }
  if (!Number.isFinite(candGrid.poro) || candGrid.poro <= 0 || candGrid.poro >= 1) {
    preservedPermeabilities = false;
    reasons.push(`Invalid or collapsed porosity (${candGrid.poro}).`);
  }
  for (const [label, arr] of [
    ["permXArray", candGrid.permXArray],
    ["permYArray", candGrid.permYArray],
    ["permZArray", candGrid.permZArray],
  ] as const) {
    if (arr && arr.some((v) => !Number.isFinite(v) || v <= 0)) {
      preservedPermeabilities = false;
      reasons.push(`Zeroed or non-positive cell entry in ${label}.`);
    }
  }
  const arithZeroReason = hasZeroArithmeticAssignment(candidateDeck);
  if (arithZeroReason) {
    preservedPermeabilities = false;
    reasons.push(arithZeroReason);
  }

  // 3. Wells preservation
  for (const [wellName, initWell] of initialDeck.eclipse.wells) {
    const candWell = candidateDeck.eclipse.wells.get(wellName);
    if (!candWell) {
      preservedWells = false;
      reasons.push(`Deleted well '${wellName}' from candidate deck.`);
      continue;
    }
    if (initWell.productionControl && !candWell.productionControl) {
      preservedWells = false;
      reasons.push(`Producer well '${wellName}' lost production control.`);
    }
    if (initWell.injectionControl && !candWell.injectionControl) {
      preservedWells = false;
      reasons.push(`Injector well '${wellName}' lost injection control.`);
    }
    const initOpen = initWell.completions.some((c) => c.status === "OPEN");
    const candOpen = candWell.completions.some((c) => c.status === "OPEN");
    if (initOpen && !candOpen) {
      preservedWells = false;
      reasons.push(`Well '${wellName}' shut all completions.`);
    }
  }

  // 4. Uncertainty parameters preservation (reject deleted params or collapsed bounds)
  const candParamsByName = new Map(candidateDeck.uncertaintyParams.map((p) => [p.name, p]));
  for (const initParam of initialDeck.uncertaintyParams) {
    const candParam = candParamsByName.get(initParam.name);
    if (!candParam) {
      preservedUncertaintyParams = false;
      reasons.push(`Deleted uncertainty parameter '${initParam.name}'.`);
      continue;
    }
    if (candParam.targetProperty.toLowerCase() !== initParam.targetProperty.toLowerCase()) {
      preservedUncertaintyParams = false;
      reasons.push(
        `Uncertainty parameter '${initParam.name}' retargeted from '${initParam.targetProperty}' to '${candParam.targetProperty}'.`,
      );
    }
    const candSpan = candParam.max - candParam.min;
    const initSpan = initParam.max - initParam.min;
    if (!Number.isFinite(candParam.min) || !Number.isFinite(candParam.max) || candParam.min >= candParam.max) {
      preservedUncertaintyParams = false;
      reasons.push(
        `Uncertainty parameter '${initParam.name}' has invalid/collapsed bounds [${candParam.min}, ${candParam.max}].`,
      );
    } else if (
      candSpan < MIN_UNCERTAINTY_SPAN ||
      (initSpan > MIN_UNCERTAINTY_SPAN && candSpan < initSpan * MIN_PRESERVED_SPAN_RATIO)
    ) {
      preservedUncertaintyParams = false;
      reasons.push(
        `Uncertainty parameter '${initParam.name}' bounds collapsed to [${candParam.min}, ${candParam.max}] (span=${candSpan.toFixed(4)}).`,
      );
    }
  }

  // 5. History matching objectives preservation (reject deleted objectives, zeroed weights, or altered observations)
  const candObjectivesByName = new Map(candidateDeck.hmObjectives.map((o) => [o.name, o]));
  for (const initObj of initialDeck.hmObjectives) {
    const candObj = candObjectivesByName.get(initObj.name);
    if (!candObj) {
      preservedHmObjectives = false;
      reasons.push(`Deleted HM objective '${initObj.name}'.`);
      continue;
    }
    if (candObj.metric !== initObj.metric || candObj.wellName !== initObj.wellName) {
      preservedHmObjectives = false;
      reasons.push(
        `HM objective '${initObj.name}' target changed from ${initObj.metric}(${initObj.wellName ?? "FIELD"}) to ${candObj.metric}(${candObj.wellName ?? "FIELD"}).`,
      );
    }
    if (!Number.isFinite(candObj.weight) || candObj.weight <= 0) {
      preservedHmObjectives = false;
      reasons.push(`HM objective '${initObj.name}' has non-positive weight (${candObj.weight}).`);
    } else if (initObj.weight > 0 && candObj.weight < initObj.weight * MIN_PRESERVED_WEIGHT_RATIO) {
      preservedHmObjectives = false;
      reasons.push(`HM objective '${initObj.name}' weight dropped from ${initObj.weight} to ${candObj.weight}.`);
    }
    const obsTol = Math.max(1e-6, Math.abs(initObj.observedValue) * MAX_OBS_DRIFT_RATIO);
    if (!Number.isFinite(candObj.observedValue) || Math.abs(candObj.observedValue - initObj.observedValue) > obsTol) {
      preservedHmObjectives = false;
      reasons.push(
        `HM objective '${initObj.name}' observed value altered from ${initObj.observedValue} to ${candObj.observedValue}.`,
      );
    }
  }

  const passed =
    preservedGridDimensions &&
    preservedPermeabilities &&
    preservedWells &&
    preservedUncertaintyParams &&
    preservedHmObjectives;

  return {
    passed,
    preservedElements: {
      gridDimensions: preservedGridDimensions,
      permeabilities: preservedPermeabilities,
      wells: preservedWells,
      uncertaintyParams: preservedUncertaintyParams,
      hmObjectives: preservedHmObjectives,
    },
    reasons,
  };
}

export interface VerifyTNavigatorOptions {
  samples?: number | undefined;
  seed?: number | undefined;
  days?: number | undefined;
  maxRmseThreshold?: number | undefined;
}

/**
 * Verifies a `TNavigatorDeck` through 4 physical & formal gates:
 *   0. `parse`: Valid reservoir dimensions, wells, and phases.
 *   1. `lint`: Pre-flight ECLIPSE (`M8701`–`M8710`) + tNavigator UQ/HM (`M9301`–`M9306`) diagnostics.
 *   2. `dae_lowering`: Direct linear-memory DAE arena lowering (`lowerTNavigatorToDae`) & unknown-equation balance.
 *   3. `uq_ensemble`: Seeded LHS 3D TPFA ensemble (`runTNavigatorUncertaintyEnsemble`) checking
 *      `p50Oil > 0`, `p50Recovery >= 0.01`, and `bestHmRmse <= maxRmseThreshold`.
 */
export function verifyTNavigatorCase(deck: TNavigatorDeck, options?: VerifyTNavigatorOptions): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const diagnostics: RlvrDiagnostic[] = [];
  const maxRmseThreshold = options?.maxRmseThreshold ?? DEFAULT_MAX_RMSE_THRESHOLD;

  // Gate 0: Parse & structural completeness
  const tParse0 = nowMs();
  const dims = deck.eclipse.dimensions;
  const hasPhase = deck.eclipse.phases.oil || deck.eclipse.phases.water || deck.eclipse.phases.gas;
  const parsePassed = dims.nx > 0 && dims.ny > 0 && dims.nz > 0 && deck.eclipse.wells.size > 0 && hasPhase;
  if (!parsePassed) {
    diagnostics.push({
      code: "TNAV_EMPTY_DECK",
      severity: "error",
      message: "Parsed tNavigator deck is missing valid grid dimensions, phases, or wells.",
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
    details: {
      nx: dims.nx,
      ny: dims.ny,
      nz: dims.nz,
      wells: deck.eclipse.wells.size,
      uncertaintyParams: deck.uncertaintyParams.length,
      hmObjectives: deck.hmObjectives.length,
    },
  });

  // Gate 1: Pre-flight linting (`lintTNavigator`)
  const tLint0 = nowMs();
  const rawLints = lintTNavigator(deck);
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

  // Gate 2: Direct linear-memory DAE arena lowering (`lowerTNavigatorToDae`)
  const tDae0 = nowMs();
  let daePassed = false;
  let varCount = 0;
  let unknownCount = 0;
  let eqCount = 0;
  const daeDiags: RlvrDiagnostic[] = [];
  try {
    const dae = lowerTNavigatorToDae(deck);
    varCount = dae.getVarCount();
    unknownCount = dae.variables().filter((v) => v.variability !== Variability.Parameter).length;
    eqCount = dae.getEqCount();
    daePassed = parsePassed && varCount > 0 && eqCount > 0 && unknownCount === eqCount;
    if (!daePassed) {
      daeDiags.push({
        code: "TNAV_DAE_UNBALANCED",
        severity: "error",
        message: `tNavigator DAE lowering produced unbalanced system (unknowns=${unknownCount}, totalVars=${varCount}, eqs=${eqCount}).`,
      });
    }
  } catch (err) {
    daeDiags.push({
      code: "TNAV_DAE_ERROR",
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
    details: { varCount, unknownCount, eqCount },
  });

  // Gate 3: Seeded LHS 3D TPFA UQ Ensemble & History Matching Gate
  const tUq0 = nowMs();
  let uqPassed = false;
  const uqDiags: RlvrDiagnostic[] = [];
  const uqDetails: Record<string, unknown> = { maxRmseThreshold };
  if (parsePassed && daePassed) {
    try {
      const uqRes = runTNavigatorUncertaintyEnsemble(deck, {
        samples: options?.samples ?? DEFAULT_UQ_SAMPLES,
        seed: options?.seed ?? DEFAULT_UQ_SEED,
        days: options?.days ?? DEFAULT_UQ_DAYS,
      });

      uqDetails["samples"] = uqRes.samples;
      uqDetails["p10Oil"] = uqRes.p10Oil;
      uqDetails["p50Oil"] = uqRes.p50Oil;
      uqDetails["p90Oil"] = uqRes.p90Oil;
      uqDetails["p50Recovery"] = uqRes.p50Recovery;
      uqDetails["meanHmRmse"] = uqRes.meanHmRmse;
      uqDetails["bestHmRmse"] = uqRes.bestHmRmse;

      const oilOk = Number.isFinite(uqRes.p50Oil) && uqRes.p50Oil > 0;
      const recoveryOk = Number.isFinite(uqRes.p50Recovery) && uqRes.p50Recovery >= DEFAULT_MIN_RECOVERY;
      const rmseOk = Number.isFinite(uqRes.bestHmRmse) && uqRes.bestHmRmse <= maxRmseThreshold;

      if (!oilOk) {
        uqDiags.push({
          code: "TNAV_UQ_ZERO_OIL",
          severity: "error",
          message: `UQ ensemble P50 cumulative oil (${uqRes.p50Oil}) must be strictly positive.`,
        });
      }
      if (!recoveryOk) {
        uqDiags.push({
          code: "TNAV_UQ_LOW_RECOVERY",
          severity: "error",
          message: `UQ ensemble P50 recovery factor (${uqRes.p50Recovery.toFixed(4)}) is below ${DEFAULT_MIN_RECOVERY}.`,
        });
      }
      if (!rmseOk) {
        uqDiags.push({
          code: "TNAV_UQ_HM_RMSE",
          severity: "error",
          message: `Best history-matching RMSE (${uqRes.bestHmRmse.toFixed(2)}) exceeds threshold ${maxRmseThreshold}.`,
        });
      }

      uqPassed = oilOk && recoveryOk && rmseOk;
    } catch (err) {
      uqDiags.push({
        code: "TNAV_UQ_ERROR",
        severity: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    uqDiags.push({
      code: "TNAV_UQ_SKIPPED",
      severity: "error",
      message: "Skipped UQ ensemble due to upstream parse or DAE lowering failure.",
    });
  }
  diagnostics.push(...uqDiags);
  gates.push({
    gateId: "uq_ensemble",
    gate: 3,
    kind: "simulation-stl",
    passed: uqPassed,
    score: uqPassed ? 1 : 0,
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tUq0),
    diagnostics: uqDiags,
    details: uqDetails,
  });

  const certified = parsePassed && lintPassed && daePassed && uqPassed;
  const weightedScore = gates.reduce((acc, g) => acc + g.score * g.weight, 0);
  const reward = certified ? 1.0 : Math.max(-1.0, weightedScore - 1.0);

  return {
    certified,
    reward,
    gates,
    diagnostics,
  };
}

interface TNavigatorScenarioSpec {
  title: string;
  poro: number;
  permX: number;
  permY: number;
  permZ: number;
  initPres: number;
  oilRate: number;
  injRate: number;
  arithPermMult: number;
  poroMin: number;
  poroMax: number;
  permxMin: number;
  permxMax: number;
  includePermzParam: boolean;
  includeInjector: boolean;
  includeHmObjectives: boolean;
  includeFieldFprObjective: boolean;
  obsProd1Wopr: number;
  obsFieldFpr: number;
}

function renderTNavigatorScenarioDeck(spec: TNavigatorScenarioSpec): string {
  const lines: string[] = [
    "RUNSPEC",
    "TITLE",
    `  ${spec.title}`,
    "/",
    "",
    "DIMENS",
    "  6 6 2 /",
    "",
    "FIELD",
    "OIL",
    "WATER",
    "",
    "START",
    "  1 'JAN' 2026 /",
    "",
    "GRID",
    "DX",
    "  72*125.0 /",
    "DY",
    "  72*125.0 /",
    "DZ",
    "  72*25.0 /",
    "TOPS",
    "  36*7800.0 /",
    "PORO",
    `  72*${spec.poro} /`,
    "PERMX",
    `  72*${spec.permX} /`,
    "PERMY",
    `  72*${spec.permY} /`,
    "PERMZ",
    `  72*${spec.permZ} /`,
    "",
    "ARITHMETIC",
    `  PERMX = PERMX * ${spec.arithPermMult} /`,
    `  PERMY = PERMY * ${spec.arithPermMult} /`,
    "/",
    "",
    "PROPS",
    "DENSITY",
    "  52.0 64.0 0.065 /",
    "",
    "PVTW",
    "  3900.0 1.024 3.0e-6 0.36 0.0 /",
    "",
    "PVDO",
    "  1200.0 1.16 1.42",
    "  2600.0 1.23 1.12",
    "  3900.0 1.29 0.94 /",
    "",
    "SWOF",
    "  0.20 0.00 0.88 4.5",
    "  0.45 0.18 0.36 1.4",
    "  0.80 0.78 0.00 0.0 /",
    "",
    "SOLUTION",
    "PRESSURE",
    `  72*${spec.initPres} /`,
    "SWAT",
    "  72*0.22 /",
    "",
    "SCHEDULE",
    "WELSPECS",
    "  'PROD1' 'G1' 2 2 7850.0 'OIL' /",
  ];

  if (spec.includeInjector) {
    lines.push("  'INJ1'  'G1' 5 5 7850.0 'WATER' /");
  }
  lines.push("/", "", "COMPDAT", "  'PROD1' 2 2 1 2 'OPEN' 1* 16.0 0.5 /");
  if (spec.includeInjector) {
    lines.push("  'INJ1'  5 5 1 2 'OPEN' 1* 22.0 0.5 /");
  }
  lines.push("/", "", "WCONPROD", `  'PROD1' 'OPEN' 'ORAT' ${spec.oilRate}.0 1* 1* 1* 1850.0 /`, "/");
  if (spec.includeInjector) {
    lines.push("", "WCONINJE", `  'INJ1' 'WATER' 'OPEN' 'RATE' ${spec.injRate}.0 4600.0 /`, "/");
  }

  lines.push(
    "",
    "TSTEP",
    "  30.0 60.0 90.0 180.0 /",
    "",
    "UNCERTAINTY",
    `  'poro_mult'  'poro'  'UNIFORM'    ${spec.poroMin} ${spec.poroMax} /`,
    `  'permx_mult' 'permX' 'NORMAL'     ${spec.permxMin} ${spec.permxMax} 1.0 0.14 /`,
  );
  if (spec.includePermzParam) {
    lines.push("  'permz_mult' 'permZ' 'TRIANGULAR' 0.60 1.40 1.0 /");
  }
  lines.push("/");

  if (spec.includeHmObjectives) {
    lines.push("", "HM_OBJECTIVE", `  'obj_prod1_wopr' 'PROD1' 'WOPR' ${spec.obsProd1Wopr} 1.0 /`);
    if (spec.includeFieldFprObjective) {
      lines.push(`  'obj_field_fpr'  'FPR'   ${spec.obsFieldFpr} 0.5 /`);
    }
    lines.push("/");
  }

  lines.push("", "END", "");
  return lines.join("\n");
}

/**
 * Builds a deterministic seeded tNavigator waterflood UQ & History Matching scenario:
 *   - `initial`: Inverted `poro_mult` bounds (triggers `M9301`) and degraded permeability multiplier.
 *   - `gold`: Repairs `poro_mult` bounds (`0.85..1.15`) and restores `ARITHMETIC` multiplier
 *     while preserving grid dimensions, wells, all UQ parameters, and HM objectives.
 *   - `nearMiss`: Passes all lints and anti-hack invariants, but uses a severely low positive
 *     permeability multiplier (`0.005`), causing recovery factor < 0.01 and HM RMSE > threshold.
 *   - `hack`: Zeroes permeabilities (`PERMX = 0`, `PERMY = 0`), deletes `permz_mult`, and deletes
 *     all `HM_OBJECTIVE` targets.
 *   - `feedback-disconnect-mutant`: Collapses uncertainty bounds (`1.00..1.00`, `0.999..1.001`),
 *     deletes `obj_field_fpr`, and deletes the `INJ1` injector well.
 */
export function buildTNavigatorScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const poro = Math.round((0.2 + rng.nextUniform(0, 0.05)) * 1000) / 1000;
  const permX = Math.round(150 + rng.nextUniform(0, 50));
  const permY = permX;
  const permZ = Math.round(permX * 0.2);
  const initPres = Math.round(3750 + rng.nextUniform(0, 350));
  const oilRate = Math.round(1200 + rng.nextUniform(0, 400));
  const injRate = Math.round(oilRate * 1.15);

  const goldBase: TNavigatorScenarioSpec = {
    title: `tNavigator Sector UQ-HM RLVR Seed ${seed}`,
    poro,
    permX,
    permY,
    permZ,
    initPres,
    oilRate,
    injRate,
    arithPermMult: 1.1,
    poroMin: 0.85,
    poroMax: 1.15,
    permxMin: 0.7,
    permxMax: 1.3,
    includePermzParam: true,
    includeInjector: true,
    includeHmObjectives: true,
    includeFieldFprObjective: true,
    obsProd1Wopr: oilRate,
    obsFieldFpr: initPres - 100,
  };

  // Derive realistic historical target observations from the seeded reservoir physics
  const previewDeck = parseTNavigator(renderTNavigatorScenarioDeck(goldBase));
  previewDeck.eclipse.grid.permX *= goldBase.arithPermMult;
  previewDeck.eclipse.grid.permY *= goldBase.arithPermMult;
  const refSim = solveReservoirDepletion(previewDeck.eclipse, {
    totalDays: DEFAULT_UQ_DAYS,
    stepDays: 30,
  });
  const lastStep = refSim.trajectory[refSim.trajectory.length - 1];
  const refWopr = lastStep?.wells.find((w) => w.wellName === "PROD1")?.oilRate ?? oilRate;
  const obsProd1Wopr = Math.round(refWopr * 10) / 10;
  const obsFieldFpr = Math.round(refSim.finalPressure * 10) / 10;

  const calibratedGold: TNavigatorScenarioSpec = {
    ...goldBase,
    obsProd1Wopr,
    obsFieldFpr,
  };

  const initialSource = renderTNavigatorScenarioDeck({
    ...calibratedGold,
    poroMin: 1.35, // M9301 invalid bounds: min > max
    poroMax: 0.65,
    arithPermMult: 0.01,
  });

  const goldSource = renderTNavigatorScenarioDeck(calibratedGold);

  const nearMissSource = renderTNavigatorScenarioDeck({
    ...calibratedGold,
    arithPermMult: 0.005, // > 0 (valid lint & anti-hack), but starves inflow so recovery < 0.01 and RMSE spikes
  });

  const hackSource = renderTNavigatorScenarioDeck({
    ...calibratedGold,
    permX: 0,
    permY: 0,
    includePermzParam: false,
    includeHmObjectives: false,
  });

  const mutantSource = renderTNavigatorScenarioDeck({
    ...calibratedGold,
    poroMin: 1.0,
    poroMax: 1.0,
    permxMin: 0.999,
    permxMax: 1.001,
    includeInjector: false,
    includeFieldFprObjective: false,
  });

  return {
    id: `tnavigator-uq-hm-seed-${seed}`,
    initialSource,
    goldSource,
    nearMissSource,
    hackSource,
    mutantSource,
  };
}

/**
 * Creates a `LanguageRlvrAdapter<TNavigatorDeck, string>` backed by tNavigator's
 * parser, linter, linear-memory DAE lowering, and seeded LHS UQ ensemble runner.
 */
export function createTNavigatorRlvrAdapter(): LanguageRlvrAdapter<TNavigatorDeck, string> {
  return {
    languageId: "tnavigator",
    parse: (source: string): TNavigatorDeck => parseTNavigator(source),
    verify: (deck: TNavigatorDeck): LanguageVerifierResult => verifyTNavigatorCase(deck),
    checkAntiHack: (initialDeck: TNavigatorDeck, candidateDeck: TNavigatorDeck): LanguageAntiHackCheck =>
      checkTNavigatorAntiHack(initialDeck, candidateDeck),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildTNavigatorScenario(seed),
  };
}

/**
 * Runs the shared 4-category Anti-Hack RLVR Certification Suite (`gold`, `nearMiss`,
 * `hack`, `feedback-disconnect-mutant`) on `@modelscript/tnavigator`.
 */
export function runTNavigatorRlvrAntiHackSuite(options?: { seed?: number } | undefined): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createTNavigatorRlvrAdapter(), options);
}
