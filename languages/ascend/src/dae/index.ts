// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct linear-memory DAE arena lowering for `@modelscript/ascend`.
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
import { parseAscend } from "../parser/index.js";
import type { AscendBinaryOp, AscendExpr, AscendModel, AscendProgram } from "../types.js";

export interface AscendDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

interface BuilderWithInterner extends IDaeBuilder {
  interner?: { intern: (s: string) => number } | undefined;
}

function inferVarType(typeName: string): VarType {
  const lower = typeName.toLowerCase();
  if (lower === "integer" || lower === "integer_constant" || lower === "symbol") {
    return VarType.Integer;
  }
  if (lower === "boolean" || lower === "boolean_constant") {
    return VarType.Boolean;
  }
  return VarType.Real;
}

function mapBinOp(op: AscendBinaryOp): BinOp {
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
    case "**":
      return BinOp.Pow;
    case "AND":
      return BinOp.And;
    case "OR":
      return BinOp.Or;
    case "=":
    case "==":
      return BinOp.Eq;
    case "!=":
      return BinOp.Neq;
    case "<":
      return BinOp.Lt;
    case "<=":
      return BinOp.Lte;
    case ">":
      return BinOp.Gt;
    case ">=":
      return BinOp.Gte;
  }
}

function collectModelStateVars(model: AscendModel): Set<string> {
  const stateVars = new Set<string>();
  for (const eq of model.equations) {
    for (const s of eq.stateVars) {
      stateVars.add(s);
    }
  }
  return stateVars;
}

/**
 * Lowers an ASCEND source text or parsed {@link AscendProgram} into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerAscendToDae(programOrText: AscendProgram | string, dae?: IDaeBuilder): AscendDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseAscend(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const seenStateVars = new Set<number>();
  const seenParams = new Set<number>();
  let equationCount = 0;

  const multiModel = program.models.length > 1;

  function qualify(modelName: string, varName: string): string {
    return multiModel ? `${modelName}.${varName}` : varName;
  }

  function getOrAddVar(
    scopedName: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
  ): number {
    const existingMapped = variableMap.get(scopedName);
    if (existingMapped !== undefined) return existingMapped;

    const existingInBuilder = builder.lookupVariable(scopedName);
    if (existingInBuilder !== -1) {
      variableMap.set(scopedName, existingInBuilder);
      return existingInBuilder;
    }

    const idx = builder.addVariable(scopedName, varType, variability, causality, startVal);
    variableMap.set(scopedName, idx);
    return idx;
  }

  function resolveScopedName(model: AscendModel, rawName: string): string {
    const aliasDecl = model.declarations.find(
      (d) => d.kind === "ALIASES" && d.names.includes(rawName) && d.targetAlias,
    );
    const targetName = aliasDecl?.targetAlias ?? rawName;
    return qualify(model.name, targetName);
  }

  function lowerExpr(model: AscendModel, expr: AscendExpr): number {
    switch (expr.kind) {
      case "number":
        return builder.addRealLiteral(expr.value);

      case "boolean":
        return builder.addBoolLiteral(expr.value);

      case "string":
        return builder.addStringLiteral(expr.value);

      case "ident": {
        const scoped = resolveScopedName(model, expr.name);
        const startVal = model.initialValues.get(expr.name) ?? 0.0;
        const varId = getOrAddVar(scoped, VarType.Real, Variability.Continuous, Causality.Local, startVal);
        return builder.addName(varId);
      }

      case "unary": {
        const operandId = lowerExpr(model, expr.operand);
        if (expr.op === "+") return operandId;
        if (expr.op === "NOT") return builder.addUnaryExpr(UnaryOp.Not, operandId);
        return builder.addUnaryExpr(UnaryOp.Negate, operandId);
      }

      case "binary": {
        const leftId = lowerExpr(model, expr.left);
        const rightId = lowerExpr(model, expr.right);
        return builder.addBinaryExpr(mapBinOp(expr.op), leftId, rightId);
      }

      case "call": {
        if (expr.callee.toLowerCase() === "der" && expr.args.length === 1) {
          const arg = expr.args[0];
          if (arg?.kind === "ident") {
            const scoped = resolveScopedName(model, arg.name);
            const startVal = model.initialValues.get(arg.name) ?? 0.0;
            const varId = getOrAddVar(scoped, VarType.Real, Variability.Continuous, Causality.Local, startVal);
            if (!seenStateVars.has(varId)) {
              seenStateVars.add(varId);
              stateVarIndices.push(varId);
            }
            return builder.addDer(varId);
          }
        }

        const firstArg = expr.args[0] ? lowerExpr(model, expr.args[0]) : builder.addRealLiteral(0.0);
        for (let i = 1; i < expr.args.length; i++) {
          const argExpr = expr.args[i];
          if (argExpr) {
            lowerExpr(model, argExpr);
          }
        }
        const bWithInterner = builder as BuilderWithInterner;
        const funcId = bWithInterner.interner ? bWithInterner.interner.intern(expr.callee) : 0;
        return builder.addCall(funcId, firstArg, expr.args.length);
      }

      case "subscript": {
        if (expr.target.kind === "ident") {
          const suffix = expr.indices
            .map((idx) => (idx.kind === "number" ? idx.raw : idx.kind === "ident" ? idx.name : "0"))
            .join("_");
          const scoped = qualify(model.name, `${expr.target.name}_${suffix}`);
          const varId = getOrAddVar(scoped, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          return builder.addName(varId);
        }
        return lowerExpr(model, expr.target);
      }
    }
  }

  for (const model of program.models) {
    const modelStateNames = collectModelStateVars(model);

    for (const decl of model.declarations) {
      if (decl.kind === "ALIASES") continue;
      const varType = inferVarType(decl.typeName);

      for (const name of decl.names) {
        const isFixed = model.fixedVars.has(name);
        const isState = modelStateNames.has(name);
        const startVal = model.initialValues.get(name) ?? decl.defaultValue ?? 0.0;

        let variability: Variability;
        let causality: Causality;

        if (decl.isConstant) {
          variability = Variability.Constant;
          causality = Causality.Local;
        } else if (isFixed) {
          variability = Variability.Parameter;
          causality = Causality.Input;
        } else if (varType !== VarType.Real) {
          variability = Variability.Discrete;
          causality = Causality.Local;
        } else {
          variability = Variability.Continuous;
          causality = Causality.Local;
        }

        const scoped = qualify(model.name, name);
        const varId = getOrAddVar(scoped, varType, variability, causality, startVal);

        if ((variability === Variability.Parameter || variability === Variability.Constant) && !seenParams.has(varId)) {
          seenParams.add(varId);
          parameterIndices.push(varId);
        }
        if (isState && !seenStateVars.has(varId)) {
          seenStateVars.add(varId);
          stateVarIndices.push(varId);
        }
      }
    }

    for (const eq of model.equations) {
      const lhsId = lowerExpr(model, eq.lhs);
      const rhsId = lowerExpr(model, eq.rhs);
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
