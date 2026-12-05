// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  type ArenaStateMachine,
  type ArenaStateMachineState,
  BinOp,
  type DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  UnaryOp,
} from "../wasm_dae.js";
import { printExpr } from "./expr_printer.js";
import { indent, type InlineEqBody, type PrinterState } from "./types.js";
import { printVar } from "./var_printer.js";

function evalStaticIfNum(a: DAEBuilder, id: number): number | null {
  if (id < 0) return null;
  const k = a.getExprKind(id);
  if (k === ExprKind.IntLiteral) return a.getExprData1(id);
  if (k === ExprKind.RealLiteral) return a.getExprRealValue(id);
  if (k === ExprKind.Negate || (k === ExprKind.Unary && (a.getExprData1(id) as UnaryOp) === UnaryOp.Negate)) {
    const inner = evalStaticIfNum(a, a.getExprLeft(id));
    return inner === null ? null : -inner;
  }
  return null;
}

function evalStaticIfBool(a: DAEBuilder, id: number): boolean | null {
  if (id < 0) return null;
  const k = a.getExprKind(id);
  if (k === ExprKind.BoolLiteral) return a.getExprData1(id) !== 0;
  if (k === ExprKind.Call) {
    const fn = a.interner.resolve(a.getExprData1(id));
    if (fn === "noEvent" && a.getExprRight(id) === 1) {
      return evalStaticIfBool(a, a.getExprLeft(id));
    }
  }
  if (k === ExprKind.Unary && (a.getExprData1(id) as UnaryOp) === UnaryOp.Not) {
    const inner = evalStaticIfBool(a, a.getExprLeft(id));
    return inner === null ? null : !inner;
  }
  if (k === ExprKind.Binary) {
    const op = a.getExprData1(id) as BinOp;
    if (op === BinOp.And) {
      const l = evalStaticIfBool(a, a.getExprLeft(id));
      if (l === false) return false;
      const r = evalStaticIfBool(a, a.getExprRight(id));
      if (r === false) return false;
      return l === true && r === true ? true : null;
    }
    if (op === BinOp.Or) {
      const l = evalStaticIfBool(a, a.getExprLeft(id));
      if (l === true) return true;
      const r = evalStaticIfBool(a, a.getExprRight(id));
      if (r === true) return true;
      return l === false && r === false ? false : null;
    }
    const ln = evalStaticIfNum(a, a.getExprLeft(id));
    const rn = evalStaticIfNum(a, a.getExprRight(id));
    if (ln !== null && rn !== null) {
      if (op === BinOp.Eq) return ln === rn;
      if (op === BinOp.Neq) return ln !== rn;
      if (op === BinOp.Lt) return ln < rn;
      if (op === BinOp.Lte) return ln <= rn;
      if (op === BinOp.Gt) return ln > rn;
      if (op === BinOp.Gte) return ln >= rn;
    }
  }
  return null;
}

/**
 * Print an inline body equation (from when/for/if side-tables).
 */
export function printInlineEq(state: PrinterState, body: InlineEqBody): void {
  if (body.kind === EqKind.If && Array.isArray(body.thenEquations)) {
    const a = state.arena;
    if (!state.isOldFrontend && state.omcCompatibility) {
      const firstCond = evalStaticIfBool(a, body.lhsExprId);
      if (firstCond === true) {
        for (const sub of body.thenEquations) printInlineEq(state, sub);
        return;
      }
      if (firstCond === false) {
        let handled = false;
        let unknown = false;
        for (const clause of body.elseIfClauses || []) {
          const cCond = evalStaticIfBool(a, clause.conditionExprId);
          if (cCond === null) {
            unknown = true;
            break;
          }
          if (cCond === true) {
            for (const sub of clause.bodyEquations) printInlineEq(state, sub);
            handled = true;
            break;
          }
        }
        if (!unknown) {
          if (!handled && body.elseEquations) {
            for (const sub of body.elseEquations) printInlineEq(state, sub);
          }
          return;
        }
      }
    }
    const hasAnyBodyEq =
      body.thenEquations.length > 0 ||
      (body.elseIfClauses || []).some((c) => c.bodyEquations.length > 0) ||
      Boolean(body.elseEquations && body.elseEquations.length > 0);
    if (!hasAnyBodyEq) return;
    state.out.write(indent(state) + "if ");
    printExpr(state, body.lhsExprId);
    state.out.write(" then\n");
    state.depth++;
    for (const sub of body.thenEquations) {
      printInlineEq(state, sub);
    }
    state.depth--;
    for (const clause of body.elseIfClauses || []) {
      state.out.write(indent(state) + "elseif ");
      printExpr(state, clause.conditionExprId);
      state.out.write(" then\n");
      state.depth++;
      for (const sub of clause.bodyEquations) {
        printInlineEq(state, sub);
      }
      state.depth--;
    }
    if (Array.isArray(body.elseEquations) && body.elseEquations.length > 0) {
      state.out.write(indent(state) + "else\n");
      state.depth++;
      for (const sub of body.elseEquations) {
        printInlineEq(state, sub);
      }
      state.depth--;
    }
    state.out.write(indent(state) + "end if;\n");
    return;
  }
  if ((body.kind === EqKind.For || body.kind === EqKind.InitialFor) && Array.isArray(body.bodyEquations)) {
    const a = state.arena;
    const indexNameRaw = a.interner.resolve(body.lhsExprId);
    const indexName = indexNameRaw?.startsWith("\0loop\0") ? indexNameRaw.substring(6) : indexNameRaw || "i";
    state.out.write(indent(state) + "for " + indexName + " in ");
    printExpr(state, body.rhsExprId);
    state.out.write(" loop\n");
    state.depth++;
    for (const sub of body.bodyEquations) {
      printInlineEq(state, sub);
    }
    state.depth--;
    state.out.write(indent(state) + "end for;\n");
    return;
  }
  state.out.write(indent(state));
  if (body.kind === EqKind.FunctionCall || body.kind === EqKind.InitialFunctionCall) {
    printExpr(state, body.lhsExprId);
    state.out.write(";\n");
  } else {
    printExpr(state, body.lhsExprId);
    state.out.write(" = ");
    printExpr(state, body.rhsExprId);
    state.out.write(";\n");
  }
}

/**
 * Formats and prints an equation at index `idx` in the active arena.
 */
export function printEq(state: PrinterState, idx: number): void {
  const a = state.arena;
  const kind = a.getEqKind(idx);

  switch (kind) {
    case EqKind.Simple:
    case EqKind.InitialSimple:
    case EqKind.Boundary:
    case EqKind.Array: {
      state.out.write(indent(state));
      printExpr(state, a.getEqLhs(idx));
      state.out.write(" = ");
      printExpr(state, a.getEqRhs(idx));
      const eqDesc = a.getEqDescription?.(idx);
      if (eqDesc) state.out.write(' "' + eqDesc + '"');
      state.out.write(";\n");
      break;
    }

    case EqKind.When: {
      const meta = a.getWhenEquationMeta(idx);
      if (meta) {
        state.out.write(indent(state) + "when ");
        printExpr(state, meta.conditionExprId);
        state.out.write(" then\n");
        state.depth++;
        for (const body of meta.bodyEquations) {
          printInlineEq(state, body);
        }
        state.depth--;
        for (const ew of meta.elseWhenClauses) {
          state.out.write(indent(state) + "elsewhen ");
          printExpr(state, ew.conditionExprId);
          state.out.write(" then\n");
          state.depth++;
          for (const body of ew.bodyEquations) {
            printInlineEq(state, body);
          }
          state.depth--;
        }
        if (meta.elseEquations && meta.elseEquations.length > 0) {
          state.out.write(indent(state) + "else\n");
          state.depth++;
          for (const body of meta.elseEquations) {
            printInlineEq(state, body);
          }
          state.depth--;
        }
        state.out.write(indent(state) + "end when;\n");
      }
      break;
    }

    case EqKind.For:
    case EqKind.InitialFor: {
      const meta = a.getForEquationMeta(idx);
      if (meta) {
        const indexNameRaw = a.interner.resolve(meta.indexNameId);
        const indexName = indexNameRaw?.startsWith("\0loop\0") ? indexNameRaw.substring(6) : indexNameRaw;
        state.out.write(indent(state) + "for " + indexName + " in ");
        printExpr(state, meta.rangeExprId);
        state.out.write(" loop\n");
        state.depth++;
        for (const body of meta.bodyEquations) {
          printInlineEq(state, body);
        }
        state.depth--;
        state.out.write(indent(state) + "end for;\n");
      }
      break;
    }

    case EqKind.If: {
      const meta = a.getIfEquationMeta(idx);
      if (meta) {
        if (meta.hasResolvedConnectionQuery || (!state.isOldFrontend && state.omcCompatibility)) {
          const firstCond = evalStaticIfBool(a, meta.conditionExprId);
          if (firstCond === true) {
            for (const body of meta.thenEquations) {
              printInlineEq(state, body);
            }
            break;
          } else if (firstCond === false) {
            let handled = false;
            let unknown = false;
            for (const clause of meta.elseIfClauses) {
              const cCond = evalStaticIfBool(a, clause.conditionExprId);
              if (cCond === null) {
                unknown = true;
                break;
              }
              if (cCond === true) {
                for (const body of clause.bodyEquations) {
                  printInlineEq(state, body);
                }
                handled = true;
                break;
              }
            }
            if (!unknown) {
              if (!handled && meta.elseEquations) {
                for (const body of meta.elseEquations) {
                  printInlineEq(state, body);
                }
              }
              break;
            }
          }
        }
        const hasAnyBodyEq =
          meta.thenEquations.length > 0 ||
          meta.elseIfClauses.some((c) => c.bodyEquations.length > 0) ||
          Boolean(meta.elseEquations && meta.elseEquations.length > 0);
        if (!hasAnyBodyEq) break;
        state.out.write(indent(state) + "if ");
        printExpr(state, meta.conditionExprId);
        state.out.write(" then\n");
        state.depth++;
        for (const body of meta.thenEquations) {
          printInlineEq(state, body);
        }
        state.depth--;
        for (const clause of meta.elseIfClauses) {
          state.out.write(indent(state) + "elseif ");
          printExpr(state, clause.conditionExprId);
          state.out.write(" then\n");
          state.depth++;
          for (const body of clause.bodyEquations) {
            printInlineEq(state, body);
          }
          state.depth--;
        }
        if (meta.elseEquations && meta.elseEquations.length > 0) {
          state.out.write(indent(state) + "else\n");
          state.depth++;
          for (const body of meta.elseEquations) {
            printInlineEq(state, body);
          }
          state.depth--;
        }
        state.out.write(indent(state) + "end if;\n");
      }
      break;
    }

    case EqKind.FunctionCall:
    case EqKind.InitialFunctionCall:
      state.out.write(indent(state));
      printExpr(state, a.getEqLhs(idx));
      state.out.write(";\n");
      break;

    case EqKind.Connect:
      break;

    default:
      state.out.write(indent(state));
      printExpr(state, a.getEqLhs(idx));
      state.out.write(" = ");
      printExpr(state, a.getEqRhs(idx));
      state.out.write(";\n");
  }
}

/**
 * Formats and prints an algorithm statement starting at index `idx` and returns
 * the index of the next sibling statement following any nested statement blocks.
 */
export function printStmt(state: PrinterState, idx: number): number {
  const prev = state.isInsideAlgorithm;
  state.isInsideAlgorithm = true;
  try {
    return doPrintStmt(state, idx);
  } finally {
    state.isInsideAlgorithm = prev;
  }
}

/**
 * Internal implementation of statement printing.
 */
export function doPrintStmt(state: PrinterState, idx: number): number {
  const a = state.arena;

  switch (a.getStmtKind(idx)) {
    case StmtKind.Assignment: {
      const lhsId = a.getStmtData1(idx);
      const rhsId = a.getStmtLeft(idx);
      if (state.omcCompatibility && a.classKind === "function") {
        let outputVarName: string | null = null;
        let outputCount = 0;
        for (let v = 0; v < a.varCount; v++) {
          if (a.getVarCausality(v) === 2 /* Output */) {
            outputCount++;
            if (!outputVarName) outputVarName = a.getVarName(v);
          }
        }
        if (outputCount === 1 && a.getExprKind(lhsId) === ExprKind.Name && a.getExprKind(rhsId) === ExprKind.Call) {
          const lhsName = a.interner.resolve(a.getExprData1(lhsId));
          if (lhsName === outputVarName) {
            const callFnName = a.interner.resolve(a.getExprData1(rhsId)) ?? "";
            const curFnName = a.name;
            const isSelfCall =
              curFnName &&
              (callFnName === curFnName ||
                callFnName.endsWith("." + curFnName) ||
                curFnName.endsWith("." + callFnName));
            if (isSelfCall) {
              state.out.write(indent(state) + "return ");
              printExpr(state, rhsId);
              state.out.write(";\n");
              return idx + 1;
            }
          }
        }
      }
      state.out.write(indent(state));
      printExpr(state, lhsId);
      state.out.write(" := ");
      printExpr(state, rhsId);
      state.out.write(";\n");
      return idx + 1;
    }

    case StmtKind.Return:
      state.out.write(indent(state) + "return;\n");
      return idx + 1;

    case StmtKind.Break:
      state.out.write(indent(state) + "break;\n");
      return idx + 1;

    case StmtKind.ProcedureCall: {
      const callExprId = a.getStmtData1(idx);
      state.out.write(indent(state));
      if (a.classKind === "function" && state.isOldFrontend) {
        const fnNameId = a.getExprKind(callExprId) === ExprKind.Call ? a.getExprData1(callExprId) : -1;
        const fnName = fnNameId >= 0 ? a.interner.resolve(fnNameId) : "";
        if (fnName && fnName === a.name) {
          if (state.omcCompatibility) {
            state.out.write("return ");
          } else {
            let outputVarName: string | null = null;
            let outputCount = 0;
            for (let v = 0; v < a.varCount; v++) {
              if (a.getVarCausality(v) === 2 /* Output */) {
                outputCount++;
                if (!outputVarName) outputVarName = a.getVarName(v);
              }
            }
            if (outputCount === 1 && outputVarName) {
              state.out.write(outputVarName + " := ");
            }
          }
        }
      }
      printExpr(state, callExprId);
      state.out.write(";\n");
      return idx + 1;
    }

    case StmtKind.For: {
      const indexNameRaw = a.interner.resolve(a.getStmtData1(idx));
      const indexName = indexNameRaw?.startsWith("\0loop\0") ? indexNameRaw.substring(6) : indexNameRaw;
      const bodyCount = a.getStmtRight(idx);
      state.out.write(indent(state) + "for " + indexName + " in ");
      printExpr(state, a.getStmtLeft(idx));
      state.out.write(" loop\n");
      state.depth++;
      let next = idx + 1;
      for (let i = 0; i < bodyCount; i++) next = printStmt(state, next);
      state.depth--;
      state.out.write(indent(state) + "end for;\n");
      return next;
    }

    case StmtKind.While: {
      const bodyCount = a.getStmtLeft(idx);
      state.out.write(indent(state) + "while ");
      printExpr(state, a.getStmtData1(idx));
      state.out.write(" loop\n");
      state.depth++;
      let next = idx + 1;
      for (let i = 0; i < bodyCount; i++) next = printStmt(state, next);
      state.depth--;
      state.out.write(indent(state) + "end while;\n");
      return next;
    }

    case StmtKind.If: {
      const thenCount = a.getStmtLeft(idx);
      const branchCount = a.getStmtRight(idx);
      if (!state.isOldFrontend && state.omcCompatibility && thenCount === 0) {
        let probe = idx + 1;
        let allEmpty = true;
        for (let b = 0; b < branchCount; b++) {
          const bCount = a.getStmtLeft(probe);
          if (bCount > 0) {
            allEmpty = false;
            break;
          }
          probe++;
        }
        if (allEmpty) {
          return idx + 1 + branchCount;
        }
      }
      state.out.write(indent(state) + "if ");
      printExpr(state, a.getStmtData1(idx));
      state.out.write(" then\n");
      state.depth++;
      let next = idx + 1;
      for (let i = 0; i < thenCount; i++) next = printStmt(state, next);
      state.depth--;
      for (let b = 0; b < branchCount; b++) {
        const blockCond = a.getStmtData1(next);
        const blockCount = a.getStmtLeft(next);
        next++;
        if (blockCond >= 0) {
          state.out.write(indent(state) + "elseif ");
          printExpr(state, blockCond);
          state.out.write(" then\n");
        } else if (blockCount > 0 || state.isOldFrontend) {
          state.out.write(indent(state) + "else\n");
        }
        state.depth++;
        for (let i = 0; i < blockCount; i++) next = printStmt(state, next);
        state.depth--;
      }
      state.out.write(indent(state) + "end if;\n");
      return next;
    }

    case StmtKind.When: {
      const bodyCount = a.getStmtLeft(idx);
      const ewCount = a.getStmtRight(idx);
      state.out.write(indent(state) + "when ");
      printExpr(state, a.getStmtData1(idx));
      state.out.write(" then\n");
      state.depth++;
      let next = idx + 1;
      for (let i = 0; i < bodyCount; i++) next = printStmt(state, next);
      state.depth--;
      for (let b = 0; b < ewCount; b++) {
        const blockCond = a.getStmtData1(next);
        const blockCount = a.getStmtLeft(next);
        next++;
        state.out.write(indent(state) + "elsewhen ");
        printExpr(state, blockCond);
        state.out.write(" then\n");
        state.depth++;
        for (let i = 0; i < blockCount; i++) next = printStmt(state, next);
        state.depth--;
      }
      state.out.write(indent(state) + "end when;\n");
      return next;
    }

    case StmtKind.ComplexAssignment: {
      const tcount = a.getStmtData1(idx);

      let validTargetCount = 0;
      let singleTargetId = -1;
      let singleTargetIndex = -1;

      let nextTarget = idx + 1;
      for (let i = 0; i < tcount; i++) {
        const targetId = a.getStmtData1(nextTarget);
        if (targetId >= 0) {
          validTargetCount++;
          singleTargetId = targetId;
          singleTargetIndex = i + 1;
        }
        nextTarget++;
      }

      if (validTargetCount === 1) {
        state.out.write(indent(state));
        printExpr(state, singleTargetId);
        state.out.write(" := ");
        printExpr(state, a.getStmtLeft(idx));
        state.out.write(`[${singleTargetIndex}];\n`);
        return nextTarget;
      }

      state.out.write(indent(state) + "(");
      let next = idx + 1;
      for (let i = 0; i < tcount; i++) {
        if (i > 0) state.out.write(", ");
        const targetId = a.getStmtData1(next);
        if (targetId >= 0) printExpr(state, targetId);
        else state.out.write("_");
        next++;
      }
      state.out.write(") := ");
      printExpr(state, a.getStmtLeft(idx));
      state.out.write(";\n");
      return next;
    }

    default:
      return idx + 1;
  }
}

/**
 * Formats and prints a synchronous state machine block (`stateMachine ... end ...;`).
 */
export function printStateMachine(state: PrinterState, sm: ArenaStateMachine, indentLevel = 0): void {
  const ind = " ".repeat(indentLevel);
  state.out.write(`${ind}stateMachine ${sm.name}\n`);
  for (let i = 0; i < sm.states.length; i++) {
    const st = sm.states[i]!;
    if (i > 0) state.out.write("\n");
    printState(state, st, indentLevel + 2);
  }
  const hasTransitions = Boolean(sm.transitionEqIndices && sm.transitionEqIndices.length > 0);
  const hasInitial = sm.initialStateEqIdx !== undefined && sm.initialStateEqIdx >= 0;
  if (hasInitial || hasTransitions) {
    state.out.write(`${ind}  equation\n`);
    const oldDepth = state.depth;
    state.depth = Math.floor(indentLevel / 2) + 2;
    const smEqs: number[] = [];
    if (hasInitial) smEqs.push(sm.initialStateEqIdx!);
    if (hasTransitions) smEqs.push(...sm.transitionEqIndices!);
    smEqs.sort((a, b) => a - b);
    for (const eqIdx of smEqs) {
      printEq(state, eqIdx);
    }
    state.depth = oldDepth;
  }
  state.out.write(`${ind}end ${sm.name};\n`);
}

/**
 * Formats and prints a single state block within a synchronous state machine.
 */
export function printState(state: PrinterState, st: ArenaStateMachineState, indentLevel: number): void {
  const ind = " ".repeat(indentLevel);
  state.out.write(`${ind}state ${st.name}\n`);
  const oldDepth = state.depth;
  const oldInsideState = state.insideState;
  state.insideState = true;
  if (st.varIndices && st.varIndices.length > 0) {
    state.depth = Math.floor(indentLevel / 2) + 2;
    for (const vIdx of st.varIndices) {
      printVar(state, vIdx);
    }
  }
  if (st.stateMachines && st.stateMachines.length > 0) {
    for (const childSm of st.stateMachines) {
      printStateMachine(state, childSm, indentLevel + 2);
    }
  }
  const hasEqs = Boolean(st.eqIndices && st.eqIndices.length > 0);
  const hasMux = Boolean(st.multiplexerEqIndices && st.multiplexerEqIndices.length > 0);
  if (hasEqs || hasMux) {
    state.out.write(`${ind}  equation\n`);
    state.depth = Math.floor(indentLevel / 2) + 2;
    if (hasEqs) {
      for (const eqIdx of st.eqIndices!) {
        printEq(state, eqIdx);
      }
    }
    if (hasMux) {
      for (const eqIdx of st.multiplexerEqIndices!) {
        printEq(state, eqIdx);
      }
    }
  }
  state.insideState = oldInsideState;
  state.depth = oldDepth;
  state.out.write(`${ind}end ${st.name};\n`);
}
