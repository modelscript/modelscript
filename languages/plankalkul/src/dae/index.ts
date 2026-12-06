// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Konrad Zuse's Plankalkul (1942-1945).
 *
 * Lowers input `V` (Vorwerte), intermediate `Z` (Zwischenwerte), and result `R`
 * (Resultatwerte) variables, guarded `(cond) -> expr => target` conditionals,
 * Euler integration loop steps (`Z + dt * deriv => Z`), and `=>` equations
 * directly into `@modelscript/runtime`'s `DAEBuilder` linear memory arena.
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
import { parsePlankalkul } from "../parser/index.js";
import type {
  PlankalkulAssignmentStmt,
  PlankalkulExpr,
  PlankalkulProgram,
  PlankalkulType,
  PlankalkulVarDecl,
} from "../types.js";

export interface PlankalkulDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function toVarType(t?: PlankalkulType, preferReal = false): VarType {
  if (!t) {
    return preferReal ? VarType.Real : VarType.Integer;
  }
  if (t.kind === "bit") return VarType.Boolean;
  if (t.kind === "real") return VarType.Real;
  return preferReal ? VarType.Real : VarType.Integer;
}

function evalConstNumeric(expr: PlankalkulExpr): number | null {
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

function exprUsesFloat(expr: PlankalkulExpr): boolean {
  switch (expr.kind) {
    case "number":
      return !expr.isInteger;
    case "boolean":
    case "ident":
      return false;
    case "subscript":
      return expr.indices.some(exprUsesFloat);
    case "unary":
      return exprUsesFloat(expr.operand);
    case "binary":
      return exprUsesFloat(expr.left) || exprUsesFloat(expr.right);
    case "call":
      return expr.args.some(exprUsesFloat);
  }
}

/**
 * Detects an Euler differential update `target +/- step * deriv => target` inside a `W` loop
 * and returns the derivative expression if matched.
 */
function matchEulerDerivative(target: string, expr: PlankalkulExpr): PlankalkulExpr | null {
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
 * Lowers a parsed `PlankalkulProgram` or source text directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerPlankalkulToDae(
  programOrText: PlankalkulProgram | string,
  dae?: IDaeBuilder,
): PlankalkulDaeLoweringResult {
  const program = typeof programOrText === "string" ? parsePlankalkul(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const varDecls = new Map<string, PlankalkulVarDecl>();
  const floatTargets = new Set<string>();
  const eulerStateVars = new Set<string>();
  const initialStartVals = new Map<string, number>();
  const loopAssignedVars = new Set<string>();
  const assignCounts = new Map<string, number>();

  const multiPlan = program.plans.length > 1;
  const resolveSymbolKey = (planName: string, varName: string): string => {
    if (!multiPlan) return varName;
    if (program.plans[0]?.name === planName) return varName;
    return `${planName}.${varName}`;
  };

  for (const plan of program.plans) {
    for (const d of [...plan.inputs, ...plan.outputs, ...plan.locals]) {
      const key = resolveSymbolKey(plan.name, d.name);
      if (!varDecls.has(key)) {
        varDecls.set(key, d);
      }
    }

    for (const stmt of plan.assignments) {
      const key = resolveSymbolKey(plan.name, stmt.target);
      assignCounts.set(key, (assignCounts.get(key) ?? 0) + 1);
      if (exprUsesFloat(stmt.expr)) {
        floatTargets.add(key);
      }
      if (stmt.inLoop) {
        loopAssignedVars.add(key);
        if (matchEulerDerivative(stmt.target, stmt.expr) !== null) {
          eulerStateVars.add(key);
        }
      } else if (!stmt.guard && !initialStartVals.has(key)) {
        const c = evalConstNumeric(stmt.expr);
        if (c !== null) {
          initialStartVals.set(key, c);
        }
      }
    }
  }

  function getOrAddVar(planName: string, varName: string): number {
    const key = resolveSymbolKey(planName, varName);
    const mapped = variableMap.get(key);
    if (mapped !== undefined) return mapped;

    const existingIdx = builder.lookupVariable(key);
    if (existingIdx !== -1) {
      variableMap.set(key, existingIdx);
      return existingIdx;
    }

    const decl = varDecls.get(key);
    const isState = eulerStateVars.has(key);
    const preferReal = isState || floatTargets.has(key);
    const varType = toVarType(decl?.typeAnnotation, preferReal);

    let causality = Causality.Local;
    let variability = preferReal ? Variability.Continuous : Variability.Discrete;

    if (decl?.isParameter || (!decl && /^V\d+$/.test(varName))) {
      causality = Causality.Input;
      variability = Variability.Parameter;
    } else if (decl?.isResult || (!decl && /^R\d+$/.test(varName))) {
      causality = Causality.Output;
      variability = preferReal || eulerStateVars.size > 0 ? Variability.Continuous : Variability.Discrete;
    } else if (isState) {
      causality = Causality.Local;
      variability = Variability.Continuous;
    }

    const startVal = initialStartVals.get(key) ?? 0.0;
    const idx = builder.addVariable(key, varType, variability, causality, startVal);
    variableMap.set(key, idx);

    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    if (isState) {
      stateVarIndices.push(idx);
    }
    return idx;
  }

  // Pre-register declared inputs, outputs, and locals in signature order
  for (const plan of program.plans) {
    for (const d of [...plan.inputs, ...plan.outputs, ...plan.locals]) {
      getOrAddVar(plan.name, d.name);
    }
  }

  function lowerExpr(planName: string, expr: PlankalkulExpr): number {
    switch (expr.kind) {
      case "number":
        return expr.isInteger ? builder.addIntLiteral(expr.value) : builder.addRealLiteral(expr.value);
      case "boolean":
        return builder.addBoolLiteral(expr.value);
      case "ident": {
        const varId = getOrAddVar(planName, expr.name);
        return builder.addName(varId);
      }
      case "subscript": {
        const varId = getOrAddVar(planName, expr.target);
        return builder.addName(varId);
      }
      case "unary": {
        const inner = lowerExpr(planName, expr.operand);
        if (expr.op === "-") return builder.addUnaryExpr(UnaryOp.Negate, inner);
        if (expr.op === "!" || expr.op === "~" || expr.op === "not") {
          return builder.addUnaryExpr(UnaryOp.Not, inner);
        }
        return inner;
      }
      case "binary": {
        const left = lowerExpr(planName, expr.left);
        const right = lowerExpr(planName, expr.right);
        switch (expr.op) {
          case "+":
            return builder.addBinaryExpr(BinOp.Add, left, right);
          case "-":
            return builder.addBinaryExpr(BinOp.Sub, left, right);
          case "*":
            return builder.addBinaryExpr(BinOp.Mul, left, right);
          case "/":
          case "%":
            return builder.addBinaryExpr(BinOp.Div, left, right);
          case "^":
          case "**":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case "&":
          case "&&":
          case "and":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "|":
          case "||":
          case "or":
          case "xor":
            return builder.addBinaryExpr(BinOp.Or, left, right);
          case "=":
          case "==":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
          case "!=":
          case "<>":
          case "/=":
            return builder.addBinaryExpr(BinOp.Neq, left, right);
          case "<":
            return builder.addBinaryExpr(BinOp.Lt, left, right);
          case "<=":
            return builder.addBinaryExpr(BinOp.Lte, left, right);
          case ">":
            return builder.addBinaryExpr(BinOp.Gt, left, right);
          case ">=":
            return builder.addBinaryExpr(BinOp.Gte, left, right);
          default: {
            const exhaustive: never = expr;
            throw new Error(`Unsupported binary expression: ${String(exhaustive)}`);
          }
        }
      }
      case "call": {
        const argIds = expr.args.map((a) => lowerExpr(planName, a));
        const firstArg = argIds[0] ?? -1;
        return builder.addCall(0, firstArg, argIds.length);
      }
    }
  }

  for (const plan of program.plans) {
    const guardedByTarget = new Map<string, PlankalkulAssignmentStmt[]>();
    const unguardedAssignments: PlankalkulAssignmentStmt[] = [];

    for (const stmt of plan.assignments) {
      if (stmt.guard) {
        const list = guardedByTarget.get(stmt.target) ?? [];
        list.push(stmt);
        guardedByTarget.set(stmt.target, list);
      } else {
        unguardedAssignments.push(stmt);
      }
    }

    // Lower grouped guarded conditionals into if-else expressions per target
    for (const [targetName, branches] of guardedByTarget) {
      const targetId = getOrAddVar(plan.name, targetName);
      const lastBranch = branches[branches.length - 1];
      if (!lastBranch) continue;

      let rhsExprId = lowerExpr(plan.name, lastBranch.expr);
      for (let i = branches.length - 2; i >= 0; i--) {
        const b = branches[i]!;
        if (!b.guard) continue;
        const condId = lowerExpr(plan.name, b.guard);
        const thenId = lowerExpr(plan.name, b.expr);
        rhsExprId = builder.addIfElse(condId, thenId, rhsExprId);
      }
      const lhsId = builder.addName(targetId);
      builder.addEquation(EqKind.Simple, lhsId, rhsExprId);
      equationCount++;
    }

    // Select unguarded assignments: loop updates (Euler der() or recurrence), non-constant expressions,
    // and output result bindings; fall back to constant initializers if nothing else was emitted for them.
    const selected: PlankalkulAssignmentStmt[] = [];
    const lastNonInitByTarget = new Map<string, PlankalkulAssignmentStmt>();

    for (const stmt of unguardedAssignments) {
      const key = resolveSymbolKey(plan.name, stmt.target);
      if (stmt.inLoop) {
        selected.push(stmt);
        continue;
      }
      const isInitBeforeLoop =
        loopAssignedVars.has(key) && initialStartVals.has(key) && evalConstNumeric(stmt.expr) !== null;
      if (!isInitBeforeLoop) {
        lastNonInitByTarget.set(stmt.target, stmt);
      }
    }

    for (const stmt of lastNonInitByTarget.values()) {
      selected.push(stmt);
    }

    if (selected.length === 0 && unguardedAssignments.length > 0) {
      for (const stmt of unguardedAssignments) {
        selected.push(stmt);
      }
    }

    for (const stmt of selected) {
      const targetId = getOrAddVar(plan.name, stmt.target);
      const eulerDeriv = stmt.inLoop ? matchEulerDerivative(stmt.target, stmt.expr) : null;
      if (eulerDeriv !== null) {
        const lhsId = builder.addDer(targetId);
        const rhsId = lowerExpr(plan.name, eulerDeriv);
        builder.addEquation(EqKind.Simple, lhsId, rhsId);
        equationCount++;
      } else {
        const lhsId = builder.addName(targetId);
        const rhsId = lowerExpr(plan.name, stmt.expr);
        builder.addEquation(EqKind.Simple, lhsId, rhsId);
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
