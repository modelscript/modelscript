// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for SCPI / IEEE-488.2 GPIB Instrument Sequences.
 *
 * Lowers instrument setpoints, voltage/current/frequency/timebase limits,
 * command counts, and first-order settling dynamics into `@modelscript/runtime`'s
 * `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseScpi } from "../parser/index.js";
import type { ScpiProgram } from "../types.js";

export interface ScpiDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

/**
 * Lowers a parsed `ScpiProgram` (or raw SCPI text) into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerScpiToDae(programOrText: ScpiProgram | string, dae?: IDaeBuilder): ScpiDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseScpi(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function allocUniqueName(baseName: string): string {
    if (!variableMap.has(baseName) && builder.lookupVariable(baseName) === -1) {
      return baseName;
    }
    let suffix = 2;
    while (variableMap.has(`${baseName}_${suffix}`) || builder.lookupVariable(`${baseName}_${suffix}`) !== -1) {
      suffix++;
    }
    return `${baseName}_${suffix}`;
  }

  function addParam(name: string, varType: VarType, value: number, causality: Causality = Causality.Local): number {
    const unique = allocUniqueName(name);
    const idx = builder.addVariable(unique, varType, Variability.Parameter, causality, value);
    variableMap.set(unique, idx);
    parameterIndices.push(idx);
    return idx;
  }

  function addStateOrLocal(
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number = 0.0,
  ): number {
    const unique = allocUniqueName(name);
    const idx = builder.addVariable(unique, varType, variability, causality, startVal);
    variableMap.set(unique, idx);
    return idx;
  }

  // 1. Command & sequence metadata parameters
  addParam("command_count", VarType.Integer, program.commands.length);
  addParam("setpoint_count", VarType.Integer, program.setpoints.length);
  addParam("measurement_count", VarType.Integer, program.measurements.length);

  const hasReset = program.commands.some((c) => c.canonicalHeader === "*RST");
  addStateOrLocal("instrument_reset", VarType.Boolean, Variability.Discrete, Causality.Local, hasReset ? 1 : 0);

  // 2. Lower numeric setpoints into Parameter inputs and active algebraic equations
  for (const sp of program.setpoints) {
    if (sp.value === undefined) continue;
    const paramIdx = addParam(sp.parameterName, VarType.Real, sp.value, Causality.Input);
    const activeIdx = addStateOrLocal(
      `active_${sp.parameterName}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      sp.value,
    );
    builder.addEquation(EqKind.Simple, builder.addName(activeIdx), builder.addName(paramIdx));
    equationCount++;
  }

  // 3. Domain physical equations & settling dynamics
  const sourceVoltIdx = variableMap.get("source_voltage");
  const currentLimitIdx = variableMap.get("source_current_limit");
  const timebaseScaleIdx = variableMap.get("timebase_scale");
  const triggerLevelIdx = variableMap.get("trigger_edge_level") ?? variableMap.get("trigger_level");

  let primarySignalIdx: number | undefined;

  if (sourceVoltIdx !== undefined) {
    const tauIdx = addParam("tau_settling", VarType.Real, 0.001, Causality.Local);
    const vOutIdx = addStateOrLocal("v_output", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    stateVarIndices.push(vOutIdx);

    const diffExpr = builder.addBinaryExpr(BinOp.Sub, builder.addName(sourceVoltIdx), builder.addName(vOutIdx));
    const rhsExpr = builder.addBinaryExpr(BinOp.Div, diffExpr, builder.addName(tauIdx));
    builder.addEquation(EqKind.Simple, builder.addDer(vOutIdx), rhsExpr);
    equationCount++;
    primarySignalIdx = vOutIdx;
  }

  if (sourceVoltIdx !== undefined && currentLimitIdx !== undefined) {
    const pLimitIdx = addStateOrLocal("p_limit", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    const prodExpr = builder.addBinaryExpr(BinOp.Mul, builder.addName(sourceVoltIdx), builder.addName(currentLimitIdx));
    builder.addEquation(EqKind.Simple, builder.addName(pLimitIdx), prodExpr);
    equationCount++;
  }

  if (timebaseScaleIdx !== undefined) {
    const winIdx = addStateOrLocal("capture_window_s", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    const winExpr = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(10.0), builder.addName(timebaseScaleIdx));
    builder.addEquation(EqKind.Simple, builder.addName(winIdx), winExpr);
    equationCount++;
  }

  if (triggerLevelIdx !== undefined) {
    const tauTrigIdx = addParam("tau_trigger", VarType.Real, 0.001, Causality.Local);
    const vProbeIdx = addStateOrLocal("v_probe", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    stateVarIndices.push(vProbeIdx);

    const diffExpr = builder.addBinaryExpr(BinOp.Sub, builder.addName(triggerLevelIdx), builder.addName(vProbeIdx));
    const rhsExpr = builder.addBinaryExpr(BinOp.Div, diffExpr, builder.addName(tauTrigIdx));
    builder.addEquation(EqKind.Simple, builder.addDer(vProbeIdx), rhsExpr);
    equationCount++;
    if (primarySignalIdx === undefined) {
      primarySignalIdx = vProbeIdx;
    }
  }

  // 4. Lower measurements as observable output equations
  for (const meas of program.measurements) {
    const measVarIdx = addStateOrLocal(
      `meas_${meas.quantity.toLowerCase()}`,
      VarType.Real,
      Variability.Continuous,
      Causality.Output,
      0.0,
    );
    const rhs = primarySignalIdx !== undefined ? builder.addName(primarySignalIdx) : builder.addRealLiteral(0.0);
    builder.addEquation(EqKind.Simple, builder.addName(measVarIdx), rhs);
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
