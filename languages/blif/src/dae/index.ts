// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Berkeley BLIF Netlists.
 *
 * Lowers `.inputs`, `.outputs`, `.clock`, `.latch` sequential state elements,
 * and `.names` PLA sum-of-products Boolean gates directly into `@modelscript/runtime`'s
 * `DAEBuilder` linear memory arena.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  type IDaeBuilder,
  UnaryOp,
  VarType,
  Variability,
} from "@modelscript/runtime";
import { parseBlif } from "../parser/index.js";
import type { BlifModel, BlifNamesGate, BlifProgram } from "../types.js";

export interface BlifDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function lowerCubeTerm(
  builder: IDaeBuilder,
  inputs: string[],
  pattern: string,
  resolveSignal: (name: string) => number,
): number {
  const literals: number[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const ch = pattern[i] ?? "-";
    if (ch === "-") continue;
    const sigName = inputs[i]!;
    const sigIdx = resolveSignal(sigName);
    const sigExpr = builder.addName(sigIdx);
    if (ch === "1") {
      literals.push(sigExpr);
    } else if (ch === "0") {
      literals.push(builder.addUnaryExpr(UnaryOp.Not, sigExpr));
    }
  }

  if (literals.length === 0) {
    return builder.addBoolLiteral(true);
  }
  let acc = literals[0]!;
  for (let i = 1; i < literals.length; i++) {
    acc = builder.addBinaryExpr(BinOp.And, acc, literals[i]!);
  }
  return acc;
}

function lowerNamesExpr(builder: IDaeBuilder, gate: BlifNamesGate, resolveSignal: (name: string) => number): number {
  if (gate.inputs.length === 0) {
    const isOne = gate.cubes.some((c) => c.output === "1");
    return builder.addBoolLiteral(isOne);
  }

  const onCubes = gate.cubes.filter((c) => c.output === "1");
  const offCubes = gate.cubes.filter((c) => c.output === "0");
  const useOffSet = onCubes.length === 0 && offCubes.length > 0;
  const activeCubes = useOffSet ? offCubes : onCubes;

  if (activeCubes.length === 0) {
    return builder.addBoolLiteral(false);
  }

  const terms: number[] = [];
  for (const cube of activeCubes) {
    terms.push(lowerCubeTerm(builder, gate.inputs, cube.inputs, resolveSignal));
  }

  let sop = terms[0]!;
  for (let i = 1; i < terms.length; i++) {
    sop = builder.addBinaryExpr(BinOp.Or, sop, terms[i]!);
  }

  return useOffSet ? builder.addUnaryExpr(UnaryOp.Not, sop) : sop;
}

/**
 * Lowers a parsed {@link BlifProgram} or BLIF source string directly into
 * `@modelscript/runtime`'s `IDaeBuilder` linear memory arena.
 */
export function lowerBlifToDae(programOrText: BlifProgram | string, dae?: IDaeBuilder): BlifDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseBlif(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const multiModel = program.models.length > 1;

  const lowerModel = (model: BlifModel): void => {
    const prefix = multiModel ? `${model.name}.` : "";
    const qualName = (sig: string): string => `${prefix}${sig}`;

    const outputSet = new Set(model.outputs.map((o) => o.name));
    const latchInitMap = new Map<string, number>();
    for (const l of model.latches) {
      if (l.initValue !== undefined) {
        latchInitMap.set(l.output, l.initValue === 1 ? 1 : 0);
      }
    }

    const getOrAddSignal = (
      sigName: string,
      causality: Causality,
      startVal: number = 0,
      variability: Variability = Variability.Discrete,
    ): { idx: number; created: boolean } => {
      const qName = qualName(sigName);
      const mapped = variableMap.get(qName);
      if (mapped !== undefined) {
        return { idx: mapped, created: false };
      }
      const existing = builder.lookupVariable(qName);
      if (existing !== -1) {
        variableMap.set(qName, existing);
        return { idx: existing, created: false };
      }
      const idx = builder.addVariable(qName, VarType.Boolean, variability, causality, startVal);
      variableMap.set(qName, idx);
      return { idx, created: true };
    };

    const resolveLocalOrExisting = (sigName: string): number => {
      const qName = qualName(sigName);
      const existing = variableMap.get(qName);
      if (existing !== undefined) return existing;
      const causality = outputSet.has(sigName) ? Causality.Output : Causality.Local;
      const startVal = latchInitMap.get(sigName) ?? 0;
      return getOrAddSignal(sigName, causality, startVal).idx;
    };

    for (const inp of model.inputs) {
      getOrAddSignal(inp.name, Causality.Input, 0, Variability.Discrete);
    }

    for (const clk of model.clocks) {
      getOrAddSignal(clk.name, Causality.Input, 0, Variability.Discrete);
    }

    for (const out of model.outputs) {
      const startVal = latchInitMap.get(out.name) ?? 0;
      getOrAddSignal(out.name, Causality.Output, startVal, Variability.Discrete);
    }

    for (const latch of model.latches) {
      const outCausality = outputSet.has(latch.output) ? Causality.Output : Causality.Local;
      const startVal = latch.initValue === 1 ? 1 : 0;
      const { idx: outIdx } = getOrAddSignal(latch.output, outCausality, startVal, Variability.Discrete);
      if (!stateVarIndices.includes(outIdx)) {
        stateVarIndices.push(outIdx);
      }

      const inIdx = resolveLocalOrExisting(latch.input);
      const lhsExpr = builder.addName(outIdx);
      const preInputExpr = builder.addExpression(ExprKind.Pre, builder.addName(inIdx));
      builder.addEquation(EqKind.Simple, lhsExpr, preInputExpr);
      equationCount++;

      if (latch.initValue === 0 || latch.initValue === 1) {
        builder.addEquation(
          EqKind.InitialSimple,
          builder.addName(outIdx),
          builder.addBoolLiteral(latch.initValue === 1),
        );
        equationCount++;
      }
    }

    for (const gate of model.names) {
      const outIdx = resolveLocalOrExisting(gate.output);
      if (gate.inputs.length === 0 && !parameterIndices.includes(outIdx)) {
        parameterIndices.push(outIdx);
      }
      const lhsExpr = builder.addName(outIdx);
      const rhsExpr = lowerNamesExpr(builder, gate, resolveLocalOrExisting);
      builder.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
      equationCount++;
    }
  };

  for (const model of program.models) {
    lowerModel(model);
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
