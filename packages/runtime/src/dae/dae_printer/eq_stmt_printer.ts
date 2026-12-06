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
    if ((fn === "noEvent" || fn === ".noEvent") && a.getExprRight(id) === 1) {
      return evalStaticIfBool(a, a.getExprLeft(id));
    }
    if ((fn === "smooth" || fn === ".smooth") && a.getExprRight(id) === 2) {
      return evalStaticIfBool(a, a.getExprRight(id));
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

function printToBuffer(state: PrinterState, fn: () => void): string {
  const prevOut = state.out;
  let buf = "";
  state.out = { write: (s: string) => (buf += s) };
  try {
    fn();
  } finally {
    state.out = prevOut;
  }
  return buf;
}

function advanceStmtIndex(a: DAEBuilder, idx: number): number {
  const k = a.getStmtKind(idx);
  switch (k) {
    case StmtKind.For: {
      const bodyCount = a.getStmtRight(idx);
      let next = idx + 1;
      for (let i = 0; i < bodyCount; i++) next = advanceStmtIndex(a, next);
      return next;
    }
    case StmtKind.While: {
      const bodyCount = a.getStmtLeft(idx);
      let next = idx + 1;
      for (let i = 0; i < bodyCount; i++) next = advanceStmtIndex(a, next);
      return next;
    }
    case StmtKind.If:
    case StmtKind.When: {
      const bodyCount = a.getStmtLeft(idx);
      const branchCount = a.getStmtRight(idx);
      let next = idx + 1;
      for (let i = 0; i < bodyCount; i++) next = advanceStmtIndex(a, next);
      for (let b = 0; b < branchCount; b++) {
        const blockCount = a.getStmtLeft(next);
        next++;
        for (let i = 0; i < blockCount; i++) next = advanceStmtIndex(a, next);
      }
      return next;
    }
    case StmtKind.ComplexAssignment:
      return idx + 1 + a.getStmtData1(idx);
    default:
      return idx + 1;
  }
}

function printForEquationBlock(
  state: PrinterState,
  indexName: string,
  rangeExprId: number,
  bodyEquations: InlineEqBody[],
): void {
  if (!state.isOldFrontend && state.omcCompatibility) {
    const bodyOut = printToBuffer(state, () => {
      state.depth++;
      for (const sub of bodyEquations) printInlineEq(state, sub);
      state.depth--;
    });
    if (bodyOut.length === 0) return;
    state.out.write(indent(state) + "for " + indexName + " in ");
    printExpr(state, rangeExprId);
    state.out.write(" loop\n");
    state.out.write(bodyOut);
    state.out.write(indent(state) + "end for;\n");
    return;
  }
  state.out.write(indent(state) + "for " + indexName + " in ");
  printExpr(state, rangeExprId);
  state.out.write(" loop\n");
  state.depth++;
  for (const sub of bodyEquations) {
    printInlineEq(state, sub);
  }
  state.depth--;
  state.out.write(indent(state) + "end for;\n");
}

function printIfEquationBlock(
  state: PrinterState,
  conditionExprId: number,
  thenEquations: InlineEqBody[],
  elseIfClauses: { conditionExprId: number; bodyEquations: InlineEqBody[] }[],
  elseEquations: InlineEqBody[] | undefined,
  allowStaticEval: boolean,
): void {
  const a = state.arena;
  let branches: { condId: number; eqs: InlineEqBody[] }[] = [
    { condId: conditionExprId, eqs: thenEquations },
    ...elseIfClauses.map((c) => ({ condId: c.conditionExprId, eqs: c.bodyEquations })),
  ];
  let remElse = elseEquations ?? [];

  if (allowStaticEval) {
    while (branches.length > 0 && evalStaticIfBool(a, branches[0]!.condId) === false) {
      branches.shift();
    }
    if (branches.length === 0) {
      for (const sub of remElse) printInlineEq(state, sub);
      return;
    }
    if (evalStaticIfBool(a, branches[0]!.condId) === true) {
      for (const sub of branches[0]!.eqs) printInlineEq(state, sub);
      return;
    }
    const filtered: { condId: number; eqs: InlineEqBody[] }[] = [branches[0]!];
    for (let i = 1; i < branches.length; i++) {
      const b = branches[i]!;
      const cv = evalStaticIfBool(a, b.condId);
      if (cv === false) continue;
      if (cv === true) {
        remElse = b.eqs;
        break;
      }
      filtered.push(b);
    }
    branches = filtered;
  }

  const root = branches[0]!;
  const tailElseIfs = branches.slice(1);
  if (!state.isOldFrontend && state.omcCompatibility) {
    const thenBuf = printToBuffer(state, () => {
      state.depth++;
      for (const sub of root.eqs) printInlineEq(state, sub);
      state.depth--;
    });
    const elseIfBufs = tailElseIfs.map((c) => ({
      condId: c.condId,
      text: printToBuffer(state, () => {
        state.depth++;
        for (const sub of c.eqs) printInlineEq(state, sub);
        state.depth--;
      }),
    }));
    const elseBuf = printToBuffer(state, () => {
      state.depth++;
      for (const sub of remElse) printInlineEq(state, sub);
      state.depth--;
    });
    if (thenBuf.length === 0 && elseIfBufs.every((b) => b.text.length === 0) && elseBuf.length === 0) {
      return;
    }
    state.out.write(indent(state) + "if ");
    printExpr(state, root.condId);
    state.out.write(" then\n");
    state.out.write(thenBuf);
    for (const c of elseIfBufs) {
      state.out.write(indent(state) + "elseif ");
      printExpr(state, c.condId);
      state.out.write(" then\n");
      state.out.write(c.text);
    }
    if (elseBuf.length > 0) {
      state.out.write(indent(state) + "else\n");
      state.out.write(elseBuf);
    }
    state.out.write(indent(state) + "end if;\n");
    return;
  }

  const hasAnyBodyEq =
    root.eqs.length > 0 ||
    tailElseIfs.some((c) => c.eqs.length > 0) ||
    remElse.length > 0;
  if (!hasAnyBodyEq) return;
  state.out.write(indent(state) + "if ");
  printExpr(state, root.condId);
  state.out.write(" then\n");
  state.depth++;
  for (const sub of root.eqs) {
    printInlineEq(state, sub);
  }
  state.depth--;
  for (const clause of tailElseIfs) {
    state.out.write(indent(state) + "elseif ");
    printExpr(state, clause.condId);
    state.out.write(" then\n");
    state.depth++;
    for (const sub of clause.eqs) {
      printInlineEq(state, sub);
    }
    state.depth--;
  }
  if (remElse.length > 0) {
    state.out.write(indent(state) + "else\n");
    state.depth++;
    for (const sub of remElse) {
      printInlineEq(state, sub);
    }
    state.depth--;
  }
  state.out.write(indent(state) + "end if;\n");
}

/**
 * Print an inline body equation (from when/for/if side-tables).
 */
export function printInlineEq(state: PrinterState, body: InlineEqBody): void {
  if (body.kind === EqKind.If && Array.isArray(body.thenEquations)) {
    printIfEquationBlock(
      state,
      body.lhsExprId,
      body.thenEquations,
      body.elseIfClauses || [],
      body.elseEquations,
      !state.isOldFrontend && state.omcCompatibility,
    );
    return;
  }
  if ((body.kind === EqKind.For || body.kind === EqKind.InitialFor) && Array.isArray(body.bodyEquations)) {
    const a = state.arena;
    const indexNameRaw = a.interner.resolve(body.lhsExprId);
    const indexName = indexNameRaw?.startsWith("\0loop\0") ? indexNameRaw.substring(6) : indexNameRaw || "i";
    printForEquationBlock(state, indexName, body.rhsExprId, body.bodyEquations);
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
        const indexName = (indexNameRaw?.startsWith("\0loop\0") ? indexNameRaw.substring(6) : indexNameRaw) || "i";
        printForEquationBlock(state, indexName, meta.rangeExprId, meta.bodyEquations);
      }
      break;
    }

    case EqKind.If: {
      const meta = a.getIfEquationMeta(idx);
      if (meta) {
        printIfEquationBlock(
          state,
          meta.conditionExprId,
          meta.thenEquations,
          meta.elseIfClauses,
          meta.elseEquations,
          meta.hasResolvedConnectionQuery || (!state.isOldFrontend && state.omcCompatibility),
        );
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
      if (!state.isOldFrontend && state.omcCompatibility) {
        if (bodyCount === 0) return idx + 1;
        let next = idx + 1;
        const bodyOut = printToBuffer(state, () => {
          state.depth++;
          for (let i = 0; i < bodyCount; i++) next = printStmt(state, next);
          state.depth--;
        });
        if (bodyOut.length === 0) return next;
        state.out.write(indent(state) + "for " + indexName + " in ");
        printExpr(state, a.getStmtLeft(idx));
        state.out.write(" loop\n");
        state.out.write(bodyOut);
        state.out.write(indent(state) + "end for;\n");
        return next;
      }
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
      if (!state.isOldFrontend && state.omcCompatibility) {
        let cursor = idx + 1;
        let rawBranches: { condId: number; start: number; count: number }[] = [
          { condId: a.getStmtData1(idx), start: cursor, count: thenCount },
        ];
        for (let i = 0; i < thenCount; i++) cursor = advanceStmtIndex(a, cursor);
        for (let b = 0; b < branchCount; b++) {
          const blockCond = a.getStmtData1(cursor);
          const blockCount = a.getStmtLeft(cursor);
          cursor++;
          rawBranches.push({ condId: blockCond, start: cursor, count: blockCount });
          for (let i = 0; i < blockCount; i++) cursor = advanceStmtIndex(a, cursor);
        }

        while (
          rawBranches.length > 0 &&
          rawBranches[0]!.condId >= 0 &&
          evalStaticIfBool(a, rawBranches[0]!.condId) === false
        ) {
          rawBranches.shift();
        }
        if (rawBranches.length === 0) return cursor;

        if (rawBranches[0]!.condId < 0 || evalStaticIfBool(a, rawBranches[0]!.condId) === true) {
          let p = rawBranches[0]!.start;
          for (let i = 0; i < rawBranches[0]!.count; i++) p = printStmt(state, p);
          return cursor;
        }

        const keptBranches: { condId: number; start: number; count: number }[] = [rawBranches[0]!];
        for (let b = 1; b < rawBranches.length; b++) {
          const br = rawBranches[b]!;
          if (br.condId < 0) {
            keptBranches.push(br);
            break;
          }
          const cv = evalStaticIfBool(a, br.condId);
          if (cv === false) continue;
          if (cv === true) {
            keptBranches.push({ condId: -1, start: br.start, count: br.count });
            break;
          }
          keptBranches.push(br);
        }

        const rendered = keptBranches.map((br) => ({
          condId: br.condId,
          text: printToBuffer(state, () => {
            state.depth++;
            let p = br.start;
            for (let i = 0; i < br.count; i++) p = printStmt(state, p);
            state.depth--;
          }),
        }));
        if (rendered.every((r) => r.text.length === 0)) return cursor;

        const root = rendered[0]!;
        state.out.write(indent(state) + "if ");
        printExpr(state, root.condId);
        state.out.write(" then\n");
        state.out.write(root.text);
        for (let b = 1; b < rendered.length; b++) {
          const r = rendered[b]!;
          if (r.condId >= 0) {
            state.out.write(indent(state) + "elseif ");
            printExpr(state, r.condId);
            state.out.write(" then\n");
            state.out.write(r.text);
          } else if (r.text.length > 0) {
            state.out.write(indent(state) + "else\n");
            state.out.write(r.text);
          }
        }
        state.out.write(indent(state) + "end if;\n");
        return cursor;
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
