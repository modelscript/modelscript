// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectCstLeaves,
  findCstDescendants,
  parseSysmlSource,
  unwrapSysmlConstraintBodyCst,
  type SysmlCstNode,
} from "./cst-utils.js";
import { extractAtomicComparisons, type SysML2ExprAst } from "./evaluator.js";

/**
 * Structural material descriptor matching `@modelscript/cad`'s `UmpMaterialPreset`.
 */
export interface Sysml2UmpMaterialInput {
  readonly id: string;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly specificCuttingEnergyJPerMm3: number;
  readonly embodiedCo2KgPerKg: number;
  readonly rawStockCostUsdPerKg: number;
  readonly taylorC: number;
  readonly taylorN: number;
}

/**
 * Structural operation summary matching `@modelscript/cad`'s `UmpOperationSummary`.
 */
export interface Sysml2UmpOperationInput {
  readonly opLabel: string;
  readonly toolId: number;
  readonly toolDiameterMm: number;
  readonly cycleTimeSec: number;
  readonly cutTimeSec: number;
  readonly energyKwh: number;
  readonly co2Kg: number;
  readonly removedVolumeMm3: number;
  readonly peakCuttingForceN: number;
  readonly peakSpindleTorqueNm: number;
  readonly toolWearFraction: number;
  readonly surfaceRoughnessRaUm: number;
}

/**
 * Structural input matching `@modelscript/cad`'s `AstmE3012UmpResult` without coupling
 * `@modelscript/sysml2` to `@modelscript/cad`.
 */
export interface Sysml2UmpInput {
  readonly standard?: string | undefined;
  readonly programName: string;
  readonly format?: string | undefined;
  readonly material: Sysml2UmpMaterialInput;
  readonly inputs: {
    readonly stockVolumeMm3: number;
    readonly stockMassKg: number;
    readonly stockEmbodiedCo2Kg: number;
    readonly electricalEnergyKwh: number;
    readonly coolantVolumeL: number;
    readonly toolCount: number;
  };
  readonly ppi: {
    readonly segmentCount: number;
    readonly cutSegmentCount: number;
    readonly rapidSegmentCount: number;
    readonly plungeSegmentCount: number;
    readonly toolIds: readonly number[];
  };
  readonly transformations: {
    readonly peakMrrCm3Min: number;
    readonly avgMrrCm3Min: number;
    readonly peakCuttingPowerKw: number;
    readonly peakCuttingForceN: number;
    readonly peakSpindleTorqueNm: number;
    readonly estimatedRaUm: number;
    readonly maxToolWearFraction: number;
  };
  readonly outputs: {
    readonly cycleTimeSec: number;
    readonly cuttingTimeSec: number;
    readonly rapidTimeSec: number;
    readonly totalEnergyKwh: number;
    readonly activeCuttingEnergyKwh: number;
    readonly idleAndSpindleEnergyKwh: number;
    readonly scope2Co2Kg: number;
    readonly swarfVolumeMm3: number;
    readonly swarfMassKg: number;
    readonly finalPartMassKg: number;
    readonly removedVolumePct: number;
    readonly buyToFlyRatio: number;
    readonly unitCostUsd: number;
    readonly energyCostUsd: number;
    readonly machineCostUsd: number;
    readonly toolWearCostUsd: number;
    readonly materialCostUsd: number;
    readonly coolantCostUsd: number;
  };
  readonly operations: readonly Sysml2UmpOperationInput[];
}

/**
 * Sustainability, cycle-time, cost, swarf, tool-wear, and surface-finish budget limits
 * for ASTM E3012 UMP verification in SysML v2.
 */
export interface Sysml2UmpBudget {
  maxEnergyKwh?: number | undefined;
  maxCo2Kg?: number | undefined;
  maxCycleTimeSec?: number | undefined;
  maxUnitCostUsd?: number | undefined;
  maxSwarfRatio?: number | undefined;
  maxToolWearFraction?: number | undefined;
  maxRaUm?: number | undefined;
}

/**
 * Single evaluated requirement row in a SysML v2 ASTM E3012 UMP verification report.
 */
export interface Sysml2UmpVerificationItem {
  requirementId: string;
  metric: string;
  actual: number;
  limit: number;
  operator: "<=" | "<" | ">=" | ">" | "==";
  passed: boolean;
  marginPct: number;
}

/**
 * Full verification verdict report comparing an `AstmE3012UmpResult` against
 * SysML v2 requirement constraints and fallback budgets.
 */
export interface Sysml2UmpVerificationReport {
  programName: string;
  passed: boolean;
  passedCount: number;
  failedCount: number;
  items: Sysml2UmpVerificationItem[];
  summary: string;
}

const DEFAULT_FALLBACK_BUDGET: Required<Sysml2UmpBudget> = {
  maxEnergyKwh: 0.5,
  maxCo2Kg: 0.25,
  maxCycleTimeSec: 120,
  maxUnitCostUsd: 50,
  maxSwarfRatio: 0.8,
  maxToolWearFraction: 0.8,
  maxRaUm: 3.2,
};

function sanitizeSysmlIdent(raw: string, fallback = "step"): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `op_${cleaned}` : cleaned;
}

function formatNum(value: number, decimals = 6): string {
  if (!Number.isFinite(value)) return "0";
  return String(Number(value.toFixed(decimals)));
}

function computeSwarfRatio(ump: Sysml2UmpInput): number {
  if (ump.inputs.stockMassKg > 1e-9) {
    return ump.outputs.swarfMassKg / ump.inputs.stockMassKg;
  }
  return ump.outputs.removedVolumePct / 100;
}

/**
 * Generates valid SysML v2 textual notation representing an ASTM E3012 NIST UMP
 * package (`package MachiningUMP`) with `inputs`, `ppi`, `outputs`, `action` workingsteps,
 * and `requirement` definitions for sustainability, cost, and quality budgets.
 */
export function projectUmpToSysml2(ump: Sysml2UmpInput, budget?: Sysml2UmpBudget): string {
  const swarfRatio = computeSwarfRatio(ump);
  const safeProg = ump.programName.replace(/\*\//g, "* /");

  const hasExplicitBudget =
    budget !== undefined &&
    (budget.maxEnergyKwh !== undefined ||
      budget.maxCo2Kg !== undefined ||
      budget.maxCycleTimeSec !== undefined ||
      budget.maxUnitCostUsd !== undefined ||
      budget.maxSwarfRatio !== undefined ||
      budget.maxToolWearFraction !== undefined ||
      budget.maxRaUm !== undefined);

  const effectiveBudget: Sysml2UmpBudget = hasExplicitBudget ? budget : DEFAULT_FALLBACK_BUDGET;

  const lines: string[] = [
    `package MachiningUMP {`,
    `  doc /* ASTM E3012-20 NIST Unit Manufacturing Process (UMP) specification for '${safeProg}' (${ump.material.name}) */`,
    ``,
    `  part inputs {`,
    `    attribute stock_volume_mm3 = ${formatNum(ump.inputs.stockVolumeMm3, 2)};`,
    `    attribute stock_mass_kg = ${formatNum(ump.inputs.stockMassKg, 4)};`,
    `    attribute stock_embodied_co2_kg = ${formatNum(ump.inputs.stockEmbodiedCo2Kg, 4)};`,
    `    attribute electrical_energy_kWh = ${formatNum(ump.inputs.electricalEnergyKwh, 5)};`,
    `    attribute coolant_volume_L = ${formatNum(ump.inputs.coolantVolumeL, 4)};`,
    `    attribute tool_count = ${Math.round(ump.inputs.toolCount)};`,
    `  }`,
    ``,
    `  part ppi {`,
    `    attribute segment_count = ${Math.round(ump.ppi.segmentCount)};`,
    `    attribute cut_segment_count = ${Math.round(ump.ppi.cutSegmentCount)};`,
    `    attribute rapid_segment_count = ${Math.round(ump.ppi.rapidSegmentCount)};`,
    `    attribute plunge_segment_count = ${Math.round(ump.ppi.plungeSegmentCount)};`,
    `  }`,
    ``,
    `  part outputs {`,
    `    attribute cycle_time_s = ${formatNum(ump.outputs.cycleTimeSec, 3)};`,
    `    attribute cutting_time_s = ${formatNum(ump.outputs.cuttingTimeSec, 3)};`,
    `    attribute rapid_time_s = ${formatNum(ump.outputs.rapidTimeSec, 3)};`,
    `    attribute energy_kWh = ${formatNum(ump.outputs.totalEnergyKwh, 5)};`,
    `    attribute co2_kg = ${formatNum(ump.outputs.scope2Co2Kg, 5)};`,
    `    attribute swarf_mass_kg = ${formatNum(ump.outputs.swarfMassKg, 4)};`,
    `    attribute final_part_mass_kg = ${formatNum(ump.outputs.finalPartMassKg, 4)};`,
    `    attribute removed_pct = ${formatNum(ump.outputs.removedVolumePct, 3)};`,
    `    attribute swarf_ratio = ${formatNum(swarfRatio, 5)};`,
    `    attribute buy_to_fly_ratio = ${formatNum(ump.outputs.buyToFlyRatio, 3)};`,
    `    attribute unit_cost_usd = ${formatNum(ump.outputs.unitCostUsd, 3)};`,
    `    attribute tool_wear = ${formatNum(ump.transformations.maxToolWearFraction, 6)};`,
    `    attribute ra_um = ${formatNum(ump.transformations.estimatedRaUm, 3)};`,
    `  }`,
  ];

  if (ump.operations.length > 0) {
    lines.push(``);
    for (let i = 0; i < ump.operations.length; i++) {
      const op = ump.operations[i]!;
      const opIdent = sanitizeSysmlIdent(`op_${i + 1}_${op.opLabel}`, `op_${i + 1}`);
      lines.push(
        `  action ${opIdent} {`,
        `    doc /* Workingstep: ${op.opLabel.replace(/\*\//g, "* /")} (Tool T${op.toolId}) */`,
        `    attribute tool_id = ${Math.round(op.toolId)};`,
        `    attribute tool_diameter_mm = ${formatNum(op.toolDiameterMm, 3)};`,
        `    attribute cycle_time_s = ${formatNum(op.cycleTimeSec, 3)};`,
        `    attribute cut_time_s = ${formatNum(op.cutTimeSec, 3)};`,
        `    attribute energy_kWh = ${formatNum(op.energyKwh, 5)};`,
        `    attribute co2_kg = ${formatNum(op.co2Kg, 5)};`,
        `    attribute removed_volume_mm3 = ${formatNum(op.removedVolumeMm3, 2)};`,
        `    attribute peak_cutting_force_N = ${formatNum(op.peakCuttingForceN, 2)};`,
        `    attribute peak_spindle_torque_Nm = ${formatNum(op.peakSpindleTorqueNm, 3)};`,
        `    attribute tool_wear = ${formatNum(op.toolWearFraction, 6)};`,
        `    attribute ra_um = ${formatNum(op.surfaceRoughnessRaUm, 3)};`,
        `  }`,
      );
    }
  }

  const reqSpecs: Array<{ id: string; name: string; doc: string; expr: string }> = [];
  if (effectiveBudget.maxEnergyKwh !== undefined) {
    reqSpecs.push({
      id: "UMP-ENERGY",
      name: "EnergyBudget",
      doc: "Maximum electrical energy consumption per machined part [kWh].",
      expr: `energy_kWh <= ${formatNum(effectiveBudget.maxEnergyKwh, 6)}`,
    });
  }
  if (effectiveBudget.maxCo2Kg !== undefined) {
    reqSpecs.push({
      id: "UMP-CO2",
      name: "CarbonBudget",
      doc: "Maximum Scope 2 CO2e emissions per machined part [kg].",
      expr: `co2_kg <= ${formatNum(effectiveBudget.maxCo2Kg, 6)}`,
    });
  }
  if (effectiveBudget.maxCycleTimeSec !== undefined) {
    reqSpecs.push({
      id: "UMP-CYCLE",
      name: "CycleTimeBudget",
      doc: "Maximum total cycle time per part [s].",
      expr: `cycle_time_s <= ${formatNum(effectiveBudget.maxCycleTimeSec, 4)}`,
    });
  }
  if (effectiveBudget.maxUnitCostUsd !== undefined) {
    reqSpecs.push({
      id: "UMP-COST",
      name: "UnitCostBudget",
      doc: "Maximum unit manufacturing cost [USD].",
      expr: `unit_cost_usd <= ${formatNum(effectiveBudget.maxUnitCostUsd, 4)}`,
    });
  }
  if (effectiveBudget.maxSwarfRatio !== undefined) {
    reqSpecs.push({
      id: "UMP-SWARF",
      name: "MaterialUtilizationBudget",
      doc: "Maximum removed material / swarf percentage [%].",
      expr: `removed_pct <= ${formatNum(effectiveBudget.maxSwarfRatio * 100, 4)}`,
    });
  }
  if (effectiveBudget.maxToolWearFraction !== undefined) {
    reqSpecs.push({
      id: "UMP-WEAR",
      name: "ToolWearBudget",
      doc: "Maximum Taylor tool wear fraction per part [-].",
      expr: `tool_wear <= ${formatNum(effectiveBudget.maxToolWearFraction, 6)}`,
    });
  }
  if (effectiveBudget.maxRaUm !== undefined) {
    reqSpecs.push({
      id: "UMP-QUALITY",
      name: "SurfaceRoughnessBudget",
      doc: "Maximum theoretical arithmetic surface roughness Ra [um].",
      expr: `ra_um <= ${formatNum(effectiveBudget.maxRaUm, 4)}`,
    });
  }

  for (const req of reqSpecs) {
    lines.push(
      ``,
      `  requirement <'${req.id}'> ${req.name} {`,
      `    doc /* ${req.doc} */`,
      `    require constraint { ${req.expr} }`,
      `  }`,
    );
  }

  lines.push(`}`);
  return lines.join("\n");
}

function extractNumericValue(ast: SysML2ExprAst): number | null {
  if (ast.kind === "NumberLiteral") {
    return Number.isFinite(ast.value) ? ast.value : null;
  }
  if (ast.kind === "UnaryExpr" && ast.op === "-") {
    const inner = extractNumericValue(ast.operand);
    return inner !== null ? -inner : null;
  }
  if (ast.kind === "UnaryExpr" && ast.op === "+") {
    return extractNumericValue(ast.operand);
  }
  if (ast.kind === "QuantityExpr") {
    return extractNumericValue(ast.expr);
  }
  return null;
}

function resolveMetricActual(
  rawMetricName: string,
  ump: Sysml2UmpInput,
): { canonicalMetric: string; budgetKey?: keyof Sysml2UmpBudget; actual: number } | null {
  const leaf = rawMetricName.includes(".") ? rawMetricName.split(".").pop()! : rawMetricName;
  const norm = leaf.trim().toLowerCase();

  switch (norm) {
    case "energy_kwh":
    case "total_energy_kwh":
    case "electrical_energy_kwh":
      return { canonicalMetric: "energy_kWh", budgetKey: "maxEnergyKwh", actual: ump.outputs.totalEnergyKwh };
    case "co2_kg":
    case "scope2_co2_kg":
      return { canonicalMetric: "co2_kg", budgetKey: "maxCo2Kg", actual: ump.outputs.scope2Co2Kg };
    case "cycle_time_s":
    case "cycle_time_sec":
      return { canonicalMetric: "cycle_time_s", budgetKey: "maxCycleTimeSec", actual: ump.outputs.cycleTimeSec };
    case "cutting_time_s":
    case "cutting_time_sec":
      return { canonicalMetric: "cutting_time_s", actual: ump.outputs.cuttingTimeSec };
    case "unit_cost_usd":
      return { canonicalMetric: "unit_cost_usd", budgetKey: "maxUnitCostUsd", actual: ump.outputs.unitCostUsd };
    case "tool_wear":
    case "max_tool_wear_fraction":
    case "tool_wear_fraction":
      return {
        canonicalMetric: "tool_wear",
        budgetKey: "maxToolWearFraction",
        actual: ump.transformations.maxToolWearFraction,
      };
    case "ra_um":
    case "estimated_ra_um":
    case "surface_roughness_ra_um":
      return { canonicalMetric: "ra_um", budgetKey: "maxRaUm", actual: ump.transformations.estimatedRaUm };
    case "removed_pct":
    case "removed_volume_pct":
      return { canonicalMetric: "removed_pct", budgetKey: "maxSwarfRatio", actual: ump.outputs.removedVolumePct };
    case "swarf_ratio":
      return { canonicalMetric: "swarf_ratio", budgetKey: "maxSwarfRatio", actual: computeSwarfRatio(ump) };
    case "buy_to_fly_ratio":
      return { canonicalMetric: "buy_to_fly_ratio", actual: ump.outputs.buyToFlyRatio };
    case "peak_cutting_power_kw":
      return { canonicalMetric: "peak_cutting_power_kW", actual: ump.transformations.peakCuttingPowerKw };
    case "peak_cutting_force_n":
      return { canonicalMetric: "peak_cutting_force_N", actual: ump.transformations.peakCuttingForceN };
    case "peak_spindle_torque_nm":
      return { canonicalMetric: "peak_spindle_torque_Nm", actual: ump.transformations.peakSpindleTorqueNm };
    default:
      return null;
  }
}

function evaluateComparison(
  actual: number,
  operator: "<=" | "<" | ">=" | ">" | "==",
  limit: number,
): { passed: boolean; marginPct: number } {
  const denom = Math.abs(limit);
  let passed = false;
  let marginPct = 0;

  if (operator === "<=") {
    passed = actual <= limit + 1e-9;
    marginPct = denom > 1e-12 ? ((limit - actual) / denom) * 100 : actual <= 0 ? 100 : -100;
  } else if (operator === "<") {
    passed = actual < limit;
    marginPct = denom > 1e-12 ? ((limit - actual) / denom) * 100 : actual < 0 ? 100 : -100;
  } else if (operator === ">=") {
    passed = actual >= limit - 1e-9;
    marginPct = denom > 1e-12 ? ((actual - limit) / denom) * 100 : actual >= 0 ? 100 : -100;
  } else if (operator === ">") {
    passed = actual > limit;
    marginPct = denom > 1e-12 ? ((actual - limit) / denom) * 100 : actual > 0 ? 100 : -100;
  } else {
    passed = Math.abs(actual - limit) <= 1e-6;
    marginPct = denom > 1e-12 ? (1 - Math.abs(actual - limit) / denom) * 100 : actual === 0 ? 100 : -100;
  }

  return {
    passed,
    marginPct: Number(marginPct.toFixed(2)),
  };
}

function extractRequirementLabelFromCst(reqNode: SysmlCstNode): string | undefined {
  const leaves = collectCstLeaves(reqNode);
  let shortId: string | undefined;
  let identName: string | undefined;

  for (let i = 0; i < leaves.length; i++) {
    const tok = leaves[i]!.text;
    if (tok === "{") break;
    if (tok === "<" && i + 1 < leaves.length) {
      const inner = leaves[i + 1]!.text.replace(/^['"]|['"]$/g, "");
      if (inner) shortId = inner;
    }
    if (
      tok !== "requirement" &&
      tok !== "def" &&
      tok !== "<" &&
      tok !== ">" &&
      !tok.startsWith("'") &&
      !tok.startsWith('"') &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)
    ) {
      identName = tok;
    }
  }
  return shortId ?? identName;
}

interface ParsedSysmlConstraintBound {
  requirementId: string;
  metricName: string;
  operator: "<=" | "<" | ">=" | ">" | "==";
  limit: number;
}

function extractConstraintBoundsFromSysml(sysmlSource: string): ParsedSysmlConstraintBound[] {
  const bounds: ParsedSysmlConstraintBound[] = [];
  const root = parseSysmlSource(sysmlSource);

  if (root) {
    const reqNodes = [
      ...findCstDescendants(root, "RequirementUsage"),
      ...findCstDescendants(root, "RequirementDefinition"),
    ];
    const visitedConstraintPtrs = new Set<string>();

    const collectFromNode = (container: SysmlCstNode, fallbackReqId: string): void => {
      const constraintNodes = [
        ...findCstDescendants(container, "RequirementConstraintUsage"),
        ...findCstDescendants(container, "AssertConstraintUsage"),
        ...findCstDescendants(container, "ConstraintUsage"),
      ];
      for (const cNode of constraintNodes) {
        const key = `${cNode.startIndex ?? -1}:${cNode.endIndex ?? -1}:${cNode.text}`;
        if (visitedConstraintPtrs.has(key)) continue;
        visitedConstraintPtrs.add(key);

        const exprText = unwrapSysmlConstraintBodyCst(cNode.text);
        if (!exprText) continue;
        for (const cmp of extractAtomicComparisons(exprText)) {
          if (cmp.operator === "!=") continue;
          const limit = extractNumericValue(cmp.rhsAst);
          if (limit === null) continue;
          bounds.push({
            requirementId: fallbackReqId,
            metricName: cmp.lhs,
            operator: cmp.operator,
            limit,
          });
        }
      }
    };

    for (let i = 0; i < reqNodes.length; i++) {
      const reqNode = reqNodes[i]!;
      const reqId = extractRequirementLabelFromCst(reqNode) ?? `REQ-${i + 1}`;
      collectFromNode(reqNode, reqId);
    }

    // Also capture standalone constraint usages outside requirement blocks
    collectFromNode(root, "CONSTRAINT");
    if (bounds.length > 0) return bounds;
  }

  // Fallback for minimal environments without a loaded WASM parser
  const blockRegex = /\b(?:require\s+)?constraint(?:\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = blockRegex.exec(sysmlSource)) !== null) {
    idx++;
    const body = match[1]?.trim() ?? "";
    for (const cmp of extractAtomicComparisons(body)) {
      if (cmp.operator === "!=") continue;
      const limit = extractNumericValue(cmp.rhsAst);
      if (limit === null) continue;
      bounds.push({
        requirementId: `REQ-${idx}`,
        metricName: cmp.lhs,
        operator: cmp.operator,
        limit,
      });
    }
  }
  return bounds;
}

/**
 * Verifies an ASTM E3012 UMP result against constraint bounds parsed from SysML v2
 * requirement/constraint blocks (with fallback to `defaultBudget`), returning per-requirement
 * PASS/FAIL verdicts and percentage margins.
 */
export function verifySysml2UmpRequirements(
  sysmlSource: string,
  ump: Sysml2UmpInput,
  defaultBudget?: Sysml2UmpBudget,
): Sysml2UmpVerificationReport {
  const parsedBounds = extractConstraintBoundsFromSysml(sysmlSource);
  const items: Sysml2UmpVerificationItem[] = [];
  const coveredBudgetKeys = new Set<keyof Sysml2UmpBudget>();

  for (const b of parsedBounds) {
    const resolved = resolveMetricActual(b.metricName, ump);
    if (!resolved) continue;
    if (resolved.budgetKey) {
      coveredBudgetKeys.add(resolved.budgetKey);
    }
    const { passed, marginPct } = evaluateComparison(resolved.actual, b.operator, b.limit);
    items.push({
      requirementId: b.requirementId,
      metric: resolved.canonicalMetric,
      actual: Number(resolved.actual.toFixed(6)),
      limit: b.limit,
      operator: b.operator,
      passed,
      marginPct,
    });
  }

  if (defaultBudget) {
    const fallbacks: Array<{
      key: keyof Sysml2UmpBudget;
      reqId: string;
      metric: string;
      actual: number;
      limit: number | undefined;
    }> = [
      {
        key: "maxEnergyKwh",
        reqId: "UMP-ENERGY",
        metric: "energy_kWh",
        actual: ump.outputs.totalEnergyKwh,
        limit: defaultBudget.maxEnergyKwh,
      },
      {
        key: "maxCo2Kg",
        reqId: "UMP-CO2",
        metric: "co2_kg",
        actual: ump.outputs.scope2Co2Kg,
        limit: defaultBudget.maxCo2Kg,
      },
      {
        key: "maxCycleTimeSec",
        reqId: "UMP-CYCLE",
        metric: "cycle_time_s",
        actual: ump.outputs.cycleTimeSec,
        limit: defaultBudget.maxCycleTimeSec,
      },
      {
        key: "maxUnitCostUsd",
        reqId: "UMP-COST",
        metric: "unit_cost_usd",
        actual: ump.outputs.unitCostUsd,
        limit: defaultBudget.maxUnitCostUsd,
      },
      {
        key: "maxSwarfRatio",
        reqId: "UMP-SWARF",
        metric: "swarf_ratio",
        actual: computeSwarfRatio(ump),
        limit: defaultBudget.maxSwarfRatio,
      },
      {
        key: "maxToolWearFraction",
        reqId: "UMP-WEAR",
        metric: "tool_wear",
        actual: ump.transformations.maxToolWearFraction,
        limit: defaultBudget.maxToolWearFraction,
      },
      {
        key: "maxRaUm",
        reqId: "UMP-QUALITY",
        metric: "ra_um",
        actual: ump.transformations.estimatedRaUm,
        limit: defaultBudget.maxRaUm,
      },
    ];

    for (const fb of fallbacks) {
      if (fb.limit === undefined || coveredBudgetKeys.has(fb.key)) continue;
      const { passed, marginPct } = evaluateComparison(fb.actual, "<=", fb.limit);
      items.push({
        requirementId: fb.reqId,
        metric: fb.metric,
        actual: Number(fb.actual.toFixed(6)),
        limit: fb.limit,
        operator: "<=",
        passed,
        marginPct,
      });
    }
  }

  const passedCount = items.filter((item) => item.passed).length;
  const failedCount = items.length - passedCount;
  const passed = failedCount === 0;
  const summary = `ASTM E3012 UMP verification for '${ump.programName}': ${passedCount}/${items.length} requirements passed (${passed ? "PASS" : "FAIL"}).`;

  return {
    programName: ump.programName,
    passed,
    passedCount,
    failedCount,
    items,
    summary,
  };
}
