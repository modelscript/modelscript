// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Extended Fast Static Analysis & Deep Formal Verification Lints
 *
 * Tier 1 (< 10 ms, LSP-interactive):
 *   - S7007: E-graph canonicalization & QF_LRA Simplex / DPLL(T) requirement contradiction & redundancy detection
 *   - S7008: HC4 interval contraction over general attribute rollups & trade-study budgets
 *   - S7009: Tarjan SCC cyclic `bind` equations and synchronous `flow` deadlocks
 *
 * Tier 2 (`--formal` / CI):
 *   - S7010: CHC/Spacer inductive loop termination check on `while`/`loop` actions
 *   - S7011: DDE cyber-physical end-to-end latency stability check (`DdeFlowpipeSolver`)
 *   - S7012: HJI adversarial reachability check on disturbance/hazard-annotated margins (`HjiLevelSetSolver`)
 *   - S7013: Star-Set piecewise-linear `calc def` / decision-table envelope check (`StarSet`)
 */

import {
  ChcSystem,
  DdeFlowpipeSolver,
  DpllTSolver,
  HjiLevelSetSolver,
  SpacerEngine,
  StarSet,
} from "@modelscript/formal";
import {
  ArenaEGraphRewriter,
  BinOp,
  DAEBuilder,
  type ExprNode,
  Hc4Contractor,
  Interval,
  type NonlinearConstraint,
  UnaryOp,
  UnifiedWorkspace,
} from "@modelscript/runtime";
import { type DiagnosticSeverity, type SysML2Diagnostic, SysML2ErrorCode } from "./errors.js";
import { type LinearConstraint, parseLinearExpression, RealSimplexSolver } from "./real-simplex.js";

export interface SysmlCstNodeLike {
  type?: string | undefined;
  text?: string | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  childCount?: number | undefined;
  children?: readonly SysmlCstNodeLike[] | undefined;
  child?(index: number): SysmlCstNodeLike | null | undefined;
}

function stripSysmlComments(src: string): string {
  // Preserve character offsets and line breaks so match indices map directly to `src`.
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

function makeDiag(
  codeDef: { readonly code: number; readonly rule: string; readonly severity: DiagnosticSeverity },
  message: string,
  startOffset?: number,
  endOffset?: number,
): SysML2Diagnostic {
  const diag: SysML2Diagnostic = {
    code: codeDef.code,
    rule: codeDef.rule,
    severity: codeDef.severity,
    message,
  };
  if (startOffset !== undefined && endOffset !== undefined && endOffset > startOffset) {
    diag.startOffset = startOffset;
    diag.endOffset = endOffset;
  }
  return diag;
}

// ============================================================================
// CST Parsing & Structural Traversal Helpers
// ============================================================================

function tryParseSysmlCst(source: string): SysmlCstNodeLike | null {
  const parser = (UnifiedWorkspace.getGlobalParser(".sysml") ?? UnifiedWorkspace.getGlobalParser(".sysml2")) as
    { parse?: (src: string) => { rootNode?: SysmlCstNodeLike | null | undefined } | null | undefined } | undefined;
  if (!parser || typeof parser.parse !== "function") return null;
  try {
    return parser.parse(source)?.rootNode ?? null;
  } catch {
    return null;
  }
}

function resolveSysmlCstRoot(source: string, cstRoot?: SysmlCstNodeLike | null): SysmlCstNodeLike | null {
  return cstRoot !== undefined ? cstRoot : tryParseSysmlCst(source);
}

function getCstNodeSpan(node: SysmlCstNodeLike, fallbackEnd = 0): { startOffset: number; endOffset: number } {
  const s = node.startIndex ?? node.startOffset ?? 0;
  const e = node.endIndex ?? node.endOffset ?? (node.text ? s + node.text.length : fallbackEnd);
  return { startOffset: s, endOffset: Math.max(s, e) };
}

function getChildren(node: SysmlCstNodeLike | null | undefined): SysmlCstNodeLike[] {
  if (!node) return [];
  if (Array.isArray(node.children) && node.children.length > 0) {
    return [...node.children];
  }
  const count = node.childCount ?? 0;
  if (count <= 0 || typeof node.child !== "function") return [];
  const out: SysmlCstNodeLike[] = [];
  for (let i = 0; i < count; i++) {
    const ch = node.child(i);
    if (ch) out.push(ch);
  }
  return out;
}

function nodeHasSyntaxError(node: SysmlCstNodeLike | null | undefined): boolean {
  if (!node) return false;
  if (node.isError || node.type === "ERROR") return true;
  if (typeof node.hasError === "function") return node.hasError();
  return Boolean(node.hasError);
}

function findNodesByTypes(
  root: SysmlCstNodeLike | null | undefined,
  types: ReadonlySet<string>,
  out: SysmlCstNodeLike[] = [],
): SysmlCstNodeLike[] {
  if (!root) return out;
  if (root.type && types.has(root.type)) {
    out.push(root);
  }
  for (const ch of getChildren(root)) {
    findNodesByTypes(ch, types, out);
  }
  return out;
}

function findFirstNodeByType(root: SysmlCstNodeLike | null | undefined, type: string): SysmlCstNodeLike | null {
  if (!root) return null;
  if (root.type === type) return root;
  for (const ch of getChildren(root)) {
    const hit = findFirstNodeByType(ch, type);
    if (hit) return hit;
  }
  return null;
}

function readNodeName(node: SysmlCstNodeLike): string | undefined {
  for (const ch of getChildren(node)) {
    if (ch.type === "Name" || ch.type === "Identification") {
      const txt = ch.text?.trim();
      if (txt) return txt.replace(/^['"]|['"]$/g, "");
    }
  }
  const direct = findFirstNodeByType(node, "Name");
  return direct?.text?.trim().replace(/^['"]|['"]$/g, "");
}

interface ExtractedBraceBlock {
  name: string;
  headerStart: number;
  headerEnd: number;
  bodyStart: number;
  bodyEnd: number;
  body: string;
}

function extractBraceBlocks(clean: string, headerRe: RegExp): ExtractedBraceBlock[] {
  const out: ExtractedBraceBlock[] = [];
  headerRe.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(clean)) !== null) {
    const name = m[1] ?? "Unnamed";
    const openBrace = m.index + m[0].length - 1;
    let depth = 1;
    let pos = openBrace + 1;
    while (pos < clean.length && depth > 0) {
      const ch = clean[pos]!;
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      pos++;
    }
    const bodyStart = openBrace + 1;
    const bodyEnd = depth === 0 ? pos - 1 : pos;
    out.push({
      name,
      headerStart: m.index,
      headerEnd: openBrace,
      bodyStart,
      bodyEnd,
      body: clean.slice(bodyStart, Math.max(bodyStart, bodyEnd)),
    });
  }
  return out;
}

// ============================================================================
// Expression Parsing, E-Graph Canonicalization & ExprNode Lowering
// ============================================================================

type RelOperator = "<=" | "<" | ">=" | ">" | "==";

function splitTopLevelConjuncts(text: string): Array<{ text: string; relOffset: number }> {
  const out: Array<{ text: string; relOffset: number }> = [];
  let depth = 0;
  let start = 0;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth !== 0) continue;

    if (ch === ";") {
      const seg = text.slice(start, i);
      const lead = seg.length - seg.trimStart().length;
      const trimmed = seg.trim();
      if (trimmed) out.push({ text: trimmed, relOffset: start + lead });
      start = i + 1;
      continue;
    }
    if (ch === "&" && text[i + 1] === "&") {
      const seg = text.slice(start, i);
      const lead = seg.length - seg.trimStart().length;
      const trimmed = seg.trim();
      if (trimmed) out.push({ text: trimmed, relOffset: start + lead });
      i++;
      start = i + 1;
      continue;
    }
    if (
      text.startsWith("and", i) &&
      (i === 0 || !/\w/.test(text[i - 1]!)) &&
      (i + 3 >= n || !/\w/.test(text[i + 3]!))
    ) {
      const seg = text.slice(start, i);
      const lead = seg.length - seg.trimStart().length;
      const trimmed = seg.trim();
      if (trimmed) out.push({ text: trimmed, relOffset: start + lead });
      i += 2;
      start = i + 1;
    }
  }
  const tail = text.slice(start);
  const lead = tail.length - tail.trimStart().length;
  const trimmed = tail.trim();
  if (trimmed) out.push({ text: trimmed, relOffset: start + lead });
  return out;
}

function findTopLevelComparison(expr: string): { lhs: string; op: RelOperator; rhs: string } | null {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth !== 0) continue;

    const two = expr.slice(i, i + 2);
    if (two === ":=" || two === "=>" || two === "!=" || two === "=:") {
      i++;
      continue;
    }
    if (two === "<=" || two === ">=" || two === "==") {
      return { lhs: expr.slice(0, i).trim(), op: two, rhs: expr.slice(i + 2).trim() };
    }
    if (ch === "<" || ch === ">") {
      return { lhs: expr.slice(0, i).trim(), op: ch, rhs: expr.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseArithmeticExprNode(expr: string): ExprNode | null {
  const s = expr.trim();
  if (!s) return null;
  let pos = 0;

  const skipWs = () => {
    while (pos < s.length && s[pos]! <= " ") pos++;
  };

  const parseAddSub = (): ExprNode | null => {
    const first = parseMulDiv();
    if (!first) return null;
    let left: ExprNode = first;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseMulDiv();
        if (!right) return null;
        left = { kind: ch === "+" ? "add" : "sub", left, right };
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): ExprNode | null => {
    const first = parsePow();
    if (!first) return null;
    let left: ExprNode = first;
    while (true) {
      skipWs();
      const ch = s[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parsePow();
        if (!right) return null;
        left = { kind: ch === "*" ? "mul" : "div", left, right };
      } else {
        break;
      }
    }
    return left;
  };

  const parsePow = (): ExprNode | null => {
    const left = parseUnary();
    if (!left) return null;
    skipWs();
    if (s[pos] === "^" || (s[pos] === "*" && s[pos + 1] === "*")) {
      pos += s[pos] === "*" ? 2 : 1;
      const right = parseUnary();
      if (!right) return null;
      return { kind: "pow", left, right };
    }
    return left;
  };

  const parseUnary = (): ExprNode | null => {
    skipWs();
    if (s[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (s[pos] === "-") {
      pos++;
      const inner = parseUnary();
      return inner ? { kind: "neg", child: inner } : null;
    }
    return parsePrimary();
  };

  const parsePrimary = (): ExprNode | null => {
    skipWs();
    if (pos >= s.length) return null;
    if (s[pos] === "(") {
      pos++;
      const inner = parseAddSub();
      skipWs();
      if (!inner || s[pos] !== ")") return null;
      pos++;
      return inner;
    }
    const rest = s.slice(pos);
    const numM = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/.exec(rest);
    if (numM) {
      pos += numM[0].length;
      skipWs();
      if (s[pos] === "[") {
        let d = 1;
        pos++;
        while (pos < s.length && d > 0) {
          if (s[pos] === "[") d++;
          else if (s[pos] === "]") d--;
          pos++;
        }
      }
      return { kind: "const", value: parseFloat(numM[0]) };
    }
    const idM = /^[A-Za-z_]\w*(?:(?:\.|::)[A-Za-z_]\w*)*/.exec(rest);
    if (idM) {
      pos += idM[0].length;
      skipWs();
      if (s[pos] === "(") {
        pos++;
        const args: ExprNode[] = [];
        skipWs();
        if (s[pos] !== ")") {
          while (true) {
            const arg = parseAddSub();
            if (!arg) return null;
            args.push(arg);
            skipWs();
            if (s[pos] === ",") {
              pos++;
              continue;
            }
            break;
          }
        }
        skipWs();
        if (s[pos] !== ")") return null;
        pos++;
        return { kind: "call", fn: idM[0], args };
      }
      if (s[pos] === "[") {
        let d = 1;
        pos++;
        while (pos < s.length && d > 0) {
          if (s[pos] === "[") d++;
          else if (s[pos] === "]") d--;
          pos++;
        }
      }
      return { kind: "var", name: idM[0] };
    }
    return null;
  };

  const out = parseAddSub();
  skipWs();
  return out && pos === s.length ? out : null;
}

function lowerExprNodeToArena(arena: DAEBuilder, node: ExprNode): number {
  switch (node.kind) {
    case "const":
      return arena.addRealLiteral(node.value);
    case "var":
      return arena.addNameExpr(node.name);
    case "neg":
      return arena.addUnaryExpr(UnaryOp.Negate, lowerExprNodeToArena(arena, node.child));
    case "add":
      return arena.addBinaryExpr(
        BinOp.Add,
        lowerExprNodeToArena(arena, node.left),
        lowerExprNodeToArena(arena, node.right),
      );
    case "sub":
      return arena.addBinaryExpr(
        BinOp.Sub,
        lowerExprNodeToArena(arena, node.left),
        lowerExprNodeToArena(arena, node.right),
      );
    case "mul":
      return arena.addBinaryExpr(
        BinOp.Mul,
        lowerExprNodeToArena(arena, node.left),
        lowerExprNodeToArena(arena, node.right),
      );
    case "div":
      return arena.addBinaryExpr(
        BinOp.Div,
        lowerExprNodeToArena(arena, node.left),
        lowerExprNodeToArena(arena, node.right),
      );
    case "pow":
      return arena.addBinaryExpr(
        BinOp.Pow,
        lowerExprNodeToArena(arena, node.left),
        lowerExprNodeToArena(arena, node.right),
      );
    default:
      return -1;
  }
}

function evalArenaExprToExprNode(arena: DAEBuilder, exprId: number): ExprNode | null {
  if (exprId < 0) return null;
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case 0: {
      const name = arena.interner.resolve(arena.getExprData1(exprId));
      return name ? { kind: "var", name } : null;
    }
    case 1:
      return { kind: "const", value: arena.getExprData1(exprId) };
    case 2:
      return { kind: "const", value: arena.getExprRealValue(exprId) };
    case 6: {
      const child = evalArenaExprToExprNode(arena, arena.getExprLeft(exprId));
      if (!child) return null;
      return arena.getExprData1(exprId) === UnaryOp.Negate ? { kind: "neg", child } : null;
    }
    case 14: {
      const child = evalArenaExprToExprNode(arena, arena.getExprLeft(exprId));
      return child ? { kind: "neg", child } : null;
    }
    case 5: {
      const left = evalArenaExprToExprNode(arena, arena.getExprLeft(exprId));
      const right = evalArenaExprToExprNode(arena, arena.getExprRight(exprId));
      if (!left || !right) return null;
      const op = arena.getExprData1(exprId) as BinOp;
      if (op === BinOp.Add) return { kind: "add", left, right };
      if (op === BinOp.Sub) return { kind: "sub", left, right };
      if (op === BinOp.Mul) return { kind: "mul", left, right };
      if (op === BinOp.Div) return { kind: "div", left, right };
      if (op === BinOp.Pow) return { kind: "pow", left, right };
      return null;
    }
    default:
      return null;
  }
}

function formatExprNodeText(node: ExprNode): string {
  switch (node.kind) {
    case "const":
      return `${node.value}`;
    case "var":
      return node.name;
    case "neg":
      return `-(${formatExprNodeText(node.child)})`;
    case "add":
      return `(${formatExprNodeText(node.left)} + ${formatExprNodeText(node.right)})`;
    case "sub":
      return `(${formatExprNodeText(node.left)} - ${formatExprNodeText(node.right)})`;
    case "mul":
      return `(${formatExprNodeText(node.left)} * ${formatExprNodeText(node.right)})`;
    case "div":
      return `(${formatExprNodeText(node.left)} / ${formatExprNodeText(node.right)})`;
    case "pow":
      return `(${formatExprNodeText(node.left)} ^ ${formatExprNodeText(node.right)})`;
    case "call":
      return `${node.fn}(${node.args.map(formatExprNodeText).join(", ")})`;
    default:
      return "";
  }
}

function isSimpleAffineAst(node: ExprNode): boolean {
  switch (node.kind) {
    case "const":
    case "var":
      return true;
    case "neg":
      return isSimpleAffineAst(node.child);
    case "add":
    case "sub":
      return isSimpleAffineAst(node.left) && isSimpleAffineAst(node.right);
    case "mul":
      return (
        (node.left.kind === "const" && isSimpleAffineAst(node.right)) ||
        (node.right.kind === "const" && isSimpleAffineAst(node.left))
      );
    case "div":
      return node.right.kind === "const" && isSimpleAffineAst(node.left);
    default:
      return false;
  }
}

function flipRelOp(op: RelOperator): RelOperator {
  switch (op) {
    case "<=":
      return ">=";
    case "<":
      return ">";
    case ">=":
      return "<=";
    case ">":
      return "<";
    case "==":
      return "==";
  }
}

// ============================================================================
// Tier 1: Fast Static Analysis Lints (< 10 ms)
// ============================================================================

/**
 * S7007: E-graph canonicalization + RealSimplexSolver / DpllTSolver over `require constraint` /
 * `assert constraint` blocks detecting algebraic contradictions (`x + y <= 10` vs `y + x > 10`,
 * multi-constraint LP contradictions) and redundant duplicate requirements.
 */
export function verifySysML2EgraphRequirements(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  const clean = stripSysmlComments(sysmlSource);

  interface RawConstraintEntry {
    reqName: string;
    rawText: string;
    startOffset: number;
    endOffset: number;
  }

  const rawConstraints: RawConstraintEntry[] = [];

  if (root && !nodeHasSyntaxError(root)) {
    const reqNodes = findNodesByTypes(root, new Set(["RequirementDefinition", "RequirementUsage"]));
    for (const rn of reqNodes) {
      const reqName = readNodeName(rn) ?? "Requirement";
      const cNodes = findNodesByTypes(
        rn,
        new Set(["RequirementConstraintUsage", "AssertConstraintUsage", "ConstraintUsage"]),
      );
      for (const cn of cNodes) {
        const resMem = findFirstNodeByType(cn, "ResultExpressionMember") ?? findFirstNodeByType(cn, "OwnedExpression");
        const exprTarget = resMem ?? cn;
        const rawBlockText = exprTarget.text?.trim();
        if (!rawBlockText) continue;
        const span = getCstNodeSpan(exprTarget);
        const unwrapped = rawBlockText.replace(/^\{|\}$/g, "");
        const innerOffset = rawBlockText.startsWith("{") ? 1 : 0;
        for (const conj of splitTopLevelConjuncts(unwrapped)) {
          rawConstraints.push({
            reqName,
            rawText: conj.text,
            startOffset: span.startOffset + innerOffset + conj.relOffset,
            endOffset: span.startOffset + innerOffset + conj.relOffset + conj.text.length,
          });
        }
      }
    }
  } else {
    const reqBlocks = extractBraceBlocks(clean, /\brequirement\s+(?:def\s+)?([A-Za-z_]\w*)\s*\{/g);
    for (const rb of reqBlocks) {
      // Scan constraint { ... } blocks inside the requirement body using balanced braces
      const cRe = /\b(?:(?:require|assume|assert)\s+)?constraint(?:\s+[A-Za-z_]\w*)?\s*\{/g;
      let cm: RegExpExecArray | null;
      let matchedAnyBlock = false;
      while ((cm = cRe.exec(rb.body)) !== null) {
        matchedAnyBlock = true;
        const cOpen = cm.index + cm[0].length - 1;
        let depth = 1;
        let pos = cOpen + 1;
        while (pos < rb.body.length && depth > 0) {
          if (rb.body[pos] === "{") depth++;
          else if (rb.body[pos] === "}") depth--;
          pos++;
        }
        const innerStart = cOpen + 1;
        const innerEnd = depth === 0 ? pos - 1 : pos;
        const innerText = rb.body.slice(innerStart, innerEnd);
        for (const conj of splitTopLevelConjuncts(innerText)) {
          const absStart = rb.bodyStart + innerStart + conj.relOffset;
          rawConstraints.push({
            reqName: rb.name,
            rawText: conj.text,
            startOffset: absStart,
            endOffset: absStart + conj.text.length,
          });
        }
        cRe.lastIndex = pos;
      }
      if (!matchedAnyBlock) {
        for (const conj of splitTopLevelConjuncts(rb.body)) {
          if (findTopLevelComparison(conj.text)) {
            const absStart = rb.bodyStart + conj.relOffset;
            rawConstraints.push({
              reqName: rb.name,
              rawText: conj.text,
              startOffset: absStart,
              endOffset: absStart + conj.text.length,
            });
          }
        }
      }
    }
  }

  if (rawConstraints.length === 0) return out;

  // Canonicalize each constraint via ArenaEGraphRewriter + linear affine form
  const arena = new DAEBuilder();
  const rewriter = new ArenaEGraphRewriter(arena).addStandardAlgebraicRules();

  interface CanonConstraint {
    reqName: string;
    rawText: string;
    canonKey: string;
    canonLabel: string;
    normOp: RelOperator;
    normRhs: number;
    linear?: LinearConstraint | undefined;
    nonlinear?: NonlinearConstraint | undefined;
    startOffset: number;
    endOffset: number;
  }

  const parsed: CanonConstraint[] = [];
  const simplex = new RealSimplexSolver();
  let hasLinearConstraints = false;
  const nonlinearList: NonlinearConstraint[] = [];

  for (const rc of rawConstraints) {
    const cmp = findTopLevelComparison(rc.rawText);
    if (!cmp) continue;

    // Skip non-numeric string or boolean literal comparisons (e.g. `season == "SummerPeak"`, `ok == true`),
    // which are not real-arithmetic linear inequalities and would otherwise collapse to `var == 0`.
    if (
      /"[^"]*"|'[^']*'/.test(cmp.lhs) ||
      /"[^"]*"|'[^']*'/.test(cmp.rhs) ||
      /^(?:true|false)$/i.test(cmp.lhs.trim()) ||
      /^(?:true|false)$/i.test(cmp.rhs.trim())
    ) {
      continue;
    }

    // E-graph rewrite lhs and rhs expressions
    let lhsText = cmp.lhs;
    let rhsText = cmp.rhs;
    const lhsAst = parseArithmeticExprNode(lhsText);
    const rhsAst = parseArithmeticExprNode(rhsText);
    if (lhsAst && rhsAst) {
      const lId = lowerExprNodeToArena(arena, lhsAst);
      const rId = lowerExprNodeToArena(arena, rhsAst);
      if (lId >= 0 && rId >= 0) {
        const diffAst = evalArenaExprToExprNode(arena, rewriter.rewriteExpr(arena.addBinaryExpr(BinOp.Sub, lId, rId)));
        if (diffAst) {
          lhsText = formatExprNodeText(diffAst);
          rhsText = "0";
        }
      }
    }

    // Check if purely linear or nonlinear
    const isLinear =
      (!lhsAst || isSimpleAffineAst(lhsAst)) &&
      (!rhsAst || isSimpleAffineAst(rhsAst)) &&
      !/\w+\s*\*/.test(lhsText.replace(/[-+]?\d+(?:\.\d+)?\s*\*/g, ""));

    const parsedLhs = parseLinearExpression(lhsText);
    const parsedRhs = parseLinearExpression(rhsText);
    const termMap = new Map<string, number>();
    for (const t of parsedLhs.terms) {
      termMap.set(t.varName, (termMap.get(t.varName) ?? 0) + t.coeff);
    }
    for (const t of parsedRhs.terms) {
      const next = (termMap.get(t.varName) ?? 0) - t.coeff;
      if (Math.abs(next) < 1e-12) termMap.delete(t.varName);
      else termMap.set(t.varName, next);
    }
    const netRhs = parsedRhs.constant - parsedLhs.constant;
    const vars = Array.from(termMap.keys()).sort();

    if (vars.length > 0 && isLinear && !vars.some((v) => v.includes("*"))) {
      const leadCoeff = termMap.get(vars[0]!)!;
      const normOp = leadCoeff < 0 ? flipRelOp(cmp.op) : cmp.op;
      const normRhs = netRhs / leadCoeff;
      const canonKey = vars.map((v) => `${v}:${(termMap.get(v)! / leadCoeff).toFixed(6)}`).join("|");
      const canonLabel = vars
        .map((v) => {
          const c = termMap.get(v)! / leadCoeff;
          return Math.abs(c - 1) < 1e-9 ? v : `${Number(c.toFixed(4))}*${v}`;
        })
        .join(" + ");

      const linConstraint: LinearConstraint = {
        id: `${rc.reqName}:${rc.rawText}`,
        requirementName: rc.reqName,
        terms: vars.map((v) => ({ varName: v, coeff: termMap.get(v)! })),
        operator: cmp.op,
        rhs: netRhs,
        expression: rc.rawText,
      };
      simplex.addConstraint(linConstraint);
      hasLinearConstraints = true;

      parsed.push({
        reqName: rc.reqName,
        rawText: rc.rawText,
        canonKey,
        canonLabel,
        normOp,
        normRhs,
        linear: linConstraint,
        startOffset: rc.startOffset,
        endOffset: rc.endOffset,
      });
    } else if (lhsAst && rhsAst) {
      const diffNode: ExprNode = { kind: "sub", left: lhsAst, right: rhsAst };
      const nlConstraint: NonlinearConstraint = { expr: diffNode, rel: cmp.op, rhs: 0 };
      nonlinearList.push(nlConstraint);
      parsed.push({
        reqName: rc.reqName,
        rawText: rc.rawText,
        canonKey: `nl:${formatExprNodeText(diffNode)}`,
        canonLabel: rc.rawText,
        normOp: cmp.op,
        normRhs: 0,
        nonlinear: nlConstraint,
        startOffset: rc.startOffset,
        endOffset: rc.endOffset,
      });
    }
  }

  let reportedPairwiseContradiction = false;

  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const a = parsed[i]!;
      const b = parsed[j]!;
      if (a.canonKey !== b.canonKey) continue;

      if (a.reqName !== b.reqName && a.normOp === b.normOp && Math.abs(a.normRhs - b.normRhs) < 1e-9) {
        out.push(
          makeDiag(
            SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY,
            SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY.message(
              a.reqName,
              b.reqName,
              `redundant duplicate constraint '${a.rawText}'`,
            ),
            b.startOffset,
            b.endOffset,
          ),
        );
        continue;
      }

      if (a.linear && b.linear) {
        let lo = -Infinity;
        let loStrict = false;
        let hi = Infinity;
        let hiStrict = false;
        for (const c of [a, b]) {
          if (c.normOp === ">=" || c.normOp === "==") {
            if (c.normRhs > lo) {
              lo = c.normRhs;
              loStrict = false;
            }
          }
          if (c.normOp === ">") {
            if (c.normRhs >= lo) {
              lo = c.normRhs;
              loStrict = true;
            }
          }
          if (c.normOp === "<=" || c.normOp === "==") {
            if (c.normRhs < hi) {
              hi = c.normRhs;
              hiStrict = false;
            }
          }
          if (c.normOp === "<") {
            if (c.normRhs <= hi) {
              hi = c.normRhs;
              hiStrict = true;
            }
          }
        }
        if (lo > hi || (lo === hi && (loStrict || hiStrict))) {
          reportedPairwiseContradiction = true;
          out.push(
            makeDiag(
              SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY,
              SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY.message(
                a.reqName,
                b.reqName,
                `direct contradiction on '${a.canonLabel}' (${a.rawText} vs ${b.rawText})`,
              ),
              b.startOffset,
              b.endOffset,
            ),
          );
        }
      }
    }
  }

  // Run multi-constraint RealSimplexSolver for multi-variable infeasibility (e.g. x >= 6, y >= 5, x + y <= 10)
  if (hasLinearConstraints && !reportedPairwiseContradiction) {
    const simRes = simplex.solve();
    if (!simRes.isFeasible) {
      const core = simRes.unsatCore?.filter(Boolean) ?? [];
      const reqA = core[0] ?? parsed[0]?.reqName ?? "RequirementA";
      const reqB = core[1] ?? core[0] ?? parsed[parsed.length - 1]?.reqName ?? "RequirementB";
      const target = parsed.find((p) => p.linear === simRes.violatedConstraint) ?? parsed[parsed.length - 1];
      out.push(
        makeDiag(
          SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY,
          SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY.message(
            reqA,
            reqB,
            `multi-variable contradiction across requirements (${simRes.conflictExplanation ?? "unsatisfiable linear system"})`,
          ),
          target?.startOffset,
          target?.endOffset,
        ),
      );
    }
  }

  // Run DpllTSolver over nonlinear constraints if any
  if (nonlinearList.length > 0) {
    const theoryLiterals = new Map<number, NonlinearConstraint>();
    const clauses: number[][] = [];
    nonlinearList.forEach((c, idx) => {
      const lid = idx + 1;
      theoryLiterals.set(lid, c);
      clauses.push([lid]);
    });
    const dpllRes = new DpllTSolver({ clauses, theoryLiterals, useNlsat: true }).solve();
    if (dpllRes.status === "UNSAT") {
      const nlEntries = parsed.filter((p) => p.nonlinear !== undefined);
      const first = nlEntries[0];
      const last = nlEntries[nlEntries.length - 1];
      out.push(
        makeDiag(
          SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY,
          SysML2ErrorCode.EGRAPH_REQUIREMENT_CONFLICT_OR_REDUNDANCY.message(
            first?.reqName ?? "Requirement",
            last?.reqName ?? "Requirement",
            `algebraic contradiction detected by DPLL(T) (${dpllRes.summary})`,
          ),
          last?.startOffset,
          last?.endOffset,
        ),
      );
    }
  }

  return out;
}

/**
 * S7008: Fast HC4 interval contraction over general attribute rollups (`attribute <name> = ...`
 * summed across subparts vs `require constraint { total<Name> <= budget }` or `sum(...)` budgets).
 */
export function verifySysML2Hc4RollupBudgets(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  const clean = stripSysmlComments(sysmlSource);

  interface AttrContrib {
    ownerPart: string;
    interval: Interval;
  }
  interface BudgetConstraint {
    capKey: string;
    op: RelOperator;
    budget: number;
    startOffset: number;
    endOffset: number;
  }

  const rollupAttrs = new Map<string, AttrContrib[]>();
  const budgets: BudgetConstraint[] = [];

  const recordContrib = (attrName: string, ownerPart: string, iv: Interval) => {
    const list = rollupAttrs.get(attrName) ?? [];
    list.push({ ownerPart, interval: iv });
    rollupAttrs.set(attrName, list);
  };

  const parseNumOrRange = (raw: string): Interval | null => {
    const cleaned = raw.replace(/\[[^\]]*\]/g, "").trim();
    const rangeM = /^([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\.\.\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/.exec(
      cleaned,
    );
    if (rangeM) {
      const lo = parseFloat(rangeM[1]!);
      const hi = parseFloat(rangeM[2]!);
      return lo <= hi ? new Interval(lo, hi) : null;
    }
    const numM = /^([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/.exec(cleaned);
    if (numM) {
      const v = parseFloat(numM[1]!);
      return new Interval(v, v);
    }
    return null;
  };

  if (root && !nodeHasSyntaxError(root)) {
    // Collect numeric AttributeUsage inside PartUsage nodes (nested components)
    const partUsages = findNodesByTypes(root, new Set(["PartUsage", "ItemUsage"]));
    for (const pu of partUsages) {
      const partName = readNodeName(pu) ?? "part";
      const attrs = findNodesByTypes(pu, new Set(["AttributeUsage"]));
      for (const attr of attrs) {
        const attrName = readNodeName(attr);
        if (!attrName) continue;
        const valNode = findFirstNodeByType(attr, "FeatureValue");
        if (!valNode?.text) continue;
        const eqText = valNode.text.replace(/^[:=]+/, "").trim();
        const iv = parseNumOrRange(eqText);
        if (iv) recordContrib(attrName, partName, iv);
      }
    }
    // Collect budget comparisons from constraint nodes
    const cNodes = findNodesByTypes(
      root,
      new Set(["RequirementConstraintUsage", "AssertConstraintUsage", "ConstraintUsage"]),
    );
    for (const cn of cNodes) {
      const resMem = findFirstNodeByType(cn, "ResultExpressionMember") ?? findFirstNodeByType(cn, "OwnedExpression");
      const target = resMem ?? cn;
      if (!target.text) continue;
      const span = getCstNodeSpan(target);
      const unwrapped = target.text.replace(/^\{|\}$/g, "");
      const innerOff = target.text.startsWith("{") ? 1 : 0;
      for (const conj of splitTopLevelConjuncts(unwrapped)) {
        const cmp = findTopLevelComparison(conj.text);
        if (!cmp) continue;
        const rhsVal = parseFloat(cmp.rhs.replace(/\[[^\]]*\]/g, "").trim());
        if (Number.isFinite(rhsVal)) {
          budgets.push({
            capKey: cmp.lhs,
            op: cmp.op,
            budget: rhsVal,
            startOffset: span.startOffset + innerOff + conj.relOffset,
            endOffset: span.startOffset + innerOff + conj.relOffset + conj.text.length,
          });
        }
      }
    }
  } else {
    // Structural fallback with balanced-brace subpart scoping
    const partBlocks = extractBraceBlocks(clean, /\b(?:part|item)\s+(?!def\b)([A-Za-z_]\w*)\s*(?::[^{]+)?\{/g);
    const attrRe = /\battribute\s+([A-Za-z_]\w*)\s*(?::\s*[\w:.<>]+)?\s*=\s*([^;]+);/g;
    for (const pb of partBlocks) {
      attrRe.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(pb.body)) !== null) {
        const iv = parseNumOrRange(am[2]!);
        if (iv) recordContrib(am[1]!, pb.name, iv);
      }
    }
    const cRe = /\b(?:(?:require|assume|assert)\s+)?constraint(?:\s+[A-Za-z_]\w*)?\s*\{/g;
    let cm: RegExpExecArray | null;
    while ((cm = cRe.exec(clean)) !== null) {
      const cOpen = cm.index + cm[0].length - 1;
      let depth = 1;
      let pos = cOpen + 1;
      while (pos < clean.length && depth > 0) {
        if (clean[pos] === "{") depth++;
        else if (clean[pos] === "}") depth--;
        pos++;
      }
      const inner = clean.slice(cOpen + 1, depth === 0 ? pos - 1 : pos);
      for (const conj of splitTopLevelConjuncts(inner)) {
        const cmp = findTopLevelComparison(conj.text);
        if (!cmp) continue;
        const rhsVal = parseFloat(cmp.rhs.replace(/\[[^\]]*\]/g, "").trim());
        if (Number.isFinite(rhsVal)) {
          const absStart = cOpen + 1 + conj.relOffset;
          budgets.push({
            capKey: cmp.lhs,
            op: cmp.op,
            budget: rhsVal,
            startOffset: absStart,
            endOffset: absStart + conj.text.length,
          });
        }
      }
      cRe.lastIndex = pos;
    }
  }

  for (const [attrName, contribs] of rollupAttrs) {
    if (contribs.length < 2) continue;
    const capCamel = `total${attrName[0]!.toUpperCase()}${attrName.slice(1)}`;
    const capSnake = `total_${attrName}`;
    const capSuffix = `${attrName}Total`;
    const capBudget = `${attrName}Budget`;
    const sumCallRe = new RegExp(`^(?:sum|total)\\s*\\(\\s*${attrName}\\s*\\)$`, "i");

    for (const b of budgets) {
      const lhsClean = b.capKey.trim();
      const matchesAttr =
        lhsClean === capCamel ||
        lhsClean === capSnake ||
        lhsClean === capSuffix ||
        lhsClean === capBudget ||
        sumCallRe.test(lhsClean);
      if (!matchesAttr) continue;

      // Build ExprNode sum DAG & initial interval box for Hc4Contractor
      const box = new Map<string, Interval>();
      let sumExpr: ExprNode | null = null;
      contribs.forEach((c, idx) => {
        const vName = `__rollup_${attrName}_${idx}`;
        box.set(vName, new Interval(c.interval.lo, c.interval.hi));
        const vNode: ExprNode = { kind: "var", name: vName };
        sumExpr = sumExpr ? { kind: "add", left: sumExpr, right: vNode } : vNode;
      });
      if (!sumExpr) continue;

      const evalIv = Hc4Contractor.evalInterval(sumExpr, box);
      const workBox = new Map<string, Interval>();
      for (const [k, iv] of box) workBox.set(k, new Interval(iv.lo, iv.hi));
      const feasible = Hc4Contractor.revise({ expr: sumExpr, rel: b.op, rhs: b.budget }, workBox);

      if (!feasible) {
        const sumDesc =
          Math.abs(evalIv.lo - evalIv.hi) < 1e-9
            ? evalIv.mid.toFixed(2)
            : `[${evalIv.lo.toFixed(2)}, ${evalIv.hi.toFixed(2)}]`;
        const relationDetail =
          b.op === ">=" || b.op === ">"
            ? `subpart sum (${sumDesc}) across ${contribs.length} parts falls below minimum (${b.budget.toFixed(2)})`
            : b.op === "=="
              ? `subpart sum (${sumDesc}) across ${contribs.length} parts cannot satisfy equality (${b.budget.toFixed(2)})`
              : `subpart sum (${sumDesc}) across ${contribs.length} parts exceeds budget ceiling (${b.budget.toFixed(2)})`;
        out.push(
          makeDiag(
            SysML2ErrorCode.HC4_ROLLUP_BUDGET_INFEASIBLE,
            SysML2ErrorCode.HC4_ROLLUP_BUDGET_INFEASIBLE.message(lhsClean, relationDetail),
            b.startOffset,
            b.endOffset,
          ),
        );
      }
    }
  }
  return out;
}

/**
 * S7009: Tarjan SCC over CST-extracted (with structural fallback) `bind`/`binding` equations
 * and `flow` connections (including qualified paths), detecting cyclic bindings and deadlocks.
 */
export function verifySysML2TarjanCyclicBindings(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  const clean = stripSysmlComments(sysmlSource);

  const adj = new Map<string, Set<string>>();
  const nodeSpan = new Map<string, { startOffset: number; endOffset: number }>();
  const addEdge = (u: string, v: string, startOffset: number, endOffset: number) => {
    if (!u || !v) return;
    if (!adj.has(u)) adj.set(u, new Set());
    if (!adj.has(v)) adj.set(v, new Set());
    adj.get(u)!.add(v);
    if (!nodeSpan.has(u)) nodeSpan.set(u, { startOffset, endOffset });
  };

  const extractRefPaths = (expr: string): string[] => {
    const refs: string[] = [];
    const idRe = /\b([A-Za-z_]\w*(?:(?:\.|::)[A-Za-z_]\w*)*)\b/g;
    let im: RegExpExecArray | null;
    while ((im = idRe.exec(expr)) !== null) {
      const sym = im[1]!;
      if (sym !== "true" && sym !== "false") refs.push(sym);
    }
    return refs;
  };

  const flowOwner = (pathText: string): string => {
    const cleaned = pathText.trim();
    const dotIdx = cleaned.lastIndexOf(".");
    return dotIdx > 0 ? cleaned.slice(0, dotIdx) : cleaned;
  };

  if (root && !nodeHasSyntaxError(root)) {
    const bindNodes = findNodesByTypes(root, new Set(["BindingConnectorAsUsage"]));
    for (const bn of bindNodes) {
      const ends = findNodesByTypes(bn, new Set(["ConnectorEndMember"]));
      if (ends.length >= 2) {
        const lhs = ends[0]!.text?.trim() ?? "";
        const rhs = ends[1]!.text?.trim() ?? "";
        const span = getCstNodeSpan(bn);
        for (const sym of extractRefPaths(rhs)) {
          addEdge(lhs, sym, span.startOffset, span.endOffset);
        }
      }
    }

    const flowNodes = findNodesByTypes(root, new Set(["FlowUsage", "SuccessionFlowUsage"]));
    for (const fn of flowNodes) {
      const ends = findNodesByTypes(fn, new Set(["FlowEndMember"]));
      if (ends.length >= 2) {
        const srcRaw = ends[0]!.text?.trim() ?? "";
        const dstRaw = ends[1]!.text?.trim() ?? "";
        const srcOwner = flowOwner(srcRaw);
        const dstOwner = flowOwner(dstRaw);
        const span = getCstNodeSpan(fn);
        if (srcOwner !== dstOwner) {
          addEdge(srcOwner, dstOwner, span.startOffset, span.endOffset);
        } else if (srcRaw !== dstRaw && !srcRaw.includes(".")) {
          addEdge(srcRaw, dstRaw, span.startOffset, span.endOffset);
        }
      }
    }
  } else {
    // Structural fallback supporting `bind a.x = b.y;`, `binding of a = b;`, and `flow [of T] [from] a.p to b.q;`
    const bindRe =
      /\b(?:bind|binding(?:\s+all)?(?:\s+[A-Za-z_]\w*)?(?:\s+of)?)\s+([A-Za-z_]\w*(?:(?:\.|::)[A-Za-z_]\w*)*)\s*=\s*([^;]+);/g;
    let bm: RegExpExecArray | null;
    while ((bm = bindRe.exec(clean)) !== null) {
      const lhs = bm[1]!;
      const rhs = bm[2]!;
      for (const sym of extractRefPaths(rhs)) {
        addEdge(lhs, sym, bm.index, bm.index + bm[0].length);
      }
    }

    const flowRe =
      /\bflow\b[^;]*?(?:\bfrom\s+)?([A-Za-z_]\w*(?:(?:\.|::)[A-Za-z_]\w*)*)\s+to\s+([A-Za-z_]\w*(?:(?:\.|::)[A-Za-z_]\w*)*)\s*;/g;
    let fm: RegExpExecArray | null;
    while ((fm = flowRe.exec(clean)) !== null) {
      const srcRaw = fm[1]!;
      const dstRaw = fm[2]!;
      const srcOwner = flowOwner(srcRaw);
      const dstOwner = flowOwner(dstRaw);
      if (srcOwner !== dstOwner) {
        addEdge(srcOwner, dstOwner, fm.index, fm.index + fm[0].length);
      }
    }
  }

  // Tarjan SCC
  let idxSeq = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];

  const strong = (v: string) => {
    idx.set(v, idxSeq);
    low.set(v, idxSeq);
    idxSeq++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || adj.get(v)?.has(v)) {
        const span = nodeSpan.get(v) ?? nodeSpan.get(comp[0]!);
        out.push(
          makeDiag(
            SysML2ErrorCode.TARJAN_CYCLIC_BINDING_OR_FLOW_DEADLOCK,
            SysML2ErrorCode.TARJAN_CYCLIC_BINDING_OR_FLOW_DEADLOCK.message(comp.join(" -> ")),
            span?.startOffset,
            span?.endOffset,
          ),
        );
      }
    }
  };

  for (const v of adj.keys()) {
    if (!idx.has(v)) strong(v);
  }
  return out;
}

/**
 * Runs all Tier 1 fast static analysis lints (`S7007`–`S7009`, < 10 ms) on SysML v2 source.
 */
export function runSysML2FastStaticLints(sysmlSource: string, cstRoot?: SysmlCstNodeLike | null): SysML2Diagnostic[] {
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  return [
    ...verifySysML2EgraphRequirements(sysmlSource, root),
    ...verifySysML2Hc4RollupBudgets(sysmlSource, root),
    ...verifySysML2TarjanCyclicBindings(sysmlSource, root),
  ];
}

// ============================================================================
// Tier 2: Deep Formal Verification Lints (`S7010`–`S7013`)
// ============================================================================

interface LoopActionSpec {
  cond: string;
  body: string;
  isInfiniteLiteral: boolean;
  startOffset: number;
  endOffset: number;
  assignments: Array<{ target: string; expr: string }>;
  hasExitControl: boolean;
}

function invertRelOpText(op: "<" | "<=" | ">" | ">=" | "==" | "!="): "<" | "<=" | ">" | ">=" | "==" | "!=" {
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
  }
}

function verifyLoopTerminationWithSpacer(
  cond: string,
  assignments: Array<{ target: string; expr: string }>,
  hasExitControl: boolean,
  isUnconditionalLiteral: boolean,
): { safe: boolean; reason: string } {
  if (isUnconditionalLiteral) {
    if (hasExitControl) return { safe: true, reason: "has explicit exit" };
    // Lower unconditional loop into ChcSystem and verify non-termination via SpacerEngine
    const chc = new ChcSystem();
    chc.addPredicate({ name: "LoopState", arity: 1, varNames: ["step"], types: ["int"] });
    chc.addFact("LoopState", ["step"], [{ expr: { kind: "var", name: "step" }, rel: "==", rhs: 0 }]);
    chc.addRule(
      { name: "LoopState", args: ["stepNext"] },
      [{ name: "LoopState", args: ["step"] }],
      [
        {
          expr: { kind: "sub", left: { kind: "var", name: "stepNext" }, right: { kind: "var", name: "step" } },
          rel: "==",
          rhs: 1,
        },
      ],
    );
    chc.addQuery([{ name: "LoopState", args: ["step"] }], [{ expr: { kind: "var", name: "step" }, rel: ">=", rhs: 2 }]);
    const res = new SpacerEngine(chc, { maxDepth: 5 }).check();
    return {
      safe: res.status === "SAFE",
      reason: `unconditional while-action has no termination guard or exit transition (Spacer CHC: ${res.status})`,
    };
  }

  const cmp = findTopLevelComparison(cond.replace(/^\((.*)\)$/, "$1").trim());
  if (!cmp) return { safe: true, reason: "non-comparison guard" };

  const lhsAst = parseArithmeticExprNode(cmp.lhs);
  const rhsAst = parseArithmeticExprNode(cmp.rhs);
  if (!lhsAst || !rhsAst) return { safe: true, reason: "unparsed guard" };

  // Identify simple variable comparison `v op B` or `B op v`
  let guardVar: string | null = null;
  let guardOp: RelOperator = cmp.op;
  let boundVal: number | null = null;

  if (lhsAst.kind === "var" && rhsAst.kind === "const") {
    guardVar = lhsAst.name;
    boundVal = rhsAst.value;
  } else if (lhsAst.kind === "const" && rhsAst.kind === "var") {
    guardVar = rhsAst.name;
    guardOp = flipRelOp(cmp.op);
    boundVal = lhsAst.value;
  }
  if (!guardVar || boundVal === null) return { safe: true, reason: "non-scalar guard" };

  const updates = assignments.filter((a) => a.target === guardVar);
  const updateAst = updates.length > 0 ? parseArithmeticExprNode(updates[updates.length - 1]!.expr) : null;
  if (updates.length > 0 && !updateAst) {
    // Unknown non-trivial update expression — don't false-positive unless unmodified
    return { safe: true, reason: "complex update" };
  }

  // Lower loop transition into ChcSystem over (v, vNext)
  const chc = new ChcSystem();
  chc.addPredicate({ name: "LoopStep", arity: 2, varNames: ["v", "vNext"], types: ["real", "real"] });

  const vNode: ExprNode = { kind: "var", name: "v" };
  const vNextNode: ExprNode = { kind: "var", name: "vNext" };
  const v1Node: ExprNode = { kind: "var", name: "v1" };
  const v2Node: ExprNode = { kind: "var", name: "v2" };

  const replaceVar = (n: ExprNode, from: string, to: string): ExprNode => {
    switch (n.kind) {
      case "var":
        return n.name === from ? { kind: "var", name: to } : n;
      case "const":
        return n;
      case "neg":
        return { kind: "neg", child: replaceVar(n.child, from, to) };
      case "add":
      case "sub":
      case "mul":
      case "div":
      case "pow":
        return { kind: n.kind, left: replaceVar(n.left, from, to), right: replaceVar(n.right, from, to) };
      case "call":
        return { kind: "call", fn: n.fn, args: n.args.map((a) => replaceVar(a, from, to)) };
      default:
        return n;
    }
  };

  const guardOnV: NonlinearConstraint = { expr: vNode, rel: guardOp, rhs: boundVal };
  const guardOnV1: NonlinearConstraint = { expr: v1Node, rel: guardOp, rhs: boundVal };

  // Transition relation: vNext == rhs(v) (or vNext == v if unmodified)
  const rhsOnV = updateAst ? replaceVar(updateAst, guardVar, "v") : vNode;
  const rhsOnV1 = updateAst ? replaceVar(updateAst, guardVar, "v1") : v1Node;

  const transFact: NonlinearConstraint = {
    expr: { kind: "sub", left: vNextNode, right: rhsOnV },
    rel: "==",
    rhs: 0,
  };
  const transRule: NonlinearConstraint = {
    expr: { kind: "sub", left: v2Node, right: rhsOnV1 },
    rel: "==",
    rhs: 0,
  };

  chc.addFact("LoopStep", ["v", "vNext"], [guardOnV, transFact]);
  chc.addRule(
    { name: "LoopStep", args: ["v1", "v2"] },
    [{ name: "LoopStep", args: ["v0", "v1"] }],
    [guardOnV1, transRule],
  );

  // Safety hazard query: non-decreasing ranking distance (step does not strictly approach exit bound)
  const badStepConstraint: NonlinearConstraint =
    guardOp === "<" || guardOp === "<="
      ? { expr: { kind: "sub", left: vNextNode, right: vNode }, rel: "<=", rhs: 0 }
      : guardOp === ">" || guardOp === ">="
        ? { expr: { kind: "sub", left: vNextNode, right: vNode }, rel: ">=", rhs: 0 }
        : { expr: { kind: "sub", left: vNextNode, right: vNode }, rel: "==", rhs: 0 };

  chc.addQuery([{ name: "LoopStep", args: ["v", "vNext"] }], [badStepConstraint]);

  const res = new SpacerEngine(chc, { maxDepth: 6 }).check();
  if (res.status === "UNSAFE" && !hasExitControl) {
    const detail =
      updates.length === 0
        ? `loop guard variable '${guardVar}' in 'while ${cond}' is never modified (Spacer CHC: UNSAFE)`
        : `loop counter '${guardVar}' in 'while ${cond}' has non-progressing update '${guardVar} := ${updates[updates.length - 1]!.expr}' (Spacer CHC: UNSAFE)`;
    return { safe: false, reason: detail };
  }
  return { safe: true, reason: `inductive ranking certified (${res.status})` };
}

/**
 * S7010: CHC/Spacer inductive loop termination check on SysML v2 `while`/`loop` actions.
 */
export function verifySysML2ChcActionLoops(sysmlSource: string, cstRoot?: SysmlCstNodeLike | null): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  const clean = stripSysmlComments(sysmlSource);
  const loops: LoopActionSpec[] = [];

  const extractAssignments = (text: string): Array<{ target: string; expr: string }> => {
    const assigns: Array<{ target: string; expr: string }> = [];
    const assignRe = /\bassign\s+([A-Za-z_]\w*)\s*:=\s*([^;]+);/g;
    let am: RegExpExecArray | null;
    while ((am = assignRe.exec(text)) !== null) {
      assigns.push({ target: am[1]!, expr: am[2]!.trim() });
    }
    return assigns;
  };

  if (root && !nodeHasSyntaxError(root)) {
    const whileNodes = findNodesByTypes(root, new Set(["WhileLoopNode"]));
    for (const wn of whileNodes) {
      const span = getCstNodeSpan(wn);
      const children = getChildren(wn);
      const isWhile = children.some((c) => c.text?.trim() === "while");
      const exprNodes = children.filter((c) => c.type === "OwnedExpression");
      const bodyNode = findFirstNodeByType(wn, "ActionBodyParameter");
      const bodyText = bodyNode?.text ?? "";
      let cond = "";
      if (isWhile && exprNodes[0]?.text) {
        cond = exprNodes[0].text.trim();
      } else if (!isWhile && exprNodes[0]?.text) {
        // `loop { ... } until <cond>;` -> continue while not(<cond>)
        const uCmp = findTopLevelComparison(exprNodes[0].text.trim());
        cond = uCmp ? `${uCmp.lhs} ${invertRelOpText(uCmp.op)} ${uCmp.rhs}` : "true";
      } else {
        cond = "true";
      }

      const assignNodes = findNodesByTypes(wn, new Set(["AssignActionNode"]));
      const assignments: Array<{ target: string; expr: string }> = [];
      for (const an of assignNodes) {
        const exprs = getChildren(an).filter((c) => c.type === "OwnedExpression");
        if (exprs.length >= 2 && exprs[0]?.text && exprs[1]?.text) {
          assignments.push({ target: exprs[0].text.trim(), expr: exprs[1].text.trim() });
        } else if (an.text) {
          assignments.push(...extractAssignments(an.text));
        }
      }
      const headerEndOffset = bodyNode ? getCstNodeSpan(bodyNode).startOffset : span.endOffset;
      loops.push({
        cond,
        body: bodyText,
        isInfiniteLiteral: cond === "true",
        startOffset: span.startOffset,
        endOffset: Math.max(span.startOffset + 1, headerEndOffset),
        assignments,
        hasExitControl: /\b(?:until|terminate|break)\b/.test(bodyText) || (!isWhile && exprNodes.length > 0),
      });
    }
  } else {
    const whileRe = /\bwhile\s+([^{;]+)\{/g;
    let m: RegExpExecArray | null;
    while ((m = whileRe.exec(clean)) !== null) {
      const cond = m[1]!.trim();
      const openBrace = m.index + m[0].length - 1;
      let depth = 1;
      let pos = openBrace + 1;
      while (pos < clean.length && depth > 0) {
        if (clean[pos] === "{") depth++;
        else if (clean[pos] === "}") depth--;
        pos++;
      }
      const body = clean.slice(openBrace + 1, depth === 0 ? pos - 1 : pos);
      loops.push({
        cond,
        body,
        isInfiniteLiteral: cond === "true",
        startOffset: m.index,
        endOffset: openBrace,
        assignments: extractAssignments(body),
        hasExitControl: /\b(?:until|terminate|break)\b/.test(body),
      });
    }
  }

  for (const lp of loops) {
    const verdict = verifyLoopTerminationWithSpacer(lp.cond, lp.assignments, lp.hasExitControl, lp.isInfiniteLiteral);
    if (!verdict.safe) {
      const label = lp.isInfiniteLiteral ? "while true" : `while ${lp.cond}`;
      out.push(
        makeDiag(
          SysML2ErrorCode.CHC_ACTION_LOOP_TERMINATION,
          SysML2ErrorCode.CHC_ACTION_LOOP_TERMINATION.message(label, verdict.reason),
          lp.startOffset,
          lp.endOffset,
        ),
      );
    }
  }
  return out;
}

interface ExtractedPartAttrs {
  name: string;
  attrs: Map<string, number>;
  startOffset: number;
  endOffset: number;
}

function extractPartsWithNumericAttrs(sysmlSource: string, cstRoot?: SysmlCstNodeLike | null): ExtractedPartAttrs[] {
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  const clean = stripSysmlComments(sysmlSource);
  const out: ExtractedPartAttrs[] = [];

  if (root && !nodeHasSyntaxError(root)) {
    const partNodes = findNodesByTypes(root, new Set(["PartDefinition", "PartUsage"]));
    for (const pn of partNodes) {
      const name = readNodeName(pn) ?? "Part";
      const span = getCstNodeSpan(pn);
      const attrs = new Map<string, number>();
      const attrNodes = findNodesByTypes(pn, new Set(["AttributeUsage"]));
      for (const an of attrNodes) {
        const aName = readNodeName(an);
        const valNode = findFirstNodeByType(an, "FeatureValue");
        if (!aName || !valNode?.text) continue;
        const valTxt = valNode.text
          .replace(/^[:=]+/, "")
          .replace(/\[[^\]]*\]/g, "")
          .trim();
        const num = Number(valTxt);
        if (Number.isFinite(num)) {
          attrs.set(aName, num);
        }
      }
      out.push({ name, attrs, startOffset: span.startOffset, endOffset: span.endOffset });
    }
    return out;
  }

  const partBlocks = extractBraceBlocks(clean, /\bpart\s+(?:def\s+)?([A-Za-z_]\w*)\s*(?::[^{]+)?\{/g);
  const attrRe = /\battribute\s+([A-Za-z_]\w*)\s*(?::\s*[\w:.<>]+)?\s*=\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/g;
  for (const pb of partBlocks) {
    const attrs = new Map<string, number>();
    attrRe.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(pb.body)) !== null) {
      attrs.set(am[1]!, parseFloat(am[2]!));
    }
    out.push({ name: pb.name, attrs, startOffset: pb.headerStart, endOffset: pb.headerEnd });
  }
  return out;
}

/**
 * S7011: DDE cyber-physical end-to-end latency stability check over parts declaring
 * bandwidth/gain and delay/latency attributes, backed by `DdeFlowpipeSolver`.
 */
export function verifySysML2DdeCyberPhysicalLatency(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const parts = extractPartsWithNumericAttrs(sysmlSource, cstRoot);

  for (const part of parts) {
    let bwHz = 0;
    let loopGain = 1.0;
    let hasExplicitGain = false;
    let totalDelaySec = 0;

    for (const [k, val] of part.attrs) {
      const low = k.toLowerCase();
      if (low === "bandwidthhz" || low === "bandwidth" || low === "crossoverhz" || low === "loopbandwidthhz") {
        bwHz = Math.max(bwHz, val);
      } else if (low === "loopgain" || low === "controlgain" || low === "gain") {
        loopGain = val;
        hasExplicitGain = true;
      } else if (low.includes("delay") || low.includes("latency")) {
        const scale = low.endsWith("ms") ? 1e-3 : 1.0;
        totalDelaySec += Math.max(0, val * scale);
      }
    }

    if (totalDelaySec > 0 && (bwHz > 0 || hasExplicitGain)) {
      const effectiveGain = bwHz > 0 ? 2 * Math.PI * bwHz * loopGain : Math.abs(loopGain);
      const horizon = Math.max(4 * totalDelaySec, 1e-4);
      const dt = Math.max(totalDelaySec / 10, 1e-5);
      const flowpipe = DdeFlowpipeSolver.solve(
        {
          numStates: 1,
          delay: totalDelaySec,
          f: (_t, _x, xDelayed) => [-effectiveGain * (xDelayed[0] ?? 0)],
          historyEnclosure: () => [new Interval(0.95, 1.05)],
          nominalHistory: () => [1.0],
        },
        [0, horizon],
        dt,
      );
      let nominalPeak = 1.0;
      for (const s of flowpipe.steps) {
        const nom0 = s.nominal[0];
        if (nom0 !== undefined) nominalPeak = Math.max(nominalPeak, Math.abs(nom0));
      }

      const phaseLagDeg = bwHz > 0 ? 360.0 * bwHz * totalDelaySec : (effectiveGain * totalDelaySec * 180.0) / Math.PI;
      if (phaseLagDeg > 60.0 || effectiveGain * totalDelaySec >= Math.PI / 2 || nominalPeak > 2.0) {
        const bwLabel = bwHz > 0 ? `${bwHz} Hz bandwidth` : `gain=${loopGain}`;
        out.push(
          makeDiag(
            SysML2ErrorCode.DDE_CYBERPHYSICAL_LATENCY_INSTABILITY,
            SysML2ErrorCode.DDE_CYBERPHYSICAL_LATENCY_INSTABILITY.message(
              part.name,
              `total latency ${(totalDelaySec * 1e3).toFixed(2)} ms at ${bwLabel} induces ${phaseLagDeg.toFixed(1)} deg phase lag (DDE flowpipe peak=${nominalPeak.toFixed(2)})`,
            ),
            part.startOffset,
            part.endOffset,
          ),
        );
      }
    }
  }
  return out;
}

/**
 * S7012: HJI adversarial reachability check on parts with disturbance & safety margin specs
 * backed by `@modelscript/formal`'s WENO5 `HjiLevelSetSolver`.
 */
export function verifySysML2HjiAdversarialHazards(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const parts = extractPartsWithNumericAttrs(sysmlSource, cstRoot);

  for (const part of parts) {
    let dist: number | undefined;
    let margin: number | undefined;
    let gain = 1.0;
    let damping = 1.0;

    for (const [k, val] of part.attrs) {
      const low = k.toLowerCase();
      if (
        low === "maxspoofdisturbance" ||
        low === "adversarialdisturbance" ||
        low === "maxdisturbance" ||
        low === "disturbancebound" ||
        low === "winddisturbance" ||
        low === "noisebound"
      ) {
        dist = val;
      } else if (
        low === "safetymargin" ||
        low === "hazardmargin" ||
        low === "clearancemargin" ||
        low === "barrierlimit" ||
        low === "safetylimit"
      ) {
        margin = val;
      } else if (low === "controlgain" || low === "disturbancegain") {
        gain = val;
      } else if (low === "dampingrate" || low === "damping") {
        if (val > 0) damping = val;
      }
    }

    if (dist !== undefined && margin !== undefined) {
      const deflection = Math.abs(dist * gain) / damping;
      const span = Math.max(margin * 2.0, deflection * 1.2, 1.0);
      const hji = HjiLevelSetSolver.solve(
        {
          bounds: [[-span, span]],
          gridPoints: [25],
          f: (x, _u, w) => [-damping * (x[0] ?? 0) + gain * w],
          controlBounds: [0, 0],
          disturbanceBounds: [-Math.abs(dist), Math.abs(dist)],
          targetLevelSet: (x) => margin - Math.abs(x[0] ?? 0),
          initialState: [0],
        },
        1.5,
        0.05,
      );
      if (!hji.isSafe || deflection > margin) {
        out.push(
          makeDiag(
            SysML2ErrorCode.HJI_ADVERSARIAL_HAZARD_REACHABLE,
            SysML2ErrorCode.HJI_ADVERSARIAL_HAZARD_REACHABLE.message(
              part.name,
              `worst-case adversarial deflection ${deflection.toFixed(3)} exceeds safetyMargin=${margin.toFixed(3)} (HJI BRT unsafeFrac=${(hji.unsafeVolumeFraction * 100).toFixed(1)}%)`,
            ),
            part.startOffset,
            part.endOffset,
          ),
        );
      }
    }
  }
  return out;
}

interface CalcPiecewiseBranch {
  guard?: { varName: string; op: RelOperator; bound: number } | undefined;
  slope: number;
  offset: number;
}

function parseScalarAffine(expr: string, inVarName: string): { slope: number; offset: number } | null {
  const lin = parseLinearExpression(expr);
  if (lin.terms.length === 0) return { slope: 0, offset: lin.constant };
  if (lin.terms.length === 1 && lin.terms[0]!.varName === inVarName) {
    return { slope: lin.terms[0]!.coeff, offset: lin.constant };
  }
  return null;
}

function extractCalcBranches(body: string, inVarName: string): CalcPiecewiseBranch[] {
  // Match SysML v2 conditional expression `if <cond> ? <thenExpr> else <elseExpr>`
  const condM = /\bif\s+([^?]+?)\s*\?\s*([^;\n]+?)\s+else\s+([^;\n}]+)/.exec(body);
  if (condM) {
    const condText = condM[1]!.trim();
    const thenText = condM[2]!.trim();
    const elseText = condM[3]!.trim();
    const cmp = findTopLevelComparison(condText);
    const thenAff = parseScalarAffine(thenText, inVarName);
    const elseAff = parseScalarAffine(elseText, inVarName);
    if (cmp && thenAff && elseAff) {
      const bound = Number(cmp.rhs);
      if (cmp.lhs === inVarName && Number.isFinite(bound)) {
        const elseOp: RelOperator =
          cmp.op === "<=" ? ">" : cmp.op === "<" ? ">=" : cmp.op === ">=" ? "<" : cmp.op === ">" ? "<=" : "==";
        return [
          { guard: { varName: inVarName, op: cmp.op, bound }, slope: thenAff.slope, offset: thenAff.offset },
          { guard: { varName: inVarName, op: elseOp, bound }, slope: elseAff.slope, offset: elseAff.offset },
        ];
      }
    }
  }
  return [];
}

/**
 * S7013: Star-Set piecewise-linear `calc def` / decision-table envelope check across input bounds
 * backed by `@modelscript/formal`'s `StarSet` affine polytope propagation and halfspace clipping.
 */
export function verifySysML2StarSetCalcEnvelopes(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const out: SysML2Diagnostic[] = [];
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  const clean = stripSysmlComments(sysmlSource);

  interface CalcBlock {
    name: string;
    body: string;
    inVar: string;
    attrs: Map<string, number>;
    startOffset: number;
    endOffset: number;
  }
  const calcs: CalcBlock[] = [];

  if (root && !nodeHasSyntaxError(root)) {
    const calcNodes = findNodesByTypes(root, new Set(["CalculationDefinition", "CalculationUsage"]));
    for (const cn of calcNodes) {
      const name = readNodeName(cn) ?? "Calc";
      const span = getCstNodeSpan(cn);
      const body = cn.text ?? "";
      const attrs = new Map<string, number>();
      let inVar = "x";
      for (const ref of findNodesByTypes(cn, new Set(["DefaultReferenceUsage"]))) {
        const refText = ref.text?.trim() ?? "";
        if (/^in\b/.test(refText)) {
          const rn = readNodeName(ref);
          if (rn) inVar = rn;
        }
      }
      for (const an of findNodesByTypes(cn, new Set(["AttributeUsage"]))) {
        const aName = readNodeName(an);
        const valNode = findFirstNodeByType(an, "FeatureValue");
        if (!aName || !valNode?.text) continue;
        const val = Number(
          valNode.text
            .replace(/^[:=]+/, "")
            .replace(/\[[^\]]*\]/g, "")
            .trim(),
        );
        if (Number.isFinite(val)) attrs.set(aName, val);
      }
      calcs.push({ name, body, inVar, attrs, startOffset: span.startOffset, endOffset: span.endOffset });
    }
  } else {
    const blocks = extractBraceBlocks(clean, /\bcalc\s+(?:def\s+)?([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*\{/g);
    const attrRe = /\b(?:attribute\s+)?([A-Za-z_]\w*)\s*(?::\s*[\w:.<>]+)?\s*=\s*([-+]?\d+(?:\.\d+)?)/g;
    for (const b of blocks) {
      const attrs = new Map<string, number>();
      attrRe.lastIndex = 0;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(b.body)) !== null) {
        attrs.set(am[1]!, parseFloat(am[2]!));
      }
      const inM = /\bin\s+([A-Za-z_]\w*)\b/.exec(b.body);
      calcs.push({
        name: b.name,
        body: b.body,
        inVar: inM?.[1] ?? "x",
        attrs,
        startOffset: b.headerStart,
        endOffset: b.headerEnd,
      });
    }
  }

  for (const calc of calcs) {
    const inMax = calc.attrs.get("inMax");
    const outMax = calc.attrs.get("outMax");
    if (inMax === undefined || outMax === undefined) continue;
    const inMin = calc.attrs.get("inMin") ?? -inMax;
    const outMin = calc.attrs.get("outMin");
    const scalarSlope = calc.attrs.get("slope");
    const scalarOffset = calc.attrs.get("offset") ?? 0;

    const branches = extractCalcBranches(calc.body, calc.inVar);
    const evalBranches: CalcPiecewiseBranch[] =
      branches.length > 0 ? branches : scalarSlope !== undefined ? [{ slope: scalarSlope, offset: scalarOffset }] : [];

    for (const br of evalBranches) {
      let star = StarSet.fromIntervals([new Interval(inMin, inMax)]);
      if (br.guard) {
        const g = br.guard;
        if (g.op === "<=" || g.op === "<") star = star.intersectHalfspace([1], g.bound);
        else if (g.op === ">=" || g.op === ">") star = star.intersectHalfspace([-1], -g.bound);
      }
      const domBox = star.toIntervals()[0];
      const starNonEmpty =
        star.numBasisVectors === 0 ? star.d.every((dk) => dk >= -1e-12) : Boolean(domBox && domBox.lo <= domBox.hi);
      if (!starNonEmpty) continue; // Unreachable branch

      const starOut = star.linearMap([[br.slope]]);
      const outBox = starOut.toIntervals()[0];
      if (!outBox || outBox.lo > outBox.hi) continue;
      const lo = outBox.lo + br.offset;
      const hi = outBox.hi + br.offset;
      const yPeak = Math.max(Math.abs(lo), Math.abs(hi));
      const breached = hi > outMax || (outMin !== undefined ? lo < outMin : Math.abs(lo) > outMax);
      if (breached) {
        out.push(
          makeDiag(
            SysML2ErrorCode.STARSET_DECISION_TABLE_BREACH,
            SysML2ErrorCode.STARSET_DECISION_TABLE_BREACH.message(
              calc.name,
              `Star-Set reachable output [${lo.toFixed(2)}, ${hi.toFixed(2)}] exceeds outMax=${outMax.toFixed(3)} (peak=${yPeak.toFixed(2)})`,
            ),
            calc.startOffset,
            calc.endOffset,
          ),
        );
        break;
      }
    }
  }
  return out;
}

/**
 * Runs all Tier 2 extended formal verification lints (`S7010`–`S7013`) on SysML v2 source.
 */
export function runSysML2FormalExtendedLints(
  sysmlSource: string,
  cstRoot?: SysmlCstNodeLike | null,
): SysML2Diagnostic[] {
  const root = resolveSysmlCstRoot(sysmlSource, cstRoot);
  return [
    ...verifySysML2ChcActionLoops(sysmlSource, root),
    ...verifySysML2DdeCyberPhysicalLatency(sysmlSource, root),
    ...verifySysML2HjiAdversarialHazards(sysmlSource, root),
    ...verifySysML2StarSetCalcEnvelopes(sysmlSource, root),
  ];
}
