// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for IDL (`@modelscript/idl`).
 *
 * Lowers routine parameters, `COMMON` block variables, array constructor sizes
 * (`FINDGEN`, `FLTARR`, `DBLARR`, `INDGEN`, etc.), and numeric assignments into
 * `@modelscript/runtime`'s `DAEBuilder` (`IDaeBuilder`).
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
import { parseIdl } from "../parser/index.js";
import type { IdlExpr, IdlProgram, IdlStatement } from "../types.js";

export interface IdlDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

const ARRAY_CALL_VAR_TYPE = new Map<string, VarType>([
  ["FINDGEN", VarType.Real],
  ["FLTARR", VarType.Real],
  ["DBLARR", VarType.Real],
  ["DINDGEN", VarType.Real],
  ["INDGEN", VarType.Integer],
  ["INTARR", VarType.Integer],
  ["LINDGEN", VarType.Integer],
  ["LONARR", VarType.Integer],
  ["BYTARR", VarType.Integer],
]);

const MATH_CALL_NAME_MAP = new Map<string, string>([
  ["EXP", "exp"],
  ["ALOG", "log"],
  ["ALOG10", "log10"],
  ["SIN", "sin"],
  ["COS", "cos"],
  ["TAN", "tan"],
  ["ASIN", "asin"],
  ["ACOS", "acos"],
  ["ATAN", "atan"],
  ["SINH", "sinh"],
  ["COSH", "cosh"],
  ["TANH", "tanh"],
  ["SQRT", "sqrt"],
  ["ABS", "abs"],
  ["FLOOR", "floor"],
  ["CEIL", "ceil"],
  ["MIN", "min"],
  ["MAX", "max"],
]);

function addVarNameExpr(builder: IDaeBuilder, varIdx: number): number {
  const refId = builder instanceof DAEBuilder ? builder.getVarNameId(varIdx) : varIdx;
  return builder.addName(refId);
}

function addCallNode(builder: IDaeBuilder, fnName: string, args: number[]): number {
  if (builder instanceof DAEBuilder) {
    return builder.addCallExpr(fnName, args);
  }
  const firstArg = args.length > 0 ? args[0]! : -1;
  return builder.addCall(0, firstArg, args.length);
}

function addArrayNode(builder: IDaeBuilder, elemIds: number[]): number {
  if (builder instanceof DAEBuilder) {
    return builder.addArrayCtorExpr(elemIds);
  }
  if (elemIds.length === 0) {
    return builder.addExpression(ExprKind.ArrayCtor, 0, -1, -1);
  }
  const ctorId = builder.addExpression(ExprKind.ArrayCtor, elemIds.length, elemIds[0]!, -1);
  for (let i = 1; i < elemIds.length; i++) {
    builder.addExpression(ExprKind.Tuple, 0, elemIds[i]!, 0);
  }
  return ctorId;
}

function evalStaticNumber(expr: IdlExpr, env: Map<string, number>): number | undefined {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident":
      return env.get(expr.name.toLowerCase());
    case "paren":
      return evalStaticNumber(expr.expr, env);
    case "unary": {
      const v = evalStaticNumber(expr.operand, env);
      if (v === undefined) return undefined;
      if (expr.op === "-") return -v;
      if (expr.op === "+") return v;
      return undefined;
    }
    case "binary": {
      const l = evalStaticNumber(expr.left, env);
      const r = evalStaticNumber(expr.right, env);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : undefined;
        case "^":
          return Math.pow(l, r);
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

function isSimpleLiteral(expr: IdlExpr): boolean {
  if (expr.kind === "number") return true;
  if (expr.kind === "paren") return isSimpleLiteral(expr.expr);
  if (expr.kind === "unary" && (expr.op === "-" || expr.op === "+")) {
    return isSimpleLiteral(expr.operand);
  }
  return false;
}

function detectDerivativeTarget(target: string): string | undefined {
  const upper = target.toUpperCase();
  if (upper.startsWith("DER_") && target.length > 4) {
    return target.slice(4);
  }
  if (upper.endsWith("_DOT") && target.length > 4) {
    return target.slice(0, -4);
  }
  return undefined;
}

function detectEulerStep(target: string, expr: IdlExpr): { dtExpr: IdlExpr; rhsExpr: IdlExpr } | undefined {
  const inner = expr.kind === "paren" ? expr.expr : expr;
  if (inner.kind !== "binary" || inner.op !== "+") return undefined;
  if (inner.left.kind !== "ident" || inner.left.name.toLowerCase() !== target.toLowerCase()) return undefined;
  const term = inner.right.kind === "paren" ? inner.right.expr : inner.right;
  if (term.kind !== "binary" || term.op !== "*") return undefined;
  return { dtExpr: term.left, rhsExpr: term.right };
}

function collectAssignedNames(stmts: IdlStatement[], out: Set<string>): void {
  for (const s of stmts) {
    if (s.kind === "assign") {
      out.add(s.target.toLowerCase());
    } else if (s.kind === "for" || s.kind === "while") {
      collectAssignedNames(s.body, out);
    } else if (s.kind === "if") {
      collectAssignedNames(s.thenBody, out);
      collectAssignedNames(s.elseBody, out);
    }
  }
}

function collectReturnedNames(stmts: IdlStatement[], out: Set<string>): void {
  for (const s of stmts) {
    if (s.kind === "return" && s.expr?.kind === "ident") {
      out.add(s.expr.name.toLowerCase());
    } else if (s.kind === "for" || s.kind === "while") {
      collectReturnedNames(s.body, out);
    } else if (s.kind === "if") {
      collectReturnedNames(s.thenBody, out);
      collectReturnedNames(s.elseBody, out);
    }
  }
}

/**
 * Lowers an IDL `IdlProgram` or source text directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerIdlToDae(programOrText: IdlProgram | string, dae?: IDaeBuilder): IdlDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseIdl(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const lowerToDeclared = new Map<string, string>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const scalarEnv = new Map<string, number>();
  let equationCount = 0;

  function ensureVar(
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
    shapeDim: number = 0,
  ): number {
    const lower = name.toLowerCase();
    const existingName = lowerToDeclared.get(lower);
    if (existingName !== undefined) {
      const mapped = variableMap.get(existingName);
      if (mapped !== undefined) return mapped;
    }

    const canonical = existingName ?? name;
    lowerToDeclared.set(lower, canonical);

    const existingIdx = builder.lookupVariable(canonical);
    if (existingIdx !== -1) {
      variableMap.set(canonical, existingIdx);
      return existingIdx;
    }

    const idx = builder.addVariable(canonical, varType, variability, causality, startVal, 0, shapeDim);
    variableMap.set(canonical, idx);
    return idx;
  }

  function lowerExpr(expr: IdlExpr): number {
    switch (expr.kind) {
      case "number":
        return expr.isInt ? builder.addIntLiteral(expr.value) : builder.addRealLiteral(expr.value);

      case "string":
        return builder.addStringLiteral(expr.value);

      case "ident": {
        const varId = ensureVar(expr.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        return addVarNameExpr(builder, varId);
      }

      case "paren":
        return lowerExpr(expr.expr);

      case "array": {
        const elemIds = expr.elements.map((el) => lowerExpr(el));
        return addArrayNode(builder, elemIds);
      }

      case "unary": {
        const inner = lowerExpr(expr.operand);
        if (expr.op === "-") {
          return builder.addUnaryExpr(UnaryOp.Negate, inner);
        }
        if (expr.op === "NOT" || expr.op === "~") {
          return builder.addUnaryExpr(UnaryOp.Not, inner);
        }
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
            return builder.addBinaryExpr(BinOp.Div, left, right);
          case "^":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case "EQ":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
          case "NE":
            return builder.addBinaryExpr(BinOp.Neq, left, right);
          case "LT":
          case "<":
            return builder.addBinaryExpr(BinOp.Lt, left, right);
          case "LE":
            return builder.addBinaryExpr(BinOp.Lte, left, right);
          case "GT":
          case ">":
            return builder.addBinaryExpr(BinOp.Gt, left, right);
          case "GE":
            return builder.addBinaryExpr(BinOp.Gte, left, right);
          case "AND":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "OR":
            return builder.addBinaryExpr(BinOp.Or, left, right);
          default:
            return addCallNode(builder, `idl_${expr.op.toLowerCase()}`, [left, right]);
        }
      }

      case "call": {
        const upper = expr.callee.toUpperCase();
        const canonicalFn = MATH_CALL_NAME_MAP.get(upper) ?? expr.callee.toLowerCase();
        const argIds = expr.args.map((a) => lowerExpr(a));
        return addCallNode(builder, canonicalFn, argIds);
      }

      case "index": {
        const base = lowerExpr(expr.target);
        if (expr.indices.length === 0) return base;
        const firstIdx = lowerExpr(expr.indices[0]!);
        return builder.addExpression(ExprKind.Subscript, base, firstIdx, expr.indices.length);
      }
    }
  }

  function lowerStatement(stmt: IdlStatement, outputNames: Set<string>, routineName?: string): void {
    if (stmt.kind === "common") {
      for (const v of stmt.variables) {
        const idx = ensureVar(v, VarType.Real, Variability.Parameter, Causality.Local, 0.0);
        if (!parameterIndices.includes(idx)) {
          parameterIndices.push(idx);
        }
      }
      return;
    }

    if (stmt.kind === "assign") {
      const derBase = detectDerivativeTarget(stmt.target);
      if (derBase !== undefined) {
        const stateId = ensureVar(derBase, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        if (!stateVarIndices.includes(stateId)) {
          stateVarIndices.push(stateId);
        }
        const lhs = builder.addDer(stateId);
        const rhs = lowerExpr(stmt.expr);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
        return;
      }

      const euler = detectEulerStep(stmt.target, stmt.expr);
      if (euler !== undefined) {
        const stateId = ensureVar(stmt.target, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        if (!stateVarIndices.includes(stateId)) {
          stateVarIndices.push(stateId);
        }
        const lhs = builder.addDer(stateId);
        const rhs = lowerExpr(euler.rhsExpr);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
        return;
      }

      const isLit = isSimpleLiteral(stmt.expr);
      const staticVal = evalStaticNumber(stmt.expr, scalarEnv);
      if (staticVal !== undefined) {
        scalarEnv.set(stmt.target.toLowerCase(), staticVal);
      }

      let varType = VarType.Real;
      let startVal = staticVal ?? 0.0;
      let shapeDim = 0;
      let variability = isLit ? Variability.Parameter : Variability.Continuous;

      if (stmt.expr.kind === "number" && stmt.expr.isInt) {
        varType = VarType.Integer;
      } else if (
        stmt.expr.kind === "binary" &&
        (stmt.expr.op === "EQ" || stmt.expr.op === "NE" || stmt.expr.op === "AND" || stmt.expr.op === "OR")
      ) {
        varType = VarType.Boolean;
      } else if (stmt.expr.kind === "array") {
        shapeDim = stmt.expr.elements.length;
        variability = Variability.Parameter;
      } else if (stmt.expr.kind === "call") {
        const upper = stmt.expr.callee.toUpperCase();
        const arrType = ARRAY_CALL_VAR_TYPE.get(upper);
        if (arrType !== undefined) {
          varType = arrType;
          let totalElems = 1;
          let hasDim = false;
          for (const arg of stmt.expr.args) {
            const dimVal = evalStaticNumber(arg, scalarEnv);
            if (dimVal !== undefined && dimVal > 0) {
              totalElems *= Math.trunc(dimVal);
              hasDim = true;
            }
          }
          if (hasDim) {
            shapeDim = totalElems;
          }
        }
      }

      const isOut = outputNames.has(stmt.target.toLowerCase());
      const causality = isOut ? Causality.Output : Causality.Local;
      if (isOut) {
        variability = Variability.Continuous;
      }

      const varIdx = ensureVar(stmt.target, varType, variability, causality, startVal, shapeDim);
      if (variability === Variability.Parameter && !parameterIndices.includes(varIdx)) {
        parameterIndices.push(varIdx);
      }

      const rhs = lowerExpr(stmt.expr);
      builder.addEquation(EqKind.Simple, addVarNameExpr(builder, varIdx), rhs);
      equationCount++;
      return;
    }

    if (stmt.kind === "for") {
      const loopVarIdx = ensureVar(stmt.variable, VarType.Integer, Variability.Discrete, Causality.Local, 0);
      const startVal = evalStaticNumber(stmt.start, scalarEnv);
      if (startVal !== undefined) {
        scalarEnv.set(stmt.variable.toLowerCase(), startVal);
      }
      const rhsStart = lowerExpr(stmt.start);
      builder.addEquation(EqKind.Simple, addVarNameExpr(builder, loopVarIdx), rhsStart);
      equationCount++;
      for (const child of stmt.body) {
        lowerStatement(child, outputNames, routineName);
      }
      return;
    }

    if (stmt.kind === "while") {
      for (const child of stmt.body) {
        lowerStatement(child, outputNames, routineName);
      }
      return;
    }

    if (stmt.kind === "if") {
      for (const child of stmt.thenBody) {
        lowerStatement(child, outputNames, routineName);
      }
      for (const child of stmt.elseBody) {
        lowerStatement(child, outputNames, routineName);
      }
      return;
    }

    if (stmt.kind === "return" && stmt.expr !== undefined && routineName !== undefined) {
      if (stmt.expr.kind === "ident") {
        // Ensure returned variable is registered as Output
        ensureVar(stmt.expr.name, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
        return;
      }
      const resId = ensureVar(`${routineName}_result`, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
      const rhs = lowerExpr(stmt.expr);
      builder.addEquation(EqKind.Simple, addVarNameExpr(builder, resId), rhs);
      equationCount++;
    }
  }

  // 1. Lower global COMMON blocks and top-level statements
  const topOutputs = new Set<string>();
  for (const cm of program.commons) {
    for (const v of cm.variables) {
      const idx = ensureVar(v, VarType.Real, Variability.Parameter, Causality.Local, 0.0);
      if (!parameterIndices.includes(idx)) {
        parameterIndices.push(idx);
      }
    }
  }
  for (const stmt of program.statements) {
    lowerStatement(stmt, topOutputs);
  }

  // 2. Lower PRO / FUNCTION definitions
  for (const routine of program.routineOrder) {
    const assignedInBody = new Set<string>();
    const returnedInBody = new Set<string>();
    collectAssignedNames(routine.body, assignedInBody);
    collectReturnedNames(routine.body, returnedInBody);

    const outputNames = new Set<string>(returnedInBody);
    for (const p of routine.params) {
      const lowerP = p.toLowerCase();
      if (assignedInBody.has(lowerP)) {
        outputNames.add(lowerP);
        ensureVar(p, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
      } else {
        const pIdx = ensureVar(p, VarType.Real, Variability.Parameter, Causality.Input, 0.0);
        if (!parameterIndices.includes(pIdx)) {
          parameterIndices.push(pIdx);
        }
      }
    }

    for (const k of routine.keywords) {
      const kIdx = ensureVar(k, VarType.Real, Variability.Parameter, Causality.Input, 0.0);
      if (!parameterIndices.includes(kIdx)) {
        parameterIndices.push(kIdx);
      }
    }

    for (const stmt of routine.body) {
      lowerStatement(stmt, outputNames, routine.name);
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
