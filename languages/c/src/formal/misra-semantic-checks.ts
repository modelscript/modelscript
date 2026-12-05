// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MISRA C:2012/2023 Semantic Verification, Call-Graph Recursion, WCSU & Pointer Provenance.
 *
 * Implements:
 *   - Rule 17.2: Direct and mutual recursion detection via `computeCallGraphSccs` (`MISRA_17_2_RECURSION`)
 *   - Worst-Case Stack Usage (`computeWorstCaseStackUsage` / `MISRA_WCSU_BUDGET_EXCEEDED`)
 *   - Rules 13.2, 13.5, 13.6: Unsequenced modifications, RHS side effects in `&&`/`||`, side effects in `sizeof`
 *   - Rules 14.1, 14.2, 14.3, 2.1: Floating-point loop counters, malformed `for` loops, invariant conditions, unreachable code
 *   - Rules 18.2, 18.3, 18.6: Cross-object pointer subtraction/comparison and stack address escape
 */

import { computeCallGraphSccs, type CallGraphNode } from "@modelscript/formal";
import { INTEGER_TYPE_SPECS, integerBoundsForSpec, NumericalInterval } from "@modelscript/runtime";
import { C_MATH_FUNCS, tokenizeC, type CExpr, type CStmt, type CToken } from "../ast.js";
import { classifyCType, parseCMisraSource } from "./misra-essential-types.js";

export type MisraSemanticDiagnosticCode =
  | "MISRA_2_1_UNREACHABLE_CODE"
  | "MISRA_13_2_UNSEQUENCED_MODIFICATION"
  | "MISRA_13_5_RHS_SIDE_EFFECT"
  | "MISRA_13_6_SIZEOF_SIDE_EFFECT"
  | "MISRA_14_1_FLOAT_LOOP_COUNTER"
  | "MISRA_14_2_MALFORMED_FOR_LOOP"
  | "MISRA_14_3_INVARIANT_CONDITION"
  | "MISRA_17_2_RECURSION"
  | "MISRA_18_2_POINTER_SUBTRACTION"
  | "MISRA_18_3_POINTER_COMPARISON"
  | "MISRA_18_6_STACK_ESCAPE"
  | "MISRA_WCSU_BUDGET_EXCEEDED";

export type MisraSemanticRule =
  "2.1" | "13.2" | "13.5" | "13.6" | "14.1" | "14.2" | "14.3" | "17.2" | "18.2" | "18.3" | "18.6" | "WCSU";

export interface MisraSemanticRelatedInformation {
  readonly message: string;
  readonly line?: number | undefined;
  readonly col?: number | undefined;
  readonly endLine?: number | undefined;
  readonly endCol?: number | undefined;
  readonly startOffset?: number | undefined;
  readonly endOffset?: number | undefined;
}

export interface MisraSemanticDiagnostic {
  readonly code: MisraSemanticDiagnosticCode;
  readonly rule: MisraSemanticRule;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly line: number;
  readonly col: number;
  readonly endLine?: number | undefined;
  readonly endCol?: number | undefined;
  readonly startOffset?: number | undefined;
  readonly endOffset?: number | undefined;
  readonly tags?: ("unnecessary" | "deprecated")[] | undefined;
  readonly relatedInformation?: MisraSemanticRelatedInformation[] | undefined;
  readonly functionName?: string | undefined;
}

export interface MisraWcsuFunctionReport {
  readonly name: string;
  readonly localFrameBytes: number;
  readonly worstCaseBytes: number;
  readonly callChain: readonly string[];
  readonly isRecursive: boolean;
}

export interface MisraWcsuReport {
  readonly maxStackBytes: number;
  readonly criticalPath: readonly string[];
  readonly budgetBytes?: number | undefined;
  readonly budgetExceeded: boolean;
  readonly functions: ReadonlyMap<string, MisraWcsuFunctionReport>;
}

export interface MisraSemanticOptions {
  readonly stackBudgetBytes?: number | undefined;
  readonly pointerSizeBytes?: number | undefined;
}

export interface MisraSemanticReport {
  readonly compliant: boolean;
  readonly diagnostics: MisraSemanticDiagnostic[];
  readonly sccs: string[][];
  readonly recursiveFunctions: string[];
  readonly wcsu: MisraWcsuReport;
}

// =============================================================================
// Call-Graph Extraction, Rule 17.2 & Worst-Case Stack Usage (WCSU)
// =============================================================================

type FuncStmt = Extract<CStmt, { kind: "func" }>;

function collectCalleesFromExpr(expr: CExpr | undefined, out: string[]): void {
  if (!expr) return;
  switch (expr.kind) {
    case "call":
      out.push(expr.callee);
      for (const arg of expr.args) collectCalleesFromExpr(arg, out);
      break;
    case "math":
      for (const arg of expr.args) collectCalleesFromExpr(arg, out);
      break;
    case "binary":
      collectCalleesFromExpr(expr.left, out);
      collectCalleesFromExpr(expr.right, out);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectCalleesFromExpr(expr.expr, out);
      break;
    case "addressof":
      collectCalleesFromExpr(expr.target, out);
      break;
    case "member":
      collectCalleesFromExpr(expr.object, out);
      break;
    case "subscript":
      collectCalleesFromExpr(expr.indexExpr, out);
      break;
    case "ternary":
      collectCalleesFromExpr(expr.cond, out);
      collectCalleesFromExpr(expr.thenExpr, out);
      collectCalleesFromExpr(expr.elseExpr, out);
      break;
    default:
      break;
  }
}

function collectCalleesFromStmts(stmts: readonly CStmt[], out: string[]): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "call":
        out.push(s.callee);
        for (const arg of s.args) collectCalleesFromExpr(arg, out);
        break;
      case "decl":
        collectCalleesFromExpr(s.init, out);
        if (s.initElements) {
          for (const el of s.initElements) collectCalleesFromExpr(el, out);
        }
        break;
      case "assign":
        if (s.target.type === "subscript") collectCalleesFromExpr(s.target.indexExpr, out);
        collectCalleesFromExpr(s.expr, out);
        break;
      case "if":
        collectCalleesFromExpr(s.condition, out);
        collectCalleesFromStmts(s.thenBody, out);
        if (s.elseBody) collectCalleesFromStmts(s.elseBody, out);
        break;
      case "while":
        collectCalleesFromExpr(s.condition, out);
        collectCalleesFromStmts(s.body, out);
        break;
      case "for":
        if (s.init) collectCalleesFromStmts([s.init], out);
        collectCalleesFromExpr(s.condition, out);
        if (s.step) collectCalleesFromStmts([s.step], out);
        collectCalleesFromStmts(s.body, out);
        break;
      case "switch":
        collectCalleesFromExpr(s.expr, out);
        for (const c of s.cases) {
          for (const v of c.values) collectCalleesFromExpr(v, out);
          collectCalleesFromStmts(c.body, out);
        }
        break;
      case "block":
        collectCalleesFromStmts(s.body, out);
        break;
      case "return":
        collectCalleesFromExpr(s.expr, out);
        break;
      default:
        break;
    }
  }
}

function sizeOfCType(
  varType: string,
  isPointer: boolean | undefined,
  enumNames: ReadonlySet<string>,
  pointerSizeBytes: number,
): number {
  if (isPointer || varType.includes("*")) return pointerSizeBytes;
  const essential = classifyCType(varType, enumNames, false);
  if (essential) {
    return Math.max(1, essential.bits / 8);
  }
  const cleaned = varType.trim();
  if (cleaned.startsWith("struct ")) return pointerSizeBytes * 2;
  return 4;
}

function computeLocalFrameBytes(fn: FuncStmt, enumNames: ReadonlySet<string>, pointerSizeBytes: number): number {
  // Include return-address / frame-link overhead for each active call frame
  let bytes = pointerSizeBytes;

  for (const p of fn.params) {
    bytes += sizeOfCType(p.type, p.isPointer, enumNames, pointerSizeBytes);
  }

  function walkBody(stmts: readonly CStmt[]): void {
    for (const s of stmts) {
      switch (s.kind) {
        case "decl": {
          const elemBytes = sizeOfCType(s.varType, s.isPointer, enumNames, pointerSizeBytes);
          const count = s.arraySize !== undefined ? Math.max(1, s.arraySize) : 1;
          bytes += elemBytes * count;
          break;
        }
        case "if":
          walkBody(s.thenBody);
          if (s.elseBody) walkBody(s.elseBody);
          break;
        case "while":
          walkBody(s.body);
          break;
        case "for":
          if (s.init) walkBody([s.init]);
          walkBody(s.body);
          break;
        case "switch":
          for (const c of s.cases) walkBody(c.body);
          break;
        case "block":
          walkBody(s.body);
          break;
        default:
          break;
      }
    }
  }

  walkBody(fn.body);
  return bytes;
}

function analyzeCallGraphAndWcsu(
  stmts: readonly CStmt[],
  enumNames: ReadonlySet<string>,
  options: MisraSemanticOptions,
): {
  sccs: string[][];
  recursiveFunctions: string[];
  wcsu: MisraWcsuReport;
  funcMap: Map<string, FuncStmt>;
  calleesMap: Map<string, string[]>;
} {
  const pointerSizeBytes = options.pointerSizeBytes ?? 8;
  const funcMap = new Map<string, FuncStmt>();
  const calleesMap = new Map<string, string[]>();
  const nodes: CallGraphNode[] = [];

  for (const s of stmts) {
    if (s.kind !== "func") continue;
    funcMap.set(s.name, s);
    const callees: string[] = [];
    collectCalleesFromStmts(s.body, callees);
    const uniqueCallees = Array.from(new Set(callees));
    calleesMap.set(s.name, uniqueCallees);
    nodes.push({ id: s.name, callees: uniqueCallees });
  }

  const sccs = computeCallGraphSccs(nodes);
  const recursiveSet = new Set<string>();

  for (const scc of sccs) {
    if (scc.length > 1) {
      for (const fnName of scc) recursiveSet.add(fnName);
    } else if (scc.length === 1) {
      const fnName = scc[0];
      if (fnName !== undefined && calleesMap.get(fnName)?.includes(fnName)) {
        recursiveSet.add(fnName);
      }
    }
  }

  const fnReports = new Map<string, MisraWcsuFunctionReport>();
  let maxStackBytes = 0;
  let criticalPath: readonly string[] = [];

  // `sccs` is bottom-up topological order (callees before callers)
  for (const scc of sccs) {
    for (const fnName of scc) {
      const fn = funcMap.get(fnName);
      if (!fn) continue;
      const localFrameBytes = computeLocalFrameBytes(fn, enumNames, pointerSizeBytes);

      if (recursiveSet.has(fnName)) {
        const rep: MisraWcsuFunctionReport = {
          name: fnName,
          localFrameBytes,
          worstCaseBytes: Number.POSITIVE_INFINITY,
          callChain: scc,
          isRecursive: true,
        };
        fnReports.set(fnName, rep);
        maxStackBytes = Number.POSITIVE_INFINITY;
        if (criticalPath.length === 0) criticalPath = scc;
        continue;
      }

      const callees = calleesMap.get(fnName) ?? [];
      let bestCalleeBytes = 0;
      let bestCalleeChain: readonly string[] = [];
      for (const callee of callees) {
        const calleeRep = fnReports.get(callee);
        if (!calleeRep) continue;
        if (calleeRep.worstCaseBytes > bestCalleeBytes || !Number.isFinite(calleeRep.worstCaseBytes)) {
          bestCalleeBytes = calleeRep.worstCaseBytes;
          bestCalleeChain = calleeRep.callChain;
        }
      }

      const worstCaseBytes = Number.isFinite(bestCalleeBytes)
        ? localFrameBytes + bestCalleeBytes
        : Number.POSITIVE_INFINITY;
      const callChain = [fnName, ...bestCalleeChain];
      fnReports.set(fnName, {
        name: fnName,
        localFrameBytes,
        worstCaseBytes,
        callChain,
        isRecursive: false,
      });

      if (worstCaseBytes > maxStackBytes) {
        maxStackBytes = worstCaseBytes;
        criticalPath = callChain;
      }
    }
  }

  const budgetBytes = options.stackBudgetBytes;
  const budgetExceeded = budgetBytes !== undefined && maxStackBytes > budgetBytes;

  return {
    sccs,
    recursiveFunctions: Array.from(recursiveSet),
    wcsu: {
      maxStackBytes,
      criticalPath,
      ...(budgetBytes !== undefined ? { budgetBytes } : {}),
      budgetExceeded,
      functions: fnReports,
    },
    funcMap,
    calleesMap,
  };
}

/**
 * Computes Worst-Case Stack Usage (WCSU) upper bound in bytes across the non-recursive
 * call DAG using `computeCallGraphSccs` topological ordering.
 */
export function computeWorstCaseStackUsage(
  sourceOrAst: string | CStmt[],
  options: MisraSemanticOptions = {},
): MisraWcsuReport {
  let stmts: CStmt[];
  let enumNames = new Set<string>();
  if (typeof sourceOrAst === "string") {
    const parsed = parseCMisraSource(sourceOrAst);
    stmts = parsed.stmts;
    enumNames = parsed.enumNames;
  } else {
    stmts = sourceOrAst;
  }
  return analyzeCallGraphAndWcsu(stmts, enumNames, options).wcsu;
}

// =============================================================================
// Rules 13.2, 13.5, 13.6: Token-Level Sequence-Point & Side-Effect Checks
// =============================================================================

function computePureFunctionSet(
  funcMap: Map<string, FuncStmt>,
  calleesMap: Map<string, string[]>,
  globalNames: Set<string>,
): Set<string> {
  const pure = new Set<string>(C_MATH_FUNCS);

  function stmtHasSideEffects(stmts: readonly CStmt[], locals: Set<string>): boolean {
    for (const s of stmts) {
      if (s.kind === "decl") {
        locals.add(s.name);
        if (s.init && exprHasImpureCall(s.init)) return true;
      } else if (s.kind === "assign") {
        if (s.target.type === "deref" || s.target.type === "port") return true;
        if (s.target.type === "var" && (globalNames.has(s.target.name) || !locals.has(s.target.name))) {
          return true;
        }
        if (s.target.type === "subscript" && (globalNames.has(s.target.arrayName) || !locals.has(s.target.arrayName))) {
          return true;
        }
        if (exprHasImpureCall(s.expr)) return true;
      } else if (s.kind === "call") {
        if (!C_MATH_FUNCS.has(s.callee.toLowerCase())) return true;
      } else if (s.kind === "if") {
        if (exprHasImpureCall(s.condition)) return true;
        if (stmtHasSideEffects(s.thenBody, new Set(locals))) return true;
        if (s.elseBody && stmtHasSideEffects(s.elseBody, new Set(locals))) return true;
      } else if (s.kind === "while") {
        if (exprHasImpureCall(s.condition)) return true;
        if (stmtHasSideEffects(s.body, new Set(locals))) return true;
      } else if (s.kind === "for") {
        const innerLocals = new Set(locals);
        if (s.init && stmtHasSideEffects([s.init], innerLocals)) return true;
        if (s.condition && exprHasImpureCall(s.condition)) return true;
        if (s.step && stmtHasSideEffects([s.step], innerLocals)) return true;
        if (stmtHasSideEffects(s.body, innerLocals)) return true;
      } else if (s.kind === "block") {
        if (stmtHasSideEffects(s.body, new Set(locals))) return true;
      } else if (s.kind === "return" && s.expr) {
        if (exprHasImpureCall(s.expr)) return true;
      }
    }
    return false;
  }

  function exprHasImpureCall(expr: CExpr): boolean {
    switch (expr.kind) {
      case "call":
        return !C_MATH_FUNCS.has(expr.callee.toLowerCase()) || expr.args.some(exprHasImpureCall);
      case "math":
        return expr.args.some(exprHasImpureCall);
      case "binary":
        return exprHasImpureCall(expr.left) || exprHasImpureCall(expr.right);
      case "unary":
      case "cast":
      case "deref":
        return exprHasImpureCall(expr.expr);
      case "ternary":
        return exprHasImpureCall(expr.cond) || exprHasImpureCall(expr.thenExpr) || exprHasImpureCall(expr.elseExpr);
      case "subscript":
        return exprHasImpureCall(expr.indexExpr);
      default:
        return false;
    }
  }

  for (const [name, fn] of funcMap) {
    const locals = new Set<string>(fn.params.map((p) => p.name));
    const hasMut = stmtHasSideEffects(fn.body, locals);
    const callees = calleesMap.get(name) ?? [];
    const callsUnknown = callees.some((c) => !C_MATH_FUNCS.has(c.toLowerCase()) && !funcMap.has(c));
    if (!hasMut && !callsUnknown) {
      pure.add(name);
    }
  }
  return pure;
}

function findMatchingParen(tokens: readonly CToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) break;
    if (t.type === "LPAREN") depth++;
    else if (t.type === "RPAREN") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function hasSideEffectsInTokens(
  tokens: readonly CToken[],
  pureFunctions: ReadonlySet<string>,
  sizeofRanges: readonly { start: number; end: number }[],
  baseOffset: number,
): string | null {
  for (let i = 0; i < tokens.length; i++) {
    const absIdx = baseOffset + i;
    if (sizeofRanges.some((r) => absIdx >= r.start && absIdx <= r.end)) continue;
    const t = tokens[i];
    if (!t) continue;
    if (t.type === "OP" && (t.value === "++" || t.value === "--")) {
      return `increment/decrement operator '${t.value}'`;
    }
    if (t.type === "ASSIGN_OP") {
      return `assignment operator '${t.value}'`;
    }
    if (t.type === "IDENT" && tokens[i + 1]?.type === "LPAREN") {
      if (!pureFunctions.has(t.value) && !C_MATH_FUNCS.has(t.value.toLowerCase())) {
        return `call to potentially side-effecting function '${t.value}'`;
      }
    }
  }
  return null;
}

function splitAtSequencePoints(tokens: readonly CToken[]): CToken[][] {
  const regions: CToken[][] = [];
  let current: CToken[] = [];
  const parenCallStack: boolean[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;

    if (t.type === "LPAREN") {
      const prev = tokens[i - 1];
      const isCall = prev?.type === "IDENT";
      parenCallStack.push(isCall);
      current.push(t);
      continue;
    }
    if (t.type === "RPAREN") {
      parenCallStack.pop();
      current.push(t);
      continue;
    }

    const isSeqOp = t.type === "OP" && (t.value === "&&" || t.value === "||" || t.value === "?" || t.value === ":");
    const isTopComma = t.type === "COMMA" && !parenCallStack.some(Boolean);
    if (isSeqOp || isTopComma) {
      if (current.length > 0) regions.push(current);
      current = [];
      continue;
    }

    current.push(t);
  }

  if (current.length > 0) regions.push(current);
  return regions;
}

function checkUnsequencedRegion(region: readonly CToken[], diagnostics: MisraSemanticDiagnostic[]): void {
  const writes = new Map<string, { count: number; line: number; col: number }>();
  const reads = new Map<string, { count: number; line: number; col: number }>();

  const addWrite = (name: string, line: number, col: number) => {
    const prev = writes.get(name);
    writes.set(name, { count: (prev?.count ?? 0) + 1, line: prev?.line ?? line, col: prev?.col ?? col });
  };
  const addRead = (name: string, line: number, col: number) => {
    const prev = reads.get(name);
    reads.set(name, { count: (prev?.count ?? 0) + 1, line: prev?.line ?? line, col: prev?.col ?? col });
  };

  // Detect simple top-level assignment `x = rhs` (excluding subscript/deref LHS)
  let startIdx = 0;
  let simpleLhsName: string | null = null;
  if (region.length >= 3 && region[0]?.type === "IDENT" && region[1]?.type === "ASSIGN_OP") {
    simpleLhsName = region[0].value;
    addWrite(simpleLhsName, region[0].line, region[0].col);
    startIdx = 2;
  }

  const consumedIncDec = new Set<number>();

  for (let i = startIdx; i < region.length; i++) {
    if (consumedIncDec.has(i)) continue;
    const t = region[i];
    if (!t) continue;

    // Skip `sizeof(...)`
    if (t.type === "KEYWORD" && t.value === "sizeof" && region[i + 1]?.type === "LPAREN") {
      i = findMatchingParen(region, i + 1);
      continue;
    }

    // Prefix ++v / --v
    if (t.type === "OP" && (t.value === "++" || t.value === "--") && region[i + 1]?.type === "IDENT") {
      const target = region[i + 1];
      if (target) {
        addWrite(target.value, t.line, t.col);
        consumedIncDec.add(i + 1);
      }
      continue;
    }

    // Postfix v++ / v--
    if (
      t.type === "IDENT" &&
      region[i + 1]?.type === "OP" &&
      (region[i + 1]?.value === "++" || region[i + 1]?.value === "--")
    ) {
      addWrite(t.value, t.line, t.col);
      consumedIncDec.add(i + 1);
      continue;
    }

    // Embedded assignment `v =` / `v +=`
    if (t.type === "IDENT" && region[i + 1]?.type === "ASSIGN_OP") {
      addWrite(t.value, t.line, t.col);
      continue;
    }

    // Plain read of variable (skip function callee names and member fields)
    if (t.type === "IDENT") {
      const prev = region[i - 1];
      const next = region[i + 1];
      if (next?.type === "LPAREN") continue;
      if (prev?.type === "OP" && (prev.value === "." || prev.value === "->")) continue;
      // For simple `x = x + 1`, reading `x` in `x + 1` is sequenced before `x = ...`
      if (simpleLhsName !== null && t.value === simpleLhsName) {
        continue;
      }
      addRead(t.value, t.line, t.col);
    }
  }

  for (const [varName, wInfo] of writes) {
    const rInfo = reads.get(varName);
    if (wInfo.count >= 2 || (wInfo.count >= 1 && rInfo !== undefined && rInfo.count >= 1)) {
      diagnostics.push({
        code: "MISRA_13_2_UNSEQUENCED_MODIFICATION",
        rule: "13.2",
        severity: "error",
        message: `Unsequenced modification and access of '${varName}' violates MISRA C Rule 13.2 evaluation order.`,
        line: wInfo.line,
        col: wInfo.col,
      });
    }
  }
}

function runTokenSideEffectChecks(
  source: string,
  pureFunctions: ReadonlySet<string>,
  diagnostics: MisraSemanticDiagnostic[],
): void {
  const preservedLines = source
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith("#") ? "" : line))
    .join("\n");
  const tokens = tokenizeC(preservedLines);
  const sizeofRanges: { start: number; end: number }[] = [];

  // 1. Rule 13.6: Side effects inside sizeof(...)
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t || t.type !== "KEYWORD" || t.value !== "sizeof") continue;
    let start = i + 1;
    let end = i + 1;
    if (tokens[i + 1]?.type === "LPAREN") {
      end = findMatchingParen(tokens, i + 1);
      start = i + 2;
      sizeofRanges.push({ start: i, end });
    } else {
      while (
        end < tokens.length &&
        tokens[end]?.type !== "SEMICOLON" &&
        tokens[end]?.type !== "COMMA" &&
        tokens[end]?.type !== "RPAREN"
      ) {
        end++;
      }
      sizeofRanges.push({ start: i, end: Math.max(i, end - 1) });
    }
    const inner = tokens.slice(start, end);
    const reason = hasSideEffectsInTokens(inner, pureFunctions, [], start);
    if (reason) {
      diagnostics.push({
        code: "MISRA_13_6_SIZEOF_SIDE_EFFECT",
        rule: "13.6",
        severity: "error",
        message: `Operand of 'sizeof' contains potential side effect (${reason}).`,
        line: t.line,
        col: t.col,
      });
    }
  }

  // 2. Rule 13.5: Side effects on RHS of && or ||
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t || t.type !== "OP" || (t.value !== "&&" && t.value !== "||")) continue;
    if (sizeofRanges.some((r) => i >= r.start && i <= r.end)) continue;

    let depth = 0;
    let end = i + 1;
    while (end < tokens.length) {
      const cur = tokens[end];
      if (!cur) break;
      if (cur.type === "LPAREN" || cur.type === "LBRACKET") {
        depth++;
      } else if (cur.type === "RPAREN" || cur.type === "RBRACKET") {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0) {
        if (
          cur.type === "SEMICOLON" ||
          cur.type === "COMMA" ||
          cur.type === "LBRACE" ||
          cur.type === "RBRACE" ||
          (cur.type === "OP" && (cur.value === "&&" || cur.value === "||" || cur.value === "?" || cur.value === ":"))
        ) {
          break;
        }
      }
      end++;
    }

    const rhsSlice = tokens.slice(i + 1, end);
    const reason = hasSideEffectsInTokens(rhsSlice, pureFunctions, sizeofRanges, i + 1);
    if (reason) {
      diagnostics.push({
        code: "MISRA_13_5_RHS_SIDE_EFFECT",
        rule: "13.5",
        severity: "error",
        message: `Right-hand operand of logical '${t.value}' contains persistent side effect (${reason}).`,
        line: t.line,
        col: t.col,
      });
    }
  }

  // 3. Rule 13.2: Unsequenced modification within full expressions
  let exprStart = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const t = tokens[i];
    const isBoundary = !t || t.type === "SEMICOLON" || t.type === "LBRACE" || t.type === "RBRACE";

    if (!isBoundary) continue;

    let slice = tokens.slice(exprStart, i);
    exprStart = i + 1;
    if (slice.length === 0) continue;

    // Strip leading control keywords `if (`, `while (`, `switch (`, `for (`, `return`
    if (
      slice[0]?.type === "KEYWORD" &&
      (slice[0].value === "if" || slice[0].value === "while" || slice[0].value === "switch")
    ) {
      if (slice[1]?.type === "LPAREN") {
        const close = findMatchingParen(slice, 1);
        slice = slice.slice(2, close);
      }
    } else if (slice[0]?.type === "KEYWORD" && slice[0].value === "for") {
      if (slice[1]?.type === "LPAREN") {
        slice = slice.slice(2);
      }
    } else if (slice[0]?.type === "KEYWORD" && slice[0].value === "return") {
      slice = slice.slice(1);
    }

    // Strip declaration type prefix up to `=` (e.g., `int x = ...` or `uint64_t x = ...`)
    if (
      slice[0]?.type === "TYPE" ||
      (slice[0]?.type === "KEYWORD" &&
        (slice[0].value === "const" || slice[0].value === "struct" || slice[0].value === "enum")) ||
      (slice[0]?.type === "IDENT" && slice[1]?.type === "IDENT" && slice[2]?.type === "ASSIGN_OP")
    ) {
      const eqIdx = slice.findIndex((tok) => tok.type === "ASSIGN_OP" && tok.value === "=");
      if (eqIdx === -1) continue;
      slice = slice.slice(eqIdx + 1);
    }

    // Strip trailing `)` from `for (...; ...; step)`
    let openP = 0;
    let closeP = 0;
    for (const sTok of slice) {
      if (sTok.type === "LPAREN") openP++;
      else if (sTok.type === "RPAREN") closeP++;
    }
    while (closeP > openP && slice[slice.length - 1]?.type === "RPAREN") {
      slice = slice.slice(0, -1);
      closeP--;
    }

    if (slice.length === 0) continue;
    for (const region of splitAtSequencePoints(slice)) {
      checkUnsequencedRegion(region, diagnostics);
    }
  }
}

// =============================================================================
// Rules 14.1, 14.2, 14.3, 2.1, 18.2, 18.3, 18.6: AST Semantic Pass
// =============================================================================

type ProvenanceKind = "stack_local" | "stack_array" | "global" | "param" | "heap" | "null" | "unknown";

interface PointerProvenance {
  readonly objectId: string;
  readonly kind: ProvenanceKind;
  readonly isArray?: boolean | undefined;
  readonly isStatic?: boolean | undefined;
  readonly scopeDepth: number;
}

interface VarBinding {
  readonly rawType: string;
  readonly isPointer: boolean;
  readonly isArray: boolean;
  readonly isStatic: boolean;
  readonly scopeDepth: number;
  readonly isGlobal: boolean;
  readonly isParam: boolean;
}

interface SourceSpanInfo {
  readonly lines: string[];
  readonly lineStarts: number[];
}

function buildSourceSpanInfo(source: string): SourceSpanInfo {
  const lines = source.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  return { lines, lineStarts };
}

function getLastStmtLine(stmt: CStmt): number {
  let maxLine = stmt.line ?? 1;
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.body) maxLine = Math.max(maxLine, getLastStmtLine(s));
      break;
    case "if":
      for (const s of stmt.thenBody) maxLine = Math.max(maxLine, getLastStmtLine(s));
      if (stmt.elseBody) {
        for (const s of stmt.elseBody) maxLine = Math.max(maxLine, getLastStmtLine(s));
      }
      break;
    case "while":
    case "doWhile":
      for (const s of stmt.body) maxLine = Math.max(maxLine, getLastStmtLine(s));
      break;
    case "for":
      for (const s of stmt.body) maxLine = Math.max(maxLine, getLastStmtLine(s));
      break;
    case "switch":
      for (const c of stmt.cases) {
        for (const s of c.body) maxLine = Math.max(maxLine, getLastStmtLine(s));
      }
      break;
    default:
      break;
  }
  return maxLine;
}

function spanForLineRange(
  spanInfo: SourceSpanInfo | undefined,
  startLine: number,
  startCol: number,
  endLine: number,
  explicitEndCol?: number,
): {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  startOffset?: number;
  endOffset?: number;
} {
  if (!spanInfo || spanInfo.lines.length === 0) {
    return {
      line: startLine,
      col: startCol,
      endLine,
      endCol: explicitEndCol ?? startCol + 1,
    };
  }
  const sLineIdx = Math.min(Math.max(0, startLine - 1), spanInfo.lines.length - 1);
  const eLineIdx = Math.min(Math.max(sLineIdx, endLine - 1), spanInfo.lines.length - 1);
  const endLineRaw = (spanInfo.lines[eLineIdx] ?? "").replace(/\r$/, "");
  const computedEndCol =
    explicitEndCol ?? Math.max(eLineIdx === sLineIdx ? startCol + 1 : 1, endLineRaw.trimEnd().length + 1);
  const sOffset = (spanInfo.lineStarts[sLineIdx] ?? 0) + Math.max(0, startCol - 1);
  const eOffset = (spanInfo.lineStarts[eLineIdx] ?? 0) + Math.max(0, computedEndCol - 1);
  return {
    line: startLine,
    col: startCol,
    endLine,
    endCol: computedEndCol,
    startOffset: sOffset,
    endOffset: Math.max(sOffset, eOffset),
  };
}

function spanForStmtRange(firstStmt: CStmt, lastStmt: CStmt, spanInfo: SourceSpanInfo | undefined) {
  const startLine = firstStmt.line ?? 1;
  const startCol = firstStmt.col ?? 1;
  let endLine = getLastStmtLine(lastStmt);
  if (
    spanInfo &&
    (lastStmt.kind === "block" ||
      lastStmt.kind === "if" ||
      lastStmt.kind === "while" ||
      lastStmt.kind === "doWhile" ||
      lastStmt.kind === "for" ||
      lastStmt.kind === "switch")
  ) {
    const nextLineText = spanInfo.lines[endLine]?.trim();
    if (nextLineText?.startsWith("}")) {
      endLine = endLine + 1;
    }
  }
  return spanForLineRange(spanInfo, startLine, startCol, endLine);
}

interface SemanticContext {
  readonly scopes: Map<string, VarBinding>[];
  readonly ptrProvs: Map<string, PointerProvenance>[];
  readonly enumNames: ReadonlySet<string>;
  readonly diagnostics: MisraSemanticDiagnostic[];
  readonly spanInfo?: SourceSpanInfo | undefined;
  currentFunction: string | undefined;
  scopeDepth: number;
  heapCounter: number;
}

function lookupBinding(ctx: SemanticContext, name: string): VarBinding | undefined {
  for (let i = ctx.scopes.length - 1; i >= 0; i--) {
    const found = ctx.scopes[i]?.get(name);
    if (found) return found;
  }
  return undefined;
}

function lookupProvenance(ctx: SemanticContext, name: string): PointerProvenance | undefined {
  for (let i = ctx.ptrProvs.length - 1; i >= 0; i--) {
    const found = ctx.ptrProvs[i]?.get(name);
    if (found) return found;
  }
  return undefined;
}

function setProvenance(ctx: SemanticContext, name: string, prov: PointerProvenance): void {
  // Update nearest scope declaring `name`, or current top scope
  for (let i = ctx.scopes.length - 1; i >= 0; i--) {
    if (ctx.scopes[i]?.has(name)) {
      ctx.ptrProvs[i]?.set(name, prov);
      return;
    }
  }
  ctx.ptrProvs[ctx.ptrProvs.length - 1]?.set(name, prov);
}

function isFloatingVarType(rawType: string, enumNames: ReadonlySet<string>): boolean {
  const cls = classifyCType(rawType, enumNames, false);
  return cls?.category === "Floating";
}

function isPointerExpr(expr: CExpr, ctx: SemanticContext): boolean {
  switch (expr.kind) {
    case "addressof":
      return true;
    case "boolean":
      return Boolean(expr.isNull);
    case "var": {
      if (expr.name === "NULL") return true;
      const b = lookupBinding(ctx, expr.name);
      return Boolean(b && (b.isPointer || b.isArray));
    }
    case "cast":
      return expr.targetType.includes("*");
    case "binary":
      if (expr.op === "+" || expr.op === "-") {
        const lp = isPointerExpr(expr.left, ctx);
        const rp = isPointerExpr(expr.right, ctx);
        if (expr.op === "-" && lp && rp) return false; // ptr - ptr is ptrdiff_t
        return lp || rp;
      }
      return false;
    case "call": {
      const lower = expr.callee.toLowerCase();
      return lower === "malloc" || lower === "calloc" || lower === "realloc";
    }
    default:
      return false;
  }
}

function resolveExprProvenance(expr: CExpr, ctx: SemanticContext): PointerProvenance | undefined {
  switch (expr.kind) {
    case "boolean":
      return expr.isNull ? { objectId: "null", kind: "null", scopeDepth: 0 } : undefined;
    case "var": {
      if (expr.name === "NULL") return { objectId: "null", kind: "null", scopeDepth: 0 };
      const existing = lookupProvenance(ctx, expr.name);
      if (existing) return existing;
      const b = lookupBinding(ctx, expr.name);
      if (b && b.isArray) {
        return {
          objectId: `${b.isGlobal ? "global" : "local"}:${expr.name}`,
          kind: b.isGlobal ? "global" : "stack_array",
          isArray: true,
          isStatic: b.isStatic,
          scopeDepth: b.scopeDepth,
        };
      }
      if (b && b.isParam && b.isPointer) {
        return { objectId: `param:${expr.name}`, kind: "param", scopeDepth: b.scopeDepth };
      }
      return undefined;
    }
    case "addressof": {
      const targetName =
        expr.varName ||
        (expr.target?.kind === "subscript" ? expr.target.arrayName : undefined) ||
        (expr.target?.kind === "var" ? expr.target.name : undefined);
      if (!targetName) return undefined;
      const b = lookupBinding(ctx, targetName);
      if (!b) return undefined;
      if (b.isGlobal || b.isStatic) {
        return {
          objectId: `global:${targetName}`,
          kind: "global",
          isArray: b.isArray,
          isStatic: b.isStatic,
          scopeDepth: b.scopeDepth,
        };
      }
      if (b.isParam) {
        return {
          objectId: `param:${targetName}`,
          kind: "param",
          scopeDepth: b.scopeDepth,
        };
      }
      return {
        objectId: `local:${targetName}`,
        kind: b.isArray ? "stack_array" : "stack_local",
        isArray: b.isArray,
        isStatic: b.isStatic,
        scopeDepth: b.scopeDepth,
      };
    }
    case "cast":
      return resolveExprProvenance(expr.expr, ctx);
    case "binary":
      if (expr.op === "+" || expr.op === "-") {
        if (isPointerExpr(expr.left, ctx) && !isPointerExpr(expr.right, ctx)) {
          return resolveExprProvenance(expr.left, ctx);
        }
        if (expr.op === "+" && isPointerExpr(expr.right, ctx) && !isPointerExpr(expr.left, ctx)) {
          return resolveExprProvenance(expr.right, ctx);
        }
      }
      return undefined;
    case "call": {
      const lower = expr.callee.toLowerCase();
      if (lower === "malloc" || lower === "calloc" || lower === "realloc") {
        ctx.heapCounter++;
        return { objectId: `heap:${ctx.heapCounter}`, kind: "heap", scopeDepth: 0 };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

interface TruthStatus {
  readonly alwaysTrue: boolean;
  readonly alwaysFalse: boolean;
  readonly reason?: string | undefined;
}

function evalTypeBoundsInterval(expr: CExpr, ctx: SemanticContext): NumericalInterval {
  switch (expr.kind) {
    case "number":
      return new NumericalInterval(expr.value, expr.value);
    case "boolean":
      return expr.value ? new NumericalInterval(1, 1) : new NumericalInterval(0, 0);
    case "var": {
      const b = lookupBinding(ctx, expr.name);
      if (!b) return NumericalInterval.TOP;
      const cls = classifyCType(b.rawType, ctx.enumNames, b.isPointer);
      if (!cls || cls.isPointer) return NumericalInterval.TOP;
      if (cls.category === "Boolean") return new NumericalInterval(0, 1);
      if (cls.category === "Signed" || cls.category === "Unsigned") {
        const bounds = integerBoundsForSpec({ bits: cls.bits, signed: cls.category === "Signed" });
        return new NumericalInterval(bounds.min, bounds.max);
      }
      if (cls.category === "Character") {
        const bounds = integerBoundsForSpec(INTEGER_TYPE_SPECS["char"] ?? { bits: 8, signed: true });
        return new NumericalInterval(bounds.min, bounds.max);
      }
      return NumericalInterval.TOP;
    }
    case "unary": {
      const inner = evalTypeBoundsInterval(expr.expr, ctx);
      if (expr.op === "-") return new NumericalInterval(-inner.high, -inner.low);
      if (expr.op === "+") return inner;
      if (expr.op === "!") {
        if (inner.low > 0 || inner.high < 0) return new NumericalInterval(0, 0);
        if (inner.low === 0 && inner.high === 0) return new NumericalInterval(1, 1);
        return new NumericalInterval(0, 1);
      }
      return NumericalInterval.TOP;
    }
    case "cast":
      return evalTypeBoundsInterval(expr.expr, ctx);
    case "binary": {
      const l = evalTypeBoundsInterval(expr.left, ctx);
      const r = evalTypeBoundsInterval(expr.right, ctx);
      if (expr.op === "+") return l.add(r);
      if (expr.op === "-") return l.sub(r);
      if (expr.op === "*") return l.mul(r);
      if (expr.op === "/") return l.div(r).result;
      return NumericalInterval.TOP;
    }
    default:
      return NumericalInterval.TOP;
  }
}

function sameSimpleVar(a: CExpr, b: CExpr): string | null {
  if (a.kind === "var" && b.kind === "var" && a.name === b.name) return a.name;
  return null;
}

function evaluateConditionInvariance(expr: CExpr, ctx: SemanticContext): TruthStatus {
  if (expr.kind === "number") {
    if (expr.value === 0) return { alwaysTrue: false, alwaysFalse: true, reason: "constant zero condition" };
    return { alwaysTrue: true, alwaysFalse: false, reason: `non-zero constant condition '${expr.value}'` };
  }
  if (expr.kind === "boolean") {
    return expr.value
      ? { alwaysTrue: true, alwaysFalse: false, reason: "constant 'true' condition" }
      : { alwaysTrue: false, alwaysFalse: true, reason: "constant 'false' condition" };
  }
  if (expr.kind === "unary" && expr.op === "!") {
    const inner = evaluateConditionInvariance(expr.expr, ctx);
    return {
      alwaysTrue: inner.alwaysFalse,
      alwaysFalse: inner.alwaysTrue,
      reason: inner.reason,
    };
  }
  if (expr.kind === "binary") {
    if (expr.op === "&&") {
      const l = evaluateConditionInvariance(expr.left, ctx);
      const r = evaluateConditionInvariance(expr.right, ctx);
      if (l.alwaysFalse || r.alwaysFalse) {
        return { alwaysTrue: false, alwaysFalse: true, reason: l.alwaysFalse ? l.reason : r.reason };
      }
      if (l.alwaysTrue && r.alwaysTrue) {
        return { alwaysTrue: true, alwaysFalse: false, reason: l.reason ?? r.reason };
      }
      return { alwaysTrue: false, alwaysFalse: false };
    }
    if (expr.op === "||") {
      const l = evaluateConditionInvariance(expr.left, ctx);
      const r = evaluateConditionInvariance(expr.right, ctx);
      if (l.alwaysTrue || r.alwaysTrue) {
        return { alwaysTrue: true, alwaysFalse: false, reason: l.alwaysTrue ? l.reason : r.reason };
      }
      if (l.alwaysFalse && r.alwaysFalse) {
        return { alwaysTrue: false, alwaysFalse: true, reason: l.reason ?? r.reason };
      }
      return { alwaysTrue: false, alwaysFalse: false };
    }

    const selfVar = sameSimpleVar(expr.left, expr.right);
    if (selfVar !== null) {
      if (expr.op === "<" || expr.op === ">" || expr.op === "!=") {
        return {
          alwaysTrue: false,
          alwaysFalse: true,
          reason: `tautologically false comparison '${selfVar} ${expr.op} ${selfVar}'`,
        };
      }
      if (expr.op === "<=" || expr.op === ">=" || expr.op === "==") {
        return {
          alwaysTrue: true,
          alwaysFalse: false,
          reason: `tautologically true comparison '${selfVar} ${expr.op} ${selfVar}'`,
        };
      }
    }

    const l = evalTypeBoundsInterval(expr.left, ctx);
    const r = evalTypeBoundsInterval(expr.right, ctx);
    if (Number.isFinite(l.low) || Number.isFinite(l.high) || Number.isFinite(r.low) || Number.isFinite(r.high)) {
      if (expr.op === "<") {
        if (l.high < r.low)
          return {
            alwaysTrue: true,
            alwaysFalse: false,
            reason: `[${l.low}, ${l.high}] < [${r.low}, ${r.high}] is always true`,
          };
        if (l.low >= r.high)
          return {
            alwaysTrue: false,
            alwaysFalse: true,
            reason: `[${l.low}, ${l.high}] < [${r.low}, ${r.high}] is always false`,
          };
      } else if (expr.op === "<=") {
        if (l.high <= r.low)
          return {
            alwaysTrue: true,
            alwaysFalse: false,
            reason: `[${l.low}, ${l.high}] <= [${r.low}, ${r.high}] is always true`,
          };
        if (l.low > r.high)
          return {
            alwaysTrue: false,
            alwaysFalse: true,
            reason: `[${l.low}, ${l.high}] <= [${r.low}, ${r.high}] is always false`,
          };
      } else if (expr.op === ">") {
        if (l.low > r.high)
          return {
            alwaysTrue: true,
            alwaysFalse: false,
            reason: `[${l.low}, ${l.high}] > [${r.low}, ${r.high}] is always true`,
          };
        if (l.high <= r.low)
          return {
            alwaysTrue: false,
            alwaysFalse: true,
            reason: `[${l.low}, ${l.high}] > [${r.low}, ${r.high}] is always false`,
          };
      } else if (expr.op === ">=") {
        if (l.low >= r.high)
          return {
            alwaysTrue: true,
            alwaysFalse: false,
            reason: `[${l.low}, ${l.high}] >= [${r.low}, ${r.high}] is always true`,
          };
        if (l.high < r.low)
          return {
            alwaysTrue: false,
            alwaysFalse: true,
            reason: `[${l.low}, ${l.high}] >= [${r.low}, ${r.high}] is always false`,
          };
      } else if (expr.op === "==") {
        if (l.low === l.high && r.low === r.high && l.low === r.low) {
          return { alwaysTrue: true, alwaysFalse: false, reason: `constant equality ${l.low} == ${r.low}` };
        }
        if (l.high < r.low || r.high < l.low) {
          return {
            alwaysTrue: false,
            alwaysFalse: true,
            reason: `disjoint intervals [${l.low}, ${l.high}] == [${r.low}, ${r.high}]`,
          };
        }
      } else if (expr.op === "!=") {
        if (l.high < r.low || r.high < l.low) {
          return {
            alwaysTrue: true,
            alwaysFalse: false,
            reason: `disjoint intervals [${l.low}, ${l.high}] != [${r.low}, ${r.high}]`,
          };
        }
        if (l.low === l.high && r.low === r.high && l.low === r.low) {
          return { alwaysTrue: false, alwaysFalse: true, reason: `constant inequality ${l.low} != ${r.low}` };
        }
      }
    }
  }
  return { alwaysTrue: false, alwaysFalse: false };
}

function collectExprVarNames(expr: CExpr | undefined, out: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case "var":
      out.add(expr.name);
      break;
    case "binary":
      collectExprVarNames(expr.left, out);
      collectExprVarNames(expr.right, out);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectExprVarNames(expr.expr, out);
      break;
    case "ternary":
      collectExprVarNames(expr.cond, out);
      collectExprVarNames(expr.thenExpr, out);
      collectExprVarNames(expr.elseExpr, out);
      break;
    case "subscript":
      collectExprVarNames(expr.indexExpr, out);
      break;
    default:
      break;
  }
}

function collectModifiedVarsInStmts(stmts: readonly CStmt[], out: Set<string>): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "assign":
        if (s.target.type === "var") out.add(s.target.name);
        break;
      case "if":
        collectModifiedVarsInStmts(s.thenBody, out);
        if (s.elseBody) collectModifiedVarsInStmts(s.elseBody, out);
        break;
      case "while":
      case "block":
        collectModifiedVarsInStmts(s.body, out);
        break;
      case "for":
        if (s.init) collectModifiedVarsInStmts([s.init], out);
        if (s.step) collectModifiedVarsInStmts([s.step], out);
        collectModifiedVarsInStmts(s.body, out);
        break;
      case "switch":
        for (const c of s.cases) collectModifiedVarsInStmts(c.body, out);
        break;
      default:
        break;
    }
  }
}

function checkExprPointerRules(expr: CExpr, ctx: SemanticContext): void {
  const line = expr.line ?? 1;
  const col = expr.col ?? 1;

  switch (expr.kind) {
    case "binary": {
      checkExprPointerRules(expr.left, ctx);
      checkExprPointerRules(expr.right, ctx);
      const lp = isPointerExpr(expr.left, ctx);
      const rp = isPointerExpr(expr.right, ctx);
      if (lp && rp) {
        const provL = resolveExprProvenance(expr.left, ctx);
        const provR = resolveExprProvenance(expr.right, ctx);
        if (
          provL &&
          provR &&
          provL.kind !== "null" &&
          provR.kind !== "null" &&
          provL.kind !== "unknown" &&
          provR.kind !== "unknown" &&
          provL.objectId !== provR.objectId
        ) {
          if (expr.op === "-") {
            ctx.diagnostics.push({
              code: "MISRA_18_2_POINTER_SUBTRACTION",
              rule: "18.2",
              severity: "error",
              message: `Pointer subtraction between pointers to distinct objects ('${provL.objectId}' and '${provR.objectId}') violates MISRA C Rule 18.2.`,
              line,
              col,
              functionName: ctx.currentFunction,
            });
          } else if (expr.op === "<" || expr.op === "<=" || expr.op === ">" || expr.op === ">=") {
            ctx.diagnostics.push({
              code: "MISRA_18_3_POINTER_COMPARISON",
              rule: "18.3",
              severity: "error",
              message: `Relational comparison '${expr.op}' between pointers to distinct objects ('${provL.objectId}' and '${provR.objectId}') violates MISRA C Rule 18.3.`,
              line,
              col,
              functionName: ctx.currentFunction,
            });
          }
        }
      }
      break;
    }
    case "unary":
    case "cast":
    case "deref":
      checkExprPointerRules(expr.expr, ctx);
      break;
    case "ternary":
      checkExprPointerRules(expr.cond, ctx);
      checkExprPointerRules(expr.thenExpr, ctx);
      checkExprPointerRules(expr.elseExpr, ctx);
      break;
    case "subscript":
      checkExprPointerRules(expr.indexExpr, ctx);
      break;
    case "call":
    case "math":
      for (const arg of expr.args) checkExprPointerRules(arg, ctx);
      break;
    default:
      break;
  }
}

function checkStackEscape(
  rhsProv: PointerProvenance | undefined,
  targetDesc: string,
  targetScopeDepth: number,
  isEscapeTarget: boolean,
  line: number,
  col: number,
  ctx: SemanticContext,
): void {
  if (!rhsProv) return;
  if (rhsProv.isStatic) return;
  if (rhsProv.kind !== "stack_local" && rhsProv.kind !== "stack_array") return;

  if (isEscapeTarget || targetScopeDepth < rhsProv.scopeDepth) {
    const objName = rhsProv.objectId.replace(/^local:/, "");
    ctx.diagnostics.push({
      code: "MISRA_18_6_STACK_ESCAPE",
      rule: "18.6",
      severity: "error",
      message: `Address of automatic stack object '${objName}' escapes to ${targetDesc}, creating a dangling pointer (MISRA C Rule 18.6).`,
      line,
      col,
      functionName: ctx.currentFunction,
    });
  }
}

function stmtAlwaysTerminates(stmt: CStmt): boolean {
  if (stmt.kind === "return" || stmt.kind === "break" || stmt.kind === "continue") return true;
  if (stmt.kind === "block") return blockAlwaysTerminates(stmt.body);
  if (stmt.kind === "if" && stmt.elseBody) {
    return blockAlwaysTerminates(stmt.thenBody) && blockAlwaysTerminates(stmt.elseBody);
  }
  return false;
}

function blockAlwaysTerminates(stmts: readonly CStmt[]): boolean {
  for (const s of stmts) {
    if (stmtAlwaysTerminates(s)) return true;
  }
  return false;
}

function analyzeStmtList(stmts: readonly CStmt[], ctx: SemanticContext, isTopLevel = false): void {
  let terminated = false;
  let terminatorStmt: CStmt | null = null;
  let firstDead: CStmt | null = null;
  let lastDead: CStmt | null = null;

  for (const s of stmts) {
    const line = s.line ?? 1;
    const col = s.col ?? 1;

    if (!isTopLevel && terminated) {
      if (!firstDead) {
        firstDead = s;
      }
      lastDead = s;
    }

    switch (s.kind) {
      case "decl": {
        const isPtr = Boolean(s.isPointer || s.varType.includes("*"));
        const isArr = s.arraySize !== undefined;
        const binding: VarBinding = {
          rawType: s.varType,
          isPointer: isPtr,
          isArray: isArr,
          isStatic: false,
          scopeDepth: ctx.scopeDepth,
          isGlobal: isTopLevel,
          isParam: false,
        };
        ctx.scopes[ctx.scopes.length - 1]?.set(s.name, binding);

        if (s.init) {
          checkExprPointerRules(s.init, ctx);
          if (isPtr) {
            const rhsProv = resolveExprProvenance(s.init, ctx);
            if (rhsProv) {
              setProvenance(ctx, s.name, rhsProv);
            }
          }
        }
        if (s.initElements) {
          for (const el of s.initElements) checkExprPointerRules(el, ctx);
        }
        break;
      }

      case "assign": {
        checkExprPointerRules(s.expr, ctx);
        const rhsProv = resolveExprProvenance(s.expr, ctx);
        if (s.target.type === "var") {
          const b = lookupBinding(ctx, s.target.name);
          if (b && b.isPointer) {
            checkStackEscape(
              rhsProv,
              b.isGlobal ? `global pointer '${s.target.name}'` : `outer-scope pointer '${s.target.name}'`,
              b.scopeDepth,
              b.isGlobal,
              line,
              col,
              ctx,
            );
            if (rhsProv) setProvenance(ctx, s.target.name, rhsProv);
          }
        } else if (s.target.type === "deref") {
          const ptrBinding = lookupBinding(ctx, s.target.pointerName);
          const ptrProv = lookupProvenance(ctx, s.target.pointerName);
          const isOutTarget = Boolean(
            ptrBinding &&
            (ptrBinding.isParam || ptrBinding.isGlobal || ptrProv?.kind === "param" || ptrProv?.kind === "global"),
          );
          checkStackEscape(
            rhsProv,
            `out-parameter or external pointer '*${s.target.pointerName}'`,
            ptrBinding?.scopeDepth ?? 0,
            isOutTarget,
            line,
            col,
            ctx,
          );
        } else if (s.target.type === "subscript") {
          checkExprPointerRules(s.target.indexExpr, ctx);
        }
        break;
      }

      case "if": {
        checkExprPointerRules(s.condition, ctx);
        const truth = evaluateConditionInvariance(s.condition, ctx);
        if (truth.alwaysTrue || truth.alwaysFalse) {
          ctx.diagnostics.push({
            code: "MISRA_14_3_INVARIANT_CONDITION",
            rule: "14.3",
            severity: "warning",
            message: `Controlling expression of 'if' is invariant (${truth.reason ?? "constant outcome"}) (MISRA C Rule 14.3).`,
            line: s.condition.line ?? line,
            col: s.condition.col ?? col,
            functionName: ctx.currentFunction,
          });
        }

        if (truth.alwaysFalse && s.thenBody.length > 0) {
          const deadStart = s.thenBody[0]!;
          const deadEnd = s.thenBody[s.thenBody.length - 1]!;
          const deadSpan = spanForStmtRange(deadStart, deadEnd, ctx.spanInfo);
          const condSpan = spanForLineRange(
            ctx.spanInfo,
            s.condition.line ?? line,
            s.condition.col ?? col,
            s.condition.line ?? line,
          );
          ctx.diagnostics.push({
            code: "MISRA_2_1_UNREACHABLE_CODE",
            rule: "2.1",
            severity: "warning",
            message: "Unreachable 'then' branch due to invariant false condition (MISRA C Rule 2.1).",
            ...deadSpan,
            tags: ["unnecessary"],
            relatedInformation: [
              {
                message: "Controlling expression is always false here.",
                ...condSpan,
              },
            ],
            functionName: ctx.currentFunction,
          });
        } else {
          ctx.scopeDepth++;
          ctx.scopes.push(new Map());
          ctx.ptrProvs.push(new Map());
          analyzeStmtList(s.thenBody, ctx);
          ctx.scopes.pop();
          ctx.ptrProvs.pop();
          ctx.scopeDepth--;
        }

        if (s.elseBody) {
          if (truth.alwaysTrue && s.elseBody.length > 0) {
            const deadStart = s.elseBody[0]!;
            const deadEnd = s.elseBody[s.elseBody.length - 1]!;
            const deadSpan = spanForStmtRange(deadStart, deadEnd, ctx.spanInfo);
            const condSpan = spanForLineRange(
              ctx.spanInfo,
              s.condition.line ?? line,
              s.condition.col ?? col,
              s.condition.line ?? line,
            );
            ctx.diagnostics.push({
              code: "MISRA_2_1_UNREACHABLE_CODE",
              rule: "2.1",
              severity: "warning",
              message: "Unreachable 'else' branch due to invariant true condition (MISRA C Rule 2.1).",
              ...deadSpan,
              tags: ["unnecessary"],
              relatedInformation: [
                {
                  message: "Controlling expression is always true here.",
                  ...condSpan,
                },
              ],
              functionName: ctx.currentFunction,
            });
          } else {
            ctx.scopeDepth++;
            ctx.scopes.push(new Map());
            ctx.ptrProvs.push(new Map());
            analyzeStmtList(s.elseBody, ctx);
            ctx.scopes.pop();
            ctx.ptrProvs.pop();
            ctx.scopeDepth--;
          }
        }
        break;
      }

      case "while": {
        checkExprPointerRules(s.condition, ctx);
        const truth = evaluateConditionInvariance(s.condition, ctx);
        // MISRA 14.3 Exception 1 allows intentional `while (1)` / `while (true)` eternal loops,
        // while `while (0)` or type-range invariants like `while (u < 0)` are violations.
        const isIntentionalInfinite =
          (s.condition.kind === "number" && s.condition.value === 1) ||
          (s.condition.kind === "boolean" && s.condition.value === true);

        if (truth.alwaysFalse || (truth.alwaysTrue && !isIntentionalInfinite)) {
          ctx.diagnostics.push({
            code: "MISRA_14_3_INVARIANT_CONDITION",
            rule: "14.3",
            severity: "warning",
            message: `Controlling expression of 'while' is invariant (${truth.reason ?? "constant outcome"}) (MISRA C Rule 14.3).`,
            line: s.condition.line ?? line,
            col: s.condition.col ?? col,
            functionName: ctx.currentFunction,
          });
        }

        // Rule 14.1: Check if a floating-point variable in condition is modified in body as a loop counter
        const condVars = new Set<string>();
        collectExprVarNames(s.condition, condVars);
        const bodyModified = new Set<string>();
        collectModifiedVarsInStmts(s.body, bodyModified);
        for (const cv of condVars) {
          if (!bodyModified.has(cv)) continue;
          const b = lookupBinding(ctx, cv);
          if (b && isFloatingVarType(b.rawType, ctx.enumNames)) {
            ctx.diagnostics.push({
              code: "MISRA_14_1_FLOAT_LOOP_COUNTER",
              rule: "14.1",
              severity: "error",
              message: `Floating-point variable '${cv}' (${b.rawType}) used as a 'while' loop counter (MISRA C Rule 14.1).`,
              line,
              col,
              functionName: ctx.currentFunction,
            });
          }
        }

        if (truth.alwaysFalse && s.body.length > 0) {
          const deadStart = s.body[0]!;
          const deadEnd = s.body[s.body.length - 1]!;
          const deadSpan = spanForStmtRange(deadStart, deadEnd, ctx.spanInfo);
          const condSpan = spanForLineRange(
            ctx.spanInfo,
            s.condition.line ?? line,
            s.condition.col ?? col,
            s.condition.line ?? line,
          );
          ctx.diagnostics.push({
            code: "MISRA_2_1_UNREACHABLE_CODE",
            rule: "2.1",
            severity: "warning",
            message: "Unreachable 'while' loop body due to invariant false condition (MISRA C Rule 2.1).",
            ...deadSpan,
            tags: ["unnecessary"],
            relatedInformation: [
              {
                message: "Controlling expression is always false here.",
                ...condSpan,
              },
            ],
            functionName: ctx.currentFunction,
          });
        } else {
          ctx.scopeDepth++;
          ctx.scopes.push(new Map());
          ctx.ptrProvs.push(new Map());
          analyzeStmtList(s.body, ctx);
          ctx.scopes.pop();
          ctx.ptrProvs.pop();
          ctx.scopeDepth--;
        }
        break;
      }

      case "for": {
        ctx.scopeDepth++;
        ctx.scopes.push(new Map());
        ctx.ptrProvs.push(new Map());

        if (s.init) {
          analyzeStmtList([s.init], ctx);
        }

        // Rule 14.2: Check missing standard clauses
        if (!s.init || !s.condition || !s.step) {
          const missing: string[] = [];
          if (!s.init) missing.push("init");
          if (!s.condition) missing.push("condition");
          if (!s.step) missing.push("step");
          ctx.diagnostics.push({
            code: "MISRA_14_2_MALFORMED_FOR_LOOP",
            rule: "14.2",
            severity: "error",
            message: `Malformed 'for' loop is missing standard clause(s): ${missing.join(", ")} (MISRA C Rule 14.2).`,
            line,
            col,
            functionName: ctx.currentFunction,
          });
        }

        // Identify loop counter(s) from init and step
        const counters = new Set<string>();
        let initVar: string | null = null;
        let stepVar: string | null = null;
        if (s.init?.kind === "decl") {
          initVar = s.init.name;
          counters.add(s.init.name);
        } else if (s.init?.kind === "assign" && s.init.target.type === "var") {
          initVar = s.init.target.name;
          counters.add(s.init.target.name);
        }
        if (s.step?.kind === "assign" && s.step.target.type === "var") {
          stepVar = s.step.target.name;
          counters.add(s.step.target.name);
        }
        if (initVar && stepVar && initVar !== stepVar) {
          ctx.diagnostics.push({
            code: "MISRA_14_2_MALFORMED_FOR_LOOP",
            rule: "14.2",
            severity: "error",
            message: `Malformed 'for' loop initializes '${initVar}' but steps '${stepVar}' (MISRA C Rule 14.2).`,
            line,
            col,
            functionName: ctx.currentFunction,
          });
        }

        // Rule 14.1: Check if any loop counter has floating type
        if (s.condition) {
          checkExprPointerRules(s.condition, ctx);
          const condVars = new Set<string>();
          collectExprVarNames(s.condition, condVars);
          for (const cv of condVars) {
            if (counters.has(cv)) continue;
            const b = lookupBinding(ctx, cv);
            if (b && isFloatingVarType(b.rawType, ctx.enumNames) && s.step) {
              counters.add(cv);
            }
          }
          const truth = evaluateConditionInvariance(s.condition, ctx);
          if (truth.alwaysFalse || truth.alwaysTrue) {
            ctx.diagnostics.push({
              code: "MISRA_14_3_INVARIANT_CONDITION",
              rule: "14.3",
              severity: "warning",
              message: `Controlling expression of 'for' is invariant (${truth.reason ?? "constant outcome"}) (MISRA C Rule 14.3).`,
              line: s.condition.line ?? line,
              col: s.condition.col ?? col,
              functionName: ctx.currentFunction,
            });
          }
          if (truth.alwaysFalse && s.body.length > 0) {
            const deadStart = s.body[0]!;
            const deadEnd = s.body[s.body.length - 1]!;
            const deadSpan = spanForStmtRange(deadStart, deadEnd, ctx.spanInfo);
            const condSpan = spanForLineRange(
              ctx.spanInfo,
              s.condition.line ?? line,
              s.condition.col ?? col,
              s.condition.line ?? line,
            );
            ctx.diagnostics.push({
              code: "MISRA_2_1_UNREACHABLE_CODE",
              rule: "2.1",
              severity: "warning",
              message: "Unreachable 'for' loop body due to invariant false condition (MISRA C Rule 2.1).",
              ...deadSpan,
              tags: ["unnecessary"],
              relatedInformation: [
                {
                  message: "Controlling expression is always false here.",
                  ...condSpan,
                },
              ],
              functionName: ctx.currentFunction,
            });
          }
        }

        for (const counter of counters) {
          const b = lookupBinding(ctx, counter);
          if (b && isFloatingVarType(b.rawType, ctx.enumNames)) {
            ctx.diagnostics.push({
              code: "MISRA_14_1_FLOAT_LOOP_COUNTER",
              rule: "14.1",
              severity: "error",
              message: `Floating-point loop counter '${counter}' (${b.rawType}) violates MISRA C Rule 14.1.`,
              line,
              col,
              functionName: ctx.currentFunction,
            });
          }
        }

        // Rule 14.2: Check if loop counter is modified inside loop body
        const bodyMod = new Set<string>();
        collectModifiedVarsInStmts(s.body, bodyMod);
        for (const counter of counters) {
          if (bodyMod.has(counter)) {
            ctx.diagnostics.push({
              code: "MISRA_14_2_MALFORMED_FOR_LOOP",
              rule: "14.2",
              severity: "error",
              message: `Loop counter '${counter}' is modified inside the 'for' loop body (MISRA C Rule 14.2).`,
              line,
              col,
              functionName: ctx.currentFunction,
            });
          }
        }

        if (s.step) analyzeStmtList([s.step], ctx);
        analyzeStmtList(s.body, ctx);

        ctx.scopes.pop();
        ctx.ptrProvs.pop();
        ctx.scopeDepth--;
        break;
      }

      case "switch": {
        checkExprPointerRules(s.expr, ctx);
        for (const c of s.cases) {
          for (const v of c.values) checkExprPointerRules(v, ctx);
          ctx.scopeDepth++;
          ctx.scopes.push(new Map());
          ctx.ptrProvs.push(new Map());
          analyzeStmtList(c.body, ctx);
          ctx.scopes.pop();
          ctx.ptrProvs.pop();
          ctx.scopeDepth--;
        }
        break;
      }

      case "block": {
        ctx.scopeDepth++;
        ctx.scopes.push(new Map());
        ctx.ptrProvs.push(new Map());
        analyzeStmtList(s.body, ctx);
        ctx.scopes.pop();
        ctx.ptrProvs.pop();
        ctx.scopeDepth--;
        break;
      }

      case "call": {
        for (const arg of s.args) checkExprPointerRules(arg, ctx);
        break;
      }

      case "return": {
        if (s.expr) {
          checkExprPointerRules(s.expr, ctx);
          const rhsProv = resolveExprProvenance(s.expr, ctx);
          checkStackEscape(rhsProv, "caller via 'return'", 0, true, line, col, ctx);
        }
        break;
      }

      case "func": {
        const prevFn = ctx.currentFunction;
        ctx.currentFunction = s.name;
        ctx.scopeDepth++;
        ctx.scopes.push(new Map());
        ctx.ptrProvs.push(new Map());
        for (const p of s.params) {
          const isPtr = Boolean(p.isPointer || p.type.includes("*"));
          ctx.scopes[ctx.scopes.length - 1]?.set(p.name, {
            rawType: p.type,
            isPointer: isPtr,
            isArray: false,
            isStatic: false,
            scopeDepth: ctx.scopeDepth,
            isGlobal: false,
            isParam: true,
          });
          if (isPtr) {
            ctx.ptrProvs[ctx.ptrProvs.length - 1]?.set(p.name, {
              objectId: `param:${p.name}`,
              kind: "param",
              scopeDepth: ctx.scopeDepth,
            });
          }
        }
        analyzeStmtList(s.body, ctx);
        ctx.scopes.pop();
        ctx.ptrProvs.pop();
        ctx.scopeDepth--;
        ctx.currentFunction = prevFn;
        break;
      }

      case "break":
      case "continue":
        break;
    }

    if (!isTopLevel && !terminated && stmtAlwaysTerminates(s)) {
      terminated = true;
      terminatorStmt = s;
    }
  }

  if (firstDead && lastDead) {
    const deadSpan = spanForStmtRange(firstDead, lastDead, ctx.spanInfo);
    const termSpan = terminatorStmt ? spanForStmtRange(terminatorStmt, terminatorStmt, ctx.spanInfo) : undefined;
    ctx.diagnostics.push({
      code: "MISRA_2_1_UNREACHABLE_CODE",
      rule: "2.1",
      severity: "warning",
      message: "Unreachable statement after unconditional control transfer (MISRA C Rule 2.1).",
      ...deadSpan,
      tags: ["unnecessary"],
      ...(termSpan
        ? {
            relatedInformation: [
              {
                message: "Control flow terminated here.",
                ...termSpan,
              },
            ],
          }
        : {}),
      functionName: ctx.currentFunction,
    });
  }
}

// =============================================================================
// Public Entry Point
// =============================================================================

/**
 * Verifies a C source string against MISRA C semantic rules:
 *   - Rule 17.2 (Recursion via `computeCallGraphSccs`)
 *   - Worst-Case Stack Usage (`computeWorstCaseStackUsage` / `MISRA_WCSU_BUDGET_EXCEEDED`)
 *   - Rules 13.2, 13.5, 13.6 (Evaluation order & side effects)
 *   - Rules 14.1, 14.2, 14.3, 2.1 (Loop counters, well-formed `for`, invariant conditions, unreachable code)
 *   - Rules 18.2, 18.3, 18.6 (Pointer subtraction/comparison across distinct objects & stack escape)
 */
export function verifyMisraSemanticRules(source: string, options: MisraSemanticOptions = {}): MisraSemanticReport {
  const { stmts, enumNames } = parseCMisraSource(source);
  const diagnostics: MisraSemanticDiagnostic[] = [];

  // 1. Call-graph SCCs, Rule 17.2 recursion, and WCSU
  const { sccs, recursiveFunctions, wcsu, funcMap, calleesMap } = analyzeCallGraphAndWcsu(stmts, enumNames, options);

  for (const scc of sccs) {
    if (scc.length > 1) {
      for (const fnName of scc) {
        const fn = funcMap.get(fnName);
        diagnostics.push({
          code: "MISRA_17_2_RECURSION",
          rule: "17.2",
          severity: "error",
          message: `Function '${fnName}' participates in mutual recursion cycle [${scc.join(" -> ")}] (MISRA C Rule 17.2).`,
          line: fn?.line ?? 1,
          col: fn?.col ?? 1,
          functionName: fnName,
        });
      }
    } else if (scc.length === 1) {
      const fnName = scc[0];
      if (fnName !== undefined && calleesMap.get(fnName)?.includes(fnName)) {
        const fn = funcMap.get(fnName);
        diagnostics.push({
          code: "MISRA_17_2_RECURSION",
          rule: "17.2",
          severity: "error",
          message: `Function '${fnName}' exhibits direct recursion (MISRA C Rule 17.2).`,
          line: fn?.line ?? 1,
          col: fn?.col ?? 1,
          functionName: fnName,
        });
      }
    }
  }

  if (wcsu.budgetExceeded && wcsu.budgetBytes !== undefined) {
    const rootName = wcsu.criticalPath[0];
    const rootFn = rootName ? funcMap.get(rootName) : undefined;
    const maxLabel = Number.isFinite(wcsu.maxStackBytes) ? `${wcsu.maxStackBytes} bytes` : "unbounded (recursive)";
    diagnostics.push({
      code: "MISRA_WCSU_BUDGET_EXCEEDED",
      rule: "WCSU",
      severity: "error",
      message: `Worst-case stack usage ${maxLabel} along call chain [${wcsu.criticalPath.join(" -> ")}] exceeds budget of ${wcsu.budgetBytes} bytes.`,
      line: rootFn?.line ?? 1,
      col: rootFn?.col ?? 1,
      functionName: rootName,
    });
  }

  // 2. Collect global declarations for purity & escape checks
  const globalNames = new Set<string>();
  for (const s of stmts) {
    if (s.kind === "decl") globalNames.add(s.name);
  }
  const pureFunctions = computePureFunctionSet(funcMap, calleesMap, globalNames);

  // 3. Token-level checks for Rules 13.2, 13.5, 13.6
  runTokenSideEffectChecks(source, pureFunctions, diagnostics);

  // 4. AST semantic checks for Rules 14.1, 14.2, 14.3, 2.1, 18.2, 18.3, 18.6
  const ctx: SemanticContext = {
    scopes: [new Map()],
    ptrProvs: [new Map()],
    enumNames,
    diagnostics,
    spanInfo: buildSourceSpanInfo(source),
    currentFunction: undefined,
    scopeDepth: 0,
    heapCounter: 0,
  };
  analyzeStmtList(stmts, ctx, true);

  const compliant = diagnostics.every((d) => d.severity !== "error") && diagnostics.length === 0;
  return {
    compliant,
    diagnostics,
    sccs,
    recursiveFunctions,
    wcsu,
  };
}
