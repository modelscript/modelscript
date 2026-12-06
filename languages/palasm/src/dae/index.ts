// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for PALASM / ABEL / CUPL PLD specifications.
 *
 * Lowers declared input/output pins and internal nodes as `VarType.Boolean`
 * discrete variables and translates combinational (`=`) and registered (`:=`)
 * Boolean equations directly into `@modelscript/runtime`'s `IDaeBuilder`.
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
import { parsePalasm } from "../parser/index.js";
import type { PalasmBoolExpr, PalasmProgram } from "../types.js";

export interface PalasmDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

interface DaeBuilderWithHelpers extends IDaeBuilder {
  addNameExpr?: (name: string) => number;
  addPreExpr?: (operand: number) => number;
}

function emitVarRef(builder: IDaeBuilder, name: string, varIdx: number): number {
  const helper = builder as DaeBuilderWithHelpers;
  if (typeof helper.addNameExpr === "function") {
    return helper.addNameExpr(name);
  }
  return builder.addName(varIdx);
}

function emitPreVarRef(builder: IDaeBuilder, name: string, varIdx: number): number {
  const ref = emitVarRef(builder, name, varIdx);
  const helper = builder as DaeBuilderWithHelpers;
  if (typeof helper.addPreExpr === "function") {
    return helper.addPreExpr(ref);
  }
  return ref;
}

/**
 * Lowers a parsed {@link PalasmProgram} or raw PALASM/ABEL/CUPL source string
 * into `@modelscript/runtime`'s `IDaeBuilder` linear-memory arena.
 */
export function lowerPalasmToDae(programOrText: PalasmProgram | string, dae?: IDaeBuilder): PalasmDaeLoweringResult {
  const program = typeof programOrText === "string" ? parsePalasm(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const registeredSignalNames = new Set<string>();
  let equationCount = 0;

  function ensureBooleanVar(name: string, causality: Causality): number {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;

    const lookedUp = builder.lookupVariable(name);
    if (lookedUp !== -1) {
      variableMap.set(name, lookedUp);
      return lookedUp;
    }

    const idx = builder.addVariable(name, VarType.Boolean, Variability.Discrete, causality, 0);
    variableMap.set(name, idx);
    return idx;
  }

  for (const pin of program.pins) {
    const causality =
      pin.direction === "input" ? Causality.Input : pin.direction === "output" ? Causality.Output : Causality.Local;
    const varIdx = ensureBooleanVar(pin.name, causality);
    if (pin.mode === "registered") {
      registeredSignalNames.add(pin.name);
      if (!stateVarIndices.includes(varIdx)) {
        stateVarIndices.push(varIdx);
      }
    }
  }

  for (const eq of program.equations) {
    if (eq.registered) {
      registeredSignalNames.add(eq.target);
    }
  }

  function lowerExpr(expr: PalasmBoolExpr, isRegisteredEq: boolean): number {
    switch (expr.kind) {
      case "literal":
        return builder.addBoolLiteral(expr.value);

      case "signal": {
        const varIdx = ensureBooleanVar(expr.name, Causality.Local);
        if (isRegisteredEq && registeredSignalNames.has(expr.name)) {
          return emitPreVarRef(builder, expr.name, varIdx);
        }
        return emitVarRef(builder, expr.name, varIdx);
      }

      case "not": {
        const inner = lowerExpr(expr.operand, isRegisteredEq);
        return builder.addUnaryExpr(UnaryOp.Not, inner);
      }

      case "binary": {
        const left = lowerExpr(expr.left, isRegisteredEq);
        const right = lowerExpr(expr.right, isRegisteredEq);
        switch (expr.op) {
          case "and":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "or":
            return builder.addBinaryExpr(BinOp.Or, left, right);
          case "xor": {
            const notRight = builder.addUnaryExpr(UnaryOp.Not, right);
            const notLeft = builder.addUnaryExpr(UnaryOp.Not, left);
            const termA = builder.addBinaryExpr(BinOp.And, left, notRight);
            const termB = builder.addBinaryExpr(BinOp.And, notLeft, right);
            return builder.addBinaryExpr(BinOp.Or, termA, termB);
          }
          case "xnor": {
            const notRight = builder.addUnaryExpr(UnaryOp.Not, right);
            const notLeft = builder.addUnaryExpr(UnaryOp.Not, left);
            const termA = builder.addBinaryExpr(BinOp.And, left, notRight);
            const termB = builder.addBinaryExpr(BinOp.And, notLeft, right);
            const xorExpr = builder.addBinaryExpr(BinOp.Or, termA, termB);
            return builder.addUnaryExpr(UnaryOp.Not, xorExpr);
          }
        }
      }
    }
  }

  for (const eq of program.equations) {
    const targetIdx = ensureBooleanVar(eq.target, Causality.Output);
    if (eq.registered && !stateVarIndices.includes(targetIdx)) {
      stateVarIndices.push(targetIdx);
    }

    const lhsExpr = emitVarRef(builder, eq.target, targetIdx);
    let rhsExpr = lowerExpr(eq.expr, eq.registered);
    if (eq.targetInverted) {
      rhsExpr = builder.addUnaryExpr(UnaryOp.Not, rhsExpr);
    }

    builder.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
    equationCount += 1;
  }

  for (const sm of program.stateMachines) {
    let stateIdx = variableMap.get(sm.stateVar);
    if (stateIdx === undefined) {
      stateIdx = builder.addVariable(sm.stateVar, VarType.Integer, Variability.Discrete, Causality.Output, 0);
      variableMap.set(sm.stateVar, stateIdx);
    }
    if (!stateVarIndices.includes(stateIdx)) {
      stateVarIndices.push(stateIdx);
    }
    for (const tr of sm.transitions) {
      if (!tr.condition) continue;
      // Ensure all signals referenced in state-machine transition guards are lowered into the arena
      lowerExpr(tr.condition, true);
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
