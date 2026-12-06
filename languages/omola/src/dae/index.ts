// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for OMOLA (Lund University, 1989).
 *
 * Translates OMOLA `PARAMETER`, `TERMINAL`, `VARIABLE`, and `EQUATION` declarations
 * (including derivative prime notation `x' = ...` via `addDer`) directly into
 * `@modelscript/runtime`'s `DAEBuilder` linear-memory arena.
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
import { parseOmola } from "../parser/index.js";
import type { OmolaBinaryOp, OmolaExpr, OmolaProgram } from "../types.js";

export interface OmolaDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function evalConstExpr(expr: OmolaExpr | undefined, env: Map<string, number>): number | undefined {
  if (!expr) return undefined;
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "boolean":
      return expr.value ? 1 : 0;
    case "ident":
      return env.get(expr.name);
    case "unary": {
      const inner = evalConstExpr(expr.operand, env);
      if (inner === undefined) return undefined;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return inner === 0 ? 1 : 0;
    }
    case "binary": {
      const l = evalConstExpr(expr.left, env);
      const r = evalConstExpr(expr.right, env);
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

function inferVarType(baseType: string | undefined, expr?: OmolaExpr): VarType {
  const lower = baseType?.toLowerCase();
  if (lower === "integer" || lower === "int") return VarType.Integer;
  if (lower === "boolean" || lower === "bool") return VarType.Boolean;
  if (lower === "string") return VarType.String;
  if (expr?.kind === "boolean") return VarType.Boolean;
  return VarType.Real;
}

function mapBinaryOp(op: OmolaBinaryOp): BinOp {
  switch (op) {
    case "+":
      return BinOp.Add;
    case "-":
      return BinOp.Sub;
    case "*":
      return BinOp.Mul;
    case "/":
      return BinOp.Div;
    case "^":
      return BinOp.Pow;
    case "=":
      return BinOp.Eq;
    case "<>":
      return BinOp.Neq;
    case "<":
      return BinOp.Lt;
    case "<=":
      return BinOp.Lte;
    case ">":
      return BinOp.Gt;
    case ">=":
      return BinOp.Gte;
    case "AND":
      return BinOp.And;
    case "OR":
      return BinOp.Or;
  }
}

/**
 * Lowers an OMOLA program or source string into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerOmolaToDae(programOrText: OmolaProgram | string, dae?: IDaeBuilder): OmolaDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseOmola(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const stateVarSet = new Set<number>();
  const parameterIndices: number[] = [];
  const constEnv = new Map<string, number>([
    ["PI", Math.PI],
    ["pi", Math.PI],
  ]);
  let equationCount = 0;

  const qualifyNames = program.classes.length > 1;
  const qualify = (className: string, symbolName: string): string =>
    qualifyNames ? `${className}.${symbolName}` : symbolName;

  const getOrAddVar = (
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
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

  const recordStateVar = (varId: number): void => {
    if (!stateVarSet.has(varId)) {
      stateVarSet.add(varId);
      stateVarIndices.push(varId);
    }
  };

  for (const cls of program.classes) {
    // 1. Register PARAMETER declarations
    for (const param of cls.parameters) {
      const qName = qualify(cls.name, param.name);
      const val = param.value ?? evalConstExpr(param.expr, constEnv) ?? 0.0;
      constEnv.set(param.name, val);
      constEnv.set(qName, val);
      const varType = inferVarType(param.baseType, param.expr);
      const idx = getOrAddVar(qName, varType, Variability.Parameter, Causality.Local, val);
      parameterIndices.push(idx);
    }

    // 2. Register TERMINAL declarations
    for (const term of cls.terminals) {
      const qName = qualify(cls.name, term.name);
      const causality =
        term.causality === "input" ? Causality.Input : term.causality === "output" ? Causality.Output : Causality.Local;
      const varType = inferVarType(term.baseType, term.expr);
      const startVal = evalConstExpr(term.expr, constEnv) ?? 0.0;
      getOrAddVar(qName, varType, Variability.Continuous, causality, startVal);
    }

    // 3. Register VARIABLE declarations
    for (const variable of cls.variables) {
      const qName = qualify(cls.name, variable.name);
      const variability = variable.variability === "discrete" ? Variability.Discrete : Variability.Continuous;
      const varType = inferVarType(variable.baseType, variable.expr);
      const startVal = variable.startValue ?? evalConstExpr(variable.expr, constEnv) ?? 0.0;
      getOrAddVar(qName, varType, variability, Causality.Local, startVal);
    }

    const lowerExpr = (expr: OmolaExpr): number => {
      switch (expr.kind) {
        case "number":
          return builder.addRealLiteral(expr.value);

        case "boolean":
          return builder.addBoolLiteral(expr.value);

        case "string":
          return builder.addStringLiteral(expr.value);

        case "ident": {
          const qName = qualify(cls.name, expr.name);
          const varId = getOrAddVar(qName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          return builder.addName(varId);
        }

        case "der": {
          const qName = qualify(cls.name, expr.varName);
          const varId = getOrAddVar(qName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          recordStateVar(varId);
          let derExprId = builder.addDer(varId);
          for (let order = 2; order <= expr.order; order++) {
            derExprId = builder.addExpression(ExprKind.Der, derExprId);
          }
          return derExprId;
        }

        case "member": {
          const memberName = qualify(cls.name, `${expr.object}.${expr.member}`);
          const varId = getOrAddVar(memberName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          return builder.addName(varId);
        }

        case "unary": {
          const operandId = lowerExpr(expr.operand);
          if (expr.op === "+") return operandId;
          if (expr.op === "NOT") return builder.addUnaryExpr(UnaryOp.Not, operandId);
          return builder.addUnaryExpr(UnaryOp.Negate, operandId);
        }

        case "binary": {
          const leftId = lowerExpr(expr.left);
          const rightId = lowerExpr(expr.right);
          return builder.addBinaryExpr(mapBinaryOp(expr.op), leftId, rightId);
        }

        case "call": {
          if (expr.callee.toUpperCase() === "DER" && expr.args.length === 1) {
            const arg = expr.args[0]!;
            if (arg.kind === "ident") {
              const qName = qualify(cls.name, arg.name);
              const varId = getOrAddVar(qName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
              recordStateVar(varId);
              return builder.addDer(varId);
            }
            return builder.addExpression(ExprKind.Der, lowerExpr(arg));
          }
          const argIds = expr.args.map(lowerExpr);
          const firstArg = argIds[0] ?? 0xffffffff;
          return builder.addCall(0, firstArg, argIds.length);
        }
      }
    };

    // 4. Lower EQUATION section
    for (const eq of cls.equations) {
      const lhsId = lowerExpr(eq.lhs);
      const rhsId = lowerExpr(eq.rhs);
      builder.addEquation(EqKind.Simple, lhsId, rhsId);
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
