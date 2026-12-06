// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for NASA PDS3 ODL Labels.
 *
 * Lowers scalar numeric metadata, physical instrument/geometry parameters,
 * boolean flags, numeric sequence items, derived image pixel counts, and
 * differential `<VAR>_RATE` telemetry pairs into `@modelscript/runtime`'s `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parsePds3 } from "../parser/index.js";
import type { Pds3Attribute, Pds3Program } from "../types.js";

export interface Pds3DaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function isBooleanIdent(raw: string): boolean | null {
  const upper = raw.toUpperCase();
  if (upper === "TRUE") return true;
  if (upper === "FALSE") return false;
  return null;
}

/**
 * Lowers a parsed `Pds3Program` (or raw PDS3 ODL source string) into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerPds3ToDae(programOrText: Pds3Program | string, dae?: IDaeBuilder): Pds3DaeLoweringResult {
  const program = typeof programOrText === "string" ? parsePds3(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  // Map scalar numeric attributes by qualified path for differential <BASE> / <BASE>_RATE detection
  const numericByPath = new Map<string, Pds3Attribute>();
  for (const attr of program.allAttributes) {
    if (!attr.isPointer && attr.value.kind === "number" && !numericByPath.has(attr.path)) {
      numericByPath.set(attr.path, attr);
    }
  }

  const differentialBases = new Set<string>();
  for (const path of numericByPath.keys()) {
    if (path.endsWith("_RATE")) {
      const basePath = path.slice(0, -5);
      if (basePath.length > 0 && numericByPath.has(basePath)) {
        differentialBases.add(basePath);
      }
    }
  }

  function registerVar(
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): number {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;

    const lookupIdx = builder.lookupVariable(name);
    if (lookupIdx !== -1) {
      variableMap.set(name, lookupIdx);
      return lookupIdx;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    return idx;
  }

  // 1. Lower scalar numeric, boolean, and numeric-sequence attributes
  for (const attr of program.allAttributes) {
    if (attr.isPointer) continue;

    if (attr.value.kind === "number") {
      if (variableMap.has(attr.path)) continue;

      const varType = attr.value.isInteger ? VarType.Integer : VarType.Real;
      const isState = differentialBases.has(attr.path);
      const variability = isState ? Variability.Continuous : Variability.Parameter;
      const causality = isState ? Causality.Local : Causality.Input;

      const varId = registerVar(attr.path, varType, variability, causality, attr.value.value);

      if (isState) {
        stateVarIndices.push(varId);
      } else {
        parameterIndices.push(varId);
        const lhs = builder.addName(varId);
        const rhs = attr.value.isInteger
          ? builder.addIntLiteral(Math.trunc(attr.value.value))
          : builder.addRealLiteral(attr.value.value);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
      }
      continue;
    }

    if (attr.value.kind === "identifier") {
      const boolVal = isBooleanIdent(attr.value.value);
      if (boolVal !== null && !variableMap.has(attr.path)) {
        const varId = registerVar(attr.path, VarType.Boolean, Variability.Discrete, Causality.Local, boolVal ? 1 : 0);
        const lhs = builder.addName(varId);
        const rhs = builder.addBoolLiteral(boolVal);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
      }
      continue;
    }

    if (attr.value.kind === "sequence") {
      let elemIdx = 1;
      for (const item of attr.value.items) {
        if (item.kind === "number") {
          const elemName = `${attr.path}[${elemIdx}]`;
          if (!variableMap.has(elemName)) {
            const varType = item.isInteger ? VarType.Integer : VarType.Real;
            const varId = registerVar(elemName, varType, Variability.Parameter, Causality.Input, item.value);
            parameterIndices.push(varId);
            const lhs = builder.addName(varId);
            const rhs = item.isInteger
              ? builder.addIntLiteral(Math.trunc(item.value))
              : builder.addRealLiteral(item.value);
            builder.addEquation(EqKind.Simple, lhs, rhs);
            equationCount++;
          }
        }
        elemIdx++;
      }
    }
  }

  // 2. Emit differential equations der(<BASE>) = <BASE>_RATE for paired rate telemetry
  for (const basePath of differentialBases) {
    const baseVarId = variableMap.get(basePath);
    const rateVarId = variableMap.get(`${basePath}_RATE`);
    if (baseVarId !== undefined && rateVarId !== undefined) {
      const derLhs = builder.addDer(baseVarId);
      const rateRhs = builder.addName(rateVarId);
      builder.addEquation(EqKind.Simple, derLhs, rateRhs);
      equationCount++;
    }
  }

  // 3. Emit derived pixel count equation for PDS3 IMAGE blocks (LINES * LINE_SAMPLES)
  for (const block of program.allBlocks) {
    if (block.kind === "object" && block.name.toUpperCase() === "IMAGE") {
      const linesVarId = variableMap.get(`${block.path}.LINES`);
      const samplesVarId = variableMap.get(`${block.path}.LINE_SAMPLES`);
      const totalName = `${block.path}.TOTAL_PIXELS`;
      if (linesVarId !== undefined && samplesVarId !== undefined && !variableMap.has(totalName)) {
        const linesAttr = numericByPath.get(`${block.path}.LINES`);
        const samplesAttr = numericByPath.get(`${block.path}.LINE_SAMPLES`);
        const startTotal =
          (linesAttr?.value.kind === "number" ? linesAttr.value.value : 0) *
          (samplesAttr?.value.kind === "number" ? samplesAttr.value.value : 0);
        const totalVarId = registerVar(totalName, VarType.Integer, Variability.Discrete, Causality.Output, startTotal);
        const lhs = builder.addName(totalVarId);
        const rhs = builder.addBinaryExpr(BinOp.Mul, builder.addName(linesVarId), builder.addName(samplesVarId));
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
      }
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
