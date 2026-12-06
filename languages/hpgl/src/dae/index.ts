// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for HP-GL / HP-GL/2 Vector Plotter Streams.
 *
 * Lowers plotter pen travel kinematics, command count, coordinate bounding extents,
 * scaling parameters, and continuous travel-progress dynamics into
 * `@modelscript/runtime`'s `DAEBuilder` arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseHpgl } from "../parser/index.js";
import type { HpglProgram } from "../types.js";

export interface HpglDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

const DEFAULT_PLOTTER_VELOCITY = 38.1;
const PLOTTER_UNITS_PER_MM = 40.0;

/**
 * Lowers an HP-GL / HP-GL/2 program or source string directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerHpglToDae(programOrText: HpglProgram | string, dae?: IDaeBuilder): HpglDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseHpgl(programOrText) : programOrText;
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
    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }
    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    return idx;
  }

  const { stats } = program;
  const { bounds } = stats;
  const xMinVal = bounds.hasGeometry ? bounds.minX : 0.0;
  const xMaxVal = bounds.hasGeometry ? bounds.maxX : 0.0;
  const yMinVal = bounds.hasGeometry ? bounds.minY : 0.0;
  const yMaxVal = bounds.hasGeometry ? bounds.maxY : 0.0;
  const xExtentVal = xMaxVal - xMinVal;
  const yExtentVal = yMaxVal - yMinVal;
  const velocityVal = program.velocity ?? DEFAULT_PLOTTER_VELOCITY;

  // Parameters describing parsed geometry, command counts, and machine settings
  addVar("command_count", VarType.Integer, Variability.Parameter, Causality.Local, stats.commandCount);
  const penUpDistId = addVar(
    "pen_up_distance",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    stats.penUpDistance,
  );
  const penDownDistId = addVar(
    "pen_down_distance",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    stats.penDownDistance,
  );
  const penVelocityId = addVar("pen_velocity", VarType.Real, Variability.Parameter, Causality.Input, velocityVal);
  const xMinId = addVar("x_min", VarType.Real, Variability.Parameter, Causality.Local, xMinVal);
  const xMaxId = addVar("x_max", VarType.Real, Variability.Parameter, Causality.Local, xMaxVal);
  const yMinId = addVar("y_min", VarType.Real, Variability.Parameter, Causality.Local, yMinVal);
  const yMaxId = addVar("y_max", VarType.Real, Variability.Parameter, Causality.Local, yMaxVal);
  addVar("plotter_units_per_mm", VarType.Real, Variability.Parameter, Causality.Local, PLOTTER_UNITS_PER_MM);

  if (program.scaling) {
    addVar("sc_xmin", VarType.Real, Variability.Parameter, Causality.Local, program.scaling.xmin);
    addVar("sc_xmax", VarType.Real, Variability.Parameter, Causality.Local, program.scaling.xmax);
    addVar("sc_ymin", VarType.Real, Variability.Parameter, Causality.Local, program.scaling.ymin);
    addVar("sc_ymax", VarType.Real, Variability.Parameter, Causality.Local, program.scaling.ymax);
  }

  // Discrete summary variables
  addVar("pen_active", VarType.Boolean, Variability.Discrete, Causality.Local, program.pens.some((p) => p > 0) ? 1 : 0);
  addVar("active_pen_count", VarType.Integer, Variability.Discrete, Causality.Local, program.pens.length);

  // Continuous kinematic state & algebraic output variables
  const penTravelId = addVar("pen_travel", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  stateVarIndices.push(penTravelId);

  const penSpeedId = addVar("pen_speed", VarType.Real, Variability.Continuous, Causality.Local, velocityVal);
  const totalTravelId = addVar(
    "total_travel_distance",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    stats.totalTravelDistance,
  );
  const xExtentId = addVar("x_extent", VarType.Real, Variability.Continuous, Causality.Output, xExtentVal);
  const yExtentId = addVar("y_extent", VarType.Real, Variability.Continuous, Causality.Output, yExtentVal);
  const boundingAreaId = addVar(
    "bounding_area",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    xExtentVal * yExtentVal,
  );
  const dutyCycleVal = stats.totalTravelDistance > 0 ? stats.penDownDistance / stats.totalTravelDistance : 0.0;
  const penDutyCycleId = addVar("pen_duty_cycle", VarType.Real, Variability.Continuous, Causality.Output, dutyCycleVal);

  // 1. Differential equation: der(pen_travel) = pen_speed
  builder.addEquation(EqKind.Simple, builder.addDer(penTravelId), builder.addName(penSpeedId));
  equationCount++;

  // 2. Pen speed algebraic link: pen_speed = pen_velocity
  builder.addEquation(EqKind.Simple, builder.addName(penSpeedId), builder.addName(penVelocityId));
  equationCount++;

  // 3. Total pen travel distance: total_travel_distance = pen_up_distance + pen_down_distance
  builder.addEquation(
    EqKind.Simple,
    builder.addName(totalTravelId),
    builder.addBinaryExpr(BinOp.Add, builder.addName(penUpDistId), builder.addName(penDownDistId)),
  );
  equationCount++;

  // 4. X coordinate extent: x_extent = x_max - x_min
  builder.addEquation(
    EqKind.Simple,
    builder.addName(xExtentId),
    builder.addBinaryExpr(BinOp.Sub, builder.addName(xMaxId), builder.addName(xMinId)),
  );
  equationCount++;

  // 5. Y coordinate extent: y_extent = y_max - y_min
  builder.addEquation(
    EqKind.Simple,
    builder.addName(yExtentId),
    builder.addBinaryExpr(BinOp.Sub, builder.addName(yMaxId), builder.addName(yMinId)),
  );
  equationCount++;

  // 6. Coordinate bounding area: bounding_area = x_extent * y_extent
  builder.addEquation(
    EqKind.Simple,
    builder.addName(boundingAreaId),
    builder.addBinaryExpr(BinOp.Mul, builder.addName(xExtentId), builder.addName(yExtentId)),
  );
  equationCount++;

  // 7. Pen duty cycle: pen_duty_cycle = pen_down_distance / total_travel_distance (or 0.0)
  const dutyRhs =
    stats.totalTravelDistance > 0
      ? builder.addBinaryExpr(BinOp.Div, builder.addName(penDownDistId), builder.addName(totalTravelId))
      : builder.addRealLiteral(0.0);
  builder.addEquation(EqKind.Simple, builder.addName(penDutyCycleId), dutyRhs);
  equationCount++;

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
