// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for LISP 1.5 Symbolic Expressions & Macsyma Computer Algebra.
 *
 * Translates:
 * - `SETQ` / Macsyma `:` parameter & variable bindings (`VarType.Real`, `Integer`, `Boolean`),
 * - `DEFUN` symbolic algebraic functions into input/output DAE variables and equations,
 * - Macsyma differential equations (`diff(x, t)` and higher-order `'diff(x, t, 2)`) via
 *   first-order state-space reduction into `DAEBuilder`.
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
import { parseLisp } from "../parser/index.js";
import type { LispExpr, LispProgram } from "../types.js";

export interface LispDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function evalConstValue(expr: LispExpr): { value: number; varType: VarType } | null {
  switch (expr.kind) {
    case "number":
      return {
        value: expr.value,
        varType: expr.isInteger ? VarType.Integer : VarType.Real,
      };
    case "boolean":
      return {
        value: expr.value ? 1 : 0,
        varType: VarType.Boolean,
      };
    case "unary": {
      const inner = evalConstValue(expr.operand);
      if (!inner) return null;
      if (expr.op === "-") return { value: -inner.value, varType: inner.varType };
      if (expr.op === "+") return inner;
      return { value: inner.value === 0 ? 1 : 0, varType: VarType.Boolean };
    }
    case "binary": {
      const l = evalConstValue(expr.left);
      const r = evalConstValue(expr.right);
      if (!l || !r) return null;
      const vt = l.varType === VarType.Real || r.varType === VarType.Real ? VarType.Real : VarType.Integer;
      switch (expr.op) {
        case "+":
          return { value: l.value + r.value, varType: vt };
        case "-":
          return { value: l.value - r.value, varType: vt };
        case "*":
          return { value: l.value * r.value, varType: vt };
        case "/":
          return r.value !== 0 ? { value: l.value / r.value, varType: VarType.Real } : null;
        case "^":
        case "**":
          return { value: Math.pow(l.value, r.value), varType: vt };
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function collectDiffInfo(expr: LispExpr, statesOut: Set<string>): void {
  switch (expr.kind) {
    case "diff": {
      if (expr.expr.kind === "symbol") {
        statesOut.add(expr.expr.name);
      } else {
        collectDiffInfo(expr.expr, statesOut);
      }
      return;
    }
    case "unary":
      collectDiffInfo(expr.operand, statesOut);
      return;
    case "binary":
      collectDiffInfo(expr.left, statesOut);
      collectDiffInfo(expr.right, statesOut);
      return;
    case "call":
      for (const a of expr.args) collectDiffInfo(a, statesOut);
      return;
    case "cond":
      for (const c of expr.clauses) {
        collectDiffInfo(c.test, statesOut);
        collectDiffInfo(c.result, statesOut);
      }
      return;
    case "let":
      for (const b of expr.bindings) collectDiffInfo(b.value, statesOut);
      for (const b of expr.body) collectDiffInfo(b, statesOut);
      return;
    case "integrate":
      collectDiffInfo(expr.expr, statesOut);
      return;
    case "solve":
      collectDiffInfo(expr.equation, statesOut);
      return;
    default:
      return;
  }
}

function isSymbolicCasHandleExpr(expr: LispExpr): boolean {
  if (expr.kind === "binary" && expr.op === "=") return true;
  if (expr.kind === "solve") return true;
  if (expr.kind === "call") {
    const upper = expr.callee.toUpperCase();
    return upper === "ODE2" || upper === "IC1" || upper === "IC2" || upper === "BC2" || upper === "DESOLVE";
  }
  return false;
}

/**
 * Lowers a parsed `LispProgram` or LISP/Macsyma source string directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerLispToDae(programOrText: LispProgram | string, dae?: IDaeBuilder): LispDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseLisp(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const diffStateNames = new Set<string>();
  for (const eq of program.equations) {
    collectDiffInfo(eq.lhs, diffStateNames);
    collectDiffInfo(eq.rhs, diffStateNames);
  }

  // Track derivative reduction chain: `${baseName}#${order}` -> varIndex
  const stateOrderVarMap = new Map<string, number>();

  function getOrAddVar(
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
  ): number {
    const existingMapped = variableMap.get(name);
    if (existingMapped !== undefined) return existingMapped;

    const existingIdx = builder.lookupVariable(name);
    if (existingIdx !== -1) {
      variableMap.set(name, existingIdx);
      return existingIdx;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    } else if (variability === Variability.Continuous && diffStateNames.has(name)) {
      stateVarIndices.push(idx);
    }
    return idx;
  }

  function ensureDerivativeChainVar(baseName: string, order: number): number {
    const baseId = getOrAddVar(baseName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    if (!stateVarIndices.includes(baseId)) {
      stateVarIndices.push(baseId);
    }
    if (order <= 1) {
      return baseId;
    }

    let prevId = baseId;
    for (let k = 1; k < order; k++) {
      const key = `${baseName}#${k}`;
      const cached = stateOrderVarMap.get(key);
      if (cached !== undefined) {
        prevId = cached;
        continue;
      }
      const suffix = k === 1 ? "_dot" : `_d${k}`;
      const derivName = `${baseName}${suffix}`;
      const derivId = getOrAddVar(derivName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      if (!stateVarIndices.includes(derivId)) {
        stateVarIndices.push(derivId);
      }
      builder.addEquation(EqKind.Simple, builder.addDer(prevId), builder.addName(derivId));
      equationCount++;
      stateOrderVarMap.set(key, derivId);
      prevId = derivId;
    }
    return prevId;
  }

  // 1. Register SETQ / Macsyma parameter and variable bindings
  const algebraicAssigns: Array<{ name: string; expr: LispExpr }> = [];
  const constantOnlyAssigns: Array<{ name: string; expr: LispExpr }> = [];

  for (const assign of program.assignments) {
    if (isSymbolicCasHandleExpr(assign.value)) {
      continue;
    }
    const constVal = evalConstValue(assign.value);
    if (constVal !== null) {
      getOrAddVar(assign.target, constVal.varType, Variability.Parameter, Causality.Local, constVal.value);
      constantOnlyAssigns.push({ name: assign.target, expr: assign.value });
    } else {
      getOrAddVar(assign.target, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      algebraicAssigns.push({ name: assign.target, expr: assign.value });
    }
  }

  // 2. Pre-register state variables discovered in diff(...)
  for (const stateName of diffStateNames) {
    getOrAddVar(stateName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  }

  function lowerExpr(expr: LispExpr, localEnv: Map<string, number>): number {
    switch (expr.kind) {
      case "number":
        return expr.isInteger ? builder.addIntLiteral(Math.trunc(expr.value)) : builder.addRealLiteral(expr.value);

      case "boolean":
        return builder.addBoolLiteral(expr.value);

      case "string":
        return builder.addStringLiteral(expr.value);

      case "symbol": {
        const localId = localEnv.get(expr.name);
        if (localId !== undefined) return builder.addName(localId);
        const upper = expr.name.toUpperCase();
        if (upper === "PI" || upper === "%PI") {
          return builder.addRealLiteral(Math.PI);
        }
        if (upper === "E" || upper === "%E") {
          return builder.addRealLiteral(Math.E);
        }
        const varId = getOrAddVar(expr.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        return builder.addName(varId);
      }

      case "unary": {
        const operandId = lowerExpr(expr.operand, localEnv);
        if (expr.op === "-") return builder.addUnaryExpr(UnaryOp.Negate, operandId);
        if (expr.op === "not") return builder.addUnaryExpr(UnaryOp.Not, operandId);
        return operandId;
      }

      case "binary": {
        const leftId = lowerExpr(expr.left, localEnv);
        const rightId = lowerExpr(expr.right, localEnv);
        switch (expr.op) {
          case "+":
            return builder.addBinaryExpr(BinOp.Add, leftId, rightId);
          case "-":
            return builder.addBinaryExpr(BinOp.Sub, leftId, rightId);
          case "*":
            return builder.addBinaryExpr(BinOp.Mul, leftId, rightId);
          case "/":
            return builder.addBinaryExpr(BinOp.Div, leftId, rightId);
          case "^":
          case "**":
            return builder.addBinaryExpr(BinOp.Pow, leftId, rightId);
          case "=":
            return builder.addBinaryExpr(BinOp.Eq, leftId, rightId);
          case "<":
            return builder.addBinaryExpr(BinOp.Lt, leftId, rightId);
          case "<=":
            return builder.addBinaryExpr(BinOp.Lte, leftId, rightId);
          case ">":
            return builder.addBinaryExpr(BinOp.Gt, leftId, rightId);
          case ">=":
            return builder.addBinaryExpr(BinOp.Gte, leftId, rightId);
          case "/=":
          case "!=":
            return builder.addBinaryExpr(BinOp.Neq, leftId, rightId);
          case "and":
            return builder.addBinaryExpr(BinOp.And, leftId, rightId);
          case "or":
            return builder.addBinaryExpr(BinOp.Or, leftId, rightId);
          default:
            throw new Error("Unsupported binary operator");
        }
      }

      case "diff": {
        if (expr.expr.kind === "symbol") {
          const targetStateId = ensureDerivativeChainVar(expr.expr.name, expr.order);
          return builder.addDer(targetStateId);
        }
        const innerId = lowerExpr(expr.expr, localEnv);
        return builder.addCall(0, innerId, 1);
      }

      case "cond": {
        if (expr.clauses.length === 0) {
          return builder.addRealLiteral(0.0);
        }
        let acc = builder.addRealLiteral(0.0);
        for (let i = expr.clauses.length - 1; i >= 0; i--) {
          const c = expr.clauses[i]!;
          const resId = lowerExpr(c.result, localEnv);
          if (c.test.kind === "boolean" && c.test.value && i === expr.clauses.length - 1) {
            acc = resId;
          } else {
            const condId = lowerExpr(c.test, localEnv);
            acc = builder.addIfElse(condId, resId, acc);
          }
        }
        return acc;
      }

      case "let": {
        const nestedEnv = new Map(localEnv);
        for (const b of expr.bindings) {
          const bVarId = getOrAddVar(b.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          const bValId = lowerExpr(b.value, localEnv);
          builder.addEquation(EqKind.Simple, builder.addName(bVarId), bValId);
          equationCount++;
          nestedEnv.set(b.name, bVarId);
        }
        if (expr.body.length === 0) return builder.addRealLiteral(0.0);
        return lowerExpr(expr.body[expr.body.length - 1]!, nestedEnv);
      }

      case "lambda":
        if (expr.body.length === 0) return builder.addRealLiteral(0.0);
        return lowerExpr(expr.body[expr.body.length - 1]!, localEnv);

      case "integrate": {
        const innerId = lowerExpr(expr.expr, localEnv);
        return builder.addCall(0, innerId, 1);
      }

      case "solve":
        return lowerExpr(expr.equation, localEnv);

      case "call": {
        const argIds = expr.args.map((a) => lowerExpr(a, localEnv));
        const firstArg = argIds[0] ?? -1;
        return builder.addCall(0, firstArg, argIds.length);
      }

      case "list":
        if (expr.elements.length > 0) {
          return lowerExpr(expr.elements[0]!, localEnv);
        }
        return builder.addRealLiteral(0.0);
    }
  }

  // 3. Lower algebraic SETQ / Macsyma assignments
  const emptyEnv = new Map<string, number>();
  for (const item of algebraicAssigns) {
    const targetId = getOrAddVar(item.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const rhsId = lowerExpr(item.expr, emptyEnv);
    builder.addEquation(EqKind.Simple, builder.addName(targetId), rhsId);
    equationCount++;
  }

  // 4. Lower DEFUN functions into output equations
  for (const fn of program.functions) {
    const fnEnv = new Map<string, number>();
    for (const p of fn.params) {
      const pId = getOrAddVar(p, VarType.Real, Variability.Continuous, Causality.Input, 0.0);
      fnEnv.set(p, pId);
    }
    const outId = getOrAddVar(fn.name, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    if (fn.body.length > 0) {
      const bodyExpr = fn.body[fn.body.length - 1]!;
      const rhsId = lowerExpr(bodyExpr, fnEnv);
      builder.addEquation(EqKind.Simple, builder.addName(outId), rhsId);
      equationCount++;
    }
  }

  // 5. Lower Macsyma equations (e.g. 'diff(x, t, 2) + omega^2 * x = 0)
  for (const eq of program.equations) {
    const lhsId = lowerExpr(eq.lhs, emptyEnv);
    const rhsId = lowerExpr(eq.rhs, emptyEnv);
    builder.addEquation(EqKind.Simple, lhsId, rhsId);
    equationCount++;
  }

  // 6. Fallback: if only constant parameter assignments exist, emit equations for them
  if (equationCount === 0 && constantOnlyAssigns.length > 0) {
    for (const item of constantOnlyAssigns) {
      const targetId = getOrAddVar(item.name);
      const rhsId = lowerExpr(item.expr, emptyEnv);
      builder.addEquation(EqKind.Simple, builder.addName(targetId), rhsId);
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
