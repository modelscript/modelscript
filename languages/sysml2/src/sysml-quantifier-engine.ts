// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — First-Order Quantifier Instantiation Engine (`forall` / `exists`).
 *
 * Verifies quantified SysML v2 / KerML constraints over unbounded Real, Integer,
 * and finite Boolean domains:
 *  - Single-block universals (`forall x1..xn | P(x)`): refutes via exact LRA/LIA,
 *    nonlinear interval branch-and-bound (`SysML2NRASolver`), and exact witness verification;
 *    proves validity by showing `not P(x)` is UNSAT across all DNF branches.
 *  - Single-block existentials (`exists y1..ym | P(y)`): proves via verified exact witness
 *    synthesis or refutes when UNSAT across all DNF branches.
 *  - Alternated quantifiers (`forall x | exists y | P(x, y)` and `exists x | forall y | P(x, y)`):
 *    combines Model-Based Quantifier Instantiation (MBQI) counterexample search with
 *    symbolic linear Skolem synthesis & global verification.
 */

import {
  ExactLraSimplexSolver,
  Polynomial,
  Rational,
  Term,
  computeGroebnerBasis,
  reduceGroebnerBasis,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import {
  collectExpressionIdentifiers,
  evaluateSysML2Constraint,
  formatSysML2Expr,
  parseKermlExpression,
  rewriteExpressionIdentifiers,
  type ConstraintVerdict,
  type SysML2ExprAst,
} from "./evaluator.js";
import { fromJsNumber, type SysML2Value } from "./exact-value.js";
import { inferSymbolSmtSort } from "./exporters/smtlib-exporter.js";
import type { PropagatedDomain } from "./interval-propagator.js";
import { SysML2NRASolver, type NRAPolynomialConstraint, type NRAPredicateOp } from "./nra-solver.js";

export type QuantifierDomainSort = "Real" | "Integer" | "Boolean";

export interface QuantifiedBinder {
  quantifier: "forall" | "exists";
  varName: string;
  varType?: QuantifierDomainSort | undefined;
}

export interface QuantifierVerificationResult {
  verdict: ConstraintVerdict;
  reason: string;
  witness?: Record<string, SysML2Value> | undefined;
  counterexample?: Record<string, SysML2Value> | undefined;
  quantifiers: QuantifiedBinder[];
}

type ComparisonOp = "<=" | ">=" | "<" | ">" | "==" | "!=";

interface DnfComparisonAtom {
  kind: "cmp";
  lhsAst: SysML2ExprAst;
  op: ComparisonOp;
  rhsAst: SysML2ExprAst;
}

interface RationalLinearForm {
  terms: Map<string, Rational>;
  constant: Rational;
}

interface ExactPolyTerm {
  coeff: Rational;
  degrees: Map<string, number>;
}

const MAX_DNF_BRANCHES = 128;
const MAX_MBQI_ITERATIONS = 24;

/** Strips leading nested `QuantifiedExpr` nodes into an ordered binder prefix and inner body. */
export function stripLeadingQuantifiers(ast: SysML2ExprAst): {
  quantifiers: QuantifiedBinder[];
  body: SysML2ExprAst;
} {
  const quantifiers: QuantifiedBinder[] = [];
  let cur: SysML2ExprAst = ast;
  while (cur.kind === "QuantifiedExpr") {
    quantifiers.push({
      quantifier: cur.quantifier,
      varName: cur.varName,
      ...(cur.varType ? { varType: cur.varType } : {}),
    });
    cur = cur.body;
  }
  return { quantifiers, body: cur };
}

function astFromRational(r: Rational): SysML2ExprAst {
  if (r.isInteger()) {
    const num = Number(r.num);
    if (r.isNegative()) {
      const pos = r.neg();
      return {
        kind: "UnaryExpr",
        op: "-",
        operand: { kind: "NumberLiteral", value: Number(pos.num), raw: pos.num.toString() },
      };
    }
    return { kind: "NumberLiteral", value: num, raw: r.num.toString() };
  }
  const neg = r.isNegative();
  const absR = neg ? r.neg() : r;
  const divExpr: SysML2ExprAst = {
    kind: "BinaryExpr",
    op: "/",
    left: { kind: "NumberLiteral", value: Number(absR.num), raw: absR.num.toString() },
    right: { kind: "NumberLiteral", value: Number(absR.den), raw: absR.den.toString() },
  };
  return neg ? { kind: "UnaryExpr", op: "-", operand: divExpr } : divExpr;
}

function rationalToSysML2Value(r: Rational, sort: QuantifierDomainSort): SysML2Value {
  if (sort === "Boolean") {
    return { kind: "boolean", value: !r.isZero() };
  }
  if (sort === "Integer" && r.isInteger()) {
    return { kind: "integer", value: r.num };
  }
  if (r.isInteger()) {
    return { kind: "integer", value: r.num };
  }
  return { kind: "rational", value: r };
}

function sysmlValueToNumber(v: SysML2Value): number | null {
  if (v.kind === "integer") return Number(v.value);
  if (v.kind === "rational") return v.value.toNumber();
  if (v.kind === "approx") return v.value;
  if (v.kind === "boolean") return v.value ? 1 : 0;
  return null;
}

function sysmlValueToRational(v: SysML2Value): Rational | null {
  if (v.kind === "integer") return new Rational(v.value, 1n, true);
  if (v.kind === "rational") return v.value;
  if (v.kind === "boolean") return v.value ? Rational.ONE : Rational.ZERO;
  if (v.kind === "approx" && Number.isFinite(v.value)) {
    try {
      return Rational.fromNumber(v.value);
    } catch {
      return null;
    }
  }
  return null;
}

function substituteAst(node: SysML2ExprAst, subs: ReadonlyMap<string, SysML2ExprAst>): SysML2ExprAst {
  if (subs.size === 0) return node;
  switch (node.kind) {
    case "Identifier": {
      return subs.get(node.name) ?? node;
    }
    case "UnaryExpr":
      return { kind: "UnaryExpr", op: node.op, operand: substituteAst(node.operand, subs) };
    case "BinaryExpr":
      return {
        kind: "BinaryExpr",
        op: node.op,
        left: substituteAst(node.left, subs),
        right: substituteAst(node.right, subs),
      };
    case "ConditionalExpr":
      return {
        kind: "ConditionalExpr",
        condition: substituteAst(node.condition, subs),
        thenExpr: substituteAst(node.thenExpr, subs),
        elseExpr: substituteAst(node.elseExpr, subs),
      };
    case "CallExpr":
      return {
        ...node,
        args: node.args.map((a) => substituteAst(a, subs)),
      };
    case "QuantityExpr":
      return { ...node, expr: substituteAst(node.expr, subs) };
    case "QuantifiedExpr": {
      if (subs.has(node.varName)) {
        const nextSubs = new Map(subs);
        nextSubs.delete(node.varName);
        return { ...node, body: substituteAst(node.body, nextSubs) };
      }
      return { ...node, body: substituteAst(node.body, subs) };
    }
    default:
      return node;
  }
}

function expandFiniteBooleanQuantifiers(
  quantifiers: readonly QuantifiedBinder[],
  body: SysML2ExprAst,
): { quantifiers: QuantifiedBinder[]; body: SysML2ExprAst } {
  if (quantifiers.length === 0) return { quantifiers: [], body };
  const q = quantifiers[0]!;
  const rest = expandFiniteBooleanQuantifiers(quantifiers.slice(1), body);
  if (q.varType !== "Boolean") {
    return { quantifiers: [q, ...rest.quantifiers], body: rest.body };
  }
  if (rest.quantifiers.length === 0) {
    const tBody = substituteAst(rest.body, new Map([[q.varName, { kind: "BooleanLiteral", value: true }]]));
    const fBody = substituteAst(rest.body, new Map([[q.varName, { kind: "BooleanLiteral", value: false }]]));
    return {
      quantifiers: [],
      body: {
        kind: "BinaryExpr",
        op: q.quantifier === "forall" ? "and" : "or",
        left: tBody,
        right: fBody,
      },
    };
  }
  return { quantifiers: [q, ...rest.quantifiers], body: rest.body };
}

function linearizeAstRational(node: SysML2ExprAst): RationalLinearForm | null {
  switch (node.kind) {
    case "NumberLiteral": {
      let r: Rational;
      if (node.raw !== undefined) {
        try {
          r = Rational.fromDecimalString(node.raw);
        } catch {
          if (!Number.isFinite(node.value)) return null;
          r = Rational.fromNumber(node.value);
        }
      } else {
        if (!Number.isFinite(node.value)) return null;
        r = Rational.fromNumber(node.value);
      }
      return { terms: new Map(), constant: r };
    }
    case "BooleanLiteral":
      return { terms: new Map(), constant: node.value ? Rational.ONE : Rational.ZERO };
    case "Identifier": {
      if (node.name.includes("::")) return null;
      const m = new Map<string, Rational>();
      m.set(node.name, Rational.ONE);
      return { terms: m, constant: Rational.ZERO };
    }
    case "UnaryExpr": {
      const sub = linearizeAstRational(node.operand);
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
      const left = linearizeAstRational(node.left);
      const right = linearizeAstRational(node.right);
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
          if (Number.isSafeInteger(expNum) && Math.abs(expNum) <= 32) {
            if (left.constant.isZero() && expNum < 0) return null;
            return { terms: new Map(), constant: left.constant.pow(expNum) };
          }
        }
        return null;
      }
      return null;
    }
    default:
      return null;
  }
}

function addPolyTerms(a: ExactPolyTerm[], b: ExactPolyTerm[], sign: 1 | -1): ExactPolyTerm[] {
  const map = new Map<string, ExactPolyTerm>();
  const addInto = (list: ExactPolyTerm[], mult: 1 | -1) => {
    for (const t of list) {
      if (t.coeff.isZero()) continue;
      const keys = Array.from(t.degrees.keys()).sort();
      const sig = keys.map((k) => `${k}^${t.degrees.get(k)}`).join("*");
      const prev = map.get(sig);
      const c = mult === 1 ? t.coeff : t.coeff.neg();
      if (prev) {
        const nextCoeff = prev.coeff.add(c);
        if (nextCoeff.isZero()) map.delete(sig);
        else prev.coeff = nextCoeff;
      } else {
        map.set(sig, { coeff: c, degrees: new Map(t.degrees) });
      }
    }
  };
  addInto(a, 1);
  addInto(b, sign);
  return Array.from(map.values());
}

function mulPolyTerms(a: ExactPolyTerm[], b: ExactPolyTerm[]): ExactPolyTerm[] {
  const raw: ExactPolyTerm[] = [];
  for (const ta of a) {
    for (const tb of b) {
      const coeff = ta.coeff.mul(tb.coeff);
      if (coeff.isZero()) continue;
      const deg = new Map(ta.degrees);
      for (const [k, d] of tb.degrees) {
        deg.set(k, (deg.get(k) ?? 0) + d);
      }
      raw.push({ coeff, degrees: deg });
    }
  }
  return addPolyTerms(raw, [], 1);
}

function astToExactPoly(node: SysML2ExprAst): ExactPolyTerm[] | null {
  switch (node.kind) {
    case "NumberLiteral": {
      let r: Rational;
      if (node.raw !== undefined) {
        try {
          r = Rational.fromDecimalString(node.raw);
        } catch {
          if (!Number.isFinite(node.value)) return null;
          r = Rational.fromNumber(node.value);
        }
      } else {
        if (!Number.isFinite(node.value)) return null;
        r = Rational.fromNumber(node.value);
      }
      return r.isZero() ? [] : [{ coeff: r, degrees: new Map() }];
    }
    case "BooleanLiteral":
      return node.value ? [{ coeff: Rational.ONE, degrees: new Map() }] : [];
    case "Identifier": {
      if (node.name.includes("::")) return null;
      return [{ coeff: Rational.ONE, degrees: new Map([[node.name, 1]]) }];
    }
    case "UnaryExpr": {
      const sub = astToExactPoly(node.operand);
      if (!sub) return null;
      if (node.op === "+") return sub;
      if (node.op === "-") return sub.map((t) => ({ coeff: t.coeff.neg(), degrees: new Map(t.degrees) }));
      return null;
    }
    case "BinaryExpr": {
      const left = astToExactPoly(node.left);
      const right = astToExactPoly(node.right);
      if (!left || !right) return null;
      if (node.op === "+") return addPolyTerms(left, right, 1);
      if (node.op === "-") return addPolyTerms(left, right, -1);
      if (node.op === "*") return mulPolyTerms(left, right);
      if (node.op === "/") {
        if (right.length === 1 && right[0]!.degrees.size === 0 && !right[0]!.coeff.isZero()) {
          const d = right[0]!.coeff;
          return left.map((t) => ({ coeff: t.coeff.div(d), degrees: new Map(t.degrees) }));
        }
        return null;
      }
      if (node.op === "^") {
        if (right.length === 0) return [{ coeff: Rational.ONE, degrees: new Map() }];
        if (right.length === 1 && right[0]!.degrees.size === 0 && right[0]!.coeff.isInteger()) {
          const exp = Number(right[0]!.coeff.num);
          if (Number.isSafeInteger(exp) && exp >= 0 && exp <= 12) {
            let acc: ExactPolyTerm[] = [{ coeff: Rational.ONE, degrees: new Map() }];
            for (let i = 0; i < exp; i++) acc = mulPolyTerms(acc, left);
            return acc;
          }
        }
        return null;
      }
      return null;
    }
    default:
      return null;
  }
}

function exactPolyToRuntimePoly(terms: ExactPolyTerm[], varNames: string[]): Polynomial {
  return new Polynomial(
    terms.map((t) => new Term(t.coeff.toNumber(), new Map(t.degrees))),
    varNames,
  );
}

/**
 * Converts a boolean/relational AST (possibly negated) into DNF branches of atomic comparisons.
 * Returns `null` if the formula contains unsupported boolean constructs (such as unexpanded quantifiers or calls).
 */
function expandToDnf(node: SysML2ExprAst, negated: boolean): DnfComparisonAtom[][] | null {
  if (node.kind === "BooleanLiteral") {
    const val = negated ? !node.value : node.value;
    return val ? [[]] : [];
  }
  if (node.kind === "Identifier") {
    // Boolean variable `b` === `b == 1` (or `b == 0` when negated)
    return [
      [
        {
          kind: "cmp",
          lhsAst: node,
          op: "==",
          rhsAst: { kind: "NumberLiteral", value: negated ? 0 : 1, raw: negated ? "0" : "1" },
        },
      ],
    ];
  }
  if (node.kind === "UnaryExpr" && node.op === "not") {
    return expandToDnf(node.operand, !negated);
  }
  if (node.kind === "ConditionalExpr") {
    const rewritten: SysML2ExprAst = {
      kind: "BinaryExpr",
      op: "or",
      left: { kind: "BinaryExpr", op: "and", left: node.condition, right: node.thenExpr },
      right: {
        kind: "BinaryExpr",
        op: "and",
        left: { kind: "UnaryExpr", op: "not", operand: node.condition },
        right: node.elseExpr,
      },
    };
    return expandToDnf(rewritten, negated);
  }
  if (node.kind === "BinaryExpr") {
    if (node.op === "xor") {
      const rewritten: SysML2ExprAst = !negated
        ? {
            kind: "BinaryExpr",
            op: "or",
            left: {
              kind: "BinaryExpr",
              op: "and",
              left: node.left,
              right: { kind: "UnaryExpr", op: "not", operand: node.right },
            },
            right: {
              kind: "BinaryExpr",
              op: "and",
              left: { kind: "UnaryExpr", op: "not", operand: node.left },
              right: node.right,
            },
          }
        : {
            kind: "BinaryExpr",
            op: "or",
            left: { kind: "BinaryExpr", op: "and", left: node.left, right: node.right },
            right: {
              kind: "BinaryExpr",
              op: "and",
              left: { kind: "UnaryExpr", op: "not", operand: node.left },
              right: { kind: "UnaryExpr", op: "not", operand: node.right },
            },
          };
      return expandToDnf(rewritten, false);
    }

    if (node.op === "and" || node.op === "or" || node.op === "implies") {
      let effectiveOp: "and" | "or";
      let leftNeg = negated;
      let rightNeg = negated;

      if (node.op === "implies") {
        if (!negated) {
          effectiveOp = "or";
          leftNeg = true;
          rightNeg = false;
        } else {
          effectiveOp = "and";
          leftNeg = false;
          rightNeg = true;
        }
      } else {
        effectiveOp = negated ? (node.op === "and" ? "or" : "and") : node.op;
      }

      const leftBranches = expandToDnf(node.left, leftNeg);
      const rightBranches = expandToDnf(node.right, rightNeg);
      if (!leftBranches || !rightBranches) return null;

      if (effectiveOp === "or") {
        return [...leftBranches, ...rightBranches].slice(0, MAX_DNF_BRANCHES);
      }

      const product: DnfComparisonAtom[][] = [];
      for (const lb of leftBranches) {
        for (const rb of rightBranches) {
          product.push([...lb, ...rb]);
          if (product.length >= MAX_DNF_BRANCHES) return product;
        }
      }
      return product;
    }

    if (
      node.op === "<=" ||
      node.op === ">=" ||
      node.op === "<" ||
      node.op === ">" ||
      node.op === "==" ||
      node.op === "!="
    ) {
      let rawOp: ComparisonOp = node.op;
      if (negated) {
        rawOp =
          rawOp === "<="
            ? ">"
            : rawOp === "<"
              ? ">="
              : rawOp === ">="
                ? "<"
                : rawOp === ">"
                  ? "<="
                  : rawOp === "=="
                    ? "!="
                    : "==";
      }
      if (rawOp === "!=") {
        return [
          [{ kind: "cmp", lhsAst: node.left, op: "<", rhsAst: node.right }],
          [{ kind: "cmp", lhsAst: node.left, op: ">", rhsAst: node.right }],
        ];
      }
      return [[{ kind: "cmp", lhsAst: node.left, op: rawOp, rhsAst: node.right }]];
    }
  }
  return null;
}

/**
 * Sound algebraic UNSAT check for a single polynomial atom `P(x) op 0` over unbounded Reals.
 * Handles constant contradictions, univariate quadratics via exact Rational discriminant,
 * and even-power / positivity contradictions.
 */
function isPolynomialAtomGloballyUnsat(terms: ExactPolyTerm[], op: ComparisonOp): boolean {
  if (terms.length === 0) {
    // 0 op 0
    return op === "<" || op === ">" || op === "!=";
  }
  if (terms.length === 1 && terms[0]!.degrees.size === 0) {
    const c = terms[0]!.coeff;
    if (op === "==") return !c.isZero();
    if (op === "!=") return c.isZero();
    if (op === "<") return !c.isNegative();
    if (op === "<=") return c.isPositive();
    if (op === ">") return !c.isPositive();
    if (op === ">=") return c.isNegative();
  }

  // Collect all variables appearing in `terms`
  const vars = new Set<string>();
  for (const t of terms) {
    for (const v of t.degrees.keys()) vars.add(v);
  }

  // Univariate quadratic discriminant proof (exact Rational)
  if (vars.size === 1) {
    const v = Array.from(vars)[0]!;
    let a = Rational.ZERO;
    let b = Rational.ZERO;
    let c = Rational.ZERO;
    let maxDeg = 0;
    for (const t of terms) {
      const d = t.degrees.get(v) ?? 0;
      if (d > maxDeg) maxDeg = d;
      if (d === 2) a = a.add(t.coeff);
      else if (d === 1) b = b.add(t.coeff);
      else if (d === 0) c = c.add(t.coeff);
    }
    if (maxDeg === 2 && !a.isZero()) {
      const disc = b.mul(b).sub(new Rational(4n, 1n, true).mul(a).mul(c));
      if (a.isPositive()) {
        // Always >= 0 when disc == 0, always > 0 when disc < 0
        if (disc.isNegative() && (op === "<" || op === "<=" || op === "==")) return true;
        if (disc.isZero() && op === "<") return true;
      } else {
        // Always <= 0 when disc == 0, always < 0 when disc < 0
        if (disc.isNegative() && (op === ">" || op === ">=" || op === "==")) return true;
        if (disc.isZero() && op === ">") return true;
      }
    }
  }

  // Multivariate sum-of-even-powers positivity check:
  // If every non-constant term has all-even exponents, all share the same sign (+ or -):
  let hasNonConst = false;
  let allEvenPositive = true;
  let allEvenNegative = true;
  let constVal = Rational.ZERO;
  for (const t of terms) {
    if (t.degrees.size === 0) {
      constVal = constVal.add(t.coeff);
      continue;
    }
    hasNonConst = true;
    for (const d of t.degrees.values()) {
      if (d % 2 !== 0) {
        allEvenPositive = false;
        allEvenNegative = false;
        break;
      }
    }
    if (!t.coeff.isPositive()) allEvenPositive = false;
    if (!t.coeff.isNegative()) allEvenNegative = false;
  }

  if (hasNonConst && allEvenPositive) {
    // P(x) >= constVal everywhere
    if (constVal.isPositive() && (op === "<" || op === "<=" || op === "==")) return true;
    if (!constVal.isNegative() && op === "<") return true;
  }
  if (hasNonConst && allEvenNegative) {
    // P(x) <= constVal everywhere
    if (constVal.isNegative() && (op === ">" || op === ">=" || op === "==")) return true;
    if (!constVal.isPositive() && op === ">") return true;
  }

  return false;
}

function buildBranchAst(atoms: readonly DnfComparisonAtom[]): SysML2ExprAst {
  if (atoms.length === 0) return { kind: "BooleanLiteral", value: true };
  let cur: SysML2ExprAst = {
    kind: "BinaryExpr",
    op: atoms[0]!.op,
    left: atoms[0]!.lhsAst,
    right: atoms[0]!.rhsAst,
  };
  for (let i = 1; i < atoms.length; i++) {
    cur = {
      kind: "BinaryExpr",
      op: "and",
      left: cur,
      right: {
        kind: "BinaryExpr",
        op: atoms[i]!.op,
        left: atoms[i]!.lhsAst,
        right: atoms[i]!.rhsAst,
      },
    };
  }
  return cur;
}

function verifyExactWitness(formulaAst: SysML2ExprAst, candidate: Record<string, SysML2Value>): boolean {
  const env: Record<string, SysML2Value> = {};
  for (const [k, v] of Object.entries(candidate)) {
    env[k] = v;
  }
  const outcome = evaluateSysML2Constraint(formulaAst, env, { kermlMode: true });
  return outcome.verdict === "satisfied";
}

function seedSolverWithDomain(
  solver: ExactLraSimplexSolver,
  varName: string,
  sort: QuantifierDomainSort,
  dom?: PropagatedDomain,
): boolean {
  if (dom?.kind === "empty") return false;
  if (sort === "Integer") {
    solver.markIntegerVar(varName);
  } else if (sort === "Boolean") {
    solver.markIntegerVar(varName);
    solver.assertVarBound(varName, Rational.ZERO, Rational.ONE, false, false);
  } else {
    solver.assertVarBound(varName, null, null, false, false);
  }

  if (!dom) return true;
  if (dom.kind === "bool") {
    if (!dom.canBeTrue && !dom.canBeFalse) return false;
    if (dom.canBeTrue && !dom.canBeFalse) {
      solver.assertVarBound(varName, Rational.ONE, Rational.ONE, false, false);
    } else if (!dom.canBeTrue && dom.canBeFalse) {
      solver.assertVarBound(varName, Rational.ZERO, Rational.ZERO, false, false);
    }
  } else if (dom.kind === "int") {
    const lo = dom.lo !== null ? new Rational(dom.lo, 1n, true) : null;
    const hi = dom.hi !== null ? new Rational(dom.hi, 1n, true) : null;
    solver.assertVarBound(varName, lo, hi, false, false);
  } else if (dom.kind === "real") {
    const lo = dom.lo.kind === "fin" ? dom.lo.value : null;
    const hi = dom.hi.kind === "fin" ? dom.hi.value : null;
    solver.assertVarBound(varName, lo, hi, false, false);
  }
  return true;
}

function domainToNumericBounds(
  sort: QuantifierDomainSort,
  dom?: PropagatedDomain,
): { lo: number; hi: number; boundedBoth: boolean } {
  if (sort === "Boolean") return { lo: 0, hi: 1, boundedBoth: true };
  if (dom?.kind === "int") {
    const lo = dom.lo !== null ? Number(dom.lo) : -100;
    const hi = dom.hi !== null ? Number(dom.hi) : 100;
    return { lo, hi, boundedBoth: dom.lo !== null && dom.hi !== null };
  }
  if (dom?.kind === "real") {
    const lo = dom.lo.kind === "fin" ? dom.lo.value.toNumber() : -100;
    const hi = dom.hi.kind === "fin" ? dom.hi.value.toNumber() : 100;
    return { lo, hi, boundedBoth: dom.lo.kind === "fin" && dom.hi.kind === "fin" };
  }
  return { lo: -100, hi: 100, boundedBoth: false };
}

type QfCheckResult =
  { status: "sat"; witness: Record<string, SysML2Value> } | { status: "unsat" } | { status: "unknown" };

/**
 * Checks satisfiability of a quantifier-free formula `targetAst` (or `not targetAst` when `negateTarget = true`).
 */
function checkQuantifierFreeSat(
  targetAst: SysML2ExprAst,
  negateTarget: boolean,
  varSorts: ReadonlyMap<string, QuantifierDomainSort>,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): QfCheckResult {
  const effectiveFormula: SysML2ExprAst = negateTarget
    ? { kind: "UnaryExpr", op: "not", operand: targetAst }
    : targetAst;
  const branches = expandToDnf(targetAst, negateTarget);
  if (!branches) {
    return { status: "unknown" };
  }
  if (branches.length === 0) {
    return { status: "unsat" };
  }

  let sawUnknownBranch = false;

  for (const branch of branches) {
    if (branch.length === 0) {
      // Tautological branch: build default witness from variable domains
      const defaultWitness: Record<string, SysML2Value> = {};
      for (const [v, sort] of varSorts.entries()) {
        const dom = narrowedRanges?.get(v);
        if (dom?.kind === "empty") {
          defaultWitness[v] = { kind: "integer", value: 0n };
          break;
        }
        if (sort === "Boolean") {
          defaultWitness[v] = { kind: "boolean", value: dom?.kind === "bool" ? dom.canBeTrue : true };
        } else if (sort === "Integer") {
          const val =
            dom?.kind === "int" && dom.lo !== null ? dom.lo : dom?.kind === "int" && dom.hi !== null ? dom.hi : 0n;
          defaultWitness[v] = { kind: "integer", value: val };
        } else {
          const val =
            dom?.kind === "real" && dom.lo.kind === "fin"
              ? dom.lo.value
              : dom?.kind === "real" && dom.hi.kind === "fin"
                ? dom.hi.value
                : Rational.ZERO;
          defaultWitness[v] = rationalToSysML2Value(val, sort);
        }
      }
      if (verifyExactWitness(effectiveFormula, defaultWitness)) {
        return { status: "sat", witness: defaultWitness };
      }
    }

    const branchVars = new Set<string>(varSorts.keys());
    for (const atom of branch) {
      for (const id of collectExpressionIdentifiers(atom.lhsAst)) branchVars.add(id);
      for (const id of collectExpressionIdentifiers(atom.rhsAst)) branchVars.add(id);
    }

    const exactSolver = new ExactLraSimplexSolver();
    let linearConflict = false;
    let allLinear = true;
    let hasIntOrBool = false;
    const linearAtoms: Array<{ coeffs: Record<string, Rational>; op: "==" | "<=" | "<" | ">=" | ">"; rhs: Rational }> =
      [];
    const nonlinearPolys: Array<{ terms: ExactPolyTerm[]; op: NRAPredicateOp; isStrict: boolean }> = [];
    let branchUnsupported = false;

    for (const v of branchVars) {
      const sort = varSorts.get(v) ?? "Real";
      if (sort === "Integer" || sort === "Boolean") hasIntOrBool = true;
      if (!seedSolverWithDomain(exactSolver, v, sort, narrowedRanges?.get(v))) {
        linearConflict = true;
        break;
      }
    }
    if (linearConflict) continue;

    let litId = 1;
    for (const atom of branch) {
      const lLin = linearizeAstRational(atom.lhsAst);
      const rLin = linearizeAstRational(atom.rhsAst);
      if (lLin && rLin && atom.op !== "!=") {
        const merged = new Map<string, Rational>(lLin.terms);
        for (const [k, v] of rLin.terms) {
          const next = (merged.get(k) ?? Rational.ZERO).sub(v);
          if (next.isZero()) merged.delete(k);
          else merged.set(k, next);
        }
        const coeffs: Record<string, Rational> = {};
        for (const [k, v] of merged) coeffs[k] = v;
        const rhs = rLin.constant.sub(lLin.constant);
        linearAtoms.push({ coeffs, op: atom.op, rhs });
        exactSolver.assertConstraint({ coeffs, op: atom.op, rhs, litId: litId++ });
        continue;
      }

      allLinear = false;
      const lPoly = astToExactPoly(atom.lhsAst);
      const rPoly = astToExactPoly(atom.rhsAst);
      if (!lPoly || !rPoly || atom.op === "!=") {
        branchUnsupported = true;
        break;
      }
      const diffPoly = addPolyTerms(lPoly, rPoly, -1);
      nonlinearPolys.push({
        terms: diffPoly,
        op: atom.op,
        isStrict: atom.op === "<" || atom.op === ">",
      });
    }

    if (branchUnsupported) {
      sawUnknownBranch = true;
      continue;
    }

    // 1. Check linear subsystem via exact Simplex / GMI branch-and-bound
    const lraRes = hasIntOrBool ? exactSolver.checkSatLia(128, 16) : exactSolver.checkSat();
    if (!lraRes.isSat) {
      // Linear constraints alone are UNSAT -> entire conjunction is UNSAT!
      continue;
    }

    if (allLinear && lraRes.model) {
      const witness: Record<string, SysML2Value> = {};
      let intValid = true;
      for (const v of branchVars) {
        const sort = varSorts.get(v) ?? "Real";
        const val = lraRes.model.get(v) ?? Rational.ZERO;
        if ((sort === "Integer" || sort === "Boolean") && !val.isInteger()) {
          intValid = false;
          break;
        }
        witness[v] = rationalToSysML2Value(val, sort);
      }
      if (intValid && verifyExactWitness(effectiveFormula, witness)) {
        return { status: "sat", witness };
      }
      sawUnknownBranch = true;
      continue;
    }

    if (allLinear) {
      sawUnknownBranch = true;
      continue;
    }

    // 2. Non-linear polynomial branch:
    // First check exact algebraic UNSAT proofs (globally sound over R)
    let provedPolyUnsat = false;
    for (const np of nonlinearPolys) {
      if (isPolynomialAtomGloballyUnsat(np.terms, np.op)) {
        provedPolyUnsat = true;
        break;
      }
    }
    if (provedPolyUnsat) continue;

    // Also try Gröbner basis over equalities (globally sound over R)
    const varList = Array.from(branchVars);
    const eqPolys: Polynomial[] = [];
    for (const la of linearAtoms) {
      if (la.op === "==") {
        const terms: Term[] = [];
        for (const [k, c] of Object.entries(la.coeffs)) {
          terms.push(new Term(c.toNumber(), new Map([[k, 1]])));
        }
        if (!la.rhs.isZero()) {
          terms.push(new Term(-la.rhs.toNumber(), new Map()));
        }
        eqPolys.push(new Polynomial(terms, varList));
      }
    }
    for (const np of nonlinearPolys) {
      if (np.op === "==") {
        eqPolys.push(exactPolyToRuntimePoly(np.terms, varList));
      }
    }
    if (eqPolys.length > 0 && varList.length > 0) {
      try {
        const gb = reduceGroebnerBasis(computeGroebnerBasis(eqPolys, varList), varList);
        let gbContradiction = false;
        for (const p of gb) {
          if (p.terms.length === 1 && p.terms[0]!.totalDegree() === 0 && Math.abs(p.terms[0]!.coefficient) > 1e-10) {
            gbContradiction = true;
            break;
          }
        }
        if (gbContradiction) continue;
      } catch {
        // Ignore Gröbner failure
      }
    }

    // 3. Search for an exact verified SAT witness (candidate grid + SysML2NRASolver)
    const branchAst = buildBranchAst(branch);
    const allVarsBounded = varList.every(
      (v) => domainToNumericBounds(varSorts.get(v) ?? "Real", narrowedRanges?.get(v)).boundedBoth,
    );

    // 3a. Try exact rational / integer candidate points first (fast & clean witnesses like 1/2, 0, 1, -1)
    if (varList.length <= 3) {
      const realCandidates: Rational[] = [
        Rational.ZERO,
        Rational.ONE,
        Rational.NEG_ONE,
        new Rational(1n, 2n, true),
        new Rational(-1n, 2n, true),
        new Rational(2n, 1n, true),
        new Rational(-2n, 1n, true),
        new Rational(1n, 4n, true),
        new Rational(3n, 2n, true),
        new Rational(3n, 1n, true),
        new Rational(-3n, 1n, true),
      ];
      const intCandidates: Rational[] = [
        Rational.ZERO,
        Rational.ONE,
        Rational.NEG_ONE,
        new Rational(2n, 1n, true),
        new Rational(-2n, 1n, true),
        new Rational(3n, 1n, true),
        new Rational(-3n, 1n, true),
        new Rational(4n, 1n, true),
        new Rational(-4n, 1n, true),
        new Rational(5n, 1n, true),
        new Rational(-5n, 1n, true),
      ];

      const perVarCands = varList.map((v) => {
        const sort = varSorts.get(v) ?? "Real";
        const dom = narrowedRanges?.get(v);
        if (sort === "Boolean") return [Rational.ZERO, Rational.ONE];
        const base = sort === "Integer" ? intCandidates : realCandidates;
        const extra: Rational[] = [];
        if (dom?.kind === "int") {
          if (dom.lo !== null) {
            extra.push(new Rational(dom.lo, 1n, true), new Rational(dom.lo + 1n, 1n, true));
          }
          if (dom.hi !== null) {
            extra.push(new Rational(dom.hi, 1n, true), new Rational(dom.hi - 1n, 1n, true));
          }
        } else if (dom?.kind === "real") {
          if (dom.lo.kind === "fin") extra.push(dom.lo.value);
          if (dom.hi.kind === "fin") extra.push(dom.hi.value);
        }
        if (lraRes.model?.has(v)) {
          const m = lraRes.model.get(v)!;
          if (sort === "Integer") {
            extra.push(new Rational(m.floor(), 1n, true), new Rational(m.ceil(), 1n, true));
          } else {
            extra.push(m);
          }
        }
        return [...extra, ...base];
      });

      const foundCandidate = searchCandidateGrid(varList, perVarCands, varSorts, branchAst, effectiveFormula);
      if (foundCandidate) {
        return { status: "sat", witness: foundCandidate };
      }
    }

    // 3b. Invoke SysML2NRASolver (interval branch-and-bound + Gröbner)
    const nraVars: Record<string, [number, number]> = {};
    for (const v of varList) {
      const sort = varSorts.get(v) ?? "Real";
      const b = domainToNumericBounds(sort, narrowedRanges?.get(v));
      nraVars[v] = [b.lo, b.hi];
    }
    const nraConstraints: NRAPolynomialConstraint[] = [
      ...linearAtoms.map((la) => {
        const terms: Term[] = [];
        for (const [k, c] of Object.entries(la.coeffs)) {
          terms.push(new Term(c.toNumber(), new Map([[k, 1]])));
        }
        if (!la.rhs.isZero()) {
          terms.push(new Term(-la.rhs.toNumber(), new Map()));
        }
        return { polynomial: new Polynomial(terms, varList), op: la.op };
      }),
      ...nonlinearPolys.map((np) => ({
        polynomial: exactPolyToRuntimePoly(np.terms, varList),
        op: np.op,
      })),
    ];

    const nraRes = SysML2NRASolver.solve({
      variables: nraVars,
      constraints: nraConstraints,
      tolerance: 1e-6,
      maxIterations: 800,
    });

    if (nraRes.status === "sat" && nraRes.model) {
      const candidate: Record<string, SysML2Value> = {};
      for (const v of varList) {
        const sort = varSorts.get(v) ?? "Real";
        const num = nraRes.model[v] ?? 0;
        if (sort === "Integer") {
          candidate[v] = { kind: "integer", value: BigInt(Math.round(num)) };
        } else if (sort === "Boolean") {
          candidate[v] = { kind: "boolean", value: Math.abs(num) >= 0.5 };
        } else {
          // Try snapping close binary fractions (e.g. 0.5 -> 1/2) cleanly if valid
          const rounded256 = Math.round(num * 256);
          const rat256 = new Rational(BigInt(rounded256), 256n);
          candidate[v] =
            Math.abs(rat256.toNumber() - num) < 1e-6 ? rationalToSysML2Value(rat256, sort) : fromJsNumber(num);
        }
      }
      if (verifyExactWitness(branchAst, candidate) && verifyExactWitness(effectiveFormula, candidate)) {
        return { status: "sat", witness: candidate };
      }
      // Fallback to raw NRA floating witness if exact snap didn't hold
      const rawCandidate: Record<string, SysML2Value> = {};
      for (const v of varList) {
        const sort = varSorts.get(v) ?? "Real";
        const num = nraRes.model[v] ?? 0;
        rawCandidate[v] =
          sort === "Integer"
            ? { kind: "integer", value: BigInt(Math.round(num)) }
            : sort === "Boolean"
              ? { kind: "boolean", value: Math.abs(num) >= 0.5 }
              : fromJsNumber(num);
      }
      if (verifyExactWitness(branchAst, rawCandidate) && verifyExactWitness(effectiveFormula, rawCandidate)) {
        return { status: "sat", witness: rawCandidate };
      }
    }

    if (nraRes.status === "unsat" && allVarsBounded) {
      // Sound UNSAT only when all variables truly have finite declared/narrowed bounds
      continue;
    }

    sawUnknownBranch = true;
  }

  return sawUnknownBranch ? { status: "unknown" } : { status: "unsat" };
}

function searchCandidateGrid(
  varList: readonly string[],
  perVarCands: readonly Rational[][],
  varSorts: ReadonlyMap<string, QuantifierDomainSort>,
  branchAst: SysML2ExprAst,
  formulaAst: SysML2ExprAst,
): Record<string, SysML2Value> | null {
  if (varList.length === 0) return null;
  let attempts = 0;
  const maxAttempts = 400;
  const current: Record<string, SysML2Value> = {};

  const dfs = (idx: number): Record<string, SysML2Value> | null => {
    if (attempts >= maxAttempts) return null;
    if (idx === varList.length) {
      attempts++;
      if (verifyExactWitness(branchAst, current) && verifyExactWitness(formulaAst, current)) {
        return { ...current };
      }
      return null;
    }
    const v = varList[idx]!;
    const sort = varSorts.get(v) ?? "Real";
    for (const c of perVarCands[idx]!) {
      current[v] = rationalToSysML2Value(c, sort);
      const hit = dfs(idx + 1);
      if (hit) return hit;
    }
    return null;
  };

  return dfs(0);
}

/** Extracts interesting boundary constants from comparison ASTs to enrich MBQI seed points. */
function collectBoundaryConstants(node: SysML2ExprAst, out = new Set<number>()): Set<number> {
  if (node.kind === "NumberLiteral" && Number.isFinite(node.value)) {
    out.add(node.value);
    out.add(node.value + 1);
    out.add(node.value - 1);
  } else if (node.kind === "UnaryExpr") {
    if (node.op === "-" && node.operand.kind === "NumberLiteral" && Number.isFinite(node.operand.value)) {
      const v = -node.operand.value;
      out.add(v);
      out.add(v + 1);
      out.add(v - 1);
    } else {
      collectBoundaryConstants(node.operand, out);
    }
  } else if (node.kind === "BinaryExpr") {
    collectBoundaryConstants(node.left, out);
    collectBoundaryConstants(node.right, out);
  } else if (node.kind === "ConditionalExpr") {
    collectBoundaryConstants(node.condition, out);
    collectBoundaryConstants(node.thenExpr, out);
    collectBoundaryConstants(node.elseExpr, out);
  }
  return out;
}

/**
 * Attempts symbolic linear Skolemization for `forall X | exists Y | P(X, Y)`:
 * fits `y_j = c_0 + sum_i c_i * x_i` from either direct equality terms or sampled `(X, Y)` witnesses,
 * then globally proves `forall X | P(X, Skolem(X))` using the exact single-block universal solver.
 */
function tryLinearSkolemProof(
  univBinders: readonly QuantifiedBinder[],
  exBinders: readonly QuantifiedBinder[],
  bodyAst: SysML2ExprAst,
  varSorts: ReadonlyMap<string, QuantifierDomainSort>,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): boolean {
  const univVars = univBinders.map((b) => b.varName);
  const exVars = exBinders.map((b) => b.varName);

  // Build candidate linear Skolem expressions for each existential variable
  const skolemMaps: Map<string, SysML2ExprAst>[] = [];

  // Strategy 1: Direct equality extraction (for single existential variable `y` in `a*y + L(X) == 0`)
  if (exVars.length === 1) {
    const yName = exVars[0]!;
    const ySort = varSorts.get(yName) ?? "Real";
    const candidates = extractLinearEqualitySkolemCandidates(bodyAst, yName, ySort, varSorts);
    for (const skAst of candidates) {
      skolemMaps.push(new Map([[yName, skAst]]));
    }
  }

  // Strategy 2: Sample witness interpolation for `y_j = c_0 + sum_i c_i * x_i`
  const exOnlySorts = new Map<string, QuantifierDomainSort>();
  for (const [k, s] of varSorts) {
    if (!univVars.includes(k)) exOnlySorts.set(k, s);
  }

  const solveForXPoint = (xPt: Record<string, Rational>): Record<string, Rational> | null => {
    const subs = new Map<string, SysML2ExprAst>();
    for (const x of univVars) {
      subs.set(x, astFromRational(xPt[x] ?? Rational.ZERO));
    }
    const inst = substituteAst(bodyAst, subs);
    const res = checkQuantifierFreeSat(inst, false, exOnlySorts, narrowedRanges);
    if (res.status !== "sat") return null;
    const out: Record<string, Rational> = {};
    for (const y of exVars) {
      const v = res.witness[y];
      const r = v ? sysmlValueToRational(v) : Rational.ZERO;
      if (!r) return null;
      out[y] = r;
    }
    return out;
  };

  // Sample origin e_0 = (0,...,0) and basis points e_i = (0,...,1,...,0)
  const zeroX: Record<string, Rational> = {};
  for (const x of univVars) zeroX[x] = Rational.ZERO;
  const yAtZero = solveForXPoint(zeroX);

  if (yAtZero) {
    const slopes = new Map<string, Map<string, Rational>>();
    for (const y of exVars) slopes.set(y, new Map());
    let fitValid = true;

    for (const x of univVars) {
      const unitX: Record<string, Rational> = { ...zeroX, [x]: Rational.ONE };
      const yAtUnit = solveForXPoint(unitX);
      if (!yAtUnit) {
        fitValid = false;
        break;
      }
      for (const y of exVars) {
        const slope = yAtUnit[y]!.sub(yAtZero[y]!);
        const ySort = varSorts.get(y) ?? "Real";
        const xSort = varSorts.get(x) ?? "Real";
        if (ySort === "Integer" && (!yAtZero[y]!.isInteger() || (xSort === "Integer" && !slope.isInteger()))) {
          fitValid = false;
          break;
        }
        if (ySort === "Boolean") {
          fitValid = false;
          break;
        }
        slopes.get(y)!.set(x, slope);
      }
      if (!fitValid) break;
    }

    if (fitValid) {
      const m = new Map<string, SysML2ExprAst>();
      for (const y of exVars) {
        let skAst: SysML2ExprAst = astFromRational(yAtZero[y]!);
        for (const x of univVars) {
          const c = slopes.get(y)!.get(x) ?? Rational.ZERO;
          if (c.isZero()) continue;
          const termAst: SysML2ExprAst = c.equals(Rational.ONE)
            ? { kind: "Identifier", name: x }
            : {
                kind: "BinaryExpr",
                op: "*",
                left: astFromRational(c),
                right: { kind: "Identifier", name: x },
              };
          skAst =
            yAtZero[y]!.isZero() && skAst.kind === "NumberLiteral"
              ? termAst
              : { kind: "BinaryExpr", op: "+", left: skAst, right: termAst };
        }
        m.set(y, skAst);
      }
      skolemMaps.push(m);
    }
  }

  // Test each synthesized Skolem map by proving `forall X | P(X, Skolem(X))` globally
  const univSorts = new Map<string, QuantifierDomainSort>();
  for (const [k, s] of varSorts) {
    if (!exVars.includes(k)) univSorts.set(k, s);
  }

  for (const skMap of skolemMaps) {
    const skBody = substituteAst(bodyAst, skMap);
    const check = checkQuantifierFreeSat(skBody, true, univSorts, narrowedRanges);
    if (check.status === "unsat") {
      return true;
    }
  }

  return false;
}

function extractLinearEqualitySkolemCandidates(
  node: SysML2ExprAst,
  yName: string,
  ySort: QuantifierDomainSort,
  varSorts: ReadonlyMap<string, QuantifierDomainSort>,
): SysML2ExprAst[] {
  const out: SysML2ExprAst[] = [];
  const visit = (n: SysML2ExprAst): void => {
    if (n.kind === "BinaryExpr") {
      if (n.op === "==") {
        const lLin = linearizeAstRational(n.left);
        const rLin = linearizeAstRational(n.right);
        if (lLin && rLin) {
          const coeffY = (lLin.terms.get(yName) ?? Rational.ZERO).sub(rLin.terms.get(yName) ?? Rational.ZERO);
          if (!coeffY.isZero()) {
            // coeffY * y + rest = 0  ==>  y = -rest / coeffY
            const constTerm = lLin.constant.sub(rLin.constant).neg().div(coeffY);
            let ok = ySort !== "Integer" || constTerm.isInteger();
            let exprAst: SysML2ExprAst = astFromRational(constTerm);
            const allVars = new Set([...lLin.terms.keys(), ...rLin.terms.keys()]);
            for (const v of allVars) {
              if (v === yName) continue;
              const c = (lLin.terms.get(v) ?? Rational.ZERO)
                .sub(rLin.terms.get(v) ?? Rational.ZERO)
                .neg()
                .div(coeffY);
              if (c.isZero()) continue;
              if (ySort === "Integer" && ((varSorts.get(v) ?? "Real") !== "Integer" || !c.isInteger())) {
                ok = false;
                break;
              }
              const termAst: SysML2ExprAst = c.equals(Rational.ONE)
                ? { kind: "Identifier", name: v }
                : { kind: "BinaryExpr", op: "*", left: astFromRational(c), right: { kind: "Identifier", name: v } };
              exprAst =
                constTerm.isZero() && exprAst.kind === "NumberLiteral"
                  ? termAst
                  : { kind: "BinaryExpr", op: "+", left: exprAst, right: termAst };
            }
            if (ok) out.push(exprAst);
          }
        }
        return;
      }
      visit(n.left);
      visit(n.right);
    } else if (n.kind === "UnaryExpr") {
      visit(n.operand);
    }
  };
  visit(node);
  return out;
}

/**
 * Verifies a quantified SysML v2 / KerML constraint (`forall` / `exists` over Real, Integer, Boolean domains).
 */
export function verifyQuantifiedSysmlConstraint(
  db: QueryDB | undefined,
  astOrExpr: SysML2ExprAst | string,
  scopeSym?: SymbolEntry,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): QuantifierVerificationResult {
  const ast = typeof astOrExpr === "string" ? parseKermlExpression(astOrExpr) : astOrExpr;
  const stripped = stripLeadingQuantifiers(ast);

  // Expand finite Boolean quantifiers when there are no arithmetic quantifiers left
  const expanded = expandFiniteBooleanQuantifiers(stripped.quantifiers, stripped.body);
  const quantifiers = expanded.quantifiers;
  let body = expanded.body;

  // Rename shadowed variables uniquely if the same variable name appears twice in the prefix
  const seenNames = new Set<string>();
  const uniqueQuantifiers: QuantifiedBinder[] = [];
  const renameStack: Array<readonly [string, string]> = [];
  for (let i = 0; i < quantifiers.length; i++) {
    const q = quantifiers[i]!;
    if (seenNames.has(q.varName)) {
      const fresh = `__q_${q.varName}_${i}`;
      renameStack.push([q.varName, fresh]);
      uniqueQuantifiers.push({ ...q, varName: fresh });
    } else {
      seenNames.add(q.varName);
      uniqueQuantifiers.push(q);
    }
  }
  if (renameStack.length > 0) {
    body = rewriteExpressionIdentifiers(body, renameStack);
  }

  // Build variable sort map from quantifiers + narrowedRanges + QueryDB attribute types
  const varSorts = new Map<string, QuantifierDomainSort>();
  const freeIds = collectExpressionIdentifiers(body);
  for (const id of freeIds) {
    const dom = narrowedRanges?.get(id);
    if (dom?.kind === "int") varSorts.set(id, "Integer");
    else if (dom?.kind === "bool") varSorts.set(id, "Boolean");
    else if (db && scopeSym) {
      const children = db.childrenOf(scopeSym.id) ?? [];
      const match = children.find((c) => c.name === id);
      if (match) {
        const inferred = inferSymbolSmtSort(db, match);
        if (inferred.kind === "int") {
          varSorts.set(id, "Integer");
        } else if (inferred.kind === "bool") {
          varSorts.set(id, "Boolean");
        } else {
          varSorts.set(id, "Real");
        }
      } else {
        varSorts.set(id, "Real");
      }
    } else {
      varSorts.set(id, "Real");
    }
  }
  for (const q of uniqueQuantifiers) {
    varSorts.set(q.varName, q.varType ?? "Real");
  }

  // Case 0: Quantifier-free (including fully expanded finite Boolean quantifiers)
  if (uniqueQuantifiers.length === 0) {
    const satCheck = checkQuantifierFreeSat(body, false, varSorts, narrowedRanges);
    if (satCheck.status === "unsat") {
      return {
        verdict: "violated",
        reason: `Formula '${formatSysML2Expr(body)}' is unsatisfiable.`,
        quantifiers: stripped.quantifiers,
      };
    }
    const unsatNegCheck = checkQuantifierFreeSat(body, true, varSorts, narrowedRanges);
    if (unsatNegCheck.status === "unsat") {
      return {
        verdict: "satisfied",
        reason: `Formula '${formatSysML2Expr(body)}' is valid.`,
        quantifiers: stripped.quantifiers,
      };
    }
    if (unsatNegCheck.status === "sat") {
      return {
        verdict: "violated",
        reason: `Counterexample falsifies '${formatSysML2Expr(body)}'.`,
        counterexample: unsatNegCheck.witness,
        quantifiers: stripped.quantifiers,
      };
    }
    return {
      verdict: "undecided",
      reason: `Could not decide quantifier-free formula '${formatSysML2Expr(body)}'.`,
      quantifiers: stripped.quantifiers,
    };
  }

  // Check if body itself contains nested quantifiers (not at top-level prefix)
  if (body.kind === "QuantifiedExpr") {
    return {
      verdict: "undecided",
      reason: "Nested non-prenex quantifiers inside subexpressions are outside the decidable prenex fragment.",
      quantifiers: stripped.quantifiers,
    };
  }

  const allForall = uniqueQuantifiers.every((q) => q.quantifier === "forall");
  const allExists = uniqueQuantifiers.every((q) => q.quantifier === "exists");

  // Case 1: Single-block universal `forall x1..xn | P(x)`
  if (allForall) {
    const negCheck = checkQuantifierFreeSat(body, true, varSorts, narrowedRanges);
    if (negCheck.status === "unsat") {
      return {
        verdict: "satisfied",
        reason: `Universal invariant holds for all ${uniqueQuantifiers.map((q) => `${q.varName} : ${q.varType ?? "Real"}`).join(", ")} (negation is UNSAT).`,
        quantifiers: stripped.quantifiers,
      };
    }
    if (negCheck.status === "sat") {
      const filteredCounterexample: Record<string, SysML2Value> = {};
      for (const q of uniqueQuantifiers) {
        if (negCheck.witness[q.varName] !== undefined) {
          filteredCounterexample[q.varName] = negCheck.witness[q.varName]!;
        }
      }
      for (const [k, v] of Object.entries(negCheck.witness)) {
        if (!(k in filteredCounterexample)) filteredCounterexample[k] = v;
      }
      return {
        verdict: "violated",
        reason: `Universal invariant refuted by counterexample: ${Object.entries(filteredCounterexample)
          .map(
            ([k, v]) =>
              `${k} = ${v.kind === "integer" ? v.value.toString() : v.kind === "rational" ? v.value.format("exact") : String(sysmlValueToNumber(v) ?? "")}`,
          )
          .join(", ")}.`,
        counterexample: filteredCounterexample,
        quantifiers: stripped.quantifiers,
      };
    }
    return {
      verdict: "undecided",
      reason: "Could not prove or refute universal quantified constraint within solver bounds.",
      quantifiers: stripped.quantifiers,
    };
  }

  // Case 2: Single-block existential `exists y1..ym | P(y)`
  if (allExists) {
    const posCheck = checkQuantifierFreeSat(body, false, varSorts, narrowedRanges);
    if (posCheck.status === "sat") {
      const filteredWitness: Record<string, SysML2Value> = {};
      for (const q of uniqueQuantifiers) {
        if (posCheck.witness[q.varName] !== undefined) {
          filteredWitness[q.varName] = posCheck.witness[q.varName]!;
        }
      }
      for (const [k, v] of Object.entries(posCheck.witness)) {
        if (!(k in filteredWitness)) filteredWitness[k] = v;
      }
      return {
        verdict: "satisfied",
        reason: `Existential constraint satisfied by witness: ${Object.entries(filteredWitness)
          .map(
            ([k, v]) =>
              `${k} = ${v.kind === "integer" ? v.value.toString() : v.kind === "rational" ? v.value.format("exact") : String(sysmlValueToNumber(v) ?? "")}`,
          )
          .join(", ")}.`,
        witness: filteredWitness,
        quantifiers: stripped.quantifiers,
      };
    }
    if (posCheck.status === "unsat") {
      return {
        verdict: "violated",
        reason: `Existential constraint is unsatisfiable for all ${uniqueQuantifiers.map((q) => `${q.varName} : ${q.varType ?? "Real"}`).join(", ")}.`,
        quantifiers: stripped.quantifiers,
      };
    }
    return {
      verdict: "undecided",
      reason: "Could not prove or refute existential quantified constraint within solver bounds.",
      quantifiers: stripped.quantifiers,
    };
  }

  // Case 3: Alternated quantifiers (`forall X | exists Y | P(X, Y)` or `exists X | forall Y | P(X, Y)`)
  // Split prefix into maximal contiguous blocks
  const firstQ = uniqueQuantifiers[0]!.quantifier;
  let splitIdx = 0;
  while (splitIdx < uniqueQuantifiers.length && uniqueQuantifiers[splitIdx]!.quantifier === firstQ) {
    splitIdx++;
  }
  const block1 = uniqueQuantifiers.slice(0, splitIdx);
  const block2 = uniqueQuantifiers.slice(splitIdx);
  const isTwoBlockForallExists = firstQ === "forall" && block2.every((q) => q.quantifier === "exists");
  const isTwoBlockExistsForall = firstQ === "exists" && block2.every((q) => q.quantifier === "forall");

  if (isTwoBlockForallExists) {
    return verifyForallExists(block1, block2, body, varSorts, stripped.quantifiers, narrowedRanges);
  }

  if (isTwoBlockExistsForall) {
    // `exists X | forall Y | P(X, Y)` is equivalent to `not (forall X | exists Y | not P(X, Y))`
    const negBody: SysML2ExprAst = { kind: "UnaryExpr", op: "not", operand: body };
    const dualRes = verifyForallExists(block1, block2, negBody, varSorts, stripped.quantifiers, narrowedRanges);
    if (dualRes.verdict === "violated") {
      return {
        verdict: "satisfied",
        reason: "Existential-universal constraint satisfied by verified witness.",
        witness: dualRes.counterexample,
        quantifiers: stripped.quantifiers,
      };
    }
    if (dualRes.verdict === "satisfied") {
      return {
        verdict: "violated",
        reason: "Existential-universal constraint refuted globally.",
        quantifiers: stripped.quantifiers,
      };
    }
    return {
      verdict: "undecided",
      reason: "Could not decide existential-universal constraint within MBQI budget.",
      quantifiers: stripped.quantifiers,
    };
  }

  return {
    verdict: "undecided",
    reason: "Quantifier alternation depth >= 3 is outside the decidable bounded instantiation fragment.",
    quantifiers: stripped.quantifiers,
  };
}

function verifyForallExists(
  univBinders: readonly QuantifiedBinder[],
  exBinders: readonly QuantifiedBinder[],
  bodyAst: SysML2ExprAst,
  varSorts: ReadonlyMap<string, QuantifierDomainSort>,
  originalQuantifiers: QuantifiedBinder[],
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain>,
): QuantifierVerificationResult {
  const univVars = univBinders.map((b) => b.varName);
  const exVars = exBinders.map((b) => b.varName);

  const exOnlySorts = new Map<string, QuantifierDomainSort>();
  const univOnlySorts = new Map<string, QuantifierDomainSort>();
  for (const [k, s] of varSorts) {
    if (!univVars.includes(k)) exOnlySorts.set(k, s);
    if (!exVars.includes(k)) univOnlySorts.set(k, s);
  }

  // 1. Bounded MBQI Refutation Loop: look for concrete X that makes `exists Y | P(X, Y)` UNSAT
  const boundaryNums = Array.from(collectBoundaryConstants(bodyAst)).slice(0, 8);
  const seedValuesPerVar = univBinders.map((b) => {
    const sort = varSorts.get(b.varName) ?? "Real";
    const dom = narrowedRanges?.get(b.varName);
    if (sort === "Boolean") return [Rational.ZERO, Rational.ONE];
    const baseNums =
      sort === "Integer"
        ? [0, 1, -1, 2, -2, 3, -3, ...boundaryNums.filter((n) => Number.isInteger(n))]
        : [0, 1, -1, 0.5, -0.5, 2, -2, ...boundaryNums];
    const seen = new Set<string>();
    const rats: Rational[] = [];
    const addRat = (r: Rational) => {
      const key = `${r.num}/${r.den}`;
      if (!seen.has(key)) {
        seen.add(key);
        rats.push(r);
      }
    };
    if (dom?.kind === "int") {
      if (dom.lo !== null) addRat(new Rational(dom.lo, 1n, true));
      if (dom.hi !== null) addRat(new Rational(dom.hi, 1n, true));
    } else if (dom?.kind === "real") {
      if (dom.lo.kind === "fin") addRat(dom.lo.value);
      if (dom.hi.kind === "fin") addRat(dom.hi.value);
    }
    for (const n of baseNums) {
      if (Number.isFinite(n)) {
        try {
          const r = Rational.fromNumber(n);
          if (sort !== "Integer" || r.isInteger()) addRat(r);
        } catch {
          // ignore
        }
      }
    }
    return rats;
  });

  const candidateQueue: Array<Record<string, Rational>> = [];
  const seenCandidates = new Set<string>();
  const enqueueCandidate = (pt: Record<string, Rational>) => {
    const sig = univVars.map((v) => `${v}=${pt[v]!.num}/${pt[v]!.den}`).join(",");
    if (!seenCandidates.has(sig)) {
      seenCandidates.add(sig);
      candidateQueue.push(pt);
    }
  };

  // Seed diagonal + single-coordinate variations
  if (univVars.length === 1) {
    const v = univVars[0]!;
    for (const r of seedValuesPerVar[0]!) {
      enqueueCandidate({ [v]: r });
    }
  } else {
    const baseZero: Record<string, Rational> = {};
    for (let i = 0; i < univVars.length; i++) {
      baseZero[univVars[i]!] = seedValuesPerVar[i]![0] ?? Rational.ZERO;
    }
    enqueueCandidate(baseZero);
    for (let i = 0; i < univVars.length; i++) {
      for (const r of seedValuesPerVar[i]!.slice(0, 4)) {
        enqueueCandidate({ ...baseZero, [univVars[i]!]: r });
      }
    }
  }

  let iterations = 0;
  while (candidateQueue.length > 0 && iterations < MAX_MBQI_ITERATIONS) {
    iterations++;
    const xPt = candidateQueue.shift()!;
    const xSubs = new Map<string, SysML2ExprAst>();
    const xValMap: Record<string, SysML2Value> = {};
    for (const b of univBinders) {
      const r = xPt[b.varName] ?? Rational.ZERO;
      xSubs.set(b.varName, astFromRational(r));
      xValMap[b.varName] = rationalToSysML2Value(r, varSorts.get(b.varName) ?? "Real");
    }

    const instForY = substituteAst(bodyAst, xSubs);
    const yRes = checkQuantifierFreeSat(instForY, false, exOnlySorts, narrowedRanges);

    if (yRes.status === "unsat") {
      return {
        verdict: "violated",
        reason: `MBQI refuted alternation: no existential witness exists for ${Object.entries(xValMap)
          .map(
            ([k, v]) =>
              `${k} = ${v.kind === "integer" ? v.value.toString() : v.kind === "rational" ? v.value.format("exact") : String(sysmlValueToNumber(v) ?? "")}`,
          )
          .join(", ")}.`,
        counterexample: xValMap,
        quantifiers: originalQuantifiers,
      };
    }

    if (yRes.status === "sat") {
      // MBQI step: find a new X that falsifies this concrete Y witness!
      const ySubs = new Map<string, SysML2ExprAst>();
      for (const y of exVars) {
        const yVal = yRes.witness[y];
        const yRat = yVal ? sysmlValueToRational(yVal) : Rational.ZERO;
        if (yRat) ySubs.set(y, astFromRational(yRat));
      }
      const instForX = substituteAst(bodyAst, ySubs);
      const falsifyX = checkQuantifierFreeSat(instForX, true, univOnlySorts, narrowedRanges);
      if (falsifyX.status === "unsat") {
        // Constant witness Y works for ALL X!
        return {
          verdict: "satisfied",
          reason: "Alternated quantifier satisfied by constant existential witness across entire universal domain.",
          quantifiers: originalQuantifiers,
        };
      }
      if (falsifyX.status === "sat") {
        const nextX: Record<string, Rational> = {};
        let valid = true;
        for (const x of univVars) {
          const r = falsifyX.witness[x] ? sysmlValueToRational(falsifyX.witness[x]!) : null;
          if (!r) {
            valid = false;
            break;
          }
          nextX[x] = r;
        }
        if (valid) enqueueCandidate(nextX);
      }
    }
  }

  // 2. Try Symbolic Linear Skolemization (`y = c0 + c1*x`) + Global Universal Proof
  if (tryLinearSkolemProof(univBinders, exBinders, bodyAst, varSorts, narrowedRanges)) {
    return {
      verdict: "satisfied",
      reason: "Alternated quantifier proved globally via symbolic linear Skolemization.",
      quantifiers: originalQuantifiers,
    };
  }

  return {
    verdict: "undecided",
    reason: `Alternated quantifier could not be settled within ${MAX_MBQI_ITERATIONS} MBQI instantiations.`,
    quantifiers: originalQuantifiers,
  };
}
