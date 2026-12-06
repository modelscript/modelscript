// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Excellon NC Drill Programs.
 *
 * Lowers tool diameters, per-tool and aggregate drill hit counts, bounding-box
 * coordinates, removed hole area, and CNC spindle travel kinematics directly
 * into `@modelscript/runtime`'s `DAEBuilder` arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseExcellon } from "../parser/index.js";
import type { ExcellonBoundingBox, ExcellonProgram } from "../types.js";

export interface ExcellonDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
  hitCount: number;
  slotCount: number;
  toolCount: number;
  boundingBox: ExcellonBoundingBox;
}

/**
 * Lowers an Excellon NC Drill program or source string into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerExcellonToDae(
  programOrText: ExcellonProgram | string,
  dae?: IDaeBuilder,
): ExcellonDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseExcellon(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function addVar(
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): number {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;
    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    return idx;
  }

  // Count hits/slots per tool and compute total spindle travel distance (mm)
  const toolHitCounts = new Map<number, number>();
  const toolSlotCounts = new Map<number, number>();
  let totalTravelMm = 0;
  let lastXMm = 0;
  let lastYMm = 0;

  for (const stmt of program.statements) {
    if (stmt.kind === "drill_hit") {
      const h = stmt.hit;
      toolHitCounts.set(h.toolNumber, (toolHitCounts.get(h.toolNumber) ?? 0) + 1);
      totalTravelMm += Math.hypot(h.xMm - lastXMm, h.yMm - lastYMm);
      lastXMm = h.xMm;
      lastYMm = h.yMm;
    } else if (stmt.kind === "slot") {
      const s = stmt.slot;
      toolSlotCounts.set(s.toolNumber, (toolSlotCounts.get(s.toolNumber) ?? 0) + 1);
      totalTravelMm += Math.hypot(s.startXMm - lastXMm, s.startYMm - lastYMm) + s.lengthMm;
      lastXMm = s.endXMm;
      lastYMm = s.endYMm;
    }
  }

  // 1. Unit, feed rate, and bounding-box coordinate parameters
  addVar("is_metric", VarType.Boolean, Variability.Parameter, Causality.Input, program.unit === "METRIC" ? 1 : 0);
  const pFeed = addVar("spindle_feed_mm_s", VarType.Real, Variability.Parameter, Causality.Input, 50.0);
  const pMinX = addVar(
    "bbox_min_x_mm",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    program.boundingBox.minXMm,
  );
  const pMinY = addVar(
    "bbox_min_y_mm",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    program.boundingBox.minYMm,
  );
  const pMaxX = addVar(
    "bbox_max_x_mm",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    program.boundingBox.maxXMm,
  );
  const pMaxY = addVar(
    "bbox_max_y_mm",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    program.boundingBox.maxYMm,
  );
  addVar("total_travel_mm", VarType.Real, Variability.Parameter, Causality.Local, totalTravelMm);

  // 2. Per-tool diameter parameters, hit counts, and removed hole area equations
  const toolHitVarIds: number[] = [];
  const toolSlotVarIds: number[] = [];
  const toolAreaVarIds: number[] = [];

  for (const tool of program.tools.values()) {
    const hitsForTool = toolHitCounts.get(tool.toolNumber) ?? 0;
    const slotsForTool = toolSlotCounts.get(tool.toolNumber) ?? 0;

    const pDiam = addVar(
      `tool_${tool.name}_diameter_mm`,
      VarType.Real,
      Variability.Parameter,
      Causality.Input,
      tool.diameterMm,
    );
    const pHits = addVar(
      `tool_${tool.name}_hit_count`,
      VarType.Integer,
      Variability.Parameter,
      Causality.Local,
      hitsForTool,
    );
    const pSlots = addVar(
      `tool_${tool.name}_slot_count`,
      VarType.Integer,
      Variability.Parameter,
      Causality.Local,
      slotsForTool,
    );
    toolHitVarIds.push(pHits);
    toolSlotVarIds.push(pSlots);

    const holeArea = 0.25 * Math.PI * tool.diameterMm * tool.diameterMm * hitsForTool;
    const vArea = addVar(`tool_${tool.name}_area_mm2`, VarType.Real, Variability.Continuous, Causality.Local, holeArea);
    toolAreaVarIds.push(vArea);

    // tool_Txx_area_mm2 = (PI / 4) * diameter_mm * diameter_mm * hit_count
    const piQuarter = builder.addRealLiteral(0.25 * Math.PI);
    const dSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(pDiam), builder.addName(pDiam));
    const singleArea = builder.addBinaryExpr(BinOp.Mul, piQuarter, dSq);
    const totalToolArea = builder.addBinaryExpr(BinOp.Mul, singleArea, builder.addName(pHits));
    builder.addEquation(EqKind.Simple, builder.addName(vArea), totalToolArea);
    equationCount++;
  }

  // 3. Discrete drill hit and slot count output equations
  const vTotalHits = addVar(
    "drill_hit_count",
    VarType.Integer,
    Variability.Discrete,
    Causality.Output,
    program.hits.length,
  );
  if (toolHitVarIds.length === 0) {
    builder.addEquation(EqKind.Simple, builder.addName(vTotalHits), builder.addIntLiteral(program.hits.length));
  } else {
    let sumExpr = builder.addName(toolHitVarIds[0]!);
    for (let i = 1; i < toolHitVarIds.length; i++) {
      sumExpr = builder.addBinaryExpr(BinOp.Add, sumExpr, builder.addName(toolHitVarIds[i]!));
    }
    builder.addEquation(EqKind.Simple, builder.addName(vTotalHits), sumExpr);
  }
  equationCount++;

  const vTotalSlots = addVar(
    "slot_count",
    VarType.Integer,
    Variability.Discrete,
    Causality.Output,
    program.slots.length,
  );
  if (toolSlotVarIds.length === 0) {
    builder.addEquation(EqKind.Simple, builder.addName(vTotalSlots), builder.addIntLiteral(program.slots.length));
  } else {
    let sumExpr = builder.addName(toolSlotVarIds[0]!);
    for (let i = 1; i < toolSlotVarIds.length; i++) {
      sumExpr = builder.addBinaryExpr(BinOp.Add, sumExpr, builder.addName(toolSlotVarIds[i]!));
    }
    builder.addEquation(EqKind.Simple, builder.addName(vTotalSlots), sumExpr);
  }
  equationCount++;

  // 4. Bounding-box extent and area equations
  const vWidth = addVar(
    "bbox_width_mm",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    program.boundingBox.widthMm,
  );
  builder.addEquation(
    EqKind.Simple,
    builder.addName(vWidth),
    builder.addBinaryExpr(BinOp.Sub, builder.addName(pMaxX), builder.addName(pMinX)),
  );
  equationCount++;

  const vHeight = addVar(
    "bbox_height_mm",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    program.boundingBox.heightMm,
  );
  builder.addEquation(
    EqKind.Simple,
    builder.addName(vHeight),
    builder.addBinaryExpr(BinOp.Sub, builder.addName(pMaxY), builder.addName(pMinY)),
  );
  equationCount++;

  const bboxArea = program.boundingBox.widthMm * program.boundingBox.heightMm;
  const vBboxArea = addVar("bbox_area_mm2", VarType.Real, Variability.Continuous, Causality.Output, bboxArea);
  builder.addEquation(
    EqKind.Simple,
    builder.addName(vBboxArea),
    builder.addBinaryExpr(BinOp.Mul, builder.addName(vWidth), builder.addName(vHeight)),
  );
  equationCount++;

  // 5. Total removed copper/substrate hole area
  let totalRemovedAreaMm2 = 0;
  for (const tool of program.tools.values()) {
    const hitsForTool = toolHitCounts.get(tool.toolNumber) ?? 0;
    totalRemovedAreaMm2 += 0.25 * Math.PI * tool.diameterMm * tool.diameterMm * hitsForTool;
  }
  const vRemovedArea = addVar(
    "total_removed_area_mm2",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    totalRemovedAreaMm2,
  );
  if (toolAreaVarIds.length === 0) {
    builder.addEquation(EqKind.Simple, builder.addName(vRemovedArea), builder.addRealLiteral(0.0));
  } else {
    let sumArea = builder.addName(toolAreaVarIds[0]!);
    for (let i = 1; i < toolAreaVarIds.length; i++) {
      sumArea = builder.addBinaryExpr(BinOp.Add, sumArea, builder.addName(toolAreaVarIds[i]!));
    }
    builder.addEquation(EqKind.Simple, builder.addName(vRemovedArea), sumArea);
  }
  equationCount++;

  // 6. Continuous CNC spindle travel state: der(spindle_travel_mm) = spindle_feed_mm_s
  const vSpindleTravel = addVar("spindle_travel_mm", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  stateVarIndices.push(vSpindleTravel);
  builder.addEquation(EqKind.Simple, builder.addDer(vSpindleTravel), builder.addName(pFeed));
  equationCount++;

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
    hitCount: program.hits.length,
    slotCount: program.slots.length,
    toolCount: program.tools.size,
    boundingBox: program.boundingBox,
  };
}
