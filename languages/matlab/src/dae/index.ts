// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Classic MATLAB M-Files (1984).
 *
 * Lowers scalar parameters, continuous/discrete state variables, algebraic assignments,
 * and ODE right-hand-side functions directly into `@modelscript/runtime`'s `DAEBuilder`
 * linear memory representation.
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
import { parseMatlab } from "../parser/index.js";
import type { MatlabAssignStmt, MatlabExpr, MatlabProgram, MatlabStatement } from "../types.js";

export interface MatlabDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function evalScalarConstant(expr: MatlabExpr, env: Map<string, number>): number | null {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident":
      if (expr.name === "pi") return Math.PI;
      return env.get(expr.name) ?? null;
    case "unary": {
      const inner = evalScalarConstant(expr.operand, env);
      if (inner === null) return null;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return inner === 0 ? 1 : 0;
    }
    case "parens":
      return evalScalarConstant(expr.inner, env);
    case "binary": {
      const l = evalScalarConstant(expr.left, env);
      const r = evalScalarConstant(expr.right, env);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
        case ".*":
          return l * r;
        case "/":
        case "./":
          return r !== 0 ? l / r : null;
        case "^":
        case ".^":
          return Math.pow(l, r);
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function collectMatrixVectorElements(expr: MatlabExpr): MatlabExpr[] | null {
  if (expr.kind !== "matrix") return null;
  const elems: MatlabExpr[] = [];
  for (const row of expr.rows) {
    for (const item of row) {
      elems.push(item);
    }
  }
  return elems;
}

function collectStateComponentNames(stmts: MatlabStatement[], inputVectorNames: Set<string>, out: string[]): void {
  const seen = new Set<string>(out);

  const visitExpr = (expr: MatlabExpr): void => {
    switch (expr.kind) {
      case "ident": {
        const match = /^([A-Za-z_][A-Za-z_]*?)(\d+)$/.exec(expr.name);
        if (match && match[1] && inputVectorNames.has(match[1]) && !seen.has(expr.name)) {
          seen.add(expr.name);
          out.push(expr.name);
        }
        return;
      }
      case "unary":
      case "transpose":
        visitExpr(expr.operand);
        return;
      case "parens":
        visitExpr(expr.inner);
        return;
      case "binary":
        visitExpr(expr.left);
        visitExpr(expr.right);
        return;
      case "call": {
        if (inputVectorNames.has(expr.callee) && expr.args.length === 1 && expr.args[0]?.kind === "number") {
          const idx = Math.trunc(expr.args[0].value);
          const cname = `${expr.callee}${idx}`;
          if (!seen.has(cname)) {
            seen.add(cname);
            out.push(cname);
          }
        }
        for (const a of expr.args) visitExpr(a);
        return;
      }
      case "matrix":
        for (const row of expr.rows) {
          for (const item of row) visitExpr(item);
        }
        return;
      case "number":
      case "string":
        return;
    }
  };

  for (const s of stmts) {
    if (s.kind === "assign") visitExpr(s.expr);
    else if (s.kind === "expr") visitExpr(s.expr);
    else if (s.kind === "for") {
      visitExpr(s.rangeExpr);
      collectStateComponentNames(s.body, inputVectorNames, out);
    } else if (s.kind === "while") {
      visitExpr(s.condition);
      collectStateComponentNames(s.body, inputVectorNames, out);
    } else if (s.kind === "if") {
      visitExpr(s.condition);
      collectStateComponentNames(s.thenBody, inputVectorNames, out);
      for (const b of s.elseIfBranches) {
        visitExpr(b.condition);
        collectStateComponentNames(b.body, inputVectorNames, out);
      }
      collectStateComponentNames(s.elseBody, inputVectorNames, out);
    }
  }
}

function extractEulerUpdateTerm(target: string, expr: MatlabExpr): MatlabExpr | null {
  if (expr.kind !== "binary" || expr.op !== "+") return null;
  if (expr.left.kind === "ident" && expr.left.name === target) {
    if (expr.right.kind === "binary" && (expr.right.op === "*" || expr.right.op === ".*")) {
      return expr.right.right;
    }
    return expr.right;
  }
  return null;
}

/**
 * Lowers a parsed `MatlabProgram` (or raw MATLAB M-file source text) directly into `@modelscript/runtime`'s `DAEBuilder`.
 */
export function lowerMatlabToDae(programOrText: MatlabProgram | string, dae?: IDaeBuilder): MatlabDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseMatlab(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const paramSet = new Set(program.parameters);
  const constEnv = new Map<string, number>([["pi", Math.PI]]);
  let equationCount = 0;

  const getOrAddVar = (
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal = 0.0,
  ): number => {
    const mapped = variableMap.get(name);
    if (mapped !== undefined) return mapped;

    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    return idx;
  };

  const lowerExpr = (expr: MatlabExpr): number => {
    switch (expr.kind) {
      case "number": {
        if (Number.isInteger(expr.value) && !expr.raw.includes(".") && !/[eEdD]/.test(expr.raw)) {
          return builder.addIntLiteral(expr.value);
        }
        return builder.addRealLiteral(expr.value);
      }
      case "string":
        return builder.addStringLiteral(expr.value);
      case "ident": {
        if (expr.name === "pi") return builder.addRealLiteral(Math.PI);
        if (expr.name === "true") return builder.addBoolLiteral(true);
        if (expr.name === "false") return builder.addBoolLiteral(false);
        const varId = getOrAddVar(
          expr.name,
          VarType.Real,
          paramSet.has(expr.name) ? Variability.Parameter : Variability.Continuous,
          Causality.Local,
          constEnv.get(expr.name) ?? 0.0,
        );
        return builder.addName(varId);
      }
      case "unary": {
        const operand = lowerExpr(expr.operand);
        if (expr.op === "-") return builder.addUnaryExpr(UnaryOp.Negate, operand);
        if (expr.op === "~") return builder.addUnaryExpr(UnaryOp.Not, operand);
        return operand;
      }
      case "transpose":
        return lowerExpr(expr.operand);
      case "parens":
        return lowerExpr(expr.inner);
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
          case "\\":
            return builder.addBinaryExpr(BinOp.Div, right, left);
          case "^":
            return builder.addBinaryExpr(BinOp.Pow, left, right);
          case ".*":
            return builder.addBinaryExpr(BinOp.ElemMul, left, right);
          case "./":
            return builder.addBinaryExpr(BinOp.ElemDiv, left, right);
          case ".\\":
            return builder.addBinaryExpr(BinOp.ElemDiv, right, left);
          case ".^":
            return builder.addBinaryExpr(BinOp.ElemPow, left, right);
          case ":":
            return builder.addBinaryExpr(BinOp.Colon, left, right);
          case "==":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
          case "~=":
            return builder.addBinaryExpr(BinOp.Neq, left, right);
          case "<":
            return builder.addBinaryExpr(BinOp.Lt, left, right);
          case "<=":
            return builder.addBinaryExpr(BinOp.Lte, left, right);
          case ">":
            return builder.addBinaryExpr(BinOp.Gt, left, right);
          case ">=":
            return builder.addBinaryExpr(BinOp.Gte, left, right);
          case "&":
          case "&&":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "|":
          case "||":
            return builder.addBinaryExpr(BinOp.Or, left, right);
        }
        return left;
      }
      case "call": {
        // Indexed vector access like x(1) -> x1
        if (expr.args.length === 1 && expr.args[0]?.kind === "number" && !paramSet.has(expr.callee)) {
          const indexedName = `${expr.callee}${Math.trunc(expr.args[0].value)}`;
          if (variableMap.has(indexedName)) {
            return builder.addName(variableMap.get(indexedName)!);
          }
        }
        const firstArg = expr.args.length > 0 ? lowerExpr(expr.args[0]!) : 0;
        const funcVarId = getOrAddVar(expr.callee, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        return builder.addCall(funcVarId, firstArg, expr.args.length);
      }
      case "matrix": {
        const elems = collectMatrixVectorElements(expr);
        if (elems && elems.length > 0) {
          return lowerExpr(elems[0]!);
        }
        return builder.addRealLiteral(0.0);
      }
    }
  };

  // Lower primary function (e.g., ODE RHS M-function)
  const primaryFn = program.functions[0];
  if (primaryFn) {
    const inputVectorNames = new Set<string>(
      primaryFn.inputs.length > 1 ? primaryFn.inputs.slice(1) : primaryFn.inputs,
    );
    const stateComponentNames: string[] = [];
    collectStateComponentNames(primaryFn.body, inputVectorNames, stateComponentNames);
    stateComponentNames.sort();

    for (const sName of stateComponentNames) {
      const sIdx = getOrAddVar(sName, VarType.Real, Variability.Continuous, Causality.Local, 1.0);
      if (!stateVarIndices.includes(sIdx)) {
        stateVarIndices.push(sIdx);
      }
    }

    const outputSet = new Set(primaryFn.outputs);
    for (const stmt of primaryFn.body) {
      if (stmt.kind !== "assign") continue;
      if (paramSet.has(stmt.target)) {
        const val = evalScalarConstant(stmt.expr, constEnv) ?? 0.0;
        constEnv.set(stmt.target, val);
        const pIdx = getOrAddVar(stmt.target, VarType.Real, Variability.Parameter, Causality.Local, val);
        if (!parameterIndices.includes(pIdx)) parameterIndices.push(pIdx);
        continue;
      }

      if (outputSet.has(stmt.target)) {
        const vectorElems = collectMatrixVectorElements(stmt.expr);
        if (vectorElems && vectorElems.length > 0) {
          for (let i = 0; i < vectorElems.length; i++) {
            const stateName = stateComponentNames[i] ?? `state_${i + 1}`;
            const stateIdx = getOrAddVar(stateName, VarType.Real, Variability.Continuous, Causality.Local, 1.0);
            if (!stateVarIndices.includes(stateIdx)) {
              stateVarIndices.push(stateIdx);
            }
            const rhsId = lowerExpr(vectorElems[i]!);
            builder.addEquation(EqKind.Simple, builder.addDer(stateIdx), rhsId);
            equationCount++;
          }
          continue;
        }
      }

      const targetCausality = outputSet.has(stmt.target) ? Causality.Output : Causality.Local;
      const varIdx = getOrAddVar(stmt.target, VarType.Real, Variability.Continuous, targetCausality, 0.0);
      const rhsId = lowerExpr(stmt.expr);
      builder.addEquation(EqKind.Simple, builder.addName(varIdx), rhsId);
      equationCount++;
    }
  }

  // Lower top-level script statements (parameters, loop recurrences, algebraic equations)
  const lowerScriptStatements = (stmts: MatlabStatement[], inLoop: boolean): void => {
    for (const stmt of stmts) {
      if (stmt.kind === "assign") {
        if (!inLoop && paramSet.has(stmt.target)) {
          const val = evalScalarConstant(stmt.expr, constEnv) ?? 0.0;
          constEnv.set(stmt.target, val);
          const pIdx = getOrAddVar(stmt.target, VarType.Real, Variability.Parameter, Causality.Local, val);
          if (!parameterIndices.includes(pIdx)) parameterIndices.push(pIdx);
          continue;
        }

        // Initial scalar value before a loop (e.g., y = 0.0;)
        const initVal = !inLoop ? evalScalarConstant(stmt.expr, constEnv) : null;
        if (!inLoop && initVal !== null) {
          const sIdx = getOrAddVar(stmt.target, VarType.Real, Variability.Continuous, Causality.Local, initVal);
          if (!stateVarIndices.includes(sIdx)) {
            stateVarIndices.push(sIdx);
          }
          continue;
        }

        const existingIdx = variableMap.get(stmt.target);
        const varIdx =
          existingIdx !== undefined
            ? existingIdx
            : getOrAddVar(
                stmt.target,
                VarType.Real,
                inLoop ? Variability.Discrete : Variability.Continuous,
                Causality.Local,
                0.0,
              );

        const eulerTerm = inLoop ? extractEulerUpdateTerm(stmt.target, stmt.expr) : null;
        if (eulerTerm) {
          if (!stateVarIndices.includes(varIdx)) {
            stateVarIndices.push(varIdx);
          }
          const rhsId = lowerExpr(eulerTerm);
          builder.addEquation(EqKind.Simple, builder.addDer(varIdx), rhsId);
          equationCount++;
        } else {
          const rhsId = lowerExpr(stmt.expr);
          builder.addEquation(EqKind.Simple, builder.addName(varIdx), rhsId);
          equationCount++;
        }
      } else if (stmt.kind === "for") {
        lowerScriptStatements(stmt.body, true);
      } else if (stmt.kind === "while") {
        lowerScriptStatements(stmt.body, true);
      } else if (stmt.kind === "if") {
        lowerScriptStatements(stmt.thenBody, inLoop);
        for (const br of stmt.elseIfBranches) {
          lowerScriptStatements(br.body, inLoop);
        }
        lowerScriptStatements(stmt.elseBody, inLoop);
      }
    }
  };

  if (program.statements.length > 0) {
    // Also register any parameter names that were discovered in script statements
    for (const stmt of program.statements) {
      if (stmt.kind === "assign" && paramSet.has(stmt.target)) {
        const val = evalScalarConstant((stmt as MatlabAssignStmt).expr, constEnv) ?? 0.0;
        constEnv.set(stmt.target, val);
      }
    }
    lowerScriptStatements(program.statements, false);
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
