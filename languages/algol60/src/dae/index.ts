// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for ALGOL 60 Numerical Programs.
 *
 * Translates scalar `real`, `integer`, and `Boolean` declarations, procedure
 * parameters/locals, Euler integration steps (`y := y + dt * dy` -> `der(y) = dy`),
 * and numeric assignments directly into `@modelscript/runtime`'s `DAEBuilder` arena.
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
import { parseAlgol60 } from "../parser/index.js";
import type { Algol60AssignmentStmt, Algol60Declaration, Algol60Expr, Algol60Program, Algol60Type } from "../types.js";

export interface Algol60DaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function toVarType(t: Algol60Type): VarType {
  if (t === "integer") return VarType.Integer;
  if (t === "Boolean") return VarType.Boolean;
  return VarType.Real;
}

function evalConstNumeric(expr: Algol60Expr): number | null {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "boolean":
      return expr.value ? 1 : 0;
    case "unary": {
      const inner = evalConstNumeric(expr.operand);
      if (inner === null) return null;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return inner === 0 ? 1 : 0;
    }
    case "binary": {
      const l = evalConstNumeric(expr.left);
      const r = evalConstNumeric(expr.right);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : null;
        case "//":
        case "div":
          return r !== 0 ? Math.trunc(l / r) : null;
        case "^":
        case "**":
          return Math.pow(l, r);
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/**
 * Detects an Euler step assignment `target := target +/- step * deriv` inside a loop
 * and returns the derivative expression (or negated derivative expression) if matched.
 */
function matchEulerDerivative(target: string, expr: Algol60Expr): Algol60Expr | null {
  if (expr.kind !== "binary" || (expr.op !== "+" && expr.op !== "-")) {
    return null;
  }
  if (expr.left.kind !== "ident" || expr.left.name !== target) {
    return null;
  }
  const term = expr.right;
  if (term.kind === "binary" && term.op === "*") {
    const deriv = term.right;
    if (expr.op === "-") {
      return { kind: "unary", op: "-", operand: deriv };
    }
    return deriv;
  }
  return null;
}

/**
 * Lowers an ALGOL 60 program or source string directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerAlgol60ToDae(programOrText: Algol60Program | string, dae?: IDaeBuilder): Algol60DaeLoweringResult {
  const program = typeof programOrText === "string" ? parseAlgol60(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  // Track declared scalar types across program + nested blocks + procedures
  const declaredTypes = new Map<string, Algol60Type>();
  const paramNames = new Set<string>();
  const outputNames = new Set<string>();

  function collectDeclaredTypes(decls: Algol60Declaration[]): void {
    for (const d of decls) {
      if (d.kind === "var") {
        if (!declaredTypes.has(d.name)) {
          declaredTypes.set(d.name, d.varType);
        }
      } else if (d.kind === "procedure") {
        if (d.returnType) {
          declaredTypes.set(d.name, d.returnType);
          outputNames.add(d.name);
        }
        for (const p of d.params) {
          paramNames.add(p);
          declaredTypes.set(p, d.paramTypes[p] ?? "real");
        }
        collectDeclaredTypes(d.declarations);
      }
    }
  }
  collectDeclaredTypes(program.declarations);

  // Analyze assignments for start values, loop updates, and Euler ODE steps
  const scalarAssignments = program.assignments.filter((a) => !a.indices || a.indices.length === 0);
  const initialConstValues = new Map<string, number>();
  const loopAssignedVars = new Set<string>();
  const eulerStateVars = new Set<string>();
  const assignCounts = new Map<string, number>();

  for (const a of scalarAssignments) {
    assignCounts.set(a.target, (assignCounts.get(a.target) ?? 0) + 1);
    if (a.inLoop) {
      loopAssignedVars.add(a.target);
      if (matchEulerDerivative(a.target, a.expr) !== null) {
        eulerStateVars.add(a.target);
      }
    } else if (!initialConstValues.has(a.target)) {
      const cVal = evalConstNumeric(a.expr);
      if (cVal !== null) {
        initialConstValues.set(a.target, cVal);
      }
    }
  }

  function getOrAddVar(name: string): number {
    const mapped = variableMap.get(name);
    if (mapped !== undefined) return mapped;

    const existingIdx = builder.lookupVariable(name);
    if (existingIdx !== -1) {
      variableMap.set(name, existingIdx);
      return existingIdx;
    }

    const algolType = declaredTypes.get(name) ?? "real";
    const varType = toVarType(algolType);
    const startVal = initialConstValues.get(name) ?? 0.0;

    let variability: Variability;
    if (eulerStateVars.has(name)) {
      variability = Variability.Continuous;
    } else if (
      paramNames.has(name) ||
      (!loopAssignedVars.has(name) && initialConstValues.has(name) && (assignCounts.get(name) ?? 0) === 1)
    ) {
      variability = Variability.Parameter;
    } else if (algolType === "real") {
      variability = Variability.Continuous;
    } else {
      variability = Variability.Discrete;
    }

    const causality = paramNames.has(name)
      ? Causality.Input
      : outputNames.has(name)
        ? Causality.Output
        : Causality.Local;

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    if (eulerStateVars.has(name)) {
      stateVarIndices.push(idx);
    }
    return idx;
  }

  // Pre-register all declared scalars and procedure parameters
  for (const name of declaredTypes.keys()) {
    getOrAddVar(name);
  }

  function lowerExpr(expr: Algol60Expr): number {
    switch (expr.kind) {
      case "number":
        return expr.isInteger ? builder.addIntLiteral(expr.value) : builder.addRealLiteral(expr.value);
      case "boolean":
        return builder.addBoolLiteral(expr.value);
      case "string":
        return builder.addStringLiteral(expr.value);
      case "ident": {
        const varId = getOrAddVar(expr.name);
        return builder.addName(varId);
      }
      case "unary": {
        const inner = lowerExpr(expr.operand);
        if (expr.op === "-") return builder.addUnaryExpr(UnaryOp.Negate, inner);
        if (expr.op === "not") return builder.addUnaryExpr(UnaryOp.Not, inner);
        return inner;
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
          case "//":
          case "div":
            return builder.addBinaryExpr(BinOp.Div, left, right);
          case "^":
          case "**":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case "and":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "or":
            return builder.addBinaryExpr(BinOp.Or, left, right);
          case "=":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
          case "<>":
          case "!=":
            return builder.addBinaryExpr(BinOp.Neq, left, right);
          case "<":
            return builder.addBinaryExpr(BinOp.Lt, left, right);
          case "<=":
            return builder.addBinaryExpr(BinOp.Lte, left, right);
          case ">":
            return builder.addBinaryExpr(BinOp.Gt, left, right);
          case ">=":
            return builder.addBinaryExpr(BinOp.Gte, left, right);
          default:
            throw new Error("Unsupported binary operator");
        }
      }
      case "conditional": {
        const cond = lowerExpr(expr.condition);
        const thenId = lowerExpr(expr.thenExpr);
        const elseId = lowerExpr(expr.elseExpr);
        return builder.addIfElse(cond, thenId, elseId);
      }
      case "call": {
        const argIds = expr.args.map((a) => lowerExpr(a));
        const firstArg = argIds[0] ?? -1;
        return builder.addCall(0, firstArg, argIds.length);
      }
      case "subscript": {
        const varId = getOrAddVar(expr.target);
        return builder.addName(varId);
      }
    }
  }

  // Select equations to lower:
  // 1. In loop programs (e.g. Euler stepper), lower loop equations (der(y) = dy, dy = -0.5 * y)
  //    plus any non-constant top-level algebraic assignments.
  // 2. For procedure-only or straight-line numerical scripts, lower the final assignment per target
  //    that isn't already captured solely as a constant Parameter startVal.
  const selectedAssignments: Algol60AssignmentStmt[] = [];
  const lastByTarget = new Map<string, Algol60AssignmentStmt>();

  for (const stmt of scalarAssignments) {
    if (stmt.inLoop) {
      selectedAssignments.push(stmt);
      continue;
    }
    const isSingleConstParam =
      !loopAssignedVars.has(stmt.target) &&
      initialConstValues.has(stmt.target) &&
      (assignCounts.get(stmt.target) ?? 0) === 1;
    if (!isSingleConstParam) {
      lastByTarget.set(stmt.target, stmt);
    }
  }

  for (const stmt of lastByTarget.values()) {
    selectedAssignments.push(stmt);
  }

  // Fallback: if all assignments were constant parameter initializers, emit them as equations too
  if (selectedAssignments.length === 0 && scalarAssignments.length > 0) {
    for (const stmt of scalarAssignments) {
      selectedAssignments.push(stmt);
    }
  }

  for (const stmt of selectedAssignments) {
    const targetId = getOrAddVar(stmt.target);
    const eulerDeriv = stmt.inLoop ? matchEulerDerivative(stmt.target, stmt.expr) : null;
    if (eulerDeriv !== null) {
      const lhs = builder.addDer(targetId);
      const rhs = lowerExpr(eulerDeriv);
      builder.addEquation(EqKind.Simple, lhs, rhs);
      equationCount++;
    } else {
      const lhs = builder.addName(targetId);
      const rhs = lowerExpr(stmt.expr);
      builder.addEquation(EqKind.Simple, lhs, rhs);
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
