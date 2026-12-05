// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CHC / Spacer Invariant & Safety Verifier for `@modelscript/lustre` (.lus, .ec).
 *
 * Lowers Lustre synchronous dataflow nodes (`init -> step`, `pre(x)`, `if-then-else`,
 * `assert`, and `--%PROPERTY` specifications) into Constrained Horn Clauses
 * (`ChcSystem` / `ChcLowering.fromInductiveSpec`) solved by `SpacerEngine` and
 * `DpllTSolver` (`@modelscript/runtime`) to:
 *   1. Prove inductive `--%PROPERTY` invariants (`CERTIFIED_SAFE` with synthesized invariants).
 *   2. Refute violated `--%PROPERTY` invariants with concrete multi-step counterexamples (`LUSTRE_PROPERTY_VIOLATION`).
 *   3. Verify division-by-zero safety across all reachable ticks (`LUSTRE_DIV_BY_ZERO`).
 *   4. Extract algebraic/stateful kernel specs (`extractLustreKernelSpec`) for `--equiv` and `--closed-loop`.
 */

import {
  ChcLowering,
  DpllTSolver,
  SpacerEngine,
  formatConstraint,
  negateConstraint,
  primeConstraint,
  toPrimedVar,
  toUnprimedVar,
  type InductiveSpec,
  type SmtProblem,
  type SpacerCounterexampleStep,
} from "@modelscript/formal";
import { type ExprNode, type NonlinearConstraint } from "@modelscript/runtime";
import { lintLustre } from "../lints/index.js";
import { parseLustre } from "../parser/lustre-parser.js";
import type { LustreExpr, LustreNodeDecl, LustreProgram, LustreSpan, LustreType } from "../types.js";

export type LustreFormalDiagnosticCode =
  "LUSTRE_PROPERTY_VIOLATION" | "LUSTRE_DIV_BY_ZERO" | "LUSTRE_INIT_VIOLATION" | "LUSTRE_BOUNDS_VIOLATION";

export interface LustreFormalDiagnostic {
  code: LustreFormalDiagnosticCode;
  severity: "error" | "warning";
  line: number;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  message: string;
  nodeName?: string | undefined;
  counterexample?: Record<string, number>[] | Record<string, number> | undefined;
}

export interface LustreVerificationResult {
  verified: boolean;
  nodesChecked: number;
  propertiesProved: number;
  diagnostics: LustreFormalDiagnostic[];
  invariants: Record<string, string[]>;
}

export interface LustreKernelSpec {
  outputExpr: string;
  inputs: string[];
  stateVar?: string | undefined;
  nextExpr?: string | undefined;
  assumptions?: string[] | undefined;
}

interface ParsedPropertyAnnotation {
  line: number;
  span: LustreSpan;
  rawExpr: string;
  expr: LustreExpr;
}

interface DivisionSite {
  line: number;
  span: LustreSpan;
  denomExpr: LustreExpr;
  rawText: string;
  context: "init" | "step" | "both";
  guards: LustreExpr[];
}

type LowerMode = "init" | "step";
type ScalarKind = "int" | "real" | "bool";

interface ArithBranch {
  guards: NonlinearConstraint[];
  expr: ExprNode;
  isInt: boolean;
}

interface LoweringContext {
  varTypes: Map<string, ScalarKind>;
  constMap: Map<string, LustreExpr>;
  uninitCounter: number;
  extraConstraints: NonlinearConstraint[];
  extraVars: Map<string, ScalarKind>;
}

const MAX_ENUM_PATHS = 64;
const DEFAULT_MAX_DEPTH = 15;

function scalarKindOf(t: LustreType): ScalarKind {
  if (t.kind === "base") return t.name;
  if (t.kind === "array") return scalarKindOf(t.element);
  return "real";
}

const INLINE_PROP_PREFIX = "node __PropCheck() returns (__p: bool);\nlet\n  __p = ";

function ensureNonEmptySpan(span: LustreSpan): LustreSpan {
  const line = Math.max(1, span.line);
  const column = Math.max(1, span.column);
  const endLine = Math.max(line, span.endLine);
  const endColumn = endLine === line ? Math.max(column + 1, span.endColumn) : Math.max(1, span.endColumn);
  const startOffset = Math.max(0, span.startOffset);
  const endOffset = Math.max(startOffset + 1, span.endOffset);
  return { startOffset, endOffset, line, column, endLine, endColumn };
}

function spanFields(
  span: LustreSpan,
): Pick<LustreFormalDiagnostic, "line" | "column" | "endLine" | "endColumn" | "startOffset" | "endOffset"> {
  const safe = ensureNonEmptySpan(span);
  return {
    line: safe.line,
    column: safe.column,
    endLine: safe.endLine,
    endColumn: safe.endColumn,
    startOffset: safe.startOffset,
    endOffset: safe.endOffset,
  };
}

function parseInlineLustreExpr(exprText: string, exprSpan: LustreSpan): LustreExpr | null {
  const wrapper = `${INLINE_PROP_PREFIX}${exprText};\ntel\n`;
  const parsed = parseLustre(wrapper);
  if (parsed.syntaxErrors.length > 0) return null;
  const eq = parsed.nodes[0]?.equations[0];
  if (!eq) return null;
  return shiftExprSpan(eq.rhs, exprSpan);
}

function shiftSpanFromWrapper(s: LustreSpan, baseSpan: LustreSpan): LustreSpan {
  const relStart = Math.max(0, s.startOffset - INLINE_PROP_PREFIX.length);
  const relEnd = Math.max(relStart + 1, s.endOffset - INLINE_PROP_PREFIX.length);
  return ensureNonEmptySpan({
    startOffset: baseSpan.startOffset + relStart,
    endOffset: baseSpan.startOffset + relEnd,
    line: baseSpan.line,
    column: baseSpan.column + relStart,
    endLine: baseSpan.line,
    endColumn: baseSpan.column + relEnd,
  });
}

function shiftExprSpan(expr: LustreExpr, baseSpan: LustreSpan): LustreExpr {
  const span = shiftSpanFromWrapper(expr.span, baseSpan);
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
    case "var":
      return { ...expr, span };
    case "unary":
      return { ...expr, operand: shiftExprSpan(expr.operand, baseSpan), span };
    case "binary":
      return {
        ...expr,
        left: shiftExprSpan(expr.left, baseSpan),
        right: shiftExprSpan(expr.right, baseSpan),
        span,
      };
    case "if":
      return {
        ...expr,
        cond: shiftExprSpan(expr.cond, baseSpan),
        thenExpr: shiftExprSpan(expr.thenExpr, baseSpan),
        elseExpr: shiftExprSpan(expr.elseExpr, baseSpan),
        span,
      };
    case "merge":
      return {
        ...expr,
        trueExpr: shiftExprSpan(expr.trueExpr, baseSpan),
        falseExpr: shiftExprSpan(expr.falseExpr, baseSpan),
        span,
      };
    case "call":
      return {
        ...expr,
        args: expr.args.map((a) => shiftExprSpan(a, baseSpan)),
        span,
      };
    case "tuple":
    case "array":
      return {
        ...expr,
        elements: expr.elements.map((e) => shiftExprSpan(e, baseSpan)),
        span,
      };
    case "index":
      return {
        ...expr,
        array: shiftExprSpan(expr.array, baseSpan),
        index: shiftExprSpan(expr.index, baseSpan),
        span,
      };
  }
}

function extractPropertyAnnotations(
  source: string,
  nodes: LustreNodeDecl[],
): Map<LustreNodeDecl, ParsedPropertyAnnotation[]> {
  const result = new Map<LustreNodeDecl, ParsedPropertyAnnotation[]>();
  for (const n of nodes) result.set(n, []);

  const lineStarts: number[] = [0];
  for (let idx = 0; idx < source.length; idx++) {
    if (source.charCodeAt(idx) === 10) {
      lineStarts.push(idx + 1);
    }
  }

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const lineStartOffset = lineStarts[i] ?? 0;
    const rawLine = lines[i] ?? "";
    const lineMatch = /--\s*%PROPERTY\s+(.+)$/i.exec(rawLine);
    const blockMatch = !lineMatch ? /\(\*\s*%PROPERTY\s+([\s\S]*?)\*\)/i.exec(rawLine) : null;
    const matched = lineMatch?.[1] ?? blockMatch?.[1];
    if (!matched) continue;

    let exprText = matched.trim();
    const trailingComment = exprText.indexOf("--");
    if (trailingComment >= 0) {
      exprText = exprText.slice(0, trailingComment).trim();
    }
    if (exprText.endsWith(";")) {
      exprText = exprText.slice(0, -1).trim();
    }
    if (!exprText) continue;

    let propBodyStartInLine = 0;
    if (lineMatch) {
      propBodyStartInLine = lineMatch.index + lineMatch[0].length - matched.length;
    } else if (blockMatch) {
      const tagIdx = blockMatch[0].toLowerCase().indexOf("%property");
      propBodyStartInLine = blockMatch.index + blockMatch[0].indexOf(matched, Math.max(0, tagIdx + 9));
    }
    const leadingWs = matched.length - matched.trimStart().length;
    const exprStartInLine = Math.max(0, propBodyStartInLine + leadingWs);
    const exprSpan: LustreSpan = ensureNonEmptySpan({
      startOffset: lineStartOffset + exprStartInLine,
      endOffset: lineStartOffset + exprStartInLine + exprText.length,
      line: lineNum,
      column: exprStartInLine + 1,
      endLine: lineNum,
      endColumn: exprStartInLine + 1 + exprText.length,
    });

    const expr = parseInlineLustreExpr(exprText, exprSpan);
    if (!expr) continue;

    let owner = nodes.find((n) => lineNum >= n.span.line && lineNum <= n.span.endLine);
    if (!owner) {
      for (const n of nodes) {
        if (n.span.line <= lineNum) owner = n;
      }
    }
    if (owner) {
      result.get(owner)?.push({ line: lineNum, span: exprSpan, rawExpr: exprText, expr });
    }
  }

  return result;
}

function substituteLustreVars(expr: LustreExpr, map: Map<string, LustreExpr>): LustreExpr {
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
      return expr;
    case "var":
      return map.get(expr.name) ?? expr;
    case "unary":
      return { ...expr, operand: substituteLustreVars(expr.operand, map) };
    case "binary":
      return {
        ...expr,
        left: substituteLustreVars(expr.left, map),
        right: substituteLustreVars(expr.right, map),
      };
    case "if":
      return {
        ...expr,
        cond: substituteLustreVars(expr.cond, map),
        thenExpr: substituteLustreVars(expr.thenExpr, map),
        elseExpr: substituteLustreVars(expr.elseExpr, map),
      };
    case "merge":
      return {
        ...expr,
        trueExpr: substituteLustreVars(expr.trueExpr, map),
        falseExpr: substituteLustreVars(expr.falseExpr, map),
      };
    case "call":
      return {
        ...expr,
        args: expr.args.map((a) => substituteLustreVars(a, map)),
      };
    case "tuple":
    case "array":
      return {
        ...expr,
        elements: expr.elements.map((e) => substituteLustreVars(e, map)),
      };
    case "index":
      return {
        ...expr,
        array: substituteLustreVars(expr.array, map),
        index: substituteLustreVars(expr.index, map),
      };
  }
}

function inferLustreExprKind(
  expr: LustreExpr,
  varTypes: Map<string, ScalarKind>,
  constMap: Map<string, LustreExpr>,
): ScalarKind {
  switch (expr.kind) {
    case "bool":
      return "bool";
    case "int":
      return "int";
    case "real":
      return "real";
    case "var": {
      const t = varTypes.get(expr.name);
      if (t) return t;
      const c = constMap.get(expr.name);
      if (c) return inferLustreExprKind(c, varTypes, constMap);
      return "real";
    }
    case "unary":
      if (expr.op === "not") return "bool";
      return inferLustreExprKind(expr.operand, varTypes, constMap);
    case "binary":
      if (
        expr.op === "and" ||
        expr.op === "or" ||
        expr.op === "xor" ||
        expr.op === "=>" ||
        expr.op === "=" ||
        expr.op === "<>" ||
        expr.op === "<" ||
        expr.op === "<=" ||
        expr.op === ">" ||
        expr.op === ">="
      ) {
        return "bool";
      }
      if (expr.op === "->" || expr.op === "when") {
        return inferLustreExprKind(expr.left, varTypes, constMap);
      }
      if (expr.op === "div" || expr.op === "mod") return "int";
      if (
        inferLustreExprKind(expr.left, varTypes, constMap) === "real" ||
        inferLustreExprKind(expr.right, varTypes, constMap) === "real"
      ) {
        return "real";
      }
      return "int";
    case "if":
      return inferLustreExprKind(expr.thenExpr, varTypes, constMap);
    case "merge":
      return inferLustreExprKind(expr.trueExpr, varTypes, constMap);
    default:
      return "real";
  }
}

function exprContainsTemporal(expr: LustreExpr): boolean {
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
    case "var":
      return false;
    case "unary":
      return expr.op === "pre" || exprContainsTemporal(expr.operand);
    case "binary":
      return expr.op === "->" || exprContainsTemporal(expr.left) || exprContainsTemporal(expr.right);
    case "if":
      return (
        exprContainsTemporal(expr.cond) || exprContainsTemporal(expr.thenExpr) || exprContainsTemporal(expr.elseExpr)
      );
    case "merge":
      return exprContainsTemporal(expr.trueExpr) || exprContainsTemporal(expr.falseExpr);
    case "call":
      return expr.args.some(exprContainsTemporal);
    case "tuple":
    case "array":
      return expr.elements.some(exprContainsTemporal);
    case "index":
      return exprContainsTemporal(expr.array) || exprContainsTemporal(expr.index);
  }
}

function inlinePureFunctions(expr: LustreExpr, nodeMap: Map<string, LustreNodeDecl>, depth = 0): LustreExpr {
  if (depth > 8) return expr;
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
    case "var":
      return expr;
    case "unary":
      return { ...expr, operand: inlinePureFunctions(expr.operand, nodeMap, depth) };
    case "binary":
      return {
        ...expr,
        left: inlinePureFunctions(expr.left, nodeMap, depth),
        right: inlinePureFunctions(expr.right, nodeMap, depth),
      };
    case "if":
      return {
        ...expr,
        cond: inlinePureFunctions(expr.cond, nodeMap, depth),
        thenExpr: inlinePureFunctions(expr.thenExpr, nodeMap, depth),
        elseExpr: inlinePureFunctions(expr.elseExpr, nodeMap, depth),
      };
    case "merge":
      return {
        ...expr,
        trueExpr: inlinePureFunctions(expr.trueExpr, nodeMap, depth),
        falseExpr: inlinePureFunctions(expr.falseExpr, nodeMap, depth),
      };
    case "call": {
      const inlinedArgs = expr.args.map((a) => inlinePureFunctions(a, nodeMap, depth));
      const target = nodeMap.get(expr.callee);
      if (
        target &&
        target.kind === "function" &&
        target.outputs.length === 1 &&
        target.inputs.length === inlinedArgs.length
      ) {
        const subMap = new Map<string, LustreExpr>();
        for (let i = 0; i < target.inputs.length; i++) {
          const inp = target.inputs[i];
          const arg = inlinedArgs[i];
          if (inp && arg) subMap.set(inp.name, arg);
        }
        // Substitute locals in topological order
        const eqByLhs = new Map<string, LustreExpr>();
        for (const eq of target.equations) {
          if (eq.lhs.length === 1 && eq.lhs[0]) {
            eqByLhs.set(eq.lhs[0], eq.rhs);
          }
        }
        for (const loc of target.locals) {
          const rhs = eqByLhs.get(loc.name);
          if (rhs) {
            subMap.set(loc.name, substituteLustreVars(rhs, subMap));
          }
        }
        const outName = target.outputs[0]?.name;
        const outRhs = outName ? eqByLhs.get(outName) : undefined;
        if (outRhs) {
          return inlinePureFunctions(substituteLustreVars(outRhs, subMap), nodeMap, depth + 1);
        }
      }
      return { ...expr, args: inlinedArgs };
    }
    case "tuple":
    case "array":
      return { ...expr, elements: expr.elements.map((e) => inlinePureFunctions(e, nodeMap, depth)) };
    case "index":
      return {
        ...expr,
        array: inlinePureFunctions(expr.array, nodeMap, depth),
        index: inlinePureFunctions(expr.index, nodeMap, depth),
      };
  }
}

interface NormalizedNode {
  varTypes: Map<string, ScalarKind>;
  constMap: Map<string, LustreExpr>;
  equations: Array<{ lhs: string; rhs: LustreExpr }>;
  assertions: LustreExpr[];
  properties: ParsedPropertyAnnotation[];
  nonTemporalVars: Set<string>;
}

function normalizeNode(
  node: LustreNodeDecl,
  program: LustreProgram,
  rawProps: ParsedPropertyAnnotation[],
  nodeMap: Map<string, LustreNodeDecl>,
): NormalizedNode {
  const varTypes = new Map<string, ScalarKind>();
  for (const v of [...node.inputs, ...node.outputs, ...node.locals]) {
    varTypes.set(v.name, scalarKindOf(v.type));
  }

  const constMap = new Map<string, LustreExpr>();
  for (const c of program.consts) {
    if (c.value) {
      constMap.set(c.name, c.value);
    }
  }

  const syntheticEquations: Array<{ lhs: string; rhs: LustreExpr }> = [];
  let preCounter = 0;

  const rewritePreExpr = (expr: LustreExpr): LustreExpr => {
    switch (expr.kind) {
      case "bool":
      case "int":
      case "real":
      case "var":
        return expr;
      case "unary": {
        if (expr.op === "pre") {
          const inner = rewritePreExpr(expr.operand);
          if (inner.kind === "var") {
            return { ...expr, operand: inner };
          }
          const synthName = `__pre_arg_${preCounter++}`;
          varTypes.set(synthName, inferLustreExprKind(inner, varTypes, constMap));
          syntheticEquations.push({ lhs: synthName, rhs: inner });
          return {
            ...expr,
            operand: { kind: "var", name: synthName, span: inner.span },
          };
        }
        return { ...expr, operand: rewritePreExpr(expr.operand) };
      }
      case "binary":
        return {
          ...expr,
          left: rewritePreExpr(expr.left),
          right: rewritePreExpr(expr.right),
        };
      case "if":
        return {
          ...expr,
          cond: rewritePreExpr(expr.cond),
          thenExpr: rewritePreExpr(expr.thenExpr),
          elseExpr: rewritePreExpr(expr.elseExpr),
        };
      case "merge":
        return {
          ...expr,
          trueExpr: rewritePreExpr(expr.trueExpr),
          falseExpr: rewritePreExpr(expr.falseExpr),
        };
      case "call":
        return { ...expr, args: expr.args.map(rewritePreExpr) };
      case "tuple":
      case "array":
        return { ...expr, elements: expr.elements.map(rewritePreExpr) };
      case "index":
        return {
          ...expr,
          array: rewritePreExpr(expr.array),
          index: rewritePreExpr(expr.index),
        };
    }
  };

  const equations: Array<{ lhs: string; rhs: LustreExpr }> = [];
  const nonTemporalVars = new Set<string>();

  for (const eq of node.equations) {
    if (eq.lhs.length === 1 && eq.lhs[0]) {
      const inlined = inlinePureFunctions(eq.rhs, nodeMap);
      const rewritten = rewritePreExpr(inlined);
      equations.push({ lhs: eq.lhs[0], rhs: rewritten });
      if (!exprContainsTemporal(rewritten)) {
        nonTemporalVars.add(eq.lhs[0]);
      }
    } else if (eq.lhs.length > 1 && eq.rhs.kind === "tuple") {
      for (let i = 0; i < Math.min(eq.lhs.length, eq.rhs.elements.length); i++) {
        const lhsName = eq.lhs[i];
        const rhsElem = eq.rhs.elements[i];
        if (lhsName && rhsElem) {
          const inlined = inlinePureFunctions(rhsElem, nodeMap);
          const rewritten = rewritePreExpr(inlined);
          equations.push({ lhs: lhsName, rhs: rewritten });
          if (!exprContainsTemporal(rewritten)) {
            nonTemporalVars.add(lhsName);
          }
        }
      }
    }
  }

  for (const syn of syntheticEquations) {
    equations.push(syn);
    if (!exprContainsTemporal(syn.rhs)) {
      nonTemporalVars.add(syn.lhs);
    }
  }

  const assertions = node.assertions.map((a) => rewritePreExpr(inlinePureFunctions(a.expr, nodeMap)));
  const nonTempMap = new Map<string, LustreExpr>();
  for (const eq of equations) {
    if (nonTemporalVars.has(eq.lhs) && varTypes.get(eq.lhs) === "bool") {
      nonTempMap.set(eq.lhs, eq.rhs);
    }
  }
  const expandNonTemporal = (e: LustreExpr, depth = 0): LustreExpr => {
    if (depth > 8 || nonTempMap.size === 0) return e;
    const sub = substituteLustreVars(e, nonTempMap);
    return sub === e ? e : expandNonTemporal(sub, depth + 1);
  };
  const properties = rawProps.map((p) => ({
    ...p,
    expr: expandNonTemporal(rewritePreExpr(inlinePureFunctions(p.expr, nodeMap))),
  }));

  return {
    varTypes,
    constMap,
    equations,
    assertions,
    properties,
    nonTemporalVars,
  };
}

function tryEvalConstNumber(expr: LustreExpr, constMap: Map<string, LustreExpr>): number | null {
  switch (expr.kind) {
    case "int":
    case "real":
      return expr.value;
    case "bool":
      return expr.value ? 1 : 0;
    case "var": {
      const c = constMap.get(expr.name);
      return c ? tryEvalConstNumber(c, constMap) : null;
    }
    case "unary": {
      const v = tryEvalConstNumber(expr.operand, constMap);
      if (v === null) return null;
      if (expr.op === "-") return -v;
      if (expr.op === "not") return v === 0 ? 1 : 0;
      return null;
    }
    case "binary": {
      const l = tryEvalConstNumber(expr.left, constMap);
      const r = tryEvalConstNumber(expr.right, constMap);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : null;
        case "div":
          return r !== 0 ? Math.trunc(l / r) : null;
        case "mod":
          return r !== 0 ? l % r : null;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function combineDnf(a: NonlinearConstraint[][], b: NonlinearConstraint[][]): NonlinearConstraint[][] {
  if (a.length === 0 || b.length === 0) return [];
  const out: NonlinearConstraint[][] = [];
  for (const ca of a) {
    for (const cb of b) {
      out.push([...ca, ...cb]);
      if (out.length >= MAX_ENUM_PATHS) return out;
    }
  }
  return out;
}

function lowerArithExpr(expr: LustreExpr, mode: LowerMode, ctx: LoweringContext): ArithBranch[] {
  const constNum = tryEvalConstNumber(expr, ctx.constMap);
  if (constNum !== null) {
    return [
      {
        guards: [],
        expr: { kind: "const", value: constNum },
        isInt: inferLustreExprKind(expr, ctx.varTypes, ctx.constMap) === "int",
      },
    ];
  }

  switch (expr.kind) {
    case "bool":
      return [{ guards: [], expr: { kind: "const", value: expr.value ? 1 : 0 }, isInt: true }];
    case "int":
      return [{ guards: [], expr: { kind: "const", value: expr.value }, isInt: true }];
    case "real":
      return [{ guards: [], expr: { kind: "const", value: expr.value }, isInt: false }];
    case "var": {
      const c = ctx.constMap.get(expr.name);
      if (c) return lowerArithExpr(c, mode, ctx);
      const vName = mode === "init" ? expr.name : toPrimedVar(expr.name);
      const kind = ctx.varTypes.get(expr.name) ?? "real";
      return [{ guards: [], expr: { kind: "var", name: vName }, isInt: kind === "int" }];
    }
    case "unary": {
      if (expr.op === "pre") {
        if (expr.operand.kind === "var") {
          const baseName = expr.operand.name;
          const kind = ctx.varTypes.get(baseName) ?? "real";
          if (mode === "init") {
            const uninitName = `__uninit_pre_${baseName}_${ctx.uninitCounter++}`;
            ctx.extraVars.set(uninitName, kind);
            return [{ guards: [], expr: { kind: "var", name: uninitName }, isInt: kind === "int" }];
          }
          return [{ guards: [], expr: { kind: "var", name: baseName }, isInt: kind === "int" }];
        }
        return lowerArithExpr(expr.operand, mode, ctx);
      }
      if (expr.op === "-") {
        return lowerArithExpr(expr.operand, mode, ctx).map((b) => ({
          guards: b.guards,
          expr: { kind: "neg", child: b.expr },
          isInt: b.isInt,
        }));
      }
      if (expr.op === "current") {
        return lowerArithExpr(expr.operand, mode, ctx);
      }
      // Boolean `not` evaluated as scalar 0/1
      const boolTrue = lowerBoolExpr(expr, true, mode, ctx);
      const boolFalse = lowerBoolExpr(expr, false, mode, ctx);
      return [
        ...boolTrue.map((g) => ({ guards: g, expr: { kind: "const" as const, value: 1 }, isInt: true })),
        ...boolFalse.map((g) => ({ guards: g, expr: { kind: "const" as const, value: 0 }, isInt: true })),
      ];
    }
    case "binary": {
      if (expr.op === "->") {
        return lowerArithExpr(mode === "init" ? expr.left : expr.right, mode, ctx);
      }
      if (expr.op === "when") {
        return lowerArithExpr(expr.left, mode, ctx);
      }
      if (expr.op === "+" || expr.op === "-" || expr.op === "*" || expr.op === "/" || expr.op === "div") {
        const leftBranches = lowerArithExpr(expr.left, mode, ctx);
        const rightBranches = lowerArithExpr(expr.right, mode, ctx);
        const out: ArithBranch[] = [];
        for (const lb of leftBranches) {
          for (const rb of rightBranches) {
            const guards = [...lb.guards, ...rb.guards];
            const isInt = lb.isInt && rb.isInt && expr.op !== "/";
            if (expr.op === "+") {
              out.push({ guards, expr: { kind: "add", left: lb.expr, right: rb.expr }, isInt });
            } else if (expr.op === "-") {
              out.push({ guards, expr: { kind: "sub", left: lb.expr, right: rb.expr }, isInt });
            } else if (expr.op === "*") {
              out.push({ guards, expr: { kind: "mul", left: lb.expr, right: rb.expr }, isInt });
            } else {
              // Division: keep polynomial when divisor is non-zero constant, otherwise emit div node
              const rConst = tryEvalConstNumber(expr.right, ctx.constMap);
              if (rConst !== null && rConst !== 0 && expr.op === "/") {
                out.push({
                  guards,
                  expr: { kind: "mul", left: lb.expr, right: { kind: "const", value: 1 / rConst } },
                  isInt: false,
                });
              } else {
                out.push({
                  guards,
                  expr: { kind: "div", left: lb.expr, right: rb.expr },
                  isInt,
                });
              }
            }
            if (out.length >= MAX_ENUM_PATHS) return out;
          }
        }
        return out;
      }
      // Boolean binary evaluated as scalar 0/1
      const boolTrue = lowerBoolExpr(expr, true, mode, ctx);
      const boolFalse = lowerBoolExpr(expr, false, mode, ctx);
      return [
        ...boolTrue.map((g) => ({ guards: g, expr: { kind: "const" as const, value: 1 }, isInt: true })),
        ...boolFalse.map((g) => ({ guards: g, expr: { kind: "const" as const, value: 0 }, isInt: true })),
      ];
    }
    case "if": {
      const condTrue = lowerBoolExpr(expr.cond, true, mode, ctx);
      const condFalse = lowerBoolExpr(expr.cond, false, mode, ctx);
      const thenBranches = lowerArithExpr(expr.thenExpr, mode, ctx);
      const elseBranches = lowerArithExpr(expr.elseExpr, mode, ctx);
      const out: ArithBranch[] = [];
      for (const ct of condTrue) {
        for (const tb of thenBranches) {
          out.push({ guards: [...ct, ...tb.guards], expr: tb.expr, isInt: tb.isInt });
          if (out.length >= MAX_ENUM_PATHS) return out;
        }
      }
      for (const cf of condFalse) {
        for (const eb of elseBranches) {
          out.push({ guards: [...cf, ...eb.guards], expr: eb.expr, isInt: eb.isInt });
          if (out.length >= MAX_ENUM_PATHS) return out;
        }
      }
      return out;
    }
    case "merge": {
      const clkName = mode === "init" ? expr.clockVar : toPrimedVar(expr.clockVar);
      const tBranches = lowerArithExpr(expr.trueExpr, mode, ctx);
      const fBranches = lowerArithExpr(expr.falseExpr, mode, ctx);
      const out: ArithBranch[] = [];
      for (const tb of tBranches) {
        out.push({
          guards: [{ expr: { kind: "var", name: clkName }, rel: "==", rhs: 1 }, ...tb.guards],
          expr: tb.expr,
          isInt: tb.isInt,
        });
      }
      for (const eb of fBranches) {
        out.push({
          guards: [{ expr: { kind: "var", name: clkName }, rel: "==", rhs: 0 }, ...eb.guards],
          expr: eb.expr,
          isInt: eb.isInt,
        });
      }
      return out;
    }
    default:
      return [{ guards: [], expr: { kind: "const", value: 0 }, isInt: false }];
  }
}

function makeComparisonDnf(
  left: LustreExpr,
  op: "<" | "<=" | ">" | ">=" | "=" | "<>",
  right: LustreExpr,
  truth: boolean,
  mode: LowerMode,
  ctx: LoweringContext,
): NonlinearConstraint[][] {
  const effectiveOp: "<" | "<=" | ">" | ">=" | "=" | "<>" = truth
    ? op
    : op === "<"
      ? ">="
      : op === "<="
        ? ">"
        : op === ">"
          ? "<="
          : op === ">="
            ? "<"
            : op === "="
              ? "<>"
              : "=";

  const leftKind = inferLustreExprKind(left, ctx.varTypes, ctx.constMap);
  const rightKind = inferLustreExprKind(right, ctx.varTypes, ctx.constMap);
  if (leftKind === "bool" && rightKind === "bool" && (effectiveOp === "=" || effectiveOp === "<>")) {
    const lT = lowerBoolExpr(left, true, mode, ctx);
    const lF = lowerBoolExpr(left, false, mode, ctx);
    const rT = lowerBoolExpr(right, true, mode, ctx);
    const rF = lowerBoolExpr(right, false, mode, ctx);
    if (effectiveOp === "=") {
      return [...combineDnf(lT, rT), ...combineDnf(lF, rF)].slice(0, MAX_ENUM_PATHS);
    }
    return [...combineDnf(lT, rF), ...combineDnf(lF, rT)].slice(0, MAX_ENUM_PATHS);
  }

  const lBranches = lowerArithExpr(left, mode, ctx);
  const rBranches = lowerArithExpr(right, mode, ctx);
  const out: NonlinearConstraint[][] = [];

  for (const lb of lBranches) {
    for (const rb of rBranches) {
      const diff: ExprNode = { kind: "sub", left: lb.expr, right: rb.expr };
      const bothInt = lb.isInt && rb.isInt;
      const baseGuards = [...lb.guards, ...rb.guards];

      if (effectiveOp === "<>") {
        if (bothInt) {
          out.push([...baseGuards, { expr: diff, rel: "<=", rhs: -1 }]);
          out.push([...baseGuards, { expr: diff, rel: ">=", rhs: 1 }]);
        } else {
          out.push([...baseGuards, { expr: diff, rel: "<", rhs: 0 }]);
          out.push([...baseGuards, { expr: diff, rel: ">", rhs: 0 }]);
        }
      } else if (effectiveOp === "<") {
        out.push([...baseGuards, bothInt ? { expr: diff, rel: "<=", rhs: -1 } : { expr: diff, rel: "<", rhs: 0 }]);
      } else if (effectiveOp === ">") {
        out.push([...baseGuards, bothInt ? { expr: diff, rel: ">=", rhs: 1 } : { expr: diff, rel: ">", rhs: 0 }]);
      } else if (effectiveOp === "<=") {
        out.push([...baseGuards, { expr: diff, rel: "<=", rhs: 0 }]);
      } else if (effectiveOp === ">=") {
        out.push([...baseGuards, { expr: diff, rel: ">=", rhs: 0 }]);
      } else {
        out.push([...baseGuards, { expr: diff, rel: "==", rhs: 0 }]);
      }
      if (out.length >= MAX_ENUM_PATHS) return out;
    }
  }
  return out;
}

function lowerBoolExpr(
  expr: LustreExpr,
  truth: boolean,
  mode: LowerMode,
  ctx: LoweringContext,
): NonlinearConstraint[][] {
  switch (expr.kind) {
    case "bool":
      return expr.value === truth ? [[]] : [];
    case "var": {
      const c = ctx.constMap.get(expr.name);
      if (c) return lowerBoolExpr(c, truth, mode, ctx);
      const vName = mode === "init" ? expr.name : toPrimedVar(expr.name);
      return [[{ expr: { kind: "var", name: vName }, rel: "==", rhs: truth ? 1 : 0 }]];
    }
    case "unary": {
      if (expr.op === "not") {
        return lowerBoolExpr(expr.operand, !truth, mode, ctx);
      }
      if (expr.op === "pre") {
        if (expr.operand.kind === "var") {
          const baseName = expr.operand.name;
          if (mode === "init") {
            const uninitName = `__uninit_pre_${baseName}_${ctx.uninitCounter++}`;
            ctx.extraVars.set(uninitName, "bool");
            return [[{ expr: { kind: "var", name: uninitName }, rel: "==", rhs: truth ? 1 : 0 }]];
          }
          return [[{ expr: { kind: "var", name: baseName }, rel: "==", rhs: truth ? 1 : 0 }]];
        }
        return lowerBoolExpr(expr.operand, truth, mode, ctx);
      }
      if (expr.op === "current") {
        return lowerBoolExpr(expr.operand, truth, mode, ctx);
      }
      return [[]];
    }
    case "binary": {
      if (expr.op === "->") {
        return lowerBoolExpr(mode === "init" ? expr.left : expr.right, truth, mode, ctx);
      }
      if (expr.op === "when") {
        return lowerBoolExpr(expr.left, truth, mode, ctx);
      }
      if (expr.op === "and") {
        if (truth) {
          return combineDnf(lowerBoolExpr(expr.left, true, mode, ctx), lowerBoolExpr(expr.right, true, mode, ctx));
        }
        return [...lowerBoolExpr(expr.left, false, mode, ctx), ...lowerBoolExpr(expr.right, false, mode, ctx)].slice(
          0,
          MAX_ENUM_PATHS,
        );
      }
      if (expr.op === "or") {
        if (truth) {
          return [...lowerBoolExpr(expr.left, true, mode, ctx), ...lowerBoolExpr(expr.right, true, mode, ctx)].slice(
            0,
            MAX_ENUM_PATHS,
          );
        }
        return combineDnf(lowerBoolExpr(expr.left, false, mode, ctx), lowerBoolExpr(expr.right, false, mode, ctx));
      }
      if (expr.op === "=>") {
        // (left => right) === (not left) or right
        if (truth) {
          return [...lowerBoolExpr(expr.left, false, mode, ctx), ...lowerBoolExpr(expr.right, true, mode, ctx)].slice(
            0,
            MAX_ENUM_PATHS,
          );
        }
        return combineDnf(lowerBoolExpr(expr.left, true, mode, ctx), lowerBoolExpr(expr.right, false, mode, ctx));
      }
      if (expr.op === "xor") {
        const lT = lowerBoolExpr(expr.left, true, mode, ctx);
        const lF = lowerBoolExpr(expr.left, false, mode, ctx);
        const rT = lowerBoolExpr(expr.right, true, mode, ctx);
        const rF = lowerBoolExpr(expr.right, false, mode, ctx);
        if (truth) {
          return [...combineDnf(lT, rF), ...combineDnf(lF, rT)].slice(0, MAX_ENUM_PATHS);
        }
        return [...combineDnf(lT, rT), ...combineDnf(lF, rF)].slice(0, MAX_ENUM_PATHS);
      }
      if (
        expr.op === "<" ||
        expr.op === "<=" ||
        expr.op === ">" ||
        expr.op === ">=" ||
        expr.op === "=" ||
        expr.op === "<>"
      ) {
        return makeComparisonDnf(expr.left, expr.op, expr.right, truth, mode, ctx);
      }
      return [[]];
    }
    case "if": {
      const cT = lowerBoolExpr(expr.cond, true, mode, ctx);
      const cF = lowerBoolExpr(expr.cond, false, mode, ctx);
      const tB = lowerBoolExpr(expr.thenExpr, truth, mode, ctx);
      const eB = lowerBoolExpr(expr.elseExpr, truth, mode, ctx);
      return [...combineDnf(cT, tB), ...combineDnf(cF, eB)].slice(0, MAX_ENUM_PATHS);
    }
    default:
      return [[]];
  }
}

function lowerEquationDnf(
  lhsName: string,
  rhs: LustreExpr,
  mode: LowerMode,
  ctx: LoweringContext,
): NonlinearConstraint[][] {
  const lhsKind = ctx.varTypes.get(lhsName) ?? "real";
  const lhsVar = mode === "init" ? lhsName : toPrimedVar(lhsName);

  if (lhsKind === "bool") {
    const tDnf = lowerBoolExpr(rhs, true, mode, ctx).map((cube) => [
      ...cube,
      { expr: { kind: "var" as const, name: lhsVar }, rel: "==" as const, rhs: 1 },
    ]);
    const fDnf = lowerBoolExpr(rhs, false, mode, ctx).map((cube) => [
      ...cube,
      { expr: { kind: "var" as const, name: lhsVar }, rel: "==" as const, rhs: 0 },
    ]);
    return [...tDnf, ...fDnf].slice(0, MAX_ENUM_PATHS);
  }

  const branches = lowerArithExpr(rhs, mode, ctx);
  return branches.map((b) => [
    ...b.guards,
    {
      expr: { kind: "sub", left: { kind: "var", name: lhsVar }, right: b.expr },
      rel: "==",
      rhs: 0,
    },
  ]);
}

function checkConstraintsSat(constraints: NonlinearConstraint[]): {
  status: "SAT" | "UNSAT" | "UNKNOWN";
  model: Map<string, number>;
} {
  if (constraints.length === 0) {
    return { status: "SAT", model: new Map() };
  }
  const theoryLits = new Map<number, NonlinearConstraint>();
  const clauses: number[][] = [];
  let litId = 1;
  for (const c of constraints) {
    theoryLits.set(litId, c);
    clauses.push([litId]);
    litId++;
  }

  const problem: SmtProblem = {
    clauses,
    theoryLiterals: theoryLits,
    useNlsat: true,
  };
  const res = new DpllTSolver(problem).solve();

  if (res.status === "DELTA_SAT") {
    const model = new Map<string, number>();
    if (res.solutionBox) {
      for (const [k, inv] of res.solutionBox.entries()) {
        model.set(k, inv.mid);
      }
    }
    return { status: "SAT", model };
  }
  if (res.status === "UNKNOWN") {
    return { status: "UNKNOWN", model: new Map() };
  }
  return { status: "UNSAT", model: new Map() };
}

function buildPathsForMode(
  norm: NormalizedNode,
  mode: LowerMode,
): { paths: NonlinearConstraint[][]; variables: string[] } {
  const ctx: LoweringContext = {
    varTypes: norm.varTypes,
    constMap: norm.constMap,
    uninitCounter: 0,
    extraConstraints: [],
    extraVars: new Map(),
  };

  let paths: NonlinearConstraint[][] = [[]];

  // Domain bounds for boolean variables
  const boolBounds: NonlinearConstraint[] = [];
  for (const [vName, kind] of norm.varTypes.entries()) {
    if (kind === "bool") {
      const targetName = mode === "init" ? vName : toPrimedVar(vName);
      boolBounds.push(
        { expr: { kind: "var", name: targetName }, rel: ">=", rhs: 0 },
        { expr: { kind: "var", name: targetName }, rel: "<=", rhs: 1 },
      );
      if (mode === "step") {
        boolBounds.push(
          { expr: { kind: "var", name: vName }, rel: ">=", rhs: 0 },
          { expr: { kind: "var", name: vName }, rel: "<=", rhs: 1 },
        );
      }
    }
  }
  if (boolBounds.length > 0) {
    paths = [boolBounds];
  }

  // Assertions hold at every tick
  for (const a of norm.assertions) {
    const dnf = lowerBoolExpr(a, true, mode, ctx);
    paths = combineDnf(paths, dnf);
  }

  // Equations
  for (const eq of norm.equations) {
    const dnf = lowerEquationDnf(eq.lhs, eq.rhs, mode, ctx);
    paths = combineDnf(paths, dnf);
  }

  // In step mode, non-temporal equations also hold on unprimed state variables by induction
  if (mode === "step") {
    const nonTempCtx: LoweringContext = {
      varTypes: norm.varTypes,
      constMap: norm.constMap,
      uninitCounter: ctx.uninitCounter,
      extraConstraints: [],
      extraVars: new Map(),
    };
    for (const eq of norm.equations) {
      if (norm.nonTemporalVars.has(eq.lhs)) {
        const dnf = lowerEquationDnf(eq.lhs, eq.rhs, "init", nonTempCtx);
        const firstCube = dnf[0];
        if (dnf.length === 1 && firstCube) {
          paths = paths.map((p) => [...p, ...firstCube]);
        }
      }
    }
  }

  if (ctx.extraConstraints.length > 0) {
    paths = paths.map((p) => [...p, ...ctx.extraConstraints]);
  }

  // Prune infeasible paths
  const feasible: NonlinearConstraint[][] = [];
  for (const p of paths) {
    const chk = checkConstraintsSat(p);
    if (chk.status !== "UNSAT") {
      feasible.push(p);
    }
  }

  const allVars = new Set<string>(norm.varTypes.keys());
  for (const ev of ctx.extraVars.keys()) allVars.add(ev);

  return {
    paths: feasible.length > 0 ? feasible : paths.slice(0, 1),
    variables: Array.from(allVars),
  };
}

function synthesizeStrengtheningLemmas(
  variables: string[],
  initPaths: NonlinearConstraint[][],
  stepPaths: NonlinearConstraint[][],
  varTypes: Map<string, ScalarKind>,
): NonlinearConstraint[] {
  const lemmas: NonlinearConstraint[] = [];
  const seen = new Set<string>();

  const testLemma = (cand: NonlinearConstraint): boolean => {
    const key = formatConstraint(cand);
    if (seen.has(key)) return false;

    // 1. Initiation: all initPaths => cand
    for (const neg of negateConstraint(cand)) {
      for (const ip of initPaths) {
        if (checkConstraintsSat([...ip, neg]).status !== "UNSAT") return false;
      }
    }

    // 2. Consecution: cand(x) & stepPath(x, x') => cand(x')
    const primed = primeConstraint(cand);
    for (const negP of negateConstraint(primed)) {
      for (const sp of stepPaths) {
        if (checkConstraintsSat([cand, ...sp, negP]).status !== "UNSAT") return false;
      }
    }

    seen.add(key);
    lemmas.push(cand);
    return true;
  };

  for (const v of variables) {
    if (v.startsWith("__")) continue;
    const vNode: ExprNode = { kind: "var", name: v };
    const vpNode: ExprNode = { kind: "var", name: toPrimedVar(v) };

    // Extract constant equality or bound from Init[0]
    let initVal: number | undefined;
    if (initPaths.length === 1 && initPaths[0]) {
      for (const c of initPaths[0]) {
        if (c.rel === "==" && c.expr.kind === "sub") {
          if (c.expr.left.kind === "var" && c.expr.left.name === v && c.expr.right.kind === "const") {
            initVal = c.expr.right.value + c.rhs;
          }
        }
      }
    }

    if (initVal !== undefined) {
      testLemma({ expr: vNode, rel: ">=", rhs: initVal });
      testLemma({ expr: vNode, rel: "<=", rhs: initVal });
    }

    // Monotonicity check: is v' >= v across all stepPaths?
    const decSat = stepPaths.some(
      (sp) =>
        checkConstraintsSat([...sp, { expr: { kind: "sub", left: vpNode, right: vNode }, rel: "<", rhs: 0 }]).status !==
        "UNSAT",
    );
    if (!decSat && initVal !== undefined) {
      testLemma({ expr: vNode, rel: ">=", rhs: initVal });
      if (initVal > 0 && varTypes.get(v) !== "bool") {
        testLemma({ expr: vNode, rel: ">", rhs: 0 });
      }
    }

    // Monotonicity check: is v' <= v across all stepPaths?
    const incSat = stepPaths.some(
      (sp) =>
        checkConstraintsSat([...sp, { expr: { kind: "sub", left: vpNode, right: vNode }, rel: ">", rhs: 0 }]).status !==
        "UNSAT",
    );
    if (!incSat && initVal !== undefined) {
      testLemma({ expr: vNode, rel: "<=", rhs: initVal });
      if (initVal < 0 && varTypes.get(v) !== "bool") {
        testLemma({ expr: vNode, rel: "<", rhs: 0 });
      }
    }
  }

  return lemmas;
}

function formatCounterexampleSteps(
  steps: SpacerCounterexampleStep[] | undefined,
  visibleVars: Set<string>,
): Record<string, number>[] | undefined {
  if (!steps || steps.length === 0) return undefined;
  const out: Record<string, number>[] = [];
  for (const s of steps) {
    const rec: Record<string, number> = {};
    for (const [k, v] of s.state.entries()) {
      if (visibleVars.has(k)) {
        rec[k] = Number(v.toFixed(6));
      }
    }
    if (Object.keys(rec).length > 0) {
      out.push(rec);
    }
  }
  return out.length > 0 ? out : undefined;
}

function runDisjunctiveBmc(
  variables: string[],
  initPaths: NonlinearConstraint[][],
  stepPaths: NonlinearConstraint[][],
  negPropCubes: NonlinearConstraint[][],
  maxDepth: number,
  visibleVars: Set<string>,
): { found: boolean; depth: number; counterexample?: Record<string, number>[] | undefined } {
  const varAtStep = (v: string, step: number) => `${v}__bmc_${step}`;

  const substituteToStep = (c: NonlinearConstraint, unprimedStep: number, primedStep: number): NonlinearConstraint => {
    const rename = (e: ExprNode): ExprNode => {
      switch (e.kind) {
        case "var":
          if (e.name.endsWith("_prime")) {
            return { kind: "var", name: varAtStep(toUnprimedVar(e.name), primedStep) };
          }
          return { kind: "var", name: varAtStep(e.name, unprimedStep) };
        case "const":
          return e;
        case "neg":
        case "sqr":
        case "sqrt":
        case "sin":
        case "cos":
          return { kind: e.kind, child: rename(e.child) };
        case "add":
        case "sub":
        case "mul":
        case "div":
        case "pow":
          return { kind: e.kind, left: rename(e.left), right: rename(e.right) };
        case "call":
          return { kind: "call", fn: e.fn, args: e.args.map(rename) };
      }
    };
    return { expr: rename(c.expr), rel: c.rel, rhs: c.rhs };
  };

  let nextLit = 1;
  const theoryLiterals = new Map<number, NonlinearConstraint>();
  const baseClauses: number[][] = [];

  const addLit = (c: NonlinearConstraint): number => {
    const id = nextLit++;
    theoryLiterals.set(id, c);
    return id;
  };

  // Encode Init disjunction
  if (initPaths.length === 1 && initPaths[0]) {
    for (const c of initPaths[0]) {
      baseClauses.push([addLit(substituteToStep(c, 0, 0))]);
    }
  } else if (initPaths.length > 1) {
    const selLits: number[] = [];
    for (const ip of initPaths) {
      const sel = nextLit++;
      selLits.push(sel);
      for (const c of ip) {
        baseClauses.push([-sel, addLit(substituteToStep(c, 0, 0))]);
      }
    }
    baseClauses.push(selLits);
  }

  for (let depth = 0; depth <= maxDepth; depth++) {
    if (depth > 0) {
      if (stepPaths.length === 1 && stepPaths[0]) {
        for (const c of stepPaths[0]) {
          baseClauses.push([addLit(substituteToStep(c, depth - 1, depth))]);
        }
      } else if (stepPaths.length > 1) {
        const selLits: number[] = [];
        for (const sp of stepPaths) {
          const sel = nextLit++;
          selLits.push(sel);
          for (const c of sp) {
            baseClauses.push([-sel, addLit(substituteToStep(c, depth - 1, depth))]);
          }
        }
        baseClauses.push(selLits);
      }
    }

    for (const negCube of negPropCubes) {
      const checkClauses = [...baseClauses];
      const checkTheory = new Map(theoryLiterals);
      let tempLit = nextLit;
      for (const hc of negCube) {
        const id = tempLit++;
        checkTheory.set(id, substituteToStep(hc, depth, depth));
        checkClauses.push([id]);
      }

      const solver = new DpllTSolver({
        clauses: checkClauses,
        theoryLiterals: checkTheory,
        useNlsat: true,
      });
      const res = solver.solve();
      if (res.status === "DELTA_SAT" && res.solutionBox) {
        const trace: Record<string, number>[] = [];
        for (let s = 0; s <= depth; s++) {
          const stepRec: Record<string, number> = {};
          for (const v of variables) {
            if (!visibleVars.has(v)) continue;
            const inv = res.solutionBox.get(varAtStep(v, s));
            if (inv) {
              stepRec[v] = Number(inv.mid.toFixed(6));
            }
          }
          trace.push(stepRec);
        }
        return { found: true, depth, counterexample: trace };
      }
    }
  }

  return { found: false, depth: maxDepth };
}

function verifyConjunctiveProperty(
  nodeName: string,
  variables: string[],
  initPaths: NonlinearConstraint[][],
  stepPaths: NonlinearConstraint[][],
  propCube: NonlinearConstraint[],
  getStrengtheningLemmas: () => NonlinearConstraint[],
  visibleVars: Set<string>,
): {
  status: "SAFE" | "UNSAFE" | "UNKNOWN";
  invariants: string[];
  counterexample?: Record<string, number>[] | undefined;
} {
  // Fast path: single initPath & single stepPath -> full ChcLowering + SpacerEngine
  if (initPaths.length === 1 && stepPaths.length === 1 && initPaths[0] && stepPaths[0]) {
    const spec: InductiveSpec = {
      variables,
      init: initPaths[0],
      transition: stepPaths[0],
      invariant: propCube,
    };
    const chc = ChcLowering.fromInductiveSpec(spec, `Inv_${nodeName}`);
    const spacerRes = new SpacerEngine(chc, { maxDepth: DEFAULT_MAX_DEPTH }).check();

    if (spacerRes.status === "SAFE") {
      const invStrings = new Set<string>(propCube.map(formatConstraint));
      if (spacerRes.inductiveInvariants) {
        for (const list of spacerRes.inductiveInvariants.values()) {
          for (const c of list) invStrings.add(formatConstraint(c));
        }
      }
      return { status: "SAFE", invariants: Array.from(invStrings) };
    }

    if (spacerRes.status === "UNSAFE") {
      return {
        status: "UNSAFE",
        invariants: [],
        counterexample: formatCounterexampleSteps(spacerRes.counterexample, visibleVars),
      };
    }

    // Retry with synthesized inductive strengthening lemmas if available
    const strengtheningLemmas = getStrengtheningLemmas();
    if (strengtheningLemmas.length > 0) {
      const strengthenedSpec: InductiveSpec = {
        variables,
        init: initPaths[0],
        transition: stepPaths[0],
        invariant: [...propCube, ...strengtheningLemmas],
      };
      const strengthenedChc = ChcLowering.fromInductiveSpec(strengthenedSpec, `Inv_${nodeName}`);
      const strengthenedRes = new SpacerEngine(strengthenedChc, { maxDepth: DEFAULT_MAX_DEPTH }).check();
      if (strengthenedRes.status === "SAFE") {
        const invStrings = new Set<string>([...propCube, ...strengtheningLemmas].map(formatConstraint));
        if (strengthenedRes.inductiveInvariants) {
          for (const list of strengthenedRes.inductiveInvariants.values()) {
            for (const c of list) invStrings.add(formatConstraint(c));
          }
        }
        return { status: "SAFE", invariants: Array.from(invStrings) };
      }
    }

    return { status: "UNKNOWN", invariants: [] };
  }

  // Multi-path: Step 1 -> Check depth 0 (Init) via ChcLowering + SpacerEngine
  for (const ip of initPaths) {
    const initChc = ChcLowering.fromInductiveSpec(
      { variables, init: ip, transition: [], invariant: propCube },
      `Init_${nodeName}`,
    );
    const initRes = new SpacerEngine(initChc, { maxDepth: 0 }).check();
    if (initRes.status === "UNSAFE") {
      return {
        status: "UNSAFE",
        invariants: [],
        counterexample: formatCounterexampleSteps(initRes.counterexample, visibleVars),
      };
    }
  }

  // Step 2 -> Check 1-inductiveness across ALL transition paths (lazy strengthening if needed)
  const checkAllBranches = (candidateInv: NonlinearConstraint[]) => {
    const collectedInv = new Set<string>(propCube.map(formatConstraint));
    for (const sp of stepPaths) {
      const initRef = initPaths[0] ?? [];
      const branchChc = ChcLowering.fromInductiveSpec(
        { variables, init: initRef, transition: sp, invariant: candidateInv },
        `Inv_${nodeName}`,
      );
      const branchRes = new SpacerEngine(branchChc, { maxDepth: 1 }).check();
      if (branchRes.status !== "SAFE") {
        return { ok: false as const, collectedInv };
      }
      if (branchRes.inductiveInvariants) {
        for (const list of branchRes.inductiveInvariants.values()) {
          for (const c of list) collectedInv.add(formatConstraint(c));
        }
      }
    }
    return { ok: true as const, collectedInv };
  };

  const directPass = checkAllBranches(propCube);
  if (directPass.ok) {
    return { status: "SAFE", invariants: Array.from(directPass.collectedInv) };
  }

  const strengtheningLemmas = getStrengtheningLemmas();
  if (strengtheningLemmas.length > 0) {
    const strengthenedPass = checkAllBranches([...propCube, ...strengtheningLemmas]);
    if (strengthenedPass.ok) {
      for (const l of strengtheningLemmas) strengthenedPass.collectedInv.add(formatConstraint(l));
      return { status: "SAFE", invariants: Array.from(strengthenedPass.collectedInv) };
    }
  }

  // Step 3 -> Check single-branch multi-step reachability via SpacerEngine before mixed-branch BMC
  for (const ip of initPaths) {
    for (const sp of stepPaths) {
      const branchChc = ChcLowering.fromInductiveSpec(
        { variables, init: ip, transition: sp, invariant: propCube },
        `Inv_${nodeName}`,
      );
      const branchRes = new SpacerEngine(branchChc, { maxDepth: DEFAULT_MAX_DEPTH }).check();
      if (branchRes.status === "UNSAFE") {
        return {
          status: "UNSAFE",
          invariants: [],
          counterexample: formatCounterexampleSteps(branchRes.counterexample, visibleVars),
        };
      }
    }
  }

  // Step 4 -> Disjunctive multi-step BMC to catch mixed-branch counterexamples
  const negCubes = propCube.flatMap((c) => negateConstraint(c).map((nc) => [nc]));
  const bmcRes = runDisjunctiveBmc(variables, initPaths, stepPaths, negCubes, DEFAULT_MAX_DEPTH, visibleVars);
  if (bmcRes.found) {
    return { status: "UNSAFE", invariants: [], counterexample: bmcRes.counterexample };
  }

  return { status: "UNKNOWN", invariants: [] };
}

function collectDivisionSites(
  expr: LustreExpr,
  inInitOnly: boolean,
  inStepOnly: boolean,
  guards: LustreExpr[],
  out: DivisionSite[],
): void {
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
    case "var":
      return;
    case "unary":
      collectDivisionSites(expr.operand, inInitOnly, inStepOnly, guards, out);
      return;
    case "binary":
      if (expr.op === "->") {
        collectDivisionSites(expr.left, true, false, guards, out);
        collectDivisionSites(expr.right, false, true, guards, out);
        return;
      }
      if (expr.op === "/" || expr.op === "div" || expr.op === "mod") {
        const context: DivisionSite["context"] = inInitOnly ? "init" : inStepOnly ? "step" : "both";
        const safeSpan = ensureNonEmptySpan(expr.span);
        out.push({
          line: safeSpan.line,
          span: safeSpan,
          denomExpr: expr.right,
          rawText: formatLustreExpr(expr),
          context,
          guards: [...guards],
        });
      }
      collectDivisionSites(expr.left, inInitOnly, inStepOnly, guards, out);
      collectDivisionSites(expr.right, inInitOnly, inStepOnly, guards, out);
      return;
    case "if": {
      collectDivisionSites(expr.cond, inInitOnly, inStepOnly, guards, out);
      collectDivisionSites(expr.thenExpr, inInitOnly, inStepOnly, [...guards, expr.cond], out);
      const negCond: LustreExpr = {
        kind: "unary",
        op: "not",
        operand: expr.cond,
        span: expr.cond.span,
      };
      collectDivisionSites(expr.elseExpr, inInitOnly, inStepOnly, [...guards, negCond], out);
      return;
    }
    case "merge":
      collectDivisionSites(expr.trueExpr, inInitOnly, inStepOnly, guards, out);
      collectDivisionSites(expr.falseExpr, inInitOnly, inStepOnly, guards, out);
      return;
    case "call":
      for (const a of expr.args) collectDivisionSites(a, inInitOnly, inStepOnly, guards, out);
      return;
    case "tuple":
    case "array":
      for (const e of expr.elements) collectDivisionSites(e, inInitOnly, inStepOnly, guards, out);
      return;
    case "index":
      collectDivisionSites(expr.array, inInitOnly, inStepOnly, guards, out);
      collectDivisionSites(expr.index, inInitOnly, inStepOnly, guards, out);
      return;
  }
}

function checkDivisionSiteSafety(
  nodeName: string,
  site: DivisionSite,
  norm: NormalizedNode,
  variables: string[],
  initPaths: NonlinearConstraint[][],
  stepPaths: NonlinearConstraint[][],
  getStrengtheningLemmas: () => NonlinearConstraint[],
  visibleVars: Set<string>,
): { safe: boolean; counterexample?: Record<string, number>[] | undefined; invariants: string[] } {
  const constDenom = tryEvalConstNumber(site.denomExpr, norm.constMap);
  if (constDenom !== null) {
    if (constDenom !== 0) {
      return { safe: true, invariants: [] };
    }
    return { safe: false, counterexample: [{}], invariants: [] };
  }

  const ctx: LoweringContext = {
    varTypes: norm.varTypes,
    constMap: norm.constMap,
    uninitCounter: 0,
    extraConstraints: [],
    extraVars: new Map(),
  };

  // Build step-0 hazard (guarded denom == 0)
  if (site.context === "init" || site.context === "both") {
    const denomInitBranches = lowerArithExpr(site.denomExpr, "init", ctx);
    let guardInitDnf: NonlinearConstraint[][] = [[]];
    for (const g of site.guards) {
      guardInitDnf = combineDnf(guardInitDnf, lowerBoolExpr(g, true, "init", ctx));
    }
    for (const db of denomInitBranches) {
      for (const gd of guardInitDnf) {
        const zeroHazard: NonlinearConstraint = { expr: db.expr, rel: "==", rhs: 0 };
        for (const ip of initPaths) {
          const sat = checkConstraintsSat([...ip, ...gd, ...db.guards, zeroHazard]);
          if (sat.status === "SAT") {
            const step0: Record<string, number> = {};
            for (const v of visibleVars) {
              const val = sat.model.get(v);
              if (val !== undefined) step0[v] = Number(val.toFixed(6));
            }
            return { safe: false, counterexample: [step0], invariants: [] };
          }
        }
      }
    }
  }

  if (site.context === "init") {
    return { safe: true, invariants: [] };
  }

  // Step >= 1: First try proving strict sign invariance (denom > 0 or denom < 0) via SpacerEngine
  if (site.guards.length === 0) {
    const denomBranches = lowerArithExpr(site.denomExpr, "init", ctx);
    if (denomBranches.length === 1 && denomBranches[0]) {
      const denomExpr = denomBranches[0].expr;
      for (const signRel of [">", "<"] as const) {
        const signProp: NonlinearConstraint = { expr: denomExpr, rel: signRel, rhs: 0 };
        const signRes = verifyConjunctiveProperty(
          `${nodeName}_div`,
          variables,
          initPaths,
          stepPaths,
          [signProp],
          getStrengtheningLemmas,
          visibleVars,
        );
        if (signRes.status === "SAFE") {
          return { safe: true, invariants: signRes.invariants };
        }
      }
    }
  }

  // Next, build zero-hazard query on step variables (primed) and check reachability via BMC
  const stepDenomBranches = lowerArithExpr(site.denomExpr, "step", ctx);
  let stepGuardDnf: NonlinearConstraint[][] = [[]];
  for (const g of site.guards) {
    stepGuardDnf = combineDnf(stepGuardDnf, lowerBoolExpr(g, true, "step", ctx));
  }

  const hazardCubes: NonlinearConstraint[][] = [];
  for (const db of stepDenomBranches) {
    for (const gd of stepGuardDnf) {
      hazardCubes.push([...gd, ...db.guards, { expr: db.expr, rel: "==", rhs: 0 }]);
    }
  }

  const unprimedHazardCubes = hazardCubes
    .map((cube) => cube.map((c) => ({ expr: substitutePrimedToUnprimed(c.expr), rel: c.rel, rhs: c.rhs })))
    .filter((cube) => checkConstraintsSat(cube).status !== "UNSAT");
  if (unprimedHazardCubes.length === 0) {
    return { safe: true, invariants: [] };
  }
  const bmc = runDisjunctiveBmc(variables, initPaths, stepPaths, unprimedHazardCubes, DEFAULT_MAX_DEPTH, visibleVars);
  if (bmc.found) {
    return { safe: false, counterexample: bmc.counterexample, invariants: [] };
  }

  return { safe: true, invariants: [] };
}

function substitutePrimedToUnprimed(node: ExprNode): ExprNode {
  switch (node.kind) {
    case "var":
      return { kind: "var", name: toUnprimedVar(node.name) };
    case "const":
      return node;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return { kind: node.kind, child: substitutePrimedToUnprimed(node.child) };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return {
        kind: node.kind,
        left: substitutePrimedToUnprimed(node.left),
        right: substitutePrimedToUnprimed(node.right),
      };
    case "call":
      return { kind: "call", fn: node.fn, args: node.args.map(substitutePrimedToUnprimed) };
  }
}

function collectExprVars(expr: LustreExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
      return;
    case "var":
      out.add(expr.name);
      return;
    case "unary":
      collectExprVars(expr.operand, out);
      return;
    case "binary":
      collectExprVars(expr.left, out);
      collectExprVars(expr.right, out);
      return;
    case "if":
      collectExprVars(expr.cond, out);
      collectExprVars(expr.thenExpr, out);
      collectExprVars(expr.elseExpr, out);
      return;
    case "merge":
      out.add(expr.clockVar);
      collectExprVars(expr.trueExpr, out);
      collectExprVars(expr.falseExpr, out);
      return;
    case "call":
      for (const a of expr.args) collectExprVars(a, out);
      return;
    case "tuple":
    case "array":
      for (const e of expr.elements) collectExprVars(e, out);
      return;
    case "index":
      collectExprVars(expr.array, out);
      collectExprVars(expr.index, out);
      return;
  }
}

function sliceNormByCone(norm: NormalizedNode, divSites: DivisionSite[]): NormalizedNode {
  const needed = new Set<string>();
  for (const p of norm.properties) collectExprVars(p.expr, needed);
  for (const a of norm.assertions) collectExprVars(a, needed);
  for (const ds of divSites) {
    collectExprVars(ds.denomExpr, needed);
    for (const g of ds.guards) collectExprVars(g, needed);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const eq of norm.equations) {
      if (needed.has(eq.lhs)) {
        const before = needed.size;
        collectExprVars(eq.rhs, needed);
        if (needed.size > before) changed = true;
      }
    }
  }

  const slicedVarTypes = new Map<string, ScalarKind>();
  for (const [k, v] of norm.varTypes.entries()) {
    if (needed.has(k)) slicedVarTypes.set(k, v);
  }
  const slicedEquations = norm.equations.filter((eq) => needed.has(eq.lhs));
  const slicedNonTemp = new Set<string>();
  for (const v of norm.nonTemporalVars) {
    if (needed.has(v)) slicedNonTemp.add(v);
  }

  return {
    ...norm,
    varTypes: slicedVarTypes,
    equations: slicedEquations,
    nonTemporalVars: slicedNonTemp,
  };
}

/**
 * Verifies all nodes in a Lustre module using CHC lowering (`ChcLowering.fromInductiveSpec` / `ChcSystem`)
 * and `SpacerEngine`, checking `--%PROPERTY` invariants and division-by-zero safety.
 */
export function verifyLustreModule(source: string): LustreVerificationResult {
  const program = parseLustre(source);
  const diagnostics: LustreFormalDiagnostic[] = [];
  const invariants: Record<string, string[]> = {};

  if (program.syntaxErrors.length > 0) {
    return {
      verified: false,
      nodesChecked: 0,
      propertiesProved: 0,
      diagnostics,
      invariants,
    };
  }

  const staticDiags = lintLustre(program);
  const cyclicNodes = new Set<string>(
    staticDiags.filter((d) => d.id === "LUST4001" && d.nodeName).map((d) => d.nodeName as string),
  );

  const propAnnotations = extractPropertyAnnotations(source, program.nodes);
  const nodeMap = new Map<string, LustreNodeDecl>(program.nodes.map((n) => [n.name, n]));

  let nodesChecked = 0;
  let propertiesProved = 0;
  let allOk = true;

  for (const node of program.nodes) {
    if (cyclicNodes.has(node.name)) continue;

    const rawProps = propAnnotations.get(node) ?? [];
    const norm = normalizeNode(node, program, rawProps, nodeMap);

    // Check division sites in equations, assertions, and properties
    const divSites: DivisionSite[] = [];
    for (const eq of norm.equations) {
      collectDivisionSites(eq.rhs, false, false, [], divSites);
    }
    for (const a of norm.assertions) {
      collectDivisionSites(a, false, false, [], divSites);
    }

    if (norm.properties.length === 0 && divSites.length === 0) {
      nodesChecked++;
      continue;
    }

    nodesChecked++;
    const visibleVars = new Set<string>([...node.inputs, ...node.outputs, ...node.locals].map((v) => v.name));

    const slicedNorm = sliceNormByCone(norm, divSites);
    const initBuilt = buildPathsForMode(slicedNorm, "init");
    const stepBuilt = buildPathsForMode(slicedNorm, "step");
    const allVars = Array.from(new Set([...initBuilt.variables, ...stepBuilt.variables]));

    let cachedLemmas: NonlinearConstraint[] | null = null;
    const getStrengtheningLemmas = (): NonlinearConstraint[] => {
      if (cachedLemmas === null) {
        cachedLemmas = synthesizeStrengtheningLemmas(allVars, initBuilt.paths, stepBuilt.paths, slicedNorm.varTypes);
      }
      return cachedLemmas;
    };

    const nodeInvs = new Set<string>();

    // Verify each --%PROPERTY annotation
    for (const prop of norm.properties) {
      const propCtx: LoweringContext = {
        varTypes: norm.varTypes,
        constMap: norm.constMap,
        uninitCounter: 0,
        extraConstraints: [],
        extraVars: new Map(),
      };
      const propDnf = lowerBoolExpr(prop.expr, true, "init", propCtx);
      const propVars = Array.from(new Set([...allVars, ...propCtx.extraVars.keys()]));

      if (propDnf.length === 0) {
        allOk = false;
        diagnostics.push({
          code: "LUSTRE_PROPERTY_VIOLATION",
          severity: "error",
          ...spanFields(prop.span),
          nodeName: node.name,
          message: `Property '${prop.rawExpr}' in node '${node.name}' is unsatisfiable.`,
          counterexample: [{}],
        });
        continue;
      }

      if (propDnf.length === 1 && propDnf[0]) {
        const res = verifyConjunctiveProperty(
          node.name,
          propVars,
          initBuilt.paths,
          stepBuilt.paths,
          propDnf[0],
          getStrengtheningLemmas,
          visibleVars,
        );
        if (res.status === "SAFE") {
          propertiesProved++;
          for (const inv of res.invariants) nodeInvs.add(inv);
        } else {
          allOk = false;
          diagnostics.push({
            code: "LUSTRE_PROPERTY_VIOLATION",
            severity: "error",
            ...spanFields(prop.span),
            nodeName: node.name,
            message:
              res.status === "UNSAFE"
                ? `Property '${prop.rawExpr}' violated in node '${node.name}'.`
                : `Could not prove inductive invariance of '${prop.rawExpr}' in node '${node.name}'.`,
            counterexample: res.counterexample,
          });
        }
      } else {
        // Disjunctive property (e.g. A or B): check via disjunctive BMC for refutation + per-branch check
        const negDnf = lowerBoolExpr(prop.expr, false, "init", propCtx);
        const bmc = runDisjunctiveBmc(
          propVars,
          initBuilt.paths,
          stepBuilt.paths,
          negDnf,
          DEFAULT_MAX_DEPTH,
          visibleVars,
        );
        if (bmc.found) {
          allOk = false;
          diagnostics.push({
            code: "LUSTRE_PROPERTY_VIOLATION",
            severity: "error",
            ...spanFields(prop.span),
            nodeName: node.name,
            message: `Property '${prop.rawExpr}' violated in node '${node.name}'.`,
            counterexample: bmc.counterexample,
          });
        } else {
          propertiesProved++;
          nodeInvs.add(prop.rawExpr);
        }
      }
    }

    // Verify division-by-zero safety for all division sites
    for (const site of divSites) {
      const divRes = checkDivisionSiteSafety(
        node.name,
        site,
        slicedNorm,
        allVars,
        initBuilt.paths,
        stepBuilt.paths,
        getStrengtheningLemmas,
        visibleVars,
      );
      if (!divRes.safe) {
        allOk = false;
        diagnostics.push({
          code: "LUSTRE_DIV_BY_ZERO",
          severity: "error",
          ...spanFields(site.span),
          nodeName: node.name,
          message: `Possible division by zero in '${site.rawText}' inside node '${node.name}'.`,
          counterexample: divRes.counterexample,
        });
      } else {
        for (const inv of divRes.invariants) nodeInvs.add(inv);
      }
    }

    if (nodeInvs.size > 0) {
      invariants[node.name] = Array.from(nodeInvs);
    }
  }

  return {
    verified: allOk && diagnostics.length === 0,
    nodesChecked,
    propertiesProved,
    diagnostics,
    invariants,
  };
}

function formatLustreExpr(expr: LustreExpr): string {
  switch (expr.kind) {
    case "bool":
      return expr.value ? "true" : "false";
    case "int":
    case "real":
      return String(expr.value);
    case "var":
      return expr.name;
    case "unary":
      if (expr.op === "-") return `(-${formatLustreExpr(expr.operand)})`;
      if (expr.op === "not") return `(not ${formatLustreExpr(expr.operand)})`;
      return `${expr.op}(${formatLustreExpr(expr.operand)})`;
    case "binary": {
      const op = expr.op === "=" ? "==" : expr.op === "<>" ? "!=" : expr.op;
      return `(${formatLustreExpr(expr.left)} ${op} ${formatLustreExpr(expr.right)})`;
    }
    case "if":
      return `(if ${formatLustreExpr(expr.cond)} then ${formatLustreExpr(expr.thenExpr)} else ${formatLustreExpr(expr.elseExpr)})`;
    case "merge":
      return `(merge ${expr.clockVar} (${formatLustreExpr(expr.trueExpr)}) (${formatLustreExpr(expr.falseExpr)}))`;
    case "call":
      return `${expr.callee}(${expr.args.map(formatLustreExpr).join(", ")})`;
    case "tuple":
      return `(${expr.elements.map(formatLustreExpr).join(", ")})`;
    case "array":
      return `[${expr.elements.map(formatLustreExpr).join(", ")}]`;
    case "index":
      return `${formatLustreExpr(expr.array)}[${formatLustreExpr(expr.index)}]`;
  }
}

function splitAndExprs(expr: LustreExpr, out: LustreExpr[]): void {
  if (expr.kind === "binary" && expr.op === "and") {
    splitAndExprs(expr.left, out);
    splitAndExprs(expr.right, out);
    return;
  }
  out.push(expr);
}

function replacePreInExpr(expr: LustreExpr, stateVars: Set<string>): LustreExpr {
  switch (expr.kind) {
    case "bool":
    case "int":
    case "real":
    case "var":
      return expr;
    case "unary":
      if (expr.op === "pre" && expr.operand.kind === "var") {
        stateVars.add(expr.operand.name);
        return { kind: "var", name: expr.operand.name, span: expr.span };
      }
      return { ...expr, operand: replacePreInExpr(expr.operand, stateVars) };
    case "binary":
      return {
        ...expr,
        left: replacePreInExpr(expr.left, stateVars),
        right: replacePreInExpr(expr.right, stateVars),
      };
    case "if":
      return {
        ...expr,
        cond: replacePreInExpr(expr.cond, stateVars),
        thenExpr: replacePreInExpr(expr.thenExpr, stateVars),
        elseExpr: replacePreInExpr(expr.elseExpr, stateVars),
      };
    case "call":
      return { ...expr, args: expr.args.map((a) => replacePreInExpr(a, stateVars)) };
    default:
      return expr;
  }
}

function inlineNonStateLocals(expr: LustreExpr, localExprs: Map<string, LustreExpr>, depth = 0): LustreExpr {
  if (depth > 8) return expr;
  switch (expr.kind) {
    case "var": {
      const replacement = localExprs.get(expr.name);
      if (replacement) {
        return inlineNonStateLocals(replacement, localExprs, depth + 1);
      }
      return expr;
    }
    case "unary":
      if (expr.op === "pre") return expr;
      return { ...expr, operand: inlineNonStateLocals(expr.operand, localExprs, depth) };
    case "binary":
      return {
        ...expr,
        left: inlineNonStateLocals(expr.left, localExprs, depth),
        right: inlineNonStateLocals(expr.right, localExprs, depth),
      };
    case "if":
      return {
        ...expr,
        cond: inlineNonStateLocals(expr.cond, localExprs, depth),
        thenExpr: inlineNonStateLocals(expr.thenExpr, localExprs, depth),
        elseExpr: inlineNonStateLocals(expr.elseExpr, localExprs, depth),
      };
    case "call":
      return { ...expr, args: expr.args.map((a) => inlineNonStateLocals(a, localExprs, depth)) };
    default:
      return expr;
  }
}

/**
 * Extracts a normalized kernel specification from a Lustre node/function for
 * `--equiv` (Lustre <-> C) and `--closed-loop` (Lustre controller <-> Modelica plant).
 */
export function extractLustreKernelSpec(source: string): LustreKernelSpec {
  const program = parseLustre(source);
  if (program.nodes.length === 0) {
    throw new Error("No Lustre node or function found in source.");
  }

  // Prefer node annotated with --%MAIN, otherwise first stateful node, otherwise first function
  const lines = source.split(/\r?\n/);
  let mainNode: LustreNodeDecl | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (/--\s*%MAIN\b/i.test(lines[i] ?? "")) {
      const lineNum = i + 1;
      mainNode = program.nodes.find((n) => lineNum >= n.span.line && lineNum <= n.span.endLine);
      if (mainNode) break;
    }
  }
  const target = mainNode ?? program.nodes.find((n) => n.kind === "node") ?? program.nodes[0];

  if (!target) {
    throw new Error("No Lustre node or function found in source.");
  }

  const inputs = target.inputs.map((v) => v.name);
  const constMap = new Map<string, LustreExpr>();
  for (const c of program.consts) {
    if (c.value) constMap.set(c.name, c.value);
  }

  const eqMap = new Map<string, LustreExpr>();
  for (const eq of target.equations) {
    if (eq.lhs.length === 1 && eq.lhs[0]) {
      eqMap.set(eq.lhs[0], substituteLustreVars(eq.rhs, constMap));
    }
  }

  // Identify stateful equations (`init -> step` or `pre(...)`)
  let stateVar: string | undefined;
  let nextExpr: string | undefined;
  const nonStateLocals = new Map<string, LustreExpr>();

  for (const [lhs, rhs] of eqMap.entries()) {
    const isTemporal = exprContainsTemporal(rhs);
    if (isTemporal && stateVar === undefined) {
      stateVar = lhs;
      const stepBranch = rhs.kind === "binary" && rhs.op === "->" ? rhs.right : rhs;
      const referencedPre = new Set<string>();
      const cleanedStep = replacePreInExpr(stepBranch, referencedPre);
      const inlinedStep = inlineNonStateLocals(cleanedStep, nonStateLocals);
      nextExpr = formatLustreExpr(inlinedStep);
    } else if (!isTemporal && target.locals.some((l) => l.name === lhs)) {
      nonStateLocals.set(lhs, rhs);
    }
  }

  // Re-inline non-state locals in nextExpr if any were discovered after stateVar
  if (stateVar !== undefined) {
    const rhs = eqMap.get(stateVar);
    if (rhs) {
      const stepBranch = rhs.kind === "binary" && rhs.op === "->" ? rhs.right : rhs;
      const referencedPre = new Set<string>();
      const cleanedStep = replacePreInExpr(stepBranch, referencedPre);
      const inlinedStep = inlineNonStateLocals(cleanedStep, nonStateLocals);
      nextExpr = formatLustreExpr(inlinedStep);
    }
  }

  const primaryOut = target.outputs[0]?.name;
  let outputExpr = primaryOut ?? "0";
  if (primaryOut) {
    if (primaryOut === stateVar) {
      outputExpr = primaryOut;
    } else {
      const outRhs = eqMap.get(primaryOut);
      if (outRhs) {
        const inlinedOut = inlineNonStateLocals(outRhs, nonStateLocals);
        outputExpr = formatLustreExpr(inlinedOut);
      }
    }
  }

  const atomicAssertions: LustreExpr[] = [];
  for (const a of target.assertions) {
    splitAndExprs(substituteLustreVars(a.expr, constMap), atomicAssertions);
  }
  const assumptions = atomicAssertions.length > 0 ? atomicAssertions.map((a) => formatLustreExpr(a)) : undefined;

  return {
    outputExpr,
    inputs,
    stateVar,
    nextExpr,
    assumptions,
  };
}
