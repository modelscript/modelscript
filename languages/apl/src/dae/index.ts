// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for APL (`@modelscript/apl`).
 *
 * Lowers named scalar/array expressions, reductions (`+/`, `×/`, `⌈/`, `⌊/`),
 * outer/inner products, dfns, and `∇` tradfns directly into `@modelscript/runtime`'s
 * `DAEBuilder` (`IDaeBuilder`).
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  type IDaeBuilder,
  TensorReduceOp,
  UnaryOp,
  VarType,
  Variability,
} from "@modelscript/runtime";
import { parseApl } from "../parser/index.js";
import type { AplExpr, AplProgram, AplStatement } from "../types.js";

export interface AplDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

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

function evalStaticNumber(expr: AplExpr, env: Map<string, number>): number | undefined {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident":
      return env.get(expr.name);
    case "paren":
      return evalStaticNumber(expr.expr, env);
    case "monadic": {
      const v = evalStaticNumber(expr.operand, env);
      if (v === undefined) return undefined;
      if (expr.op === "-") return -v;
      if (expr.op === "+") return v;
      if (expr.op === "⋆") return Math.exp(v);
      if (expr.op === "|") return Math.abs(v);
      if (expr.op === "⌈") return Math.ceil(v);
      if (expr.op === "⌊") return Math.floor(v);
      return undefined;
    }
    case "dyadic": {
      const l = evalStaticNumber(expr.left, env);
      const r = evalStaticNumber(expr.right, env);
      if (l === undefined || r === undefined) return undefined;
      if (expr.op === "+") return l + r;
      if (expr.op === "-") return l - r;
      if (expr.op === "×") return l * r;
      if (expr.op === "÷") return r !== 0 ? l / r : undefined;
      if (expr.op === "⋆") return Math.pow(l, r);
      return undefined;
    }
    default:
      return undefined;
  }
}

function isSimpleLiteral(expr: AplExpr): boolean {
  if (expr.kind === "number" || expr.kind === "vector") return true;
  if (expr.kind === "paren") return isSimpleLiteral(expr.expr);
  return false;
}

function detectDerivativeTarget(target: string): string | undefined {
  if (target.startsWith("DER_") && target.length > 4) {
    return target.slice(4);
  }
  if (target.endsWith("_DOT") && target.length > 4) {
    return target.slice(0, -4);
  }
  return undefined;
}

function detectEulerStep(target: string, expr: AplExpr): { dtExpr: AplExpr; rhsExpr: AplExpr } | undefined {
  const inner = expr.kind === "paren" ? expr.expr : expr;
  if (inner.kind !== "dyadic" || inner.op !== "+") return undefined;
  if (inner.left.kind !== "ident" || inner.left.name !== target) return undefined;
  const term = inner.right.kind === "paren" ? inner.right.expr : inner.right;
  if (term.kind !== "dyadic" || term.op !== "×") return undefined;
  return { dtExpr: term.left, rhsExpr: term.right };
}

/**
 * Lowers an APL program or source text directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerAplToDae(programOrText: AplProgram | string, dae?: IDaeBuilder): AplDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseApl(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const vectorLengths = new Map<string, number>();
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
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;

    const inArena = builder.lookupVariable(name);
    if (inArena !== -1) {
      variableMap.set(name, inArena);
      return inArena;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal, 0, shapeDim);
    variableMap.set(name, idx);
    return idx;
  }

  function lowerExpr(expr: AplExpr): number {
    switch (expr.kind) {
      case "number":
        return expr.isInt ? builder.addIntLiteral(expr.value) : builder.addRealLiteral(expr.value);

      case "vector": {
        const elems = expr.elements.map((v) =>
          Number.isInteger(v) ? builder.addIntLiteral(v) : builder.addRealLiteral(v),
        );
        return addArrayNode(builder, elems);
      }

      case "string":
        return builder.addStringLiteral(expr.value);

      case "quad": {
        const qId = ensureVar(expr.name, VarType.Real, Variability.Parameter, Causality.Local, 1.0);
        return addVarNameExpr(builder, qId);
      }

      case "ident": {
        const vId = ensureVar(expr.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        return addVarNameExpr(builder, vId);
      }

      case "paren":
        return lowerExpr(expr.expr);

      case "monadic": {
        if (expr.op === "⍴") {
          if (expr.operand.kind === "ident") {
            const len = vectorLengths.get(expr.operand.name);
            if (len !== undefined) {
              return builder.addIntLiteral(len);
            }
          }
          if (expr.operand.kind === "vector") {
            return builder.addIntLiteral(expr.operand.elements.length);
          }
          return addCallNode(builder, "size", [lowerExpr(expr.operand)]);
        }

        if (expr.op === "⍳") {
          const nVal = evalStaticNumber(expr.operand, scalarEnv);
          if (nVal !== undefined && Number.isInteger(nVal) && nVal >= 1 && nVal <= 64) {
            const items: number[] = [];
            for (let k = 1; k <= nVal; k++) {
              items.push(builder.addIntLiteral(k));
            }
            return addArrayNode(builder, items);
          }
          return builder.addExpression(ExprKind.Range, builder.addIntLiteral(1), -1, lowerExpr(expr.operand));
        }

        const inner = lowerExpr(expr.operand);
        switch (expr.op) {
          case "-":
            return builder.addUnaryExpr(UnaryOp.Negate, inner);
          case "+":
            return inner;
          case "∼":
          case "~":
            return builder.addUnaryExpr(UnaryOp.Not, inner);
          case "⋆":
            return builder instanceof DAEBuilder
              ? addCallNode(builder, "exp", [inner])
              : builder.addBinaryExpr(BinOp.Pow, builder.addRealLiteral(Math.E), inner);
          case "⍟":
            return addCallNode(builder, "log", [inner]);
          case "○":
            return builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(Math.PI), inner);
          case "|":
            return addCallNode(builder, "abs", [inner]);
          case "⌈":
            return addCallNode(builder, "ceil", [inner]);
          case "⌊":
            return addCallNode(builder, "floor", [inner]);
          case "÷":
            return builder.addBinaryExpr(BinOp.Div, builder.addRealLiteral(1.0), inner);
          case "×":
            return addCallNode(builder, "sign", [inner]);
          default:
            return inner;
        }
      }

      case "dyadic": {
        const left = lowerExpr(expr.left);
        const right = lowerExpr(expr.right);
        switch (expr.op) {
          case "+":
            return builder.addBinaryExpr(BinOp.Add, left, right);
          case "-":
            return builder.addBinaryExpr(BinOp.Sub, left, right);
          case "×":
            return builder.addBinaryExpr(BinOp.Mul, left, right);
          case "÷":
            return builder.addBinaryExpr(BinOp.Div, left, right);
          case "⋆":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case "=":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
          case "≠":
            return builder.addBinaryExpr(BinOp.Neq, left, right);
          case "<":
            return builder.addBinaryExpr(BinOp.Lt, left, right);
          case "≤":
            return builder.addBinaryExpr(BinOp.Lte, left, right);
          case ">":
            return builder.addBinaryExpr(BinOp.Gt, left, right);
          case "≥":
            return builder.addBinaryExpr(BinOp.Gte, left, right);
          case "∧":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "∨":
            return builder.addBinaryExpr(BinOp.Or, left, right);
          case "⌈":
            return builder.addIfElse(builder.addBinaryExpr(BinOp.Gt, left, right), left, right);
          case "⌊":
            return builder.addIfElse(builder.addBinaryExpr(BinOp.Lt, left, right), left, right);
          case "○": {
            const code = evalStaticNumber(expr.left, scalarEnv);
            if (code === 1) return addCallNode(builder, "sin", [right]);
            if (code === 2) return addCallNode(builder, "cos", [right]);
            if (code === 3) return addCallNode(builder, "tan", [right]);
            if (code === -1) return addCallNode(builder, "asin", [right]);
            if (code === -2) return addCallNode(builder, "acos", [right]);
            if (code === -3) return addCallNode(builder, "atan", [right]);
            return addCallNode(builder, "apl_circle", [left, right]);
          }
          default:
            return addCallNode(builder, `apl_${expr.op}`, [left, right]);
        }
      }

      case "reduce": {
        const operandId = lowerExpr(expr.operand);
        const op =
          expr.op === "×"
            ? TensorReduceOp.Product
            : expr.op === "⌈"
              ? TensorReduceOp.Max
              : expr.op === "⌊"
                ? TensorReduceOp.Min
                : TensorReduceOp.Sum;
        return builder.addExpression(ExprKind.TensorReduce, op, operandId, -1);
      }

      case "outerProduct": {
        const left = lowerExpr(expr.left);
        const right = lowerExpr(expr.right);
        return addCallNode(builder, `outer_${expr.op}`, [left, right]);
      }

      case "innerProduct": {
        const left = lowerExpr(expr.left);
        const right = lowerExpr(expr.right);
        return builder.addExpression(ExprKind.TensorMatMul, 0, left, right);
      }

      case "call": {
        const args = expr.leftArg ? [lowerExpr(expr.leftArg), lowerExpr(expr.rightArg)] : [lowerExpr(expr.rightArg)];
        return addCallNode(builder, expr.callee, args);
      }

      case "index": {
        const base = lowerExpr(expr.target);
        if (expr.indices.length === 0) return base;
        const firstIdx = lowerExpr(expr.indices[0]!);
        return builder.addExpression(ExprKind.Subscript, base, firstIdx, expr.indices.length);
      }

      case "dfn": {
        if (expr.body.length > 0) {
          return lowerExpr(expr.body[expr.body.length - 1]!.expr);
        }
        return builder.addRealLiteral(0.0);
      }
    }
  }

  function lowerAssignStmt(stmt: Extract<AplStatement, { kind: "assign" }>, forceOutput = false): void {
    const derBase = detectDerivativeTarget(stmt.target);
    if (derBase) {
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
    if (euler) {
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

    if (stmt.expr.kind === "dfn") {
      const fnOutId = ensureVar(`${stmt.target}_result`, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
      const rhs = lowerExpr(stmt.expr);
      builder.addEquation(EqKind.Simple, addVarNameExpr(builder, fnOutId), rhs);
      equationCount++;
      return;
    }

    const isLit = isSimpleLiteral(stmt.expr);
    const staticVal = evalStaticNumber(stmt.expr, scalarEnv);
    if (staticVal !== undefined) {
      scalarEnv.set(stmt.target, staticVal);
    }

    let varType = VarType.Real;
    let startVal = staticVal ?? 0.0;
    let shapeDim = 0;

    if (stmt.expr.kind === "vector") {
      vectorLengths.set(stmt.target, stmt.expr.elements.length);
      shapeDim = stmt.expr.elements.length;
      startVal = stmt.expr.elements[0] ?? 0.0;
    } else if (stmt.expr.kind === "number" && stmt.expr.isInt) {
      varType = VarType.Integer;
    } else if (stmt.expr.kind === "monadic" && stmt.expr.op === "⍴") {
      varType = VarType.Integer;
      if (stmt.expr.operand.kind === "ident") {
        const len = vectorLengths.get(stmt.expr.operand.name);
        if (len !== undefined) {
          startVal = len;
          scalarEnv.set(stmt.target, len);
        }
      }
    }

    const variability = isLit ? Variability.Parameter : Variability.Continuous;
    const causality = forceOutput ? Causality.Output : Causality.Local;
    const varIdx = ensureVar(stmt.target, varType, variability, causality, startVal, shapeDim);

    if (isLit && !parameterIndices.includes(varIdx)) {
      parameterIndices.push(varIdx);
    }

    const rhs = lowerExpr(stmt.expr);
    builder.addEquation(EqKind.Simple, addVarNameExpr(builder, varIdx), rhs);
    equationCount++;
  }

  // 1. Lower top-level statements
  for (const stmt of program.statements) {
    if (stmt.kind === "assign") {
      lowerAssignStmt(stmt);
    } else if (stmt.kind === "output") {
      if (stmt.expr.kind === "ident") {
        if (!variableMap.has(stmt.expr.name)) {
          ensureVar(stmt.expr.name, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
        }
      } else {
        const outId = ensureVar(
          `_quad_out_${equationCount}`,
          VarType.Real,
          Variability.Continuous,
          Causality.Output,
          0.0,
        );
        const rhs = lowerExpr(stmt.expr);
        builder.addEquation(EqKind.Simple, addVarNameExpr(builder, outId), rhs);
        equationCount++;
      }
    }
  }

  // 2. Lower traditional `∇ ... ∇` function definitions
  for (const [, fn] of program.tradfns) {
    if (fn.leftArg) {
      const lId = ensureVar(fn.leftArg, VarType.Real, Variability.Parameter, Causality.Input, 0.0);
      if (!parameterIndices.includes(lId)) parameterIndices.push(lId);
    }
    if (fn.rightArg) {
      const rId = ensureVar(fn.rightArg, VarType.Real, Variability.Parameter, Causality.Input, 0.0);
      if (!parameterIndices.includes(rId)) parameterIndices.push(rId);
    }
    if (fn.resultVar) {
      ensureVar(fn.resultVar, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    }
    for (const loc of fn.locals) {
      ensureVar(loc, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    }
    for (const stmt of fn.body) {
      if (stmt.kind === "assign") {
        lowerAssignStmt(stmt, stmt.target === fn.resultVar);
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
