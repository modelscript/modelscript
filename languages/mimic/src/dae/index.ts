// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for MIMIC / MIDAS (1963–1965, Wright-Patterson AFB).
 *
 * Lowers `CON` constants, `PAR` parameters, MIDAS operational blocks (`ADD`, `SUB`,
 * `MPY`, `DIV`, `NEG`, `FNC`, `INT`), and MIMIC algebraic expressions directly into
 * `@modelscript/runtime`'s `DAEBuilder` (`IDaeBuilder`) linear memory arena.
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
import { parseMimic } from "../parser/index.js";
import type { MimicExpr, MimicProgram } from "../types.js";

export interface MimicDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function evalConstExpr(expr: MimicExpr, env: Map<string, number>): number {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "ident":
      return env.get(expr.name.toUpperCase()) ?? 0.0;
    case "unary": {
      const val = evalConstExpr(expr.operand, env);
      return expr.op === "-" ? -val : val;
    }
    case "binary": {
      const l = evalConstExpr(expr.left, env);
      const r = evalConstExpr(expr.right, env);
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : 0.0;
        default:
          return 0.0;
      }
    }
    case "call":
      return expr.args.length > 0 ? evalConstExpr(expr.args[0]!, env) : 0.0;
  }
}

/**
 * Lowers a parsed `MimicProgram` or raw MIMIC/MIDAS source text into an `IDaeBuilder` arena.
 */
export function lowerMimicToDae(programOrText: MimicProgram | string, dae?: IDaeBuilder): MimicDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseMimic(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const constEnv = new Map<string, number>([["PI", Math.PI]]);
  let equationCount = 0;

  function getOrAddVar(
    name: string,
    variability: Variability = Variability.Continuous,
    startVal: number = 0.0,
    causality: Causality = Causality.Local,
    varType: VarType = VarType.Real,
  ): number {
    const key = name.toUpperCase();
    const mapped = variableMap.get(key);
    if (mapped !== undefined) return mapped;

    const existing = builder.lookupVariable(key);
    if (existing !== -1) {
      variableMap.set(key, existing);
      return existing;
    }

    const idx = builder.addVariable(key, varType, variability, causality, startVal);
    variableMap.set(key, idx);
    return idx;
  }

  function lowerExpr(expr: MimicExpr): number {
    switch (expr.kind) {
      case "number":
        return builder.addRealLiteral(expr.value);

      case "ident": {
        const key = expr.name.toUpperCase();
        if (key === "PI") return builder.addRealLiteral(Math.PI);
        const causality = key === "T" || key === "TIME" ? Causality.Input : Causality.Local;
        const varId = getOrAddVar(key, Variability.Continuous, constEnv.get(key) ?? 0.0, causality);
        return builder.addName(varId);
      }

      case "unary": {
        const inner = lowerExpr(expr.operand);
        return expr.op === "-" ? builder.addUnaryExpr(UnaryOp.Negate, inner) : inner;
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
          default:
            return builder.addRealLiteral(0.0);
        }
      }

      case "call": {
        if (expr.args.length > 0) {
          return lowerExpr(expr.args[0]!);
        }
        return builder.addRealLiteral(0.0);
      }
    }
  }

  // 1. Register CON constants and PAR parameters
  for (const con of program.constants) {
    constEnv.set(con.name, con.value);
    const idx = getOrAddVar(con.name, Variability.Constant, con.value);
    parameterIndices.push(idx);
  }
  for (const par of program.parameters) {
    constEnv.set(par.name, par.value);
    const idx = getOrAddVar(par.name, Variability.Parameter, par.value);
    parameterIndices.push(idx);
  }

  // 2. Pre-register state variables introduced by INT(deriv, ic) so feedback references bind to state IC
  for (const eq of program.equations) {
    if (eq.kind === "assignment" && eq.expr.kind === "call" && eq.expr.callee === "INT" && eq.expr.args.length >= 2) {
      const ic = evalConstExpr(eq.expr.args[1]!, constEnv);
      const stateId = getOrAddVar(eq.target, Variability.Continuous, ic);
      stateVarIndices.push(stateId);
    } else if (eq.kind === "block" && eq.opcode === "INT" && eq.args.length >= 2) {
      const ic = evalConstExpr(eq.args[1]!, constEnv);
      const stateId = getOrAddVar(eq.target, Variability.Continuous, ic);
      stateVarIndices.push(stateId);
    }
  }

  // 3. Lower equations (differential INT equations and algebraic expressions/blocks)
  for (const eq of program.equations) {
    if (eq.kind === "assignment") {
      if (eq.expr.kind === "call" && eq.expr.callee === "INT" && eq.expr.args.length >= 2) {
        const ic = evalConstExpr(eq.expr.args[1]!, constEnv);
        const stateId = getOrAddVar(eq.target, Variability.Continuous, ic);
        const lhs = builder.addDer(stateId);
        const rhs = lowerExpr(eq.expr.args[0]!);
        builder.addEquation(EqKind.Simple, lhs, rhs);
        equationCount++;
        continue;
      }

      const targetId = getOrAddVar(eq.target, Variability.Continuous, 0.0);
      const lhs = builder.addName(targetId);
      const rhs = lowerExpr(eq.expr);
      builder.addEquation(EqKind.Simple, lhs, rhs);
      equationCount++;
      continue;
    }

    // Block statement: TARGET  OPCODE  ARG1[, ARG2, ...]
    const opcode = eq.opcode.toUpperCase();
    if (opcode === "INT" && eq.args.length >= 2) {
      const ic = evalConstExpr(eq.args[1]!, constEnv);
      const stateId = getOrAddVar(eq.target, Variability.Continuous, ic);
      const lhs = builder.addDer(stateId);
      const rhs = lowerExpr(eq.args[0]!);
      builder.addEquation(EqKind.Simple, lhs, rhs);
      equationCount++;
      continue;
    }

    const targetId = getOrAddVar(eq.target, Variability.Continuous, 0.0);
    const lhs = builder.addName(targetId);
    let rhs: number;

    if (opcode === "ADD" && eq.args.length >= 2) {
      rhs = lowerExpr(eq.args[0]!);
      for (let i = 1; i < eq.args.length; i++) {
        rhs = builder.addBinaryExpr(BinOp.Add, rhs, lowerExpr(eq.args[i]!));
      }
    } else if (opcode === "SUB" && eq.args.length >= 2) {
      rhs = builder.addBinaryExpr(BinOp.Sub, lowerExpr(eq.args[0]!), lowerExpr(eq.args[1]!));
    } else if (opcode === "MPY" && eq.args.length >= 2) {
      rhs = lowerExpr(eq.args[0]!);
      for (let i = 1; i < eq.args.length; i++) {
        rhs = builder.addBinaryExpr(BinOp.Mul, rhs, lowerExpr(eq.args[i]!));
      }
    } else if (opcode === "DIV" && eq.args.length >= 2) {
      rhs = builder.addBinaryExpr(BinOp.Div, lowerExpr(eq.args[0]!), lowerExpr(eq.args[1]!));
    } else if (opcode === "NEG" && eq.args.length >= 1) {
      rhs = builder.addUnaryExpr(UnaryOp.Negate, lowerExpr(eq.args[0]!));
    } else if ((opcode === "FNC" || opcode === "EQU") && eq.args.length >= 1) {
      rhs = lowerExpr(eq.args[0]!);
    } else if (eq.args.length >= 1) {
      // Positional/passthrough card (e.g., `DX  X  Y`)
      rhs = lowerExpr(eq.args[eq.args.length - 1]!);
    } else {
      rhs = builder.addRealLiteral(0.0);
    }

    builder.addEquation(EqKind.Simple, lhs, rhs);
    equationCount++;
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
