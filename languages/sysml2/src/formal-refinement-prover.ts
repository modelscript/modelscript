// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Formal Requirement Refinement, MUC & Vacuity Prover.
 *
 * Unifies SysML v2 requirement verification, hierarchical assume-guarantee refinement,
 * Minimal Unsatisfiable Core (MUC) extraction, vacuity detection, and bounded
 * quantifier lowering onto `@modelscript/runtime`'s formal solver stack:
 *   - `DpllTSolver` (CDCL SAT + HC4 interval contractor + NLSAT CAD integration)
 *   - `NlsatSolver` (exact Cylindrical Algebraic Decomposition for polynomial T_NRA)
 *   - `SpacerEngine` (CHC Generalized PDR / IC3 for inductive stateful refinement)
 */

import { ChcSystem, DpllTSolver, NlsatSolver, SpacerEngine, type SpacerCounterexampleStep } from "@modelscript/formal";
import { Interval, type ExprNode, type LitId, type NonlinearConstraint } from "@modelscript/runtime";
import { type AssumeGuaranteeContract } from "./contract-verifier.js";
import { formatSysML2Expr, parseSysML2Expression, unwrapConstraintBody, type SysML2ExprAst } from "./evaluator.js";

// ─────────────────────────────────────────────────────────────────────
// Public Data Models
// ─────────────────────────────────────────────────────────────────────

export interface BoundedQuantifierSpec {
  quantifier: "forall" | "exists";
  indexVar: string;
  lower: number;
  upper: number;
  body: string;
}

export interface QuantifierLoweringResult {
  originalExpression: string;
  loweredExpression: string;
  expandedInstances: string[];
  quantifierKind: "forall" | "exists" | "mixed" | "none";
  instanceCount: number;
}

export interface FormalSolverOptions {
  variableBounds?: Readonly<Record<string, [number, number]>> | undefined;
  delta?: number | undefined;
  maxSubdivisions?: number | undefined;
  maxQuantifierInstances?: number | undefined;
  useNlsat?: boolean | undefined;
  useSpacer?: boolean | undefined;
  spacerMaxDepth?: number | undefined;
}

export interface FormulaCheckResult {
  status: "SAT" | "UNSAT" | "UNKNOWN";
  solverUsed: "dpll_t" | "nlsat" | "boolean";
  witness?: Record<string, number> | undefined;
  witnessBox?: Record<string, [number, number]> | undefined;
  summary: string;
}

export interface RequirementSpec {
  id: string;
  name?: string | undefined;
  assume?: string | string[] | undefined;
  require: string | string[];
  kind?: "require" | "assert" | "assume" | "connection" | undefined;
}

export interface HierarchicalRequirementNode {
  id: string;
  name: string;
  assume?: string[] | undefined;
  require: string[];
}

export interface ChildGuaranteeSpec {
  id: string;
  name: string;
  assume?: string[] | undefined;
  guarantee: string[];
}

export interface InductiveTransitionSpec {
  stateVars: string[];
  initConstraints: string[];
  transitionConstraints: string[];
  /** Map from current-step state variable `x` to next-step variable `x_next` (default `${x}_next`). */
  nextVarMap?: Readonly<Record<string, string>> | undefined;
}

export interface HierarchicalRefinementSpec {
  parentRequirement: HierarchicalRequirementNode;
  childGuarantees: ChildGuaranteeSpec[];
  connections?: string[] | undefined;
  assumptions?: string[] | undefined;
  inductiveModel?: InductiveTransitionSpec | undefined;
}

export interface RefinementCounterexample {
  violatedRequirement: string;
  witness: Record<string, number>;
  witnessBox: Record<string, [number, number]>;
  reason: string;
}

export interface HierarchicalRefinementResult {
  status: "PROVED" | "COUNTEREXAMPLE" | "VACUOUS" | "UNKNOWN";
  isRefined: boolean;
  isVacuous: boolean;
  solverUsed: "dpll_t" | "nlsat" | "spacer" | "hybrid";
  checkedObligations: number;
  provedObligations: string[];
  counterexample?: RefinementCounterexample | undefined;
  inductiveInvariants?: Record<string, string[]> | undefined;
  inductiveTrace?: SpacerCounterexampleStep[] | undefined;
  vacuityReason?: string | undefined;
  loweredFormulas: Record<string, string>;
  summary: string;
}

export interface VacuousRequirementDiagnostic {
  id: string;
  reason: "unsatisfiable_assumption" | "contradictory_premises" | "redundant";
  assumption?: string | undefined;
  entailedBy?: string[] | undefined;
  explanation: string;
}

export interface RedundantRequirementDiagnostic {
  id: string;
  entailedBy: string[];
  explanation: string;
}

export interface MucAndVacuityResult {
  isConsistent: boolean;
  status: "CONSISTENT" | "INCONSISTENT" | "UNKNOWN";
  minimalUnsatCore: string[];
  minimalUnsatCoreDetails: Array<{ id: string; expression: string }>;
  vacuousRequirements: VacuousRequirementDiagnostic[];
  redundantRequirements: RedundantRequirementDiagnostic[];
  witnessAssignment?: Record<string, number> | undefined;
  solverUsed: "dpll_t" | "nlsat" | "hybrid";
  summary: string;
}

// ─────────────────────────────────────────────────────────────────────
// Bounded Quantifier Lowering
// ─────────────────────────────────────────────────────────────────────

function splitTopLevelQuantifierHeader(inner: string): {
  indexVar: string;
  lower: number;
  upper: number;
  body: string;
} | null {
  // Expected header patterns:
  //   i in 1..4 : body
  //   i in [1..4] : body
  //   i in 1..4 | body
  //   i in 1..4 , body
  let depth = 0;
  let sepIdx = -1;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ":" || ch === "|" || ch === ",")) {
      sepIdx = i;
      break;
    }
  }
  if (sepIdx === -1) return null;

  const header = inner.slice(0, sepIdx).trim();
  const body = inner.slice(sepIdx + 1).trim();
  if (!body) return null;

  const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+in\s+\[?\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*\]?$/i.exec(header);
  if (!match) return null;

  return {
    indexVar: match[1]!,
    lower: parseInt(match[2]!, 10),
    upper: parseInt(match[3]!, 10),
    body,
  };
}

function substituteIndexInBody(body: string, indexVar: string, val: number): string {
  // 1. Replace array/indexed access patterns `ident[indexVar]` -> `ident_${val}` (and `a[i][j]` iteratively)
  const escVar = indexVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const indexedRegex = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*\\[\\s*${escVar}\\s*\\]`, "g");
  let out = body.replace(indexedRegex, (_m, base: string) => `${base}_${val}`);

  // Also collapse chained bracket notation if inner index became numeric literal: `a_1[j]` stays for outer,
  // and numeric brackets `a[2]` become `a_2`
  out = out.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(-?\d+)\s*\]/g, (_m, base: string, n: string) => `${base}_${n}`);

  // 2. Replace standalone occurrences of indexVar (including `_${indexVar}` suffix? no, only standalone word boundary)
  const identRegex = new RegExp(`(?<!\\.)\\b${escVar}\\b`, "g");
  out = out.replace(identRegex, String(val));
  return out;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' && text[i - 1] !== "\\") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Lowers a structured bounded quantifier specification into an equivalent finite
 * conjunction (`forall`) or disjunction (`exists`).
 */
export function lowerQuantifierSpec(spec: BoundedQuantifierSpec, maxMultiplicity = 64): QuantifierLoweringResult {
  const original = `${spec.quantifier}(${spec.indexVar} in ${spec.lower}..${spec.upper} : ${spec.body})`;
  if (!Number.isInteger(spec.lower) || !Number.isInteger(spec.upper)) {
    throw new Error(`Quantifier bounds must be integers, got [${spec.lower}..${spec.upper}].`);
  }
  const count = spec.upper >= spec.lower ? spec.upper - spec.lower + 1 : 0;
  if (count > maxMultiplicity) {
    throw new Error(`Bounded quantifier multiplicity ${count} exceeds maximum expansion limit (${maxMultiplicity}).`);
  }

  if (count === 0) {
    const identity = spec.quantifier === "forall" ? "true" : "false";
    return {
      originalExpression: original,
      loweredExpression: identity,
      expandedInstances: [],
      quantifierKind: spec.quantifier,
      instanceCount: 0,
    };
  }

  const instances: string[] = [];
  for (let k = spec.lower; k <= spec.upper; k++) {
    const instRaw = substituteIndexInBody(spec.body, spec.indexVar, k);
    const nested = lowerBoundedQuantifiers(instRaw, maxMultiplicity);
    instances.push(nested.loweredExpression);
  }

  const joiner = spec.quantifier === "forall" ? " and " : " or ";
  const lowered = instances.length === 1 ? instances[0]! : `(${instances.map((s) => `(${s})`).join(joiner)})`;

  return {
    originalExpression: original,
    loweredExpression: lowered,
    expandedInstances: instances,
    quantifierKind: spec.quantifier,
    instanceCount: instances.length,
  };
}

/**
 * Lowers bounded quantifiers (`forall` / `exists` over finite `[lo..hi]` ranges)
 * inside a SysML v2 constraint string into explicit conjunctions/disjunctions.
 */
export function lowerBoundedQuantifiers(exprText: string, maxMultiplicity = 64): QuantifierLoweringResult {
  const cleaned = unwrapConstraintBody(exprText);
  let current = cleaned;
  let detectedKind: "forall" | "exists" | "mixed" | "none" = "none";
  const allInstances: string[] = [];
  let totalCount = 0;

  // Iteratively expand outermost quantifiers (supports nested quantifiers and multiple quantifiers)
  for (let pass = 0; pass < 32; pass++) {
    const qRegex = /\b(forall|forAll|exists)\s*\(/g;
    const parenMatch = qRegex.exec(current);

    let matchStart = -1;
    let qKind: "forall" | "exists" | null = null;
    let innerStart = -1;
    let matchEnd = -1;

    if (parenMatch) {
      matchStart = parenMatch.index;
      qKind = parenMatch[1]!.toLowerCase() === "exists" ? "exists" : "forall";
      const openIdx = current.indexOf("(", matchStart);
      const closeIdx = findMatchingParen(current, openIdx);
      if (closeIdx !== -1) {
        innerStart = openIdx + 1;
        matchEnd = closeIdx;
      }
    } else {
      // Also support brace-less prefix form: `forall i in [1..3] : body` or `exists i in 1..3 : body`
      const prefixRegex =
        /\b(forall|forAll|exists)\s+([A-Za-z_][A-Za-z0-9_]*\s+in\s+\[?\s*-?\d+\s*\.\.\s*-?\d+\s*\]?\s*(?::|\|)\s*.+)$/i;
      const pm = prefixRegex.exec(current);
      if (pm && pm.index === 0) {
        matchStart = 0;
        qKind = pm[1]!.toLowerCase() === "exists" ? "exists" : "forall";
        const parsed = splitTopLevelQuantifierHeader(pm[2]!);
        if (parsed) {
          const specRes = lowerQuantifierSpec({ quantifier: qKind, ...parsed }, maxMultiplicity);
          detectedKind = detectedKind === "none" ? qKind : detectedKind === qKind ? qKind : "mixed";
          allInstances.push(...specRes.expandedInstances);
          totalCount += specRes.instanceCount;
          current = specRes.loweredExpression;
          continue;
        }
      }
    }

    if (matchStart === -1 || !qKind || innerStart === -1 || matchEnd === -1) {
      break;
    }

    const inner = current.slice(innerStart, matchEnd);
    const parsed = splitTopLevelQuantifierHeader(inner);
    if (!parsed) break;

    const specRes = lowerQuantifierSpec({ quantifier: qKind, ...parsed }, maxMultiplicity);
    detectedKind = detectedKind === "none" ? qKind : detectedKind === qKind ? qKind : "mixed";
    allInstances.push(...specRes.expandedInstances);
    totalCount += specRes.instanceCount;

    current = `${current.slice(0, matchStart)}${specRes.loweredExpression}${current.slice(matchEnd + 1)}`;
  }

  return {
    originalExpression: exprText,
    loweredExpression: current,
    expandedInstances: allInstances,
    quantifierKind: detectedKind,
    instanceCount: totalCount,
  };
}

// ─────────────────────────────────────────────────────────────────────
// SysML2ExprAst -> ExprNode + Tseitin CNF Compilation
// ─────────────────────────────────────────────────────────────────────

export function collectExprNodeVariables(node: ExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "var":
      out.add(node.name);
      break;
    case "const":
      break;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprNodeVariables(node.child, out);
      break;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprNodeVariables(node.left, out);
      collectExprNodeVariables(node.right, out);
      break;
    case "call":
      for (const a of node.args) collectExprNodeVariables(a, out);
      break;
  }
}

export function maxAbsConstantInExprNode(node: ExprNode): number {
  switch (node.kind) {
    case "const":
      return Number.isFinite(node.value) ? Math.abs(node.value) : 0;
    case "var":
      return 0;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return maxAbsConstantInExprNode(node.child);
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return Math.max(maxAbsConstantInExprNode(node.left), maxAbsConstantInExprNode(node.right));
    case "call": {
      let m = 0;
      for (const a of node.args) m = Math.max(m, maxAbsConstantInExprNode(a));
      return m;
    }
  }
}

export function sysmlAstToRuntimeExprNode(ast: SysML2ExprAst): ExprNode | null {
  switch (ast.kind) {
    case "NumberLiteral":
      return { kind: "const", value: ast.value };
    case "BooleanLiteral":
      return { kind: "const", value: ast.value ? 1 : 0 };
    case "Identifier":
      return { kind: "var", name: ast.name };
    case "UnaryExpr": {
      const c = sysmlAstToRuntimeExprNode(ast.operand);
      if (!c) return null;
      if (ast.op === "-") {
        return c.kind === "const" ? { kind: "const", value: -c.value } : { kind: "neg", child: c };
      }
      if (ast.op === "+") return c;
      return null;
    }
    case "BinaryExpr": {
      const l = sysmlAstToRuntimeExprNode(ast.left);
      const r = sysmlAstToRuntimeExprNode(ast.right);
      if (!l || !r) return null;
      switch (ast.op) {
        case "+":
          return { kind: "add", left: l, right: r };
        case "-":
          return { kind: "sub", left: l, right: r };
        case "*":
          return { kind: "mul", left: l, right: r };
        case "/":
          return { kind: "div", left: l, right: r };
        case "^":
          if (r.kind === "const" && r.value === 2) return { kind: "sqr", child: l };
          return { kind: "pow", left: l, right: r };
        default:
          return null;
      }
    }
    case "CallExpr": {
      const args: ExprNode[] = [];
      for (const a of ast.args) {
        const n = sysmlAstToRuntimeExprNode(a);
        if (!n) return null;
        args.push(n);
      }
      const fn = ast.callee.toLowerCase();
      if (fn === "sin" && args[0]) return { kind: "sin", child: args[0] };
      if (fn === "cos" && args[0]) return { kind: "cos", child: args[0] };
      if (fn === "sqrt" && args[0]) return { kind: "sqrt", child: args[0] };
      if (fn === "sqr" && args[0]) return { kind: "sqr", child: args[0] };
      return { kind: "call", fn: ast.callee, args };
    }
    default:
      return null;
  }
}

function invertComparisonOp(op: "<=" | ">=" | "<" | ">" | "==" | "!="): "<=" | ">=" | "<" | ">" | "==" | "!=" {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    case "==":
      return "==";
    case "!=":
      return "!=";
  }
}

function normalizeComparisonToConstraint(
  lhsAst: SysML2ExprAst,
  op: "<=" | ">=" | "<" | ">" | "==" | "!=",
  rhsAst: SysML2ExprAst,
): NonlinearConstraint | null {
  const l = sysmlAstToRuntimeExprNode(lhsAst);
  const r = sysmlAstToRuntimeExprNode(rhsAst);
  if (!l || !r) return null;
  if (r.kind === "const") {
    return { expr: l, rel: op, rhs: r.value };
  }
  if (l.kind === "const") {
    return { expr: r, rel: invertComparisonOp(op), rhs: l.value };
  }
  return { expr: { kind: "sub", left: l, right: r }, rel: op, rhs: 0 };
}

class TseitinFormulaBuilder {
  private nextId = 1;
  public readonly clauses: LitId[][] = [];
  public readonly theoryLiterals = new Map<LitId, NonlinearConstraint>();
  public readonly pureBooleanVars = new Map<string, LitId>();
  public readonly variables = new Set<string>();
  public maxConst = 0;

  public allocVar(): LitId {
    return this.nextId++;
  }

  public addClause(lits: LitId[]): void {
    this.clauses.push(lits);
  }

  public encodeAst(node: SysML2ExprAst): LitId {
    switch (node.kind) {
      case "BooleanLiteral": {
        const v = this.allocVar();
        this.clauses.push([node.value ? v : -v]);
        return v;
      }
      case "Identifier": {
        let lit = this.pureBooleanVars.get(node.name);
        if (lit === undefined) {
          lit = this.allocVar();
          this.pureBooleanVars.set(node.name, lit);
        }
        return lit;
      }
      case "UnaryExpr": {
        if (node.op === "not") {
          return -this.encodeAst(node.operand);
        }
        const v = this.allocVar();
        this.clauses.push([v]);
        return v;
      }
      case "ConditionalExpr": {
        // `if C then T else E` <=> `(C => T) & (~C => E)`
        const c = this.encodeAst(node.condition);
        const t = this.encodeAst(node.thenExpr);
        const e = this.encodeAst(node.elseExpr);
        const out = this.allocVar();
        // out <=> (c -> t) & (~c -> e)
        // c & t -> out; ~c & e -> out; out & c -> t; out & ~c -> e
        this.clauses.push([-out, -c, t]);
        this.clauses.push([-out, c, e]);
        this.clauses.push([out, -c, -t]);
        this.clauses.push([out, c, -e]);
        return out;
      }
      case "BinaryExpr": {
        if (node.op === "and") {
          const a = this.encodeAst(node.left);
          const b = this.encodeAst(node.right);
          const out = this.allocVar();
          this.clauses.push([-out, a]);
          this.clauses.push([-out, b]);
          this.clauses.push([out, -a, -b]);
          return out;
        }
        if (node.op === "or") {
          const a = this.encodeAst(node.left);
          const b = this.encodeAst(node.right);
          const out = this.allocVar();
          this.clauses.push([out, -a]);
          this.clauses.push([out, -b]);
          this.clauses.push([-out, a, b]);
          return out;
        }
        if (node.op === "implies") {
          const a = this.encodeAst(node.left);
          const b = this.encodeAst(node.right);
          const out = this.allocVar();
          // out <=> (~a | b)
          this.clauses.push([out, a]);
          this.clauses.push([out, -b]);
          this.clauses.push([-out, -a, b]);
          return out;
        }
        if (node.op === "xor") {
          const a = this.encodeAst(node.left);
          const b = this.encodeAst(node.right);
          const out = this.allocVar();
          // out <=> (a ^ b)
          this.clauses.push([-out, a, b]);
          this.clauses.push([-out, -a, -b]);
          this.clauses.push([out, -a, b]);
          this.clauses.push([out, a, -b]);
          return out;
        }
        if (
          node.op === "<=" ||
          node.op === ">=" ||
          node.op === "<" ||
          node.op === ">" ||
          node.op === "==" ||
          node.op === "!="
        ) {
          const nl = normalizeComparisonToConstraint(node.left, node.op, node.right);
          if (!nl) {
            throw new Error(`Unsupported arithmetic expression in constraint '${formatSysML2Expr(node)}'.`);
          }
          collectExprNodeVariables(nl.expr, this.variables);
          this.maxConst = Math.max(
            this.maxConst,
            maxAbsConstantInExprNode(nl.expr),
            Number.isFinite(nl.rhs) ? Math.abs(nl.rhs) : 0,
          );
          if (nl.rel === "!=") {
            // Represent `lhs != rhs` as `(lhs < rhs) OR (lhs > rhs)` so HC4 + NLSAT both handle it soundly
            const ltLit = this.allocVar();
            const gtLit = this.allocVar();
            this.theoryLiterals.set(ltLit, { expr: nl.expr, rel: "<", rhs: nl.rhs });
            this.theoryLiterals.set(gtLit, { expr: nl.expr, rel: ">", rhs: nl.rhs });
            const out = this.allocVar();
            this.clauses.push([out, -ltLit]);
            this.clauses.push([out, -gtLit]);
            this.clauses.push([-out, ltLit, gtLit]);
            return out;
          }
          const lit = this.allocVar();
          this.theoryLiterals.set(lit, nl);
          return lit;
        }
      }
    }
    throw new Error(`Unsupported constraint AST node '${node.kind}' in formal prover.`);
  }
}

function buildInitialBox(
  variables: Set<string>,
  maxConst: number,
  userBounds?: Readonly<Record<string, [number, number]>>,
): Map<string, Interval> {
  const defaultBound = Math.max(1e6, maxConst * 100);
  const box = new Map<string, Interval>();
  for (const v of variables) {
    const ub = userBounds?.[v];
    if (ub) {
      box.set(v, new Interval(ub[0], ub[1]));
    } else {
      box.set(v, new Interval(-defaultBound, defaultBound));
    }
  }
  if (userBounds) {
    for (const [v, [lo, hi]] of Object.entries(userBounds)) {
      if (!box.has(v)) {
        box.set(v, new Interval(lo, hi));
      }
    }
  }
  return box;
}

/**
 * Checks whether a single `SysML2ExprAst` or array of conjunct formulas (already quantifier-lowered
 * or containing bounded quantifiers) is satisfiable using `DpllTSolver` + `NlsatSolver`.
 */
export function checkFormulasSatisfiability(
  formulas: readonly string[],
  options: FormalSolverOptions = {},
): FormulaCheckResult {
  const maxMult = options.maxQuantifierInstances ?? 64;
  const builder = new TseitinFormulaBuilder();

  for (const f of formulas) {
    const trimmed = f.trim();
    if (!trimmed) continue;
    const lowered = lowerBoundedQuantifiers(trimmed, maxMult);
    const ast = parseSysML2Expression(lowered.loweredExpression);
    const rootLit = builder.encodeAst(ast);
    builder.addClause([rootLit]);
  }

  if (builder.clauses.length === 0) {
    return {
      status: "SAT",
      solverUsed: "boolean",
      witness: {},
      witnessBox: {},
      summary: "SAT: Vacuous empty formula set.",
    };
  }

  // Fast exact NLSAT path when the formula is a pure conjunction of polynomial inequalities
  const isPureConjunctive = builder.clauses.every(
    (c) => c.length === 1 && c[0]! > 0 && builder.theoryLiterals.has(c[0]!),
  );

  const initialBox = buildInitialBox(builder.variables, builder.maxConst, options.variableBounds);

  if (isPureConjunctive && (options.useNlsat ?? true) && builder.theoryLiterals.size > 0) {
    const rawConstraints = Array.from(builder.theoryLiterals.values());
    const nlsatConstraints = NlsatSolver.fromNonlinearConstraints(rawConstraints);
    if (nlsatConstraints) {
      const boundsMap = new Map<string, { lo: number; hi: number }>();
      for (const [k, iv] of initialBox.entries()) {
        boundsMap.set(k, { lo: iv.lo, hi: iv.hi });
      }
      const nlsat = new NlsatSolver(nlsatConstraints, undefined, boundsMap);
      const nlsatRes = nlsat.solve();
      if (nlsatRes.status === "UNSAT") {
        return {
          status: "UNSAT",
          solverUsed: "nlsat",
          summary: nlsatRes.summary,
        };
      }
      if (nlsatRes.status === "SAT" && nlsatRes.model) {
        const witness: Record<string, number> = {};
        const witnessBox: Record<string, [number, number]> = {};
        for (const [k, v] of nlsatRes.model.entries()) {
          witness[k] = v;
          witnessBox[k] = [v, v];
        }
        return {
          status: "SAT",
          solverUsed: "nlsat",
          witness,
          witnessBox,
          summary: nlsatRes.summary,
        };
      }
    }
  }

  // General DPLL(T) path (CDCL SAT + HC4 interval contractor + NLSAT CAD)
  const solver = new DpllTSolver({
    clauses: builder.clauses,
    theoryLiterals: builder.theoryLiterals,
    initialBox,
    delta: options.delta ?? 1e-4,
    maxSubdivisions: options.maxSubdivisions ?? 2000,
    useNlsat: options.useNlsat ?? true,
  });

  const res = solver.solve(initialBox);
  if (res.status === "UNSAT") {
    return {
      status: "UNSAT",
      solverUsed: builder.theoryLiterals.size > 0 ? "dpll_t" : "boolean",
      summary: res.summary,
    };
  }
  if (res.status === "DELTA_SAT") {
    const witness: Record<string, number> = {};
    const witnessBox: Record<string, [number, number]> = {};
    if (res.solutionBox) {
      for (const [k, iv] of res.solutionBox.entries()) {
        witness[k] = iv.mid;
        witnessBox[k] = [iv.lo, iv.hi];
      }
    }
    return {
      status: "SAT",
      solverUsed: builder.theoryLiterals.size > 0 ? "dpll_t" : "boolean",
      witness,
      witnessBox,
      summary: res.summary,
    };
  }
  return {
    status: "UNKNOWN",
    solverUsed: "dpll_t",
    summary: res.summary,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Inductive CHC Refinement via SpacerEngine
// ─────────────────────────────────────────────────────────────────────

function parseSingleLinearOrNonlinearAtom(exprText: string): NonlinearConstraint | null {
  const lowered = lowerBoundedQuantifiers(exprText).loweredExpression;
  const ast = parseSysML2Expression(lowered);
  if (
    ast.kind === "BinaryExpr" &&
    (ast.op === "<=" || ast.op === ">=" || ast.op === "<" || ast.op === ">" || ast.op === "==" || ast.op === "!=")
  ) {
    return normalizeComparisonToConstraint(ast.left, ast.op, ast.right);
  }
  return null;
}

function splitTopLevelConjuncts(exprText: string): string[] {
  const ast = parseSysML2Expression(lowerBoundedQuantifiers(exprText).loweredExpression);
  const out: string[] = [];
  const collect = (node: SysML2ExprAst): void => {
    if (node.kind === "BinaryExpr" && node.op === "and") {
      collect(node.left);
      collect(node.right);
      return;
    }
    out.push(formatSysML2Expr(node));
  };
  collect(ast);
  return out;
}

function negateSingleNonlinearConstraint(c: NonlinearConstraint): NonlinearConstraint[] {
  switch (c.rel) {
    case "<=":
      return [{ expr: c.expr, rel: ">", rhs: c.rhs }];
    case "<":
      return [{ expr: c.expr, rel: ">=", rhs: c.rhs }];
    case ">=":
      return [{ expr: c.expr, rel: "<", rhs: c.rhs }];
    case ">":
      return [{ expr: c.expr, rel: "<=", rhs: c.rhs }];
    case "!=":
      return [{ expr: c.expr, rel: "==", rhs: c.rhs }];
    case "==":
      return [
        { expr: c.expr, rel: "<", rhs: c.rhs },
        { expr: c.expr, rel: ">", rhs: c.rhs },
      ];
  }
}

function formatExprNodeText(node: ExprNode): string {
  switch (node.kind) {
    case "var":
      return node.name;
    case "const":
      return String(node.value);
    case "neg":
      return `-(${formatExprNodeText(node.child)})`;
    case "sqr":
      return `(${formatExprNodeText(node.child)})^2`;
    case "sqrt":
      return `sqrt(${formatExprNodeText(node.child)})`;
    case "sin":
      return `sin(${formatExprNodeText(node.child)})`;
    case "cos":
      return `cos(${formatExprNodeText(node.child)})`;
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
  }
}

function verifyInductiveRefinementWithSpacer(
  spec: HierarchicalRefinementSpec,
  options: FormalSolverOptions = {},
): HierarchicalRefinementResult | null {
  const model = spec.inductiveModel;
  if (!model || model.stateVars.length === 0) return null;

  const chc = new ChcSystem();
  const stateVars = [...model.stateVars];
  const nextVars = stateVars.map((v) => model.nextVarMap?.[v] ?? `${v}_next`);

  chc.addPredicate({
    name: "SysState",
    arity: stateVars.length,
    varNames: stateVars,
  });

  const initConstraints: NonlinearConstraint[] = [];
  for (const cStr of model.initConstraints) {
    for (const atomStr of splitTopLevelConjuncts(cStr)) {
      const nl = parseSingleLinearOrNonlinearAtom(atomStr);
      if (nl) initConstraints.push(nl);
    }
  }
  chc.addFact("SysState", stateVars, initConstraints);

  const transConstraints: NonlinearConstraint[] = [];
  const transSources = [
    ...model.transitionConstraints,
    ...(spec.connections ?? []),
    ...(spec.assumptions ?? []),
    ...spec.childGuarantees.flatMap((c) => [...(c.assume ?? []), ...c.guarantee]),
  ];
  for (const cStr of transSources) {
    for (const atomStr of splitTopLevelConjuncts(cStr)) {
      const nl = parseSingleLinearOrNonlinearAtom(atomStr);
      if (nl) transConstraints.push(nl);
    }
  }
  chc.addRule(
    { name: "SysState", args: nextVars },
    [{ name: "SysState", args: stateVars }],
    transConstraints,
    "Step_SysState",
  );

  const parentReqAtoms: NonlinearConstraint[] = [];
  for (const rStr of spec.parentRequirement.require) {
    for (const atomStr of splitTopLevelConjuncts(rStr)) {
      const nl = parseSingleLinearOrNonlinearAtom(atomStr);
      if (nl) parentReqAtoms.push(nl);
    }
  }

  for (let i = 0; i < parentReqAtoms.length; i++) {
    const negs = negateSingleNonlinearConstraint(parentReqAtoms[i]!);
    for (const neg of negs) {
      chc.addQuery([{ name: "SysState", args: stateVars }], [neg], `Query_ParentReq_${i}`);
    }
  }

  const spacer = new SpacerEngine(chc, { maxDepth: options.spacerMaxDepth ?? 12 });
  const res = spacer.check();

  const loweredFormulas: Record<string, string> = {};
  for (const rStr of spec.parentRequirement.require) {
    loweredFormulas[rStr] = lowerBoundedQuantifiers(rStr).loweredExpression;
  }

  if (res.status === "SAFE") {
    const invObj: Record<string, string[]> = {};
    if (res.inductiveInvariants) {
      for (const [pred, cList] of res.inductiveInvariants.entries()) {
        invObj[pred] = cList.map((c) => `${formatExprNodeText(c.expr)} ${c.rel} ${c.rhs}`);
      }
    }
    return {
      status: "PROVED",
      isRefined: true,
      isVacuous: false,
      solverUsed: "spacer",
      checkedObligations: spec.parentRequirement.require.length,
      provedObligations: [...spec.parentRequirement.require],
      inductiveInvariants: invObj,
      loweredFormulas,
      summary: res.summary,
    };
  }

  if (res.status === "UNSAFE") {
    const lastState = res.counterexample?.[res.counterexample.length - 1];
    const witness: Record<string, number> = {};
    const witnessBox: Record<string, [number, number]> = {};
    if (lastState) {
      for (const [k, v] of lastState.state.entries()) {
        witness[k] = v;
        witnessBox[k] = [v, v];
      }
    }
    return {
      status: "COUNTEREXAMPLE",
      isRefined: false,
      isVacuous: false,
      solverUsed: "spacer",
      checkedObligations: spec.parentRequirement.require.length,
      provedObligations: [],
      inductiveTrace: res.counterexample,
      counterexample: {
        violatedRequirement: spec.parentRequirement.name,
        witness,
        witnessBox,
        reason: res.summary,
      },
      loweredFormulas,
      summary: res.summary,
    };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────
// FormalRefinementProver
// ─────────────────────────────────────────────────────────────────────

export class FormalRefinementProver {
  /**
   * Verifies hierarchical requirement refinement:
   *   `(\bigwedge Assumptions) \land (\bigwedge ChildGuarantees) \land (\bigwedge Connections) \models ParentRequirement`
   *
   * Also checks premise satisfiability (vacuity detection) and supports bounded quantifiers
   * as well as optional inductive CHC checking via `SpacerEngine`.
   */
  public static proveHierarchicalRefinement(
    spec: HierarchicalRefinementSpec,
    options: FormalSolverOptions = {},
  ): HierarchicalRefinementResult {
    const maxMult = options.maxQuantifierInstances ?? 64;
    const loweredFormulas: Record<string, string> = {};

    const lowerFormula = (raw: string): string => {
      const res = lowerBoundedQuantifiers(raw, maxMult);
      if (res.loweredExpression !== raw) {
        loweredFormulas[raw] = res.loweredExpression;
      }
      return res.loweredExpression;
    };

    // 1. If an inductive transition model is supplied, delegate to SpacerEngine CHC PDR
    if (spec.inductiveModel && (options.useSpacer ?? true)) {
      const spacerOutcome = verifyInductiveRefinementWithSpacer(spec, options);
      if (spacerOutcome) return spacerOutcome;
    }

    // 2. Assemble premises: top-level assumptions + parent assumptions + child assume=>guarantee + connections
    const premiseFormulas: string[] = [];
    for (const a of spec.assumptions ?? []) {
      premiseFormulas.push(lowerFormula(a));
    }
    for (const pa of spec.parentRequirement.assume ?? []) {
      premiseFormulas.push(lowerFormula(pa));
    }
    for (const conn of spec.connections ?? []) {
      premiseFormulas.push(lowerFormula(conn));
    }
    for (const child of spec.childGuarantees) {
      const childGuaranteeConj = child.guarantee.map(lowerFormula);
      if (childGuaranteeConj.length === 0) continue;
      const gExpr =
        childGuaranteeConj.length === 1
          ? childGuaranteeConj[0]!
          : `(${childGuaranteeConj.map((g) => `(${g})`).join(" and ")})`;

      if (child.assume && child.assume.length > 0) {
        const aConj = child.assume.map(lowerFormula);
        const aExpr = aConj.length === 1 ? aConj[0]! : `(${aConj.map((a) => `(${a})`).join(" and ")})`;
        // Also ensure child assumption itself is entailed by upstream/system premises if needed;
        // in refinement semantics, child contributes `assume => guarantee`
        premiseFormulas.push(`((${aExpr}) implies (${gExpr}))`);
      } else {
        premiseFormulas.push(...childGuaranteeConj);
      }
    }

    // 3. Vacuity check: verify premises are jointly satisfiable
    const premiseSat = checkFormulasSatisfiability(premiseFormulas, options);
    if (premiseSat.status === "UNSAT") {
      return {
        status: "VACUOUS",
        isRefined: true,
        isVacuous: true,
        solverUsed: premiseSat.solverUsed === "boolean" ? "dpll_t" : premiseSat.solverUsed,
        checkedObligations: 0,
        provedObligations: [],
        vacuityReason:
          "Premises (assumptions, child guarantees, and connections) are mutually unsatisfiable; parent requirement holds only vacuously.",
        loweredFormulas,
        summary: `VACUOUS refinement for '${spec.parentRequirement.name}': premises are unsatisfiable.`,
      };
    }

    // 4. Verify each parent requirement obligation: `Premises /\ ~(ParentReq_k)` must be UNSAT
    const provedObligations: string[] = [];
    let usedNlsat = premiseSat.solverUsed === "nlsat";
    let usedDpllT = premiseSat.solverUsed === "dpll_t";

    for (const reqRaw of spec.parentRequirement.require) {
      const loweredReq = lowerFormula(reqRaw);
      const negatedReq = `not (${loweredReq})`;
      const checkRes = checkFormulasSatisfiability([...premiseFormulas, negatedReq], options);

      if (checkRes.solverUsed === "nlsat") usedNlsat = true;
      if (checkRes.solverUsed === "dpll_t") usedDpllT = true;

      if (checkRes.status === "UNSAT") {
        provedObligations.push(reqRaw);
        continue;
      }

      if (checkRes.status === "SAT") {
        return {
          status: "COUNTEREXAMPLE",
          isRefined: false,
          isVacuous: false,
          solverUsed: usedNlsat && usedDpllT ? "hybrid" : usedNlsat ? "nlsat" : "dpll_t",
          checkedObligations: spec.parentRequirement.require.length,
          provedObligations,
          counterexample: {
            violatedRequirement: reqRaw,
            witness: checkRes.witness ?? {},
            witnessBox: checkRes.witnessBox ?? {},
            reason: `Child guarantees and connections fail to entail parent requirement '${reqRaw}'. Concrete counterexample witness found.`,
          },
          loweredFormulas,
          summary: `FALSIFIED: Parent requirement '${spec.parentRequirement.name}' obligation '${reqRaw}' failed refinement.`,
        };
      }

      return {
        status: "UNKNOWN",
        isRefined: false,
        isVacuous: false,
        solverUsed: "dpll_t",
        checkedObligations: spec.parentRequirement.require.length,
        provedObligations,
        loweredFormulas,
        summary: `UNKNOWN: Solver reached bound while verifying '${reqRaw}'.`,
      };
    }

    return {
      status: "PROVED",
      isRefined: true,
      isVacuous: false,
      solverUsed: usedNlsat && usedDpllT ? "hybrid" : usedNlsat ? "nlsat" : "dpll_t",
      checkedObligations: spec.parentRequirement.require.length,
      provedObligations,
      loweredFormulas,
      summary: `PROVED: All ${provedObligations.length} obligation(s) of '${spec.parentRequirement.name}' formally refined by child guarantees & connections.`,
    };
  }

  /**
   * Convenience adapter bridging `AssumeGuaranteeContract` hierarchies directly into
   * `proveHierarchicalRefinement`.
   */
  public static proveContractHierarchyRefinement(
    parentContract: AssumeGuaranteeContract,
    childContracts: AssumeGuaranteeContract[],
    connections: string[] = [],
    options: FormalSolverOptions = {},
  ): HierarchicalRefinementResult {
    return FormalRefinementProver.proveHierarchicalRefinement(
      {
        parentRequirement: {
          id: parentContract.name,
          name: parentContract.name,
          assume: parentContract.assumptions,
          require: parentContract.guarantees,
        },
        childGuarantees: childContracts.map((c) => ({
          id: c.name,
          name: c.name,
          assume: c.assumptions,
          guarantee: c.guarantees,
        })),
        connections,
        assumptions: parentContract.assumptions,
      },
      options,
    );
  }

  /**
   * Extracts a Minimal Unsatisfiable Core (MUC) from an inconsistent requirement set
   * using QuickXplain + DPLL(T)/NLSAT, and detects vacuous assumptions and redundant requirements.
   */
  public static extractMucAndVacuity(
    requirements: readonly RequirementSpec[],
    options: FormalSolverOptions = {},
  ): MucAndVacuityResult {
    const maxMult = options.maxQuantifierInstances ?? 64;
    const vacuousRequirements: VacuousRequirementDiagnostic[] = [];
    const redundantRequirements: RedundantRequirementDiagnostic[] = [];

    const normalizeExprList = (val: string | string[] | undefined): string[] => {
      if (!val) return [];
      return (Array.isArray(val) ? val : [val]).map((s) => lowerBoundedQuantifiers(s, maxMult).loweredExpression);
    };

    interface EncodedReqItem {
      id: string;
      assumeExprs: string[];
      requireExprs: string[];
      effectiveFormula: string;
    }

    const encodedItems: EncodedReqItem[] = [];
    const vacuousIds = new Set<string>();

    // 1. Detect vacuous `assume` preconditions (individually unsatisfiable assumptions)
    for (const req of requirements) {
      const assumeExprs = normalizeExprList(req.assume);
      const requireExprs = normalizeExprList(req.require);

      const reqBody =
        requireExprs.length <= 1 ? (requireExprs[0] ?? "true") : `(${requireExprs.map((r) => `(${r})`).join(" and ")})`;

      let effectiveFormula = reqBody;
      if (assumeExprs.length > 0) {
        const assumeBody =
          assumeExprs.length === 1 ? assumeExprs[0]! : `(${assumeExprs.map((a) => `(${a})`).join(" and ")})`;
        const assumeSat = checkFormulasSatisfiability(assumeExprs, options);
        if (assumeSat.status === "UNSAT") {
          vacuousIds.add(req.id);
          vacuousRequirements.push({
            id: req.id,
            reason: "unsatisfiable_assumption",
            assumption: assumeBody,
            explanation: `Requirement '${req.id}' has unsatisfiable assumption '${assumeBody}', making it vacuously true.`,
          });
        }
        effectiveFormula = `((${assumeBody}) implies (${reqBody}))`;
      }

      encodedItems.push({
        id: req.id,
        assumeExprs,
        requireExprs,
        effectiveFormula,
      });
    }

    if (encodedItems.length === 0) {
      return {
        isConsistent: true,
        status: "CONSISTENT",
        minimalUnsatCore: [],
        minimalUnsatCoreDetails: [],
        vacuousRequirements,
        redundantRequirements,
        witnessAssignment: {},
        solverUsed: "dpll_t",
        summary: "CONSISTENT: Empty requirement set.",
      };
    }

    // 2. Check joint satisfiability of all effective requirement formulas
    const fullCheck = checkFormulasSatisfiability(
      encodedItems.map((it) => it.effectiveFormula),
      options,
    );

    if (fullCheck.status === "SAT") {
      // 3a. Consistent! Check for assumptions made vacuous by other requirements, and redundant requirements
      for (let i = 0; i < encodedItems.length; i++) {
        const item = encodedItems[i]!;
        const others = encodedItems.filter((_, idx) => idx !== i);
        const otherFormulas = others.map((o) => o.effectiveFormula);

        // Check if assumption is contradicted by the rest of the specification
        if (!vacuousIds.has(item.id) && item.assumeExprs.length > 0 && otherFormulas.length > 0) {
          const assumeWithContext = checkFormulasSatisfiability([...otherFormulas, ...item.assumeExprs], options);
          if (assumeWithContext.status === "UNSAT") {
            vacuousIds.add(item.id);
            vacuousRequirements.push({
              id: item.id,
              reason: "contradictory_premises",
              assumption: item.assumeExprs.join(" and "),
              explanation: `Requirement '${item.id}' assumption is contradicted by remaining requirements, so it never triggers.`,
            });
          }
        }

        // Check redundancy: (/\_{j != i} R_j) |= R_i  <=>  (/\_{j != i} R_j) /\ ~R_i is UNSAT
        if (!vacuousIds.has(item.id) && otherFormulas.length > 0) {
          const entailCheck = checkFormulasSatisfiability(
            [...otherFormulas, `not (${item.effectiveFormula})`],
            options,
          );
          if (entailCheck.status === "UNSAT") {
            const entailedBy = others.map((o) => o.id);
            redundantRequirements.push({
              id: item.id,
              entailedBy,
              explanation: `Requirement '${item.id}' is logically entailed by [${entailedBy.join(", ")}] and is redundant.`,
            });
            vacuousRequirements.push({
              id: item.id,
              reason: "redundant",
              entailedBy,
              explanation: `Requirement '${item.id}' is redundant (already implied by [${entailedBy.join(", ")}]).`,
            });
          }
        }
      }

      return {
        isConsistent: true,
        status: "CONSISTENT",
        minimalUnsatCore: [],
        minimalUnsatCoreDetails: [],
        vacuousRequirements,
        redundantRequirements,
        witnessAssignment: fullCheck.witness,
        solverUsed: fullCheck.solverUsed === "boolean" ? "dpll_t" : fullCheck.solverUsed,
        summary: `CONSISTENT: All ${encodedItems.length} requirement(s) jointly satisfiable (${redundantRequirements.length} redundant, ${vacuousRequirements.length} vacuous diagnostic(s)).`,
      };
    }

    if (fullCheck.status === "UNKNOWN") {
      return {
        isConsistent: false,
        status: "UNKNOWN",
        minimalUnsatCore: [],
        minimalUnsatCoreDetails: [],
        vacuousRequirements,
        redundantRequirements,
        solverUsed: "dpll_t",
        summary: fullCheck.summary,
      };
    }

    // 4. INCONSISTENT -> Extract exact Minimal Unsatisfiable Core (MUC) via QuickXplain
    const isUnsatSubset = (items: EncodedReqItem[]): boolean => {
      if (items.length === 0) return false;
      const res = checkFormulasSatisfiability(
        items.map((it) => it.effectiveFormula),
        options,
      );
      return res.status === "UNSAT";
    };

    const quickXplain = (bg: EncodedReqItem[], cands: EncodedReqItem[]): EncodedReqItem[] => {
      if (cands.length <= 1) return cands;
      if (bg.length > 0 && isUnsatSubset(bg)) return [];

      const mid = Math.floor(cands.length / 2);
      const c1 = cands.slice(0, mid);
      const c2 = cands.slice(mid);

      // Find minimal conflict in c2 assuming bg U c1
      const d2 = quickXplain([...bg, ...c1], c2);
      // Find minimal conflict in c1 assuming bg U d2
      const d1 = quickXplain([...bg, ...d2], c1);
      return [...d1, ...d2];
    };

    let muc = quickXplain([], encodedItems);

    // Defensive deletion pass to guarantee strict minimality even under edge-case solver behavior
    for (let i = muc.length - 1; i >= 0; i--) {
      const candidate = muc.filter((_, idx) => idx !== i);
      if (isUnsatSubset(candidate)) {
        muc = candidate;
      }
    }

    return {
      isConsistent: false,
      status: "INCONSISTENT",
      minimalUnsatCore: muc.map((m) => m.id),
      minimalUnsatCoreDetails: muc.map((m) => ({ id: m.id, expression: m.effectiveFormula })),
      vacuousRequirements,
      redundantRequirements,
      solverUsed: fullCheck.solverUsed === "nlsat" ? "nlsat" : "dpll_t",
      summary: `INCONSISTENT: Extracted Minimal Unsatisfiable Core of size ${muc.length}: [${muc.map((m) => m.id).join(", ")}].`,
    };
  }
}

export const proveHierarchicalRefinement = FormalRefinementProver.proveHierarchicalRefinement;
export const proveContractHierarchyRefinement = FormalRefinementProver.proveContractHierarchyRefinement;
export const extractMucAndVacuity = FormalRefinementProver.extractMucAndVacuity;
