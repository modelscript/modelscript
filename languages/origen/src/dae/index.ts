// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for ORNL ORIGEN / ORIGEN2 (1973, Oak Ridge National Laboratory).
 *
 * Lowers nuclide concentrations `N_i`, decay constants `LAMBDA_i`, irradiation/decay
 * step parameters, and Bateman decay differential equations `der(N_i) = -LAMBDA_i * N_i`
 * directly into `@modelscript/runtime`'s `DAEBuilder` (`IDaeBuilder`) linear memory arena.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  type IDaeBuilder,
  UnaryOp,
  VarType,
  Variability,
} from "@modelscript/runtime";
import { decodeZai, parseOrigen } from "../parser/index.js";
import type { OrigenProgram } from "../types.js";

export interface OrigenDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

/**
 * Lowers a parsed `OrigenProgram` or raw ORIGEN deck string into an `IDaeBuilder` arena.
 */
export function lowerOrigenToDae(programOrText: OrigenProgram | string, dae?: IDaeBuilder): OrigenDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseOrigen(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function getOrAddVar(
    name: string,
    variability: Variability,
    startVal: number,
    causality: Causality = Causality.Local,
    varType: VarType = VarType.Real,
  ): { id: number; created: boolean } {
    const key = name.toUpperCase();
    const mapped = variableMap.get(key);
    if (mapped !== undefined) {
      return { id: mapped, created: false };
    }

    const existing = builder.lookupVariable(key);
    if (existing !== -1) {
      variableMap.set(key, existing);
      return { id: existing, created: false };
    }

    const idx = builder.addVariable(key, varType, variability, causality, startVal);
    variableMap.set(key, idx);
    return { id: idx, created: true };
  }

  // 1. Register IRP and DEC step parameters
  for (let i = 0; i < program.irradiationSteps.length; i++) {
    const irp = program.irradiationSteps[i]!;
    const idx = i + 1;
    const tVar = getOrAddVar(`IRP_TIME_${idx}`, Variability.Parameter, irp.time);
    if (tVar.created) parameterIndices.push(tVar.id);
    const pVar = getOrAddVar(`IRP_POWER_${idx}`, Variability.Parameter, irp.powerOrFlux);
    if (pVar.created) parameterIndices.push(pVar.id);
  }

  for (let i = 0; i < program.decaySteps.length; i++) {
    const dec = program.decaySteps[i]!;
    const idx = i + 1;
    const tVar = getOrAddVar(`DEC_TIME_${idx}`, Variability.Parameter, dec.time);
    if (tVar.created) parameterIndices.push(tVar.id);
  }

  // 2. Register nuclide states N_<ZAI>, decay constants LAMBDA_<ZAI>, and Bateman decay ODEs
  for (const nuc of program.nuclides) {
    const stateRes = getOrAddVar(nuc.symbol, Variability.Continuous, nuc.amount);
    if (!stateRes.created) {
      continue;
    }
    stateVarIndices.push(stateRes.id);

    const decoded = decodeZai(nuc.zai);
    const lambdaName = `LAMBDA_${Math.trunc(nuc.zai)}`;
    const lambdaRes = getOrAddVar(lambdaName, Variability.Parameter, decoded.decayConstant);
    if (lambdaRes.created) {
      parameterIndices.push(lambdaRes.id);
    }

    // der(N_i) = (-lambda_i) * N_i
    const lhs = builder.addDer(stateRes.id);
    const lambdaRef = builder.addName(lambdaRes.id);
    const negLambda = builder.addUnaryExpr(UnaryOp.Negate, lambdaRef);
    const stateRef = builder.addName(stateRes.id);
    const rhs = builder.addBinaryExpr(BinOp.Mul, negLambda, stateRef);
    builder.addEquation(EqKind.Simple, lhs, rhs);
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
