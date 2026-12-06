// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Cadence LEF / DEF Physical IC Designs.
 *
 * Lowers physical database units, die dimensions, metal layer pitch/width/spacing,
 * macro cell dimensions and pin counts, and DEF component/pin/net counts directly
 * into `@modelscript/runtime`'s `DAEBuilder` linear memory arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseLefDef } from "../parser/index.js";
import type { LefDefProgram } from "../types.js";

export interface LefDefDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeDaeIdent(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/**
 * Lowers a parsed {@link LefDefProgram} or LEF/DEF source text into
 * `@modelscript/runtime`'s `IDaeBuilder` linear memory arena.
 */
export function lowerLefDefToDae(programOrText: LefDefProgram | string, dae?: IDaeBuilder): LefDefDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseLefDef(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const addVar = (
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): number => {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;
    const inArena = builder.lookupVariable(name);
    if (inArena !== -1) {
      variableMap.set(name, inArena);
      return inArena;
    }
    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    return idx;
  };

  // 1. Units (DBU per micron)
  const dbMicrons = program.units?.databaseMicrons ?? program.units?.distanceMicrons ?? 1000;
  const dbMicronsIdx = addVar("UNITS_DB_MICRONS", VarType.Real, Variability.Parameter, Causality.Local, dbMicrons);

  // 2. LEF Technology Layers (width, pitch, spacing, derived min-spacing & track density)
  for (const layer of program.layers) {
    const lname = sanitizeDaeIdent(layer.name);
    const widthIdx =
      layer.width !== undefined
        ? addVar(`LAYER_${lname}_WIDTH`, VarType.Real, Variability.Parameter, Causality.Local, layer.width)
        : undefined;
    const pitchIdx =
      layer.pitch !== undefined
        ? addVar(`LAYER_${lname}_PITCH`, VarType.Real, Variability.Parameter, Causality.Local, layer.pitch)
        : undefined;

    if (layer.spacing !== undefined) {
      addVar(`LAYER_${lname}_SPACING`, VarType.Real, Variability.Parameter, Causality.Local, layer.spacing);
    }
    if (layer.resistancePerSq !== undefined) {
      addVar(`LAYER_${lname}_RPERSQ`, VarType.Real, Variability.Parameter, Causality.Local, layer.resistancePerSq);
    }
    if (layer.capacitancePerSqDist !== undefined) {
      addVar(`LAYER_${lname}_CPERSQ`, VarType.Real, Variability.Parameter, Causality.Local, layer.capacitancePerSqDist);
    }

    if (pitchIdx !== undefined && widthIdx !== undefined && layer.pitch !== undefined && layer.width !== undefined) {
      const minSpacingVal = layer.pitch - layer.width;
      const minSpacingIdx = addVar(
        `LAYER_${lname}_MIN_SPACING`,
        VarType.Real,
        Variability.Continuous,
        Causality.Local,
        minSpacingVal,
      );
      builder.addEquation(
        EqKind.Simple,
        builder.addName(minSpacingIdx),
        builder.addBinaryExpr(BinOp.Sub, builder.addName(pitchIdx), builder.addName(widthIdx)),
      );
      equationCount++;
    }

    if (pitchIdx !== undefined && layer.pitch !== undefined && layer.pitch > 0) {
      const trackDensityVal = 1.0 / layer.pitch;
      const trackDensityIdx = addVar(
        `LAYER_${lname}_TRACK_DENSITY`,
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        trackDensityVal,
      );
      builder.addEquation(
        EqKind.Simple,
        builder.addName(trackDensityIdx),
        builder.addBinaryExpr(BinOp.Div, builder.addRealLiteral(1.0), builder.addName(pitchIdx)),
      );
      equationCount++;
    }
  }

  // 3. LEF Macros (cell width, height, pin count, area equation, and discrete pins)
  for (const macro of program.macros) {
    const mname = sanitizeDaeIdent(macro.name);
    addVar(`MACRO_${mname}_PIN_COUNT`, VarType.Integer, Variability.Parameter, Causality.Local, macro.pins.length);

    if (macro.size !== undefined) {
      const wIdx = addVar(
        `MACRO_${mname}_WIDTH`,
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        macro.size.width,
      );
      const hIdx = addVar(
        `MACRO_${mname}_HEIGHT`,
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        macro.size.height,
      );
      const areaVal = macro.size.width * macro.size.height;
      const areaIdx = addVar(`MACRO_${mname}_AREA`, VarType.Real, Variability.Continuous, Causality.Output, areaVal);
      builder.addEquation(
        EqKind.Simple,
        builder.addName(areaIdx),
        builder.addBinaryExpr(BinOp.Mul, builder.addName(wIdx), builder.addName(hIdx)),
      );
      equationCount++;
    }

    for (const pin of macro.pins) {
      const pname = sanitizeDaeIdent(pin.name);
      const causality =
        pin.direction === "INPUT" ? Causality.Input : pin.direction === "OUTPUT" ? Causality.Output : Causality.Local;
      addVar(`MACRO_${mname}_PIN_${pname}`, VarType.Boolean, Variability.Discrete, causality, 0);
    }
  }

  // 4. DEF Die Area (DBU -> microns & area)
  if (program.dieArea !== undefined && program.dieArea.length >= 2) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of program.dieArea) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const dieWidthDbu = Math.max(0, maxX - minX);
    const dieHeightDbu = Math.max(0, maxY - minY);

    const wDbuIdx = addVar("DIE_WIDTH_DBU", VarType.Real, Variability.Parameter, Causality.Local, dieWidthDbu);
    const hDbuIdx = addVar("DIE_HEIGHT_DBU", VarType.Real, Variability.Parameter, Causality.Local, dieHeightDbu);

    const wUm = dbMicrons > 0 ? dieWidthDbu / dbMicrons : dieWidthDbu;
    const hUm = dbMicrons > 0 ? dieHeightDbu / dbMicrons : dieHeightDbu;
    const wUmIdx = addVar("DIE_WIDTH_UM", VarType.Real, Variability.Continuous, Causality.Local, wUm);
    const hUmIdx = addVar("DIE_HEIGHT_UM", VarType.Real, Variability.Continuous, Causality.Local, hUm);

    builder.addEquation(
      EqKind.Simple,
      builder.addName(wUmIdx),
      builder.addBinaryExpr(BinOp.Div, builder.addName(wDbuIdx), builder.addName(dbMicronsIdx)),
    );
    equationCount++;

    builder.addEquation(
      EqKind.Simple,
      builder.addName(hUmIdx),
      builder.addBinaryExpr(BinOp.Div, builder.addName(hDbuIdx), builder.addName(dbMicronsIdx)),
    );
    equationCount++;

    const dieAreaUm2Idx = addVar("DIE_AREA_UM2", VarType.Real, Variability.Continuous, Causality.Output, wUm * hUm);
    builder.addEquation(
      EqKind.Simple,
      builder.addName(dieAreaUm2Idx),
      builder.addBinaryExpr(BinOp.Mul, builder.addName(wUmIdx), builder.addName(hUmIdx)),
    );
    equationCount++;
  }

  // 5. DEF Physical Counts (components, pins, nets, and net fanout)
  if (
    program.format === "def" ||
    program.components.length > 0 ||
    program.designPins.length > 0 ||
    program.nets.length > 0
  ) {
    const compCount = program.components.length;
    const pinCount = program.designPins.length;
    const netCount = program.nets.length;

    addVar("COMPONENT_COUNT", VarType.Integer, Variability.Parameter, Causality.Local, compCount);
    addVar("DESIGN_PIN_COUNT", VarType.Integer, Variability.Parameter, Causality.Local, pinCount);
    const netCountIdx = addVar("NET_COUNT", VarType.Integer, Variability.Parameter, Causality.Local, netCount);

    let totalConnections = 0;
    for (const net of program.nets) {
      totalConnections += net.connections.length;
    }
    const totalConnIdx = addVar(
      "TOTAL_NET_PIN_CONNECTIONS",
      VarType.Integer,
      Variability.Discrete,
      Causality.Local,
      totalConnections,
    );

    if (netCount > 0) {
      const avgFanoutIdx = addVar(
        "AVG_NET_FANOUT",
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        totalConnections / netCount,
      );
      builder.addEquation(
        EqKind.Simple,
        builder.addName(avgFanoutIdx),
        builder.addBinaryExpr(BinOp.Div, builder.addName(totalConnIdx), builder.addName(netCountIdx)),
      );
      equationCount++;
    }
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
