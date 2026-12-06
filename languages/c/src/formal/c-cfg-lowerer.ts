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
  CongruenceDomain,
  CongruenceValue,
  DMA_PROTOCOL,
  FILE_PROTOCOL,
  FixpointSolver,
  FloatErrorDomain,
  FloatErrorValue,
  GenericCFG,
  HEAP_LEAK_PROTOCOL,
  IRQ_PROTOCOL,
  KnownBitsDomain,
  KnownBitsValue,
  MUTEX_PROTOCOL,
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
  type FloatPrecision,
  type FunctionSummaryRegistry,
  type InstructionTransferFunction,
  type OwnershipSummary,
  type OwnershipViolation,
  type RTECheckResult,
  type TypestateViolation,
  type VerificationSummary,
} from "@modelscript/formal";
import { checkIntegerOverflow, checkShiftUB, INTEGER_TYPE_SPECS, NumericalInterval } from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";

export interface CKnownBitsDiagnostic {
  code: "C_VERIFY_TAUTOLOGICAL_BITMASK" | "C_VERIFY_MISALIGNED_CAST";
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
}

export interface CTypestateCfgDiagnostic {
  code: string;
  rule: string;
  protocol: string;
  resourceId: string;
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
}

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
  /** Default floating-point precision for `FloatErrorDomain` analysis (default `"float64"`). */
  defaultFloatPrecision?: FloatPrecision | undefined;
  /** Maximum acceptable absolute floating-point rounding error tolerance. */
  floatErrorTolerance?: number | undefined;
  /** Maximum acceptable relative floating-point rounding error tolerance. */
  floatRelErrorTolerance?: number | undefined;
  /** Emit `nan_propagation` RTE checks for reachable `NaN`/`±Inf` flags in `FloatErrorDomain`. */
  checkFloatNanInf?: boolean | undefined;
  /** Enable floating-point precision/cancellation RTE checks via `FloatErrorDomain`. */
  checkFloatPrecision?: boolean | undefined;
  /** Optional callback receiving `KnownBitsDomain` diagnostics (tautological bitmask / misaligned cast). */
  onKnownBitsDiagnostic?: ((diag: CKnownBitsDiagnostic) => void) | undefined;
  /** Optional callback receiving structured `TypestateDomain` violations. */
  onTypestateViolation?: ((diag: CTypestateCfgDiagnostic) => void) | undefined;
}

export interface CCfgExtendedOptions extends CCfgTransferOptions {
  maxIterations?: number | undefined;
  inputIntervals?: Record<string, { min: number; max: number }> | undefined;
}

export interface CCfgExtendedResult {
  typestateViolations: CTypestateCfgDiagnostic[];
  knownBitsDiagnostics: CKnownBitsDiagnostic[];
  unreachableLines: Set<number>;
  intervals: Map<string, { min: number; max: number }>;
  intervalsByLine: Map<number, Map<string, { min: number; max: number }>>;
  rteChecks: RTECheckResult[];
  visitedLines?: Set<number> | undefined;
  rteCheckLocations?: Map<number, { line: number; col: number }> | undefined;
  summary?: VerificationSummary | undefined;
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
    case "update":
      return expr.prefix ? `${expr.op}${formatCExpr(expr.target)}` : `${formatCExpr(expr.target)}${expr.op}`;
    case "sizeof":
      return expr.targetType
        ? `sizeof(${expr.targetType})`
        : expr.targetExpr
          ? `sizeof(${formatCExpr(expr.targetExpr)})`
          : "sizeof";
    case "indirectCall":
      return `${formatCExpr(expr.calleeExpr)}(${expr.args.map(formatCExpr).join(", ")})`;
    case "compoundLiteral":
      return `(${expr.targetType}){...}`;
    case "assignExpr":
      return `(${formatCExpr(expr.target)} ${expr.op} ${formatCExpr(expr.value)})`;
    case "comma":
      return `(${expr.exprs.map(formatCExpr).join(", ")})`;
    case "alignof":
      return expr.targetType
        ? `_Alignof(${expr.targetType})`
        : expr.targetExpr
          ? `_Alignof(${formatCExpr(expr.targetExpr)})`
          : "_Alignof";
    case "generic":
      return `_Generic(${formatCExpr(expr.controlExpr)}, ...)`;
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
                : stmt.target.type === "subscript"
                  ? `${stmt.target.arrayName}[]`
                  : stmt.target.type === "member"
                    ? `${formatCExpr(stmt.target.object)}${stmt.target.isArrow ? "->" : "."}${stmt.target.field}`
                    : stmt.target.type === "derefExpr"
                      ? `*${formatCExpr(stmt.target.expr)}`
                      : `${formatCExpr(stmt.target.base)}[]`;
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
          headerBlock.addInstruction(
            this.cfg.createInstruction("c_branch", undefined, ["1"], {
              condition: undefined,
              isUnboundedFor: true,
              line: stmt.line,
              col: stmt.col,
            }),
          );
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

      case "doWhile": {
        const bodyBlock = this.cfg.createBlock("dowhile_body");
        const condBlock = this.cfg.createBlock("dowhile_cond");
        const exitBlock = this.cfg.createBlock("dowhile_exit");
        this.cfg.addEdge(cur.id, bodyBlock.id, CFGEdgeKind.Normal);
        this.loopStack.push({ breakTarget: exitBlock.id, continueTarget: condBlock.id });
        const bodyEnd = this.lowerStmtList(stmt.body, bodyBlock);
        this.loopStack.pop();
        if (bodyEnd !== null) {
          this.cfg.addEdge(bodyEnd.id, condBlock.id, CFGEdgeKind.Normal);
        }
        condBlock.addInstruction(
          this.cfg.createInstruction("c_branch", undefined, [formatCExpr(stmt.condition)], {
            condition: stmt.condition,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        this.cfg.addEdge(condBlock.id, bodyBlock.id, CFGEdgeKind.TrueBranch, makeEdgeCondition(stmt.condition, false));
        this.cfg.addEdge(condBlock.id, exitBlock.id, CFGEdgeKind.FalseBranch, makeEdgeCondition(stmt.condition, true));
        return exitBlock;
      }

      case "expr": {
        cur.addInstruction(
          this.cfg.createInstruction("c_expr", undefined, [formatCExpr(stmt.expr)], {
            stmt,
            line: stmt.line,
            col: stmt.col,
          }),
        );
        return cur;
      }

      default:
        return cur;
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
  const pointerElemSizes = new Map<string, number>();
  const dmaBufferToChannel = new Map<string, string>();
  const paramPtrVars = new Set<string>();
  const summaries = options.summaries;
  const knownBitsDomain = new KnownBitsDomain(32);
  const typestateDomain = new TypestateDomain();
  const defaultFloatPrecision: FloatPrecision = options.defaultFloatPrecision ?? "float64";
  const floatErrorDomain = new FloatErrorDomain(defaultFloatPrecision);
  const congruenceDomain = new CongruenceDomain();
  const varPrecisions = new Map<string, FloatPrecision>();
  const varIsFloat = new Set<string>();
  const varIsInteger = new Set<string>();
  const floatErrorTolerance = options.floatErrorTolerance;
  const floatRelErrorTolerance = options.floatRelErrorTolerance;
  const checkFloatNanInf = options.checkFloatNanInf ?? false;
  const checkFloatPrecision = options.checkFloatPrecision ?? false;
  const checkHeapLeaks = options.checkHeapLeaks ?? false;
  const onKnownBitsDiagnostic = options.onKnownBitsDiagnostic;
  const onTypestateViolation = options.onTypestateViolation;

  function requiredPointerAlignment(typeStr: string): number {
    const t = typeStr.toLowerCase();
    if (!t.includes("*")) return 1;
    if (/\b(double|long\s+long|int64_t|uint64_t|intmax_t|uintmax_t)\b/.test(t)) return 8;
    if (/\b(int|float|int32_t|uint32_t|uint|long)\b/.test(t)) return 4;
    if (/\b(short|int16_t|uint16_t)\b/.test(t)) return 2;
    return 1;
  }

  function pointerElementByteSize(typeStr: string): number {
    const t = typeStr.toLowerCase();
    if (/\b(double|long\s+long|int64_t|uint64_t|size_t|intptr_t|uintptr_t)\b/.test(t)) return 8;
    if (/\b(int|float|int32_t|uint32_t|long)\b/.test(t)) return 4;
    if (/\b(short|int16_t|uint16_t)\b/.test(t)) return 2;
    return 1;
  }

  function evalPointerKnownBits(expr: CExpr, state: ReducedProductState): KnownBitsValue {
    const width = 32;
    switch (expr.kind) {
      case "number":
        return Number.isInteger(expr.value)
          ? KnownBitsValue.const(BigInt(Math.trunc(expr.value)), width)
          : KnownBitsValue.top(width);
      case "var": {
        if (state.knownBits.get(expr.name) && !state.knownBits.get(expr.name).isTop()) {
          const kb = state.knownBits.get(expr.name);
          return kb.width === width ? kb : kb.zeroExtend(width);
        }
        return KnownBitsValue.top(width);
      }
      case "addressof": {
        const targetName = expr.target?.kind === "var" ? expr.target.name : expr.varName;
        const elemSz = pointerElemSizes.get(targetName) ?? 4;
        const alignMask = elemSz >= 8 ? 7n : elemSz >= 4 ? 3n : elemSz >= 2 ? 1n : 0n;
        return alignMask > 0n ? KnownBitsValue.fromBits(alignMask, 0n, width) : KnownBitsValue.top(width);
      }
      case "cast":
        return evalPointerKnownBits(expr.expr, state);
      case "call": {
        const fn = expr.callee.toLowerCase();
        if (fn === "malloc" || fn === "calloc" || fn === "realloc") {
          return KnownBitsValue.fromBits(7n, 0n, width);
        }
        return KnownBitsValue.top(width);
      }
      case "binary": {
        if (expr.op === "+" || expr.op === "-") {
          const baseKb = evalPointerKnownBits(expr.left, state);
          if (baseKb.isTop()) return KnownBitsValue.top(width);
          let offKb = evalKnownBits(expr.right, state);
          if (expr.left.kind === "var") {
            const elemSz = pointerElemSizes.get(expr.left.name) ?? 1;
            if (elemSz > 1) {
              const offConst = tryEvalConstBigInt(expr.right);
              offKb =
                offConst !== null
                  ? KnownBitsValue.const(offConst * BigInt(elemSz), width)
                  : KnownBitsValue.fromBits(BigInt(elemSz - 1), 0n, width);
            }
          }
          return expr.op === "+" ? baseKb.add(offKb) : baseKb.sub(offKb);
        }
        return evalKnownBits(expr, state);
      }
      default:
        return evalKnownBits(expr, state);
    }
  }

  function gcdBigLocal(a: bigint, b: bigint): bigint {
    let x = a < 0n ? -a : a;
    let y = b < 0n ? -b : b;
    while (y !== 0n) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x;
  }

  function checkMisalignedCastExpr(expr: CExpr, state: ReducedProductState, instLine: number, instCol: number): void {
    if (!onKnownBitsDiagnostic || expr.kind !== "cast") return;
    const reqAlign = requiredPointerAlignment(expr.targetType);
    if (reqAlign <= 1) return;
    const alignMask = BigInt(reqAlign - 1);
    const kb = evalPointerKnownBits(expr.expr, state);
    const definiteBadBits = (kb.knownOne & alignMask) !== 0n;
    let congruenceConflict = false;
    if (kb.congruence && kb.congruence.modulus !== 0n) {
      const g = gcdBigLocal(kb.congruence.modulus, BigInt(reqAlign));
      if (g > 1n && kb.congruence.remainder % g !== 0n) {
        congruenceConflict = true;
      }
    }
    const partialWeakerAlign = (kb.knownZero & alignMask) !== alignMask && (kb.knownZero & alignMask) !== 0n;
    if (definiteBadBits || congruenceConflict || partialWeakerAlign) {
      const line = expr.line ?? instLine;
      const col = expr.col ?? instCol;
      onKnownBitsDiagnostic({
        code: "C_VERIFY_MISALIGNED_CAST",
        severity: definiteBadBits || congruenceConflict ? "error" : "warning",
        message: `Misaligned pointer cast to '${expr.targetType}': pointer known-bits '${kb.toString()}' violate ${reqAlign}-byte alignment.`,
        line,
        col,
        column: col,
      });
    }
  }

  function checkTautologicalBitmaskExpr(expr: CExpr, instLine: number, instCol: number): void {
    if (!onKnownBitsDiagnostic || expr.kind !== "binary") return;
    if (expr.op !== "==" && expr.op !== "!=") return;
    const bitExpr =
      expr.left.kind === "binary" && expr.left.op === "&"
        ? expr.left
        : expr.right.kind === "binary" && expr.right.op === "&"
          ? expr.right
          : null;
    if (!bitExpr) return;
    const otherExpr = bitExpr === expr.left ? expr.right : expr.left;
    const maskLeft = tryEvalConstBigInt(bitExpr.left);
    const maskRight = tryEvalConstBigInt(bitExpr.right);
    const maskConst = maskRight ?? maskLeft;
    const valConst = tryEvalConstBigInt(otherExpr);
    if (maskConst === null || valConst === null) return;
    const mask32 = maskConst & 0xffffffffn;
    const val32 = valConst & 0xffffffffn;
    if ((val32 & ~mask32) !== 0n) {
      const line = expr.line ?? instLine;
      const col = expr.col ?? instCol;
      onKnownBitsDiagnostic({
        code: "C_VERIFY_TAUTOLOGICAL_BITMASK",
        severity: "warning",
        message: `Tautological bitmask comparison '${formatCExpr(expr)}': value 0x${val32.toString(16)} has bits outside mask 0x${mask32.toString(16)}.`,
        line,
        col,
        column: col,
      });
    }
  }

  function exprIsFloatingPoint(expr: CExpr): boolean {
    switch (expr.kind) {
      case "number":
        return !Number.isInteger(expr.value) || Boolean(expr.raw && /[.eEfF]/.test(expr.raw));
      case "var":
        return (
          varIsFloat.has(expr.name) ||
          expr.name === "NAN" ||
          expr.name === "INFINITY" ||
          expr.name === "HUGE_VAL" ||
          expr.name === "HUGE_VALF"
        );
      case "cast":
        return classifyCType(expr.targetType).isFloat || exprIsFloatingPoint(expr.expr);
      case "unary":
        return exprIsFloatingPoint(expr.expr);
      case "binary":
        return exprIsFloatingPoint(expr.left) || exprIsFloatingPoint(expr.right);
      case "ternary":
        return exprIsFloatingPoint(expr.thenExpr) || exprIsFloatingPoint(expr.elseExpr);
      case "math":
        return true;
      case "call": {
        const fn = expr.callee.toLowerCase();
        return (
          fn === "sqrt" ||
          fn === "log" ||
          fn === "log10" ||
          fn === "sin" ||
          fn === "cos" ||
          fn === "tan" ||
          fn === "asin" ||
          fn === "acos" ||
          fn === "exp" ||
          fn === "fabs" ||
          fn === "fmin" ||
          fn === "fmax"
        );
      }
      default:
        return false;
    }
  }

  function classifyCType(varType: string): { isFloat: boolean; isInteger: boolean; precision: FloatPrecision } {
    const norm = varType.trim().toLowerCase();
    if (/\bfloat\b/.test(norm)) {
      return { isFloat: true, isInteger: false, precision: "float32" };
    }
    if (/\b(double|real_t)\b/.test(norm)) {
      return { isFloat: true, isInteger: false, precision: "float64" };
    }
    if (
      /\b(int|short|long|char|bool|_bool|size_t|uint|int8_t|int16_t|int32_t|int64_t|uint8_t|uint16_t|uint32_t|uint64_t|intptr_t|uintptr_t)\b/.test(
        norm,
      )
    ) {
      return { isFloat: false, isInteger: true, precision: defaultFloatPrecision };
    }
    return { isFloat: false, isInteger: false, precision: defaultFloatPrecision };
  }

  function emitTypestateViolations(
    violations: readonly TypestateViolation[],
    instId: number,
    collector: (c: RTECheckResult) => void,
    line = 1,
    col = 1,
  ): void {
    for (const v of violations) {
      let category: RTECheckResult["category"] = "use_after_free";
      if (v.rule === "MISRA-C-22.2" || v.op === "free") {
        category = "double_free";
      } else if (v.message.includes("NULL")) {
        category = "null_dereference";
      } else if (
        v.protocol === MUTEX_PROTOCOL.name ||
        v.protocol === IRQ_PROTOCOL.name ||
        v.protocol === DMA_PROTOCOL.name
      ) {
        category = "alias_violation";
      }
      collector({
        instId,
        category,
        verdict: v.kind === "definite" ? "definite_bug" : "potential_bug",
        description: `[${v.rule}] ${v.message}`,
      });
      if (onTypestateViolation) {
        onTypestateViolation({
          code: v.rule,
          rule: v.rule,
          protocol: v.protocol,
          resourceId: v.resourceId,
          severity: v.kind === "definite" ? "error" : "warning",
          message: v.message,
          line,
          col,
          column: col,
        });
      }
    }
  }

  function checkDmaCpuWrite(
    targetName: string,
    stateRef: { state: ReducedProductState },
    instId: number,
    collector: (c: RTECheckResult) => void,
    line: number,
    col: number,
  ): void {
    const ts = stateRef.state.typestate;
    if (ts.isTopState || ts.isBottomState) return;
    const candidateIds = new Set<string>([targetName]);
    const mapped = dmaBufferToChannel.get(targetName);
    if (mapped) candidateIds.add(mapped);
    for (const resId of candidateIds) {
      const entry = ts.getResource(resId);
      if (entry?.protocolName === DMA_PROTOCOL.name) {
        const tr = typestateDomain.transition(ts, resId, DMA_PROTOCOL, "cpu_write");
        stateRef.state = withTypestate(stateRef.state, tr.state);
        emitTypestateViolations(tr.violations, instId, collector, line, col);
      }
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

  function cloneWith(
    state: ReducedProductState,
    patch: {
      intervals?: ReducedProductState["intervals"];
      octagon?: ReducedProductState["octagon"];
      varIndices?: ReducedProductState["varIndices"];
      arraySegments?: ReducedProductState["arraySegments"];
      isBottomState?: boolean;
      tvpi?: ReducedProductState["tvpi"];
      memory?: ReducedProductState["memory"];
      knownBits?: ReducedProductState["knownBits"];
      typestate?: ReducedProductState["typestate"];
      floatErrors?: ReducedProductState["floatErrors"];
      congruence?: ReducedProductState["congruence"];
    },
  ): ReducedProductState {
    return new ReducedProductState(
      patch.intervals ?? state.intervals,
      patch.octagon ?? state.octagon,
      patch.varIndices ?? state.varIndices,
      patch.arraySegments ?? state.arraySegments,
      patch.isBottomState ?? state.isBottomState,
      patch.tvpi ?? state.tvpi,
      patch.memory ?? state.memory,
      patch.knownBits ?? state.knownBits,
      patch.typestate ?? state.typestate,
      patch.floatErrors ?? state.floatErrors,
      patch.congruence ?? state.congruence,
    );
  }

  function withMemory(state: ReducedProductState, mem: ReducedProductState["memory"]): ReducedProductState {
    return cloneWith(state, { memory: mem });
  }

  function withKnownBits(state: ReducedProductState, knownBits: ReducedProductState["knownBits"]): ReducedProductState {
    return cloneWith(state, {
      isBottomState: state.isBottomState || knownBits.isBottomState,
      knownBits,
    });
  }

  function withTypestate(state: ReducedProductState, typestate: ReducedProductState["typestate"]): ReducedProductState {
    return cloneWith(state, {
      isBottomState: state.isBottomState || typestate.isBottomState,
      typestate,
    });
  }

  function evalCongruence(expr: CExpr, state: ReducedProductState): CongruenceValue {
    switch (expr.kind) {
      case "number":
        return Number.isInteger(expr.value) && Number.isSafeInteger(expr.value)
          ? CongruenceValue.const(expr.value)
          : CongruenceValue.TOP;
      case "boolean":
        return CongruenceValue.const(expr.value ? 1 : 0);
      case "var": {
        const cong = state.congruence.get(expr.name);
        if (!cong.isTop()) return cong;
        const iv = state.intervals.get(expr.name);
        if (iv.isConstant() && Number.isSafeInteger(iv.low)) {
          return CongruenceValue.const(iv.low);
        }
        return CongruenceValue.TOP;
      }
      case "port": {
        const key = hasIntervalVar(state.intervals, expr.portName) ? expr.portName : `$${expr.portName}`;
        return state.congruence.get(key);
      }
      case "cast": {
        const cls = classifyCType(expr.targetType);
        return cls.isInteger ? evalCongruence(expr.expr, state) : CongruenceValue.TOP;
      }
      case "unary": {
        const inner = evalCongruence(expr.expr, state);
        if (expr.op === "-") return inner.neg();
        if (expr.op === "+") return inner;
        return CongruenceValue.TOP;
      }
      case "binary": {
        const l = evalCongruence(expr.left, state);
        const r = evalCongruence(expr.right, state);
        switch (expr.op) {
          case "+":
            return l.add(r);
          case "-":
            return l.sub(r);
          case "*":
            return l.mul(r);
          case "%":
            return l.rem(r);
          case "<<":
            if (r.isConstant() && r.offset >= 0n && r.offset < 32n) {
              return l.mul(CongruenceValue.const(1n << r.offset));
            }
            return CongruenceValue.TOP;
          default:
            return CongruenceValue.TOP;
        }
      }
      case "ternary": {
        const condIv = evalInterval(expr.cond, { state }, -1, () => {});
        if (condIv.low > 0 || condIv.high < 0) return evalCongruence(expr.thenExpr, state);
        if (condIv.isDefiniteZero()) return evalCongruence(expr.elseExpr, state);
        return evalCongruence(expr.thenExpr, state).join(evalCongruence(expr.elseExpr, state));
      }
      default:
        return CongruenceValue.TOP;
    }
  }

  function exprUsesUnconstrainedTopFloat(expr: CExpr, state: ReducedProductState): boolean {
    switch (expr.kind) {
      case "number":
      case "boolean":
      case "string":
        return false;
      case "var": {
        if (expr.name === "NAN" || expr.name === "INFINITY" || expr.name === "HUGE_VAL" || expr.name === "HUGE_VALF") {
          return false;
        }
        if (state.floatErrors.has(expr.name)) {
          const fe = state.floatErrors.get(expr.name);
          return fe.isTop() || !fe.hasFiniteRealRange() || !Number.isFinite(fe.realLo) || !Number.isFinite(fe.realHi);
        }
        const iv = state.intervals.get(expr.name);
        return (!Number.isFinite(iv.low) || !Number.isFinite(iv.high)) && !iv.canBeNaN && !iv.canBeInf;
      }
      case "port": {
        const key = hasIntervalVar(state.intervals, expr.portName) ? expr.portName : `$${expr.portName}`;
        if (state.floatErrors.has(key)) {
          const fe = state.floatErrors.get(key);
          return fe.isTop() || !fe.hasFiniteRealRange() || !Number.isFinite(fe.realLo) || !Number.isFinite(fe.realHi);
        }
        const iv = state.intervals.get(key);
        return (!Number.isFinite(iv.low) || !Number.isFinite(iv.high)) && !iv.canBeNaN && !iv.canBeInf;
      }
      case "cast":
      case "unary":
        return exprUsesUnconstrainedTopFloat(expr.expr, state);
      case "binary":
        return exprUsesUnconstrainedTopFloat(expr.left, state) || exprUsesUnconstrainedTopFloat(expr.right, state);
      case "ternary":
        return (
          exprUsesUnconstrainedTopFloat(expr.thenExpr, state) || exprUsesUnconstrainedTopFloat(expr.elseExpr, state)
        );
      case "math":
      case "call":
        return expr.args.some((a) => exprUsesUnconstrainedTopFloat(a, state));
      default:
        return false;
    }
  }

  function evalFloatError(expr: CExpr, state: ReducedProductState, precisionHint?: FloatPrecision): FloatErrorValue {
    const prec = precisionHint ?? defaultFloatPrecision;
    switch (expr.kind) {
      case "number": {
        const raw = expr.raw?.toLowerCase() ?? "";
        const litPrec: FloatPrecision = raw.endsWith("f") ? "float32" : prec;
        return FloatErrorValue.const(expr.value, litPrec);
      }
      case "boolean":
        return FloatErrorValue.const(expr.value ? 1 : 0, prec);
      case "var": {
        if (expr.name === "NAN") return FloatErrorValue.const(NaN, prec);
        if (expr.name === "INFINITY" || expr.name === "HUGE_VAL" || expr.name === "HUGE_VALF") {
          return FloatErrorValue.const(Infinity, prec);
        }
        const varPrec = varPrecisions.get(expr.name) ?? prec;
        if (state.floatErrors.has(expr.name)) {
          const v = state.floatErrors.get(expr.name);
          return precisionHint && v.precision !== precisionHint ? v.castTo(precisionHint) : v;
        }
        const iv = state.intervals.get(expr.name);
        if (!iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
          return new FloatErrorValue({
            precision: varPrec,
            realLo: iv.low,
            realHi: iv.high,
            canBeNaN: iv.canBeNaN,
            canBeInf: iv.canBeInf,
          });
        }
        if (iv.canBeNaN || iv.canBeInf) {
          return new FloatErrorValue({
            precision: varPrec,
            realLo: iv.low,
            realHi: iv.high,
            canBeNaN: iv.canBeNaN,
            canBeInf: iv.canBeInf,
          });
        }
        return FloatErrorValue.top(varPrec);
      }
      case "port": {
        const key = hasIntervalVar(state.intervals, expr.portName) ? expr.portName : `$${expr.portName}`;
        if (state.floatErrors.has(key)) return state.floatErrors.get(key);
        const iv = state.intervals.get(key);
        if (!iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
          return FloatErrorValue.interval(iv.low, iv.high, prec);
        }
        return FloatErrorValue.top(prec);
      }
      case "cast": {
        const cls = classifyCType(expr.targetType);
        const inner = evalFloatError(expr.expr, state, cls.isFloat ? cls.precision : prec);
        return cls.isFloat ? inner.castTo(cls.precision) : inner;
      }
      case "unary": {
        const inner = evalFloatError(expr.expr, state, prec);
        if (expr.op === "-") return inner.neg();
        if (expr.op === "+") return inner;
        return FloatErrorValue.interval(0, 1, prec);
      }
      case "binary": {
        const l = evalFloatError(expr.left, state, prec);
        const r = evalFloatError(expr.right, state, l.precision);
        switch (expr.op) {
          case "+":
            return l.add(r);
          case "-":
            return l.sub(r);
          case "*":
            return l.mul(r);
          case "/":
            return l.div(r);
          default:
            return FloatErrorValue.interval(0, 1, prec);
        }
      }
      case "ternary": {
        const condIv = evalInterval(expr.cond, { state }, -1, () => {});
        if (condIv.low > 0 || condIv.high < 0) return evalFloatError(expr.thenExpr, state, prec);
        if (condIv.isDefiniteZero()) return evalFloatError(expr.elseExpr, state, prec);
        return evalFloatError(expr.thenExpr, state, prec).join(evalFloatError(expr.elseExpr, state, prec));
      }
      case "math":
      case "call": {
        const fnName = (expr.kind === "math" ? expr.func : expr.callee).toLowerCase();
        const a0 = expr.args[0] ? evalFloatError(expr.args[0], state, prec) : FloatErrorValue.top(prec);
        const a1 = expr.args[1] ? evalFloatError(expr.args[1], state, a0.precision) : FloatErrorValue.top(prec);
        if (fnName === "sqrt") return a0.sqrt();
        if (fnName === "fabs" || fnName === "abs") return a0.abs();
        if (fnName === "sin" || fnName === "cos") {
          return FloatErrorValue.interval(-1, 1, a0.precision, a0.maxAbsError);
        }
        if (fnName === "log" || fnName === "log10") {
          if (a0.isBottom()) return FloatErrorValue.bottom(a0.precision);
          const fn = fnName === "log10" ? Math.log10 : Math.log;
          const mayNeg = a0.realLo < 0 || a0.floatLo < 0 || !a0.hasFiniteRealRange();
          const mayZero = a0.canBeZero() || a0.realLo <= 0 || !a0.hasFiniteRealRange();
          const lo = a0.hasFiniteRealRange() && a0.realLo > 0 ? fn(a0.realLo) : -Infinity;
          const hi = a0.hasFiniteRealRange() && a0.realHi > 0 ? fn(a0.realHi) : Infinity;
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: lo,
            realHi: hi,
            errSlack: a0.maxAbsError,
            canBeNaN: a0.canBeNaN || mayNeg,
            canBeInf: a0.canBeInf || mayZero,
          });
        }
        if (fnName === "asin" || fnName === "acos") {
          const mayOob =
            !a0.hasFiniteRealRange() || a0.realLo < -1 || a0.realHi > 1 || a0.floatLo < -1 || a0.floatHi > 1;
          const lo = fnName === "asin" ? -Math.PI / 2 : 0;
          const hi = fnName === "asin" ? Math.PI / 2 : Math.PI;
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: lo,
            realHi: hi,
            errSlack: a0.maxAbsError,
            canBeNaN: a0.canBeNaN || mayOob,
            canBeInf: a0.canBeInf,
          });
        }
        if (fnName === "exp") {
          if (!a0.hasFiniteRealRange()) {
            return new FloatErrorValue({
              precision: a0.precision,
              realLo: Infinity,
              realHi: -Infinity,
              errSlack: Infinity,
              canBeNaN: a0.canBeNaN,
              canBeInf: true,
            });
          }
          const eLo = Math.exp(a0.realLo);
          const eHi = Math.exp(a0.realHi);
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: eLo,
            realHi: eHi,
            errSlack: a0.maxAbsError,
            canBeNaN: a0.canBeNaN,
            canBeInf: a0.canBeInf || !Number.isFinite(eHi),
          });
        }
        if (fnName === "fmin" || fnName === "fmax") {
          if (!a0.hasFiniteRealRange() || !a1.hasFiniteRealRange()) {
            return FloatErrorValue.top(a0.precision);
          }
          return new FloatErrorValue({
            precision: a0.precision,
            realLo: fnName === "fmin" ? Math.min(a0.realLo, a1.realLo) : Math.max(a0.realLo, a1.realLo),
            realHi: fnName === "fmin" ? Math.min(a0.realHi, a1.realHi) : Math.max(a0.realHi, a1.realHi),
            errSlack: Math.max(a0.maxAbsError, a1.maxAbsError),
            canBeNaN: a0.canBeNaN || a1.canBeNaN,
            canBeInf: a0.canBeInf || a1.canBeInf,
          });
        }
        const iv = evalInterval(expr, { state }, -1, () => {});
        if (!iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
          return FloatErrorValue.interval(iv.low, iv.high, prec);
        }
        return FloatErrorValue.top(prec);
      }
      default:
        return FloatErrorValue.top(prec);
    }
  }

  function isDirectDivOrMathDomainExpr(expr: CExpr | undefined): boolean {
    if (!expr) return false;
    if (expr.kind === "binary" && (expr.op === "/" || expr.op === "%")) return true;
    if (expr.kind === "math" || expr.kind === "call") {
      const fn = (expr.kind === "math" ? expr.func : expr.callee).toLowerCase();
      return fn === "sqrt" || fn === "log" || fn === "log10" || fn === "asin" || fn === "acos";
    }
    return false;
  }

  function checkFloatErrorAndEmit(
    feVal: FloatErrorValue,
    targetLabel: string | undefined,
    rhsExpr: CExpr | undefined,
    state: ReducedProductState,
    instId: number,
    collector: (c: RTECheckResult) => void,
  ): void {
    const usesTop = rhsExpr ? exprUsesUnconstrainedTopFloat(rhsExpr, state) : false;
    const isExplicitSpecial =
      rhsExpr?.kind === "var" &&
      (rhsExpr.name === "NAN" ||
        rhsExpr.name === "INFINITY" ||
        rhsExpr.name === "HUGE_VAL" ||
        rhsExpr.name === "HUGE_VALF");

    if (usesTop && !isExplicitSpecial) return;

    const alreadyCovered = !checkFloatNanInf && isDirectDivOrMathDomainExpr(rhsExpr);
    if ((feVal.canBeNaN || feVal.canBeInf) && !alreadyCovered) {
      const kindLabel = feVal.canBeNaN && feVal.canBeInf ? "NaN/Inf" : feVal.canBeNaN ? "NaN" : "Inf";
      const definite = !feVal.hasFiniteRealRange() && (feVal.canBeNaN || feVal.canBeInf);
      collector({
        instId,
        category: "nan_propagation",
        verdict: definite ? "definite_bug" : "potential_bug",
        description: `Potential IEEE-754 ${kindLabel} reachability${targetLabel ? ` for '${targetLabel}'` : ""} (${feVal.precision}).`,
      });
    }

    if (feVal.hasFiniteRealRange()) {
      const absTol = floatErrorTolerance;
      const relTol = floatRelErrorTolerance;
      const absExceeded = absTol !== undefined && feVal.maxAbsError > absTol;
      const nonZeroRange = feVal.realLo > 0 || feVal.realHi < 0;
      const relExceeded = relTol !== undefined && nonZeroRange && feVal.maxRelError > relTol;
      const defaultCancellation =
        (checkFloatPrecision || absTol !== undefined || relTol !== undefined || feVal.precision === "float32") &&
        nonZeroRange &&
        feVal.maxRelError > 1e-3 &&
        feVal.maxAbsError > 1e-6;

      if (absExceeded || relExceeded || defaultCancellation) {
        collector({
          instId,
          category: "nan_propagation",
          verdict: "definite_bug",
          description: `Floating-point precision loss${targetLabel ? ` on '${targetLabel}'` : ""}: maxAbsError=${feVal.maxAbsError.toExponential(3)}, maxRelError=${feVal.maxRelError.toExponential(3)} (${feVal.precision})${absTol !== undefined ? ` exceeds tolerance ${absTol}` : ""}.`,
        });
      }
    }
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
        const rawIdxIv = evalInterval(expr.indexExpr, stateRef, instId, collector);
        const idxCong = evalCongruence(expr.indexExpr, stateRef.state);
        const idxIv =
          !idxCong.isTop() && !idxCong.isBottom() ? idxCong.tightenInterval(rawIdxIv.low, rawIdxIv.high) : rawIdxIv;
        if (idxIv.isBottom()) {
          return state.intervals.get(`${expr.arrayName}[]`);
        }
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
        checkMisalignedCastExpr(expr, stateRef.state, expr.line ?? 1, expr.col ?? 1);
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
          case "-": {
            let diffIv = new NumericalInterval(l.low - r.high, l.high - r.low);
            if (expr.left.kind === "var" && expr.right.kind === "var") {
              const idxL = stateRef.state.varIndices.get(expr.left.name);
              const idxR = stateRef.state.varIndices.get(expr.right.name);
              const oct = stateRef.state.octagon;
              if (idxL !== undefined && idxR !== undefined && idxL < oct.numVars && idxR < oct.numVars) {
                const dim = oct.dim;
                const pL = idxL * 2;
                const pR = idxR * 2;
                const octInfHalf = 1e8;
                const upperRaw = oct.matrix[pL * dim + pR];
                const lowerRaw = oct.matrix[pR * dim + pL];
                const octHi = upperRaw !== undefined && upperRaw < octInfHalf ? upperRaw : Infinity;
                const octLo = lowerRaw !== undefined && lowerRaw < octInfHalf ? -lowerRaw : -Infinity;
                diffIv = diffIv.meet(new NumericalInterval(octLo, octHi));
              }
            }
            return diffIv;
          }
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
            checkTautologicalBitmaskExpr(expr, expr.line ?? 1, expr.col ?? 1);
            if (l.isConstant() && r.isConstant() && l.low === r.low) return NumericalInterval.ONE;
            if (l.high < r.low || r.high < l.low) return NumericalInterval.ZERO;
            return new NumericalInterval(0, 1);
          case "!=":
            checkTautologicalBitmaskExpr(expr, expr.line ?? 1, expr.col ?? 1);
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
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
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
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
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
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          }
          return NumericalInterval.TOP;
        }
        if ((fnName === "pthread_mutex_lock" || fnName === "mtx_lock") && expr.args.length >= 1) {
          const resName = extractResourceName(expr.args[0]);
          if (resName) {
            const ts = ensureTypestateInit(stateRef.state.typestate);
            const tr = typestateDomain.transition(ts, resName, MUTEX_PROTOCOL, "lock");
            stateRef.state = withTypestate(stateRef.state, tr.state);
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
            const cycles = typestateDomain.detectLockOrderCycles(tr.state);
            for (const cycle of cycles) {
              collector({
                instId,
                category: "alias_violation",
                verdict: "definite_bug",
                description: `[CON31-C] ${cycle.message}`,
              });
              if (onTypestateViolation) {
                onTypestateViolation({
                  code: "CON31-C",
                  rule: "CON31-C",
                  protocol: MUTEX_PROTOCOL.name,
                  resourceId: resName,
                  severity: "error",
                  message: cycle.message,
                  line: expr.line ?? 1,
                  col: expr.col ?? 1,
                  column: expr.col ?? 1,
                });
              }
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
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          }
          return NumericalInterval.ZERO;
        }
        if (
          fnName === "disable_irq" ||
          fnName === "__disable_irq" ||
          fnName === "cli" ||
          fnName === "_disable" ||
          fnName === "irq_disable" ||
          fnName === "local_irq_disable"
        ) {
          const irqId = extractResourceName(expr.args[0]) ?? "__irq__";
          const ts = ensureTypestateInit(stateRef.state.typestate);
          const tr = typestateDomain.transition(ts, irqId, IRQ_PROTOCOL, "disable_irq");
          stateRef.state = withTypestate(stateRef.state, tr.state);
          emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          return NumericalInterval.ZERO;
        }
        if (
          fnName === "enable_irq" ||
          fnName === "__enable_irq" ||
          fnName === "sti" ||
          fnName === "_enable" ||
          fnName === "irq_enable" ||
          fnName === "local_irq_enable"
        ) {
          const irqId = extractResourceName(expr.args[0]) ?? "__irq__";
          const ts = ensureTypestateInit(stateRef.state.typestate);
          const tr = typestateDomain.transition(ts, irqId, IRQ_PROTOCOL, "enable_irq");
          stateRef.state = withTypestate(stateRef.state, tr.state);
          emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          return NumericalInterval.ZERO;
        }
        if (
          fnName === "dma_start" ||
          fnName === "hal_dma_start" ||
          fnName === "hal_dma_start_it" ||
          fnName === "dma_begin"
        ) {
          const dmaId = extractResourceName(expr.args[0]) ?? "__dma__";
          if (expr.args.length >= 3) {
            const srcBuf = extractResourceName(expr.args[1]);
            const dstBuf = extractResourceName(expr.args[2]);
            if (srcBuf) dmaBufferToChannel.set(srcBuf, dmaId);
            if (dstBuf) dmaBufferToChannel.set(dstBuf, dmaId);
          }
          const ts = ensureTypestateInit(stateRef.state.typestate);
          const tr = typestateDomain.transition(ts, dmaId, DMA_PROTOCOL, "dma_start");
          stateRef.state = withTypestate(stateRef.state, tr.state);
          emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          return NumericalInterval.ZERO;
        }
        if (
          fnName === "dma_wait" ||
          fnName === "hal_dma_pollfortransfer" ||
          fnName === "dma_complete" ||
          fnName === "dma_sync"
        ) {
          let ts = ensureTypestateInit(stateRef.state.typestate);
          const arg0 = extractResourceName(expr.args[0]);
          if (arg0 && ts.getResource(arg0)?.protocolName === DMA_PROTOCOL.name) {
            const tr = typestateDomain.transition(ts, arg0, DMA_PROTOCOL, "dma_wait");
            ts = tr.state;
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          } else if (expr.args.length === 0) {
            let found = false;
            for (const [resId, entry] of ts.resources) {
              if (entry.protocolName === DMA_PROTOCOL.name) {
                found = true;
                const tr = typestateDomain.transition(ts, resId, DMA_PROTOCOL, "dma_wait");
                ts = tr.state;
                emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
              }
            }
            if (!found) {
              const tr = typestateDomain.transition(ts, "__dma__", DMA_PROTOCOL, "dma_wait");
              ts = tr.state;
              emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
            }
          } else {
            const dmaId = arg0 ?? "__dma__";
            const tr = typestateDomain.transition(ts, dmaId, DMA_PROTOCOL, "dma_wait");
            ts = tr.state;
            emitTypestateViolations(tr.violations, instId, collector, expr.line ?? 1, expr.col ?? 1);
          }
          stateRef.state = withTypestate(stateRef.state, ts);
          return NumericalInterval.ZERO;
        }
        if (
          (fnName === "memcpy" ||
            fnName === "memmove" ||
            fnName === "memset" ||
            fnName === "strcpy" ||
            fnName === "strncpy") &&
          expr.args.length >= 1
        ) {
          const dstName = extractResourceName(expr.args[0]);
          if (dstName) {
            checkDmaCpuWrite(dstName, stateRef, instId, collector, expr.line ?? 1, expr.col ?? 1);
          }
        }
        const summary = summaries?.get(expr.kind === "call" ? expr.callee : fnName);
        if (summary?.returnInterval && !summary.returnInterval.isBottom()) {
          return summary.returnInterval;
        }
        return NumericalInterval.TOP;
      }
      default:
        return NumericalInterval.TOP;
    }
  }

  function assignScalarWithRelations(
    state: ReducedProductState,
    targetVar: string,
    newIv: NumericalInterval,
    rhsExpr?: CExpr,
    kbOverride?: KnownBitsValue,
    feOverride?: FloatErrorValue,
    congOverride?: CongruenceValue,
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

    let updatedFloatErrors = next.floatErrors;
    if (feOverride !== undefined) {
      updatedFloatErrors = updatedFloatErrors.set(targetVar, feOverride);
    } else if (varIsFloat.has(targetVar) || targetVar === "__return__") {
      const targetPrec = varPrecisions.get(targetVar) ?? defaultFloatPrecision;
      if (rhsExpr) {
        updatedFloatErrors = updatedFloatErrors.set(targetVar, evalFloatError(rhsExpr, next, targetPrec));
      } else if (!newIv.isBottom() && Number.isFinite(newIv.low) && Number.isFinite(newIv.high)) {
        updatedFloatErrors = updatedFloatErrors.set(
          targetVar,
          new FloatErrorValue({
            precision: targetPrec,
            realLo: newIv.low,
            realHi: newIv.high,
            canBeNaN: newIv.canBeNaN,
            canBeInf: newIv.canBeInf,
          }),
        );
      }
    }

    let updatedCongruence = next.congruence;
    if (congOverride !== undefined) {
      updatedCongruence = updatedCongruence.set(targetVar, congOverride);
    } else if (!varIsFloat.has(targetVar)) {
      if (rhsExpr) {
        updatedCongruence = updatedCongruence.set(targetVar, evalCongruence(rhsExpr, next));
      } else if (newIv.isConstant() && Number.isSafeInteger(newIv.low)) {
        updatedCongruence = updatedCongruence.set(targetVar, CongruenceValue.const(newIv.low));
      } else {
        updatedCongruence = updatedCongruence.set(targetVar, CongruenceValue.TOP);
      }
    }

    const out = cloneWith(next, {
      intervals: updatedIntervals,
      isBottomState: false,
      knownBits: updatedKb,
      floatErrors: updatedFloatErrors,
      congruence: updatedCongruence,
    });

    // Record exact relational constraints for simple affine assignments (x = y, x = y +- c, x = a*y, x = a*y +- c)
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
      } else if (
        rhsExpr.kind === "binary" &&
        (rhsExpr.op === "+" || rhsExpr.op === "-") &&
        rhsExpr.left.kind === "binary" &&
        rhsExpr.left.op === "*" &&
        rhsExpr.right.kind === "number" &&
        Number.isFinite(rhsExpr.right.value) &&
        ((rhsExpr.left.left.kind === "number" &&
          rhsExpr.left.right.kind === "var" &&
          rhsExpr.left.right.name !== targetVar) ||
          (rhsExpr.left.right.kind === "number" &&
            rhsExpr.left.left.kind === "var" &&
            rhsExpr.left.left.name !== targetVar))
      ) {
        const coeff =
          rhsExpr.left.left.kind === "number"
            ? rhsExpr.left.left.value
            : (rhsExpr.left.right as { value: number }).value;
        const srcVar =
          rhsExpr.left.left.kind === "var" ? rhsExpr.left.left.name : (rhsExpr.left.right as { name: string }).name;
        const c = rhsExpr.op === "+" ? rhsExpr.right.value : -rhsExpr.right.value;
        if (Number.isFinite(coeff)) {
          out.tvpi.addInequality(targetVar, srcVar, 1, -coeff, c);
          out.tvpi.addInequality(targetVar, srcVar, -1, coeff, -c);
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
        return cloneWith(next, {
          intervals: next.intervals.set(cond.name, meet),
          isBottomState: false,
          knownBits: kbZero,
        }).reduce();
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

        // Modulo congruence guard: `(x % k) == c` or `(x % k) != c`
        const modExpr =
          cond.left.kind === "binary" && cond.left.op === "%"
            ? cond.left
            : cond.right.kind === "binary" && cond.right.op === "%"
              ? cond.right
              : null;
        const modRhsExpr = modExpr === cond.left ? cond.right : cond.left;
        if (modExpr && modExpr.left.kind === "var") {
          const modK = tryEvalConstBigInt(modExpr.right);
          const modC = tryEvalConstBigInt(modRhsExpr);
          if (modK !== null && modK > 0n && modC !== null) {
            const targetVarName = modExpr.left.name;
            if (rawOp === "==") {
              const reqCong = CongruenceValue.from(modK, modC);
              const refinedCong = congruenceDomain.assumeCongruence(next.congruence, targetVarName, reqCong);
              if (refinedCong.isBottomState) {
                return ReducedProductState.bottom(next.octagon.numVars);
              }
              return cloneWith(next, { congruence: refinedCong }).reduce();
            }
            // rawOp === "!="
            const curRem = next.congruence.get(targetVarName).rem(CongruenceValue.const(modK));
            if (curRem.isConstant() && curRem.offset === modC) {
              return ReducedProductState.bottom(next.octagon.numVars);
            }
            if (modK === 2n && (modC === 0n || modC === 1n)) {
              const opposite = CongruenceValue.from(2n, modC === 0n ? 1n : 0n);
              const refinedCong = congruenceDomain.assumeCongruence(next.congruence, targetVarName, opposite);
              if (refinedCong.isBottomState) {
                return ReducedProductState.bottom(next.octagon.numVars);
              }
              return cloneWith(next, { congruence: refinedCong }).reduce();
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

        return cloneWith(next, {
          intervals,
          isBottomState: false,
        }).reduce();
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
        let refinedCong = next.congruence;
        if (effectiveOp === "==" && boundIv.isConstant() && Number.isInteger(boundIv.low)) {
          refinedCong = congruenceDomain.assumeEqualConst(refinedCong, varName, boundIv.low);
          if (refinedCong.isBottomState) {
            return ReducedProductState.bottom(next.octagon.numVars);
          }
          if (boundIv.low >= 0) {
            refinedKb = knownBitsDomain.assumeEqualConst(refinedKb, varName, BigInt(boundIv.low));
            if (refinedKb.isBottomState) {
              return ReducedProductState.bottom(next.octagon.numVars);
            }
          }
        }

        let refinedFe = next.floatErrors;
        if (refinedFe.has(varName) || varIsFloat.has(varName)) {
          const curFe = refinedFe.has(varName)
            ? refinedFe.get(varName)
            : FloatErrorValue.top(varPrecisions.get(varName) ?? defaultFloatPrecision);
          const metFe = curFe.meetWithInterval(refined);
          if (metFe.isBottom()) {
            return ReducedProductState.bottom(next.octagon.numVars);
          }
          refinedFe = refinedFe.set(varName, metFe);
        }

        return cloneWith(next, {
          intervals: next.intervals.set(varName, refined),
          isBottomState: false,
          knownBits: refinedKb,
          floatErrors: refinedFe,
          congruence: refinedCong,
        }).reduce();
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
          paramPtrVars.add(param.name);
          pointerElemSizes.set(param.name, pointerElementByteSize(param.type));
          const paramLoc = `param:${param.name}`;
          const mem = stateRef.state.memory
            .allocLocation(paramLoc, "param", { liveness: "alive" })
            .writeSlot(paramLoc, ptrTo(paramLoc, undefined, NumericalInterval.ZERO, false));
          return withMemory(stateRef.state, mem);
        }
        const cls = classifyCType(param.type);
        if (cls.isFloat) {
          varIsFloat.add(param.name);
          varPrecisions.set(param.name, cls.precision);
        } else if (cls.isInteger) {
          varIsInteger.add(param.name);
        }
        let nextState = stateRef.state;
        if (!hasIntervalVar(nextState.intervals, param.name)) {
          nextState = cloneWith(nextState, {
            intervals: nextState.intervals.set(param.name, NumericalInterval.TOP),
            isBottomState: false,
          });
        } else if (cls.isFloat && !nextState.floatErrors.has(param.name)) {
          const iv = nextState.intervals.get(param.name);
          if (!iv.isBottom() && Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
            nextState = cloneWith(nextState, {
              floatErrors: floatErrorDomain.assignInterval(
                nextState.floatErrors,
                param.name,
                iv.low,
                iv.high,
                cls.precision,
              ),
            });
          }
        }
        return nextState;
      }

      case "c_decl": {
        const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "decl" }> | undefined;
        if (!stmt) return stateRef.state;

        if (stmt.arraySize !== undefined) {
          staticArraySizes.set(stmt.name, stmt.arraySize);
          pointerElemSizes.set(stmt.name, pointerElementByteSize(stmt.varType));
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
          return cloneWith(stateRef.state, {
            intervals: stateRef.state.intervals.set(`${stmt.name}[]`, elemIv),
            knownBits: stateRef.state.knownBits.set(stmt.name, KnownBitsValue.fromBits(7n, 0n, 32)),
            isBottomState: false,
          });
        }

        if (stmt.isPointer) {
          pointerVars.add(stmt.name);
          pointerElemSizes.set(stmt.name, pointerElementByteSize(stmt.varType));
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

          if (stmt.init) {
            if (stmt.init.kind === "cast") {
              checkMisalignedCastExpr(stmt.init, stateRef.state, stmt.line ?? 1, stmt.col ?? 1);
            }
            const ptrKb = evalPointerKnownBits(stmt.init, stateRef.state);
            if (!ptrKb.isTop()) {
              stateRef.state = withKnownBits(stateRef.state, stateRef.state.knownBits.set(stmt.name, ptrKb));
            }
          }

          let ts = ensureTypestateInit(stateRef.state.typestate);
          if (stmt.init?.kind === "call" || (stmt.init?.kind === "cast" && stmt.init.expr.kind === "call")) {
            const callExpr =
              stmt.init.kind === "cast" ? (stmt.init.expr as Extract<CExpr, { kind: "call" }>) : stmt.init;
            const calleeLower = callExpr.callee.toLowerCase();
            if (calleeLower === "fopen") {
              ts = typestateDomain.initResource(ts, stmt.name, FILE_PROTOCOL);
              const tr = typestateDomain.transition(ts, stmt.name, FILE_PROTOCOL, fopenOpFromArgs(callExpr.args));
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
            } else if (calleeLower === "malloc" || calleeLower === "calloc" || calleeLower === "realloc") {
              const heapId = `heap:${callExpr.line ?? inst.id}:${callExpr.col ?? 0}`;
              ts = typestateDomain.initResource(ts, heapId, HEAP_LEAK_PROTOCOL);
              const tr = typestateDomain.transition(ts, heapId, HEAP_LEAK_PROTOCOL, "malloc");
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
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

        const cls = classifyCType(stmt.varType);
        if (cls.isFloat) {
          varIsFloat.add(stmt.name);
          varPrecisions.set(stmt.name, cls.precision);
        } else if (cls.isInteger) {
          varIsInteger.add(stmt.name);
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

        let initFe: FloatErrorValue | undefined;
        if (cls.isFloat) {
          initFe = stmt.init
            ? evalFloatError(stmt.init, stateRef.state, cls.precision)
            : FloatErrorValue.const(0, cls.precision);
          checkFloatErrorAndEmit(initFe, stmt.name, stmt.init, stateRef.state, inst.id, collector);
        }
        const initCong = !cls.isFloat
          ? stmt.init
            ? evalCongruence(stmt.init, stateRef.state)
            : CongruenceValue.const(0)
          : undefined;

        return assignScalarWithRelations(
          stateRef.state,
          stmt.name,
          initIv,
          stmt.init,
          stmt.init ? evalKnownBits(stmt.init, stateRef.state) : KnownBitsValue.const(0n, 32),
          initFe,
          initCong,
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

          if (stmt.expr.kind === "cast") {
            checkMisalignedCastExpr(stmt.expr, stateRef.state, stmt.line ?? 1, stmt.col ?? 1);
          }
          const ptrKb = evalPointerKnownBits(stmt.expr, stateRef.state);
          if (!ptrKb.isTop()) {
            stateRef.state = withKnownBits(stateRef.state, stateRef.state.knownBits.set(stmt.target.name, ptrKb));
          }

          if (stmt.expr.kind === "call" || (stmt.expr.kind === "cast" && stmt.expr.expr.kind === "call")) {
            const callExpr =
              stmt.expr.kind === "cast" ? (stmt.expr.expr as Extract<CExpr, { kind: "call" }>) : stmt.expr;
            const calleeLower = callExpr.callee.toLowerCase();
            let ts = ensureTypestateInit(stateRef.state.typestate);
            if (calleeLower === "fopen") {
              const tr = typestateDomain.transition(
                ts,
                stmt.target.name,
                FILE_PROTOCOL,
                fopenOpFromArgs(callExpr.args),
              );
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
            } else if (calleeLower === "malloc" || calleeLower === "calloc" || calleeLower === "realloc") {
              const heapId = `heap:${callExpr.line ?? inst.id}:${callExpr.col ?? 0}`;
              ts = typestateDomain.initResource(ts, heapId, HEAP_LEAK_PROTOCOL);
              const tr = typestateDomain.transition(ts, heapId, HEAP_LEAK_PROTOCOL, "malloc");
              ts = tr.state;
              emitTypestateViolations(tr.violations, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
            }
            stateRef.state = withTypestate(stateRef.state, ts);
          }
          return stateRef.state;
        }

        const rhsIv = evalInterval(stmt.expr, stateRef, inst.id, collector);

        if (stmt.target.type === "deref") {
          checkDmaCpuWrite(stmt.target.pointerName, stateRef, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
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
          let nextState = withMemory(stateRef.state, writeRes.state);
          if (paramPtrVars.has(stmt.target.pointerName) && !nextState.typestate.isTopState) {
            let ts = nextState.typestate;
            for (const t of rhsPtr.targets.values()) {
              if (ts.getResource(t.locId)?.protocolName === HEAP_LEAK_PROTOCOL.name) {
                ts = typestateDomain.addPointsTo(ts, `out:${stmt.target.pointerName}`, t.locId);
              }
            }
            nextState = withTypestate(nextState, ts);
          }
          return nextState;
        }

        if (stmt.target.type === "derefExpr") {
          const baseName = extractResourceName(stmt.target.expr);
          if (baseName) {
            checkDmaCpuWrite(baseName, stateRef, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
          }
          evalPtr(stmt.target.expr, stateRef, inst.id, collector, true);
          return stateRef.state;
        }

        if (stmt.target.type === "subscript") {
          checkDmaCpuWrite(stmt.target.arrayName, stateRef, inst.id, collector, stmt.line ?? 1, stmt.col ?? 1);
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
          return cloneWith(stateRef.state, {
            intervals: stateRef.state.intervals.set(arrKey, prev.join(rhsIv)),
            isBottomState: false,
          });
        }

        if (stmt.target.type !== "var" && stmt.target.type !== "port") {
          return stateRef.state;
        }
        const targetName = stmt.target.type === "var" ? stmt.target.name : `$${stmt.target.portName}`;
        const prevIv = hasIntervalVar(stateRef.state.intervals, targetName)
          ? stateRef.state.intervals.get(targetName)
          : NumericalInterval.ZERO;

        const prevKbRaw = stateRef.state.knownBits.get(targetName);
        const prevKb = prevKbRaw.width === 32 ? prevKbRaw : prevKbRaw.zeroExtend(32);
        const rhsKb = evalKnownBits(stmt.expr, stateRef.state);
        let nextKb: KnownBitsValue = rhsKb;

        const isFloatVar = varIsFloat.has(targetName);
        const targetPrec = varPrecisions.get(targetName) ?? defaultFloatPrecision;
        const prevFe = stateRef.state.floatErrors.has(targetName)
          ? stateRef.state.floatErrors.get(targetName)
          : isFloatVar && Number.isFinite(prevIv.low) && Number.isFinite(prevIv.high)
            ? FloatErrorValue.interval(prevIv.low, prevIv.high, targetPrec)
            : FloatErrorValue.top(targetPrec);
        const rhsFe = isFloatVar ? evalFloatError(stmt.expr, stateRef.state, targetPrec) : undefined;
        let nextFe: FloatErrorValue | undefined = rhsFe;

        const prevCong = stateRef.state.congruence.get(targetName);
        const rhsCong = !isFloatVar ? evalCongruence(stmt.expr, stateRef.state) : CongruenceValue.TOP;
        let nextCong: CongruenceValue | undefined = !isFloatVar ? rhsCong : undefined;

        let nextIv = rhsIv;
        if (stmt.op === "+=") {
          nextIv = new NumericalInterval(prevIv.low + rhsIv.low, prevIv.high + rhsIv.high);
          nextKb = prevKb.add(rhsKb);
          if (isFloatVar && rhsFe) nextFe = prevFe.add(rhsFe);
          if (!isFloatVar) nextCong = prevCong.add(rhsCong);
        } else if (stmt.op === "-=") {
          nextIv = new NumericalInterval(prevIv.low - rhsIv.high, prevIv.high - rhsIv.low);
          nextKb = prevKb.sub(rhsKb);
          if (isFloatVar && rhsFe) nextFe = prevFe.sub(rhsFe);
          if (!isFloatVar) nextCong = prevCong.sub(rhsCong);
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
          if (isFloatVar && rhsFe) nextFe = prevFe.mul(rhsFe);
          if (!isFloatVar) nextCong = prevCong.mul(rhsCong);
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
          if (isFloatVar && rhsFe) nextFe = prevFe.div(rhsFe);
          if (!isFloatVar) nextCong = CongruenceValue.TOP;
        }

        if (isFloatVar && nextFe) {
          checkFloatErrorAndEmit(
            nextFe,
            targetName,
            stmt.op === "=" ? stmt.expr : undefined,
            stateRef.state,
            inst.id,
            collector,
          );
        }

        return assignScalarWithRelations(
          stateRef.state,
          targetName,
          nextIv,
          stmt.op === "=" ? stmt.expr : undefined,
          nextKb,
          nextFe,
          nextCong,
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
          checkTautologicalBitmaskExpr(cond, cond.line ?? 1, cond.col ?? 1);
          evalInterval(cond, stateRef, inst.id, collector);
        }
        return stateRef.state;
      }

      case "c_expr": {
        const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "expr" }> | undefined;
        if (stmt) {
          evalInterval(stmt.expr, stateRef, inst.id, collector);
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
          const isFloatRet = exprIsFloatingPoint(stmt.expr);
          const retFe = isFloatRet ? evalFloatError(stmt.expr, stateRef.state, defaultFloatPrecision) : undefined;
          if (retFe) {
            checkFloatErrorAndEmit(retFe, "__return__", stmt.expr, stateRef.state, inst.id, collector);
          }
          return assignScalarWithRelations(stateRef.state, "__return__", retIv, stmt.expr, undefined, retFe);
        }
        return stateRef.state;
      }

      case "c_func_exit": {
        const ts = stateRef.state.typestate;
        if (!ts.isTopState) {
          const line = typeof inst.metadata?.["line"] === "number" ? inst.metadata["line"] : 1;
          const col = typeof inst.metadata?.["col"] === "number" ? inst.metadata["col"] : 1;
          const exitViolations = typestateDomain
            .checkScopeExit(ts)
            .filter((v) => checkHeapLeaks || v.protocol !== HEAP_LEAK_PROTOCOL.name);
          emitTypestateViolations(exitViolations, inst.id, collector, line, col);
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

function blankPreprocessorLines(source: string): string {
  return source.replace(/^([ \t]*#[^\r\n]*)/gm, (m) => " ".repeat(m.length));
}

function evalSimpleLoopInterval(expr: CExpr | undefined, state: ReducedProductState): NumericalInterval {
  if (!expr) return NumericalInterval.TOP;
  switch (expr.kind) {
    case "number":
      return NumericalInterval.const(expr.value);
    case "boolean":
      return NumericalInterval.const(expr.value ? 1 : 0);
    case "var":
      return state.intervals.get(expr.name);
    case "cast":
      return evalSimpleLoopInterval(expr.expr, state);
    case "unary": {
      const inner = evalSimpleLoopInterval(expr.expr, state);
      if (expr.op === "-") return new NumericalInterval(-inner.high, -inner.low);
      if (expr.op === "+") return inner;
      return NumericalInterval.TOP;
    }
    case "binary": {
      const l = evalSimpleLoopInterval(expr.left, state);
      const r = evalSimpleLoopInterval(expr.right, state);
      if (expr.op === "+") return new NumericalInterval(l.low + r.low, l.high + r.high);
      if (expr.op === "-") return new NumericalInterval(l.low - r.high, l.high - r.low);
      if (expr.op === "*") {
        const prods = [l.low * r.low, l.low * r.high, l.high * r.low, l.high * r.high].filter((v) => !Number.isNaN(v));
        return prods.length === 0
          ? NumericalInterval.TOP
          : new NumericalInterval(Math.min(...prods), Math.max(...prods));
      }
      return NumericalInterval.TOP;
    }
    default:
      return NumericalInterval.TOP;
  }
}

function extractExprStepForVar(
  expr: CExpr | undefined,
  varName: string,
  state: ReducedProductState,
): { delta: NumericalInterval; nonMonotonicReset: boolean } {
  if (!expr) return { delta: NumericalInterval.ZERO, nonMonotonicReset: false };
  if (expr.kind === "cast") return extractExprStepForVar(expr.expr, varName, state);
  if (expr.kind === "update" && expr.target.kind === "var" && expr.target.name === varName) {
    return {
      delta: NumericalInterval.const(expr.op === "++" ? 1 : -1),
      nonMonotonicReset: false,
    };
  }
  if (expr.kind === "assignExpr" && expr.target.kind === "var" && expr.target.name === varName) {
    const rhsIv = evalSimpleLoopInterval(expr.value, state);
    if (expr.op === "+=") return { delta: rhsIv, nonMonotonicReset: false };
    if (expr.op === "-=") return { delta: new NumericalInterval(-rhsIv.high, -rhsIv.low), nonMonotonicReset: false };
    if (expr.op === "=") {
      if (expr.value.kind === "binary" && (expr.value.op === "+" || expr.value.op === "-")) {
        if (expr.value.left.kind === "var" && expr.value.left.name === varName) {
          const stepIv = evalSimpleLoopInterval(expr.value.right, state);
          return {
            delta: expr.value.op === "+" ? stepIv : new NumericalInterval(-stepIv.high, -stepIv.low),
            nonMonotonicReset: false,
          };
        }
        if (expr.value.op === "+" && expr.value.right.kind === "var" && expr.value.right.name === varName) {
          return { delta: evalSimpleLoopInterval(expr.value.left, state), nonMonotonicReset: false };
        }
      }
      return { delta: NumericalInterval.ZERO, nonMonotonicReset: true };
    }
    return { delta: NumericalInterval.ZERO, nonMonotonicReset: true };
  }
  return { delta: NumericalInterval.ZERO, nonMonotonicReset: false };
}

function extractBlockStepForVar(
  block: BasicBlock,
  varName: string,
  state: ReducedProductState,
): { delta: NumericalInterval; nonMonotonicReset: boolean } {
  let totalLow = 0;
  let totalHigh = 0;
  let nonMonotonicReset = false;

  for (const inst of block.instructions) {
    if (inst.op === "c_assign") {
      const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "assign" }> | undefined;
      if (stmt && stmt.target.type === "var" && stmt.target.name === varName) {
        const rhsIv = evalSimpleLoopInterval(stmt.expr, state);
        if (stmt.op === "+=") {
          totalLow += rhsIv.low;
          totalHigh += rhsIv.high;
        } else if (stmt.op === "-=") {
          totalLow -= rhsIv.high;
          totalHigh -= rhsIv.low;
        } else if (stmt.op === "=") {
          if (stmt.expr.kind === "binary" && (stmt.expr.op === "+" || stmt.expr.op === "-")) {
            if (stmt.expr.left.kind === "var" && stmt.expr.left.name === varName) {
              const stepIv = evalSimpleLoopInterval(stmt.expr.right, state);
              if (stmt.expr.op === "+") {
                totalLow += stepIv.low;
                totalHigh += stepIv.high;
              } else {
                totalLow -= stepIv.high;
                totalHigh -= stepIv.low;
              }
              continue;
            }
            if (stmt.expr.op === "+" && stmt.expr.right.kind === "var" && stmt.expr.right.name === varName) {
              const stepIv = evalSimpleLoopInterval(stmt.expr.left, state);
              totalLow += stepIv.low;
              totalHigh += stepIv.high;
              continue;
            }
          }
          nonMonotonicReset = true;
        } else {
          nonMonotonicReset = true;
        }
      }
    } else if (inst.op === "c_expr") {
      const stmt = inst.metadata?.["stmt"] as Extract<CStmt, { kind: "expr" }> | undefined;
      if (stmt) {
        const res = extractExprStepForVar(stmt.expr, varName, state);
        totalLow += res.delta.low;
        totalHigh += res.delta.high;
        if (res.nonMonotonicReset) nonMonotonicReset = true;
      }
    }
  }

  return {
    delta: new NumericalInterval(totalLow, totalHigh),
    nonMonotonicReset,
  };
}

function unwrapLoopVarExpr(
  expr: CExpr,
  state: ReducedProductState,
): { varName: string; inlineDelta: NumericalInterval } | null {
  if (expr.kind === "cast") return unwrapLoopVarExpr(expr.expr, state);
  if (expr.kind === "var") return { varName: expr.name, inlineDelta: NumericalInterval.ZERO };
  if (expr.kind === "update" && expr.target.kind === "var") {
    return {
      varName: expr.target.name,
      inlineDelta: NumericalInterval.const(expr.op === "++" ? 1 : -1),
    };
  }
  if (expr.kind === "assignExpr" && expr.target.kind === "var") {
    const res = extractExprStepForVar(expr, expr.target.name, state);
    if (!res.nonMonotonicReset && !res.delta.isDefiniteZero()) {
      return { varName: expr.target.name, inlineDelta: res.delta };
    }
  }
  return null;
}

function isLoopConditionProvablyBounded(
  condExpr: CExpr | undefined,
  cfg: GenericCFG,
  loop: { headerBlockId: number; backEdgeFromBlockId: number; bodyBlockIds: Set<number> },
  headerEntry: ReducedProductState,
  summary: VerificationSummary,
  idom: Map<number, number>,
): boolean {
  if (!condExpr) return false;

  let cur = condExpr;
  while (cur.kind === "cast") cur = cur.expr;

  if (cur.kind === "number") return cur.value === 0;
  if (cur.kind === "boolean") return !cur.value;
  if (cur.kind !== "binary") return false;

  if (cur.op === "&&") {
    return (
      isLoopConditionProvablyBounded(cur.left, cfg, loop, headerEntry, summary, idom) ||
      isLoopConditionProvablyBounded(cur.right, cfg, loop, headerEntry, summary, idom)
    );
  }
  if (cur.op === "||") {
    return (
      isLoopConditionProvablyBounded(cur.left, cfg, loop, headerEntry, summary, idom) &&
      isLoopConditionProvablyBounded(cur.right, cfg, loop, headerEntry, summary, idom)
    );
  }

  if (cur.op !== "<" && cur.op !== "<=" && cur.op !== ">" && cur.op !== ">=" && cur.op !== "!=") {
    return false;
  }

  let indInfo = unwrapLoopVarExpr(cur.left, headerEntry);
  let boundExpr: CExpr = cur.right;
  let rel: "<" | "<=" | ">" | ">=" | "!=" = cur.op;

  if (!indInfo) {
    indInfo = unwrapLoopVarExpr(cur.right, headerEntry);
    boundExpr = cur.left;
    rel = flipRelOp(cur.op) as typeof rel;
  }
  if (!indInfo) return false;

  const { varName, inlineDelta } = indInfo;
  const boundIv = evalSimpleLoopInterval(boundExpr, headerEntry);
  if (boundIv.isBottom()) return false;

  const headerBlock = cfg.getBlock(loop.headerBlockId);
  let initIv: NumericalInterval | null = null;
  if (headerBlock) {
    for (const predId of headerBlock.predecessors) {
      if (loop.bodyBlockIds.has(predId) || predId === loop.headerBlockId) continue;
      const predExit = summary.blockExitStates.get(predId);
      if (!predExit || predExit.isBottom()) continue;
      const pIv = predExit.intervals.get(varName);
      initIv = initIv ? initIv.join(pIv) : pIv;
    }
  }
  const effectiveInit = initIv ?? headerEntry.intervals.get(varName);

  const dominates = (a: number, b: number): boolean => {
    let curr = b;
    while (true) {
      if (curr === a) return true;
      const parent = idom.get(curr);
      if (parent === undefined || parent === curr) return false;
      curr = parent;
    }
  };

  let guaranteedDeltaLow = inlineDelta.low;
  let guaranteedDeltaHigh = inlineDelta.high;
  let hasUnsafeReset = false;

  for (const bId of loop.bodyBlockIds) {
    if (bId === loop.headerBlockId) continue;
    const block = cfg.getBlock(bId);
    if (!block) continue;
    const bEntry = summary.blockEntryStates.get(bId);
    if (!bEntry || bEntry.isBottom()) continue;
    const step = extractBlockStepForVar(block, varName, bEntry);
    if (step.nonMonotonicReset) {
      hasUnsafeReset = true;
      break;
    }
    if (dominates(bId, loop.backEdgeFromBlockId)) {
      guaranteedDeltaLow += step.delta.low;
      guaranteedDeltaHigh += step.delta.high;
    } else if (!step.delta.isDefiniteZero()) {
      // Conditional modification of induction variable: only safe if same direction or non-reversing
      if ((rel === "<" || rel === "<=") && step.delta.low < 0) hasUnsafeReset = true;
      if ((rel === ">" || rel === ">=") && step.delta.high > 0) hasUnsafeReset = true;
    }
  }

  if (hasUnsafeReset) return false;

  if (rel === "<" || rel === "<=") {
    return (
      Number.isFinite(boundIv.high) &&
      Number.isFinite(effectiveInit.low) &&
      Number.isFinite(guaranteedDeltaLow) &&
      guaranteedDeltaLow > 0
    );
  }
  if (rel === ">" || rel === ">=") {
    return (
      Number.isFinite(boundIv.low) &&
      Number.isFinite(effectiveInit.high) &&
      Number.isFinite(guaranteedDeltaHigh) &&
      guaranteedDeltaHigh < 0
    );
  }
  // `!=` termination: constant target and unit step starting on the converging side
  if (boundIv.isConstant() && Number.isFinite(boundIv.low)) {
    if (
      guaranteedDeltaLow === 1 &&
      guaranteedDeltaHigh === 1 &&
      Number.isFinite(effectiveInit.low) &&
      effectiveInit.low <= boundIv.low
    ) {
      return true;
    }
    if (
      guaranteedDeltaLow === -1 &&
      guaranteedDeltaHigh === -1 &&
      Number.isFinite(effectiveInit.high) &&
      effectiveInit.high >= boundIv.low
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Runs extended CFG-based formal verification (`CtoCFGLowerer` + `FixpointSolver`
 * over `ReducedProductState`), collecting `TypestateDomain` violations
 * (`FILE_PROTOCOL`, `MUTEX_PROTOCOL` + lock-order cycles, `HEAP_LEAK_PROTOCOL`,
 * `IRQ_PROTOCOL`, `DMA_PROTOCOL`), `KnownBitsDomain` diagnostics
 * (`C_VERIFY_TAUTOLOGICAL_BITMASK`, `C_VERIFY_MISALIGNED_CAST`), semantically
 * unreachable CFG lines, converged intervals, and RTE checks.
 */
export function verifyCCfgExtended(
  sourceOrStmts: string | CStmt[],
  options: CCfgExtendedOptions = {},
): CCfgExtendedResult {
  const stmts = typeof sourceOrStmts === "string" ? parseCScript(blankPreprocessorLines(sourceOrStmts)) : sourceOrStmts;

  const typestateViolations: CTypestateCfgDiagnostic[] = [];
  const knownBitsDiagnostics: CKnownBitsDiagnostic[] = [];
  const seenTypestate = new Set<string>();
  const seenKb = new Set<string>();
  const unreachableLines = new Set<number>();
  const visitedLines = new Set<number>();
  const rteCheckLocations = new Map<number, { line: number; col: number }>();
  const intervals = new Map<string, { min: number; max: number }>();
  const intervalsByLine = new Map<number, Map<string, { min: number; max: number }>>();
  const rteChecks: RTECheckResult[] = [];
  let lastSummary: VerificationSummary | undefined;

  const funcs = stmts.filter((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func");
  const globalDecls = stmts.filter((s) => s.kind !== "func");
  const units: CStmt[][] = funcs.length > 0 ? funcs.map((fn) => [...globalDecls, fn]) : stmts.length > 0 ? [stmts] : [];

  const combinedLockEdges = new Map<string, Set<string>>();
  const lockEdgeLines = new Map<string, { line: number; col: number }>();
  const typestateDomain = new TypestateDomain();

  const recordIntervalsInto = (
    target: Map<string, { min: number; max: number }>,
    env: ReducedProductState["intervals"],
  ): void => {
    for (const [k, iv] of env.entries()) {
      if (iv.isBottom()) continue;
      const prev = target.get(k);
      if (prev) {
        target.set(k, { min: Math.min(prev.min, iv.low), max: Math.max(prev.max, iv.high) });
      } else {
        target.set(k, { min: iv.low, max: iv.high });
      }
    }
  };

  for (const unit of units) {
    const cfg = new CtoCFGLowerer().lower(unit);
    const { instructionTransfer, edgeTransfer } = createCCfgTransferFunctions({
      ...options,
      checkHeapLeaks: options.checkHeapLeaks ?? true,
      onTypestateViolation: (diag) => {
        const key = `${diag.rule}:${diag.resourceId}:${diag.line}:${diag.message}`;
        if (!seenTypestate.has(key)) {
          seenTypestate.add(key);
          typestateViolations.push(diag);
        }
      },
      onKnownBitsDiagnostic: (diag) => {
        const key = `${diag.code}:${diag.line}:${diag.message}`;
        if (!seenKb.has(key)) {
          seenKb.add(key);
          knownBitsDiagnostics.push(diag);
        }
      },
    });

    let initState = ReducedProductState.top(32);
    if (options.inputIntervals) {
      let ivEnv = initState.intervals;
      for (const [k, b] of Object.entries(options.inputIntervals)) {
        ivEnv = ivEnv.set(k, new NumericalInterval(b.min, b.max));
      }
      initState = new ReducedProductState(
        ivEnv,
        initState.octagon,
        initState.varIndices,
        initState.arraySegments,
        false,
        initState.tvpi,
        initState.memory,
        initState.knownBits,
        initState.typestate,
        initState.floatErrors,
        initState.congruence,
      ).reduce();
    }

    const solver = new FixpointSolver(cfg, instructionTransfer, undefined, options.maxIterations ?? 20, edgeTransfer);
    const summary = solver.solve(initState);
    lastSummary = summary;
    rteChecks.push(...summary.checks);

    for (const b of cfg.blocks.values()) {
      for (const ins of b.instructions) {
        const line = typeof ins.metadata?.["line"] === "number" ? ins.metadata["line"] : 1;
        const col = typeof ins.metadata?.["col"] === "number" ? ins.metadata["col"] : 1;
        rteCheckLocations.set(ins.id, { line, col });
      }
    }

    // Check for unbounded loops inside mutex / IRQ critical sections
    const loops = cfg.detectNaturalLoops();
    if (loops.length > 0) {
      const idom = cfg.computeDominators();
      for (const loop of loops) {
        const headerEntry = summary.blockEntryStates.get(loop.headerBlockId);
        if (!headerEntry || headerEntry.isBottom() || headerEntry.typestate.isTopState) continue;

        const heldCritical: Array<{ resourceId: string; protocolName: string; definite: boolean }> = [];
        for (const [resId, entry] of headerEntry.typestate.resources) {
          if (entry.protocolName === MUTEX_PROTOCOL.name && entry.states.has("locked")) {
            heldCritical.push({
              resourceId: resId,
              protocolName: entry.protocolName,
              definite: entry.states.size === 1,
            });
          } else if (entry.protocolName === IRQ_PROTOCOL.name && entry.states.has("Disabled")) {
            heldCritical.push({
              resourceId: resId,
              protocolName: entry.protocolName,
              definite: entry.states.size === 1,
            });
          }
        }
        if (heldCritical.length === 0) continue;

        const headerBlock = cfg.getBlock(loop.headerBlockId);
        const backBlock = cfg.getBlock(loop.backEdgeFromBlockId);
        const branchInst =
          headerBlock?.instructions.find((ins) => ins.op === "c_branch") ??
          backBlock?.instructions.find((ins) => ins.op === "c_branch");
        let condExpr = branchInst?.metadata?.["condition"] as CExpr | undefined;
        if (!condExpr && !branchInst?.metadata?.["isUnboundedFor"]) {
          const trueEdge =
            cfg.edges.find((e) => e.fromBlockId === loop.headerBlockId && e.kind === CFGEdgeKind.TrueBranch) ??
            cfg.edges.find(
              (e) =>
                e.fromBlockId === loop.backEdgeFromBlockId &&
                e.toBlockId === loop.headerBlockId &&
                e.kind === CFGEdgeKind.TrueBranch,
            );
          if (trueEdge && isCCfgEdgeCondition(trueEdge.conditionExpr)) {
            condExpr = trueEdge.conditionExpr.expr;
          }
        }

        if (isLoopConditionProvablyBounded(condExpr, cfg, loop, headerEntry, summary, idom)) {
          continue;
        }

        const loopLine =
          typeof branchInst?.metadata?.["line"] === "number"
            ? branchInst.metadata["line"]
            : typeof headerBlock?.instructions[0]?.metadata?.["line"] === "number"
              ? headerBlock.instructions[0].metadata["line"]
              : 1;
        const loopCol =
          typeof branchInst?.metadata?.["col"] === "number"
            ? branchInst.metadata["col"]
            : typeof headerBlock?.instructions[0]?.metadata?.["col"] === "number"
              ? headerBlock.instructions[0].metadata["col"]
              : 1;

        for (const held of heldCritical) {
          const protoLabel = held.protocolName === MUTEX_PROTOCOL.name ? "mutex" : "interrupts";
          const stateLabel = held.protocolName === MUTEX_PROTOCOL.name ? "locked" : "disabled";
          const msg = `Unbounded loop inside critical section while ${protoLabel} '${held.resourceId}' may remain ${stateLabel}.`;
          const key = `C_VERIFY_UNBOUNDED_CRITICAL_SECTION:${held.resourceId}:${loopLine}:${msg}`;
          if (!seenTypestate.has(key)) {
            seenTypestate.add(key);
            typestateViolations.push({
              code: "C_VERIFY_UNBOUNDED_CRITICAL_SECTION",
              rule: "C_VERIFY_UNBOUNDED_CRITICAL_SECTION",
              protocol: held.protocolName,
              resourceId: held.resourceId,
              severity: held.definite ? "error" : "warning",
              message: msg,
              line: loopLine,
              col: loopCol,
              column: loopCol,
            });
          }
        }
      }
    }

    // Collect lock-order edges across all blocks/functions for cross-function cycle detection
    for (const b of cfg.blocks.values()) {
      const exitSt = summary.blockExitStates.get(b.id);
      if (!exitSt || exitSt.isBottom() || exitSt.typestate.isTopState) continue;
      for (const [fromLock, toSet] of exitSt.typestate.lockOrderEdges) {
        let dest = combinedLockEdges.get(fromLock);
        if (!dest) {
          dest = new Set();
          combinedLockEdges.set(fromLock, dest);
        }
        for (const toLock of toSet) {
          dest.add(toLock);
          const edgeKey = `${fromLock}->${toLock}`;
          if (!lockEdgeLines.has(edgeKey)) {
            const firstInstLine =
              b.instructions.find((ins) => typeof ins.metadata?.["line"] === "number")?.metadata?.["line"] ?? 1;
            lockEdgeLines.set(edgeKey, {
              line: typeof firstInstLine === "number" ? firstInstLine : 1,
              col: 1,
            });
          }
        }
      }
    }

    // Collect unreachable lines and converged intervals
    for (const b of cfg.blocks.values()) {
      const realInsts = b.instructions.filter(
        (ins) => ins.op !== "c_func_enter" && ins.op !== "c_param" && ins.op !== "c_func_exit",
      );
      if (realInsts.length === 0) continue;

      const entrySt = summary.blockEntryStates.get(b.id);
      const exitSt = summary.blockExitStates.get(b.id);
      if (!entrySt || entrySt.isBottom()) {
        for (const ins of realInsts) {
          const line = ins.metadata?.["line"];
          if (typeof line === "number") {
            unreachableLines.add(line);
          }
        }
        continue;
      }

      const activeSt = exitSt && !exitSt.isBottom() ? exitSt : entrySt;
      for (const ins of realInsts) {
        const line = ins.metadata?.["line"];
        if (typeof line === "number") {
          visitedLines.add(line);
          let lineMap = intervalsByLine.get(line);
          if (!lineMap) {
            lineMap = new Map();
            intervalsByLine.set(line, lineMap);
          }
          recordIntervalsInto(lineMap, activeSt.intervals);
        }
      }
    }

    // Extract exit intervals for this function
    let foundFuncExit = false;
    for (const b of cfg.blocks.values()) {
      if (b.label.startsWith("func_exit_") || cfg.exitBlockIds.has(b.id)) {
        const st = summary.blockExitStates.get(b.id);
        if (st && !st.isBottom()) {
          recordIntervalsInto(intervals, st.intervals);
          foundFuncExit = true;
        }
      }
    }
    if (!foundFuncExit) {
      for (const b of cfg.blocks.values()) {
        const st = summary.blockExitStates.get(b.id);
        if (st && !st.isBottom()) {
          recordIntervalsInto(intervals, st.intervals);
        }
      }
    }
  }

  // Detect global/cross-function mutex lock-order cycles
  if (combinedLockEdges.size > 0) {
    const mergedTs = TypestateState.empty().withLockOrderEdges(combinedLockEdges);
    const globalCycles = typestateDomain.detectLockOrderCycles(mergedTs);
    for (const cycle of globalCycles) {
      const firstEdge = cycle.cycle.length >= 2 ? `${cycle.cycle[0]}->${cycle.cycle[1]}` : "";
      const loc = lockEdgeLines.get(firstEdge) ?? { line: 1, col: 1 };
      const key = `CON31-C:${cycle.cycle[0] ?? "mutex"}:${cycle.message}`;
      if (!typestateViolations.some((v) => v.rule === "CON31-C" && v.message === cycle.message)) {
        if (!seenTypestate.has(key)) {
          seenTypestate.add(key);
          typestateViolations.push({
            code: "CON31-C",
            rule: "CON31-C",
            protocol: MUTEX_PROTOCOL.name,
            resourceId: cycle.cycle[0] ?? "mutex",
            severity: "error",
            message: cycle.message,
            line: loc.line,
            col: loc.col,
            column: loc.col,
          });
        }
      }
    }
  }

  return {
    typestateViolations,
    knownBitsDiagnostics,
    unreachableLines,
    intervals,
    intervalsByLine,
    rteChecks,
    visitedLines,
    rteCheckLocations,
    ...(lastSummary ? { summary: lastSummary } : {}),
  };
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

      default:
        return false;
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
