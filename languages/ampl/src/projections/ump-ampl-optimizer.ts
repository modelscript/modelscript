// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — NIST UMP (ASTM E3012) Process Optimization & Tool-Batching MILP Bridge.
 *
 * Synthesizes algebraic AMPL optimization models (`.mod` + `.dat`) directly from
 * ASTM E3012 Unit Manufacturing Process evaluations and `MachiningProgram` IRs:
 * 1. `generateUmpProcessOptimizationAmpl`: NLP optimizing per-operation spindle speed `S[op]`
 *    and feedrate `F[op]` subject to power, surface roughness `Ra`, and Taylor tool-life limits,
 *    minimizing weighted `Cost + CO2e + CycleTime`.
 * 2. `generateToolBatchingMilpAmpl`: MILP reordering operations to minimize tool-change setups
 *    subject to machining precedence constraints (facing -> roughing -> finishing, facing -> drilling).
 * 3. `applyOptimizedParametersToProgram`: Applies feed/speed multipliers and optional phase-preserving
 *    tool batching back to a `MachiningProgram` for closed-loop re-simulation.
 */

export type MachiningToolTypeLike = "flat" | "ball" | "bullnose" | "drill" | "face" | "vbit";

export interface MachiningToolLike {
  readonly id: number;
  readonly name?: string | undefined;
  readonly type: MachiningToolTypeLike | string;
  readonly diameter: number;
  readonly fluteLength: number;
  readonly cornerRadius?: number | undefined;
}

export interface MachiningStockLike {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly material?: string | undefined;
}

export type MachiningSegmentKindLike = "rapid" | "cut" | "plunge";

export interface MachiningSegmentLike {
  readonly kind: MachiningSegmentKindLike | string;
  readonly start: readonly [number, number, number];
  readonly end: readonly [number, number, number];
  readonly toolId: number;
  readonly feedRate?: number | undefined;
  readonly spindleRpm?: number | undefined;
  readonly opLabel?: string | undefined;
  readonly sourceLine?: number | undefined;
}

export interface MachiningProgramLike {
  readonly name: string;
  readonly format: string;
  readonly units: "mm" | "in";
  readonly stock: MachiningStockLike;
  readonly tools: Readonly<Record<number, MachiningToolLike>>;
  readonly segments: readonly MachiningSegmentLike[];
}

export interface UmpMaterialPresetLike {
  readonly id: string;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly specificCuttingEnergyJPerMm3: number;
  readonly embodiedCo2KgPerKg: number;
  readonly rawStockCostUsdPerKg: number;
  readonly taylorC: number;
  readonly taylorN: number;
}

export interface UmpOperationSummaryLike {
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

export interface AstmE3012UmpLike {
  readonly standard: string;
  readonly programName: string;
  readonly format: string;
  readonly material: UmpMaterialPresetLike;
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
  readonly operations: readonly UmpOperationSummaryLike[];
  readonly telemetry?: readonly unknown[] | undefined;
  readonly collisions?: readonly unknown[] | undefined;
}

export interface UmpAmplWeights {
  readonly costWeight?: number | undefined;
  readonly co2Weight?: number | undefined;
  readonly timeWeight?: number | undefined;
  readonly maxRaUm?: number | undefined;
  readonly maxPowerKw?: number | undefined;
  readonly maxWearFraction?: number | undefined;
}

export interface ToolOptimizationOverride {
  readonly feedMultiplier?: number | undefined;
  readonly speedMultiplier?: number | undefined;
  readonly reorderByTool?: boolean | undefined;
}

function sanitizeAmplSymbol(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function clampFinite(val: number | undefined, fallback: number, min = 0): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.max(min, val);
}

/**
 * Generates a complete AMPL `.mod` + `.dat` NLP model optimizing per-operation spindle speed `S[op]`
 * and feedrate `F[op]` subject to machine power, surface roughness `Ra`, and Taylor tool-life limits,
 * minimizing weighted `Cost + CO2e + CycleTime`.
 */
export function generateUmpProcessOptimizationAmpl(ump: AstmE3012UmpLike, weights: UmpAmplWeights = {}): string {
  const wCost = clampFinite(weights.costWeight, 1.0);
  const wCo2 = clampFinite(weights.co2Weight, 10.0);
  const wTime = clampFinite(weights.timeWeight, 0.05);

  const taylorC = Math.max(10, ump.material.taylorC || 250);
  const taylorN = Math.min(0.95, Math.max(0.05, ump.material.taylorN || 0.25));
  const totalEnergy = Math.max(1e-6, ump.outputs.totalEnergyKwh);
  const gridCo2 = ump.outputs.scope2Co2Kg > 0 ? ump.outputs.scope2Co2Kg / totalEnergy : 0.386;
  const elecRate = ump.outputs.energyCostUsd > 0 ? ump.outputs.energyCostUsd / totalEnergy : 0.16;
  const cycleHr = Math.max(1e-6, ump.outputs.cycleTimeSec / 3600);
  const machineRate = ump.outputs.machineCostUsd > 0 ? ump.outputs.machineCostUsd / cycleHr : 85.0;
  const idlePowerKw =
    ump.outputs.cycleTimeSec > 1e-6
      ? Math.min(3.0, Math.max(0.2, ((ump.outputs.idleAndSpindleEnergyKwh * 3600) / ump.outputs.cycleTimeSec) * 0.7))
      : 1.4;
  const spindleBaseKw = 0.6;
  const totalWear = ump.operations.reduce((s, o) => s + o.toolWearFraction, 0);
  const toolCostUsd =
    totalWear > 1e-6 && ump.outputs.toolWearCostUsd > 0 ? ump.outputs.toolWearCostUsd / totalWear : 42.0;

  const rawOps: readonly UmpOperationSummaryLike[] =
    ump.operations.length > 0
      ? ump.operations
      : [
          {
            opLabel: "OP_1",
            toolId: ump.ppi.toolIds[0] ?? 1,
            toolDiameterMm: 6.0,
            cycleTimeSec: Math.max(1.0, ump.outputs.cycleTimeSec),
            cutTimeSec: Math.max(0.5, ump.outputs.cuttingTimeSec),
            energyKwh: Math.max(0.001, ump.outputs.totalEnergyKwh),
            co2Kg: Math.max(0.0005, ump.outputs.scope2Co2Kg),
            removedVolumeMm3: Math.max(100, ump.outputs.swarfVolumeMm3),
            peakCuttingForceN: Math.max(10, ump.transformations.peakCuttingForceN),
            peakSpindleTorqueNm: Math.max(0.1, ump.transformations.peakSpindleTorqueNm),
            toolWearFraction: Math.max(0.001, ump.transformations.maxToolWearFraction),
            surfaceRoughnessRaUm: Math.max(0.4, ump.transformations.estimatedRaUm),
          },
        ];

  interface OpDataRow {
    id: string;
    toolDiam: number;
    flutes: number;
    noseRadius: number;
    cutTimeNom: number;
    rapidTimeNom: number;
    basePowerKw: number;
    sMin: number;
    sMax: number;
    fMin: number;
    fMax: number;
    sNom: number;
    fNom: number;
    nomRa: number;
    nomWear: number;
  }

  const usedIds = new Set<string>();
  const opRows: OpDataRow[] = rawOps.map((op, idx) => {
    let baseId = sanitizeAmplSymbol(`OP_${idx + 1}_${op.opLabel}`, `OP_${idx + 1}`);
    if (usedIds.has(baseId)) {
      baseId = `${baseId}_${idx + 1}`;
    }
    usedIds.add(baseId);

    const toolDiam = Math.max(0.5, op.toolDiameterMm || 6.0);
    const isFace = /face/i.test(op.opLabel);
    const flutes = isFace ? 5 : 3;
    const noseRadius = Math.max(0.2, toolDiam * 0.08);
    const cutTimeNom = Math.max(0.5, op.cutTimeSec);
    const rapidTimeNom = Math.max(0.0, op.cycleTimeSec - op.cutTimeSec);

    // Infer realistic nominal cutting speed V_nom and spindle RPM S_nom from Taylor C
    const vNom = Math.min(0.65 * taylorC, Math.max(25, 0.45 * taylorC));
    const sNom = Math.min(18000, Math.max(1200, Math.round((vNom * 1000) / (Math.PI * toolDiam))));

    // Infer nominal feedrate F_nom from Ra formula: Ra = (fz^2 / (32 * r_nose)) * 1000
    const raNom = Math.min(12.5, Math.max(0.3, op.surfaceRoughnessRaUm || 1.6));
    const fzNom = Math.sqrt((raNom * 32 * noseRadius) / 1000);
    const fNom = Math.min(5000, Math.max(120, Math.round(fzNom * sNom * flutes)));

    // Infer nominal active cutting power (kW)
    const activeVolPowerKw =
      ((Math.max(1, op.removedVolumeMm3) / cutTimeNom) * ump.material.specificCuttingEnergyJPerMm3) / 1000;
    const energyPowerKw = Math.max(0.05, (op.energyKwh * 3600) / cutTimeNom - idlePowerKw - spindleBaseKw);
    const basePowerKw = Math.max(
      0.08,
      Math.min(12.0, Number.isFinite(energyPowerKw) ? Math.max(activeVolPowerKw, energyPowerKw) : 0.5),
    );

    const vActual = (Math.PI * toolDiam * sNom) / 1000;
    const tLifeMin = Math.pow(Math.max(0.05, taylorC / vActual), 1 / taylorN);
    const nomWear = cutTimeNom / 60 / Math.max(0.1, tLifeMin);

    return {
      id: baseId,
      toolDiam,
      flutes,
      noseRadius,
      cutTimeNom,
      rapidTimeNom,
      basePowerKw,
      sMin: Math.max(500, Math.round(sNom * 0.35)),
      sMax: Math.min(24000, Math.round(sNom * 1.85)),
      fMin: Math.max(60, Math.round(fNom * 0.35)),
      fMax: Math.min(10000, Math.round(fNom * 2.0)),
      sNom,
      fNom,
      nomRa: raNom,
      nomWear,
    };
  });

  const maxObservedPower = Math.max(...opRows.map((r) => r.basePowerKw + idlePowerKw + spindleBaseKw), 2.5);
  const maxObservedRa = Math.max(...opRows.map((r) => r.nomRa), 1.6);
  const maxObservedWear = Math.max(...opRows.map((r) => r.nomWear), 0.05);

  const maxPowerKw =
    weights.maxPowerKw !== undefined ? Math.max(0.5, weights.maxPowerKw) : Math.max(15.0, maxObservedPower * 1.5);
  const maxRaUm = weights.maxRaUm !== undefined ? Math.max(0.1, weights.maxRaUm) : Math.max(3.2, maxObservedRa * 1.5);
  const maxWear =
    weights.maxWearFraction !== undefined
      ? Math.max(0.005, weights.maxWearFraction)
      : Math.max(0.85, maxObservedWear * 1.5);

  const lines: string[] = [
    `# ModelScript NIST UMP (${ump.standard}) Process Parameter Optimization`,
    `# Program: ${ump.programName} | Material: ${ump.material.name} (${ump.material.id})`,
    ``,
    `set OPS;`,
    ``,
    `param w_cost default ${wCost.toFixed(4)};`,
    `param w_co2 default ${wCo2.toFixed(4)};`,
    `param w_time default ${wTime.toFixed(4)};`,
    `param max_power_kw default ${maxPowerKw.toFixed(4)};`,
    `param max_ra_um default ${maxRaUm.toFixed(4)};`,
    `param max_wear default ${maxWear.toFixed(6)};`,
    `param taylor_c default ${taylorC.toFixed(4)};`,
    `param taylor_n default ${taylorN.toFixed(4)};`,
    `param grid_co2_kg_kwh default ${gridCo2.toFixed(6)};`,
    `param elec_rate_usd_kwh default ${elecRate.toFixed(4)};`,
    `param machine_rate_usd_hr default ${machineRate.toFixed(4)};`,
    `param tool_cost_usd default ${toolCostUsd.toFixed(4)};`,
    `param idle_power_kw default ${idlePowerKw.toFixed(4)};`,
    `param spindle_base_kw default ${spindleBaseKw.toFixed(4)};`,
    ``,
    `param tool_diam {OPS} > 0;`,
    `param flutes {OPS} >= 1;`,
    `param nose_radius {OPS} > 0;`,
    `param cut_time_nom {OPS} > 0;`,
    `param rapid_time_nom {OPS} >= 0;`,
    `param base_power_kw {OPS} >= 0;`,
    `param S_min {OPS} > 0;`,
    `param S_max {OPS} > 0;`,
    `param F_min {OPS} > 0;`,
    `param F_max {OPS} > 0;`,
    `param S_nom {OPS} > 0;`,
    `param F_nom {OPS} > 0;`,
    ``,
    `var S {op in OPS} >= S_min[op], <= S_max[op], := S_nom[op];`,
    `var F {op in OPS} >= F_min[op], <= F_max[op], := F_nom[op];`,
    ``,
    `minimize WeightedUmpObjective:`,
    `  sum {op in OPS} (`,
    `    w_cost * (`,
    `      ((cut_time_nom[op] * (F_nom[op] / F[op]) + rapid_time_nom[op]) / 3600.0) * machine_rate_usd_hr`,
    `      + (((base_power_kw[op] * (F[op] / F_nom[op]) + spindle_base_kw) * (cut_time_nom[op] * (F_nom[op] / F[op]))`,
    `          + idle_power_kw * (cut_time_nom[op] * (F_nom[op] / F[op]) + rapid_time_nom[op])) / 3600.0) * elec_rate_usd_kwh`,
    `      + ((cut_time_nom[op] * (F_nom[op] / F[op]) / 60.0) * ((3.141592653589793 * tool_diam[op] * S[op] / 1000.0) / taylor_c)^(1.0 / taylor_n)) * tool_cost_usd`,
    `    )`,
    `    + w_co2 * (`,
    `      (((base_power_kw[op] * (F[op] / F_nom[op]) + spindle_base_kw) * (cut_time_nom[op] * (F_nom[op] / F[op]))`,
    `        + idle_power_kw * (cut_time_nom[op] * (F_nom[op] / F[op]) + rapid_time_nom[op])) / 3600.0) * grid_co2_kg_kwh`,
    `    )`,
    `    + w_time * (cut_time_nom[op] * (F_nom[op] / F[op]) + rapid_time_nom[op])`,
    `  );`,
    ``,
    `subject to MachinePowerLimit {op in OPS}:`,
    `  base_power_kw[op] * (F[op] / F_nom[op]) + idle_power_kw + spindle_base_kw <= max_power_kw;`,
    ``,
    `subject to SurfaceRoughnessLimit {op in OPS}:`,
    `  1000.0 * (F[op] / (S[op] * flutes[op]))^2 / (32.0 * nose_radius[op]) <= max_ra_um;`,
    ``,
    `subject to TaylorToolLifeLimit {op in OPS}:`,
    `  (cut_time_nom[op] * (F_nom[op] / F[op]) / 60.0) * ((3.141592653589793 * tool_diam[op] * S[op] / 1000.0) / taylor_c)^(1.0 / taylor_n) <= max_wear;`,
    ``,
    `data;`,
    ``,
    `set OPS := ${opRows.map((r) => r.id).join(" ")};`,
    ``,
    `param: tool_diam flutes nose_radius cut_time_nom rapid_time_nom base_power_kw S_min S_max F_min F_max S_nom F_nom :=`,
  ];

  for (const r of opRows) {
    lines.push(
      `  ${r.id}\t${r.toolDiam.toFixed(3)}\t${r.flutes}\t${r.noseRadius.toFixed(4)}\t${r.cutTimeNom.toFixed(3)}\t${r.rapidTimeNom.toFixed(3)}\t${r.basePowerKw.toFixed(4)}\t${r.sMin}\t${r.sMax}\t${r.fMin}\t${r.fMax}\t${r.sNom}\t${r.fNom}`,
    );
  }
  lines.push(`;`);
  lines.push(``);

  return lines.join("\n");
}

type OpPhase = 0 | 1 | 2 | 3;

function inferOperationPhase(opLabel: string | undefined, tool: MachiningToolLike | undefined): OpPhase {
  const lbl = (opLabel ?? "").toLowerCase();
  if (/\b(?:face|facing|deck)\b/.test(lbl) || tool?.type === "face") return 0;
  if (/\b(?:drill|bore|tap|ream|spot|peck)\b/.test(lbl) || tool?.type === "drill") return 3;
  if (
    /\b(?:finish|finishing|profile|contour|chamfer|semi|engrave)\b/.test(lbl) ||
    tool?.type === "ball" ||
    tool?.type === "vbit"
  ) {
    return 2;
  }
  return 1;
}

interface OperationBlock {
  readonly id: string;
  readonly opLabel: string;
  readonly toolId: number;
  readonly phase: OpPhase;
  readonly segments: MachiningSegmentLike[];
}

function groupProgramIntoOperationBlocks(program: MachiningProgramLike): OperationBlock[] {
  const blocks: OperationBlock[] = [];
  let current: OperationBlock | null = null;
  let seq = 1;

  for (const seg of program.segments) {
    const label = seg.opLabel ?? `T${seg.toolId}_Op`;
    const tool = program.tools[seg.toolId];
    const phase = inferOperationPhase(seg.opLabel, tool);

    if (current && current.toolId === seg.toolId && current.opLabel === label) {
      current.segments.push(seg);
    } else {
      const id = sanitizeAmplSymbol(`OP_${seq}_${label}`, `OP_${seq}`);
      seq++;
      current = {
        id,
        opLabel: label,
        toolId: seg.toolId,
        phase,
        segments: [seg],
      };
      blocks.push(current);
    }
  }

  return blocks;
}

/**
 * Generates an AMPL MILP model (`.mod` + `.dat`) that reorders machining operations
 * to minimize tool-change setups subject to precedence constraints
 * (facing before roughing, roughing before finishing, drilling after facing).
 */
export function generateToolBatchingMilpAmpl(program: MachiningProgramLike): string {
  const rawBlocks = groupProgramIntoOperationBlocks(program);
  const blocks: OperationBlock[] =
    rawBlocks.length > 0
      ? rawBlocks
      : [
          {
            id: "OP_1_Default",
            opLabel: "Default",
            toolId: Number(Object.keys(program.tools)[0] ?? 1) || 1,
            phase: 1,
            segments: [],
          },
        ];

  const nOps = blocks.length;
  const positions = Array.from({ length: nOps }, (_, i) => i + 1);
  const toolIds = Array.from(new Set(blocks.map((b) => b.toolId))).sort((a, b) => a - b);

  // Precedence pairs: facing (0) -> roughing (1), facing (0) -> finishing (2),
  // facing (0) -> drilling (3), roughing (1) -> finishing (2)
  const precedencePairs: Array<[string, string]> = [];
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i]!;
    for (let j = 0; j < blocks.length; j++) {
      if (i === j) continue;
      const b = blocks[j]!;
      const mustPrecede =
        (a.phase === 0 && (b.phase === 1 || b.phase === 2 || b.phase === 3)) || (a.phase === 1 && b.phase === 2);
      if (mustPrecede) {
        precedencePairs.push([a.id, b.id]);
      }
    }
  }

  const lines: string[] = [
    `# ModelScript Tool-Batching Setup Minimization MILP`,
    `# Program: ${program.name} | Operations: ${nOps} | Tools: ${toolIds.length}`,
    ``,
    `set OPS;`,
    `set POS;`,
    `set TOOLS;`,
    `set PRECEDENCE dimen 2;`,
    ``,
    `param op_tool {OPS} integer;`,
    `param pos_val {POS} integer;`,
    ``,
    `var x {OPS, POS} binary;`,
    `var tool_at {POS, TOOLS} binary;`,
    `var tool_change {p in POS: p > 1} binary;`,
    ``,
    `minimize TotalToolChanges:`,
    `  sum {p in POS: p > 1} tool_change[p];`,
    ``,
    `subject to AssignEachOp {i in OPS}:`,
    `  sum {p in POS} x[i, p] = 1;`,
    ``,
    `subject to AssignEachPos {p in POS}:`,
    `  sum {i in OPS} x[i, p] = 1;`,
    ``,
    `subject to LinkToolAtPos {p in POS, t in TOOLS}:`,
    `  tool_at[p, t] = sum {i in OPS: op_tool[i] == t} x[i, p];`,
    ``,
    `subject to DetectToolChange {p in POS, t in TOOLS: p > 1}:`,
    `  tool_change[p] >= tool_at[p, t] - tool_at[p - 1, t];`,
    ``,
    `subject to PrecedenceOrder {(i, j) in PRECEDENCE}:`,
    `  sum {p in POS} pos_val[p] * x[i, p] + 1 <= sum {p in POS} pos_val[p] * x[j, p];`,
    ``,
    `data;`,
    ``,
    `set OPS := ${blocks.map((b) => b.id).join(" ")};`,
    `set POS := ${positions.join(" ")};`,
    `set TOOLS := ${toolIds.join(" ")};`,
    `set PRECEDENCE := ${precedencePairs.map(([a, b]) => `(${a}, ${b})`).join(" ")};`,
    ``,
    `param op_tool :=`,
  ];

  for (const b of blocks) {
    lines.push(`  ${b.id}\t${b.toolId}`);
  }
  lines.push(`;`);
  lines.push(``);
  lines.push(`param pos_val :=`);
  for (const p of positions) {
    lines.push(`  ${p}\t${p}`);
  }
  lines.push(`;`);
  lines.push(``);

  return lines.join("\n");
}

/**
 * Applies per-tool feed/speed multipliers (and optional phase-preserving tool batching)
 * to a `MachiningProgram`, returning a new program without mutating the original.
 */
export function applyOptimizedParametersToProgram<T extends MachiningProgramLike>(
  program: T,
  overrides: Readonly<Record<number, ToolOptimizationOverride>>,
): T {
  const shouldReorder = Object.values(overrides).some((o) => Boolean(o?.reorderByTool));

  const scaleSegment = (seg: MachiningSegmentLike): MachiningSegmentLike => {
    const ov = overrides[seg.toolId];
    const isRapid = seg.kind === "rapid";
    if (!ov || isRapid) {
      return {
        ...seg,
        start: [...seg.start] as [number, number, number],
        end: [...seg.end] as [number, number, number],
      };
    }

    let nextFeed = seg.feedRate;
    if (ov.feedMultiplier !== undefined && Number.isFinite(ov.feedMultiplier) && ov.feedMultiplier > 0) {
      const baseFeed = seg.feedRate ?? 500;
      nextFeed = Math.max(10, Number((baseFeed * ov.feedMultiplier).toFixed(3)));
    }

    let nextRpm = seg.spindleRpm;
    if (ov.speedMultiplier !== undefined && Number.isFinite(ov.speedMultiplier) && ov.speedMultiplier > 0) {
      const baseRpm = seg.spindleRpm ?? 6000;
      nextRpm = Math.max(100, Math.round(baseRpm * ov.speedMultiplier));
    }

    return {
      ...seg,
      start: [...seg.start] as [number, number, number],
      end: [...seg.end] as [number, number, number],
      ...(nextFeed !== undefined ? { feedRate: nextFeed } : {}),
      ...(nextRpm !== undefined ? { spindleRpm: nextRpm } : {}),
    };
  };

  let nextSegments: MachiningSegmentLike[];

  if (!shouldReorder) {
    nextSegments = program.segments.map(scaleSegment);
  } else {
    const blocks = groupProgramIntoOperationBlocks(program);
    const byPhase = new Map<OpPhase, OperationBlock[]>([
      [0, []],
      [1, []],
      [2, []],
      [3, []],
    ]);
    for (const block of blocks) {
      byPhase.get(block.phase)!.push(block);
    }

    const orderedBlocks: OperationBlock[] = [];
    for (const phase of [0, 1, 2, 3] as const) {
      const phaseBlocks = byPhase.get(phase)!;
      if (phaseBlocks.length === 0) continue;

      // Batch same-tool contiguous blocks together in order of first appearance of each toolId
      const toolGroups = new Map<number, OperationBlock[]>();
      for (const b of phaseBlocks) {
        let arr = toolGroups.get(b.toolId);
        if (!arr) {
          arr = [];
          toolGroups.set(b.toolId, arr);
        }
        arr.push(b);
      }
      for (const group of toolGroups.values()) {
        orderedBlocks.push(...group);
      }
    }

    nextSegments = orderedBlocks.flatMap((b) => b.segments.map(scaleSegment));
  }

  return {
    ...program,
    segments: nextSegments,
  };
}
