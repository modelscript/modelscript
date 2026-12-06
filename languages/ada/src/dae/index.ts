// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for Ada 83 / Ada 95 numeric constants,
 * state variables, subprogram parameters, and assignment equations.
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
import { parseAda } from "../parser/index.js";
import type { AdaExpr, AdaPackageUnit, AdaProgram, AdaStatement, AdaSubprogram, AdaTypeDecl } from "../types.js";

export interface AdaDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function inferVarType(typeName: string, typeMap: Map<string, AdaTypeDecl>): VarType {
  const lower = typeName.toLowerCase();
  if (lower === "boolean") return VarType.Boolean;
  if (
    lower === "integer" ||
    lower === "natural" ||
    lower === "positive" ||
    lower === "short_integer" ||
    lower === "long_integer"
  ) {
    return VarType.Integer;
  }
  if (lower === "string") return VarType.String;
  const custom = typeMap.get(lower);
  if (custom !== undefined) {
    if (custom.digits !== undefined || custom.delta !== undefined) {
      return VarType.Real;
    }
    if (custom.baseType !== undefined) {
      return inferVarType(custom.baseType, typeMap);
    }
    if (custom.enumLiterals !== undefined) {
      return VarType.Enumeration;
    }
  }
  return VarType.Real;
}

function evalStartNumber(val: number | boolean | undefined): number {
  if (typeof val === "number") return val;
  if (typeof val === "boolean") return val ? 1 : 0;
  return 0.0;
}

/**
 * Lowers a parsed {@link AdaProgram} or Ada source string directly into
 * `@modelscript/runtime`'s `IDaeBuilder` linear memory arena.
 */
export function lowerAdaToDae(programOrText: AdaProgram | string, dae?: IDaeBuilder): AdaDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseAda(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const typeMap = new Map<string, AdaTypeDecl>();
  let equationCount = 0;

  const collectTypes = (types: AdaTypeDecl[]): void => {
    for (const td of types) {
      typeMap.set(td.name.toLowerCase(), td);
    }
  };

  collectTypes(program.typeDecls);
  for (const pkg of program.packages) {
    collectTypes(pkg.typeDecls);
    for (const sub of pkg.subprograms) collectTypes(sub.typeDecls);
    for (const t of pkg.tasks) collectTypes(t.typeDecls);
  }
  for (const sub of program.subprograms) collectTypes(sub.typeDecls);
  for (const t of program.tasks) collectTypes(t.typeDecls);

  const getOrAddVar = (
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): { idx: number; created: boolean } => {
    const existingMapped = variableMap.get(name);
    if (existingMapped !== undefined) {
      return { idx: existingMapped, created: false };
    }
    const caseHit = Array.from(variableMap.entries()).find(([k]) => k.toLowerCase() === name.toLowerCase());
    if (caseHit !== undefined) {
      return { idx: caseHit[1], created: false };
    }
    const existingArena = builder.lookupVariable(name);
    if (existingArena !== -1) {
      variableMap.set(name, existingArena);
      return { idx: existingArena, created: false };
    }
    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    return { idx, created: true };
  };

  const lowerExpr = (expr: AdaExpr): number => {
    switch (expr.kind) {
      case "number":
        return expr.isReal ? builder.addRealLiteral(expr.value) : builder.addIntLiteral(expr.value);
      case "boolean":
        return builder.addBoolLiteral(expr.value);
      case "string":
        return builder.addStringLiteral(expr.value);
      case "ident": {
        const lower = expr.name.toLowerCase();
        if (lower === "pi") return builder.addRealLiteral(Math.PI);
        if (lower === "e") return builder.addRealLiteral(Math.E);
        const { idx, created } = getOrAddVar(expr.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        if (created) stateVarIndices.push(idx);
        return builder.addName(idx);
      }
      case "attribute": {
        const prefixLower = expr.prefix.toLowerCase();
        const attrLower = expr.attribute.toLowerCase();
        const td = typeMap.get(prefixLower);
        if (td !== undefined) {
          if (attrLower === "first" && td.rangeLow !== undefined) {
            return builder.addRealLiteral(td.rangeLow);
          }
          if (attrLower === "last" && td.rangeHigh !== undefined) {
            return builder.addRealLiteral(td.rangeHigh);
          }
        }
        const { idx } = getOrAddVar(
          `${expr.prefix}_${expr.attribute}`,
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          0.0,
        );
        return builder.addName(idx);
      }
      case "unary": {
        const operand = lowerExpr(expr.operand);
        if (expr.op === "-") return builder.addUnaryExpr(UnaryOp.Negate, operand);
        if (expr.op === "not") return builder.addUnaryExpr(UnaryOp.Not, operand);
        if (expr.op === "abs") {
          const fnId = builder.lookupVariable("abs");
          const callNameId = fnId !== -1 ? fnId : 0;
          void callNameId;
          return builder.addCall(0, operand, 1);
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
          case "and":
            return builder.addBinaryExpr(BinOp.And, left, right);
          case "or":
            return builder.addBinaryExpr(BinOp.Or, left, right);
          case "=":
            return builder.addBinaryExpr(BinOp.Eq, left, right);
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
          default:
            return builder.addBinaryExpr(BinOp.Add, left, right);
        }
      }
      case "call": {
        const calleeLower = expr.callee.toLowerCase();
        if (calleeLower === "der" && expr.args.length === 1) {
          const arg = expr.args[0];
          if (arg !== undefined && arg.kind === "ident") {
            const { idx, created } = getOrAddVar(arg.name, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
            if (created) stateVarIndices.push(idx);
            return builder.addDer(idx);
          }
        }
        const argExprIds: number[] = [];
        for (const arg of expr.args) {
          argExprIds.push(lowerExpr(arg));
        }
        const firstArg = argExprIds[0] ?? 0;
        return builder.addCall(0, firstArg, argExprIds.length);
      }
    }
  };

  const registerDecls = (decls: AdaProgram["declarations"]): void => {
    for (const decl of decls) {
      const vt = inferVarType(decl.typeName, typeMap);
      const startVal = evalStartNumber(decl.initialValue);
      if (decl.isConstant) {
        const { idx, created } = getOrAddVar(decl.name, vt, Variability.Parameter, Causality.Local, startVal);
        if (created) parameterIndices.push(idx);
      } else {
        const variability = vt === VarType.Real ? Variability.Continuous : Variability.Discrete;
        const { idx, created } = getOrAddVar(decl.name, vt, variability, Causality.Local, startVal);
        if (created) stateVarIndices.push(idx);
      }
    }
  };

  const registerSubprogramDecls = (sub: AdaSubprogram): void => {
    for (const param of sub.params) {
      const vt = inferVarType(param.typeName, typeMap);
      const causality =
        param.mode === "in" ? Causality.Input : param.mode === "out" ? Causality.Output : Causality.Local;
      const variability = vt === VarType.Real ? Variability.Continuous : Variability.Discrete;
      const { idx } = getOrAddVar(param.name, vt, variability, causality, 0.0);
      if (param.mode === "out" && !stateVarIndices.includes(idx)) {
        stateVarIndices.push(idx);
      }
    }
    registerDecls(sub.declarations);
  };

  const lowerStatements = (stmts: AdaStatement[]): void => {
    for (const stmt of stmts) {
      if (stmt.kind === "assignment") {
        const rhsId = lowerExpr(stmt.expr);
        const targetLower = stmt.target.toLowerCase();
        let lhsId: number;

        // Detect derivative naming conventions (e.g. der_Pitch or Pitch_dot)
        let baseStateName: string | undefined;
        if (targetLower.startsWith("der_") && stmt.target.length > 4) {
          baseStateName = stmt.target.slice(4);
        } else if (targetLower.endsWith("_dot") && stmt.target.length > 4) {
          baseStateName = stmt.target.slice(0, -4);
        }

        const matchedState =
          baseStateName !== undefined
            ? Array.from(variableMap.entries()).find(([k]) => k.toLowerCase() === baseStateName.toLowerCase())
            : undefined;

        if (matchedState !== undefined) {
          lhsId = builder.addDer(matchedState[1]);
        } else {
          const { idx, created } = getOrAddVar(stmt.target, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          if (created) stateVarIndices.push(idx);
          lhsId = builder.addName(idx);
        }

        builder.addEquation(EqKind.Simple, lhsId, rhsId);
        equationCount++;
      } else if (stmt.kind === "if") {
        lowerStatements(stmt.thenBranch);
        for (const b of stmt.elsifBranches) lowerStatements(b.body);
        lowerStatements(stmt.elseBranch);
      } else if (stmt.kind === "loop") {
        lowerStatements(stmt.body);
      }
    }
  };

  const lowerPackage = (pkg: AdaPackageUnit): void => {
    registerDecls(pkg.declarations);
    for (const sub of pkg.subprograms) {
      registerSubprogramDecls(sub);
    }
    for (const t of pkg.tasks) {
      registerDecls(t.declarations);
      for (const sub of t.subprograms) registerSubprogramDecls(sub);
    }
    lowerStatements(pkg.statements);
    for (const sub of pkg.subprograms) {
      lowerStatements(sub.statements);
    }
    for (const t of pkg.tasks) {
      lowerStatements(t.statements);
      for (const sub of t.subprograms) lowerStatements(sub.statements);
    }
  };

  for (const pkg of program.packages) {
    lowerPackage(pkg);
  }
  registerDecls(program.declarations);
  for (const sub of program.subprograms) {
    registerSubprogramDecls(sub);
  }
  for (const t of program.tasks) {
    registerDecls(t.declarations);
    for (const sub of t.subprograms) registerSubprogramDecls(sub);
  }

  lowerStatements(program.statements);
  for (const sub of program.subprograms) {
    lowerStatements(sub.statements);
  }
  for (const t of program.tasks) {
    lowerStatements(t.statements);
    for (const sub of t.subprograms) lowerStatements(sub.statements);
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
