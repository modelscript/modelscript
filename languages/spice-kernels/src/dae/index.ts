// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for NASA JPL SPICE Text Kernels.
 *
 * Lowers scalar and vector planetary constants (e.g. `BODY399_GM`, `BODY399_RADII`,
 * `BODY399_J2`, `DELTET/DELTA_T_A`) and spacecraft frame definitions into
 * `@modelscript/runtime`'s `DAEBuilder` linear memory arena, synthesizing continuous
 * orbital/rotational equations of motion where planetary gravity constants are declared.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseSpiceKernels } from "../parser/index.js";
import type { SpiceKernelsProgram } from "../types.js";

export interface SpiceKernelsDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeVarName(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `SPK_${cleaned}`;
}

function isIntegerFrameParam(key: string): boolean {
  if (!key.startsWith("FRAME_")) return false;
  if (key.endsWith("_NAME") || key.endsWith("_UNITS") || key.endsWith("_RELATIVE") || key.endsWith("_SPEC")) {
    return false;
  }
  return true;
}

/**
 * Lowers a `SpiceKernelsProgram` or raw SPICE Text Kernel source string into `IDaeBuilder`.
 */
export function lowerSpiceKernelsToDae(
  programOrText: SpiceKernelsProgram | string,
  dae?: IDaeBuilder,
): SpiceKernelsDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseSpiceKernels(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const variableMap = new Map<string, number>();
  let equationCount = 0;

  function getOrAddVar(
    key: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): number {
    const existing = variableMap.get(key);
    if (existing !== undefined) return existing;

    const cleanName = sanitizeVarName(key);
    const lookup = builder.lookupVariable(cleanName);
    if (lookup !== -1) {
      variableMap.set(key, lookup);
      return lookup;
    }

    const idx = builder.addVariable(cleanName, varType, variability, causality, startVal);
    variableMap.set(key, idx);
    if (cleanName !== key && !variableMap.has(cleanName)) {
      variableMap.set(cleanName, idx);
    }
    return idx;
  }

  // 1. Lower all SPICE kernel pool variables as parameters
  for (const variable of program.variables.values()) {
    const vals = variable.values;
    if (vals.length === 0) continue;

    if (vals.length === 1) {
      const first = vals[0]!;
      if (first.kind === "number" && typeof first.value === "number") {
        const useInt = Number.isInteger(first.value) && isIntegerFrameParam(variable.key);
        const varType = useInt ? VarType.Integer : VarType.Real;
        const idx = getOrAddVar(variable.key, varType, Variability.Parameter, Causality.Local, first.value);
        parameterIndices.push(idx);

        const litExpr = useInt ? builder.addIntLiteral(first.value) : builder.addRealLiteral(first.value);
        builder.addEquation(EqKind.Simple, builder.addName(idx), litExpr);
        equationCount++;
      } else {
        const idx = getOrAddVar(variable.key, VarType.String, Variability.Parameter, Causality.Local, 0);
        parameterIndices.push(idx);
      }
      continue;
    }

    // Multi-element vectors: scalarize into 1-based elements KEY_1, KEY_2, ...
    let firstElemIdx: number | undefined;
    for (let i = 0; i < vals.length; i++) {
      const elem = vals[i]!;
      const elemKey = `${variable.key}_${i + 1}`;
      if (elem.kind === "number" && typeof elem.value === "number") {
        const elemIdx = getOrAddVar(elemKey, VarType.Real, Variability.Parameter, Causality.Local, elem.value);
        parameterIndices.push(elemIdx);
        builder.addEquation(EqKind.Simple, builder.addName(elemIdx), builder.addRealLiteral(elem.value));
        equationCount++;
        if (firstElemIdx === undefined) firstElemIdx = elemIdx;
      } else {
        const elemIdx = getOrAddVar(elemKey, VarType.String, Variability.Parameter, Causality.Local, 0);
        parameterIndices.push(elemIdx);
        if (firstElemIdx === undefined) firstElemIdx = elemIdx;
      }
    }
    if (firstElemIdx !== undefined && !variableMap.has(variable.key)) {
      variableMap.set(variable.key, firstElemIdx);
    }
  }

  // 2. Synthesize continuous 2-body orbital & ellipsoid geometry equations for planetary bodies
  for (const variable of program.variables.values()) {
    const gmMatch = /^BODY(-?\d+)_GM$/.exec(variable.key);
    if (!gmMatch || !gmMatch[1]) continue;
    const gmVal = variable.values[0];
    if (!gmVal || gmVal.kind !== "number" || typeof gmVal.value !== "number" || gmVal.value <= 0) continue;

    const bodyId = gmMatch[1];
    const gmVarIdx = variableMap.get(variable.key);
    if (gmVarIdx === undefined) continue;

    let nominalOrbitR = 7000.0;
    const radiiVar = program.variables.get(`BODY${bodyId}_RADII`);
    if (radiiVar && radiiVar.values.length === 3) {
      const r1 = variableMap.get(`BODY${bodyId}_RADII_1`);
      const r2 = variableMap.get(`BODY${bodyId}_RADII_2`);
      const r3 = variableMap.get(`BODY${bodyId}_RADII_3`);
      const v1 = radiiVar.values[0];
      if (
        r1 !== undefined &&
        r2 !== undefined &&
        r3 !== undefined &&
        v1 &&
        v1.kind === "number" &&
        typeof v1.value === "number" &&
        v1.value > 0
      ) {
        nominalOrbitR = v1.value + 400.0;
        const meanR = (Number(v1.value) + Number(radiiVar.values[1]!.value) + Number(radiiVar.values[2]!.value)) / 3.0;
        const meanIdx = getOrAddVar(
          `body${bodyId}_mean_radius`,
          VarType.Real,
          Variability.Continuous,
          Causality.Output,
          meanR,
        );
        const sum12 = builder.addBinaryExpr(BinOp.Add, builder.addName(r1), builder.addName(r2));
        const sum123 = builder.addBinaryExpr(BinOp.Add, sum12, builder.addName(r3));
        const avgExpr = builder.addBinaryExpr(BinOp.Div, sum123, builder.addRealLiteral(3.0));
        builder.addEquation(EqKind.Simple, builder.addName(meanIdx), avgExpr);
        equationCount++;
      }
    }

    const h0 = Math.sqrt(gmVal.value * nominalOrbitR);
    const hIdx = getOrAddVar(`body${bodyId}_h`, VarType.Real, Variability.Parameter, Causality.Input, h0);
    parameterIndices.push(hIdx);

    const rIdx = getOrAddVar(`body${bodyId}_r`, VarType.Real, Variability.Continuous, Causality.Output, nominalOrbitR);
    const vIdx = getOrAddVar(`body${bodyId}_v`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const thetaIdx = getOrAddVar(`body${bodyId}_theta`, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    stateVarIndices.push(rIdx, vIdx, thetaIdx);

    // der(r) = v
    builder.addEquation(EqKind.Simple, builder.addDer(rIdx), builder.addName(vIdx));
    equationCount++;

    // der(v) = h^2 / r^3 - GM / r^2
    const rName1 = builder.addName(rIdx);
    const rName2 = builder.addName(rIdx);
    const rName3 = builder.addName(rIdx);
    const r2 = builder.addBinaryExpr(BinOp.Mul, rName1, rName2);
    const r3 = builder.addBinaryExpr(BinOp.Mul, r2, rName3);
    const h2 = builder.addBinaryExpr(BinOp.Mul, builder.addName(hIdx), builder.addName(hIdx));
    const centrifugal = builder.addBinaryExpr(BinOp.Div, h2, r3);
    const rSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(rIdx), builder.addName(rIdx));
    const gravity = builder.addBinaryExpr(BinOp.Div, builder.addName(gmVarIdx), rSq);
    const accel = builder.addBinaryExpr(BinOp.Sub, centrifugal, gravity);
    builder.addEquation(EqKind.Simple, builder.addDer(vIdx), accel);
    equationCount++;

    // der(theta) = h / r^2
    const rSqTheta = builder.addBinaryExpr(BinOp.Mul, builder.addName(rIdx), builder.addName(rIdx));
    const omega = builder.addBinaryExpr(BinOp.Div, builder.addName(hIdx), rSqTheta);
    builder.addEquation(EqKind.Simple, builder.addDer(thetaIdx), omega);
    equationCount++;
  }

  // 3. Synthesize discrete activation flags & orientation state for SPICE frames
  for (const variable of program.variables.values()) {
    const frameMatch = /^FRAME_(-?\d+)_CLASS$/.exec(variable.key);
    if (!frameMatch || !frameMatch[1]) continue;

    const frameId = frameMatch[1].replace(/-/g, "neg_");
    const activeIdx = getOrAddVar(
      `frame_${frameId}_active`,
      VarType.Boolean,
      Variability.Discrete,
      Causality.Output,
      1,
    );
    builder.addEquation(EqKind.Simple, builder.addName(activeIdx), builder.addBoolLiteral(true));
    equationCount++;

    const angleIdx = getOrAddVar(`frame_${frameId}_angle`, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    stateVarIndices.push(angleIdx);
    builder.addEquation(EqKind.Simple, builder.addDer(angleIdx), builder.addRealLiteral(0.0));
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
