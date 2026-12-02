// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Statement-level C AST to GenericCFG Lowerer and ReducedProduct Transfer Functions.
 *
 * Lowers procedural `CStmt[]` ASTs (`if`/`else`, `while`, `for`, `switch`, `block`,
 * `break`, `continue`, `return`, `decl`, `assign`, `call`, `func`) into a real
 * `@modelscript/runtime` `GenericCFG` with `TrueBranch`/`FalseBranch` edges and
 * natural loop back-edges, paired with `ReducedProductState` (Intervals + OctagonDBM +
 * TVPI + MemoryStoreState) instruction and edge transfer functions for `FixpointSolver`.
 */

import {
  BasicBlock,
  CFGEdgeKind,
  checkIntegerOverflow,
  checkShiftUB,
  FILE_PROTOCOL,
  GenericCFG,
  HEAP_LEAK_PROTOCOL,
  INTEGER_TYPE_SPECS,
  KnownBitsDomain,
  KnownBitsValue,
  MUTEX_PROTOCOL,
  NumericalInterval,
  OwnershipBorrowAnalyzer,
  ptrNull,
  ptrTo,
  ptrUninit,
  ReducedProductState,
  slotKey,
  TypestateDomain,
  TypestateState,
  type AbstractPtrValue,
  type CFGEdge,
  type CFGInstruction,
  type DerefCheckReport,
  type EdgeTransferFunction,
  type FunctionSummaryRegistry,
  type InstructionTransferFunction,
  type OwnershipSummary,
  type OwnershipViolation,
  type RTECheckResult,
  type TypestateViolation,
} from "@modelscript/runtime";
import type { CExpr, CStmt } from "../ast.js";

export interface CCfgEdgeCondition {
  readonly expr: CExpr;
  readonly negated: boolean;
  readonly text: string;
  toString(): string;
}

export interface CCfgTransferOptions {
  /** Known static array sizes by identifier name. */
  arraySizes?: Record<string, number> | Map<string, number> | undefined;
  /** Optional interprocedural function summary registry. */
  summaries?: FunctionSummaryRegistry | undefined;
  /** Whether scope-exit heap leak checks should also emit RTE diagnostics (default false). */
  checkHeapLeaks?: boolean | undefined;
}

export interface COwnershipAnalysisResult {
  readonly functionName: string;
  readonly summary: OwnershipSummary;
  readonly violations: OwnershipViolation[];
}

export interface CCfgTransferFunctions {
  instructionTransfer: InstructionTransferFunction;
  edgeTransfer: EdgeTransferFunction;
}

/**
 * Formats a `CExpr` into a concise canonical C string.
 * Used both for diagnostic descriptions and so `FixpointSolver.extractDynamicThresholds`
 * automatically discovers numeric literals on branch conditions and operands.
 */
export function formatCExpr(expr: CExpr): string {
  switch (expr.kind) {
    case "number":
      return expr.raw ?? String(expr.value);
    case "boolean":
      return expr.isNull ? "NULL" : expr.value ? "true" : "false";
    case "string":
      return JSON.stringify(expr.value);
    case "var":
      return expr.name;
    case "port":
      return `$${expr.portName}`;
    case "special":
      return expr.name;
    case "subscript":
      return `${expr.arrayName}[${formatCExpr(expr.indexExpr)}]`;
    case "binary":
      return `(${formatCExpr(expr.left)} ${expr.op} ${formatCExpr(expr.right)})`;
    case "unary":
      return `${expr.op}${formatCExpr(expr.expr)}`;
    case "ternary":
      return `(${formatCExpr(expr.cond)} ? ${formatCExpr(expr.thenExpr)} : ${formatCExpr(expr.elseExpr)})`;
    case "cast":
      return `(${expr.targetType})${formatCExpr(expr.expr)}`;
    case "deref":
      return `*${formatCExpr(expr.expr)}`;
    case "addressof":
      return `&${expr.target ? formatCExpr(expr.target) : expr.varName}`;
    case "member":
      return `${expr.object.kind === "deref" ? `(${formatCExpr(expr.object)})` : formatCExpr(expr.object)}${expr.isArrow ? "->" : "."}${expr.field}`;
    case "call":
      return `${expr.callee}(${expr.args.map(formatCExpr).join(", ")})`;
    case "math":
      return `${expr.func}(${expr.args.map(formatCExpr).join(", ")})`;
  }
}

function makeEdgeCondition(expr: CExpr, negated: boolean): CCfgEdgeCondition {
  const baseText = formatCExpr(expr);
  const text = negated ? `!(${baseText})` : baseText;
  return {
    expr,
    negated,
    text,
    toString() {
      return text;
    },
  };
}

function isCCfgEdgeCondition(v: unknown): v is CCfgEdgeCondition {
  return (
    typeof v === "object" &&
    v !== null &&
    "expr" in v &&
    "negated" in v &&
    typeof (v as CCfgEdgeCondition).negated === "boolean"
  );
}

interface LoopTarget {
  breakTarget: number;
  continueTarget?: number | undefined;
}

/**
 * Lowers procedural `CStmt[]` ASTs into a statement-level `GenericCFG` with
 * explicit `TrueBranch` / `FalseBranch` edges, loop back-edges, and `Return` edges.
 */
export class CtoCFGLowerer {
  private cfg!: GenericCFG;
  private loopStack: LoopTarget[] = [];
  private returnTargetId = 0;

  lower(stmts: CStmt[]): GenericCFG {
    this.cfg = new GenericCFG();
    this.loopStack = [];

    const entry = this.cfg.createBlock("entry");
    const exit = this.cfg.createBlock("exit");
    this.cfg.exitBlockIds.add(exit.id);
    this.returnTargetId = exit.id;

    const endBlock = this.lowerStmtList(stmts, entry);
    if (endBlock !== null) {
      this.cfg.addEdge(endBlock.id, exit.id, CFGEdgeKind.Normal);
    }
    if (!stmts.some((s) => s.kind === "func")) {
      exit.addInstruction(this.cfg.createInstruction("c_func_exit", "main", ["main"]));
    }

    return this.cfg;
  }

  private lowerStmtList(stmts: CStmt[], cur: BasicBlock | null): BasicBlock | null {
    let current = cur;
    for (const stmt of stmts) {
      if (current === null) break;
      current = this.lowerStmt(stmt, current);
    }
    return current;
  }

  private lowerStmt(stmt: CStmt, cur: BasicBlock): BasicBlock | null {
    switch (stmt.kind) {
      case "block":
        return this.lowerStmtList(stmt.body, cur);

      case "func": {
        cur.addInstruction(
          this.cfg.createInstruction("c_func_enter", stmt.name, [stmt.name], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        for (const p of stmt.params) {
          cur.addInstruction(
            this.cfg.createInstruction("c_param", p.name, [p.type], {
              param: p,
              line: stmt.line,
              col: stmt.col,
            }),
          );
        }
        const funcExit = this.cfg.createBlock(`func_exit_${stmt.name}`);
        const prevReturnTarget = this.returnTargetId;
        this.returnTargetId = funcExit.id;
        const bodyEnd = this.lowerStmtList(stmt.body, cur);
        this.returnTargetId = prevReturnTarget;
        if (bodyEnd !== null) {
          this.cfg.addEdge(bodyEnd.id, funcExit.id, CFGEdgeKind.Normal);
        }
        funcExit.addInstruction(
          this.cfg.createInstruction("c_func_exit", stmt.name, [stmt.name], {
            line: stmt.line,
            col: stmt.col,
          }),
        );
        return funcExit;
      }

      case "decl": {
        const operands: unknown[] = [];
        if (stmt.init) operands.push(formatCExpr(stmt.init));
        if (stmt.arraySize !== undefined) operands.push(stmt.arraySize);
        if (stmt.initElements) {
          for (const el of stmt.initElements) operands.push(formatCExpr(el));
        }
        cur.addInstruction(
          this.cfg.createInstruction("c_decl", stmt.name, operands, {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        return cur;
      }

      case "assign": {
        const targetVar =
          stmt.target.type === "var"
            ? stmt.target.name
            : stmt.target.type === "port"
              ? `$${stmt.target.portName}`
              : stmt.target.type === "deref"
                ? `*${stmt.target.pointerName}`
                : `${stmt.target.arrayName}[]`;
        cur.addInstruction(
          this.cfg.createInstruction("c_assign", targetVar, [stmt.op, formatCExpr(stmt.expr)], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        return cur;
      }

      case "call": {
        cur.addInstruction(
          this.cfg.createInstruction("c_call", undefined, [stmt.callee, ...stmt.args.map(formatCExpr)], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        return cur;
      }

      case "if": {
        cur.addInstruction(
          this.cfg.createInstruction("c_branch", undefined, [formatCExpr(stmt.condition)], {
            condition: stmt.condition,
            line: stmt.line,
            col: stmt.col,
          }),
        );

        const thenBlock = this.cfg.createBlock("if_then");
        const hasElse = Boolean(stmt.elseBody && stmt.elseBody.length > 0);
        const elseBlock = hasElse ? this.cfg.createBlock("if_else") : null;

        this.cfg.addEdge(cur.id, thenBlock.id, CFGEdgeKind.TrueBranch, makeEdgeCondition(stmt.condition, false));

        if (elseBlock) {
          this.cfg.addEdge(cur.id, elseBlock.id, CFGEdgeKind.FalseBranch, makeEdgeCondition(stmt.condition, true));
          const thenEnd = this.lowerStmtList(stmt.thenBody, thenBlock);
          const elseEnd = this.lowerStmtList(stmt.elseBody!, elseBlock);
          if (thenEnd === null && elseEnd === null) {
            return null;
          }
          const mergeBlock = this.cfg.createBlock("if_merge");
          if (thenEnd !== null) {
            this.cfg.addEdge(thenEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
          }
          if (elseEnd !== null) {
            this.cfg.addEdge(elseEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
          }
          return mergeBlock;
        }

        const mergeBlock = this.cfg.createBlock("if_merge");
        this.cfg.addEdge(cur.id, mergeBlock.id, CFGEdgeKind.FalseBranch, makeEdgeCondition(stmt.condition, true));
        const thenEnd = this.lowerStmtList(stmt.thenBody, thenBlock);
        if (thenEnd !== null) {
          this.cfg.addEdge(thenEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
        }
        return mergeBlock;
      }

      case "while": {
        const headerBlock = this.cfg.createBlock("while_header");
        const bodyBlock = this.cfg.createBlock("while_body");
        const exitBlock = this.cfg.createBlock("while_exit");

        this.cfg.addEdge(cur.id, headerBlock.id, CFGEdgeKind.Normal);
        headerBlock.addInstruction(
          this.cfg.createInstruction("c_branch", undefined, [formatCExpr(stmt.condition)], {
            condition: stmt.condition,
            line: stmt.line,
            col: stmt.col,
          }),
        );

        this.cfg.addEdge(
          headerBlock.id,
          bodyBlock.id,
          CFGEdgeKind.TrueBranch,
          makeEdgeCondition(stmt.condition, false),
        );
        this.cfg.addEdge(
          headerBlock.id,
          exitBlock.id,
          CFGEdgeKind.FalseBranch,
          makeEdgeCondition(stmt.condition, true),
        );

        this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: headerBlock.id });
        const bodyEnd = this.lowerStmtList(stmt.body, bodyBlock);
        this.loopStack.pop();

        if (bodyEnd !== null) {
          this.cfg.addEdge(bodyEnd.id, headerBlock.id, CFGEdgeKind.Normal);
        }
        return exitBlock;
      }

      case "for": {
        let preHeader: BasicBlock | null = cur;
        if (stmt.init) {
          preHeader = this.lowerStmt(stmt.init, cur);
          if (preHeader === null) return null;
        }

        const headerBlock = this.cfg.createBlock("for_header");
        const bodyBlock = this.cfg.createBlock("for_body");
        const stepBlock = this.cfg.createBlock("for_step");
        const exitBlock = this.cfg.createBlock("for_exit");

        this.cfg.addEdge(preHeader.id, headerBlock.id, CFGEdgeKind.Normal);

        if (stmt.condition) {
          headerBlock.addInstruction(
            this.cfg.createInstruction("c_branch", undefined, [formatCExpr(stmt.condition)], {
              condition: stmt.condition,
              line: stmt.line,
              col: stmt.col,
            }),
          );
          this.cfg.addEdge(
            headerBlock.id,
            bodyBlock.id,
            CFGEdgeKind.TrueBranch,
            makeEdgeCondition(stmt.condition, false),
          );
          this.cfg.addEdge(
            headerBlock.id,
            exitBlock.id,
            CFGEdgeKind.FalseBranch,
            makeEdgeCondition(stmt.condition, true),
          );
        } else {
          this.cfg.addEdge(headerBlock.id, bodyBlock.id, CFGEdgeKind.Normal);
        }

        this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: stepBlock.id });
        const bodyEnd = this.lowerStmtList(stmt.body, bodyBlock);
        this.loopStack.pop();

        if (bodyEnd !== null) {
          this.cfg.addEdge(bodyEnd.id, stepBlock.id, CFGEdgeKind.Normal);
        }

        let stepEnd: BasicBlock | null = stepBlock;
        if (stmt.step) {
          stepEnd = this.lowerStmt(stmt.step, stepBlock);
        }
        if (stepEnd !== null) {
          this.cfg.addEdge(stepEnd.id, headerBlock.id, CFGEdgeKind.Normal);
        }

        return exitBlock;
      }

      case "switch": {
        cur.addInstruction(
          this.cfg.createInstruction("c_switch", undefined, [formatCExpr(stmt.expr)], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        const mergeBlock = this.cfg.createBlock("switch_merge");
        const enclosingContinue = this.loopStack[this.loopStack.length - 1]?.continueTarget;
        this.loopStack.push({ breakTarget: mergeBlock.id, continueTarget: enclosingContinue });

        const caseBlocks = stmt.cases.map((c, idx) =>
          this.cfg.createBlock(c.isDefault ? "switch_default" : `switch_case_${idx}`),
        );
        let hasDefault = false;

        for (let i = 0; i < stmt.cases.length; i++) {
          const c = stmt.cases[i]!;
          const cBlock = caseBlocks[i]!;
          if (c.isDefault) {
            hasDefault = true;
            this.cfg.addEdge(cur.id, cBlock.id, CFGEdgeKind.Normal);
          } else {
            const firstVal = c.values[0];
            const cond: CExpr | undefined = firstVal
              ? { kind: "binary", op: "==", left: stmt.expr, right: firstVal, line: c.line, col: c.col }
              : undefined;
            this.cfg.addEdge(
              cur.id,
              cBlock.id,
              CFGEdgeKind.TrueBranch,
              cond ? makeEdgeCondition(cond, false) : undefined,
            );
          }

          const caseEnd = this.lowerStmtList(c.body, cBlock);
          if (caseEnd !== null) {
            if (!c.hasBreak && i + 1 < caseBlocks.length) {
              this.cfg.addEdge(caseEnd.id, caseBlocks[i + 1]!.id, CFGEdgeKind.Normal);
            } else {
              this.cfg.addEdge(caseEnd.id, mergeBlock.id, CFGEdgeKind.Normal);
            }
          }
        }

        if (!hasDefault) {
          this.cfg.addEdge(cur.id, mergeBlock.id, CFGEdgeKind.FalseBranch);
        }

        this.loopStack.pop();
        return mergeBlock;
      }

      case "break": {
        cur.addInstruction(
          this.cfg.createInstruction("c_break", undefined, [], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        const top = this.loopStack[this.loopStack.length - 1];
        if (top) {
          this.cfg.addEdge(cur.id, top.breakTarget, CFGEdgeKind.Normal);
        }
        return null;
      }

      case "continue": {
        cur.addInstruction(
          this.cfg.createInstruction("c_continue", undefined, [], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        for (let i = this.loopStack.length - 1; i >= 0; i--) {
          const target = this.loopStack[i]!.continueTarget;
          if (target !== undefined) {
            this.cfg.addEdge(cur.id, target, CFGEdgeKind.Normal);
            break;
          }
        }
        return null;
      }

      case "return": {
        cur.addInstruction(
          this.cfg.createInstruction("c_return", undefined, stmt.expr ? [formatCExpr(stmt.expr)] : [], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        this.cfg.addEdge(cur.id, this.returnTargetId, CFGEdgeKind.Return);
        return null;
      }
    }
  }
}

// =============================================================================
// ReducedProductState Transfer Functions (Intervals + OctagonDBM + TVPI + Memory)
// =============================================================================

function hasIntervalVar(env: ReducedProductState["intervals"], name: string): boolean {
  for (const [k] of env.entries()) {
    if (k === name) return true;
  }
  return false;
}

function isNullCExpr(expr: CExpr): boolean {
  if (expr.kind === "boolean" && expr.isNull) return true;
  if (expr.kind === "number" && expr.value === 0) return true;
  if (expr.kind === "var" && expr.name === "NULL") return true;
  if (expr.kind === "cast" && isNullCExpr(expr.expr)) return true;
  return false;
}

function resolveMemorySlot(name: string, state: ReducedProductState): string {
  const stackSlot = `stack:${name}`;
  if (state.memory.store.has(stackSlot) || state.memory.locations.has(stackSlot)) {
    return stackSlot;
  }
  return `param:${name}`;
}

function forgetVarInRelational(state: ReducedProductState, varName: string): void {
  const idx = state.varIndices.get(varName);
  if (idx !== undefined) {
    state.octagon.forget(idx);
  }
  for (const key of Array.from(state.tvpi.pairs.keys())) {
    const [u, v] = key.split("|");
    if (u === varName || v === varName) {
      state.tvpi.pairs.delete(key);
    }
  }
}

function negateRelOp(op: string): string {
  switch (op) {
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    case "==":
      return "!=";
    case "!=":
      return "==";
    default:
      return op;
  }
}

function flipRelOp(op: string): string {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    default:
      return op;
  }
}

/**
 * Creates instruction and edge transfer functions over `ReducedProductState`
 * (`IntervalEnvironment` + `OctagonDBM` + `TvpiState` + `MemoryStoreState`)
 * for use with `FixpointSolver` on CFGs built by `CtoCFGLowerer`.
 */
export function createCCfgTransferFunctions(options: CCfgTransferOptions = {}): CCfgTransferFunctions {
  const staticArraySizes = new Map<string, number>();
  if (options.arraySizes instanceof Map) {
    for (const [k, v] of options.arraySizes) staticArraySizes.set(k, v);
  } else if (options.arraySizes) {
    for (const [k, v] of Object.entries(options.arraySizes)) staticArraySizes.set(k, v);
  }
  const pointerVars = new Set<string>();
  const pointerSizes = new Map<string, number>();
  const summaries = options.summaries;
  const knownBitsDomain = new KnownBitsDomain(32);
  const typestateDomain = new TypestateDomain();
  const checkHeapLeaks = options.checkHeapLeaks ?? false;

  function emitTypestateViolations(
    violations: readonly TypestateViolation[],
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): void {
    for (const v of violations) {
      let category: RTECheckResult["category"] = "use_after_free";
      if (v.rule === "MISRA-C-22.2" || v.op === "free") {
        category = "double_free";
      } else if (v.message.includes("NULL")) {
        category = "null_dereference";
      } else if (v.protocol === MUTEX_PROTOCOL.name) {
        category = "alias_violation";
      }
      collector({
        instId,
        category,
        verdict: v.kind === "definite" ? "definite_bug" : "potential_bug",
        description: `[${v.rule}] ${v.message}`,
      });
    }
  }

  function extractResourceName(expr: CExpr | undefined): string | null {
    if (!expr) return null;
    if (expr.kind === "var") return expr.name;
    if (expr.kind === "addressof") {
      return expr.target?.kind === "var" ? expr.target.name : expr.varName;
    }
    if (expr.kind === "cast") return extractResourceName(expr.expr);
    return null;
  }

  function fopenOpFromArgs(args: readonly CExpr[]): string {
    const modeArg = args[1];
    if (modeArg?.kind === "string") {
      const m = modeArg.value;
      if (m.includes("+")) return "fopen_rw_may_fail";
      if (m.includes("w") || m.includes("a")) return "fopen_w_may_fail";
    }
    return "fopen_r_may_fail";
  }

  function ensureTypestateInit(ts: TypestateState): TypestateState {
    return ts.isTopState ? TypestateState.empty() : ts;
  }

  function evalKnownBits(expr: CExpr, state: ReducedProductState): KnownBitsValue {
    const width = 32;
    switch (expr.kind) {
      case "number":
        return Number.isInteger(expr.value)
          ? KnownBitsValue.const(BigInt(Math.trunc(expr.value)), width)
          : KnownBitsValue.top(width);
      case "boolean":
        return KnownBitsValue.const(expr.value ? 1n : 0n, width);
      case "var": {
        const kb = state.knownBits.get(expr.name);
        const alignedKb = kb.width === width ? kb : kb.zeroExtend(width);
        const iv = state.intervals.get(expr.name);
        if (!iv.isTop() && !iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high) && iv.low >= 0) {
          const met = alignedKb.meetWithInterval(iv, false);
          return met.isBottom() ? alignedKb : met;
        }
        return alignedKb;
      }
      case "cast":
        return evalKnownBits(expr.expr, state);
      case "unary": {
        const inner = evalKnownBits(expr.expr, state);
        if (expr.op === "~") return inner.not();
        if (expr.op === "-") return inner.neg();
        return KnownBitsValue.top(width);
      }
      case "binary": {
        const l = evalKnownBits(expr.left, state);
        const r = evalKnownBits(expr.right, state);
        switch (expr.op) {
          case "&":
            return l.and(r);
          case "|":
            return l.or(r);
          case "^":
            return l.xor(r);
          case "<<":
            return l.shl(r);
          case ">>": {
            const leftIv = expr.left.kind === "var" ? state.intervals.get(expr.left.name) : NumericalInterval.TOP;
            const arith = !leftIv.isTop() && leftIv.low < 0;
            return l.shr(r, arith);
          }
          case "+":
            return l.add(r);
          case "-":
            return l.sub(r);
          default:
            return KnownBitsValue.top(width);
        }
      }
      default:
        return KnownBitsValue.top(width);
    }
  }

  function tryEvalConstBigInt(expr: CExpr): bigint | null {
    switch (expr.kind) {
      case "number":
        return Number.isInteger(expr.value) ? BigInt(Math.trunc(expr.value)) : null;
      case "boolean":
        return expr.value ? 1n : 0n;
      case "unary": {
        const v = tryEvalConstBigInt(expr.expr);
        if (v === null) return null;
        if (expr.op === "-") return -v;
        if (expr.op === "+") return v;
        if (expr.op === "~") return ~v & 0xffffffffn;
        return null;
      }
      case "binary": {
        const l = tryEvalConstBigInt(expr.left);
        const r = tryEvalConstBigInt(expr.right);
        if (l === null || r === null) return null;
        switch (expr.op) {
          case "&":
            return l & r;
          case "|":
            return l | r;
          case "^":
            return l ^ r;
          case "<<":
            return r >= 0n && r < 64n ? l << r : null;
          case ">>":
            return r >= 0n && r < 64n ? l >> r : null;
          case "+":
            return l + r;
          case "-":
            return l - r;
          default:
            return null;
        }
      }
      default:
        return null;
    }
  }

  function emitDerefChecks(
    check: DerefCheckReport,
    exprLabel: string,
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): void {
    if (check.mayBeNull) {
      collector({
        instId,
        category: "null_dereference",
        verdict: check.definiteNull ? "definite_bug" : "potential_bug",
        description: `Potential null pointer dereference of '${exprLabel}' (status: ${check.definiteNull ? "null" : "maybe_null"}).`,
      });
    }
    if (check.mayBeUninit) {
      collector({
        instId,
        category: "uninitialized_pointer",
        verdict: "definite_bug",
        description: `Dereference of uninitialized pointer '${exprLabel}'.`,
      });
    }
    if (check.mayBeFreed) {
      collector({
        instId,
        category: "use_after_free",
        verdict: check.definiteFreed ? "definite_bug" : "potential_bug",
        description: `Potential use-after-free dereference of '${exprLabel}' (${check.definiteFreed ? "freed" : "maybe_freed"}).`,
      });
    }
  }

  function evalPtr(
    expr: CExpr,
    stateRef: { state: ReducedProductState },
    instId: number,
    collector: (c: RTECheckResult) => void,
    emitChecks: boolean,
  ): AbstractPtrValue {
    if (isNullCExpr(expr)) return ptrNull();

    switch (expr.kind) {
      case "var": {
        const slot = resolveMemorySlot(expr.name, stateRef.state);
        if (stateRef.state.memory.store.has(slot)) {
          return stateRef.state.memory.readSlot(slot);
        }
        const paramLoc = `param:${expr.name}`;
        let mem = stateRef.state.memory;
        if (!mem.locations.has(paramLoc)) {
          mem = mem.allocLocation(paramLoc, "param", { liveness: "alive" });
        }
        const ptrVal = ptrTo(paramLoc, undefined, NumericalInterval.ZERO, false);
        mem = mem.writeSlot(paramLoc, ptrVal);
        stateRef.state = withMemory(stateRef.state, mem);
        return ptrVal;
      }
      case "cast":
        return evalPtr(expr.expr, stateRef, instId, collector, emitChecks);
      case "addressof": {
        const target = expr.target;
        if (!target || target.kind === "var") {
          const vName = target?.kind === "var" ? target.name : expr.varName;
          const locId = resolveMemorySlot(vName, stateRef.state);
          let mem = stateRef.state.memory;
          if (!mem.locations.has(locId)) {
            mem = mem.allocLocation(locId, "stack", { liveness: "alive" });
            stateRef.state = withMemory(stateRef.state, mem);
          }
          return stateRef.state.memory.addressOf(locId);
        }
        if (target.kind === "member") {
          if (target.isArrow) {
            const basePtr = evalPtr(target.object, stateRef, instId, collector, emitChecks);
            const { ptr, check } = stateRef.state.memory.fieldAddressOf(basePtr, target.field);
            if (emitChecks) emitDerefChecks(check, formatCExpr(target.object), instId, collector);
            return ptr;
          }
          const basePtr = evalPtr(target.object, stateRef, instId, collector, emitChecks);
          const first = basePtr.targets.values().next().value;
          const baseLoc = first?.locId ?? `stack:${formatCExpr(target.object)}`;
          return stateRef.state.memory.addressOf(baseLoc, target.field);
        }
        if (target.kind === "deref") {
          return evalPtr(target.expr, stateRef, instId, collector, emitChecks);
        }
        return stateRef.state.memory.addressOf(`stack:${expr.varName}`);
      }
      case "deref": {
        const inner = evalPtr(expr.expr, stateRef, instId, collector, emitChecks);
        const check = stateRef.state.memory.derefRead(inner);
        if (emitChecks) emitDerefChecks(check, formatCExpr(expr.expr), instId, collector);
        return check.value;
      }
      case "member": {
        if (expr.isArrow) {
          const basePtr = evalPtr(expr.object, stateRef, instId, collector, emitChecks);
          const check = stateRef.state.memory.fieldRead(basePtr, expr.field);
          if (emitChecks) emitDerefChecks(check, formatCExpr(expr.object), instId, collector);
          return check.value;
        }
        const basePtr = evalPtr(expr.object, stateRef, instId, collector, emitChecks);
        const first = basePtr.targets.values().next().value;
        const baseLoc = first?.locId ?? `stack:${formatCExpr(expr.object)}`;
        return stateRef.state.memory.readSlot(slotKey(baseLoc, expr.field));
      }
      case "call": {
        const fn = expr.callee.toLowerCase();
        if (fn === "malloc" || fn === "calloc" || fn === "realloc") {
          const heapId = `heap:${expr.line ?? instId}:${expr.col ?? 0}`;
          const mem = stateRef.state.memory.allocLocation(heapId, "heap", { liveness: "alive" });
          stateRef.state = withMemory(stateRef.state, mem);
          return ptrTo(heapId, undefined, NumericalInterval.ZERO, true);
        }
        return ptrTo(`summary:ret_${fn}`, undefined, NumericalInterval.ZERO, true);
      }
      case "binary": {
        if ((expr.op === "+" || expr.op === "-") && expr.left.kind === "var") {
          const basePtr = evalPtr(expr.left, stateRef, instId, collector, emitChecks);
          const offIv = evalInterval(expr.right, stateRef, instId, collector);
          const signedOff = expr.op === "+" ? offIv : new NumericalInterval(-offIv.high, -offIv.low);
          const cap = pointerSizes.get(expr.left.name) ?? staticArraySizes.get(expr.left.name);
          if (emitChecks && cap !== undefined && (signedOff.low < 0 || signedOff.high >= cap)) {
            const definite = signedOff.high < 0 || signedOff.low >= cap;
            collector({
              instId,
              category: "pointer_out_of_bounds",
              verdict: definite ? "definite_bug" : "potential_bug",
              description: `Pointer arithmetic '${expr.left.name} ${expr.op} offset' with offset [${signedOff.low}, ${signedOff.high}] exceeds bounds [0, ${Math.max(0, cap - 1)}].`,
            });
          }
          return basePtr;
        }
        return ptrNull();
      }
      default:
        return ptrNull();
    }
  }

  function withMemory(state: ReducedProductState, mem: ReducedProductState["memory"]): ReducedProductState {
    return new ReducedProductState(
      state.intervals,
      state.octagon,
      state.varIndices,
      state.arraySegments,
      state.isBottomState,
      state.tvpi,
      mem,
      state.knownBits,
      state.typestate,
    );
  }

  function withKnownBits(state: ReducedProductState, knownBits: ReducedProductState["knownBits"]): ReducedProductState {
    return new ReducedProductState(
      state.intervals,
      state.octagon,
      state.varIndices,
      state.arraySegments,
      state.isBottomState || knownBits.isBottomState,
      state.tvpi,
      state.memory,
      knownBits,
      state.typestate,
    );
  }

  function withTypestate(state: ReducedProductState, typestate: ReducedProductState["typestate"]): ReducedProductState {
    return new ReducedProductState(
      state.intervals,
      state.octagon,
      state.varIndices,
      state.arraySegments,
      state.isBottomState || typestate.isBottomState,
      state.tvpi,
      state.memory,
      state.knownBits,
      typestate,
    );
  }

  function evalInterval(
    expr: CExpr,
    stateRef: { state: ReducedProductState },
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): NumericalInterval {
    const state = stateRef.state;
    switch (expr.kind) {
      case "number":
        return NumericalInterval.const(expr.value);
      case "boolean":
        return NumericalInterval.const(expr.value ? 1 : 0);
      case "string":
        return NumericalInterval.ZERO;
      case "var":
        return state.intervals.get(expr.name);
      case "port":
        return hasIntervalVar(state.intervals, expr.portName)
          ? state.intervals.get(expr.portName)
          : state.intervals.get(`$${expr.portName}`);
      case "special":
        return state.intervals.get(expr.name);
      case "subscript": {
        const idxIv = evalInterval(expr.indexExpr, stateRef, instId, collector);
        const cap =
          pointerSizes.get(expr.arrayName) ??
          staticArraySizes.get(expr.arrayName) ??
          state.memory.locations.get(`stack:${expr.arrayName}`)?.size?.high;
        if (cap !== undefined && Number.isFinite(cap)) {
          if (idxIv.low < 0 || idxIv.high >= cap) {
            const definite = idxIv.high < 0 || idxIv.low >= cap;
            collector({
              instId,
              category: "array_out_of_bounds",
              verdict: definite ? "definite_bug" : "potential_bug",
              description: `Array index [${idxIv.low}, ${idxIv.high}] is out of bounds for '${expr.arrayName}[${cap}]'.`,
            });
          }
        } else if (idxIv.high < 0) {
          collector({
            instId,
            category: "array_out_of_bounds",
            verdict: "definite_bug",
            description: `Negative array index [${idxIv.low}, ${idxIv.high}] on '${expr.arrayName}'.`,
          });
        }
        return state.intervals.get(`${expr.arrayName}[]`);
      }
      case "deref": {
        evalPtr(expr, stateRef, instId, collector, true);
        return NumericalInterval.TOP;
      }
      case "addressof": {
        evalPtr(expr, stateRef, instId, collector, true);
        return NumericalInterval.ONE;
      }
      case "member": {
        evalPtr(expr, stateRef, instId, collector, true);
        return NumericalInterval.TOP;
      }
      case "cast": {
        const inner = evalInterval(expr.expr, stateRef, instId, collector);
        const t = expr.targetType.trim().toLowerCase();
        if (t === "bool") {
          if (inner.low > 0 || inner.high < 0) return NumericalInterval.ONE;
          if (inner.isDefiniteZero()) return NumericalInterval.ZERO;
          return new NumericalInterval(0, 1);
        }
        return inner;
      }
      case "ternary": {
        const condIv = evalInterval(expr.cond, stateRef, instId, collector);
        if (condIv.low > 0 || condIv.high < 0) {
          return evalInterval(expr.thenExpr, stateRef, instId, collector);
        }
        if (condIv.isDefiniteZero()) {
          return evalInterval(expr.elseExpr, stateRef, instId, collector);
        }
        const tIv = evalInterval(expr.thenExpr, stateRef, instId, collector);
        const eIv = evalInterval(expr.elseExpr, stateRef, instId, collector);
        return tIv.join(eIv);
      }
      case "unary": {
        const inner = evalInterval(expr.expr, stateRef, instId, collector);
        if (expr.op === "-") return new NumericalInterval(-inner.high, -inner.low);
        if (expr.op === "+") return inner;
        if (expr.op === "~") {
          const kb = evalKnownBits(expr, stateRef.state);
          return kb.isTop() ? NumericalInterval.TOP : kb.toNumericalInterval(false);
        }
        if (expr.op === "!") {
          if (inner.isDefiniteZero()) return NumericalInterval.ONE;
          if (inner.low > 0 || inner.high < 0) return NumericalInterval.ZERO;
          return new NumericalInterval(0, 1);
        }
        return NumericalInterval.TOP;
      }
      case "binary": {
        const l = evalInterval(expr.left, stateRef, instId, collector);
        const r = evalInterval(expr.right, stateRef, instId, collector);
        switch (expr.op) {
          case "+": {
            if (expr.left.kind === "var") {
              const cap = pointerSizes.get(expr.left.name) ?? staticArraySizes.get(expr.left.name);
              if (cap !== undefined && (r.low < 0 || r.high >= cap)) {
                const definite = r.high < 0 || r.low >= cap;
                collector({
                  instId,
                  category: "pointer_out_of_bounds",
                  verdict: definite ? "definite_bug" : "potential_bug",
                  description: `Pointer arithmetic '${expr.left.name} + offset' with offset [${r.low}, ${r.high}] exceeds bounds [0, ${Math.max(0, cap - 1)}].`,
                });
              }
            }
            return new NumericalInterval(l.low + r.low, l.high + r.high);
          }
          case "-":
            return new NumericalInterval(l.low - r.high, l.high - r.low);
          case "*": {
            const prods = [l.low * r.low, l.low * r.high, l.high * r.low, l.high * r.high].filter(
              (v) => !Number.isNaN(v),
            );
            return prods.length === 0
              ? NumericalInterval.TOP
              : new NumericalInterval(Math.min(...prods), Math.max(...prods));
          }
          case "/":
          case "%": {
            if (r.canBeZero()) {
              collector({
                instId,
                category: "division_by_zero",
                verdict: r.isDefiniteZero() ? "definite_bug" : "potential_bug",
                description: r.isDefiniteZero()
                  ? `Division by zero: divisor evaluates to constant 0.`
                  : `Potential division by zero: divisor interval [${r.low}, ${r.high}] contains 0.`,
              });
              return NumericalInterval.TOP;
            }
            if (expr.op === "%") {
              const bound = Math.max(Math.abs(r.low), Math.abs(r.high)) - 1;
              return new NumericalInterval(l.low >= 0 ? 0 : -bound, bound);
            }
            const quots = [l.low / r.low, l.low / r.high, l.high / r.low, l.high / r.high].filter(
              (v) => !Number.isNaN(v),
            );
            return quots.length === 0
              ? NumericalInterval.TOP
              : new NumericalInterval(Math.min(...quots), Math.max(...quots));
          }
          case "<<":
          case ">>": {
            const shiftCheck = checkShiftUB(l, r, 32, expr.op === "<<", true);
            if (shiftCheck.mayBeUB) {
              const definiteUB = r.low >= 32 || r.high < 0;
              collector({
                instId,
                category: "integer_overflow",
                verdict: definiteUB ? "definite_bug" : "potential_bug",
                description: `Potential undefined behavior in '${expr.op}' shift: ${shiftCheck.reason}.`,
              });
            }
            const kbShift = evalKnownBits(expr, stateRef.state);
            return kbShift.isTop() ? NumericalInterval.TOP : kbShift.toNumericalInterval(false);
          }
          case "&":
          case "|":
          case "^": {
            const kbBit = evalKnownBits(expr, stateRef.state);
            return kbBit.isTop() ? NumericalInterval.TOP : kbBit.toNumericalInterval(false);
          }
          case "<":
            if (l.high < r.low) return NumericalInterval.ONE;
            if (l.low >= r.high) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          case "<=":
            if (l.high <= r.low) return NumericalInterval.ONE;
            if (l.low > r.high) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          case ">":
            if (l.low > r.high) return NumericalInterval.ONE;
            if (l.high <= r.low) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          case ">=":
            if (l.low >= r.high) return NumericalInterval.ONE;
            if (l.high < r.low) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          case "==":
            if (l.isConstant() && r.isConstant() && l.low === r.low) return NumericalInterval.ONE;
            if (l.high < r.low || r.high < l.low) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          case "!=":
            if (l.high < r.low || r.high < l.low) return NumericalInterval.ONE;
            if (l.isConstant() && r.isConstant() && l.low === r.low) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          default:
            return new NumericalInterval(0, 1);
        }
      }
      case "math":
      case "call": {
        const fnName = (expr.kind === "math" ? expr.func : expr.callee).toLowerCase();
        const argIvs = expr.args.map((a) => evalInterval(a, stateRef, instId, collector));
        const a0 = argIvs[0] ?? NumericalInterval.TOP;
        const a1 = argIvs[1] ?? NumericalInterval.TOP;

        if (fnName === "sqrt") {
          if (a0.low < 0) {
            collector({
              instId,
              category: "math_domain",
              verdict: a0.high < 0 ? "definite_bug" : "potential_bug",
              description: `Math domain violation in 'sqrt': argument interval [${a0.low}, ${a0.high}] includes negative values.`,
            });
          }
          return new NumericalInterval(Math.sqrt(Math.max(0, a0.low)), Math.sqrt(Math.max(0, a0.high)));
        }
        if (fnName === "log" || fnName === "log10") {
          if (a0.low <= 0) {
            collector({
              instId,
              category: "math_domain",
              verdict: a0.high <= 0 ? "definite_bug" : "potential_bug",
              description: `Math domain violation in '${fnName}': argument interval [${a0.low}, ${a0.high}] includes non-positive values.`,
            });
          }
          const fn = fnName === "log10" ? Math.log10 : Math.log;
          return new NumericalInterval(a0.low > 0 ? fn(a0.low) : -Infinity, a0.high > 0 ? fn(a0.high) : Infinity);
        }
        if (fnName === "asin" || fnName === "acos") {
          if (a0.low < -1 || a0.high > 1) {
            collector({
              instId,
              category: "math_domain",
              verdict: a0.high < -1 || a0.low > 1 ? "definite_bug" : "potential_bug",
              description: `Math domain violation in '${fnName}': argument interval [${a0.low}, ${a0.high}] exceeds [-1, 1].`,
            });
          }
          return fnName === "asin"
            ? new NumericalInterval(-Math.PI / 2, Math.PI / 2)
            : new NumericalInterval(0, Math.PI);
        }
        if (fnName === "sin" || fnName === "cos") return new NumericalInterval(-1, 1);
        if (fnName === "fabs" || fnName === "abs") {
          if (a0.low >= 0) return a0;
          if (a0.high <= 0) return new NumericalInterval(-a0.high, -a0.low);
          return new NumericalInterval(0, Math.max(-a0.low, a0.high));
        }
        if (fnName === "fmin") return new NumericalInterval(Math.min(a0.low, a1.low), Math.min(a0.high, a1.high));
        if (fnName === "fmax") return new NumericalInterval(Math.max(a0.low, a1.low), Math.max(a0.high, a1.high));
        if (fnName === "free" && expr.args.length >= 1) {
          const arg0 = expr.args[0];
          if (arg0) {
            const argPtr = evalPtr(arg0, stateRef, instId, collector, false);
            const freeRes = stateRef.state.memory.freePointer(argPtr);
            stateRef.state = withMemory(stateRef.state, freeRes.state);
            if (freeRes.doubleFree || freeRes.maybeDoubleFree) {
              collector({
                instId,
                category: "double_free",
                verdict: freeRes.doubleFree ? "definite_bug" : "potential_bug",
                description: `Potential double-free of pointer '${formatCExpr(arg0)}'.`,
              });
            }
            let ts = ensureTypestateInit(stateRef.state.typestate);
            for (const target of argPtr.targets.values()) {
              const entry = ts.getResource(target.locId);
              if (entry?.protocolName === HEAP_LEAK_PROTOCOL.name) {
                const tr = typestateDomain.transition(ts, target.locId, HEAP_LEAK_PROTOCOL, "free");
                ts = tr.state;
                emitTypestateViolations(tr.violations, instId, collector);
              }
            }
            stateRef.state = withTypestate(stateRef.state, ts);
          }
          return NumericalInterval.ZERO;
        }
        if ((fnName === "fclose" || fnName === "close") && expr.args.length >= 1) {
          const resName = extractResourceName(expr.args[0]);
          if (resName) {
            const ts = ensureTypestateInit(stateRef.state.typestate);
            const tr = typestateDomain.transition(ts, resName, FILE_PROTOCOL, "fclose");
            stateRef.state = withTypestate(stateRef.state, tr.state);
            emitTypestateViolations(tr.violations, instId, collector);
          }
          return NumericalInterval.ZERO;
        }
        if (fnName === "fread" || fnName === "fgetc" || fnName === "fgets") {
          const streamExpr = fnName === "fread" ? expr.args[3] : fnName === "fgets" ? expr.args[2] : expr.args[0];
          const resName = extractResourceName(streamExpr);
          if (resName) {
            const ts = ensureTypestateInit(stateRef.state.typestate);
            const tr = typestateDomain.transition(ts, resName, FILE_PROTOCOL, "fread");
            stateRef.state = withTypestate(stateRef.state, tr.state);
            emitTypestateViolations(tr.violations, instId, collector);
          }
          return NumericalInterval.TOP;
        }
        if (fnName === "fwrite" || fnName === "fputc" || fnName === "fputs") {
          const streamExpr = fnName === "fwrite" ? expr.args[3] : expr.args[1];
          const resName = extractResourceName(streamExpr);
          if (resName) {
            const ts = ensureTypestateInit(stateRef.state.typestate);
            const tr = typestateDomain.transition(ts, resName, FILE_PROTOCOL, "fwrite");
            stateRef.state = withTypestate(stateRef.state, tr.state);
            emitTypestateViolations(tr.violations, instId, collector);
          }
          return NumericalInterval.TOP;
        }
        if ((fnName === "pthread_mutex_lock" || fnName === "mtx_lock") && expr.args.length >= 1) {
          const resName = extractResourceName(expr.args[0]);
          if (resName) {
            const ts = ensureTypestateInit(stateRef.state.typestate);
            const tr = typestateDomain.transition(ts, resName, MUTEX_PROTOCOL, "lock");
            stateRef.state = withTypestate(stateRef.state, tr.state);
            emitTypestateViolations(tr.violations, instId, collector);
            const cycles = typestateDomain.detectLockOrderCycles(tr.state);
            for (const cycle of cycles) {
              collector({
                instId,
                category: "alias_violation",
                verdict: "definite_bug",
                description: `[CON31-C] ${cycle.message}`,
              });
            }
          }
          return NumericalInterval.ZERO;
        }
        if ((fnName === "pthread_mutex_unlock" || fnName === "mtx_unlock") && expr.args.length >= 1) {
          const resName = extractResourceName(expr.args[0]);
          if (resName) {
            const ts = ensureTypestateInit(stateRef.state.typestate);
            const tr = typestateDomain.transition(ts, resName, MUTEX_PROTOCOL, "unlock");
            stateRef.state = withTypestate(stateRef.state, tr.state);
            emitTypestateViolations(tr.violations, instId, collector);
          }
          return NumericalInterval.ZERO;
        }
        const summary = summaries?.get(expr.kind === "call" ? expr.callee : fnName);
        if (summary?.returnInterval && !summary.returnInterval.isBottom()) {
          return summary.returnInterval;
        }
        return NumericalInterval.TOP;
      }
    }
  }

  function assignScalarWithRelations(
    state: ReducedProductState,
    targetVar: string,
    newIv: NumericalInterval,
    rhsExpr?: CExpr,
    kbOverride?: KnownBitsValue,
  ): ReducedProductState {
    const next = state.clone();
    forgetVarInRelational(next, targetVar);
    const updatedIntervals = next.intervals.set(targetVar, newIv);

    let updatedKb = next.knownBits;
    if (kbOverride !== undefined) {
      updatedKb = updatedKb.set(targetVar, kbOverride);
    } else if (rhsExpr) {
      const kbVal = evalKnownBits(rhsExpr, next);
      updatedKb = updatedKb.set(targetVar, kbVal);
    } else if (
      Number.isFinite(newIv.low) &&
      Number.isFinite(newIv.high) &&
      newIv.low === newIv.high &&
      Number.isInteger(newIv.low) &&
      newIv.low >= 0
    ) {
      updatedKb = updatedKb.set(targetVar, KnownBitsValue.const(BigInt(newIv.low), 32));
    }

    const out = new ReducedProductState(
      updatedIntervals,
      next.octagon,
      next.varIndices,
      next.arraySegments,
      false,
      next.tvpi,
      next.memory,
      updatedKb,
      next.typestate,
    );

    // Record exact relational constraints for simple affine assignments (x = y, x = y +- c, x = a*y + c)
    if (rhsExpr) {
      if (rhsExpr.kind === "var" && rhsExpr.name !== targetVar) {
        const idxX = out.getVarIndex(targetVar);
        const idxY = out.getVarIndex(rhsExpr.name);
        if (idxX < out.octagon.numVars && idxY < out.octagon.numVars) {
          out.octagon.assumeDiff(idxX, idxY, 0);
          out.octagon.assumeDiff(idxY, idxX, 0);
        }
        out.tvpi.addInequality(targetVar, rhsExpr.name, 1, -1, 0);
        out.tvpi.addInequality(targetVar, rhsExpr.name, -1, 1, 0);
      } else if (
        rhsExpr.kind === "binary" &&
        (rhsExpr.op === "+" || rhsExpr.op === "-") &&
        rhsExpr.left.kind === "var" &&
        rhsExpr.left.name !== targetVar &&
        rhsExpr.right.kind === "number" &&
        Number.isFinite(rhsExpr.right.value)
      ) {
        const c = rhsExpr.op === "+" ? rhsExpr.right.value : -rhsExpr.right.value;
        if (Number.isInteger(c)) {
          const idxX = out.getVarIndex(targetVar);
          const idxY = out.getVarIndex(rhsExpr.left.name);
          if (idxX < out.octagon.numVars && idxY < out.octagon.numVars) {
            out.octagon.assumeDiff(idxX, idxY, c);
            out.octagon.assumeDiff(idxY, idxX, -c);
          }
        }
        out.tvpi.addInequality(targetVar, rhsExpr.left.name, 1, -1, c);
        out.tvpi.addInequality(targetVar, rhsExpr.left.name, -1, 1, -c);
      } else if (
        rhsExpr.kind === "binary" &&
        rhsExpr.op === "*" &&
        ((rhsExpr.left.kind === "number" && rhsExpr.right.kind === "var" && rhsExpr.right.name !== targetVar) ||
          (rhsExpr.right.kind === "number" && rhsExpr.left.kind === "var" && rhsExpr.left.name !== targetVar))
      ) {
        const coeff = rhsExpr.left.kind === "number" ? rhsExpr.left.value : (rhsExpr.right as { value: number }).value;
        const srcVar = rhsExpr.left.kind === "var" ? rhsExpr.left.name : (rhsExpr.right as { name: string }).name;
        if (Number.isFinite(coeff)) {
          out.tvpi.addInequality(targetVar, srcVar, 1, -coeff, 0);
          out.tvpi.addInequality(targetVar, srcVar, -1, coeff, 0);
        }
      }
    }

    return out.reduce();
  }

  function refineByCondition(cond: CExpr, branch: boolean, inState: ReducedProductState): ReducedProductState {
    if (inState.isBottom()) return inState;

    if (cond.kind === "unary" && cond.op === "!") {
      return refineByCondition(cond.expr, !branch, inState);
    }
    if (cond.kind === "binary" && cond.op === "&&" && branch) {
      const s1 = refineByCondition(cond.left, true, inState);
      return refineByCondition(cond.right, true, s1);
    }
    if (cond.kind === "binary" && cond.op === "||" && !branch) {
      const s1 = refineByCondition(cond.left, false, inState);
      return refineByCondition(cond.right, false, s1);
    }

    const next = inState.clone();

    // Pointer truthiness: `if (p)`
    if (cond.kind === "var" && pointerVars.has(cond.name)) {
      const slot = resolveMemorySlot(cond.name, next);
      const refinedMem = branch ? next.memory.refineNonNull(slot) : next.memory.refineNull(slot);
      if (refinedMem.isBottom()) return ReducedProductState.bottom(next.octagon.numVars);
      let nextState = withMemory(next, refinedMem);
      if (nextState.typestate.getResource(cond.name)?.protocolName === FILE_PROTOCOL.name) {
        const refinedTs = typestateDomain.assumeResourceStates(
          nextState.typestate,
          cond.name,
          FILE_PROTOCOL,
          branch ? ["open_read", "open_write", "open_rw"] : ["null"],
        );
        if (refinedTs.isBottomState) return ReducedProductState.bottom(next.octagon.numVars);
        nextState = withTypestate(nextState, refinedTs);
      }
      return nextState.reduce();
    }

    // Pointer null comparison: `p != NULL` / `p == NULL`
    if (
      cond.kind === "binary" &&
      cond.left.kind === "var" &&
      pointerVars.has(cond.left.name) &&
      isNullCExpr(cond.right)
    ) {
      const pName = cond.left.name;
      const slot = resolveMemorySlot(pName, next);
      const isNonNullBranch = (cond.op === "!=" && branch) || (cond.op === "==" && !branch);
      const isNullBranch = (cond.op === "==" && branch) || (cond.op === "!=" && !branch);
      let refinedMem = next.memory;
      if (isNonNullBranch) {
        refinedMem = next.memory.refineNonNull(slot);
      } else if (isNullBranch) {
        refinedMem = next.memory.refineNull(slot);
      }
      if (refinedMem.isBottom()) return ReducedProductState.bottom(next.octagon.numVars);
      let nextState = withMemory(next, refinedMem);
      if (nextState.typestate.getResource(pName)?.protocolName === FILE_PROTOCOL.name) {
        const refinedTs = typestateDomain.assumeResourceStates(
          nextState.typestate,
          pName,
          FILE_PROTOCOL,
          isNonNullBranch ? ["open_read", "open_write", "open_rw"] : ["null"],
        );
        if (refinedTs.isBottomState) return ReducedProductState.bottom(next.octagon.numVars);
        nextState = withTypestate(nextState, refinedTs);
      }
      return nextState.reduce();
    }

    // Scalar truthiness: `if (x)`
    if (cond.kind === "var" && !pointerVars.has(cond.name)) {
      const cur = next.intervals.get(cond.name);
      if (!branch) {
        const meet = cur.meet(NumericalInterval.ZERO);
        if (meet.isBottom()) return ReducedProductState.bottom(next.octagon.numVars);
        const kbZero = knownBitsDomain.assumeEqualConst(next.knownBits, cond.name, 0n);
        if (kbZero.isBottomState) return ReducedProductState.bottom(next.octagon.numVars);
        return new ReducedProductState(
          next.intervals.set(cond.name, meet),
          next.octagon,
          next.varIndices,
          next.arraySegments,
          false,
          next.tvpi,
          next.memory,
          kbZero,
          next.typestate,
        ).reduce();
      }
      if (cur.isDefiniteZero()) return ReducedProductState.bottom(next.octagon.numVars);
      return next;
    }

    // Relational, bitmask, & interval comparisons
    if (cond.kind === "binary") {
      const rawOp = branch ? cond.op : negateRelOp(cond.op);
      const dummyRef = { state: next };
      const noop = () => {};

      // Bitmask truthiness: `if (flags & mask)` -> false branch forces (flags & mask) == 0
      if (cond.op === "&" && cond.left.kind === "var" && !branch) {
        const maskConst = tryEvalConstBigInt(cond.right);
        if (maskConst !== null) {
          const kbMask = knownBitsDomain.assumeBitmaskEqual(next.knownBits, cond.left.name, maskConst, 0n);
          if (kbMask.isBottomState) return ReducedProductState.bottom(next.octagon.numVars);
          return withKnownBits(next, kbMask).reduce();
        }
      }

      // Bitmask equality guard: `(flags & 0x04) == 0x02` or `(flags & 3) == 0`
      if (rawOp === "==" || rawOp === "!=") {
        const bitExpr =
          cond.left.kind === "binary" && cond.left.op === "&"
            ? cond.left
            : cond.right.kind === "binary" && cond.right.op === "&"
              ? cond.right
              : null;
        const otherExpr = bitExpr === cond.left ? cond.right : cond.left;
        if (bitExpr && bitExpr.left.kind === "var") {
          const maskConst = tryEvalConstBigInt(bitExpr.right);
          const expConst = tryEvalConstBigInt(otherExpr);
          if (maskConst !== null && expConst !== null) {
            if (rawOp === "==") {
              const refinedKb = knownBitsDomain.assumeBitmaskEqual(
                next.knownBits,
                bitExpr.left.name,
                maskConst,
                expConst,
              );
              if (refinedKb.isBottomState) {
                return ReducedProductState.bottom(next.octagon.numVars);
              }
              return withKnownBits(next, refinedKb).reduce();
            }
            // If `!=` and the bitmask value itself can never equal expConst, still feasible;
            // if bitmask is a single-bit mask and expConst == 0, bit must be 1.
            const isPow2 = maskConst > 0n && (maskConst & (maskConst - 1n)) === 0n;
            if (isPow2 && expConst === 0n) {
              const refinedKb = knownBitsDomain.assumeBitmaskEqual(
                next.knownBits,
                bitExpr.left.name,
                maskConst,
                maskConst,
              );
              if (refinedKb.isBottomState) {
                return ReducedProductState.bottom(next.octagon.numVars);
              }
              return withKnownBits(next, refinedKb).reduce();
            }
          }
        }
      }

      // Variable-to-variable relational constraint: `i < n`, `i <= n`, `i > n`, `i >= n`, `i == n`
      if (cond.left.kind === "var" && cond.right.kind === "var") {
        const lName = cond.left.name;
        const rName = cond.right.name;
        const idxL = next.getVarIndex(lName);
        const idxR = next.getVarIndex(rName);
        const lIv = next.intervals.get(lName);
        const rIv = next.intervals.get(rName);

        let intervals = next.intervals;
        if (rawOp === "<") {
          if (idxL < next.octagon.numVars && idxR < next.octagon.numVars) {
            next.octagon.assumeDiff(idxL, idxR, -1); // l - r <= -1
          }
          next.tvpi.addInequality(lName, rName, 1, -1, -1);
          if (Number.isFinite(rIv.high)) {
            intervals = intervals.set(lName, lIv.meet(new NumericalInterval(-Infinity, rIv.high - 1)));
          }
          if (Number.isFinite(lIv.low)) {
            intervals = intervals.set(rName, rIv.meet(new NumericalInterval(lIv.low + 1, Infinity)));
          }
        } else if (rawOp === "<=") {
          if (idxL < next.octagon.numVars && idxR < next.octagon.numVars) {
            next.octagon.assumeDiff(idxL, idxR, 0); // l - r <= 0
          }
          next.tvpi.addInequality(lName, rName, 1, -1, 0);
          if (Number.isFinite(rIv.high)) {
            intervals = intervals.set(lName, lIv.meet(new NumericalInterval(-Infinity, rIv.high)));
          }
          if (Number.isFinite(lIv.low)) {
            intervals = intervals.set(rName, rIv.meet(new NumericalInterval(lIv.low, Infinity)));
          }
        } else if (rawOp === ">") {
          if (idxL < next.octagon.numVars && idxR < next.octagon.numVars) {
            next.octagon.assumeDiff(idxR, idxL, -1); // r - l <= -1
          }
          next.tvpi.addInequality(rName, lName, 1, -1, -1);
          if (Number.isFinite(rIv.low)) {
            intervals = intervals.set(lName, lIv.meet(new NumericalInterval(rIv.low + 1, Infinity)));
          }
          if (Number.isFinite(lIv.high)) {
            intervals = intervals.set(rName, rIv.meet(new NumericalInterval(-Infinity, lIv.high - 1)));
          }
        } else if (rawOp === ">=") {
          if (idxL < next.octagon.numVars && idxR < next.octagon.numVars) {
            next.octagon.assumeDiff(idxR, idxL, 0); // r - l <= 0
          }
          next.tvpi.addInequality(rName, lName, 1, -1, 0);
          if (Number.isFinite(rIv.low)) {
            intervals = intervals.set(lName, lIv.meet(new NumericalInterval(rIv.low, Infinity)));
          }
          if (Number.isFinite(lIv.high)) {
            intervals = intervals.set(rName, rIv.meet(new NumericalInterval(-Infinity, lIv.high)));
          }
        } else if (rawOp === "==") {
          if (idxL < next.octagon.numVars && idxR < next.octagon.numVars) {
            next.octagon.assumeDiff(idxL, idxR, 0);
            next.octagon.assumeDiff(idxR, idxL, 0);
          }
          next.tvpi.addInequality(lName, rName, 1, -1, 0);
          next.tvpi.addInequality(lName, rName, -1, 1, 0);
          const meet = lIv.meet(rIv);
          intervals = intervals.set(lName, meet).set(rName, meet);
        }

        return new ReducedProductState(
          intervals,
          next.octagon,
          next.varIndices,
          next.arraySegments,
          false,
          next.tvpi,
          next.memory,
          next.knownBits,
          next.typestate,
        ).reduce();
      }

      // Variable vs expression: `i < 10`, `0 < i`, etc.
      let varName: string | null = null;
      let boundIv: NumericalInterval | null = null;
      let effectiveOp = rawOp;

      if (cond.left.kind === "var") {
        varName = cond.left.name;
        boundIv = evalInterval(cond.right, dummyRef, -1, noop);
      } else if (cond.right.kind === "var") {
        varName = cond.right.name;
        boundIv = evalInterval(cond.left, dummyRef, -1, noop);
        effectiveOp = flipRelOp(rawOp);
      }

      if (varName && boundIv && !boundIv.isBottom()) {
        const curIv = next.intervals.get(varName);
        let refined = curIv;
        if (effectiveOp === "<") {
          const upper = Number.isInteger(boundIv.high) ? boundIv.high - 1 : boundIv.high - 1e-9;
          refined = curIv.meet(new NumericalInterval(-Infinity, upper));
        } else if (effectiveOp === "<=") {
          refined = curIv.meet(new NumericalInterval(-Infinity, boundIv.high));
        } else if (effectiveOp === ">") {
          const lower = Number.isInteger(boundIv.low) ? boundIv.low + 1 : boundIv.low + 1e-9;
          refined = curIv.meet(new NumericalInterval(lower, Infinity));
        } else if (effectiveOp === ">=") {
          refined = curIv.meet(new NumericalInterval(boundIv.low, Infinity));
        } else if (effectiveOp === "==") {
          refined = curIv.meet(boundIv);
        } else if (effectiveOp === "!=" && boundIv.isDefiniteZero()) {
          if (curIv.isDefiniteZero()) {
            return ReducedProductState.bottom(next.octagon.numVars);
          }
          if (curIv.low === 0 && curIv.high > 0) {
            refined = new NumericalInterval(1e-9, curIv.high);
          } else if (curIv.high === 0 && curIv.low < 0) {
            refined = new NumericalInterval(curIv.low, -1e-9);
          }
        }

        if (refined.isBottom()) {
          return ReducedProductState.bottom(next.octagon.numVars);
        }

        let refinedKb = next.knownBits;
        if (effectiveOp === "==" && boundIv.isConstant() && Number.isInteger(boundIv.low) && boundIv.low >= 0) {
          refinedKb = knownBitsDomain.assumeEqualConst(refinedKb, varName, BigInt(boundIv.low));
          if (refinedKb.isBottomState) {
            return ReducedProductState.bottom(next.octagon.numVars);
          }
        }

        return new ReducedProductState(
          next.intervals.set(varName, refined),
          next.octagon,
          next.varIndices,
          next.arraySegments,
          false,
          next.tvpi,
          next.memory,
          refinedKb,
          next.typestate,
        ).reduce();
      }
    }

    return next;
  }

  const instructionTransfer: InstructionTransferFunction = (
    inst: CFGInstruction,
    inState: ReducedProductState,
    collector: (check: RTECheckResult) => void,
  ): ReducedProductState => {
    if (inState.isBottom()) return inState;

    const stateRef = { state: inState.clone() };

    switch (inst.op) {
      case "c_func_enter": {
        if (stateRef.state.typestate.isTopState) {
          stateRef.state = withTypestate(stateRef.state, TypestateState.empty());
        }
        return stateRef.state;
      }

      case "c_param": {
        const param = inst.metadata?.["param"] as
          { name: string; type: string; isPointer?: boolean | undefined } | undefined;
        if (!param) return stateRef.state;
        if (param.isPointer) {
          pointerVars.add(param.name);
          const paramLoc = `param:${param.name}`;
          const mem = stateRef.state.memory
            .allocLocation(paramLoc, "param", { liveness: "alive" })
            .writeSlot(paramLoc, ptrTo(paramLoc, undefined, NumericalInterval.ZERO, false));
          return withMemory(stateRef.state, mem);
        }
        if (!hasIntervalVar(stateRef.state.intervals, param.name)) {
          return new ReducedProductState(
            stateRef.state.intervals.set(param.name, NumericalInterval.TOP),
            stateRef.state.octagon,
            stateRef.state.varIndices,
            stateRef.state.arraySegments,
            false,
            stateRef.state.tvpi,
            stateRef.state.memory,
            stateRef.state.knownBits,
            stateRef.state.typestate,
          );
        }
        return stateRef.state;
      }

      case "c_decl": {
        const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "decl" }> | undefined;
        if (!stmt) return stateRef.state;

        if (stmt.arraySize !== undefined) {
          staticArraySizes.set(stmt.name, stmt.arraySize);
          const mem = stateRef.state.memory.allocLocation(`stack:${stmt.name}`, "stack", {
            size: NumericalInterval.const(stmt.arraySize),
            liveness: "alive",
          });
          stateRef.state = withMemory(stateRef.state, mem);
          let elemIv = NumericalInterval.ZERO;
          if (stmt.initElements && stmt.initElements.length > 0) {
            elemIv = evalInterval(stmt.initElements[0]!, stateRef, inst.id, collector);
            for (let i = 1; i < stmt.initElements.length; i++) {
              elemIv = elemIv.join(evalInterval(stmt.initElements[i]!, stateRef, inst.id, collector));
            }
          }
          return new ReducedProductState(
            stateRef.state.intervals.set(`${stmt.name}[]`, elemIv),
            stateRef.state.octagon,
            stateRef.state.varIndices,
            stateRef.state.arraySegments,
            false,
            stateRef.state.tvpi,
            stateRef.state.memory,
            stateRef.state.knownBits,
            stateRef.state.typestate,
          );
        }

        if (stmt.isPointer) {
          pointerVars.add(stmt.name);
          const ptrSlot = `stack:${stmt.name}`;
          let mem = stateRef.state.memory.allocLocation(ptrSlot, "stack", { liveness: "alive" });
          stateRef.state = withMemory(stateRef.state, mem);

          if (!stmt.init) {
            mem = stateRef.state.memory.writeSlot(ptrSlot, ptrUninit());
          } else if (isNullCExpr(stmt.init)) {
            mem = stateRef.state.memory.writeSlot(ptrSlot, ptrNull());
          } else if (stmt.init.kind === "var" && staticArraySizes.has(stmt.init.name)) {
            pointerSizes.set(stmt.name, staticArraySizes.get(stmt.init.name)!);
            mem = stateRef.state.memory.writeSlot(ptrSlot, stateRef.state.memory.addressOf(`stack:${stmt.init.name}`));
          } else {
            const ptrVal = evalPtr(stmt.init, stateRef, inst.id, collector, true);
            mem = stateRef.state.memory.writeSlot(ptrSlot, ptrVal);
          }
          stateRef.state = withMemory(stateRef.state, mem);

          let ts = ensureTypestateInit(stateRef.state.typestate);
          if (stmt.init?.kind === "call") {
            const calleeLower = stmt.init.callee.toLowerCase();
            if (calleeLower === "fopen") {
              ts = typestateDomain.initResource(ts, stmt.name, FILE_PROTOCOL);
              const tr = typestateDomain.transition(ts, stmt.name, FILE_PROTOCOL, fopenOpFromArgs(stmt.init.args));
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector);
            } else if (calleeLower === "malloc" || calleeLower === "calloc" || calleeLower === "realloc") {
              const heapId = `heap:${stmt.init.line ?? inst.id}:${stmt.init.col ?? 0}`;
              ts = typestateDomain.initResource(ts, heapId, HEAP_LEAK_PROTOCOL);
              const tr = typestateDomain.transition(ts, heapId, HEAP_LEAK_PROTOCOL, "malloc");
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector);
            }
          } else if (stmt.varType.includes("FILE")) {
            ts = typestateDomain.initResource(ts, stmt.name, FILE_PROTOCOL);
          }
          return withTypestate(stateRef.state, ts);
        }

        const mem = stateRef.state.memory.allocLocation(`stack:${stmt.name}`, "stack", { liveness: "alive" });
        stateRef.state = withMemory(stateRef.state, mem);

        if (stmt.varType.toLowerCase().includes("mutex")) {
          const ts = typestateDomain.initResource(
            ensureTypestateInit(stateRef.state.typestate),
            stmt.name,
            MUTEX_PROTOCOL,
          );
          stateRef.state = withTypestate(stateRef.state, ts);
        }

        const initIv = stmt.init ? evalInterval(stmt.init, stateRef, inst.id, collector) : NumericalInterval.ZERO;
        const normType = stmt.varType.trim().toLowerCase();
        const intSpec = INTEGER_TYPE_SPECS[normType];
        if (intSpec && Number.isFinite(initIv.low) && Number.isFinite(initIv.high)) {
          const ovf = checkIntegerOverflow(initIv, intSpec);
          if (ovf.mayOverflow) {
            collector({
              instId: inst.id,
              category: "integer_overflow",
              verdict: ovf.definiteOverflow ? "definite_bug" : "potential_bug",
              description: `Integer overflow/narrowing initializing '${normType} ${stmt.name}': value [${initIv.low}, ${initIv.high}] exceeds [${ovf.minAllowed}, ${ovf.maxAllowed}].`,
            });
          }
        }
        return assignScalarWithRelations(
          stateRef.state,
          stmt.name,
          initIv,
          stmt.init,
          stmt.init ? evalKnownBits(stmt.init, stateRef.state) : KnownBitsValue.const(0n, 32),
        );
      }

      case "c_assign": {
        const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "assign" }> | undefined;
        if (!stmt) return stateRef.state;

        const isFopenCall = stmt.expr.kind === "call" && stmt.expr.callee.toLowerCase() === "fopen";
        if (stmt.target.type === "var" && (pointerVars.has(stmt.target.name) || isFopenCall)) {
          pointerVars.add(stmt.target.name);
          const ptrSlot = resolveMemorySlot(stmt.target.name, stateRef.state);
          let ptrVal: AbstractPtrValue;
          if (isNullCExpr(stmt.expr)) {
            ptrVal = ptrNull();
          } else if (stmt.expr.kind === "var" && staticArraySizes.has(stmt.expr.name)) {
            pointerSizes.set(stmt.target.name, staticArraySizes.get(stmt.expr.name)!);
            ptrVal = stateRef.state.memory.addressOf(`stack:${stmt.expr.name}`);
          } else {
            ptrVal = evalPtr(stmt.expr, stateRef, inst.id, collector, true);
          }
          stateRef.state = withMemory(stateRef.state, stateRef.state.memory.writeSlot(ptrSlot, ptrVal));

          if (stmt.expr.kind === "call") {
            const calleeLower = stmt.expr.callee.toLowerCase();
            let ts = ensureTypestateInit(stateRef.state.typestate);
            if (calleeLower === "fopen") {
              const tr = typestateDomain.transition(
                ts,
                stmt.target.name,
                FILE_PROTOCOL,
                fopenOpFromArgs(stmt.expr.args),
              );
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector);
            } else if (calleeLower === "malloc" || calleeLower === "calloc" || calleeLower === "realloc") {
              const heapId = `heap:${stmt.expr.line ?? inst.id}:${stmt.expr.col ?? 0}`;
              ts = typestateDomain.initResource(ts, heapId, HEAP_LEAK_PROTOCOL);
              const tr = typestateDomain.transition(ts, heapId, HEAP_LEAK_PROTOCOL, "malloc");
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector);
            }
            stateRef.state = withTypestate(stateRef.state, ts);
          }
          return stateRef.state;
        }

        const rhsIv = evalInterval(stmt.expr, stateRef, inst.id, collector);

        if (stmt.target.type === "deref") {
          const pSlot = resolveMemorySlot(stmt.target.pointerName, stateRef.state);
          const pVal = stateRef.state.memory.readSlot(pSlot);
          const check = stateRef.state.memory.derefRead(pVal);
          emitDerefChecks(check, stmt.target.pointerName, inst.id, collector);
          const rhsPtr =
            stmt.expr.kind === "member" ||
            stmt.expr.kind === "addressof" ||
            stmt.expr.kind === "deref" ||
            isNullCExpr(stmt.expr)
              ? evalPtr(stmt.expr, stateRef, inst.id, collector, false)
              : ptrNull();
          const writeRes = stateRef.state.memory.derefWrite(pVal, rhsPtr);
          return withMemory(stateRef.state, writeRes.state);
        }

        if (stmt.target.type === "subscript") {
          evalInterval(
            {
              kind: "subscript",
              arrayName: stmt.target.arrayName,
              indexExpr: stmt.target.indexExpr,
              line: stmt.line,
              col: stmt.col,
            },
            stateRef,
            inst.id,
            collector,
          );
          const arrKey = `${stmt.target.arrayName}[]`;
          const prev = hasIntervalVar(stateRef.state.intervals, arrKey) ? stateRef.state.intervals.get(arrKey) : rhsIv;
          return new ReducedProductState(
            stateRef.state.intervals.set(arrKey, prev.join(rhsIv)),
            stateRef.state.octagon,
            stateRef.state.varIndices,
            stateRef.state.arraySegments,
            false,
            stateRef.state.tvpi,
            stateRef.state.memory,
            stateRef.state.knownBits,
            stateRef.state.typestate,
          );
        }

        const targetName = stmt.target.type === "var" ? stmt.target.name : `$${stmt.target.portName}`;
        const prevIv = hasIntervalVar(stateRef.state.intervals, targetName)
          ? stateRef.state.intervals.get(targetName)
          : NumericalInterval.ZERO;

        const prevKbRaw = stateRef.state.knownBits.get(targetName);
        const prevKb = prevKbRaw.width === 32 ? prevKbRaw : prevKbRaw.zeroExtend(32);
        const rhsKb = evalKnownBits(stmt.expr, stateRef.state);
        let nextKb: KnownBitsValue = rhsKb;

        let nextIv = rhsIv;
        if (stmt.op === "+=") {
          nextIv = new NumericalInterval(prevIv.low + rhsIv.low, prevIv.high + rhsIv.high);
          nextKb = prevKb.add(rhsKb);
        } else if (stmt.op === "-=") {
          nextIv = new NumericalInterval(prevIv.low - rhsIv.high, prevIv.high - rhsIv.low);
          nextKb = prevKb.sub(rhsKb);
        } else if (stmt.op === "*=") {
          const prods = [
            prevIv.low * rhsIv.low,
            prevIv.low * rhsIv.high,
            prevIv.high * rhsIv.low,
            prevIv.high * rhsIv.high,
          ].filter((v) => !Number.isNaN(v));
          nextIv =
            prods.length === 0 ? NumericalInterval.TOP : new NumericalInterval(Math.min(...prods), Math.max(...prods));
          nextKb = KnownBitsValue.top(32);
        } else if (stmt.op === "/=") {
          if (rhsIv.canBeZero()) {
            collector({
              instId: inst.id,
              category: "division_by_zero",
              verdict: rhsIv.isDefiniteZero() ? "definite_bug" : "potential_bug",
              description: `Potential division by zero in '/=' assignment: divisor [${rhsIv.low}, ${rhsIv.high}] contains 0.`,
            });
            nextIv = NumericalInterval.TOP;
          } else {
            const quots = [
              prevIv.low / rhsIv.low,
              prevIv.low / rhsIv.high,
              prevIv.high / rhsIv.low,
              prevIv.high / rhsIv.high,
            ].filter((v) => !Number.isNaN(v));
            nextIv =
              quots.length === 0
                ? NumericalInterval.TOP
                : new NumericalInterval(Math.min(...quots), Math.max(...quots));
          }
          nextKb = KnownBitsValue.top(32);
        }

        return assignScalarWithRelations(
          stateRef.state,
          targetName,
          nextIv,
          stmt.op === "=" ? stmt.expr : undefined,
          nextKb,
        );
      }

      case "c_call": {
        const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "call" }> | undefined;
        if (stmt) {
          evalInterval(
            { kind: "call", callee: stmt.callee, args: stmt.args, line: stmt.line, col: stmt.col },
            stateRef,
            inst.id,
            collector,
          );
        }
        return stateRef.state;
      }

      case "c_branch": {
        const cond = inst.metadata?.["condition"] as CExpr | undefined;
        if (cond) {
          evalInterval(cond, stateRef, inst.id, collector);
        }
        return stateRef.state;
      }

      case "c_return": {
        const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "return" }> | undefined;
        let ts = stateRef.state.typestate;
        if (stmt?.expr) {
          if (stmt.expr.kind === "addressof" || (stmt.expr.kind === "var" && pointerVars.has(stmt.expr.name))) {
            const retPtr = evalPtr(stmt.expr, stateRef, inst.id, collector, false);
            const escaped = stateRef.state.memory.findEscapingStackLocations(retPtr);
            if (escaped.length > 0) {
              const escName = escaped[0]?.replace(/^stack:/, "") ?? "";
              collector({
                instId: inst.id,
                category: "stack_escape",
                verdict: "definite_bug",
                description: `Returning address of local stack variable '${escName}' creates a dangling pointer.`,
              });
            }
            if (!ts.isTopState) {
              for (const target of retPtr.targets.values()) {
                if (ts.getResource(target.locId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
                  ts = typestateDomain.addPointsTo(ts, "return", target.locId);
                }
              }
              stateRef.state = withTypestate(stateRef.state, ts);
            }
          }
          const retIv = evalInterval(stmt.expr, stateRef, inst.id, collector);
          return assignScalarWithRelations(stateRef.state, "__return__", retIv);
        }
        return stateRef.state;
      }

      case "c_func_exit": {
        const ts = stateRef.state.typestate;
        if (!ts.isTopState) {
          const exitViolations = typestateDomain
            .checkScopeExit(ts)
            .filter((v) => checkHeapLeaks || v.protocol !== HEAP_LEAK_PROTOCOL.name);
          emitTypestateViolations(exitViolations, inst.id, collector);
        }
        return stateRef.state;
      }

      default:
        return stateRef.state;
    }
  };

  const edgeTransfer: EdgeTransferFunction = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
    if (outState.isBottom()) return outState;
    if (edge.kind !== CFGEdgeKind.TrueBranch && edge.kind !== CFGEdgeKind.FalseBranch) {
      return outState;
    }
    if (!isCCfgEdgeCondition(edge.conditionExpr)) {
      return outState;
    }
    const { expr, negated } = edge.conditionExpr;
    return refineByCondition(expr, !negated, outState);
  };

  return { instructionTransfer, edgeTransfer };
}

/**
 * Analyzes C AST statements (`CStmt[]`) with `@modelscript/runtime`'s `OwnershipBorrowAnalyzer`:
 *  - Use-after-free / double-free -> `OWNERSHIP_USE_AFTER_MOVE`
 *  - Mutable pointer aliasing (overlapping `&x` mut borrows, aliased call args, mutating while borrowed) -> `OWNERSHIP_MUT_ALIAS`
 *  - Returning address/borrow of local stack variable -> `OWNERSHIP_DANGLING_BORROW`
 *  - Unfreed, unescaped `malloc`/`calloc`/`realloc` allocations -> `OWNERSHIP_LEAK`
 */
export function analyzeCOwnershipAndBorrows(stmts: CStmt[], functionName?: string): COwnershipAnalysisResult {
  const funcStmt =
    stmts.find(
      (s): s is Extract<CStmt, { kind: "func" }> =>
        s.kind === "func" && (functionName === undefined || s.name === functionName),
    ) ?? stmts.find((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func");

  const resolvedName = funcStmt ? funcStmt.name : (functionName ?? "anonymous");
  const params = funcStmt ? funcStmt.params : [];
  const body = funcStmt ? funcStmt.body : stmts;

  const paramSpecs = params.map((p) => ({ name: p.name, origin: "param" as const }));
  const analyzer = new OwnershipBorrowAnalyzer(paramSpecs);
  const pointerVars = new Set<string>(params.filter((p) => p.isPointer).map((p) => p.name));
  const arrayVars = new Set<string>();
  const constVars = new Set<string>(params.filter((p) => p.type.toLowerCase().includes("const")).map((p) => p.name));

  function isPointerOrHeapVar(name: string, runner: OwnershipBorrowAnalyzer): boolean {
    if (pointerVars.has(name) || arrayVars.has(name)) return true;
    return runner.getRecord(name)?.origin === "heap";
  }

  let maxLine = funcStmt?.line ?? 1;

  function bumpLine(line: number | undefined): number {
    if (line !== undefined && line > maxLine) maxLine = line;
    return line ?? maxLine;
  }

  function extractVarOrTarget(expr: CExpr): string | null {
    if (expr.kind === "var") return expr.name;
    if (expr.kind === "addressof") {
      return expr.target?.kind === "var" ? expr.target.name : expr.varName;
    }
    if (expr.kind === "cast") return extractVarOrTarget(expr.expr);
    return null;
  }

  function isMallocExpr(expr: CExpr): boolean {
    if (expr.kind === "cast") return isMallocExpr(expr.expr);
    if (expr.kind !== "call") return false;
    const fn = expr.callee.toLowerCase();
    return fn === "malloc" || fn === "calloc" || fn === "realloc";
  }

  function visitExprReads(expr: CExpr, runner: OwnershipBorrowAnalyzer, line: number): void {
    switch (expr.kind) {
      case "deref": {
        visitExprReads(expr.expr, runner, line);
        const targetName = extractVarOrTarget(expr.expr);
        if (targetName) {
          runner.applyEvent({ kind: "deref_read", variable: targetName, line });
        }
        return;
      }
      case "member": {
        visitExprReads(expr.object, runner, line);
        if (expr.isArrow) {
          const baseName = extractVarOrTarget(expr.object);
          if (baseName) {
            runner.applyEvent({ kind: "deref_read", variable: baseName, field: expr.field, line });
          }
        }
        return;
      }
      case "subscript": {
        visitExprReads(expr.indexExpr, runner, line);
        if (pointerVars.has(expr.arrayName)) {
          runner.applyEvent({ kind: "deref_read", variable: expr.arrayName, line });
        }
        return;
      }
      case "binary":
        visitExprReads(expr.left, runner, line);
        visitExprReads(expr.right, runner, line);
        return;
      case "unary":
      case "cast":
        visitExprReads(expr.expr, runner, line);
        return;
      case "ternary":
        visitExprReads(expr.cond, runner, line);
        visitExprReads(expr.thenExpr, runner, line);
        visitExprReads(expr.elseExpr, runner, line);
        return;
      case "call":
      case "math": {
        const calleeLower = (expr.kind === "call" ? expr.callee : expr.func).toLowerCase();
        if (calleeLower === "free" && expr.args[0]) {
          const argName = extractVarOrTarget(expr.args[0]);
          if (argName) {
            runner.applyEvent({ kind: "free", variable: argName, line });
          }
          return;
        }
        for (const a of expr.args) visitExprReads(a, runner, line);
        if (expr.kind === "call" && expr.args.length >= 2) {
          emitCallAliasEvent(expr.callee, expr.args, runner, line);
        }
        return;
      }
      default:
        return;
    }
  }

  function emitCallAliasEvent(
    callee: string,
    args: readonly CExpr[],
    runner: OwnershipBorrowAnalyzer,
    line: number,
  ): void {
    const callArgs: { variable: string; mutable: boolean }[] = [];
    for (const a of args) {
      if (a.kind === "addressof") {
        const tgt = a.target?.kind === "var" ? a.target.name : a.varName;
        callArgs.push({ variable: tgt, mutable: true });
      } else if (a.kind === "var" && isPointerOrHeapVar(a.name, runner)) {
        callArgs.push({ variable: a.name, mutable: !constVars.has(a.name) });
      }
    }
    if (callArgs.length >= 2) {
      runner.applyEvent({
        kind: "alias_call",
        callee,
        args: callArgs,
        line,
      });
    }
  }

  function applyPointerAssign(varName: string, rhs: CExpr, runner: OwnershipBorrowAnalyzer, line: number): void {
    if (isMallocExpr(rhs)) {
      runner.applyEvent({ kind: "alloc", variable: varName, origin: "heap", line });
      return;
    }
    if (rhs.kind === "addressof") {
      const target = rhs.target?.kind === "var" ? rhs.target.name : rhs.varName;
      const evKind = constVars.has(varName) ? "shared_borrow" : "mut_borrow";
      runner.applyEvent({ kind: evKind, borrower: varName, target, line });
      return;
    }
    if (rhs.kind === "var" && isPointerOrHeapVar(rhs.name, runner)) {
      const evKind = constVars.has(varName) ? "shared_borrow" : "mut_borrow";
      runner.applyEvent({ kind: evKind, borrower: varName, target: rhs.name, line });
      return;
    }
    visitExprReads(rhs, runner, line);
  }

  function walkStmtList(list: readonly CStmt[], runner: OwnershipBorrowAnalyzer): boolean {
    for (const stmt of list) {
      const terminated = walkStmt(stmt, runner);
      if (terminated) return true;
    }
    return false;
  }

  function walkStmt(stmt: CStmt, runner: OwnershipBorrowAnalyzer): boolean {
    const line = bumpLine(stmt.line);
    switch (stmt.kind) {
      case "block":
        return walkStmtList(stmt.body, runner);

      case "decl": {
        if (stmt.varType.toLowerCase().includes("const")) {
          constVars.add(stmt.name);
        }
        if (stmt.isPointer) {
          pointerVars.add(stmt.name);
          if (stmt.init) {
            applyPointerAssign(stmt.name, stmt.init, runner, line);
          } else {
            runner.applyEvent({ kind: "alloc", variable: stmt.name, origin: "stack", line });
          }
          return false;
        }
        if (stmt.arraySize !== undefined) {
          arrayVars.add(stmt.name);
        }
        runner.applyEvent({ kind: "alloc", variable: stmt.name, origin: "stack", line });
        if (stmt.init) {
          visitExprReads(stmt.init, runner, line);
        }
        if (stmt.initElements) {
          for (const el of stmt.initElements) visitExprReads(el, runner, line);
        }
        return false;
      }

      case "assign": {
        if (stmt.target.type === "var" && pointerVars.has(stmt.target.name)) {
          applyPointerAssign(stmt.target.name, stmt.expr, runner, line);
          return false;
        }
        visitExprReads(stmt.expr, runner, line);
        if (stmt.target.type === "deref") {
          runner.applyEvent({ kind: "deref_write", variable: stmt.target.pointerName, line });
        } else if (stmt.target.type === "subscript") {
          visitExprReads(stmt.target.indexExpr, runner, line);
          if (pointerVars.has(stmt.target.arrayName)) {
            runner.applyEvent({ kind: "deref_write", variable: stmt.target.arrayName, line });
          }
        }
        return false;
      }

      case "call": {
        const fnLower = stmt.callee.toLowerCase();
        if (fnLower === "free" && stmt.args[0]) {
          const argName = extractVarOrTarget(stmt.args[0]);
          if (argName) {
            runner.applyEvent({ kind: "free", variable: argName, line });
          }
          return false;
        }
        for (const a of stmt.args) visitExprReads(a, runner, line);
        if (stmt.args.length >= 2) {
          emitCallAliasEvent(stmt.callee, stmt.args, runner, line);
        }
        return false;
      }

      case "if": {
        visitExprReads(stmt.condition, runner, line);
        const thenRunner = runner.clone();
        const thenTerm = walkStmtList(stmt.thenBody, thenRunner);
        const elseRunner = runner.clone();
        const elseTerm = stmt.elseBody ? walkStmtList(stmt.elseBody, elseRunner) : false;

        if (thenTerm && elseTerm) {
          thenRunner.joinFrom(elseRunner);
          runner.copyStateFrom(thenRunner);
          return true;
        }
        if (thenTerm) {
          elseRunner.mergeViolationsFrom(thenRunner);
          runner.copyStateFrom(elseRunner);
          return false;
        }
        if (elseTerm) {
          thenRunner.mergeViolationsFrom(elseRunner);
          runner.copyStateFrom(thenRunner);
          return false;
        }
        thenRunner.joinFrom(elseRunner);
        runner.copyStateFrom(thenRunner);
        return false;
      }

      case "while": {
        visitExprReads(stmt.condition, runner, line);
        const bodyRunner = runner.clone();
        walkStmtList(stmt.body, bodyRunner);
        runner.joinFrom(bodyRunner);
        return false;
      }

      case "for": {
        if (stmt.init) walkStmt(stmt.init, runner);
        if (stmt.condition) visitExprReads(stmt.condition, runner, line);
        const bodyRunner = runner.clone();
        walkStmtList(stmt.body, bodyRunner);
        if (stmt.step) walkStmt(stmt.step, bodyRunner);
        runner.joinFrom(bodyRunner);
        return false;
      }

      case "switch": {
        visitExprReads(stmt.expr, runner, line);
        for (const c of stmt.cases) {
          const caseRunner = runner.clone();
          walkStmtList(c.body, caseRunner);
          runner.joinFrom(caseRunner);
        }
        return false;
      }

      case "return": {
        if (stmt.expr) {
          if (stmt.expr.kind === "addressof") {
            const target = stmt.expr.target?.kind === "var" ? stmt.expr.target.name : stmt.expr.varName;
            runner.applyEvent({ kind: "return_ref", variable: target, line });
          } else if (stmt.expr.kind === "var" && isPointerOrHeapVar(stmt.expr.name, runner)) {
            runner.applyEvent({ kind: "return_ref", variable: stmt.expr.name, line });
          } else {
            visitExprReads(stmt.expr, runner, line);
          }
        }
        runner.applyEvent({ kind: "function_exit", line });
        return true;
      }

      case "break":
      case "continue":
        return true;

      case "func":
        return walkStmtList(stmt.body, runner);
    }
  }

  const allReturned = walkStmtList(body, analyzer);
  if (!allReturned) {
    analyzer.applyEvent({ kind: "function_exit", line: maxLine });
  }
  const result = analyzer.finalize(resolvedName, paramSpecs, maxLine);
  return {
    functionName: resolvedName,
    summary: result.summary,
    violations: result.violations,
  };
}
