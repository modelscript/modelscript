// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Track 3 Bridge: Compositional Assume-Guarantee + Exact-Rational
 * Interface Refinement & Uncertain-Box / STL Trajectory Verification for SysML v2.
 *
 * Bridges:
 * 1. SysML v2 `requirement def` / `requirement` (`assume` / `require`) contracts with
 *    external multi-domain contracts (`modelica`, `cad_fea`, `psse`, `pscad`, `c`, `fortran`)
 *    via `ContractAlgebra` / `MultiDomainContractBridge.verifyMultiDomainComposition` and
 *    exact-rational `ExactLraSimplexSolver` Craig-style interface refinement synthesis.
 * 2. Exact-rational `--ranges` interval propagation (`verifyModelConstraints`) into an
 *    uncertain parameter box (`UncertainParameterBox`) for continuous DAE flowpipe reachability
 *    and UQ verification.
 * 3. SysML v2 `assert constraint` and `requirement` predicates (including SI-rescaled unit
 *    literals such as `temp <= 80 [degC]` vs K, or `len <= 2 [m]`) lowered into
 *    `@modelscript/runtime` `StlMonitor` quantitative STL monitoring.
 */

import {
  ExactLraSimplexSolver,
  Rational,
  StlMonitor,
  type ExactLraConstraint,
  type QueryDB,
  type StlFormula,
  type StlRpnWasmExports,
  type SymbolEntry,
  type TrajectoryTrace,
} from "@modelscript/runtime";
import { type AssumeGuaranteeContract, type CompositionalProofResult } from "./contract-verifier.js";
import {
  collectCstLeaves,
  parseSysmlSource,
  stripSurroundingQuotes,
  unwrapSysmlConstraintBodyCst,
} from "./cst-utils.js";
import {
  ACCELERATION,
  AREA,
  CURRENT,
  ENERGY,
  FORCE,
  FREQUENCY,
  LENGTH,
  LUMINOUS_INTENSITY,
  MASS,
  POWER,
  PRESSURE,
  TEMPERATURE,
  TIME,
  VELOCITY,
  VOLTAGE,
  VOLUME,
  areDimensionsEqual,
  computeExactUnitScale,
  resolveTypeDimension,
  type DimensionVector,
} from "./dimensions.js";
import {
  collectExpressionIdentifiers,
  formatSysML2Expr,
  parseKermlExpression,
  type SysML2ExprAst,
} from "./evaluator.js";
import { toRational } from "./exact-value.js";
import type { PropagatedDomain } from "./interval-propagator.js";
import { SysML2ModelEvaluator, extractBodyResultExpressionText } from "./model-evaluator.js";
import {
  MultiDomainContractBridge,
  type MultiDomainCompositionOptions,
  type MultiDomainCompositionResult,
  type MultiDomainContractInput,
  type TaggedAssumeGuaranteeContract,
} from "./multidomain-contract-bridge.js";
import { getConstraintKind } from "./queries.js";
import { verifyModelConstraints, type ModelVerifyReport } from "./smt-bridge.js";

// ─────────────────────────────────────────────────────────────────────
// Shared Unit & Exact-Rational Linearization Helpers
// ─────────────────────────────────────────────────────────────────────

const CELSIUS_OFFSET_K = new Rational(5463n, 20n); // 273.15 K
const FAHRENHEIT_OFFSET = new Rational(45967n, 100n); // 459.67 °F
const FIVE_NINTHS = new Rational(5n, 9n);

function normalizeUnitSymbol(rawUnitText: string): string {
  const trimmed = stripSurroundingQuotes(rawUnitText.trim());
  if (trimmed.includes("::")) {
    return stripSurroundingQuotes(trimmed.split("::").pop()!.trim());
  }
  return trimmed;
}

function isCelsiusUnit(unitText: string): boolean {
  const u = normalizeUnitSymbol(unitText);
  return u === "degC" || u === "°C" || u === "Celsius";
}

function isFahrenheitUnit(unitText: string): boolean {
  const u = normalizeUnitSymbol(unitText);
  return u === "degF" || u === "°F" || u === "Fahrenheit";
}

function convertValueToSiRational(
  val: Rational,
  unitText: string,
  db?: QueryDB,
): { value: Rational; dimension: DimensionVector } | null {
  if (isCelsiusUnit(unitText)) {
    return { value: val.add(CELSIUS_OFFSET_K), dimension: TEMPERATURE };
  }
  if (isFahrenheitUnit(unitText)) {
    return { value: val.add(FAHRENHEIT_OFFSET).mul(FIVE_NINTHS), dimension: TEMPERATURE };
  }
  const info = computeExactUnitScale(unitText, db);
  if (!info) return null;
  return { value: val.mul(info.scale), dimension: info.dimension };
}

interface ExactLinearForm {
  terms: Map<string, Rational>;
  constant: Rational;
}

function astMemberChain(node: SysML2ExprAst): string | null {
  if (node.kind === "Identifier") return node.name;
  if (node.kind === "MemberExpr") {
    const base = astMemberChain(node.target);
    return base ? `${base}.${node.member}` : null;
  }
  return null;
}

function linearizeAstToExactRational(
  node: SysML2ExprAst,
  options: {
    db?: QueryDB | undefined;
    staticSubstitutions?: ReadonlyMap<string, Rational> | undefined;
    signalAliasMap?: ReadonlyMap<string, string> | undefined;
  } = {},
): ExactLinearForm | null {
  switch (node.kind) {
    case "NumberLiteral": {
      try {
        const r = node.raw !== undefined ? Rational.fromDecimalString(node.raw) : Rational.fromNumber(node.value);
        return { terms: new Map(), constant: r };
      } catch {
        if (!Number.isFinite(node.value)) return null;
        return { terms: new Map(), constant: Rational.fromNumber(node.value) };
      }
    }
    case "BooleanLiteral":
      return { terms: new Map(), constant: node.value ? Rational.ONE : Rational.ZERO };
    case "Identifier": {
      if (node.name.includes("::")) return null;
      const resolvedName = options.signalAliasMap?.get(node.name) ?? node.name;
      if (options.staticSubstitutions?.has(resolvedName)) {
        return { terms: new Map(), constant: options.staticSubstitutions.get(resolvedName)! };
      }
      if (options.staticSubstitutions?.has(node.name)) {
        return { terms: new Map(), constant: options.staticSubstitutions.get(node.name)! };
      }
      const m = new Map<string, Rational>();
      m.set(resolvedName, Rational.ONE);
      return { terms: m, constant: Rational.ZERO };
    }
    case "MemberExpr": {
      const chain = astMemberChain(node);
      if (!chain) return null;
      const resolvedName = options.signalAliasMap?.get(chain) ?? chain;
      if (options.staticSubstitutions?.has(resolvedName)) {
        return { terms: new Map(), constant: options.staticSubstitutions.get(resolvedName)! };
      }
      const m = new Map<string, Rational>();
      m.set(resolvedName, Rational.ONE);
      return { terms: m, constant: Rational.ZERO };
    }
    case "UnaryExpr": {
      const sub = linearizeAstToExactRational(node.operand, options);
      if (!sub) return null;
      if (node.op === "+") return sub;
      if (node.op === "-") {
        const terms = new Map<string, Rational>();
        for (const [k, v] of sub.terms) terms.set(k, v.neg());
        return { terms, constant: sub.constant.neg() };
      }
      return null;
    }
    case "BinaryExpr": {
      const left = linearizeAstToExactRational(node.left, options);
      const right = linearizeAstToExactRational(node.right, options);
      if (!left || !right) return null;

      if (node.op === "+" || node.op === "-") {
        const terms = new Map<string, Rational>(left.terms);
        for (const [k, v] of right.terms) {
          const signed = node.op === "+" ? v : v.neg();
          const next = (terms.get(k) ?? Rational.ZERO).add(signed);
          if (next.isZero()) terms.delete(k);
          else terms.set(k, next);
        }
        const constant = node.op === "+" ? left.constant.add(right.constant) : left.constant.sub(right.constant);
        return { terms, constant };
      }

      if (node.op === "*") {
        if (left.terms.size === 0) {
          const c = left.constant;
          if (c.isZero()) return { terms: new Map(), constant: Rational.ZERO };
          const terms = new Map<string, Rational>();
          for (const [k, v] of right.terms) {
            const p = c.mul(v);
            if (!p.isZero()) terms.set(k, p);
          }
          return { terms, constant: c.mul(right.constant) };
        }
        if (right.terms.size === 0) {
          const c = right.constant;
          if (c.isZero()) return { terms: new Map(), constant: Rational.ZERO };
          const terms = new Map<string, Rational>();
          for (const [k, v] of left.terms) {
            const p = v.mul(c);
            if (!p.isZero()) terms.set(k, p);
          }
          return { terms, constant: left.constant.mul(c) };
        }
        return null;
      }

      if (node.op === "/") {
        if (right.terms.size === 0 && !right.constant.isZero()) {
          const d = right.constant;
          const terms = new Map<string, Rational>();
          for (const [k, v] of left.terms) {
            const q = v.div(d);
            if (!q.isZero()) terms.set(k, q);
          }
          return { terms, constant: left.constant.div(d) };
        }
        return null;
      }

      if (node.op === "^") {
        if (left.terms.size === 0 && right.terms.size === 0 && right.constant.isInteger()) {
          const expNum = Number(right.constant.num);
          if (Number.isSafeInteger(expNum) && Math.abs(expNum) <= 64) {
            if (left.constant.isZero() && expNum < 0) return null;
            return { terms: new Map(), constant: left.constant.pow(expNum) };
          }
        }
        return null;
      }
      return null;
    }
    case "QuantityExpr": {
      const inner = linearizeAstToExactRational(node.expr, options);
      if (!inner) return null;
      if (isCelsiusUnit(node.unitText)) {
        return { terms: inner.terms, constant: inner.constant.add(CELSIUS_OFFSET_K) };
      }
      if (isFahrenheitUnit(node.unitText)) {
        const terms = new Map<string, Rational>();
        for (const [k, v] of inner.terms) {
          const scaled = v.mul(FIVE_NINTHS);
          if (!scaled.isZero()) terms.set(k, scaled);
        }
        return { terms, constant: inner.constant.add(FAHRENHEIT_OFFSET).mul(FIVE_NINTHS) };
      }
      const unitInfo = computeExactUnitScale(node.unitText, options.db);
      if (!unitInfo) return null;
      const scale = unitInfo.scale;
      const terms = new Map<string, Rational>();
      for (const [k, v] of inner.terms) {
        const scaled = v.mul(scale);
        if (!scaled.isZero()) terms.set(k, scaled);
      }
      return { terms, constant: inner.constant.mul(scale) };
    }
    default:
      return null;
  }
}

function rewriteUnitLiteralsAstToSi(node: SysML2ExprAst, db?: QueryDB): SysML2ExprAst {
  switch (node.kind) {
    case "QuantityExpr": {
      const lin = linearizeAstToExactRational(node, { db });
      if (lin && lin.terms.size === 0) {
        const r = lin.constant;
        const isNeg = r.isNegative();
        const absR = isNeg ? r.neg() : r;
        const numNode: SysML2ExprAst = {
          kind: "NumberLiteral",
          value: absR.toNumber(),
          raw: absR.format("exact"),
        };
        return isNeg ? { kind: "UnaryExpr", op: "-", operand: numNode } : numNode;
      }
      return { ...node, expr: rewriteUnitLiteralsAstToSi(node.expr, db) };
    }
    case "UnaryExpr":
      return { ...node, operand: rewriteUnitLiteralsAstToSi(node.operand, db) };
    case "BinaryExpr":
      return {
        ...node,
        left: rewriteUnitLiteralsAstToSi(node.left, db),
        right: rewriteUnitLiteralsAstToSi(node.right, db),
      };
    case "ConditionalExpr":
      return {
        ...node,
        condition: rewriteUnitLiteralsAstToSi(node.condition, db),
        thenExpr: rewriteUnitLiteralsAstToSi(node.thenExpr, db),
        elseExpr: rewriteUnitLiteralsAstToSi(node.elseExpr, db),
      };
    default:
      return node;
  }
}

function normalizeClauseUnitsToSi(expr: string, db?: QueryDB): string {
  if (!expr.includes("[")) return expr;
  try {
    const ast = parseKermlExpression(expr);
    return formatSysML2Expr(rewriteUnitLiteralsAstToSi(ast, db));
  } catch {
    return expr;
  }
}

// ─────────────────────────────────────────────────────────────────────
// Constraint & Requirement Extraction Helpers
// ─────────────────────────────────────────────────────────────────────

function splitTopLevelSemicolons(text: string): string[] {
  const parts: string[] = [];
  let p = 0;
  let b = 0;
  let c = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(") p++;
    else if (ch === ")") p = Math.max(0, p - 1);
    else if (ch === "[") b++;
    else if (ch === "]") b = Math.max(0, b - 1);
    else if (ch === "{") c++;
    else if (ch === "}") c = Math.max(0, c - 1);
    else if (ch === ";" && p === 0 && b === 0 && c === 0) {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unwrapConstraintExpressions(db: QueryDB, entry: SymbolEntry): string[] {
  const raw = (db.cstText(entry.startOffset, entry.endOffset, entry) ?? "").trim();
  if (!raw) {
    const res = extractBodyResultExpressionText(db, entry);
    return res ? [res] : [];
  }

  // If `{ ... }` contains multiple semicolon-separated constraints, extract each separately
  const openBrace = raw.indexOf("{");
  const closeBrace = raw.lastIndexOf("}");
  if (openBrace !== -1 && closeBrace > openBrace) {
    const inner = raw.slice(openBrace + 1, closeBrace).trim();
    const stmts = splitTopLevelSemicolons(inner);
    if (stmts.length > 1) {
      const out: string[] = [];
      for (const st of stmts) {
        const cleaned = unwrapSysmlConstraintBodyCst(st);
        if (cleaned && !/^(?:doc|comment|in|out|inout|attribute|subject)\b/i.test(cleaned)) {
          out.push(cleaned);
        }
      }
      if (out.length > 0) return out;
    }
  }

  let unwrapped = unwrapSysmlConstraintBodyCst(raw);
  while (unwrapped) {
    const lower = unwrapped.toLowerCase();
    let stripped = false;
    for (const kw of ["public", "private", "protected", "require", "assume", "assert", "constraint"]) {
      if (lower.startsWith(kw) && unwrapped.length > kw.length) {
        const nextCh = unwrapped[kw.length]!;
        if (nextCh === " " || nextCh === "\t" || nextCh === "\r" || nextCh === "\n" || nextCh === "{") {
          unwrapped = unwrapped.slice(kw.length).trim();
          stripped = true;
          break;
        }
      }
    }
    if (!stripped) break;
  }
  if (unwrapped.startsWith("{") && unwrapped.endsWith("}")) {
    unwrapped = unwrapped.slice(1, -1).trim();
  }
  while (unwrapped.endsWith(";")) {
    unwrapped = unwrapped.slice(0, -1).trimEnd();
  }

  if (unwrapped) return [unwrapped];
  const fallback = extractBodyResultExpressionText(db, entry);
  return fallback ? [fallback] : [];
}

function classifyReqConstraintRole(
  db: QueryDB,
  child: SymbolEntry,
  parentReq: SymbolEntry,
): "assume" | "require" | "assert" | null {
  const raw = (db.cstText(child.startOffset, child.endOffset, child) ?? "").trim();
  const metaKind =
    typeof child.metadata?.["constraintKind"] === "string"
      ? (child.metadata["constraintKind"] as string).trim().toLowerCase()
      : "";

  if (metaKind === "assume") return "assume";
  if (metaKind === "require") return "require";
  if (metaKind === "assert") return "assert";

  const leaves = collectCstLeaves(parseSysmlSource(raw));
  let idx = 0;
  if (leaves[idx]?.text === "public" || leaves[idx]?.text === "private" || leaves[idx]?.text === "protected") {
    idx++;
  }
  const firstTok = leaves[idx]?.text.toLowerCase() ?? "";
  if (firstTok === "assume") return "assume";
  if (firstTok === "require") return "require";
  if (firstTok === "assert") return "assert";

  if (child.startOffset > parentReq.startOffset) {
    const lookbackStart = Math.max(parentReq.startOffset, child.startOffset - 48);
    const prefix = db.cstText(lookbackStart, child.startOffset, parentReq) ?? "";
    const m = /(?:^|[;{}])\s*(?:(?:public|private|protected)\s+)?(assume|require|assert)\s*$/i.exec(prefix);
    if (m?.[1]) {
      return m[1].toLowerCase() as "assume" | "require" | "assert";
    }
  }

  if (child.ruleName === "RequirementConstraintUsage") {
    const kind = getConstraintKind(db, child);
    return kind === "assume" ? "assume" : "require";
  }
  if (child.ruleName === "AssertConstraintUsage") return "assert";
  return null;
}

function getQualifiedSymbolName(db: QueryDB, sym: SymbolEntry): string {
  const parts: string[] = [];
  let cur: SymbolEntry | undefined = sym;
  let guard = 0;
  while (cur && guard++ < 32) {
    if (cur.name && cur.name !== "<anonymous>" && cur.name !== cur.ruleName) {
      parts.push(stripSurroundingQuotes(cur.name));
    }
    cur = cur.parentId !== null ? db.symbol(cur.parentId) : undefined;
  }
  return parts.reverse().join("::");
}

function isInsideRequirement(db: QueryDB, entry: SymbolEntry): boolean {
  let pid = entry.parentId;
  let guard = 0;
  while (pid !== null && guard++ < 16) {
    const p = db.symbol(pid);
    if (!p) break;
    if (p.ruleName === "RequirementDefinition" || p.ruleName === "RequirementUsage") return true;
    pid = p.parentId;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────
// 1. Compositional Assume-Guarantee + Exact-Rational Refinement
// ─────────────────────────────────────────────────────────────────────

export interface ExtractSysmlContractsOptions {
  scopeFilter?: string | undefined;
  includeEmpty?: boolean | undefined;
}

/**
 * Extracts `requirement def` / `requirement` contracts with their `assume` (`assumptions`)
 * and `require` (`guarantees`) clauses into `TaggedAssumeGuaranteeContract` entries (`domain: "sysml"`).
 */
export function extractSysmlAssumeGuaranteeContracts(
  db: QueryDB,
  options: ExtractSysmlContractsOptions = {},
): TaggedAssumeGuaranteeContract[] {
  const contracts: TaggedAssumeGuaranteeContract[] = [];
  const entries = db.allEntries();

  for (const entry of entries) {
    if (entry.resourceId?.startsWith("sysml2://stdlib/")) continue;
    if (entry.ruleName !== "RequirementDefinition" && entry.ruleName !== "RequirementUsage") continue;

    const fqn = getQualifiedSymbolName(db, entry);
    const displayName =
      entry.name && entry.name !== "<anonymous>" && entry.name !== entry.ruleName
        ? stripSurroundingQuotes(entry.name)
        : fqn || `${entry.ruleName}_${entry.id}`;

    if (options.scopeFilter && !fqn.includes(options.scopeFilter) && !displayName.includes(options.scopeFilter)) {
      continue;
    }

    const assumptions: string[] = [];
    const guarantees: string[] = [];

    for (const child of db.childrenOf(entry.id)) {
      if (
        child.ruleName !== "RequirementConstraintUsage" &&
        child.ruleName !== "ConstraintUsage" &&
        child.ruleName !== "AssertConstraintUsage"
      ) {
        continue;
      }
      const role = classifyReqConstraintRole(db, child, entry);
      if (!role) continue;
      const exprs = unwrapConstraintExpressions(db, child);
      for (const expr of exprs) {
        if (role === "assume") {
          assumptions.push(expr);
        } else {
          guarantees.push(expr);
        }
      }
    }

    if (!options.includeEmpty && assumptions.length === 0 && guarantees.length === 0) {
      continue;
    }

    const inputVars = new Set<string>();
    for (const a of assumptions) {
      for (const id of collectExpressionIdentifiers(parseKermlExpression(a))) {
        if (!id.includes("::")) inputVars.add(id);
      }
    }
    const outputVars = new Set<string>();
    for (const g of guarantees) {
      for (const id of collectExpressionIdentifiers(parseKermlExpression(g))) {
        if (!id.includes("::")) outputVars.add(id);
      }
    }

    contracts.push({
      name: displayName,
      assumptions,
      guarantees,
      inputs: Array.from(inputVars),
      outputs: Array.from(outputVars),
      domain: "sysml",
      isSourceCertifiedSafe: true,
      sourceRigor: "rigorous",
    });
  }

  return contracts;
}

type StrictnessOp = "<=" | "<" | ">=" | ">";

interface LinearAtom {
  coeffs: Map<string, Rational>;
  op: StrictnessOp;
  rhs: Rational;
  rawExpr: string;
}

function splitTopLevelConjuncts(expr: string): string[] {
  try {
    const ast = parseKermlExpression(expr);
    const out: string[] = [];
    const visit = (n: SysML2ExprAst) => {
      if (n.kind === "BinaryExpr" && n.op === "and") {
        visit(n.left);
        visit(n.right);
      } else {
        out.push(formatSysML2Expr(n));
      }
    };
    visit(ast);
    return out;
  } catch {
    return [expr];
  }
}

function parseLinearAtomsFromClause(expr: string, db?: QueryDB): LinearAtom[] | null {
  let ast: SysML2ExprAst;
  try {
    ast = parseKermlExpression(expr);
  } catch {
    return null;
  }

  const atoms: LinearAtom[] = [];
  const visit = (node: SysML2ExprAst, negated: boolean): boolean => {
    if (node.kind === "UnaryExpr" && node.op === "not") {
      return visit(node.operand, !negated);
    }
    if (node.kind === "BinaryExpr" && !negated && node.op === "and") {
      return visit(node.left, false) && visit(node.right, false);
    }
    if (node.kind === "BinaryExpr" && negated && node.op === "or") {
      return visit(node.left, true) && visit(node.right, true);
    }
    if (
      node.kind === "BinaryExpr" &&
      (node.op === "<=" || node.op === "<" || node.op === ">=" || node.op === ">" || node.op === "==")
    ) {
      let op = node.op;
      if (negated) {
        if (op === "==") return false;
        op = op === "<=" ? ">" : op === "<" ? ">=" : op === ">=" ? "<" : "<=";
      }
      const lLin = linearizeAstToExactRational(node.left, { db });
      const rLin = linearizeAstToExactRational(node.right, { db });
      if (!lLin || !rLin) return false;

      const diff = new Map<string, Rational>(lLin.terms);
      for (const [k, v] of rLin.terms) {
        const next = (diff.get(k) ?? Rational.ZERO).sub(v);
        if (next.isZero()) diff.delete(k);
        else diff.set(k, next);
      }
      const rhs = rLin.constant.sub(lLin.constant);
      const raw = formatSysML2Expr(node);
      if (op === "==") {
        atoms.push({ coeffs: diff, op: "<=", rhs, rawExpr: raw });
        atoms.push({ coeffs: new Map(diff), op: ">=", rhs, rawExpr: raw });
      } else {
        atoms.push({ coeffs: diff, op, rhs, rawExpr: raw });
      }
      return true;
    }
    return false;
  };

  if (!visit(ast, false)) return null;
  return atoms;
}

function atomToExactLraConstraint(atom: LinearAtom, litId: number): ExactLraConstraint {
  const coeffs: Record<string, Rational> = {};
  for (const [k, v] of atom.coeffs) {
    coeffs[k] = v;
  }
  return { coeffs, op: atom.op, rhs: atom.rhs, litId };
}

function negateLinearAtom(atom: LinearAtom): LinearAtom {
  const negOp: StrictnessOp = atom.op === "<=" ? ">" : atom.op === "<" ? ">=" : atom.op === ">=" ? "<" : "<=";
  return {
    coeffs: new Map(atom.coeffs),
    op: negOp,
    rhs: atom.rhs,
    rawExpr: `not (${atom.rawExpr})`,
  };
}

function toCanonicalUpperForm(atom: LinearAtom): { coeffs: Map<string, Rational>; rhs: Rational; strict: boolean } {
  if (atom.op === "<=" || atom.op === "<") {
    return { coeffs: new Map(atom.coeffs), rhs: atom.rhs, strict: atom.op === "<" };
  }
  const coeffs = new Map<string, Rational>();
  for (const [k, v] of atom.coeffs) coeffs.set(k, v.neg());
  return { coeffs, rhs: atom.rhs.neg(), strict: atom.op === ">" };
}

/**
 * Exact-rational Fourier-Motzkin projection of linear inequalities onto a target variable `targetVar`,
 * returning tightest lower and upper bounds entailed by the constraints.
 */
function projectExactBoundsOnVar(
  atoms: readonly LinearAtom[],
  targetVar: string,
): {
  lo: { val: Rational; strict: boolean } | null;
  hi: { val: Rational; strict: boolean } | null;
} {
  let current = atoms.map(toCanonicalUpperForm);
  const allOtherVars = new Set<string>();
  for (const ineq of current) {
    for (const v of ineq.coeffs.keys()) {
      if (v !== targetVar) allOtherVars.add(v);
    }
  }

  for (const elimVar of allOtherVars) {
    const pos: typeof current = [];
    const neg: typeof current = [];
    const zero: typeof current = [];
    for (const ineq of current) {
      const c = ineq.coeffs.get(elimVar);
      if (!c || c.isZero()) zero.push(ineq);
      else if (c.isPositive()) pos.push(ineq);
      else neg.push(ineq);
    }
    const next = [...zero];
    for (const p of pos) {
      const cp = p.coeffs.get(elimVar)!;
      for (const n of neg) {
        const cn = n.coeffs.get(elimVar)!.abs();
        const combined = new Map<string, Rational>();
        for (const [k, v] of p.coeffs) {
          if (k === elimVar) continue;
          const val = v.mul(cn);
          if (!val.isZero()) combined.set(k, val);
        }
        for (const [k, v] of n.coeffs) {
          if (k === elimVar) continue;
          const val = (combined.get(k) ?? Rational.ZERO).add(v.mul(cp));
          if (val.isZero()) combined.delete(k);
          else combined.set(k, val);
        }
        next.push({
          coeffs: combined,
          rhs: p.rhs.mul(cn).add(n.rhs.mul(cp)),
          strict: p.strict || n.strict,
        });
        if (next.length > 128) break;
      }
      if (next.length > 128) break;
    }
    current = next;
  }

  let lo: { val: Rational; strict: boolean } | null = null;
  let hi: { val: Rational; strict: boolean } | null = null;

  for (const ineq of current) {
    const c = ineq.coeffs.get(targetVar);
    if (!c || c.isZero()) continue;
    const bound = ineq.rhs.div(c);
    if (c.isPositive()) {
      // targetVar <= bound (or <)
      if (!hi || bound.cmp(hi.val) < 0 || (bound.equals(hi.val) && ineq.strict && !hi.strict)) {
        hi = { val: bound, strict: ineq.strict };
      }
    } else {
      // targetVar >= bound (or >)
      if (!lo || bound.cmp(lo.val) > 0 || (bound.equals(lo.val) && ineq.strict && !lo.strict)) {
        lo = { val: bound, strict: ineq.strict };
      }
    }
  }

  return { lo, hi };
}

function formatLinearCombination(coeffs: ReadonlyMap<string, Rational>): string {
  const parts: string[] = [];
  for (const [varName, coeff] of coeffs) {
    if (coeff.isZero()) continue;
    const isFirst = parts.length === 0;
    const isNeg = coeff.isNegative();
    const absC = coeff.abs();
    const magStr = absC.equals(Rational.ONE) ? varName : `${absC.format("exact")} * ${varName}`;
    if (isFirst) {
      parts.push(isNeg ? `-${magStr}` : magStr);
    } else {
      parts.push(isNeg ? ` - ${magStr}` : ` + ${magStr}`);
    }
  }
  return parts.length > 0 ? parts.join("") : "0";
}

function formatLinearAtomCanonical(atom: LinearAtom): string {
  if (atom.coeffs.size === 1) {
    const first = Array.from(atom.coeffs.entries())[0];
    if (first) {
      const [varName, coeff] = first;
      const bound = atom.rhs.div(coeff);
      let op = atom.op;
      if (coeff.isNegative()) {
        op = op === "<=" ? ">=" : op === ">=" ? "<=" : op === "<" ? ">" : "<";
      }
      return `${varName} ${op} ${bound.format("exact")}`;
    }
  }
  return `${formatLinearCombination(atom.coeffs)} ${atom.op} ${atom.rhs.format("exact")}`;
}

export interface SynthesizedInterfaceRefinement {
  producerComponent: string;
  consumerComponent: string;
  variable: string;
  operator: "<=" | "<" | ">=" | ">" | "linear";
  requiredBound: string;
  currentProducerBound: string;
  suggestedContractClause: string;
  requiredBoundValue?: Rational | undefined;
  currentProducerBoundValue?: Rational | undefined;
  /** Signed exact `Rational` margin (< 0 indicates violation deficit). */
  margin: Rational;
  /** Exact `Rational` counterexample witness value from `ExactLraSimplexSolver`. */
  witnessValue?: Rational | undefined;
  /** True if `producer.guarantees /\ suggestedContractClause` remains satisfiable. */
  isProducerRefinable: boolean;
  obligationKind: "compatibility" | "refinement";
  reason: string;
}

export interface PolyglotAssumeGuaranteeOptions extends MultiDomainCompositionOptions {
  scopeFilter?: string | undefined;
  systemContract?: AssumeGuaranteeContract | undefined;
  systemContractName?: string | undefined;
  systemName?: string | undefined;
  environmentAssumptions?: string[] | undefined;
  systemGuarantees?: string[] | undefined;
  db?: QueryDB | undefined;
}

export interface PolyglotAssumeGuaranteeResult {
  certified: boolean;
  isCertifiedSafe: boolean;
  systemContract: TaggedAssumeGuaranteeContract;
  sysmlContracts: TaggedAssumeGuaranteeContract[];
  externalContracts: TaggedAssumeGuaranteeContract[];
  compositionProof: CompositionalProofResult;
  multiDomainResult: MultiDomainCompositionResult;
  refinements: SynthesizedInterfaceRefinement[];
  summary: string;
}

function collectVarsFromClauses(clauses: readonly string[]): Set<string> {
  const vars = new Set<string>();
  for (const cl of clauses) {
    try {
      const ast = parseKermlExpression(cl);
      for (const id of collectExpressionIdentifiers(ast)) {
        if (!id.includes("::")) vars.add(id);
      }
    } catch {
      // ignore unparseable clause
    }
  }
  return vars;
}

function selectSystemAndSubsystems(
  sysmlContracts: TaggedAssumeGuaranteeContract[],
  externalContracts: TaggedAssumeGuaranteeContract[],
  options: PolyglotAssumeGuaranteeOptions,
): {
  systemContract: TaggedAssumeGuaranteeContract;
  subsystems: TaggedAssumeGuaranteeContract[];
} {
  if (options.systemContract) {
    const sys: TaggedAssumeGuaranteeContract = {
      ...options.systemContract,
      domain: "sysml",
    };
    const rest = sysmlContracts.filter((c) => c.name !== sys.name);
    return { systemContract: sys, subsystems: [...rest, ...externalContracts] };
  }

  if (options.systemContractName) {
    const match = sysmlContracts.find((c) => c.name === options.systemContractName);
    if (match) {
      return {
        systemContract: match,
        subsystems: [...sysmlContracts.filter((c) => c !== match), ...externalContracts],
      };
    }
  }

  const extGuaranteedVars = collectVarsFromClauses(externalContracts.flatMap((c) => c.guarantees));
  const candidates: TaggedAssumeGuaranteeContract[] = [];

  for (const sc of sysmlContracts) {
    const assumedVars = collectVarsFromClauses(sc.assumptions);
    const guaranteedVars = collectVarsFromClauses(sc.guarantees);
    const otherSysmlGuaranteed = collectVarsFromClauses(
      sysmlContracts.filter((o) => o !== sc).flatMap((o) => o.guarantees),
    );

    let assumesInternalOutput = false;
    for (const av of assumedVars) {
      if (extGuaranteedVars.has(av) || otherSysmlGuaranteed.has(av)) {
        assumesInternalOutput = true;
        break;
      }
    }
    if (assumesInternalOutput) continue;

    let guaranteesProducedByPeers = false;
    for (const gv of guaranteedVars) {
      if (extGuaranteedVars.has(gv) || otherSysmlGuaranteed.has(gv)) {
        guaranteesProducedByPeers = true;
        break;
      }
    }
    if (guaranteesProducedByPeers) {
      candidates.push(sc);
    }
  }

  if (candidates.length > 0) {
    const chosen = candidates.find((c) => /system/i.test(c.name)) ?? candidates[0]!;
    return {
      systemContract: chosen,
      subsystems: [...sysmlContracts.filter((c) => c !== chosen), ...externalContracts],
    };
  }

  return {
    systemContract: {
      name: options.systemName ?? "PolyglotSystem",
      assumptions: options.environmentAssumptions ?? [],
      guarantees: options.systemGuarantees ?? [],
      domain: "sysml",
      isSourceCertifiedSafe: true,
      sourceRigor: "rigorous",
    },
    subsystems: [...sysmlContracts, ...externalContracts],
  };
}

function synthesizeLinearRefinement(
  reqAtom: LinearAtom,
  premisesByComponent: ReadonlyArray<{ component: string; atoms: LinearAtom[] }>,
  consumerComponent: string,
  obligationKind: "compatibility" | "refinement",
  witnessModel: Map<string, Rational>,
): SynthesizedInterfaceRefinement {
  const reqVars = Array.from(reqAtom.coeffs.keys());

  if (reqVars.length === 1) {
    const varName = reqVars[0]!;
    const coeff = reqAtom.coeffs.get(varName)!;
    const reqThreshold = reqAtom.rhs.div(coeff);
    let op: StrictnessOp = reqAtom.op;
    if (coeff.isNegative()) {
      op = op === "<=" ? ">=" : op === ">=" ? "<=" : op === "<" ? ">" : "<";
    }

    // Find producer component whose guarantees mention `varName` (preferring one that violates `reqAtom`)
    let chosenProducer = premisesByComponent.find(
      (p) => p.component !== consumerComponent && p.atoms.some((a) => a.coeffs.has(varName)),
    );
    if (!chosenProducer) {
      chosenProducer = premisesByComponent.find((p) => p.component !== consumerComponent) ?? {
        component: "environment",
        atoms: [],
      };
    }

    const proj = projectExactBoundsOnVar(chosenProducer.atoms, varName);
    const witnessVal = witnessModel.get(varName);
    const reqClause = `${varName} ${op} ${reqThreshold.format("exact")}`;

    let currentBoundStr: string;
    let currentBoundVal: Rational | undefined;
    let margin: Rational;

    if (op === "<=" || op === "<") {
      if (proj.hi) {
        currentBoundVal = proj.hi.val;
        currentBoundStr = `${varName} ${proj.hi.strict ? "<" : "<="} ${proj.hi.val.format("exact")}`;
        margin = reqThreshold.sub(proj.hi.val);
      } else {
        currentBoundStr = "unbounded (+∞)";
        margin = witnessVal ? reqThreshold.sub(witnessVal) : Rational.NEG_ONE;
      }
    } else {
      if (proj.lo) {
        currentBoundVal = proj.lo.val;
        currentBoundStr = `${varName} ${proj.lo.strict ? ">" : ">="} ${proj.lo.val.format("exact")}`;
        margin = proj.lo.val.sub(reqThreshold);
      } else {
        currentBoundStr = "unbounded (-∞)";
        margin = witnessVal ? witnessVal.sub(reqThreshold) : Rational.NEG_ONE;
      }
    }

    // Check if producer guarantees + suggested clause remains SAT
    const refSolver = new ExactLraSimplexSolver();
    let lid = 1;
    for (const a of chosenProducer.atoms) {
      refSolver.assertConstraint(atomToExactLraConstraint(a, lid++));
    }
    refSolver.assertConstraint(atomToExactLraConstraint(reqAtom, lid++));
    const isProducerRefinable = refSolver.checkSat().isSat;

    return {
      producerComponent: chosenProducer.component,
      consumerComponent,
      variable: varName,
      operator: op,
      requiredBound: reqClause,
      currentProducerBound: currentBoundStr,
      suggestedContractClause: reqClause,
      requiredBoundValue: reqThreshold,
      ...(currentBoundVal !== undefined ? { currentProducerBoundValue: currentBoundVal } : {}),
      margin,
      ...(witnessVal !== undefined ? { witnessValue: witnessVal } : {}),
      isProducerRefinable,
      obligationKind,
      reason:
        `Producer '${chosenProducer.component}' (${currentBoundStr}) fails to satisfy ` +
        `consumer '${consumerComponent}' requirement '${reqClause}' (exact margin = ${margin.format("exact")}).`,
    };
  }

  // Multi-variable linear Craig-style halfspace refinement
  let chosenProducer = premisesByComponent.find(
    (p) => p.component !== consumerComponent && p.atoms.some((a) => reqVars.some((rv) => a.coeffs.has(rv))),
  );
  if (!chosenProducer) {
    chosenProducer = premisesByComponent.find((p) => p.component !== consumerComponent) ?? {
      component: "environment",
      atoms: [],
    };
  }

  const producerVars = new Set<string>();
  for (const a of chosenProducer.atoms) {
    for (const v of a.coeffs.keys()) producerVars.add(v);
  }
  const sharedVars = reqVars.filter((v) => producerVars.has(v));
  const nonSharedVars = reqVars.filter((v) => !producerVars.has(v));

  // Evaluate LHS at witnessModel: lhsVal = sum(c_i * witness[x_i])
  let lhsWitness = Rational.ZERO;
  for (const [k, c] of reqAtom.coeffs) {
    const wv = witnessModel.get(k) ?? Rational.ZERO;
    lhsWitness = lhsWitness.add(c.mul(wv));
  }
  const margin = reqAtom.op === "<=" || reqAtom.op === "<" ? reqAtom.rhs.sub(lhsWitness) : lhsWitness.sub(reqAtom.rhs);

  // Project onto shared interface variables by substituting non-shared witness values
  let interpolantClause: string;
  if (sharedVars.length > 0 && nonSharedVars.length > 0) {
    const sharedCoeffs = new Map<string, Rational>();
    let adjRhs = reqAtom.rhs;
    for (const [k, c] of reqAtom.coeffs) {
      if (producerVars.has(k)) {
        sharedCoeffs.set(k, c);
      } else {
        adjRhs = adjRhs.sub(c.mul(witnessModel.get(k) ?? Rational.ZERO));
      }
    }
    interpolantClause = formatLinearAtomCanonical({
      coeffs: sharedCoeffs,
      op: reqAtom.op,
      rhs: adjRhs,
      rawExpr: reqAtom.rawExpr,
    });
  } else {
    interpolantClause = formatLinearAtomCanonical(reqAtom);
  }

  const refSolver = new ExactLraSimplexSolver();
  let lid = 1;
  for (const a of chosenProducer.atoms) {
    refSolver.assertConstraint(atomToExactLraConstraint(a, lid++));
  }
  refSolver.assertConstraint(atomToExactLraConstraint(reqAtom, lid++));
  const isProducerRefinable = refSolver.checkSat().isSat;

  const reqBoundStr = formatLinearAtomCanonical(reqAtom);
  return {
    producerComponent: chosenProducer.component,
    consumerComponent,
    variable: (sharedVars.length > 0 ? sharedVars : reqVars).join(", "),
    operator: "linear",
    requiredBound: reqBoundStr,
    currentProducerBound:
      chosenProducer.atoms.length > 0 ? chosenProducer.atoms.map(formatLinearAtomCanonical).join(" and ") : "unbounded",
    suggestedContractClause: interpolantClause,
    margin,
    isProducerRefinable,
    obligationKind,
    reason:
      `Producer '${chosenProducer.component}' fails linear interface obligation '${reqBoundStr}' ` +
      `for '${consumerComponent}' (exact margin = ${margin.format("exact")}).`,
  };
}

function checkLinearEntailmentExact(
  premises: ReadonlyArray<{ component: string; atoms: LinearAtom[] }>,
  targetAtoms: readonly LinearAtom[],
): { entailed: boolean; violatedAtom?: LinearAtom; witness?: Map<string, Rational> } {
  for (const target of targetAtoms) {
    const solver = new ExactLraSimplexSolver();
    let litId = 1;
    for (const p of premises) {
      for (const a of p.atoms) {
        solver.assertConstraint(atomToExactLraConstraint(a, litId++));
      }
    }
    solver.assertConstraint(atomToExactLraConstraint(negateLinearAtom(target), litId++));
    const res = solver.checkSat();
    if (res.isSat) {
      return {
        entailed: false,
        violatedAtom: target,
        witness: res.model ?? new Map(),
      };
    }
  }
  return { entailed: true };
}

/**
 * Composes SysML v2 requirement contracts extracted from `db` with external multi-domain
 * contracts (`modelica`, `cad_fea`, `psse`, `pscad`, `c`, `fortran`, etc.).
 *
 * Uses both `MultiDomainContractBridge.verifyMultiDomainComposition` (`ContractAlgebra`)
 * and exact-rational `ExactLraSimplexSolver` verification. When composition fails on an
 * assume/guarantee mismatch for shared linear numeric variables, synthesizes exact-rational
 * Craig-style interface refinements (`SynthesizedInterfaceRefinement`).
 */
export function verifyPolyglotAssumeGuarantee(
  db: QueryDB,
  externalContracts: MultiDomainContractInput[],
  options: PolyglotAssumeGuaranteeOptions = {},
): PolyglotAssumeGuaranteeResult {
  const sysmlContracts = extractSysmlAssumeGuaranteeContracts(db, {
    scopeFilter: options.scopeFilter,
  });
  const normalizedExternal = externalContracts.map((c) => MultiDomainContractBridge.normalizeContractInput(c));

  const { systemContract, subsystems } = selectSystemAndSubsystems(sysmlContracts, normalizedExternal, options);

  const toSiContract = (c: TaggedAssumeGuaranteeContract): TaggedAssumeGuaranteeContract => ({
    ...c,
    assumptions: c.assumptions.map((a) => normalizeClauseUnitsToSi(a, db)),
    guarantees: c.guarantees.map((g) => normalizeClauseUnitsToSi(g, db)),
  });

  const siSystem = toSiContract(systemContract);
  const siSubsystems = subsystems.map(toSiContract);

  const multiDomainResult = MultiDomainContractBridge.verifyMultiDomainComposition(siSystem, siSubsystems, options);

  // Parse exact-rational linear atoms for every contract
  const parseContractAtoms = (clauses: readonly string[]): LinearAtom[] => {
    const out: LinearAtom[] = [];
    for (const cl of clauses) {
      for (const sub of splitTopLevelConjuncts(cl)) {
        const parsed = parseLinearAtomsFromClause(sub, db);
        if (parsed) out.push(...parsed);
      }
    }
    return out;
  };

  const sysAssumptionAtoms = parseContractAtoms(systemContract.assumptions);
  const subsystemGuaranteeAtoms = new Map<string, LinearAtom[]>();
  const subsystemAssumptionAtoms = new Map<string, LinearAtom[]>();
  for (const sub of subsystems) {
    subsystemGuaranteeAtoms.set(sub.name, parseContractAtoms(sub.guarantees));
    subsystemAssumptionAtoms.set(sub.name, parseContractAtoms(sub.assumptions));
  }

  const refinements: SynthesizedInterfaceRefinement[] = [];
  const seenRefinementKeys = new Set<string>();

  const pushRefinement = (ref: SynthesizedInterfaceRefinement) => {
    const key = `${ref.obligationKind}|${ref.producerComponent}|${ref.consumerComponent}|${ref.suggestedContractClause}`;
    if (!seenRefinementKeys.has(key)) {
      seenRefinementKeys.add(key);
      refinements.push(ref);
    }
  };

  // 1. Check compatibility: (A_sys /\ \bigwedge_{j != i} G_j) => A_i
  for (const consumer of subsystems) {
    const premises: { component: string; atoms: LinearAtom[] }[] = [];
    if (sysAssumptionAtoms.length > 0) {
      premises.push({ component: systemContract.name, atoms: sysAssumptionAtoms });
    }
    for (const peer of subsystems) {
      if (peer.name === consumer.name) continue;
      const gAtoms = subsystemGuaranteeAtoms.get(peer.name) ?? [];
      if (gAtoms.length > 0) {
        premises.push({ component: peer.name, atoms: gAtoms });
      }
    }

    const consumerAtoms = subsystemAssumptionAtoms.get(consumer.name) ?? [];
    for (const cAtom of consumerAtoms) {
      const check = checkLinearEntailmentExact(premises, [cAtom]);
      if (!check.entailed && check.violatedAtom) {
        pushRefinement(
          synthesizeLinearRefinement(
            check.violatedAtom,
            premises,
            consumer.name,
            "compatibility",
            check.witness ?? new Map(),
          ),
        );
      }
    }
  }

  // 2. Check refinement: (A_sys /\ \bigwedge_i G_i) => G_sys
  const allPremises: { component: string; atoms: LinearAtom[] }[] = [];
  if (sysAssumptionAtoms.length > 0) {
    allPremises.push({ component: systemContract.name, atoms: sysAssumptionAtoms });
  }
  for (const peer of subsystems) {
    const gAtoms = subsystemGuaranteeAtoms.get(peer.name) ?? [];
    if (gAtoms.length > 0) {
      allPremises.push({ component: peer.name, atoms: gAtoms });
    }
  }
  const sysGuaranteeAtoms = parseContractAtoms(systemContract.guarantees);
  for (const gAtom of sysGuaranteeAtoms) {
    const check = checkLinearEntailmentExact(allPremises, [gAtom]);
    if (!check.entailed && check.violatedAtom) {
      pushRefinement(
        synthesizeLinearRefinement(
          check.violatedAtom,
          allPremises,
          systemContract.name,
          "refinement",
          check.witness ?? new Map(),
        ),
      );
    }
  }

  const certified = multiDomainResult.isCertifiedSafe && refinements.length === 0;
  const summary = certified
    ? `Polyglot Assume-Guarantee composition CERTIFIED SAFE across [${multiDomainResult.domainsEvaluated.join(", ")}] with zero exact-rational interface deficits.`
    : `Polyglot Assume-Guarantee composition FALSIFIED (${refinements.length} exact-rational interface refinement(s) synthesized).`;

  return {
    certified,
    isCertifiedSafe: certified,
    systemContract,
    sysmlContracts,
    externalContracts: normalizedExternal,
    compositionProof: multiDomainResult.compositionProof,
    multiDomainResult,
    refinements,
    summary,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 2. Uncertain Parameter Box Bridge (`--ranges` -> Flowpipe / UQ)
// ─────────────────────────────────────────────────────────────────────

export interface UncertainParameterBoxOptions {
  scopeFilter?: string | undefined;
  valueUnits?: "si" | "as-written" | undefined;
}

export interface UncertainParamInterval {
  name: string;
  kind: PropagatedDomain["kind"];
  lo?: number | undefined;
  hi?: number | undefined;
  loExact?: Rational | undefined;
  hiExact?: Rational | undefined;
  unitDisplay?: string | undefined;
  dimension?: DimensionVector | undefined;
  isInteger: boolean;
  isEmpty: boolean;
  isBounded: boolean;
  domain: PropagatedDomain;
}

export interface UncertainParameterBox {
  variables: Record<string, UncertainParamInterval>;
  emptyVariables: string[];
  hasEmptyDomain: boolean;
  valueUnits: "si" | "as-written";
  report: ModelVerifyReport;
}

function dimensionToCoherentSiUnit(dim: DimensionVector): string | undefined {
  if (areDimensionsEqual(dim, LENGTH)) return "m";
  if (areDimensionsEqual(dim, MASS)) return "kg";
  if (areDimensionsEqual(dim, TIME)) return "s";
  if (areDimensionsEqual(dim, CURRENT)) return "A";
  if (areDimensionsEqual(dim, TEMPERATURE)) return "K";
  if (areDimensionsEqual(dim, AREA)) return "m2";
  if (areDimensionsEqual(dim, VOLUME)) return "m3";
  if (areDimensionsEqual(dim, VELOCITY)) return "m/s";
  if (areDimensionsEqual(dim, ACCELERATION)) return "m/s2";
  if (areDimensionsEqual(dim, FORCE)) return "N";
  if (areDimensionsEqual(dim, PRESSURE)) return "Pa";
  if (areDimensionsEqual(dim, ENERGY)) return "J";
  if (areDimensionsEqual(dim, POWER)) return "W";
  if (areDimensionsEqual(dim, VOLTAGE)) return "V";
  if (areDimensionsEqual(dim, FREQUENCY)) return "Hz";
  if (areDimensionsEqual(dim, LUMINOUS_INTENSITY)) return "cd";
  return undefined;
}

function collectConstraintQuantityDimensions(
  db: QueryDB,
  constraints: readonly { expression: string }[],
): Map<string, DimensionVector> {
  const varDims = new Map<string, DimensionVector>();

  const extractUnits = (node: SysML2ExprAst): DimensionVector | undefined => {
    if (node.kind === "QuantityExpr") {
      return computeExactUnitScale(node.unitText, db)?.dimension;
    }
    if (node.kind === "UnaryExpr") return extractUnits(node.operand);
    if (node.kind === "BinaryExpr") {
      if (node.op === "+" || node.op === "-") {
        return extractUnits(node.left) ?? extractUnits(node.right);
      }
      if (node.op === "<=" || node.op === "<" || node.op === ">=" || node.op === ">" || node.op === "==") {
        const lDim = extractUnits(node.left);
        const rDim = extractUnits(node.right);
        if (node.left.kind === "Identifier" && rDim && !varDims.has(node.left.name)) {
          varDims.set(node.left.name, rDim);
        }
        if (node.right.kind === "Identifier" && lDim && !varDims.has(node.right.name)) {
          varDims.set(node.right.name, lDim);
        }
      }
    }
    return undefined;
  };

  for (const c of constraints) {
    try {
      const ast = parseKermlExpression(c.expression);
      const walk = (n: SysML2ExprAst) => {
        if (n.kind === "BinaryExpr") {
          extractUnits(n);
          walk(n.left);
          walk(n.right);
        } else if (n.kind === "UnaryExpr") {
          walk(n.operand);
        } else if (n.kind === "ConditionalExpr") {
          walk(n.condition);
          walk(n.thenExpr);
          walk(n.elseExpr);
        }
      };
      walk(ast);
    } catch {
      // ignore unparseable expressions
    }
  }

  return varDims;
}

function inferSymbolDimension(db: QueryDB, varName: string): DimensionVector | undefined {
  const leafName = varName.includes(".") ? varName.split(".").pop()! : varName;
  const candidates = db.byName(leafName) ?? [];
  for (const sym of candidates) {
    if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
    const typeSpec = sym.metadata?.["typeSpecifier"];
    if (typeof typeSpec === "string" && typeSpec.trim()) {
      const dim = resolveTypeDimension(db, typeSpec.trim());
      if (dim) return dim;
    }
    for (const ch of db.childrenOf(sym.id)) {
      if (ch.ruleName === "OwnedFeatureTyping" && ch.name) {
        const dim = resolveTypeDimension(db, ch.name);
        if (dim) return dim;
      }
    }
  }
  return undefined;
}

/**
 * Runs exact-rational interval constraint propagation (`verifyModelConstraints` with
 * `{ ranges: true, solve: false, valueUnits: "si" }`) and exports each variable's
 * `PropagatedDomain` as an uncertain parameter box suitable for continuous DAE flowpipe
 * reachability or uncertainty quantification (UQ).
 */
export async function buildUncertainParameterBoxFromSysml(
  db: QueryDB,
  options: UncertainParameterBoxOptions = {},
): Promise<UncertainParameterBox> {
  const valueUnits = options.valueUnits ?? "si";
  const report = await verifyModelConstraints(db, {
    ranges: true,
    solve: false,
    valueUnits,
    ...(options.scopeFilter ? { scopeFilter: options.scopeFilter } : {}),
  });

  const inferredDims = collectConstraintQuantityDimensions(db, report.constraints);
  const variables: Record<string, UncertainParamInterval> = {};
  const emptyVariables: string[] = [];

  for (const [name, dom] of report.narrowedRanges.entries()) {
    if (dom.kind === "empty") {
      emptyVariables.push(name);
      variables[name] = {
        name,
        kind: "empty",
        isInteger: false,
        isEmpty: true,
        isBounded: false,
        domain: dom,
      };
      continue;
    }

    if (dom.kind === "real") {
      const loExact = dom.lo.kind === "fin" ? dom.lo.value : undefined;
      const hiExact = dom.hi.kind === "fin" ? dom.hi.value : undefined;
      const lo = loExact !== undefined ? loExact.toNumber() : undefined;
      const hi = hiExact !== undefined ? hiExact.toNumber() : undefined;
      const dim = dom.dimension ?? inferredDims.get(name) ?? inferSymbolDimension(db, name);
      const unitDisplay =
        valueUnits === "si" ? ((dim ? dimensionToCoherentSiUnit(dim) : undefined) ?? dom.unitDisplay) : dom.unitDisplay;

      variables[name] = {
        name,
        kind: "real",
        ...(lo !== undefined ? { lo } : {}),
        ...(hi !== undefined ? { hi } : {}),
        ...(loExact !== undefined ? { loExact } : {}),
        ...(hiExact !== undefined ? { hiExact } : {}),
        ...(unitDisplay !== undefined ? { unitDisplay } : {}),
        ...(dim !== undefined ? { dimension: dim } : {}),
        isInteger: false,
        isEmpty: false,
        isBounded: loExact !== undefined && hiExact !== undefined,
        domain: dom,
      };
      continue;
    }

    if (dom.kind === "int") {
      const loExact = dom.lo !== null ? new Rational(dom.lo, 1n, true) : undefined;
      const hiExact = dom.hi !== null ? new Rational(dom.hi, 1n, true) : undefined;
      const lo = loExact !== undefined ? loExact.toNumber() : undefined;
      const hi = hiExact !== undefined ? hiExact.toNumber() : undefined;

      variables[name] = {
        name,
        kind: "int",
        ...(lo !== undefined ? { lo } : {}),
        ...(hi !== undefined ? { hi } : {}),
        ...(loExact !== undefined ? { loExact } : {}),
        ...(hiExact !== undefined ? { hiExact } : {}),
        isInteger: true,
        isEmpty: false,
        isBounded: loExact !== undefined && hiExact !== undefined,
        domain: dom,
      };
      continue;
    }

    if (dom.kind === "bool") {
      const isEmpty = !dom.canBeTrue && !dom.canBeFalse;
      const loExact = isEmpty ? undefined : dom.canBeFalse ? Rational.ZERO : Rational.ONE;
      const hiExact = isEmpty ? undefined : dom.canBeTrue ? Rational.ONE : Rational.ZERO;
      if (isEmpty) emptyVariables.push(name);

      variables[name] = {
        name,
        kind: "bool",
        ...(loExact !== undefined ? { lo: loExact.toNumber(), loExact } : {}),
        ...(hiExact !== undefined ? { hi: hiExact.toNumber(), hiExact } : {}),
        isInteger: true,
        isEmpty,
        isBounded: !isEmpty,
        domain: dom,
      };
      continue;
    }

    // enum
    const isEmpty = dom.literals.size === 0;
    if (isEmpty) emptyVariables.push(name);
    variables[name] = {
      name,
      kind: "enum",
      isInteger: false,
      isEmpty,
      isBounded: false,
      domain: dom,
    };
  }

  return {
    variables,
    emptyVariables,
    hasEmptyDomain: emptyVariables.length > 0,
    valueUnits,
    report,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 3. SysML v2 Requirements & Assert Constraints -> StlMonitor Bridge
// ─────────────────────────────────────────────────────────────────────

export type SysmlStlTrajectoryInput =
  | TrajectoryTrace
  | {
      times: readonly number[] | Float64Array;
      signals: Record<string, readonly number[] | Float64Array>;
    };

export interface SysmlStlOptions {
  scopeFilter?: string | undefined;
  /** Default temporal operator when not specified by annotation or override (default: `"always"`). */
  temporalOperator?: "always" | "eventually" | undefined;
  /** Per-requirement temporal operator override keyed by requirement/constraint name. */
  requirementTemporalOperators?: Record<string, "always" | "eventually"> | undefined;
  /** Explicit monitoring window `[t0, tEnd]` in seconds (defaults to full trajectory span). */
  timeWindow?: [number, number] | undefined;
  /** Optional unit per trajectory signal name (defaults to coherent SI: K, m, kg, s, ...). */
  signalUnits?: Record<string, string> | undefined;
  /** Include unasserted `ConstraintUsage` blocks in addition to `assert constraint` and `requirement` (default: false). */
  includeUnassertedConstraints?: boolean | undefined;
  /** Optional custom WASM exports forwarded to `StlMonitor.evaluate`. */
  wasmExports?: StlRpnWasmExports | null | undefined;
}

export interface SysmlStlRequirementResult {
  name: string;
  expression: string;
  temporalOperator: "always" | "eventually";
  timeInterval: [number, number];
  formula: StlFormula;
  rho0: number;
  satisfied: boolean;
  minMargin: number;
  criticalTime: number | undefined;
  worstMarginTime: number;
  violationIntervals: [number, number][];
  robustnessTrajectory: Float64Array;
  diagnosticExplanation?: string | undefined;
}

export interface SysmlStlEvaluationReport {
  allSatisfied: boolean;
  satisfiedCount: number;
  violatedCount: number;
  rho0: number;
  minMargin: number;
  criticalTime: number | undefined;
  results: SysmlStlRequirementResult[];
  skippedRequirements: { name: string; expression: string; reason: string }[];
}

interface ExtractedStlTarget {
  name: string;
  expression: string;
  ast: SysML2ExprAst;
  scope: SymbolEntry;
  temporalOperator: "always" | "eventually";
}

function detectAnnotatedTemporalOperator(
  db: QueryDB,
  entry: SymbolEntry,
  options: SysmlStlOptions,
  name: string,
): "always" | "eventually" {
  if (options.requirementTemporalOperators?.[name]) {
    return options.requirementTemporalOperators[name]!;
  }
  const metaOp = entry.metadata?.["temporalOperator"];
  if (metaOp === "eventually" || metaOp === "always") return metaOp;

  const raw = db.cstText(entry.startOffset, entry.endOffset, entry) ?? "";
  if (/(?:@|#)\s*eventually\b|\bEventually\s*\[/i.test(raw)) {
    return "eventually";
  }

  if (entry.parentId !== null && typeof db.symbol === "function") {
    const parent = db.symbol(entry.parentId);
    if (parent && entry.startOffset > parent.startOffset) {
      const lookbackStart = Math.max(parent.startOffset, entry.startOffset - 160);
      const prefix = db.cstText(lookbackStart, entry.startOffset, parent) ?? "";
      const lastBoundary = Math.max(prefix.lastIndexOf(";"), prefix.lastIndexOf("{"), prefix.lastIndexOf("}"));
      const immediatePrefix = lastBoundary !== -1 ? prefix.slice(lastBoundary + 1) : prefix;
      if (/(?:@|#)\s*eventually\b/i.test(immediatePrefix)) {
        return "eventually";
      }
    }
  }

  return options.temporalOperator ?? "always";
}

function normalizeTrajectoryTrace(
  input: SysmlStlTrajectoryInput,
  signalUnits: Readonly<Record<string, string>> | undefined,
  db: QueryDB,
): TrajectoryTrace {
  const rawTimes = "time" in input ? input.time : input.times;
  const N = rawTimes.length;
  if (N === 0) {
    throw new Error("Cannot evaluate SysML STL requirements on an empty trajectory");
  }
  const time = rawTimes instanceof Float64Array ? rawTimes : Float64Array.from(rawTimes);
  const signals: Record<string, Float64Array> = {};

  for (const [name, rawVals] of Object.entries(input.signals)) {
    if (rawVals.length < N) {
      throw new Error(`Signal '${name}' has ${rawVals.length} samples, expected at least ${N}`);
    }
    const arr =
      rawVals instanceof Float64Array && rawVals.length === N
        ? new Float64Array(rawVals)
        : Float64Array.from(rawVals.slice(0, N));

    const unit = signalUnits?.[name];
    if (unit) {
      if (isCelsiusUnit(unit)) {
        const offset = CELSIUS_OFFSET_K.toNumber();
        for (let i = 0; i < N; i++) arr[i] = arr[i]! + offset;
      } else if (isFahrenheitUnit(unit)) {
        const offset = FAHRENHEIT_OFFSET.toNumber();
        const factor = FIVE_NINTHS.toNumber();
        for (let i = 0; i < N; i++) arr[i] = (arr[i]! + offset) * factor;
      } else {
        const conv = convertValueToSiRational(Rational.ONE, unit, db);
        if (conv && !conv.value.equals(Rational.ONE)) {
          const scale = conv.value.toNumber();
          for (let i = 0; i < N; i++) arr[i] = arr[i]! * scale;
        }
      }
    }
    signals[name] = arr;
  }

  return { time, signals };
}

function buildSignalAliasAndStaticMap(
  ast: SysML2ExprAst,
  scope: SymbolEntry,
  evaluator: SysML2ModelEvaluator,
  signals: Readonly<Record<string, Float64Array>>,
  db: QueryDB,
): {
  signalAliasMap: Map<string, string>;
  staticSubstitutions: Map<string, Rational>;
} {
  const signalAliasMap = new Map<string, string>();
  const staticSubstitutions = new Map<string, Rational>();
  const signalKeys = Object.keys(signals);

  const ids = collectExpressionIdentifiers(ast);
  for (const id of ids) {
    if (id.includes("::")) continue;
    if (Object.prototype.hasOwnProperty.call(signals, id)) {
      signalAliasMap.set(id, id);
      continue;
    }
    // Check suffix match (e.g., `heater.temp` -> `temp` or `temp` -> `heater.temp`)
    const lastSeg = id.includes(".") ? id.split(".").pop()! : id;
    if (Object.prototype.hasOwnProperty.call(signals, lastSeg)) {
      signalAliasMap.set(id, lastSeg);
      continue;
    }
    const suffixMatches = signalKeys.filter((k) => k.endsWith(`.${id}`));
    if (suffixMatches.length === 1) {
      signalAliasMap.set(id, suffixMatches[0]!);
      continue;
    }

    // Fallback: resolve static bound parameter from QueryDB
    const evalRep = evaluator.evaluateExpressionReport(id, scope);
    const val = evalRep.value;
    if (val.kind === "quantity") {
      const mag = typeof val.magnitude === "number" ? Rational.fromNumber(val.magnitude) : val.magnitude;
      const conv = convertValueToSiRational(mag, val.unitDisplay, db);
      staticSubstitutions.set(id, conv ? conv.value : mag.mul(val.scale));
    } else {
      const rat = toRational(val);
      if (rat) {
        staticSubstitutions.set(id, rat);
      } else if (val.kind === "approx" && Number.isFinite(val.value)) {
        staticSubstitutions.set(id, Rational.fromNumber(val.value));
      } else if (val.kind === "boolean") {
        staticSubstitutions.set(id, val.value ? Rational.ONE : Rational.ZERO);
      }
    }
  }

  return { signalAliasMap, staticSubstitutions };
}

function lowerAstToStlFormula(
  ast: SysML2ExprAst,
  scope: SymbolEntry,
  evaluator: SysML2ModelEvaluator,
  signals: Record<string, Float64Array>,
  numSamples: number,
  db: QueryDB,
  synCounter: { next: number },
): StlFormula {
  const { signalAliasMap, staticSubstitutions } = buildSignalAliasAndStaticMap(ast, scope, evaluator, signals, db);

  const ensureConstSignal = (value: number): string => {
    const key = `__stl_const_${value}`;
    if (!signals[key]) {
      const arr = new Float64Array(numSamples);
      arr.fill(value);
      signals[key] = arr;
    }
    return key;
  };

  const lowerComparison = (
    left: SysML2ExprAst,
    op: "<=" | "<" | ">=" | ">" | "==" | "!=",
    right: SysML2ExprAst,
  ): StlFormula => {
    const lLin = linearizeAstToExactRational(left, { db, staticSubstitutions, signalAliasMap });
    const rLin = linearizeAstToExactRational(right, { db, staticSubstitutions, signalAliasMap });
    if (!lLin || !rLin) {
      throw new Error(
        `Nonlinear or unsupported expression in STL predicate: '${formatSysML2Expr(left)} ${op} ${formatSysML2Expr(right)}'`,
      );
    }

    const diff = new Map<string, Rational>(lLin.terms);
    for (const [k, v] of rLin.terms) {
      const next = (diff.get(k) ?? Rational.ZERO).sub(v);
      if (next.isZero()) diff.delete(k);
      else diff.set(k, next);
    }
    const constant = lLin.constant.sub(rLin.constant); // sum(diff_i * x_i) + constant op 0

    // Constant comparison (0 variables)
    if (diff.size === 0) {
      const cmp = constant.cmp(Rational.ZERO);
      const holds =
        (op === "<=" && cmp <= 0) ||
        (op === "<" && cmp < 0) ||
        (op === ">=" && cmp >= 0) ||
        (op === ">" && cmp > 0) ||
        (op === "==" && cmp === 0) ||
        (op === "!=" && cmp !== 0);
      const cSig = ensureConstSignal(holds ? 1 : -1);
      return StlMonitor.predicate(cSig, ">=", 0);
    }

    // Single-variable comparison: c * x + constant op 0  <=>  x op' (-constant / c)
    if (diff.size === 1) {
      const first = Array.from(diff.entries())[0]!;
      const [sigName, coeff] = first;
      if (!signals[sigName]) {
        throw new Error(`Signal '${sigName}' not found in trajectory`);
      }
      const threshold = constant.neg().div(coeff).toNumber();
      const flip = (o: "<=" | "<" | ">=" | ">"): "<=" | "<" | ">=" | ">" =>
        o === "<=" ? ">=" : o === ">=" ? "<=" : o === "<" ? ">" : "<";

      if (op === "==") {
        return StlMonitor.and(
          StlMonitor.predicate(sigName, "<=", threshold),
          StlMonitor.predicate(sigName, ">=", threshold),
        );
      }
      if (op === "!=") {
        return StlMonitor.or(
          StlMonitor.predicate(sigName, "<", threshold),
          StlMonitor.predicate(sigName, ">", threshold),
        );
      }
      const normOp = coeff.isNegative() ? flip(op) : op;
      return StlMonitor.predicate(sigName, normOp, threshold);
    }

    // Multi-variable linear combination: synthesize derived trace signal `sum(diff_i * sig_i)`
    const synName = `__stl_lin_${synCounter.next++}`;
    const synArr = new Float64Array(numSamples);
    for (const [sigName, coeff] of diff) {
      const src = signals[sigName];
      if (!src) {
        throw new Error(`Signal '${sigName}' not found in trajectory`);
      }
      const cNum = coeff.toNumber();
      for (let i = 0; i < numSamples; i++) {
        synArr[i] = synArr[i]! + cNum * src[i]!;
      }
    }
    signals[synName] = synArr;
    const rhsNum = constant.neg().toNumber();

    if (op === "==") {
      return StlMonitor.and(StlMonitor.predicate(synName, "<=", rhsNum), StlMonitor.predicate(synName, ">=", rhsNum));
    }
    if (op === "!=") {
      return StlMonitor.or(StlMonitor.predicate(synName, "<", rhsNum), StlMonitor.predicate(synName, ">", rhsNum));
    }
    return StlMonitor.predicate(synName, op, rhsNum);
  };

  const lower = (node: SysML2ExprAst): StlFormula => {
    switch (node.kind) {
      case "BooleanLiteral": {
        const cSig = ensureConstSignal(node.value ? 1 : -1);
        return StlMonitor.predicate(cSig, ">=", 0);
      }
      case "Identifier": {
        if (staticSubstitutions.has(node.name)) {
          const val = staticSubstitutions.get(node.name)!;
          const cSig = ensureConstSignal(val.isPositive() ? 1 : -1);
          return StlMonitor.predicate(cSig, ">=", 0);
        }
        const sigName = signalAliasMap.get(node.name) ?? node.name;
        if (!signals[sigName]) {
          throw new Error(`Signal '${sigName}' not found in trajectory`);
        }
        return StlMonitor.predicate(sigName, ">=", 0.5);
      }
      case "UnaryExpr": {
        if (node.op === "not") {
          return StlMonitor.not(lower(node.operand));
        }
        throw new Error(`Unsupported unary operator '${node.op}' at boolean STL root`);
      }
      case "ConditionalExpr": {
        const c = lower(node.condition);
        const t = lower(node.thenExpr);
        const e = lower(node.elseExpr);
        return StlMonitor.or(StlMonitor.and(c, t), StlMonitor.and(StlMonitor.not(c), e));
      }
      case "BinaryExpr": {
        if (node.op === "and") return StlMonitor.and(lower(node.left), lower(node.right));
        if (node.op === "or") return StlMonitor.or(lower(node.left), lower(node.right));
        if (node.op === "implies") return StlMonitor.implies(lower(node.left), lower(node.right));
        if (node.op === "xor") {
          const l = lower(node.left);
          const r = lower(node.right);
          return StlMonitor.or(StlMonitor.and(l, StlMonitor.not(r)), StlMonitor.and(StlMonitor.not(l), r));
        }
        if (
          node.op === "<=" ||
          node.op === "<" ||
          node.op === ">=" ||
          node.op === ">" ||
          node.op === "==" ||
          node.op === "!="
        ) {
          return lowerComparison(node.left, node.op, node.right);
        }
        throw new Error(`Unsupported binary operator '${node.op}' at boolean STL root`);
      }
      default:
        throw new Error(`Unsupported AST node '${node.kind}' in STL lowering`);
    }
  };

  return lower(ast);
}

function extractStlTargetsFromDb(db: QueryDB, options: SysmlStlOptions): ExtractedStlTarget[] {
  const targets: ExtractedStlTarget[] = [];

  for (const entry of db.allEntries()) {
    if (entry.resourceId?.startsWith("sysml2://stdlib/")) continue;

    if (entry.ruleName === "RequirementDefinition" || entry.ruleName === "RequirementUsage") {
      const fqn = getQualifiedSymbolName(db, entry);
      const name =
        entry.name && entry.name !== "<anonymous>" && entry.name !== entry.ruleName
          ? stripSurroundingQuotes(entry.name)
          : fqn || `${entry.ruleName}_${entry.id}`;
      if (options.scopeFilter && !fqn.includes(options.scopeFilter) && !name.includes(options.scopeFilter)) {
        continue;
      }

      const assumes: string[] = [];
      const requires: string[] = [];
      for (const ch of db.childrenOf(entry.id)) {
        if (
          ch.ruleName !== "RequirementConstraintUsage" &&
          ch.ruleName !== "ConstraintUsage" &&
          ch.ruleName !== "AssertConstraintUsage"
        ) {
          continue;
        }
        const role = classifyReqConstraintRole(db, ch, entry);
        if (!role) continue;
        const exprs = unwrapConstraintExpressions(db, ch);
        if (role === "assume") assumes.push(...exprs);
        else requires.push(...exprs);
      }
      if (requires.length === 0) continue;

      const reqExpr = requires.length === 1 ? requires[0]! : requires.map((r) => `(${r})`).join(" and ");
      const fullExpr =
        assumes.length > 0 ? `(${assumes.map((a) => `(${a})`).join(" and ")}) implies (${reqExpr})` : reqExpr;

      const ast = parseKermlExpression(fullExpr);
      targets.push({
        name,
        expression: fullExpr,
        ast,
        scope: entry,
        temporalOperator: detectAnnotatedTemporalOperator(db, entry, options, name),
      });
      continue;
    }

    const isAssert = entry.ruleName === "AssertConstraintUsage" || entry.ruleName === "Invariant";
    const isConstraint = entry.ruleName === "ConstraintUsage";
    if (!isAssert && !(options.includeUnassertedConstraints && isConstraint)) {
      continue;
    }
    if (isInsideRequirement(db, entry)) continue;

    const fqn = getQualifiedSymbolName(db, entry);
    if (options.scopeFilter && !fqn.includes(options.scopeFilter)) continue;

    const exprs = unwrapConstraintExpressions(db, entry);
    if (exprs.length === 0) continue;
    const rawExpr = exprs.length === 1 ? exprs[0]! : exprs.map((e) => `(${e})`).join(" and ");
    let ast = parseKermlExpression(rawExpr);

    const rawText = db.cstText(entry.startOffset, entry.endOffset, entry) ?? "";
    const metaNeg = entry.metadata?.["isNegated"];
    const negated =
      metaNeg === true ||
      metaNeg === "true" ||
      metaNeg === "not" ||
      /^\s*(?:#[A-Za-z0-9_:]+\s+)*(?:(?:public|private|protected)\s+)?assert\s+not\b/i.test(rawText);
    const exprDisplay = negated ? `not (${rawExpr})` : rawExpr;
    if (negated) {
      ast = { kind: "UnaryExpr", op: "not", operand: ast };
    }

    const name =
      entry.name && entry.name !== "<anonymous>" && entry.name !== entry.ruleName
        ? stripSurroundingQuotes(entry.name)
        : fqn || `AssertConstraint_${entry.id}`;

    targets.push({
      name,
      expression: exprDisplay,
      ast,
      scope: entry,
      temporalOperator: detectAnnotatedTemporalOperator(db, entry, options, name),
    });
  }

  return targets;
}

function scanWindowMetrics(
  time: Float64Array,
  innerRho: Float64Array,
  winStart: number,
  winEnd: number,
): {
  worstTime: number;
  minRho: number;
  violationIntervals: [number, number][];
} {
  const N = time.length;
  let minRho = Infinity;
  let worstTime = time[0]!;
  const violationIntervals: [number, number][] = [];
  let inViolation = false;
  let vStart = 0;
  let prevWindowTime = winStart;

  for (let i = 0; i < N; i++) {
    const t = time[i]!;
    if (t < winStart - 1e-12 || t > winEnd + 1e-12) continue;
    prevWindowTime = t;
    const val = innerRho[i]!;
    if (val < minRho) {
      minRho = val;
      worstTime = t;
    }
    if (val < 0) {
      if (!inViolation) {
        inViolation = true;
        vStart = t;
      }
    } else if (inViolation) {
      inViolation = false;
      violationIntervals.push([vStart, t]);
    }
  }

  if (inViolation) {
    violationIntervals.push([vStart, prevWindowTime]);
  }

  return { worstTime, minRho, violationIntervals };
}

/**
 * Evaluates SysML v2 `assert constraint` and `requirement` constraints from `db`
 * against a continuous simulation trajectory using `@modelscript/runtime`'s `StlMonitor`.
 *
 * Supports linear & boolean predicates (`>=`, `<=`, `<`, `>`, `==`, `!=`, `and`, `or`, `not`, `implies`),
 * SI-rescaled unit literals (e.g., `temp <= 80 [degC]` vs K, or `len <= 2 [m]`),
 * and `Always[t0, tEnd]` (default) or `Eventually[t0, tEnd]` temporal operators.
 */
export function evaluateSysmlRequirementsAsStl(
  db: QueryDB,
  trajectory: SysmlStlTrajectoryInput,
  options: SysmlStlOptions = {},
): SysmlStlEvaluationReport {
  const trace = normalizeTrajectoryTrace(trajectory, options.signalUnits, db);
  const N = trace.time.length;
  const tTraceStart = trace.time[0]!;
  const tTraceEnd = trace.time[N - 1]!;
  const [winStart, winEnd] = options.timeWindow ?? [tTraceStart, tTraceEnd];

  const relA = Math.max(0, winStart - tTraceStart);
  const relB = Math.max(
    relA,
    winEnd - tTraceStart + (tTraceStart !== 0 ? Number.EPSILON * Math.max(1, Math.abs(winEnd)) : 0),
  );

  const evaluator = new SysML2ModelEvaluator(db);
  const targets = extractStlTargetsFromDb(db, options);
  const synCounter = { next: 0 };

  const results: SysmlStlRequirementResult[] = [];
  const skippedRequirements: { name: string; expression: string; reason: string }[] = [];

  for (const target of targets) {
    let innerFormula: StlFormula;
    try {
      innerFormula = lowerAstToStlFormula(target.ast, target.scope, evaluator, trace.signals, N, db, synCounter);
    } catch (err) {
      skippedRequirements.push({
        name: target.name,
        expression: target.expression,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const outerFormula =
      target.temporalOperator === "eventually"
        ? StlMonitor.eventually([relA, relB], innerFormula)
        : StlMonitor.always([relA, relB], innerFormula);

    const evalOpts = options.wasmExports !== undefined ? { wasmExports: options.wasmExports } : undefined;
    const outerEval = StlMonitor.evaluate(outerFormula, trace, evalOpts);
    const innerEval = StlMonitor.evaluate(innerFormula, trace, evalOpts);

    const windowScan = scanWindowMetrics(trace.time, innerEval.robustnessTrajectory, winStart, winEnd);
    const rho0 = outerEval.robustness;
    const satisfied = outerEval.isSatisfied;
    const minMargin = rho0;
    const worstMarginTime = windowScan.worstTime;
    const criticalTime = !satisfied ? worstMarginTime : undefined;

    results.push({
      name: target.name,
      expression: target.expression,
      temporalOperator: target.temporalOperator,
      timeInterval: [winStart, winEnd],
      formula: outerFormula,
      rho0,
      satisfied,
      minMargin,
      criticalTime,
      worstMarginTime,
      violationIntervals: windowScan.violationIntervals,
      robustnessTrajectory: outerEval.robustnessTrajectory,
      ...(outerEval.diagnosticExplanation ? { diagnosticExplanation: outerEval.diagnosticExplanation } : {}),
    });
  }

  let satisfiedCount = 0;
  let violatedCount = 0;
  let overallRho0 = Infinity;
  let overallMinMargin = Infinity;
  let overallCriticalTime: number | undefined;
  let worstRho0Seen = Infinity;

  for (const r of results) {
    if (r.satisfied) satisfiedCount++;
    else violatedCount++;
    if (r.rho0 < overallRho0) overallRho0 = r.rho0;
    if (r.minMargin < overallMinMargin) overallMinMargin = r.minMargin;
    if (!r.satisfied && r.rho0 < worstRho0Seen) {
      worstRho0Seen = r.rho0;
      overallCriticalTime = r.criticalTime;
    }
  }

  return {
    allSatisfied: violatedCount === 0,
    satisfiedCount,
    violatedCount,
    rho0: results.length === 0 ? 0 : overallRho0,
    minMargin: results.length === 0 ? 0 : overallMinMargin,
    criticalTime: overallCriticalTime,
    results,
    skippedRequirements,
  };
}
