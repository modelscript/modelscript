// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Direct Linear-Memory DAE Arena Lowering for AMPL Models.
 *
 * Compiles instantiated optimization variables, multi-objectives (preserving min/max sense),
 * bounded equality/inequality constraints, and complementarity constraints directly into
 * ModelScript's zero-GC WebAssembly DAEBuilder optimization side-tables.
 */

import {
  BinOp,
  Causality,
  ConstraintKind,
  DAEBuilder,
  DaeObjectiveSense,
  FLAG_VAR_BINARY,
  UnaryOp,
  Variability,
  VarType,
} from "@modelscript/runtime";
import { ensureBuiltInAmplLibraryRegistered, lookupAmplModelSchema } from "../catalog/library-package-adapter.js";
import type { AmplExpr, FlatExpression, InstantiatedProblem } from "../types.js";

export interface AmplDaeOptions {
  builder?: DAEBuilder | undefined;
}

/**
 * Resolves parameter defaults for an AMPL model from `@modelscript/ampl-std-lib`,
 * merging any user-specified named overrides over the cleanroom schema defaults.
 */
export function resolveAmplSchemaParamDefaults(
  modelName: string,
  overrides: Record<string, number> = {},
): Record<string, number> {
  ensureBuiltInAmplLibraryRegistered();
  const resolved: Record<string, number> = {};
  const schema = lookupAmplModelSchema(modelName);
  if (schema) {
    for (const p of schema.parameters) {
      if (typeof p.defaultValue === "number" && Number.isFinite(p.defaultValue)) {
        resolved[p.key] = p.defaultValue;
      }
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (Number.isFinite(v)) {
      resolved[k] = v;
    }
  }
  return resolved;
}

function lowerNonlinearExpr(dae: DAEBuilder, node: AmplExpr, daeVarIdsByName: Map<string, number>): number {
  switch (node.kind) {
    case "number":
      return dae.addRealLiteral(node.value);
    case "identifier": {
      const vId = daeVarIdsByName.get(node.name);
      return vId !== undefined ? dae.addName(vId) : dae.addRealLiteral(0);
    }
    case "subscript": {
      const idxParts = node.indices.map((idx) =>
        idx.kind === "number"
          ? String(idx.value)
          : idx.kind === "string"
            ? idx.value
            : idx.kind === "identifier"
              ? idx.name
              : "",
      );
      const key = `${node.name}[${idxParts.join(",")}]`;
      const vId = daeVarIdsByName.get(key) ?? daeVarIdsByName.get(node.name);
      return vId !== undefined ? dae.addName(vId) : dae.addRealLiteral(0);
    }
    case "unary": {
      const inner = lowerNonlinearExpr(dae, node.expr, daeVarIdsByName);
      if (node.op === "-") return dae.addUnaryExpr(UnaryOp.Negate, inner);
      if (node.op === "not" || node.op === "!") return dae.addUnaryExpr(UnaryOp.Not, inner);
      return inner;
    }
    case "binary": {
      const l = lowerNonlinearExpr(dae, node.left, daeVarIdsByName);
      const r = lowerNonlinearExpr(dae, node.right, daeVarIdsByName);
      switch (node.op) {
        case "+":
          return dae.addBinaryExpr(BinOp.Add, l, r);
        case "-":
          return dae.addBinaryExpr(BinOp.Sub, l, r);
        case "*":
          return dae.addBinaryExpr(BinOp.Mul, l, r);
        case "/":
          return dae.addBinaryExpr(BinOp.Div, l, r);
        case "^":
        case "**":
          return dae.addBinaryExpr(BinOp.Pow, l, r);
        case "<":
          return dae.addBinaryExpr(BinOp.Lt, l, r);
        case "<=":
          return dae.addBinaryExpr(BinOp.Lte, l, r);
        case ">":
          return dae.addBinaryExpr(BinOp.Gt, l, r);
        case ">=":
          return dae.addBinaryExpr(BinOp.Gte, l, r);
        case "==":
        case "=":
          return dae.addBinaryExpr(BinOp.Eq, l, r);
        case "!=":
        case "<>":
          return dae.addBinaryExpr(BinOp.Neq, l, r);
        case "and":
          return dae.addBinaryExpr(BinOp.And, l, r);
        case "or":
          return dae.addBinaryExpr(BinOp.Or, l, r);
        default:
          return dae.addBinaryExpr(BinOp.Add, l, r);
      }
    }
    case "call": {
      const args = node.args.map((a) => lowerNonlinearExpr(dae, a, daeVarIdsByName));
      return dae.addCallExpr(dae.interner.intern(node.fn), args);
    }
    case "if_then_else": {
      const cond = lowerNonlinearExpr(dae, node.condition, daeVarIdsByName);
      const thenId = lowerNonlinearExpr(dae, node.thenExpr, daeVarIdsByName);
      const elseId = lowerNonlinearExpr(dae, node.elseExpr, daeVarIdsByName);
      return dae.addIfElseExpr(cond, thenId, elseId);
    }
    default:
      return dae.addRealLiteral(0);
  }
}

function lowerFlatExpr(
  dae: DAEBuilder,
  expr: FlatExpression,
  daeVarIds: Map<number, number>,
  daeVarIdsByName: Map<string, number>,
): number {
  let accId = dae.addRealLiteral(expr.constant);
  for (const term of expr.linearTerms) {
    const vId = daeVarIds.get(term.varId);
    if (vId !== undefined) {
      const termExpr = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(term.coeff), dae.addName(vId));
      accId = dae.addBinaryExpr(BinOp.Add, accId, termExpr);
    }
  }
  if (expr.nonlinearTree) {
    const nlId = lowerNonlinearExpr(dae, expr.nonlinearTree, daeVarIdsByName);
    accId = dae.addBinaryExpr(BinOp.Add, accId, nlId);
  } else if (expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      const v1 = daeVarIds.get(qt.var1Id);
      const v2 = daeVarIds.get(qt.var2Id);
      if (v1 !== undefined && v2 !== undefined) {
        const prod = dae.addBinaryExpr(BinOp.Mul, dae.addName(v1), dae.addName(v2));
        const scaled = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(qt.coeff), prod);
        accId = dae.addBinaryExpr(BinOp.Add, accId, scaled);
      }
    }
  }
  return accId;
}

export function lowerAmplToDae(problem: InstantiatedProblem, options?: AmplDaeOptions): DAEBuilder {
  ensureBuiltInAmplLibraryRegistered();
  const safeName = (problem.name || "AmplModel").replace(/[^a-zA-Z0-9_]/g, "_");
  const dae = options?.builder ?? new DAEBuilder(undefined, safeName);

  // 1. Declare Variables in DAE Arena (with exact types, binary flag, and min/max bounds)
  const daeVarIds = new Map<number, number>();
  const daeVarIdsByName = new Map<string, number>();
  for (const v of problem.variables) {
    const varType = v.type === "integer" || v.type === "binary" ? VarType.Integer : VarType.Real;
    const flags = v.type === "binary" ? FLAG_VAR_BINARY : 0;
    const vId = dae.addVariable(v.name, varType, Variability.Continuous, Causality.Local, v.initVal ?? 0.0, flags);
    if (Number.isFinite(v.lb)) {
      dae.setVarAttr(vId, "min", dae.addRealLiteral(v.lb));
    }
    if (Number.isFinite(v.ub)) {
      dae.setVarAttr(vId, "max", dae.addRealLiteral(v.ub));
    }
    daeVarIds.set(v.id, vId);
    daeVarIdsByName.set(v.name, vId);
  }

  // 2. Lower Objectives directly into WASM optimization side-table (preserving min/max sense)
  const objectives = problem.objectives && problem.objectives.length > 0 ? problem.objectives : [problem.objective];
  for (const obj of objectives) {
    const objExprId = lowerFlatExpr(dae, obj.expr, daeVarIds, daeVarIdsByName);
    const sense = obj.direction === "maximize" ? DaeObjectiveSense.Maximize : DaeObjectiveSense.Minimize;
    dae.optimization.addObjective(objExprId, -1, sense);
  }

  // 3. Lower Constraints directly into WASM optimization side-table (no fake _slack_* variables)
  for (const con of problem.constraints) {
    if (con.dropped) continue;
    const exprId = lowerFlatExpr(dae, con.expr, daeVarIds, daeVarIdsByName);
    dae.optimization.addConstraint(exprId, con.lb, con.ub, ConstraintKind.Algebraic);

    if (con.complements) {
      const compExprId = lowerFlatExpr(dae, con.complements.expr, daeVarIds, daeVarIdsByName);
      dae.optimization.addComplementarity(exprId, compExprId);
    }
  }

  return dae;
}
