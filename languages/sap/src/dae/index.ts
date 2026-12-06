// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for UC Berkeley SAP IV / SAP2000 Structural FEA Models.
 *
 * Lowers material elastic stiffness `E`, Poisson's ratio `U12`, joint count,
 * frame element count, element axial stiffnesses, and a coupled structural
 * dynamic equilibrium ODE directly into `@modelscript/runtime`'s `DAEBuilder`
 * linear memory arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseSap } from "../parser/index.js";
import type { SapJoint, SapProgram } from "../types.js";

export interface SapDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

const DEFAULT_ELASTIC_MODULUS = 2.0e8; // kN/m^2 (200 GPa steel)
const DEFAULT_POISSON_RATIO = 0.3;
const DEFAULT_SECTION_AREA = 0.01; // m^2
const DEFAULT_FRAME_LENGTH = 1.0; // m

function sanitizeIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "ITEM";
}

/**
 * Lowers a parsed {@link SapProgram} or SAP source string directly into
 * `@modelscript/runtime`'s `IDaeBuilder` linear memory arena.
 */
export function lowerSapToDae(programOrText: SapProgram | string, dae?: IDaeBuilder): SapDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseSap(programOrText) : programOrText;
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
    const lookedUp = builder.lookupVariable(name);
    if (lookedUp !== -1) {
      variableMap.set(name, lookedUp);
      return lookedUp;
    }
    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    return idx;
  };

  // 1. Structural model cardinalities (joint count, frame element count, material count)
  addVar("joint_count", VarType.Integer, Variability.Parameter, Causality.Local, program.joints.length);
  addVar("frame_count", VarType.Integer, Variability.Parameter, Causality.Local, program.frames.length);
  addVar("material_count", VarType.Integer, Variability.Parameter, Causality.Local, program.materials.length);

  const hasRestraints = program.joints.some((j) => j.restraints !== undefined);
  addVar("is_constrained", VarType.Boolean, Variability.Discrete, Causality.Local, hasRestraints ? 1 : 0);

  // 2. Material stiffness parameters (primary E plus per-material E, NU, and shear modulus G)
  const primaryMat = program.materials[0];
  const primaryEVal =
    primaryMat && primaryMat.e1 > 0 && Number.isFinite(primaryMat.e1) ? primaryMat.e1 : DEFAULT_ELASTIC_MODULUS;
  const eVarIdx = addVar("E", VarType.Real, Variability.Parameter, Causality.Local, primaryEVal);

  for (const mat of program.materials) {
    const tag = sanitizeIdentifier(mat.name).toUpperCase();
    const eVal = mat.e1 > 0 && Number.isFinite(mat.e1) ? mat.e1 : DEFAULT_ELASTIC_MODULUS;
    const nuVal = mat.u12 !== undefined && Number.isFinite(mat.u12) ? mat.u12 : DEFAULT_POISSON_RATIO;
    const gVal =
      mat.g12 !== undefined && mat.g12 > 0 && Number.isFinite(mat.g12) ? mat.g12 : eVal / (2.0 * (1.0 + nuVal));

    const matEIdx = addVar(`MAT_${tag}_E`, VarType.Real, Variability.Parameter, Causality.Local, eVal);
    const matNuIdx = addVar(`MAT_${tag}_NU`, VarType.Real, Variability.Parameter, Causality.Local, nuVal);
    const matGIdx = addVar(`MAT_${tag}_G`, VarType.Real, Variability.Continuous, Causality.Output, gVal);

    // Shear modulus constitutive relation: G = E / (2 * (1 + nu))
    const onePlusNu = builder.addBinaryExpr(BinOp.Add, builder.addRealLiteral(1.0), builder.addName(matNuIdx));
    const denom = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(2.0), onePlusNu);
    const gExpr = builder.addBinaryExpr(BinOp.Div, builder.addName(matEIdx), denom);
    builder.addEquation(EqKind.Simple, builder.addName(matGIdx), gExpr);
    equationCount++;
  }

  // 3. Joint coordinate lookup and per-frame axial stiffness equations
  const jointById = new Map<string, SapJoint>();
  for (const j of program.joints) {
    if (!jointById.has(j.id)) {
      jointById.set(j.id, j);
    }
  }

  const frameStiffnessExprs: number[] = [];
  let totalStiffnessNumeric = 0.0;

  for (const frame of program.frames) {
    const tag = sanitizeIdentifier(frame.id).toUpperCase();
    const jI = jointById.get(frame.jointI);
    const jJ = jointById.get(frame.jointJ);
    let length = DEFAULT_FRAME_LENGTH;
    if (jI && jJ) {
      const dist = Math.hypot(jJ.x - jI.x, jJ.y - jI.y, jJ.z - jI.z);
      if (dist > 0) {
        length = dist;
      }
    }

    const kVal = (primaryEVal * DEFAULT_SECTION_AREA) / length;
    totalStiffnessNumeric += kVal;

    const lIdx = addVar(`FRAME_${tag}_L`, VarType.Real, Variability.Parameter, Causality.Local, length);
    const kIdx = addVar(`FRAME_${tag}_K_AXIAL`, VarType.Real, Variability.Continuous, Causality.Output, kVal);

    // Axial stiffness: K_axial = E * A_default / L
    const eaExpr = builder.addBinaryExpr(
      BinOp.Mul,
      builder.addName(eVarIdx),
      builder.addRealLiteral(DEFAULT_SECTION_AREA),
    );
    const kExpr = builder.addBinaryExpr(BinOp.Div, eaExpr, builder.addName(lIdx));
    builder.addEquation(EqKind.Simple, builder.addName(kIdx), kExpr);
    equationCount++;

    frameStiffnessExprs.push(builder.addName(kIdx));
  }

  if (frameStiffnessExprs.length === 0) {
    totalStiffnessNumeric = primaryEVal * DEFAULT_SECTION_AREA;
  }

  // 4. Equivalent assembled structural stiffness output
  const totalKIdx = addVar(
    "total_stiffness",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    totalStiffnessNumeric,
  );

  if (frameStiffnessExprs.length > 0) {
    let sumExpr = frameStiffnessExprs[0]!;
    for (let i = 1; i < frameStiffnessExprs.length; i++) {
      sumExpr = builder.addBinaryExpr(BinOp.Add, sumExpr, frameStiffnessExprs[i]!);
    }
    builder.addEquation(EqKind.Simple, builder.addName(totalKIdx), sumExpr);
    equationCount++;
  } else {
    const fallbackK = builder.addBinaryExpr(
      BinOp.Mul,
      builder.addName(eVarIdx),
      builder.addRealLiteral(DEFAULT_SECTION_AREA),
    );
    builder.addEquation(EqKind.Simple, builder.addName(totalKIdx), fallbackK);
    equationCount++;
  }

  // 5. Coupled SDOF structural dynamic equilibrium ODE:
  //    der(u_1) = v_1
  //    der(v_1) = (F_applied - C_damp * v_1 - total_stiffness * u_1) / M_eff
  let totalLoadMag = 0;
  for (const load of program.nodalLoads) {
    totalLoadMag += Math.hypot(load.f1, load.f2, load.f3);
  }

  const uVarIdx = addVar("u_1", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const vVarIdx = addVar("v_1", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  stateVarIndices.push(uVarIdx, vVarIdx);

  const fVarIdx = addVar(
    "F_applied",
    VarType.Real,
    Variability.Continuous,
    Causality.Input,
    totalLoadMag > 0 ? totalLoadMag : 10.0,
  );
  const mVarIdx = addVar("M_eff", VarType.Real, Variability.Parameter, Causality.Local, 1000.0);
  const cVarIdx = addVar("C_damp", VarType.Real, Variability.Parameter, Causality.Local, 20.0);

  // der(u_1) = v_1
  builder.addEquation(EqKind.Simple, builder.addDer(uVarIdx), builder.addName(vVarIdx));
  equationCount++;

  // der(v_1) = (F_applied - C_damp * v_1 - total_stiffness * u_1) / M_eff
  const dampForce = builder.addBinaryExpr(BinOp.Mul, builder.addName(cVarIdx), builder.addName(vVarIdx));
  const springForce = builder.addBinaryExpr(BinOp.Mul, builder.addName(totalKIdx), builder.addName(uVarIdx));
  const net1 = builder.addBinaryExpr(BinOp.Sub, builder.addName(fVarIdx), dampForce);
  const net2 = builder.addBinaryExpr(BinOp.Sub, net1, springForce);
  const accel = builder.addBinaryExpr(BinOp.Div, net2, builder.addName(mVarIdx));
  builder.addEquation(EqKind.Simple, builder.addDer(vVarIdx), accel);
  equationCount++;

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
