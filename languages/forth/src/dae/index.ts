// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct linear-memory DAE Arena lowering for Forth programs (`@modelscript/forth`).
 *
 * Lowers `CONSTANT` parameters, `VARIABLE`/`2VARIABLE` states, and colon word
 * stack arithmetic (`+`, `-`, `*`, `/`, `MIN`, `MAX`, `DUP`, `SWAP`, `OVER`,
 * `ROT`, `@`, `!`, `+!`, `IF`/`ELSE`/`THEN`) directly into `@modelscript/runtime`'s `IDaeBuilder`.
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
import { parseForth } from "../parser/index.js";
import type { ForthProgram, ForthWordToken } from "../types.js";

export interface ForthDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

interface SymbolicStackEntry {
  exprId: number;
  varName?: string | undefined;
  isBoolean?: boolean | undefined;
}

/**
 * Lowers a parsed {@link ForthProgram} (or raw Forth source) into a DAE arena (`IDaeBuilder`).
 */
export function lowerForthToDae(programOrText: ForthProgram | string, dae?: IDaeBuilder): ForthDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseForth(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const stateVarSet = new Set<number>();
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const ensureVar = (
    name: string,
    type: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): number => {
    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }
    const idx = builder.addVariable(name, type, variability, causality, startVal);
    variableMap.set(name, idx);
    return idx;
  };

  const constNameSet = new Set<string>();
  const varNameMap = new Map<string, string>();
  const wordOutMap = new Map<string, string>();

  // 1. Lower CONSTANT declarations as Parameters
  for (const c of program.constants) {
    const varType = Number.isInteger(c.value) ? VarType.Integer : VarType.Real;
    const varId = ensureVar(c.name, varType, Variability.Parameter, Causality.Local, c.value);
    parameterIndices.push(varId);
    constNameSet.add(c.name.toUpperCase());
    varNameMap.set(c.name.toUpperCase(), c.name);
  }

  // 2. Lower VARIABLE / 2VARIABLE declarations
  for (const v of program.variables) {
    ensureVar(v.name, VarType.Real, Variability.Continuous, Causality.Local, v.initialValue ?? 0);
    varNameMap.set(v.name.toUpperCase(), v.name);
  }

  // 3. Symbolically lower each colon word definition
  const evalTokens = (tokens: ForthWordToken[], stack: SymbolicStackEntry[]): void => {
    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      const upper = tok.text.toUpperCase();

      // Numeric literal
      if (tok.kind === "number" && tok.numericValue !== undefined) {
        stack.push({ exprId: builder.addRealLiteral(tok.numericValue) });
        i++;
        continue;
      }

      // Structured IF ... [ELSE ...] THEN
      if (tok.kind === "control" && upper === "IF") {
        const cond = stack.pop();
        let depth = 1;
        let elseIdx = -1;
        let j = i + 1;
        while (j < tokens.length && depth > 0) {
          const innerUpper = tokens[j]!.text.toUpperCase();
          if (innerUpper === "IF") depth++;
          else if (innerUpper === "ELSE" && depth === 1 && elseIdx === -1) elseIdx = j;
          else if (innerUpper === "THEN") depth--;
          if (depth > 0) j++;
        }
        const thenSlice = elseIdx >= 0 ? tokens.slice(i + 1, elseIdx) : tokens.slice(i + 1, j);
        const elseSlice = elseIdx >= 0 ? tokens.slice(elseIdx + 1, j) : [];

        const thenStack = [...stack];
        evalTokens(thenSlice, thenStack);
        const elseStack = [...stack];
        evalTokens(elseSlice, elseStack);

        if (cond !== undefined && thenStack.length > 0 && elseStack.length > 0) {
          const tTop = thenStack.pop()!;
          const eTop = elseStack.pop()!;
          const condExpr = cond.isBoolean
            ? cond.exprId
            : builder.addBinaryExpr(BinOp.Neq, cond.exprId, builder.addRealLiteral(0));
          stack.length = 0;
          stack.push(...elseStack);
          stack.push({
            exprId: builder.addIfElse(condExpr, tTop.exprId, eTop.exprId),
            isBoolean: Boolean(tTop.isBoolean && eTop.isBoolean),
          });
        }
        i = j + 1;
        continue;
      }

      if (tok.kind === "control" && (upper === "DO" || upper === "?DO" || upper === "LOOP" || upper === "+LOOP")) {
        if (upper === "DO" || upper === "?DO") {
          stack.pop();
          stack.pop();
        } else if (upper === "+LOOP") {
          stack.pop();
        }
        i++;
        continue;
      }

      // Stack manipulation
      if (upper === "DUP") {
        const top = stack[stack.length - 1];
        if (top !== undefined) stack.push({ ...top });
        i++;
        continue;
      }
      if (upper === "DROP") {
        stack.pop();
        i++;
        continue;
      }
      if (upper === "SWAP" && stack.length >= 2) {
        const b = stack.pop()!;
        const a = stack.pop()!;
        stack.push(b, a);
        i++;
        continue;
      }
      if (upper === "OVER" && stack.length >= 2) {
        const a = stack[stack.length - 2]!;
        stack.push({ ...a });
        i++;
        continue;
      }
      if (upper === "ROT" && stack.length >= 3) {
        const c = stack.pop()!;
        const b = stack.pop()!;
        const a = stack.pop()!;
        stack.push(b, c, a);
        i++;
        continue;
      }
      if (upper === "NIP" && stack.length >= 2) {
        const b = stack.pop()!;
        stack.pop();
        stack.push(b);
        i++;
        continue;
      }
      if (upper === "TUCK" && stack.length >= 2) {
        const b = stack.pop()!;
        const a = stack.pop()!;
        stack.push({ ...b }, a, b);
        i++;
        continue;
      }
      if (upper === "2DUP" && stack.length >= 2) {
        const a = stack[stack.length - 2]!;
        const b = stack[stack.length - 1]!;
        stack.push({ ...a }, { ...b });
        i++;
        continue;
      }
      if (upper === "2DROP" && stack.length >= 2) {
        stack.pop();
        stack.pop();
        i++;
        continue;
      }

      // Memory fetch / store / accumulate
      if (upper === "@") {
        // Variable reference is already represented as builder.addName(varId)
        i++;
        continue;
      }
      if (upper === "!" && stack.length >= 2) {
        const addr = stack.pop()!;
        const val = stack.pop()!;
        if (addr.varName !== undefined) {
          const targetId = variableMap.get(addr.varName);
          if (targetId !== undefined) {
            builder.addEquation(EqKind.Simple, builder.addName(targetId), val.exprId);
            equationCount++;
          }
        }
        i++;
        continue;
      }
      if (upper === "+!" && stack.length >= 2) {
        const addr = stack.pop()!;
        const delta = stack.pop()!;
        if (addr.varName !== undefined) {
          const targetId = variableMap.get(addr.varName);
          if (targetId !== undefined) {
            if (!stateVarSet.has(targetId)) {
              stateVarSet.add(targetId);
              stateVarIndices.push(targetId);
            }
            builder.addEquation(EqKind.Simple, builder.addDer(targetId), delta.exprId);
            equationCount++;
          }
        }
        i++;
        continue;
      }

      // Binary arithmetic & comparisons
      const binOpMap: Record<string, { op: BinOp; isBool: boolean }> = {
        "+": { op: BinOp.Add, isBool: false },
        "-": { op: BinOp.Sub, isBool: false },
        "*": { op: BinOp.Mul, isBool: false },
        "/": { op: BinOp.Div, isBool: false },
        "=": { op: BinOp.Eq, isBool: true },
        "<>": { op: BinOp.Neq, isBool: true },
        "<": { op: BinOp.Lt, isBool: true },
        ">": { op: BinOp.Gt, isBool: true },
        AND: { op: BinOp.And, isBool: true },
        OR: { op: BinOp.Or, isBool: true },
      };
      const binEntry = binOpMap[upper];
      if (binEntry !== undefined && stack.length >= 2) {
        const rhs = stack.pop()!;
        const lhs = stack.pop()!;
        stack.push({
          exprId: builder.addBinaryExpr(binEntry.op, lhs.exprId, rhs.exprId),
          isBoolean: binEntry.isBool,
        });
        i++;
        continue;
      }

      if ((upper === "MIN" || upper === "MAX") && stack.length >= 2) {
        const b = stack.pop()!;
        const a = stack.pop()!;
        const cmp = builder.addBinaryExpr(upper === "MIN" ? BinOp.Lt : BinOp.Gt, a.exprId, b.exprId);
        stack.push({ exprId: builder.addIfElse(cmp, a.exprId, b.exprId) });
        i++;
        continue;
      }

      if (upper === "NEGATE" && stack.length >= 1) {
        const a = stack.pop()!;
        stack.push({ exprId: builder.addUnaryExpr(UnaryOp.Negate, a.exprId) });
        i++;
        continue;
      }

      if (upper === "ABS" && stack.length >= 1) {
        const a = stack.pop()!;
        const isNeg = builder.addBinaryExpr(BinOp.Lt, a.exprId, builder.addRealLiteral(0));
        const negA = builder.addUnaryExpr(UnaryOp.Negate, a.exprId);
        stack.push({ exprId: builder.addIfElse(isNeg, negA, a.exprId) });
        i++;
        continue;
      }

      if ((upper === "1+" || upper === "1-") && stack.length >= 1) {
        const a = stack.pop()!;
        const op = upper === "1+" ? BinOp.Add : BinOp.Sub;
        stack.push({ exprId: builder.addBinaryExpr(op, a.exprId, builder.addRealLiteral(1)) });
        i++;
        continue;
      }

      if ((upper === "2*" || upper === "2/") && stack.length >= 1) {
        const a = stack.pop()!;
        const op = upper === "2*" ? BinOp.Mul : BinOp.Div;
        stack.push({ exprId: builder.addBinaryExpr(op, a.exprId, builder.addRealLiteral(2)) });
        i++;
        continue;
      }

      if ((upper === "0=" || upper === "0<") && stack.length >= 1) {
        const a = stack.pop()!;
        const op = upper === "0=" ? BinOp.Eq : BinOp.Lt;
        stack.push({
          exprId: builder.addBinaryExpr(op, a.exprId, builder.addRealLiteral(0)),
          isBoolean: true,
        });
        i++;
        continue;
      }

      // User-defined word call, variable, or constant reference
      const canonicalVar = varNameMap.get(upper);
      if (canonicalVar !== undefined) {
        const vId = variableMap.get(canonicalVar);
        if (vId !== undefined) {
          stack.push({
            exprId: builder.addName(vId),
            varName: constNameSet.has(upper) ? undefined : canonicalVar,
          });
        }
        i++;
        continue;
      }

      const canonicalWord = wordOutMap.get(upper);
      if (canonicalWord !== undefined) {
        const wId = variableMap.get(canonicalWord);
        if (wId !== undefined) {
          stack.push({ exprId: builder.addName(wId) });
        }
        i++;
        continue;
      }

      i++;
    }
  };

  for (const w of program.words) {
    const stack: SymbolicStackEntry[] = [];
    for (const inp of w.inputs) {
      const inpVarName = `${w.name}_${inp}`;
      const inpId = ensureVar(inpVarName, VarType.Real, Variability.Continuous, Causality.Input, 0);
      stack.push({ exprId: builder.addName(inpId) });
    }

    evalTokens(w.body, stack);

    if (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const outType = top.isBoolean ? VarType.Boolean : VarType.Real;
      const outVarId = ensureVar(w.name, outType, Variability.Continuous, Causality.Output, 0);
      wordOutMap.set(w.name.toUpperCase(), w.name);
      builder.addEquation(EqKind.Simple, builder.addName(outVarId), top.exprId);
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
