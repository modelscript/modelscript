// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for GASP IV (Pritsker, 1974).
 *
 * Translates `PARAM` declarations, `SS(i)` state initializations, `DD(i)` continuous
 * derivatives (`der(SS_i) = ...`), and algebraic/discrete assignments directly into
 * `@modelscript/runtime`'s `DAEBuilder` (`IDaeBuilder`) linear-memory arena.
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
import { parseGasp4 } from "../parser/index.js";
import type { Gasp4Expr, Gasp4Program } from "../types.js";

export interface Gasp4DaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function evalConstExpr(expr: Gasp4Expr, env: Map<string, number>): number | null {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident": {
      const val = env.get(expr.name.toUpperCase());
      return val !== undefined ? val : null;
    }
    case "stateRef":
      return null;
    case "unary": {
      const inner = evalConstExpr(expr.operand, env);
      if (inner === null) return null;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return inner === 0 ? 1 : 0;
    }
    case "binary": {
      const left = evalConstExpr(expr.left, env);
      const right = evalConstExpr(expr.right, env);
      if (left === null || right === null) return null;
      switch (expr.op) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          return right !== 0 ? left / right : null;
        case "**":
          return Math.pow(left, right);
        case ".EQ.":
          return left === right ? 1 : 0;
        case ".NE.":
          return left !== right ? 1 : 0;
        case ".LT.":
          return left < right ? 1 : 0;
        case ".LE.":
          return left <= right ? 1 : 0;
        case ".GT.":
          return left > right ? 1 : 0;
        case ".GE.":
          return left >= right ? 1 : 0;
        case ".AND.":
          return left !== 0 && right !== 0 ? 1 : 0;
        case ".OR.":
          return left !== 0 || right !== 0 ? 1 : 0;
      }
      return null;
    }
    case "call":
      return null;
  }
}

/**
 * Lowers a parsed `Gasp4Program` (or raw GASP IV source text) into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerGasp4ToDae(programOrText: Gasp4Program | string, dae?: IDaeBuilder): Gasp4DaeLoweringResult {
  const program = typeof programOrText === "string" ? parseGasp4(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder(undefined, program.title ?? "GASP4_MODEL");

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const stateVarSet = new Set<number>();
  const parameterIndices: number[] = [];
  const constEnv = new Map<string, number>([["PI", Math.PI]]);
  let equationCount = 0;

  function getOrAddVar(
    name: string,
    variability: Variability = Variability.Continuous,
    startVal: number = 0.0,
    varType: VarType = VarType.Real,
  ): number {
    const key = name.toUpperCase();
    const mapped = variableMap.get(key);
    if (mapped !== undefined) return mapped;

    const existing = builder.lookupVariable(key);
    if (existing !== -1) {
      variableMap.set(key, existing);
      return existing;
    }

    const idx = builder.addVariable(key, varType, variability, Causality.Local, startVal);
    variableMap.set(key, idx);
    return idx;
  }

  function lowerExpr(expr: Gasp4Expr): number {
    switch (expr.kind) {
      case "number":
        return builder.addRealLiteral(expr.value);

      case "ident": {
        const key = expr.name.toUpperCase();
        if (key === "PI") return builder.addRealLiteral(Math.PI);
        const varId = getOrAddVar(key, Variability.Continuous, constEnv.get(key) ?? 0.0);
        return builder.addName(varId);
      }

      case "stateRef": {
        const idx = Math.max(1, Math.trunc(expr.index));
        if (expr.array === "DD") {
          const ssId = getOrAddVar(`SS_${idx}`, Variability.Continuous, 0.0);
          return builder.addDer(ssId);
        }
        const varName = expr.array === "SSL" ? `SS_${idx}` : `${expr.array}_${idx}`;
        const variability = expr.array === "ATRIB" ? Variability.Discrete : Variability.Continuous;
        const varId = getOrAddVar(varName, variability, 0.0);
        return builder.addName(varId);
      }

      case "unary": {
        const operand = lowerExpr(expr.operand);
        if (expr.op === "-") {
          return builder.addUnaryExpr(UnaryOp.Negate, operand);
        }
        if (expr.op === ".NOT.") {
          return builder.addUnaryExpr(UnaryOp.Not, operand);
        }
        return operand;
      }

      case "binary": {
        const left = lowerExpr(expr.left);
        const right = lowerExpr(expr.right);
        switch (expr.op) {
          case "+":
            return builder.addBinaryExpr(BinOp.Add, left, right);
          case "-":
            return builder.addBinaryExpr(BinOp.Sub, left, right);
          case "*":
            return builder.addBinaryExpr(BinOp.Mul, left, right);
          case "/":
            return builder.addBinaryExpr(BinOp.Div, left, right);
          case "**":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case ".EQ.":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
          case ".NE.":
            return builder.addBinaryExpr(BinOp.Neq, left, right);
          case ".LT.":
            return builder.addBinaryExpr(BinOp.Lt, left, right);
          case ".LE.":
            return builder.addBinaryExpr(BinOp.Lte, left, right);
          case ".GT.":
            return builder.addBinaryExpr(BinOp.Gt, left, right);
          case ".GE.":
            return builder.addBinaryExpr(BinOp.Gte, left, right);
          case ".AND.":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case ".OR.":
            return builder.addBinaryExpr(BinOp.Or, left, right);
        }
        return left;
      }

      case "call": {
        if (expr.args.length > 0) {
          return lowerExpr(expr.args[0]!);
        }
        return builder.addRealLiteral(0.0);
      }
    }
  }

  // 1. Register PARAM declarations
  for (const [name, param] of program.parameters) {
    constEnv.set(name, param.value);
    const idx = getOrAddVar(name, Variability.Parameter, param.value, VarType.Real);
    parameterIndices.push(idx);
  }

  // 2. Identify differential states (indices with DD(i) = ...) and capture SS(i) initial conditions
  const diffStateIndices = new Set<number>();
  for (const assign of program.assignments) {
    if (assign.targetKind === "DD" && assign.stateIndex !== undefined && assign.stateIndex > 0) {
      diffStateIndices.add(assign.stateIndex);
    }
  }

  const stateStartVals = new Map<number, number>();
  for (const assign of program.assignments) {
    if (assign.targetKind === "SS" && assign.stateIndex !== undefined && assign.stateIndex > 0) {
      const val = evalConstExpr(assign.expr, constEnv);
      if (val !== null && !stateStartVals.has(assign.stateIndex)) {
        stateStartVals.set(assign.stateIndex, val);
      }
    }
  }

  for (const idx of diffStateIndices) {
    const startVal = stateStartVals.get(idx) ?? 0.0;
    const varId = getOrAddVar(`SS_${idx}`, Variability.Continuous, startVal, VarType.Real);
    if (!stateVarSet.has(varId)) {
      stateVarSet.add(varId);
      stateVarIndices.push(varId);
    }
  }

  // 3. Lower assignments into DAE equations
  for (const assign of program.assignments) {
    if (assign.targetKind === "DD" && assign.stateIndex !== undefined && assign.stateIndex > 0) {
      const startVal = stateStartVals.get(assign.stateIndex) ?? 0.0;
      const ssId = getOrAddVar(`SS_${assign.stateIndex}`, Variability.Continuous, startVal, VarType.Real);
      if (!stateVarSet.has(ssId)) {
        stateVarSet.add(ssId);
        stateVarIndices.push(ssId);
      }
      const lhsExpr = builder.addDer(ssId);
      const rhsExpr = lowerExpr(assign.expr);
      builder.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
      equationCount++;
      continue;
    }

    if (assign.targetKind === "SS" && assign.stateIndex !== undefined && assign.stateIndex > 0) {
      const startVal = stateStartVals.get(assign.stateIndex) ?? 0.0;
      const ssId = getOrAddVar(`SS_${assign.stateIndex}`, Variability.Continuous, startVal, VarType.Real);
      // If DD(i) exists and RHS is a constant initial value, SS(i) = const already initializes startVal
      if (diffStateIndices.has(assign.stateIndex) && evalConstExpr(assign.expr, constEnv) !== null) {
        continue;
      }
      const lhsExpr = builder.addName(ssId);
      const rhsExpr = lowerExpr(assign.expr);
      builder.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
      equationCount++;
      continue;
    }

    if (assign.targetKind === "ATRIB" && assign.stateIndex !== undefined && assign.stateIndex > 0) {
      const atribId = getOrAddVar(`ATRIB_${assign.stateIndex}`, Variability.Discrete, 0.0, VarType.Real);
      const lhsExpr = builder.addName(atribId);
      const rhsExpr = lowerExpr(assign.expr);
      builder.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
      equationCount++;
      continue;
    }

    if (assign.targetKind === "VAR") {
      const varId = getOrAddVar(assign.targetName, Variability.Continuous, 0.0, VarType.Real);
      const lhsExpr = builder.addName(varId);
      const rhsExpr = lowerExpr(assign.expr);
      builder.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
      equationCount++;
    }
  }

  // 4. Ensure TIMST monitored state references exist in variableMap
  for (const dir of program.directives) {
    if (dir.kind === "TIMST") {
      for (const arg of dir.args) {
        const m = /^SS\s*\(\s*(\d+)\s*\)$/i.exec(arg);
        if (m) {
          const idx = Number.parseInt(m[1]!, 10);
          getOrAddVar(`SS_${idx}`, Variability.Continuous, stateStartVals.get(idx) ?? 0.0, VarType.Real);
        }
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
