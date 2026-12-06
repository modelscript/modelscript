// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Legacy ASCII VTK Meshes & Fields (`@modelscript/vtk`).
 *
 * Lowers mesh topology counts, structured grid dimensions, spatial bounds, and
 * scalar/vector field summary statistics into `@modelscript/runtime`'s `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseVtk } from "../parser/index.js";
import type { VtkProgram } from "../types.js";

export interface VtkDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `f_${cleaned}`;
}

function computeStats(values: number[]): { min: number; max: number; mean: number } {
  if (values.length === 0) {
    return { min: 0.0, max: 0.0, mean: 0.0 };
  }
  let min = values[0]!;
  let max = values[0]!;
  let sum = 0.0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return { min, max, mean: sum / values.length };
}

/**
 * Lowers a parsed {@link VtkProgram} (or raw VTK source text) into an `IDaeBuilder` arena.
 */
export function lowerVtkToDae(programOrText: VtkProgram | string, dae?: IDaeBuilder): VtkDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseVtk(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function addParam(name: string, varType: VarType, value: number): number {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;
    const idx = builder.addVariable(name, varType, Variability.Parameter, Causality.Local, value);
    variableMap.set(name, idx);
    parameterIndices.push(idx);
    return idx;
  }

  function addState(name: string, start: number): number {
    const idx = builder.addVariable(name, VarType.Real, Variability.Continuous, Causality.Local, start);
    variableMap.set(name, idx);
    stateVarIndices.push(idx);
    return idx;
  }

  function addOutput(name: string, start: number): number {
    const idx = builder.addVariable(name, VarType.Real, Variability.Continuous, Causality.Output, start);
    variableMap.set(name, idx);
    return idx;
  }

  // Core mesh topology parameters
  const pPointCount = addParam("point_count", VarType.Integer, program.pointCount);
  const pCellCount = addParam("cell_count", VarType.Integer, program.cellCount);
  addParam("is_ascii", VarType.Boolean, program.format === "ASCII" ? 1 : 0);

  if (program.dimensions) {
    addParam("dim_x", VarType.Integer, program.dimensions[0]);
    addParam("dim_y", VarType.Integer, program.dimensions[1]);
    addParam("dim_z", VarType.Integer, program.dimensions[2]);
  }

  // Spatial bounding box parameters
  if (program.points.length > 0) {
    let minX = program.points[0]!.x;
    let maxX = minX;
    let minY = program.points[0]!.y;
    let maxY = minY;
    let minZ = program.points[0]!.z;
    let maxZ = minZ;
    for (const pt of program.points) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
      if (pt.z < minZ) minZ = pt.z;
      if (pt.z > maxZ) maxZ = pt.z;
    }
    addParam("bounds_min_x", VarType.Real, minX);
    addParam("bounds_max_x", VarType.Real, maxX);
    addParam("bounds_min_y", VarType.Real, minY);
    addParam("bounds_max_y", VarType.Real, maxY);
    addParam("bounds_min_z", VarType.Real, minZ);
    addParam("bounds_max_z", VarType.Real, maxZ);
  } else if (program.dimensions && program.origin && program.spacing) {
    const [nx, ny, nz] = program.dimensions;
    const [ox, oy, oz] = program.origin;
    const [sx, sy, sz] = program.spacing;
    addParam("bounds_min_x", VarType.Real, ox);
    addParam("bounds_max_x", VarType.Real, ox + Math.max(0, nx - 1) * sx);
    addParam("bounds_min_y", VarType.Real, oy);
    addParam("bounds_max_y", VarType.Real, oy + Math.max(0, ny - 1) * sy);
    addParam("bounds_min_z", VarType.Real, oz);
    addParam("bounds_max_z", VarType.Real, oz + Math.max(0, nz - 1) * sz);
  }

  // Algebraic summary equation: total_entities = point_count + cell_count
  const totalEntitiesVar = addOutput("total_entities", program.pointCount + program.cellCount);
  builder.addEquation(
    EqKind.Simple,
    builder.addName(totalEntitiesVar),
    builder.addBinaryExpr(BinOp.Add, builder.addName(pPointCount), builder.addName(pCellCount)),
  );
  equationCount++;

  // Scalar field summary parameters, continuous relaxation state, and range equation
  for (const scalar of program.scalars) {
    const base = sanitizeIdent(scalar.name);
    const stats = computeStats(scalar.values);

    addParam(`${base}_count`, VarType.Integer, scalar.values.length);
    const pMin = addParam(`${base}_min`, VarType.Real, stats.min);
    const pMax = addParam(`${base}_max`, VarType.Real, stats.max);
    const pMean = addParam(`${base}_mean`, VarType.Real, stats.mean);

    const stateVar = addState(`${base}_mean_state`, stats.mean);
    builder.addEquation(
      EqKind.Simple,
      builder.addDer(stateVar),
      builder.addBinaryExpr(BinOp.Sub, builder.addName(pMean), builder.addName(stateVar)),
    );
    equationCount++;

    const rangeVar = addOutput(`${base}_range`, stats.max - stats.min);
    builder.addEquation(
      EqKind.Simple,
      builder.addName(rangeVar),
      builder.addBinaryExpr(BinOp.Sub, builder.addName(pMax), builder.addName(pMin)),
    );
    equationCount++;
  }

  // Vector field summary parameters
  for (const vec of program.vectors) {
    const base = sanitizeIdent(vec.name);
    const mags = vec.values.map(([vx, vy, vz]) => Math.hypot(vx, vy, vz));
    const stats = computeStats(mags);
    addParam(`${base}_count`, VarType.Integer, vec.values.length);
    addParam(`${base}_mag_min`, VarType.Real, stats.min);
    addParam(`${base}_mag_max`, VarType.Real, stats.max);
    addParam(`${base}_mag_mean`, VarType.Real, stats.mean);
  }

  // Ensure at least one continuous state equation even on geometry-only meshes
  if (stateVarIndices.length === 0) {
    const stateVar = addState("mesh_point_state", program.pointCount);
    builder.addEquation(
      EqKind.Simple,
      builder.addDer(stateVar),
      builder.addBinaryExpr(BinOp.Sub, builder.addRealLiteral(program.pointCount), builder.addName(stateVar)),
    );
    equationCount++;
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
