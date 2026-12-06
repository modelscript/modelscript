// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for SIMULA 67 (1967, Nygaard & Dahl).
 *
 * Lowers SIMULA 67 process state variables, simulation parameters, `INSPECT`
 * attribute updates, and `HOLD(dt)` / simulation clock rate equations into
 * `@modelscript/runtime`'s `DAEBuilder` (`IDaeBuilder`).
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
import { parseSimula67 } from "../parser/index.js";
import type { Simula67Expr, Simula67Program, Simula67Statement, Simula67VarDecl, Simula67VarType } from "../types.js";

/** Result returned by `lowerSimula67ToDae`. */
export interface Simula67DaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function mapVarType(simType: Simula67VarType): VarType {
  switch (simType) {
    case "INTEGER":
    case "REF":
      return VarType.Integer;
    case "BOOLEAN":
      return VarType.Boolean;
    case "TEXT":
    case "CHARACTER":
      return VarType.String;
    case "REAL":
    default:
      return VarType.Real;
  }
}

function evalConstantExpr(expr: Simula67Expr, constValues: Map<string, number>): number | null {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "boolean":
      return expr.value ? 1 : 0;
    case "ident":
      return constValues.get(expr.name) ?? constValues.get(expr.name.toUpperCase()) ?? null;
    case "unary": {
      const inner = evalConstantExpr(expr.operand, constValues);
      if (inner === null) return null;
      if (expr.op === "-") return -inner;
      if (expr.op === "+") return inner;
      return inner === 0 ? 1 : 0;
    }
    case "binary": {
      const left = evalConstantExpr(expr.left, constValues);
      const right = evalConstantExpr(expr.right, constValues);
      if (left === null || right === null) return null;
      switch (expr.op) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          return right !== 0 ? left / right : null;
        case "//":
          return right !== 0 ? Math.trunc(left / right) : null;
        case "**":
          return Math.pow(left, right);
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function isPureConstantExpr(expr: Simula67Expr): boolean {
  switch (expr.kind) {
    case "number":
    case "boolean":
      return true;
    case "unary":
      return isPureConstantExpr(expr.operand);
    case "binary":
      return isPureConstantExpr(expr.left) && isPureConstantExpr(expr.right);
    default:
      return false;
  }
}

/**
 * Lowers a parsed `Simula67Program` (or SIMULA 67 source string) into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerSimula67ToDae(
  programOrText: Simula67Program | string,
  dae?: IDaeBuilder,
): Simula67DaeLoweringResult {
  const program = typeof programOrText === "string" ? parseSimula67(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const constValues = new Map<string, number>();
  const varTypes = new Map<string, VarType>();
  const refTargets = new Map<string, string>();
  const assignCounts = new Map<string, number>();
  let equationCount = 0;

  const countAssignments = (stmts: Simula67Statement[], scopePrefix: string): void => {
    for (const stmt of stmts) {
      if (stmt.kind === "assign") {
        const key = stmt.objectRef
          ? `${stmt.objectRef}.${stmt.target}`
          : scopePrefix
            ? `${scopePrefix}.${stmt.target}`
            : stmt.target;
        assignCounts.set(key, (assignCounts.get(key) ?? 0) + 1);
      } else if (stmt.kind === "inspect") {
        const targetClass = refTargets.get(stmt.target) ?? "";
        countAssignments(stmt.body, targetClass);
        if (stmt.otherwise) countAssignments(stmt.otherwise, scopePrefix);
      } else if (stmt.kind === "if") {
        countAssignments(stmt.thenBranch, scopePrefix);
        countAssignments(stmt.elseBranch, scopePrefix);
      } else if (stmt.kind === "while" || stmt.kind === "for") {
        countAssignments(stmt.body, scopePrefix);
      } else if (stmt.kind === "block") {
        countAssignments(stmt.statements, scopePrefix);
      }
    }
  };

  for (const d of program.declarations) {
    if (d.varType === "REF" && d.refTarget) {
      refTargets.set(d.name, d.refTarget);
    }
  }
  for (const cls of program.classes) {
    countAssignments(cls.statements, cls.name);
  }
  countAssignments(program.statements, "");

  const getOrAddVar = (
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
  ): number => {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;

    const arenaExisting = builder.lookupVariable(name);
    if (arenaExisting !== -1) {
      variableMap.set(name, arenaExisting);
      varTypes.set(name, varType);
      return arenaExisting;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    varTypes.set(name, varType);
    return idx;
  };

  // Pre-collect initial constant assignments for parameter detection
  const singleConstAssigns = new Map<string, number>();
  const collectSingleConstAssigns = (stmts: Simula67Statement[], scopePrefix: string): void => {
    for (const stmt of stmts) {
      if (stmt.kind === "assign" && !stmt.isRefAssign) {
        const key = scopePrefix ? `${scopePrefix}.${stmt.target}` : stmt.target;
        if ((assignCounts.get(key) ?? 0) === 1 && isPureConstantExpr(stmt.expr)) {
          const val = evalConstantExpr(stmt.expr, constValues);
          if (val !== null) {
            singleConstAssigns.set(key, val);
            constValues.set(key, val);
          }
        }
      }
    }
  };

  for (const cls of program.classes) {
    collectSingleConstAssigns(cls.statements, cls.name);
  }
  collectSingleConstAssigns(program.statements, "");

  const registerDecl = (decl: Simula67VarDecl, qualifiedName: string): void => {
    const vType = mapVarType(decl.varType);
    const paramVal = singleConstAssigns.get(qualifiedName);
    let variability: Variability;
    if (decl.varType === "INTEGER" || decl.varType === "BOOLEAN" || decl.varType === "REF") {
      variability = Variability.Discrete;
    } else if (paramVal !== undefined) {
      variability = Variability.Parameter;
    } else {
      variability = Variability.Continuous;
    }

    const idx = getOrAddVar(qualifiedName, vType, variability, Causality.Local, paramVal ?? 0.0);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
  };

  for (const decl of program.declarations) {
    registerDecl(decl, decl.name);
  }
  for (const cls of program.classes) {
    for (const param of cls.params) {
      registerDecl(param, `${cls.name}.${param.name}`);
    }
    for (const decl of cls.declarations) {
      registerDecl(decl, `${cls.name}.${decl.name}`);
    }
  }

  const lowerExpr = (expr: Simula67Expr, scopePrefix: string, targetType: VarType = VarType.Real): number => {
    switch (expr.kind) {
      case "number":
        return expr.isInteger && targetType === VarType.Integer
          ? builder.addIntLiteral(Math.trunc(expr.value))
          : builder.addRealLiteral(expr.value);
      case "boolean":
        return builder.addBoolLiteral(expr.value);
      case "string":
        return builder.addStringLiteral(expr.value);
      case "ident": {
        const scopedName = scopePrefix ? `${scopePrefix}.${expr.name}` : expr.name;
        const varId = variableMap.has(scopedName)
          ? variableMap.get(scopedName)!
          : getOrAddVar(expr.name, targetType, Variability.Continuous, Causality.Local, 0.0);
        return builder.addName(varId);
      }
      case "member": {
        const clsName = refTargets.get(expr.object) ?? expr.object;
        const memName = `${clsName}.${expr.member}`;
        const varId = getOrAddVar(memName, targetType, Variability.Continuous, Causality.Local, 0.0);
        return builder.addName(varId);
      }
      case "new":
        return builder.addIntLiteral(1);
      case "unary": {
        const inner = lowerExpr(expr.operand, scopePrefix, targetType);
        if (expr.op === "-") return builder.addUnaryExpr(UnaryOp.Negate, inner);
        if (expr.op === "NOT") return builder.addUnaryExpr(UnaryOp.Not, inner);
        return inner;
      }
      case "binary": {
        const left = lowerExpr(expr.left, scopePrefix, targetType);
        const right = lowerExpr(expr.right, scopePrefix, targetType);
        const opMap: Record<string, BinOp> = {
          "+": BinOp.Add,
          "-": BinOp.Sub,
          "*": BinOp.Mul,
          "/": BinOp.Div,
          "//": BinOp.Div,
          "**": BinOp.Pow,
          AND: BinOp.And,
          OR: BinOp.Or,
          "=": BinOp.Eq,
          "<>": BinOp.Neq,
          "<": BinOp.Lt,
          "<=": BinOp.Lte,
          ">": BinOp.Gt,
          ">=": BinOp.Gte,
        };
        const binOp = opMap[expr.op] ?? BinOp.Add;
        return builder.addBinaryExpr(binOp, left, right);
      }
      case "call": {
        if (expr.args.length > 0) {
          return lowerExpr(expr.args[0]!, scopePrefix, targetType);
        }
        return builder.addRealLiteral(0.0);
      }
    }
  };

  let holdCounter = 0;

  const lowerStatements = (stmts: Simula67Statement[], scopePrefix: string): void => {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "assign": {
          const qualifiedTarget = stmt.objectRef
            ? `${refTargets.get(stmt.objectRef) ?? stmt.objectRef}.${stmt.target}`
            : scopePrefix
              ? `${scopePrefix}.${stmt.target}`
              : stmt.target;
          // Skip emitting an algebraic equation if this variable was already bound as a pure constant parameter
          if (singleConstAssigns.has(qualifiedTarget)) {
            continue;
          }
          const tType = varTypes.get(qualifiedTarget) ?? (stmt.isRefAssign ? VarType.Integer : VarType.Real);
          const varId = getOrAddVar(
            qualifiedTarget,
            tType,
            tType === VarType.Real ? Variability.Continuous : Variability.Discrete,
            Causality.Local,
            0.0,
          );
          const rhsId = lowerExpr(stmt.expr, scopePrefix, tType);
          builder.addEquation(EqKind.Simple, builder.addName(varId), rhsId);
          equationCount++;
          break;
        }
        case "hold": {
          holdCounter++;
          const label = scopePrefix ? `${scopePrefix}_hold_${holdCounter}` : `main_hold_${holdCounter}`;
          const dtConst = evalConstantExpr(stmt.durationExpr, constValues);
          const dtVarId = getOrAddVar(
            `${label}_dt`,
            VarType.Real,
            dtConst !== null ? Variability.Parameter : Variability.Continuous,
            Causality.Local,
            dtConst ?? 1.0,
          );
          if (dtConst !== null) {
            parameterIndices.push(dtVarId);
          } else {
            const dtRhs = lowerExpr(stmt.durationExpr, scopePrefix, VarType.Real);
            builder.addEquation(EqKind.Simple, builder.addName(dtVarId), dtRhs);
            equationCount++;
          }

          const phaseVarId = getOrAddVar(`${label}_phase`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
          stateVarIndices.push(phaseVarId);
          const rateExpr =
            dtConst !== null && dtConst > 0
              ? builder.addBinaryExpr(BinOp.Div, builder.addRealLiteral(1.0), builder.addName(dtVarId))
              : builder.addRealLiteral(1.0);
          builder.addEquation(EqKind.Simple, builder.addDer(phaseVarId), rateExpr);
          equationCount++;
          break;
        }
        case "inspect": {
          const inspectClass = refTargets.get(stmt.target) ?? scopePrefix;
          lowerStatements(stmt.body, inspectClass);
          if (stmt.otherwise) {
            lowerStatements(stmt.otherwise, scopePrefix);
          }
          break;
        }
        case "if":
          lowerStatements(stmt.thenBranch, scopePrefix);
          lowerStatements(stmt.elseBranch, scopePrefix);
          break;
        case "while":
        case "for":
          lowerStatements(stmt.body, scopePrefix);
          break;
        case "block":
          lowerStatements(stmt.statements, scopePrefix);
          break;
        case "activate":
        case "passivate":
        case "call":
          break;
      }
    }
  };

  // Emit continuous simulation clock `sim_time` with `der(sim_time) = 1.0`
  if (program.isSimulationBlock || program.holdStatements.length > 0) {
    const simTimeId = getOrAddVar("sim_time", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    stateVarIndices.push(simTimeId);
    builder.addEquation(EqKind.Simple, builder.addDer(simTimeId), builder.addRealLiteral(1.0));
    equationCount++;
  }

  for (const cls of program.classes) {
    lowerStatements(cls.statements, cls.name);
  }
  lowerStatements(program.statements, "");

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
