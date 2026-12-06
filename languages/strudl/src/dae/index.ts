// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for MIT ICES STRUDL / GT STRUDL (`@modelscript/strudl`).
 *
 * Lowers Young's modulus `E` and other material constants, joint coordinates,
 * support flags, structural counts (`jointCount`, `memberCount`, `supportCount`),
 * member lengths/axial stiffnesses, and joint displacement equilibrium equations
 * directly into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseStrudl } from "../parser/index.js";
import type { StrudlJoint, StrudlProgram } from "../types.js";

export interface StrudlDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Lowers a parsed `StrudlProgram` or raw STRUDL source text into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerStrudlToDae(
  programOrText: StrudlProgram | string,
  dae?: IDaeBuilder | undefined,
): StrudlDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseStrudl(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function addParam(
    name: string,
    startVal: number,
    varType: VarType = VarType.Real,
    causality: Causality = Causality.Input,
  ): number {
    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }
    const idx = builder.addVariable(name, varType, Variability.Parameter, causality, startVal);
    variableMap.set(name, idx);
    parameterIndices.push(idx);
    return idx;
  }

  function addState(
    name: string,
    startVal: number,
    isDifferentialState: boolean,
    causality: Causality = Causality.Output,
  ): number {
    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }
    const idx = builder.addVariable(name, VarType.Real, Variability.Continuous, causality, startVal);
    variableMap.set(name, idx);
    if (isDifferentialState) {
      stateVarIndices.push(idx);
    }
    return idx;
  }

  // 1. Material constants (always lower Young's modulus E)
  const eConstant = program.constants.find((c) => c.name === "E");
  const eValue = eConstant ? eConstant.value : 29000.0;
  const eVarId = addParam("E", eValue, VarType.Real, Causality.Input);

  for (const constant of program.constants) {
    if (constant.name === "E") continue;
    addParam(sanitizeId(constant.name), constant.value, VarType.Real, Causality.Input);
  }

  // 2. Structural model summary counts
  const supportCount = program.joints.filter((j) => j.isSupport).length;
  addParam("jointCount", program.joints.length, VarType.Integer, Causality.Local);
  addParam("memberCount", program.members.length, VarType.Integer, Causality.Local);
  addParam("supportCount", supportCount, VarType.Integer, Causality.Local);
  addParam("loadingCount", program.loadings.length, VarType.Integer, Causality.Local);

  // 3. Joint coordinates and support flags
  const jointById = new Map<string, StrudlJoint>();
  const jointCoordVars = new Map<string, { xId: number; yId: number; zId: number }>();

  for (const joint of program.joints) {
    jointById.set(joint.id, joint);
    const jKey = sanitizeId(joint.id);
    const xId = addParam(`joint_${jKey}_x`, joint.x, VarType.Real, Causality.Input);
    const yId = addParam(`joint_${jKey}_y`, joint.y, VarType.Real, Causality.Input);
    const zId = addParam(`joint_${jKey}_z`, joint.z, VarType.Real, Causality.Input);
    addParam(`joint_${jKey}_support`, joint.isSupport ? 1 : 0, VarType.Boolean, Causality.Local);
    jointCoordVars.set(joint.id, { xId, yId, zId });
  }

  // 4. Member lengths and axial stiffness equations
  for (const member of program.members) {
    const j1 = jointById.get(member.startJoint);
    const j2 = jointById.get(member.endJoint);
    const c1 = jointCoordVars.get(member.startJoint);
    const c2 = jointCoordVars.get(member.endJoint);
    if (!j1 || !j2 || !c1 || !c2) continue;

    const dxVal = j2.x - j1.x;
    const dyVal = j2.y - j1.y;
    const dzVal = j2.z - j1.z;
    const lengthVal = Math.max(1e-9, Math.sqrt(dxVal * dxVal + dyVal * dyVal + dzVal * dzVal));
    const stiffnessVal = eValue / lengthVal;

    const mKey = sanitizeId(member.id);
    const lengthVarId = addState(`member_${mKey}_L`, lengthVal, false, Causality.Output);
    const stiffVarId = addState(`member_${mKey}_k`, stiffnessVal, false, Causality.Output);

    // member_m_L = ((x2 - x1)^2 + (y2 - y1)^2 + (z2 - z1)^2)^0.5
    const dx = builder.addBinaryExpr(BinOp.Sub, builder.addName(c2.xId), builder.addName(c1.xId));
    const dy = builder.addBinaryExpr(BinOp.Sub, builder.addName(c2.yId), builder.addName(c1.yId));
    const dz = builder.addBinaryExpr(BinOp.Sub, builder.addName(c2.zId), builder.addName(c1.zId));
    const dx2 = builder.addBinaryExpr(
      BinOp.Mul,
      dx,
      builder.addBinaryExpr(BinOp.Sub, builder.addName(c2.xId), builder.addName(c1.xId)),
    );
    const dy2 = builder.addBinaryExpr(
      BinOp.Mul,
      dy,
      builder.addBinaryExpr(BinOp.Sub, builder.addName(c2.yId), builder.addName(c1.yId)),
    );
    const dz2 = builder.addBinaryExpr(
      BinOp.Mul,
      dz,
      builder.addBinaryExpr(BinOp.Sub, builder.addName(c2.zId), builder.addName(c1.zId)),
    );
    const sumSq = builder.addBinaryExpr(BinOp.Add, builder.addBinaryExpr(BinOp.Add, dx2, dy2), dz2);
    const lenExpr = builder.addBinaryExpr(BinOp.Pow, sumSq, builder.addRealLiteral(0.5));
    builder.addEquation(EqKind.Simple, builder.addName(lengthVarId), lenExpr);
    equationCount++;

    // member_m_k = E / member_m_L
    const stiffExpr = builder.addBinaryExpr(BinOp.Div, builder.addName(eVarId), builder.addName(lengthVarId));
    builder.addEquation(EqKind.Simple, builder.addName(stiffVarId), stiffExpr);
    equationCount++;
  }

  // 5. Joint load aggregation and DOF state equations
  const jointForceX = new Map<string, number>();
  const jointForceY = new Map<string, number>();
  for (const loading of program.loadings) {
    for (const jl of loading.jointLoads) {
      if (jl.kind !== "FORCE") continue;
      if (jl.axis === "X") {
        jointForceX.set(jl.jointId, (jointForceX.get(jl.jointId) ?? 0.0) + jl.value);
      } else if (jl.axis === "Y") {
        jointForceY.set(jl.jointId, (jointForceY.get(jl.jointId) ?? 0.0) + jl.value);
      }
    }
  }

  for (const joint of program.joints) {
    const jKey = sanitizeId(joint.id);
    if (joint.isSupport) {
      const uxId = addState(`u_${jKey}_x`, 0.0, false, Causality.Output);
      const uyId = addState(`u_${jKey}_y`, 0.0, false, Causality.Output);
      builder.addEquation(EqKind.Simple, builder.addName(uxId), builder.addRealLiteral(0.0));
      equationCount++;
      builder.addEquation(EqKind.Simple, builder.addName(uyId), builder.addRealLiteral(0.0));
      equationCount++;
    } else {
      const fx = jointForceX.get(joint.id) ?? 0.0;
      const fy = jointForceY.get(joint.id) ?? 0.0;
      const fxParam = addParam(`F_${jKey}_x`, fx, VarType.Real, Causality.Input);
      const fyParam = addParam(`F_${jKey}_y`, fy, VarType.Real, Causality.Input);

      const uxId = addState(`u_${jKey}_x`, 0.0, true, Causality.Output);
      const uyId = addState(`u_${jKey}_y`, 0.0, true, Causality.Output);

      // Pseudo-transient stiffness relaxation: der(u_j_x) = F_j_x - E * u_j_x
      const restoreX = builder.addBinaryExpr(BinOp.Mul, builder.addName(eVarId), builder.addName(uxId));
      const rhsX = builder.addBinaryExpr(BinOp.Sub, builder.addName(fxParam), restoreX);
      builder.addEquation(EqKind.Simple, builder.addDer(uxId), rhsX);
      equationCount++;

      const restoreY = builder.addBinaryExpr(BinOp.Mul, builder.addName(eVarId), builder.addName(uyId));
      const rhsY = builder.addBinaryExpr(BinOp.Sub, builder.addName(fyParam), restoreY);
      builder.addEquation(EqKind.Simple, builder.addDer(uyId), rhsY);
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
