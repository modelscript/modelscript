// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ExactLraSimplexSolver,
  OCTAGON_INF,
  OCTAGON_INF_F64,
  OctagonDBM,
  OctagonDBMF64,
  Polynomial,
  Rational,
  Term,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import {
  extractSysML2FormulaBlocks,
  type ExtractedConstraint,
  type ExtractedFormulaBlock,
} from "./constraint-extractor.js";
import { computeExactUnitScale, type DimensionVector } from "./dimensions.js";
import {
  evaluateSysML2Expression,
  formatSysML2Expr,
  parseKermlExpression,
  parseSysML2Expression,
  sysmlAstSome,
  type ConstraintVerdict,
  type SysML2ExprAst,
} from "./evaluator.js";
import { fromJsNumber, type SysML2Value } from "./exact-value.js";
import { translateConstraintToSmtLib, type InferredSmtSort, type SmtFreeVarInfo } from "./exporters/smtlib-exporter.js";
import { runZ3SmtScript } from "./exporters/z3-driver.js";
import {
  propagateIntervalDomains,
  type IntervalConstraintInput,
  type PropagatedDomain,
} from "./interval-propagator.js";
import { extractBodyResultExpressionText, SysML2ModelEvaluator } from "./model-evaluator.js";
import { SysML2NRASolver, type NRAPolynomialConstraint, type NRAPredicateOp } from "./nra-solver.js";
import { getConstraintKind } from "./queries.js";
import { RealSimplexSolver, type LinearTerm } from "./real-simplex.js";
import { solveSysmlQfNia } from "./sysml-nia-omt-bridge.js";
import { verifyQuantifiedSysmlConstraint } from "./sysml-quantifier-engine.js";
import { containsMultiTheoryConstruct, solveSysmlMultiTheoryConstraint } from "./sysml-theory-dispatcher.js";
import {
  extractMinimalUnsatCore,
  solveSysmlDisjunctiveCdclT,
  type MinimalUnsatCoreResult,
} from "./sysml-unsat-core.js";
import { verifySatisfactionClaims, type SatisfactionClaimReport } from "./verification.js";
export { parseLinearExpression, RealSimplexSolver, type LinearConstraint } from "./real-simplex.js";
export { OCTAGON_INF, OctagonDBMF64 };

/** Backward-compatible alias for the shared OctagonDBM class. */
export { OctagonDBM as SmtOctagonDBM };

/**
 * Result of SMT requirement consistency verification.
 */
export interface SMTRequirementCheckResult {
  /** True if all requirement constraints are mutually satisfiable. */
  isConsistent: boolean;
  /** Names of requirements participating in an unsatisfiable conflict core. */
  conflictingRequirements: string[];
  /** Detailed list of violated or contradictory constraint expressions. */
  violatedConstraints: {
    /** Original constraint expression text. */
    expression: string;
    /** Enclosing requirement name, if known. */
    requirementName?: string | undefined;
    /** Human-readable explanation of why the constraint is unsatisfiable. */
    reason: string;
  }[];
}

// ─────────────────────────────────────────────────────────────────────
// DNF Expansion & Multi-Theory Solver (OctagonDBMF64 + Simplex + NRA)
// ─────────────────────────────────────────────────────────────────────

type ComparisonOp = "<=" | "<" | ">=" | ">" | "==";
type DnfOp = ComparisonOp | "!=";

interface DnfAtom {
  lhsAst: SysML2ExprAst;
  op: DnfOp;
  rhsAst: SysML2ExprAst;
  lhsDisplay: string;
  rhsDisplay: string;
  expression: string;
  requirementName?: string | undefined;
}

const MAX_DNF_BRANCHES = 128;

function expandAstToDnf(
  node: SysML2ExprAst,
  negated: boolean,
  requirementName?: string,
  enumVarNames?: ReadonlySet<string>,
): DnfAtom[][] {
  if (node.kind === "BooleanLiteral") {
    const val = negated ? !node.value : node.value;
    return val ? [[]] : [];
  }

  if (node.kind === "UnaryExpr" && node.op === "not") {
    return expandAstToDnf(node.operand, !negated, requirementName, enumVarNames);
  }

  if (node.kind === "ConditionalExpr") {
    // `if C then T else E` === `(C and T) or (not C and E)`
    const asDisjunction: SysML2ExprAst = {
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
    return expandAstToDnf(asDisjunction, negated, requirementName, enumVarNames);
  }

  if (node.kind === "BinaryExpr") {
    if (node.op === "and" || node.op === "or" || node.op === "implies" || node.op === "xor") {
      if (node.op === "xor") {
        // Positive: `(L and not R) or (not L and R)`; Negated: `(L and R) or (not L and not R)`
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
        return expandAstToDnf(rewritten, false, requirementName, enumVarNames);
      }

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

      const leftBranches = expandAstToDnf(node.left, leftNeg, requirementName, enumVarNames);
      const rightBranches = expandAstToDnf(node.right, rightNeg, requirementName, enumVarNames);

      if (effectiveOp === "or") {
        return [...leftBranches, ...rightBranches].slice(0, MAX_DNF_BRANCHES);
      }

      const product: DnfAtom[][] = [];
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
      let rawOp = node.op;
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

      const lhsDisplay = formatSysML2Expr(node.left);
      const rhsDisplay = formatSysML2Expr(node.right);

      if (rawOp === "!=") {
        const isEnumOperand = (n: SysML2ExprAst): boolean =>
          n.kind === "Identifier" && (n.name.includes("::") || Boolean(enumVarNames?.has(n.name)));
        if (enumVarNames && (isEnumOperand(node.left) || isEnumOperand(node.right))) {
          return [
            [
              {
                lhsAst: node.left,
                op: "!=",
                rhsAst: node.right,
                lhsDisplay,
                rhsDisplay,
                expression: `${lhsDisplay} != ${rhsDisplay}`,
                requirementName,
              },
            ],
          ];
        }
        // Over reals, `lhs != rhs` <=> `(lhs < rhs) OR (lhs > rhs)`
        if (node.left.kind === "StringLiteral" || node.right.kind === "StringLiteral") {
          return [
            [
              {
                lhsAst: node.left,
                op: "<",
                rhsAst: node.right,
                lhsDisplay,
                rhsDisplay,
                expression: `${lhsDisplay} != ${rhsDisplay}`,
                requirementName,
              },
            ],
          ];
        }
        return [
          [
            {
              lhsAst: node.left,
              op: "<",
              rhsAst: node.right,
              lhsDisplay,
              rhsDisplay,
              expression: `${lhsDisplay} < ${rhsDisplay}`,
              requirementName,
            },
          ],
          [
            {
              lhsAst: node.left,
              op: ">",
              rhsAst: node.right,
              lhsDisplay,
              rhsDisplay,
              expression: `${lhsDisplay} > ${rhsDisplay}`,
              requirementName,
            },
          ],
        ];
      }

      return [
        [
          {
            lhsAst: node.left,
            op: rawOp,
            rhsAst: node.right,
            lhsDisplay,
            rhsDisplay,
            expression: `${lhsDisplay} ${rawOp} ${rhsDisplay}`,
            requirementName,
          },
        ],
      ];
    }
  }

  if (node.kind === "Identifier") {
    // Boolean proposition identifier (`coolingActive` / `not coolingActive`)
    const targetVal = negated ? 0 : 1;
    const rhsLit: SysML2ExprAst = { kind: "NumberLiteral", value: targetVal };
    return [
      [
        {
          lhsAst: node,
          op: "==",
          rhsAst: rhsLit,
          lhsDisplay: node.name,
          rhsDisplay: String(targetVal),
          expression: negated ? `not (${node.name})` : node.name,
          requirementName,
        },
      ],
    ];
  }

  return [[]];
}

interface LinearForm {
  terms: Map<string, number>;
  constant: number;
}

function linearizeAst(node: SysML2ExprAst, parameterEnv: Readonly<Record<string, number>>): LinearForm | null {
  switch (node.kind) {
    case "NumberLiteral":
      return { terms: new Map(), constant: node.value };
    case "BooleanLiteral":
      return { terms: new Map(), constant: node.value ? 1 : 0 };
    case "StringLiteral":
      return null;
    case "Identifier": {
      if (node.name in parameterEnv) {
        const val = parameterEnv[node.name]!;
        if (Number.isFinite(val)) {
          return { terms: new Map(), constant: val };
        }
      }
      const m = new Map<string, number>();
      m.set(node.name, 1);
      return { terms: m, constant: 0 };
    }
    case "UnaryExpr": {
      const sub = linearizeAst(node.operand, parameterEnv);
      if (!sub) return null;
      if (node.op === "+") return sub;
      if (node.op === "-") {
        const terms = new Map<string, number>();
        for (const [k, v] of sub.terms) terms.set(k, -v);
        return { terms, constant: -sub.constant };
      }
      return null;
    }
    case "BinaryExpr": {
      const left = linearizeAst(node.left, parameterEnv);
      const right = linearizeAst(node.right, parameterEnv);
      if (!left || !right) return null;

      if (node.op === "+" || node.op === "-") {
        const sign = node.op === "+" ? 1 : -1;
        const terms = new Map<string, number>(left.terms);
        for (const [k, v] of right.terms) {
          const next = (terms.get(k) ?? 0) + sign * v;
          if (Math.abs(next) < 1e-15) terms.delete(k);
          else terms.set(k, next);
        }
        return { terms, constant: left.constant + sign * right.constant };
      }
      if (node.op === "*") {
        if (left.terms.size === 0) {
          const terms = new Map<string, number>();
          for (const [k, v] of right.terms) {
            const p = left.constant * v;
            if (Math.abs(p) >= 1e-15) terms.set(k, p);
          }
          return { terms, constant: left.constant * right.constant };
        }
        if (right.terms.size === 0) {
          const terms = new Map<string, number>();
          for (const [k, v] of left.terms) {
            const p = right.constant * v;
            if (Math.abs(p) >= 1e-15) terms.set(k, p);
          }
          return { terms, constant: left.constant * right.constant };
        }
        return null;
      }
      if (node.op === "/") {
        if (right.terms.size === 0 && Math.abs(right.constant) > 1e-15) {
          const terms = new Map<string, number>();
          for (const [k, v] of left.terms) {
            const q = v / right.constant;
            if (Math.abs(q) >= 1e-15) terms.set(k, q);
          }
          return { terms, constant: left.constant / right.constant };
        }
        return null;
      }
      if (node.op === "^") {
        if (left.terms.size === 0 && right.terms.size === 0) {
          const val = Math.pow(left.constant, right.constant);
          return Number.isFinite(val) ? { terms: new Map(), constant: val } : null;
        }
        return null;
      }
      return null;
    }
    case "CallExpr": {
      const val = evaluateSysML2Expression(node, parameterEnv);
      if (typeof val === "number" && Number.isFinite(val)) {
        return { terms: new Map(), constant: val };
      }
      return null;
    }
    case "ConditionalExpr":
      return null;
    case "QuantityExpr":
      return linearizeAst(node.expr, parameterEnv);
    default:
      return null;
  }
}

interface PolyTermData {
  coeff: number;
  degrees: Map<string, number>;
}

function monomialKey(degrees: Map<string, number>): string {
  if (degrees.size === 0) return "";
  return Array.from(degrees.entries())
    .filter(([, d]) => d > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([v, d]) => `${v}^${d}`)
    .join("*");
}

function mergePolyTerms(items: PolyTermData[]): PolyTermData[] {
  const byKey = new Map<string, PolyTermData>();
  for (const item of items) {
    if (Math.abs(item.coeff) < 1e-15) continue;
    const cleanDeg = new Map<string, number>();
    for (const [v, d] of item.degrees) {
      if (d > 0) cleanDeg.set(v, d);
    }
    const key = monomialKey(cleanDeg);
    const prev = byKey.get(key);
    if (prev) {
      prev.coeff += item.coeff;
      if (Math.abs(prev.coeff) < 1e-15) byKey.delete(key);
    } else {
      byKey.set(key, { coeff: item.coeff, degrees: cleanDeg });
    }
  }
  return Array.from(byKey.values());
}

function mulPolyTerms(a: PolyTermData[], b: PolyTermData[]): PolyTermData[] {
  const raw: PolyTermData[] = [];
  for (const ta of a) {
    for (const tb of b) {
      const deg = new Map<string, number>(ta.degrees);
      for (const [v, d] of tb.degrees) {
        deg.set(v, (deg.get(v) ?? 0) + d);
      }
      raw.push({ coeff: ta.coeff * tb.coeff, degrees: deg });
    }
  }
  return mergePolyTerms(raw);
}

function astToPolyTerms(node: SysML2ExprAst, parameterEnv: Readonly<Record<string, number>>): PolyTermData[] | null {
  switch (node.kind) {
    case "NumberLiteral":
      return Math.abs(node.value) < 1e-15 ? [] : [{ coeff: node.value, degrees: new Map() }];
    case "BooleanLiteral":
      return node.value ? [{ coeff: 1, degrees: new Map() }] : [];
    case "StringLiteral":
      return null;
    case "Identifier": {
      if (node.name in parameterEnv) {
        const val = parameterEnv[node.name]!;
        if (Number.isFinite(val)) {
          return Math.abs(val) < 1e-15 ? [] : [{ coeff: val, degrees: new Map() }];
        }
      }
      return [{ coeff: 1, degrees: new Map([[node.name, 1]]) }];
    }
    case "UnaryExpr": {
      const sub = astToPolyTerms(node.operand, parameterEnv);
      if (!sub) return null;
      if (node.op === "+") return sub;
      if (node.op === "-") {
        return sub.map((t) => ({ coeff: -t.coeff, degrees: new Map(t.degrees) }));
      }
      return null;
    }
    case "BinaryExpr": {
      if (node.op === "+" || node.op === "-") {
        const l = astToPolyTerms(node.left, parameterEnv);
        const r = astToPolyTerms(node.right, parameterEnv);
        if (!l || !r) return null;
        const rSigned = node.op === "+" ? r : r.map((t) => ({ coeff: -t.coeff, degrees: new Map(t.degrees) }));
        return mergePolyTerms([...l, ...rSigned]);
      }
      if (node.op === "*") {
        const l = astToPolyTerms(node.left, parameterEnv);
        const r = astToPolyTerms(node.right, parameterEnv);
        if (!l || !r) return null;
        return mulPolyTerms(l, r);
      }
      if (node.op === "/") {
        const l = astToPolyTerms(node.left, parameterEnv);
        const rLin = linearizeAst(node.right, parameterEnv);
        if (!l || !rLin || rLin.terms.size > 0 || Math.abs(rLin.constant) <= 1e-15) return null;
        return mergePolyTerms(l.map((t) => ({ coeff: t.coeff / rLin.constant, degrees: new Map(t.degrees) })));
      }
      if (node.op === "^") {
        const base = astToPolyTerms(node.left, parameterEnv);
        const expLin = linearizeAst(node.right, parameterEnv);
        if (!base || !expLin || expLin.terms.size > 0) return null;
        const exp = expLin.constant;
        if (!Number.isInteger(exp) || exp < 0 || exp > 12) return null;
        let acc: PolyTermData[] = [{ coeff: 1, degrees: new Map() }];
        for (let k = 0; k < exp; k++) {
          acc = mulPolyTerms(acc, base);
        }
        return acc;
      }
      return null;
    }
    case "CallExpr": {
      const val = evaluateSysML2Expression(node, parameterEnv);
      if (typeof val === "number" && Number.isFinite(val)) {
        return Math.abs(val) < 1e-15 ? [] : [{ coeff: val, degrees: new Map() }];
      }
      return null;
    }
    case "ConditionalExpr":
      return null;
    case "QuantityExpr":
      return astToPolyTerms(node.expr, parameterEnv);
    default:
      return null;
  }
}

interface BranchCheckOutcome {
  feasible: boolean;
  conflictingReqs: Set<string>;
  violation?:
    | {
        expression: string;
        requirementName?: string | undefined;
        reason: string;
      }
    | undefined;
}

function checkConjunctionBranch(
  atoms: readonly DnfAtom[],
  parameterEnv: Readonly<Record<string, number>>,
): BranchCheckOutcome {
  const solver = new RealSimplexSolver();
  const bounds = new Map<
    string,
    {
      lower: number;
      lowerStrict: boolean;
      lowerSourceReq?: string | undefined;
      upper: number;
      upperStrict: boolean;
      upperSourceReq?: string | undefined;
    }
  >();

  // String literal equality/disequality tracking
  const stringEq = new Map<string, { value: string; req?: string | undefined }>();
  const stringNeq = new Map<string, { value: string; req?: string | undefined }[]>();

  interface LinearAtomRecord {
    atom: DnfAtom;
    terms: LinearTerm[];
    rhs: number;
  }
  interface NonlinearAtomRecord {
    atom: DnfAtom;
    polyTerms: PolyTermData[];
    vars: Set<string>;
  }

  const linearRecords: LinearAtomRecord[] = [];
  const nonlinearRecords: NonlinearAtomRecord[] = [];
  const allVarOrder: string[] = [];
  const varIdxMap = new Map<string, number>();

  const ensureVarIdx = (v: string): number => {
    let idx = varIdxMap.get(v);
    if (idx === undefined) {
      idx = allVarOrder.length;
      varIdxMap.set(v, idx);
      allVarOrder.push(v);
    }
    return idx;
  };

  for (const atom of atoms) {
    // 1. Handle string literal equality/disequality
    if (
      (atom.lhsAst.kind === "Identifier" && atom.rhsAst.kind === "StringLiteral") ||
      (atom.rhsAst.kind === "Identifier" && atom.lhsAst.kind === "StringLiteral")
    ) {
      const idName = atom.lhsAst.kind === "Identifier" ? atom.lhsAst.name : (atom.rhsAst as { name: string }).name;
      const strVal =
        atom.lhsAst.kind === "StringLiteral" ? atom.lhsAst.value : (atom.rhsAst as { value: string }).value;
      if (atom.op === "==") {
        const prev = stringEq.get(idName);
        if (prev && prev.value !== strVal) {
          const reqs = new Set<string>();
          if (prev.req) reqs.add(prev.req);
          if (atom.requirementName) reqs.add(atom.requirementName);
          return {
            feasible: false,
            conflictingReqs: reqs,
            violation: {
              expression: atom.expression,
              requirementName: atom.requirementName,
              reason: `Contradictory string values for '${idName}': '${prev.value}' vs '${strVal}'`,
            },
          };
        }
        const forbidden = (stringNeq.get(idName) || []).find((f) => f.value === strVal);
        if (forbidden) {
          const reqs = new Set<string>();
          if (forbidden.req) reqs.add(forbidden.req);
          if (atom.requirementName) reqs.add(atom.requirementName);
          return {
            feasible: false,
            conflictingReqs: reqs,
            violation: {
              expression: atom.expression,
              requirementName: atom.requirementName,
              reason: `Contradictory string constraint for '${idName}': cannot equal '${strVal}'`,
            },
          };
        }
        stringEq.set(idName, { value: strVal, req: atom.requirementName });
      } else {
        const prev = stringEq.get(idName);
        if (prev && prev.value === strVal) {
          const reqs = new Set<string>();
          if (prev.req) reqs.add(prev.req);
          if (atom.requirementName) reqs.add(atom.requirementName);
          return {
            feasible: false,
            conflictingReqs: reqs,
            violation: {
              expression: atom.expression,
              requirementName: atom.requirementName,
              reason: `Contradictory string constraint for '${idName}': cannot both equal and differ from '${strVal}'`,
            },
          };
        }
        const list = stringNeq.get(idName) ?? [];
        list.push({ value: strVal, req: atom.requirementName });
        stringNeq.set(idName, list);
      }
      continue;
    }

    if (atom.op === "!=") continue;

    // 2. Attempt exact linear decomposition of `lhsAst - rhsAst`
    const leftLin = linearizeAst(atom.lhsAst, parameterEnv);
    const rightLin = linearizeAst(atom.rhsAst, parameterEnv);

    if (leftLin && rightLin) {
      const merged = new Map<string, number>(leftLin.terms);
      for (const [k, v] of rightLin.terms) {
        const next = (merged.get(k) ?? 0) - v;
        if (Math.abs(next) < 1e-15) merged.delete(k);
        else merged.set(k, next);
      }
      const effectiveRhs = rightLin.constant - leftLin.constant;
      const terms: LinearTerm[] = [];
      for (const [varName, coeff] of merged) {
        ensureVarIdx(varName);
        terms.push({ varName, coeff });
      }

      // Constant-only inequality: `0 <op> effectiveRhs`
      if (terms.length === 0) {
        const sat =
          atom.op === "<="
            ? 0 <= effectiveRhs + 1e-12
            : atom.op === "<"
              ? 0 < effectiveRhs - 1e-12
              : atom.op === ">="
                ? 0 >= effectiveRhs - 1e-12
                : atom.op === ">"
                  ? 0 > effectiveRhs + 1e-12
                  : Math.abs(effectiveRhs) <= 1e-12;
        if (!sat) {
          const reqs = new Set<string>();
          if (atom.requirementName) reqs.add(atom.requirementName);
          return {
            feasible: false,
            conflictingReqs: reqs,
            violation: {
              expression: atom.expression,
              requirementName: atom.requirementName,
              reason: `Unsatisfiable constant constraint '${atom.expression}'`,
            },
          };
        }
        continue;
      }

      // Fast-path single-variable interval bound check (supports unit and scaled single-variable bounds)
      if (terms.length === 1) {
        const coeff = terms[0]!.coeff;
        const varName = terms[0]!.varName;
        const scaledRhs = effectiveRhs / coeff;
        const dirOp: ComparisonOp =
          coeff > 0
            ? atom.op
            : atom.op === "<="
              ? ">="
              : atom.op === "<"
                ? ">"
                : atom.op === ">="
                  ? "<="
                  : atom.op === ">"
                    ? "<"
                    : "==";

        const b = bounds.get(varName) ?? {
          lower: -Infinity,
          lowerStrict: false,
          upper: Infinity,
          upperStrict: false,
        };
        let violated = false;
        let priorReq: string | undefined;

        if (dirOp === "<=" || dirOp === "<") {
          const isStrict = dirOp === "<";
          if (scaledRhs < b.lower - 1e-12 || (Math.abs(scaledRhs - b.lower) <= 1e-12 && (isStrict || b.lowerStrict))) {
            violated = true;
            priorReq = b.lowerSourceReq;
          }
          if (scaledRhs < b.upper || (Math.abs(scaledRhs - b.upper) <= 1e-12 && isStrict && !b.upperStrict)) {
            b.upper = scaledRhs;
            b.upperStrict = isStrict;
            b.upperSourceReq = atom.requirementName;
          }
        } else if (dirOp === ">=" || dirOp === ">") {
          const isStrict = dirOp === ">";
          if (scaledRhs > b.upper + 1e-12 || (Math.abs(scaledRhs - b.upper) <= 1e-12 && (isStrict || b.upperStrict))) {
            violated = true;
            priorReq = b.upperSourceReq;
          }
          if (scaledRhs > b.lower || (Math.abs(scaledRhs - b.lower) <= 1e-12 && isStrict && !b.lowerStrict)) {
            b.lower = scaledRhs;
            b.lowerStrict = isStrict;
            b.lowerSourceReq = atom.requirementName;
          }
        } else {
          if (scaledRhs < b.lower - 1e-12 || (Math.abs(scaledRhs - b.lower) <= 1e-12 && b.lowerStrict)) {
            violated = true;
            priorReq = b.lowerSourceReq;
          } else if (scaledRhs > b.upper + 1e-12 || (Math.abs(scaledRhs - b.upper) <= 1e-12 && b.upperStrict)) {
            violated = true;
            priorReq = b.upperSourceReq;
          }
          b.lower = Math.max(b.lower, scaledRhs);
          b.upper = Math.min(b.upper, scaledRhs);
          b.lowerStrict = false;
          b.upperStrict = false;
          b.lowerSourceReq = atom.requirementName;
          b.upperSourceReq = atom.requirementName;
        }
        bounds.set(varName, b);

        if (violated) {
          const reqs = new Set<string>();
          if (atom.requirementName) reqs.add(atom.requirementName);
          if (priorReq) reqs.add(priorReq);
          return {
            feasible: false,
            conflictingReqs: reqs,
            violation: {
              expression: atom.expression,
              requirementName: atom.requirementName,
              reason: `Contradiction with prior bound for variable '${varName}' (evaluated bound: ${scaledRhs})`,
            },
          };
        }
      }

      linearRecords.push({ atom, terms, rhs: effectiveRhs });
      solver.addConstraint({
        requirementName: atom.requirementName,
        terms,
        operator: atom.op,
        rhs: effectiveRhs,
        expression: atom.expression,
      });

      const simplexRes = solver.solve();
      if (!simplexRes.isFeasible) {
        const reqs = new Set<string>();
        if (atom.requirementName) reqs.add(atom.requirementName);
        if (simplexRes.unsatCore) {
          for (const r of simplexRes.unsatCore) reqs.add(r);
        }
        return {
          feasible: false,
          conflictingReqs: reqs,
          violation: {
            expression: atom.expression,
            requirementName: atom.requirementName,
            reason: simplexRes.conflictExplanation ?? `Contradiction with prior bound for '${atom.lhsDisplay}'`,
          },
        };
      }
      continue;
    }

    // 3. Nonlinear polynomial constraint: `lhsAst - rhsAst <op> 0`
    const diffAst: SysML2ExprAst = {
      kind: "BinaryExpr",
      op: "-",
      left: atom.lhsAst,
      right: atom.rhsAst,
    };
    const polyTerms = astToPolyTerms(diffAst, parameterEnv);
    if (polyTerms) {
      const vars = new Set<string>();
      for (const t of polyTerms) {
        for (const [v, d] of t.degrees) {
          if (d > 0) {
            vars.add(v);
            ensureVarIdx(v);
          }
        }
      }
      if (vars.size === 0) {
        const cVal = polyTerms.reduce((acc, t) => acc + t.coeff, 0);
        const sat =
          atom.op === "<="
            ? cVal <= 1e-12
            : atom.op === "<"
              ? cVal < -1e-12
              : atom.op === ">="
                ? cVal >= -1e-12
                : atom.op === ">"
                  ? cVal > 1e-12
                  : Math.abs(cVal) <= 1e-12;
        if (!sat) {
          const reqs = new Set<string>();
          if (atom.requirementName) reqs.add(atom.requirementName);
          return {
            feasible: false,
            conflictingReqs: reqs,
            violation: {
              expression: atom.expression,
              requirementName: atom.requirementName,
              reason: `Unsatisfiable nonlinear constant constraint '${atom.expression}'`,
            },
          };
        }
      } else {
        nonlinearRecords.push({ atom, polyTerms, vars });
      }
    }
  }

  // 4. Build OctagonDBMF64 relational closure for octagonal tightening and cycle verification
  const octagon = new OctagonDBMF64(Math.max(1, allVarOrder.length));
  for (const [vName, b] of bounds) {
    const idx = varIdxMap.get(vName);
    if (idx !== undefined) {
      const lo = Number.isFinite(b.lower) ? b.lower : -OCTAGON_INF_F64;
      const hi = Number.isFinite(b.upper) ? b.upper : OCTAGON_INF_F64;
      octagon.assumeInterval(idx, lo, hi);
    }
  }
  for (const rec of linearRecords) {
    if (rec.terms.length === 2) {
      const t0 = rec.terms[0]!;
      const t1 = rec.terms[1]!;
      const i0 = varIdxMap.get(t0.varName)!;
      const i1 = varIdxMap.get(t1.varName)!;
      if (Math.abs(Math.abs(t0.coeff) - 1) < 1e-12 && Math.abs(Math.abs(t1.coeff) - 1) < 1e-12) {
        const encodeUpper = (s0: number, s1: number, bound: number) => {
          // `(s0 * x_i0) + (s1 * x_i1) <= bound`
          // In OctagonDBMF64: index `2*i` is `+x_i`, `2*i + 1` is `-x_i`; `mat[u, v]` bounds `u - v <= c`
          // `+x_i0 - x_i1 <= c` -> u=2*i0, v=2*i1 (and u'=2*i1+1, v'=2*i0+1)
          // `+x_i0 + x_i1 <= c` === `+x_i0 - (-x_i1) <= c` -> u=2*i0, v=2*i1+1 (and u'=2*i1, v'=2*i0+1)
          // `-x_i0 - x_i1 <= c` === `(-x_i0) - (+x_i1) <= c` -> u=2*i0+1, v=2*i1 (and u'=2*i1+1, v'=2*i0)
          const u = s0 > 0 ? i0 * 2 : i0 * 2 + 1;
          const v = s1 < 0 ? i1 * 2 : i1 * 2 + 1;
          octagon.setBound(u, v, bound);
          octagon.setBound(v ^ 1, u ^ 1, bound);
        };
        const c0 = t0.coeff > 0 ? 1 : -1;
        const c1 = t1.coeff > 0 ? 1 : -1;
        if (rec.atom.op === "<=" || rec.atom.op === "<" || rec.atom.op === "==") {
          encodeUpper(c0, c1, rec.rhs);
        }
        if (rec.atom.op === ">=" || rec.atom.op === ">" || rec.atom.op === "==") {
          encodeUpper(-c0, -c1, -rec.rhs);
        }
      }
    }
  }
  octagon.close();
  if (octagon.hasNegativeCycle()) {
    const simplexCheck = solver.solve();
    const reqs = new Set<string>();
    if (simplexCheck.unsatCore) {
      for (const r of simplexCheck.unsatCore) reqs.add(r);
    } else {
      for (const rec of linearRecords) {
        if (rec.atom.requirementName) reqs.add(rec.atom.requirementName);
      }
    }
    const lastAtom = linearRecords[linearRecords.length - 1]?.atom;
    return {
      feasible: false,
      conflictingReqs: reqs,
      violation: {
        expression: lastAtom?.expression ?? "",
        requirementName: lastAtom?.requirementName,
        reason: "Negative cycle detected in OctagonDBMF64 relational difference constraints",
      },
    };
  }

  // 5. Fallback to SysML2NRASolver for nonlinear polynomial subsystems (per connected variable component)
  if (nonlinearRecords.length > 0) {
    // Group nonlinear + coupled linear constraints by connected variable components
    const adj = new Map<string, Set<string>>();
    const ensureAdj = (v: string) => {
      if (!adj.has(v)) adj.set(v, new Set());
    };
    for (const nl of nonlinearRecords) {
      const vs = Array.from(nl.vars);
      for (const v of vs) {
        ensureAdj(v);
        for (const u of vs) if (u !== v) adj.get(v)!.add(u);
      }
    }
    for (const lr of linearRecords) {
      if (lr.terms.length >= 2 && lr.terms.some((t) => adj.has(t.varName))) {
        for (const t of lr.terms) ensureAdj(t.varName);
        for (const t1 of lr.terms) {
          for (const t2 of lr.terms) {
            if (t1.varName !== t2.varName) adj.get(t1.varName)!.add(t2.varName);
          }
        }
      }
    }

    const visitedVars = new Set<string>();
    for (const startVar of adj.keys()) {
      if (visitedVars.has(startVar)) continue;
      const compVars: string[] = [];
      const queue = [startVar];
      visitedVars.add(startVar);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        compVars.push(cur);
        for (const nxt of adj.get(cur) || []) {
          if (!visitedVars.has(nxt)) {
            visitedVars.add(nxt);
            queue.push(nxt);
          }
        }
      }
      const compSet = new Set(compVars);
      const compNonlinear = nonlinearRecords.filter((nl) => Array.from(nl.vars).some((v) => compSet.has(v)));
      if (compNonlinear.length === 0) continue;

      const compLinear = linearRecords.filter(
        (lr) => lr.terms.length >= 2 && lr.terms.every((t) => compSet.has(t.varName)),
      );

      const variables: Record<string, [number, number]> = {};
      const compReqs = new Set<string>();

      for (const v of compVars) {
        const idx = varIdxMap.get(v);
        const octLo = idx !== undefined ? octagon.getLowerBound(idx) : -Infinity;
        const octHi = idx !== undefined ? octagon.getUpperBound(idx) : Infinity;
        const b = bounds.get(v);
        if (b?.lowerSourceReq) compReqs.add(b.lowerSourceReq);
        if (b?.upperSourceReq) compReqs.add(b.upperSourceReq);

        const rawLo = Math.max(b?.lower ?? -Infinity, octLo);
        const rawHi = Math.min(b?.upper ?? Infinity, octHi);
        const lo = Number.isFinite(rawLo) ? rawLo : Number.isFinite(rawHi) ? Math.min(-1000, rawHi - 1000) : -1000;
        const hi = Number.isFinite(rawHi) ? rawHi : Number.isFinite(rawLo) ? Math.max(1000, rawLo + 1000) : 1000;
        variables[v] = [lo, hi];
      }

      const nraConstraints: NRAPolynomialConstraint[] = [];
      for (const nl of compNonlinear) {
        if (nl.atom.requirementName) compReqs.add(nl.atom.requirementName);
        const terms = nl.polyTerms.map((t) => new Term(t.coeff, new Map(t.degrees)));
        nraConstraints.push({
          polynomial: new Polynomial(terms, compVars),
          op: nl.atom.op as NRAPredicateOp,
        });
      }
      for (const lr of compLinear) {
        if (lr.atom.requirementName) compReqs.add(lr.atom.requirementName);
        const terms = lr.terms.map((t) => new Term(t.coeff, new Map([[t.varName, 1]])));
        if (Math.abs(lr.rhs) >= 1e-15) {
          terms.push(new Term(-lr.rhs, new Map()));
        }
        nraConstraints.push({
          polynomial: new Polynomial(terms, compVars),
          op: lr.atom.op as NRAPredicateOp,
        });
      }

      const nraRes = SysML2NRASolver.solve({
        variables,
        constraints: nraConstraints,
        tolerance: 1e-5,
        maxIterations: 1500,
      });

      if (nraRes.status === "unsat") {
        const triggerAtom = compNonlinear[compNonlinear.length - 1]!.atom;
        return {
          feasible: false,
          conflictingReqs: compReqs,
          violation: {
            expression: triggerAtom.expression,
            requirementName: triggerAtom.requirementName,
            reason: nraRes.explanation,
          },
        };
      }
    }
  }

  return { feasible: true, conflictingReqs: new Set() };
}

function solveFormulaBlocks(blocks: readonly ExtractedFormulaBlock[]): SMTRequirementCheckResult {
  if (blocks.length === 0) {
    return {
      isConsistent: true,
      conflictingRequirements: [],
      violatedConstraints: [],
    };
  }

  interface ActiveBranch {
    atoms: DnfAtom[];
    env: Record<string, number>;
  }

  let activeBranches: ActiveBranch[] = [{ atoms: [], env: {} }];

  for (const block of blocks) {
    const subBranches = expandAstToDnf(block.ast, false, block.requirementName);
    if (subBranches.length === 0) {
      return {
        isConsistent: false,
        conflictingRequirements: block.requirementName ? [block.requirementName] : [],
        violatedConstraints: [
          {
            expression: block.expression,
            requirementName: block.requirementName,
            reason: `Constraint '${block.expression}' is identically false`,
          },
        ],
      };
    }

    const nextActive: ActiveBranch[] = [];
    const stepConflicts = new Set<string>();
    let firstStepViolation: SMTRequirementCheckResult["violatedConstraints"][number] | undefined;

    for (const prev of activeBranches) {
      const mergedEnv = Object.keys(block.parameterEnv).length > 0 ? { ...prev.env, ...block.parameterEnv } : prev.env;

      for (const sub of subBranches) {
        const candidateAtoms = [...prev.atoms, ...sub];
        const check = checkConjunctionBranch(candidateAtoms, mergedEnv);
        if (check.feasible) {
          nextActive.push({ atoms: candidateAtoms, env: mergedEnv });
          if (nextActive.length >= MAX_DNF_BRANCHES) break;
        } else {
          for (const r of check.conflictingReqs) stepConflicts.add(r);
          if (block.requirementName) stepConflicts.add(block.requirementName);
          if (!firstStepViolation && check.violation) {
            firstStepViolation = check.violation;
          }
        }
      }
      if (nextActive.length >= MAX_DNF_BRANCHES) break;
    }

    if (nextActive.length === 0) {
      return {
        isConsistent: false,
        conflictingRequirements: Array.from(stepConflicts),
        violatedConstraints: [
          firstStepViolation ?? {
            expression: block.expression,
            requirementName: block.requirementName,
            reason: `Contradiction detected at constraint '${block.expression}'`,
          },
        ],
      };
    }

    activeBranches = nextActive;
  }

  return {
    isConsistent: true,
    conflictingRequirements: [],
    violatedConstraints: [],
  };
}

function hasCompoundConnective(ast: SysML2ExprAst): boolean {
  return sysmlAstSome(
    ast,
    (n) =>
      (n.kind === "UnaryExpr" && n.op === "not") ||
      (n.kind === "BinaryExpr" && (n.op === "and" || n.op === "or" || n.op === "xor" || n.op === "implies")) ||
      n.kind === "ConditionalExpr",
  );
}

/**
 * Verifies consistency of a set of SysML v2 extracted constraints.
 * Supports DNF branch expansion for compound boolean formulas (`or`, `implies`, `not`),
 * symbolic multi-variable linear constraints via `RealSimplexSolver` + `OctagonDBMF64`,
 * and nonlinear polynomial constraints via `SysML2NRASolver`.
 *
 * @param constraints - Extracted constraints from SysML v2 requirements.
 * @returns Consistency check result with conflicting requirement names and explanations.
 */
export function verifyConstraintSet(constraints: ExtractedConstraint[]): SMTRequirementCheckResult {
  if (!constraints || constraints.length === 0) {
    return {
      isConsistent: true,
      conflictingRequirements: [],
      violatedConstraints: [],
    };
  }

  const blocks: ExtractedFormulaBlock[] = [];
  for (const c of constraints) {
    let ast: SysML2ExprAst;
    if (c.expression) {
      const exprAst = parseSysML2Expression(c.expression);
      if (hasCompoundConnective(exprAst)) {
        blocks.push({
          ast: exprAst,
          expression: c.expression,
          requirementName: c.requirementName,
          constraintName: c.constraintName,
          parameterEnv: {},
        });
        continue;
      }
    }

    const lhsAst = parseSysML2Expression(c.lhs);
    let rhsAst: SysML2ExprAst;
    if (typeof c.rhs === "number") {
      rhsAst = { kind: "NumberLiteral", value: c.rhs };
    } else {
      const rhsStr = String(c.rhs).trim();
      const numVal = Number(rhsStr);
      if (rhsStr.length > 0 && Number.isFinite(numVal)) {
        rhsAst = { kind: "NumberLiteral", value: numVal };
      } else {
        rhsAst = parseSysML2Expression(rhsStr);
      }
    }

    ast = {
      kind: "BinaryExpr",
      op: c.operator,
      left: lhsAst,
      right: rhsAst,
    };

    blocks.push({
      ast,
      expression: c.expression || `${c.lhs} ${c.operator} ${c.rhs}`,
      requirementName: c.requirementName,
      constraintName: c.constraintName,
      parameterEnv: {},
    });
  }

  return solveFormulaBlocks(blocks);
}

/**
 * Validates the requirement consistency for a package or analysis scope via QueryDB.
 * Preserves full boolean formula structure (`or`, `implies`, `not`) via DNF expansion
 * rather than flattening disjunctive atoms into a conjunction.
 *
 * @param db - Active Salsa `QueryDB` containing indexed SysML v2 symbols.
 * @param scopeFilter - Optional exact package or requirement name to restrict extraction.
 * @returns Consistency verification result across all extracted requirement constraints.
 */
export function checkRequirementConsistency(db: QueryDB, scopeFilter?: string): SMTRequirementCheckResult {
  const blocks = extractSysML2FormulaBlocks(db, scopeFilter);
  if (!blocks || blocks.length === 0) {
    return {
      isConsistent: true,
      conflictingRequirements: [],
      violatedConstraints: [],
    };
  }
  return solveFormulaBlocks(blocks);
}

export type SolveOutcome =
  | { status: "valid" }
  | { status: "unsatisfiable" }
  | { status: "satisfiable"; witness: Record<string, SysML2Value> }
  | { status: "unknown"; reason: string };

export interface SolvedConstraintReport {
  id: string;
  name: string;
  elementType: string;
  asserted: boolean;
  startOffset: number;
  endOffset: number;
  expression: string;
  verdict: ConstraintVerdict;
  reason?: string | undefined;
  bindings: Record<string, SysML2Value>;
  solve?: SolveOutcome | undefined;
}

export interface ModelVerifyOptions {
  ranges?: boolean | undefined;
  solve?: boolean | undefined;
  unsatCore?: boolean | undefined;
  backend?: "in-process" | "z3" | undefined;
  z3Path?: string | undefined;
  timeoutMs?: number | undefined;
  scopeFilter?: string | undefined;
  valueUnits?: "si" | "as-written" | undefined;
}

export interface ModelVerifyReport {
  constraints: SolvedConstraintReport[];
  claims: SatisfactionClaimReport[];
  narrowedRanges: Map<string, PropagatedDomain>;
  satisfiedCount: number;
  violatedCount: number;
  undecidedCount: number;
  unsatCore?: MinimalUnsatCoreResult | undefined;
}

function attachWitnessUnit(
  val: SysML2Value,
  unitDisplay?: string,
  unitDimension?: DimensionVector,
  unitScale?: Rational,
): SysML2Value {
  if (!unitDisplay) return val;
  const uInfo =
    unitDimension && unitScale ? { dimension: unitDimension, scale: unitScale } : computeExactUnitScale(unitDisplay);
  if (!uInfo) return val;
  if (val.kind === "integer") {
    return {
      kind: "quantity",
      magnitude: new Rational(val.value, 1n, true),
      dimension: uInfo.dimension,
      scale: uInfo.scale,
      unitDisplay,
    };
  }
  if (val.kind === "rational") {
    return {
      kind: "quantity",
      magnitude: val.value,
      dimension: uInfo.dimension,
      scale: uInfo.scale,
      unitDisplay,
    };
  }
  if (val.kind === "approx") {
    return {
      kind: "quantity",
      magnitude: val.value,
      dimension: uInfo.dimension,
      scale: uInfo.scale,
      unitDisplay,
    };
  }
  return val;
}

function formatWitnessValue(val: SysML2Value, varInfo?: SmtFreeVarInfo, valueUnits?: "si" | "as-written"): SysML2Value {
  if (!varInfo) return val;
  if (val.kind !== "integer" && val.kind !== "rational" && val.kind !== "approx" && val.kind !== "quantity") {
    return val;
  }
  if (valueUnits === "as-written" && varInfo.writtenUnitDisplay && varInfo.writtenUnitScale) {
    const srcScale = val.kind === "quantity" ? val.scale : (varInfo.unitScale ?? Rational.ONE);
    const factor = srcScale.div(varInfo.writtenUnitScale);
    const dim =
      varInfo.unitDimension ??
      (val.kind === "quantity" ? val.dimension : computeExactUnitScale(varInfo.writtenUnitDisplay)?.dimension) ??
      ([0, 0, 0, 0, 0, 0, 0] as const);
    let scaledMag: Rational | number;
    if (val.kind === "integer") {
      scaledMag = new Rational(val.value, 1n, true).mul(factor);
    } else if (val.kind === "rational") {
      scaledMag = val.value.mul(factor);
    } else if (val.kind === "approx") {
      scaledMag = val.value * factor.toNumber();
    } else {
      scaledMag = typeof val.magnitude === "number" ? val.magnitude * factor.toNumber() : val.magnitude.mul(factor);
    }
    return {
      kind: "quantity",
      magnitude: scaledMag,
      dimension: dim,
      scale: varInfo.writtenUnitScale,
      unitDisplay: varInfo.writtenUnitDisplay,
    };
  }
  if (val.kind === "quantity") return val;
  return attachWitnessUnit(val, varInfo.unitDisplay, varInfo.unitDimension, varInfo.unitScale);
}

interface RationalLinearForm {
  terms: Map<string, Rational>;
  constant: Rational;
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
    case "StringLiteral":
    case "NullLiteral":
      return null;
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
      const inner = linearizeAstRational(node.expr);
      if (!inner) return null;
      const unitInfo = computeExactUnitScale(node.unitText);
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

export type ExactLraLiaOutcome =
  { status: "satisfiable"; witness: Record<string, SysML2Value> } | { status: "unsatisfiable" } | { status: "unknown" };

function hasUnsupportedBooleanAtom(node: SysML2ExprAst): boolean {
  if (node.kind === "BooleanLiteral" || node.kind === "Identifier") return false;
  if (node.kind === "UnaryExpr") return node.op === "not" ? hasUnsupportedBooleanAtom(node.operand) : true;
  if (node.kind === "ConditionalExpr") {
    return (
      hasUnsupportedBooleanAtom(node.condition) ||
      hasUnsupportedBooleanAtom(node.thenExpr) ||
      hasUnsupportedBooleanAtom(node.elseExpr)
    );
  }
  if (node.kind === "BinaryExpr") {
    if (node.op === "and" || node.op === "or" || node.op === "xor" || node.op === "implies") {
      return hasUnsupportedBooleanAtom(node.left) || hasUnsupportedBooleanAtom(node.right);
    }
    if (
      node.op === "<=" ||
      node.op === "<" ||
      node.op === ">=" ||
      node.op === ">" ||
      node.op === "==" ||
      node.op === "!="
    ) {
      return false;
    }
  }
  return true;
}

function isCompatibleEnumType(varEnumType: string, litEnumType?: string): boolean {
  if (!litEnumType) return true;
  return varEnumType === litEnumType || varEnumType.endsWith(`::${litEnumType}`);
}

export function tryInProcessExactLraLia(
  ast: SysML2ExprAst,
  propagated: ReadonlyMap<string, PropagatedDomain>,
  vars: readonly SmtFreeVarInfo[],
  enumValueMap: ReadonlyMap<string, string>,
): ExactLraLiaOutcome {
  if (hasUnsupportedBooleanAtom(ast)) {
    return { status: "unknown" };
  }

  const varByName = new Map<string, SmtFreeVarInfo>(vars.map((v) => [v.display, v]));
  const enumVarNames = new Set<string>(vars.filter((v) => v.sort.kind === "enum").map((v) => v.display));
  const branches = expandAstToDnf(ast, false, undefined, enumVarNames);
  if (branches.length === 0) {
    return { status: "unsatisfiable" };
  }

  let sawUnknownBranch = false;

  for (const branch of branches) {
    // 1. Initialize finite enum domains from vars + propagated
    const enumAllowed = new Map<string, Set<string>>();
    let enumUnsat = false;
    for (const v of vars) {
      if (v.sort.kind !== "enum") continue;
      const dom = propagated.get(v.display);
      if (dom?.kind === "empty") {
        enumUnsat = true;
        break;
      }
      const allowed = new Set(v.sort.literals);
      if (dom?.kind === "enum") {
        for (const lit of allowed) {
          if (!dom.literals.has(lit)) allowed.delete(lit);
        }
      }
      if (allowed.size === 0) {
        enumUnsat = true;
        break;
      }
      enumAllowed.set(v.display, allowed);
    }
    if (enumUnsat) continue;

    type EnumOperand =
      | { kind: "var"; name: string; info: SmtFreeVarInfo }
      | { kind: "lit"; literal: string; typeName?: string | undefined };

    const classifyEnumSide = (n: SysML2ExprAst, partnerVar?: SmtFreeVarInfo): EnumOperand | null => {
      if (n.kind !== "Identifier") return null;
      const v = varByName.get(n.name);
      if (v && v.sort.kind === "enum") {
        return { kind: "var", name: n.name, info: v };
      }
      if (n.name.includes("::")) {
        const idx = n.name.lastIndexOf("::");
        return { kind: "lit", typeName: n.name.slice(0, idx), literal: n.name.slice(idx + 2) };
      }
      if (partnerVar && partnerVar.sort.kind === "enum" && partnerVar.sort.literals.includes(n.name)) {
        return { kind: "lit", typeName: partnerVar.sort.enumTypeName, literal: n.name };
      }
      return null;
    };

    const binaryEnumConstraints: { lhs: string; rhs: string; op: "==" | "!=" }[] = [];
    const exactSolver = new ExactLraSimplexSolver();
    const seededVars = new Set<string>();
    let numericUnsat = false;
    let branchUnsupported = false;

    const seedVarDomain = (name: string, info?: SmtFreeVarInfo): boolean => {
      if (seededVars.has(name)) return true;
      seededVars.add(name);
      const dom = propagated.get(name);
      if (dom?.kind === "empty") return false;

      if (info?.sort.kind === "int") {
        exactSolver.markIntegerVar(name);
        if (info.sort.lowerBound !== undefined) {
          exactSolver.assertVarBound(name, new Rational(BigInt(info.sort.lowerBound), 1n, true), null, false, false);
        }
      } else if (info?.sort.kind === "bool") {
        exactSolver.markIntegerVar(name);
        exactSolver.assertVarBound(name, Rational.ZERO, Rational.ONE, false, false);
      } else {
        exactSolver.assertVarBound(name, null, null, false, false);
      }

      if (!dom) return true;
      if (dom.kind === "bool") {
        if (!dom.canBeTrue && !dom.canBeFalse) return false;
        if (dom.canBeTrue && !dom.canBeFalse) {
          exactSolver.assertVarBound(name, Rational.ONE, Rational.ONE, false, false);
        } else if (!dom.canBeTrue && dom.canBeFalse) {
          exactSolver.assertVarBound(name, Rational.ZERO, Rational.ZERO, false, false);
        }
      } else if (dom.kind === "int") {
        const lo = dom.lo !== null ? new Rational(dom.lo, 1n, true) : null;
        const hi = dom.hi !== null ? new Rational(dom.hi, 1n, true) : null;
        exactSolver.assertVarBound(name, lo, hi, false, false);
      } else if (dom.kind === "real") {
        const unitDiv = info?.unitScale && !info.unitScale.equals(Rational.ONE) ? info.unitScale : null;
        const lo = dom.lo.kind === "fin" ? (unitDiv ? dom.lo.value.div(unitDiv) : dom.lo.value) : null;
        const hi = dom.hi.kind === "fin" ? (unitDiv ? dom.hi.value.div(unitDiv) : dom.hi.value) : null;
        const loOpen = Boolean((dom as { loOpen?: boolean }).loOpen);
        const hiOpen = Boolean((dom as { hiOpen?: boolean }).hiOpen);
        exactSolver.assertVarBound(name, lo, hi, loOpen, hiOpen);
      }
      return true;
    };

    for (const v of vars) {
      if (v.sort.kind === "enum") continue;
      if (!seedVarDomain(v.display, v)) {
        numericUnsat = true;
        break;
      }
    }
    if (numericUnsat) continue;

    let litId = 1;
    for (const atom of branch) {
      // Check if atom involves enum operands
      const lhsVarInfo = atom.lhsAst.kind === "Identifier" ? varByName.get(atom.lhsAst.name) : undefined;
      const rhsVarInfo = atom.rhsAst.kind === "Identifier" ? varByName.get(atom.rhsAst.name) : undefined;
      const lhsEnum = classifyEnumSide(atom.lhsAst, rhsVarInfo?.sort.kind === "enum" ? rhsVarInfo : undefined);
      const rhsEnum = classifyEnumSide(atom.rhsAst, lhsVarInfo?.sort.kind === "enum" ? lhsVarInfo : undefined);

      if (lhsEnum || rhsEnum) {
        if ((atom.op !== "==" && atom.op !== "!=") || !lhsEnum || !rhsEnum) {
          branchUnsupported = true;
          continue;
        }
        if (lhsEnum.kind === "lit" && rhsEnum.kind === "lit") {
          const same =
            lhsEnum.literal === rhsEnum.literal &&
            (!lhsEnum.typeName || !rhsEnum.typeName || lhsEnum.typeName === rhsEnum.typeName);
          if ((atom.op === "==" && !same) || (atom.op === "!=" && same)) {
            enumUnsat = true;
            break;
          }
          continue;
        }
        if (lhsEnum.kind === "var" && rhsEnum.kind === "lit") {
          const allowed = enumAllowed.get(lhsEnum.name);
          const sort = lhsEnum.info.sort as Extract<InferredSmtSort, { kind: "enum" }>;
          const validLit =
            isCompatibleEnumType(sort.enumTypeName, rhsEnum.typeName) && Boolean(allowed?.has(rhsEnum.literal));
          if (atom.op === "==") {
            if (!validLit) {
              enumUnsat = true;
              break;
            }
            enumAllowed.set(lhsEnum.name, new Set([rhsEnum.literal]));
          } else if (isCompatibleEnumType(sort.enumTypeName, rhsEnum.typeName) && allowed) {
            allowed.delete(rhsEnum.literal);
            if (allowed.size === 0) {
              enumUnsat = true;
              break;
            }
          }
          continue;
        }
        if (lhsEnum.kind === "lit" && rhsEnum.kind === "var") {
          const allowed = enumAllowed.get(rhsEnum.name);
          const sort = rhsEnum.info.sort as Extract<InferredSmtSort, { kind: "enum" }>;
          const validLit =
            isCompatibleEnumType(sort.enumTypeName, lhsEnum.typeName) && Boolean(allowed?.has(lhsEnum.literal));
          if (atom.op === "==") {
            if (!validLit) {
              enumUnsat = true;
              break;
            }
            enumAllowed.set(rhsEnum.name, new Set([lhsEnum.literal]));
          } else if (isCompatibleEnumType(sort.enumTypeName, lhsEnum.typeName) && allowed) {
            allowed.delete(lhsEnum.literal);
            if (allowed.size === 0) {
              enumUnsat = true;
              break;
            }
          }
          continue;
        }
        if (lhsEnum.kind === "var" && rhsEnum.kind === "var") {
          if (lhsEnum.name === rhsEnum.name) {
            if (atom.op === "!=") {
              enumUnsat = true;
              break;
            }
            continue;
          }
          binaryEnumConstraints.push({ lhs: lhsEnum.name, rhs: rhsEnum.name, op: atom.op });
          continue;
        }
      }

      // Numeric / Boolean linear constraint
      if (atom.op === "!=") {
        branchUnsupported = true;
        continue;
      }
      const lLin = linearizeAstRational(atom.lhsAst);
      const rLin = linearizeAstRational(atom.rhsAst);
      if (!lLin || !rLin) {
        branchUnsupported = true;
        continue;
      }

      const merged = new Map<string, Rational>(lLin.terms);
      for (const [k, v] of rLin.terms) {
        const next = (merged.get(k) ?? Rational.ZERO).sub(v);
        if (next.isZero()) merged.delete(k);
        else merged.set(k, next);
      }

      const coeffs: Record<string, Rational> = {};
      for (const [k, v] of merged) {
        if (!seedVarDomain(k, varByName.get(k))) {
          numericUnsat = true;
          break;
        }
        coeffs[k] = v;
      }
      if (numericUnsat) break;

      const rhs = rLin.constant.sub(lLin.constant);
      exactSolver.assertConstraint({
        coeffs,
        op: atom.op,
        rhs,
        litId: litId++,
      });
    }

    if (enumUnsat || numericUnsat) continue;

    // Solve finite enum assignment via backtracking
    const enumOrder = Array.from(enumAllowed.keys()).sort(
      (a, b) => enumAllowed.get(a)!.size - enumAllowed.get(b)!.size,
    );
    const assignedEnums = new Map<string, string>();
    const solveEnums = (idx: number): boolean => {
      if (idx === enumOrder.length) return true;
      const vName = enumOrder[idx]!;
      const choices = enumAllowed.get(vName)!;
      for (const lit of choices) {
        let ok = true;
        for (const bc of binaryEnumConstraints) {
          if (bc.lhs === vName && assignedEnums.has(bc.rhs)) {
            const other = assignedEnums.get(bc.rhs)!;
            if (bc.op === "==" ? lit !== other : lit === other) {
              ok = false;
              break;
            }
          } else if (bc.rhs === vName && assignedEnums.has(bc.lhs)) {
            const other = assignedEnums.get(bc.lhs)!;
            if (bc.op === "==" ? other !== lit : other === lit) {
              ok = false;
              break;
            }
          }
        }
        if (!ok) continue;
        assignedEnums.set(vName, lit);
        if (solveEnums(idx + 1)) return true;
        assignedEnums.delete(vName);
      }
      return false;
    };

    if (!solveEnums(0)) continue;

    // Solve numeric LRA/LIA system
    const liaRes = exactSolver.checkSatLia();
    if (!liaRes.isSat) continue;

    if (branchUnsupported || !liaRes.model) {
      sawUnknownBranch = true;
      continue;
    }

    // Verify integrality of integer/boolean variables (in case node budget stopped branching)
    let integralityValid = true;
    for (const v of vars) {
      if (v.sort.kind === "int") {
        const r = liaRes.model.get(v.display);
        if (!r || !r.isInteger()) {
          integralityValid = false;
          break;
        }
      } else if (v.sort.kind === "bool") {
        const r = liaRes.model.get(v.display);
        if (!r || !r.isInteger() || (r.num !== 0n && r.num !== 1n)) {
          integralityValid = false;
          break;
        }
      }
    }
    if (!integralityValid) {
      sawUnknownBranch = true;
      continue;
    }

    const witness: Record<string, SysML2Value> = {};
    for (const [vName, lit] of assignedEnums) {
      const info = varByName.get(vName)!;
      const enumSort = info.sort as Extract<InferredSmtSort, { kind: "enum" }>;
      const smtCtor = `${enumSort.enumTypeName}_${lit}`.replace(/[^A-Za-z0-9_]/g, "_");
      const mapped = enumValueMap.get(smtCtor);
      let typeName = enumSort.enumTypeName;
      let literal = lit;
      if (mapped) {
        const sep = mapped.lastIndexOf("::");
        if (sep !== -1) {
          typeName = mapped.slice(0, sep);
          literal = mapped.slice(sep + 2);
        }
      }
      witness[vName] = { kind: "enum", typeName, literal };
    }

    for (const v of vars) {
      if (v.sort.kind === "enum") continue;
      const r = liaRes.model.get(v.display) ?? Rational.ZERO;
      if (v.sort.kind === "bool") {
        witness[v.display] = { kind: "boolean", value: !r.isZero() };
      } else if (v.sort.kind === "int") {
        witness[v.display] = { kind: "integer", value: r.num };
      } else {
        witness[v.display] = r.isInteger() ? { kind: "integer", value: r.num } : { kind: "rational", value: r };
      }
    }
    for (const [k, r] of liaRes.model) {
      if (!(k in witness)) {
        witness[k] = r.isInteger() ? { kind: "integer", value: r.num } : { kind: "rational", value: r };
      }
    }
    return { status: "satisfiable", witness };
  }

  return sawUnknownBranch ? { status: "unknown" } : { status: "unsatisfiable" };
}

function valueToAst(val: SysML2Value): SysML2ExprAst | null {
  switch (val.kind) {
    case "boolean":
      return { kind: "BooleanLiteral", value: val.value };
    case "integer":
      return val.value < 0n
        ? {
            kind: "UnaryExpr",
            op: "-",
            operand: { kind: "NumberLiteral", value: Number(-val.value), raw: (-val.value).toString() },
          }
        : { kind: "NumberLiteral", value: Number(val.value), raw: val.value.toString() };
    case "rational": {
      const r = val.value;
      const isNeg = r.isNegative();
      const absR = isNeg ? r.neg() : r;
      const numNode: SysML2ExprAst = {
        kind: "NumberLiteral",
        value: absR.toNumber(),
        raw: absR.den === 1n ? absR.num.toString() : `${absR.num.toString()}/${absR.den.toString()}`,
      };
      return isNeg ? { kind: "UnaryExpr", op: "-", operand: numNode } : numNode;
    }
    case "enum":
      return { kind: "Identifier", name: val.typeName ? `${val.typeName}::${val.literal}` : val.literal };
    case "quantity": {
      if (typeof val.magnitude === "number") {
        if (!Number.isFinite(val.magnitude)) return null;
        return {
          kind: "QuantityExpr",
          expr: { kind: "NumberLiteral", value: val.magnitude },
          unitText: val.unitDisplay,
        };
      }
      const r = val.magnitude;
      const isNeg = r.isNegative();
      const absR = isNeg ? r.neg() : r;
      const numNode: SysML2ExprAst = {
        kind: "NumberLiteral",
        value: absR.toNumber(),
        raw: absR.den === 1n ? absR.num.toString() : `${absR.num.toString()}/${absR.den.toString()}`,
      };
      return {
        kind: "QuantityExpr",
        expr: isNeg ? { kind: "UnaryExpr", op: "-", operand: numNode } : numNode,
        unitText: val.unitDisplay,
      };
    }
    default:
      return null;
  }
}

function inlineBindingsInAst(
  node: SysML2ExprAst,
  bindings: Readonly<Record<string, SysML2Value>>,
  freeVarNames: ReadonlySet<string>,
): SysML2ExprAst {
  switch (node.kind) {
    case "Identifier": {
      if (!freeVarNames.has(node.name) && Object.prototype.hasOwnProperty.call(bindings, node.name)) {
        const rep = valueToAst(bindings[node.name]!);
        if (rep) return rep;
      }
      return node;
    }
    case "UnaryExpr":
      return { ...node, operand: inlineBindingsInAst(node.operand, bindings, freeVarNames) };
    case "BinaryExpr":
      return {
        ...node,
        left: inlineBindingsInAst(node.left, bindings, freeVarNames),
        right: inlineBindingsInAst(node.right, bindings, freeVarNames),
      };
    case "ConditionalExpr":
      return {
        ...node,
        condition: inlineBindingsInAst(node.condition, bindings, freeVarNames),
        thenExpr: inlineBindingsInAst(node.thenExpr, bindings, freeVarNames),
        elseExpr: inlineBindingsInAst(node.elseExpr, bindings, freeVarNames),
      };
    case "QuantityExpr":
      return { ...node, expr: inlineBindingsInAst(node.expr, bindings, freeVarNames) };
    default:
      return node;
  }
}

function tryInProcessWitness(
  ast: SysML2ExprAst,
  propagated: ReadonlyMap<string, PropagatedDomain>,
  unitMap: ReadonlyMap<string, string>,
): Record<string, SysML2Value> | null {
  const branches = expandAstToDnf(ast, false);
  for (const branch of branches) {
    const simplex = new RealSimplexSolver();
    let linearOnly = true;
    const vars = new Set<string>();
    for (const atom of branch) {
      if (atom.op === "!=") {
        linearOnly = false;
        break;
      }
      const l = linearizeAst(atom.lhsAst, {});
      const r = linearizeAst(atom.rhsAst, {});
      if (!l || !r) {
        linearOnly = false;
        break;
      }
      const merged = new Map<string, number>(l.terms);
      for (const [k, v] of r.terms) {
        const next = (merged.get(k) ?? 0) - v;
        if (Math.abs(next) < 1e-15) merged.delete(k);
        else merged.set(k, next);
      }
      for (const k of merged.keys()) vars.add(k);
      const terms = Array.from(merged.entries()).map(([varName, coeff]) => ({ varName, coeff }));
      const rhs = r.constant - l.constant;
      if (atom.op === "<=" || atom.op === ">=" || atom.op === "==") {
        simplex.addConstraint({ terms, operator: atom.op, rhs });
      } else if (atom.op === "<") {
        simplex.addConstraint({ terms, operator: "<=", rhs: rhs - 1e-6 });
      } else if (atom.op === ">") {
        simplex.addConstraint({ terms, operator: ">=", rhs: rhs + 1e-6 });
      }
    }
    if (linearOnly) {
      // Seed propagated bounds
      for (const v of vars) {
        const dom = propagated.get(v);
        if (dom?.kind === "real") {
          if (dom.lo.kind === "fin")
            simplex.addConstraint({ terms: [{ varName: v, coeff: 1 }], operator: ">=", rhs: dom.lo.value.toNumber() });
          if (dom.hi.kind === "fin")
            simplex.addConstraint({ terms: [{ varName: v, coeff: 1 }], operator: "<=", rhs: dom.hi.value.toNumber() });
        } else if (dom?.kind === "int") {
          if (dom.lo !== null)
            simplex.addConstraint({ terms: [{ varName: v, coeff: 1 }], operator: ">=", rhs: Number(dom.lo) });
          if (dom.hi !== null)
            simplex.addConstraint({ terms: [{ varName: v, coeff: 1 }], operator: "<=", rhs: Number(dom.hi) });
        }
      }
      const res = simplex.solve();
      if (res.isFeasible && res.assignment) {
        const witness: Record<string, SysML2Value> = {};
        const entries =
          res.assignment instanceof Map
            ? Array.from(res.assignment.entries())
            : Object.entries(res.assignment as Record<string, number>);
        for (const [k, val] of entries) {
          witness[k] = attachWitnessUnit(fromJsNumber(Number(val)), unitMap.get(k));
        }
        return witness;
      }
    }

    // Try NRA solver with propagated bounds
    const polyConstraints: NRAPolynomialConstraint[] = [];
    const nraVars: Record<string, [number, number]> = {};
    let nraOk = true;
    for (const atom of branch) {
      if (atom.op === "!=") {
        nraOk = false;
        break;
      }
      const l = astToPolyTerms(atom.lhsAst, {});
      const r = astToPolyTerms(atom.rhsAst, {});
      if (!l || !r) {
        nraOk = false;
        break;
      }
      const diff = mergePolyTerms([...l, ...r.map((t) => ({ coeff: -t.coeff, degrees: new Map(t.degrees) }))]);
      const atomVars = new Set<string>();
      for (const t of diff) {
        for (const v of t.degrees.keys()) {
          atomVars.add(v);
          if (!nraVars[v]) {
            const dom = propagated.get(v);
            const lo = dom?.kind === "real" && dom.lo.kind === "fin" ? dom.lo.value.toNumber() : -1e4;
            const hi = dom?.kind === "real" && dom.hi.kind === "fin" ? dom.hi.value.toNumber() : 1e4;
            nraVars[v] = [lo, hi];
          }
        }
      }
      const pTerms = diff.map((t) => new Term(t.coeff, t.degrees));
      polyConstraints.push({
        polynomial: new Polynomial(pTerms, Array.from(atomVars)),
        op: atom.op === "<" ? "<=" : atom.op === ">" ? ">=" : atom.op,
      });
    }
    if (nraOk && polyConstraints.length > 0) {
      const nra = SysML2NRASolver.solve({ variables: nraVars, constraints: polyConstraints });
      if (nra.status === "sat" && nra.model) {
        const witness: Record<string, SysML2Value> = {};
        for (const [k, val] of Object.entries(nra.model)) {
          witness[k] = attachWitnessUnit(fromJsNumber(val), unitMap.get(k));
        }
        return witness;
      }
    }
  }
  return null;
}

/**
 * Full 3-stage SysML v2 verification pipeline:
 * 1. Exact model-level evaluation (`SysML2ModelEvaluator`) + recursive `satisfy` claims
 * 2. Bidirectional exact-rational interval propagation (`--ranges`)
 * 3. Residual SMT solving (`--solve`) via in-process solvers or optional `z3 -in` subprocess
 */
export async function verifyModelConstraints(
  db: QueryDB,
  options: ModelVerifyOptions = {},
): Promise<ModelVerifyReport> {
  const evaluator = new SysML2ModelEvaluator(db);
  const claims = verifySatisfactionClaims(db);

  const constraintReports: SolvedConstraintReport[] = [];
  const propInputs: IntervalConstraintInput[] = [];
  const initialDomains = new Map<string, PropagatedDomain>();
  const overApproximatedVars = new Set<string>();
  const astById = new Map<string, SysML2ExprAst>();
  const scopeById = new Map<string, SymbolEntry>();
  const varInfoByDisplay = new Map<string, SmtFreeVarInfo>();

  for (const sym of db.allEntries()) {
    if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
    if (
      sym.ruleName !== "ConstraintUsage" &&
      sym.ruleName !== "AssertConstraintUsage" &&
      sym.ruleName !== "RequirementConstraintUsage" &&
      sym.ruleName !== "Invariant"
    ) {
      continue;
    }
    if (options.scopeFilter) {
      const fqn = evaluator.getQualifiedName(sym);
      if (!fqn.includes(options.scopeFilter)) continue;
    }
    if (sym.ruleName === "RequirementConstraintUsage" && getConstraintKind(db, sym) === "assume") continue;
    const txt = db.cstText(sym.startOffset, sym.endOffset, sym) ?? "";
    if (/^\s*assume\b/i.test(txt)) continue;
    const expr = extractBodyResultExpressionText(db, sym);
    if (!expr) continue;

    const id = `c_${sym.id}`;
    const asserted =
      sym.ruleName === "AssertConstraintUsage" ||
      sym.ruleName === "Invariant" ||
      /^\s*assert\b/i.test(txt) ||
      /^\s*require\b/i.test(txt);

    const evalRes = evaluator.evaluateConstraintExpression(expr, sym);
    let ast = parseKermlExpression(expr);
    astById.set(id, ast);
    scopeById.set(id, sym);

    constraintReports.push({
      id,
      name: sym.name && sym.name !== "<anonymous>" ? sym.name : "<anonymous>",
      elementType: sym.ruleName,
      asserted,
      startOffset: sym.startOffset,
      endOffset: sym.endOffset,
      expression: expr,
      verdict: evalRes.verdict,
      ...(evalRes.reason ? { reason: evalRes.reason } : {}),
      bindings: evalRes.bindings,
    });

    if (evalRes.verdict === "undecided" && (options.ranges || options.solve)) {
      // Seed initial typed domains (`Int`, `Natural`, `Positive`, `Bool`, `Enum`)
      const trans = translateConstraintToSmtLib(db, expr, sym);
      if (trans.ok) {
        const freeVarNames = new Set(trans.vars.map((v) => v.display));
        if (Object.keys(evalRes.bindings).length > 0) {
          ast = inlineBindingsInAst(ast, evalRes.bindings, freeVarNames);
          astById.set(id, ast);
        }
        for (const ov of trans.overApproximatedVarNames) {
          overApproximatedVars.add(ov);
        }
        for (const v of trans.vars) {
          if (!varInfoByDisplay.has(v.display)) {
            varInfoByDisplay.set(v.display, v);
          }
          if (initialDomains.has(v.display)) continue;
          if (v.sort.kind === "bool") {
            initialDomains.set(v.display, { kind: "bool", canBeTrue: true, canBeFalse: true });
          } else if (v.sort.kind === "int") {
            initialDomains.set(v.display, {
              kind: "int",
              lo: v.sort.lowerBound !== undefined ? BigInt(v.sort.lowerBound) : null,
              hi: null,
            });
          } else if (v.sort.kind === "enum") {
            initialDomains.set(v.display, {
              kind: "enum",
              typeName: v.sort.enumTypeName,
              literals: new Set(v.sort.literals),
            });
          }
        }
      }
      propInputs.push({ id, name: sym.name, expression: expr, ast, asserted });
    }
  }

  let narrowedRanges = new Map<string, PropagatedDomain>();
  if ((options.ranges || options.solve) && propInputs.length > 0) {
    const propRes = propagateIntervalDomains(propInputs, initialDomains, overApproximatedVars);
    narrowedRanges = propRes.domains;
    const verdictById = new Map(propRes.verdicts.map((v) => [v.id, v]));
    for (const rep of constraintReports) {
      if (rep.verdict !== "undecided") continue;
      const pv = verdictById.get(rep.id);
      if (pv && pv.verdict !== "undecided") {
        rep.verdict = pv.verdict;
        rep.reason = pv.reason;
      }
    }
  }

  if (options.solve) {
    const useZ3 = options.backend === "z3" || Boolean(options.z3Path);
    for (const rep of constraintReports) {
      if (rep.verdict !== "undecided") continue;
      const scope = scopeById.get(rep.id) ?? null;
      const rawAst = astById.get(rep.id) ?? parseKermlExpression(rep.expression);

      // Quantified formulas (`forall` / `exists` over unbounded Real/Integer domains)
      if (!useZ3 && rawAst.kind === "QuantifiedExpr") {
        const qRes = verifyQuantifiedSysmlConstraint(db, rawAst, scope ?? undefined, narrowedRanges);
        if (qRes.verdict === "satisfied") {
          rep.verdict = "satisfied";
          rep.reason = qRes.reason ?? "quantifier verification: formula holds over quantified domain";
          rep.solve = qRes.witness ? { status: "satisfiable", witness: qRes.witness } : { status: "valid" };
          continue;
        }
        if (qRes.verdict === "violated") {
          rep.verdict = "violated";
          rep.reason = qRes.reason ?? "quantifier refutation: counterexample violates formula";
          rep.solve = { status: "unsatisfiable" };
          continue;
        }
        rep.solve = { status: "unknown", reason: qRes.reason ?? "quantified constraint undecidable within budget" };
        continue;
      }

      const trans = translateConstraintToSmtLib(db, rep.expression, scope);
      if (!trans.ok) {
        if (!useZ3 && containsMultiTheoryConstruct(rawAst, db, scope ?? undefined)) {
          const mtRes = solveSysmlMultiTheoryConstraint(db, rawAst, scope ?? undefined, narrowedRanges);
          if (mtRes.handled && mtRes.status === "unsatisfiable") {
            rep.solve = { status: "unsatisfiable" };
            continue;
          }
          if (mtRes.handled && mtRes.status === "satisfiable") {
            rep.solve = { status: "satisfiable", witness: mtRes.witness ?? {} };
            continue;
          }
        }
        if (!useZ3) {
          const niaRes = solveSysmlQfNia(db, rawAst, scope ?? undefined, narrowedRanges);
          if (niaRes.status === "unsatisfiable") {
            rep.solve = { status: "unsatisfiable" };
            continue;
          }
          if (niaRes.status === "satisfiable") {
            rep.solve = { status: "satisfiable", witness: niaRes.witness };
            continue;
          }
        }
        rep.solve = { status: "unknown", reason: trans.reason };
        continue;
      }
      const localVarMap = new Map<string, SmtFreeVarInfo>();
      for (const v of trans.vars) {
        localVarMap.set(v.display, v);
        if (!varInfoByDisplay.has(v.display)) {
          varInfoByDisplay.set(v.display, v);
        }
      }

      if (useZ3) {
        const valScript = trans.buildScript("validity", options.timeoutMs ?? 4000);
        const valRes = await runZ3SmtScript(valScript, trans.enumValueMap, {
          z3Path: options.z3Path,
          timeoutMs: options.timeoutMs,
        });
        if (valRes.status === "unsat") {
          rep.solve = { status: "valid" };
          continue;
        }
        if (valRes.status === "error") {
          rep.solve = { status: "unknown", reason: valRes.reason };
          continue;
        }

        const satScript = trans.buildScript("satisfiability", options.timeoutMs ?? 4000, narrowedRanges);
        const satRes = await runZ3SmtScript(satScript, trans.enumValueMap, {
          z3Path: options.z3Path,
          timeoutMs: options.timeoutMs,
        });
        if (satRes.status === "unsat") {
          rep.solve = { status: "unsatisfiable" };
        } else if (satRes.status === "sat") {
          if (trans.hasOverApproximatedVar) {
            rep.solve = {
              status: "unknown",
              reason: "over-approximated defining expression cannot prove satisfiability",
            };
          } else {
            const witness: Record<string, SysML2Value> = {};
            for (const v of trans.vars) {
              const rawVal = satRes.values.get(v.smtSym);
              if (rawVal) witness[v.display] = formatWitnessValue(rawVal, v, options.valueUnits);
            }
            rep.solve = { status: "satisfiable", witness };
          }
        } else {
          rep.solve = { status: "unknown", reason: satRes.reason };
        }
      } else {
        // In-process residual solver: exact Rational LRA/LIA + finite Enum first, then NRA fallback
        const ast = astById.get(rep.id)!;
        const unitMap = new Map<string, string>();
        for (const v of trans.vars) {
          if (v.unitDisplay) unitMap.set(v.display, v.unitDisplay);
        }

        const negAst: SysML2ExprAst = { kind: "UnaryExpr", op: "not", operand: ast };
        const negExact = tryInProcessExactLraLia(negAst, new Map(), trans.vars, trans.enumValueMap);
        if (negExact.status === "unsatisfiable") {
          rep.solve = { status: "valid" };
          continue;
        }
        if (negExact.status === "unknown") {
          const negCheck = solveFormulaBlocks([
            {
              ast: negAst,
              expression: `not (${rep.expression})`,
              parameterEnv: {},
            },
          ]);
          if (!negCheck.isConsistent) {
            rep.solve = { status: "valid" };
            continue;
          }
        }

        const posExact = tryInProcessExactLraLia(ast, narrowedRanges, trans.vars, trans.enumValueMap);
        if (posExact.status === "unsatisfiable") {
          rep.solve = { status: "unsatisfiable" };
          continue;
        }

        if (posExact.status === "unknown") {
          const posCheck = solveFormulaBlocks([
            {
              ast,
              expression: rep.expression,
              parameterEnv: {},
            },
          ]);
          if (!posCheck.isConsistent) {
            rep.solve = { status: "unsatisfiable" };
            continue;
          }
        }

        if (trans.hasOverApproximatedVar) {
          rep.solve = {
            status: "unknown",
            reason: "over-approximated defining expression cannot prove satisfiability",
          };
          continue;
        }

        if (posExact.status === "satisfiable") {
          const witness: Record<string, SysML2Value> = {};
          for (const [k, rawVal] of Object.entries(posExact.witness)) {
            witness[k] = formatWitnessValue(rawVal, localVarMap.get(k), options.valueUnits);
          }
          rep.solve = { status: "satisfiable", witness };
          continue;
        }

        if (containsMultiTheoryConstruct(ast, db, scope ?? undefined)) {
          const mtRes = solveSysmlMultiTheoryConstraint(db, ast, scope ?? undefined, narrowedRanges);
          if (mtRes.handled && mtRes.status === "unsatisfiable") {
            rep.solve = { status: "unsatisfiable" };
            continue;
          }
          if (mtRes.handled && mtRes.status === "satisfiable") {
            rep.solve = { status: "satisfiable", witness: mtRes.witness ?? {} };
            continue;
          }
        }

        if (!trans.requiresNonlinear) {
          const cdclRes = solveSysmlDisjunctiveCdclT(db, ast, scope ?? undefined, narrowedRanges);
          if (cdclRes.status === "unsatisfiable") {
            rep.solve = { status: "unsatisfiable" };
            continue;
          }
          if (cdclRes.status === "satisfiable") {
            const witness: Record<string, SysML2Value> = {};
            for (const [k, rawVal] of Object.entries(cdclRes.witness)) {
              witness[k] = formatWitnessValue(rawVal, localVarMap.get(k), options.valueUnits);
            }
            rep.solve = { status: "satisfiable", witness };
            continue;
          }
        }

        if (trans.requiresInt && trans.requiresNonlinear) {
          const niaRes = solveSysmlQfNia(db, ast, scope ?? undefined, narrowedRanges);
          if (niaRes.status === "unsatisfiable") {
            rep.solve = { status: "unsatisfiable" };
            continue;
          }
          if (niaRes.status === "satisfiable") {
            const witness: Record<string, SysML2Value> = {};
            for (const [k, rawVal] of Object.entries(niaRes.witness)) {
              witness[k] = formatWitnessValue(rawVal, localVarMap.get(k), options.valueUnits);
            }
            rep.solve = { status: "satisfiable", witness };
            continue;
          }
        }

        const witness = tryInProcessWitness(ast, narrowedRanges, unitMap);
        if (witness) {
          const formattedWitness: Record<string, SysML2Value> = {};
          for (const [k, rawVal] of Object.entries(witness)) {
            formattedWitness[k] = formatWitnessValue(rawVal, localVarMap.get(k), options.valueUnits);
          }
          rep.solve = { status: "satisfiable", witness: formattedWitness };
        } else {
          rep.solve = { status: "unknown", reason: "contingent constraint outside witness synthesis fragment" };
        }
      }
    }
  }

  if (options.valueUnits === "as-written") {
    for (const [varName, dom] of narrowedRanges.entries()) {
      if (dom.kind !== "real") continue;
      const vInfo = varInfoByDisplay.get(varName);
      if (!vInfo?.writtenUnitDisplay || !vInfo.writtenUnitScale || vInfo.writtenUnitScale.equals(Rational.ONE)) {
        continue;
      }
      const scale = vInfo.writtenUnitScale;
      const convLo = dom.lo.kind === "fin" ? { kind: "fin" as const, value: dom.lo.value.div(scale) } : dom.lo;
      const convHi = dom.hi.kind === "fin" ? { kind: "fin" as const, value: dom.hi.value.div(scale) } : dom.hi;
      narrowedRanges.set(varName, {
        ...dom,
        lo: convLo,
        hi: convHi,
        unitDisplay: vInfo.writtenUnitDisplay,
        ...((vInfo.unitDimension ?? dom.dimension) ? { dimension: vInfo.unitDimension ?? dom.dimension } : {}),
      });
    }
  }

  let satisfiedCount = 0;
  let violatedCount = 0;
  let undecidedCount = 0;
  for (const r of constraintReports) {
    if (r.verdict === "satisfied") satisfiedCount++;
    else if (r.verdict === "violated") violatedCount++;
    else undecidedCount++;
  }
  for (const c of claims) {
    if (c.verdict === "satisfied") satisfiedCount++;
    else if (c.verdict === "violated") violatedCount++;
    else undecidedCount++;
  }

  let unsatCore: MinimalUnsatCoreResult | undefined;
  if (options.unsatCore && propInputs.length > 0) {
    const assertedInputs = propInputs.filter((p) => p.asserted);
    const coreCandidates = (assertedInputs.length > 0 ? assertedInputs : propInputs).map((p) => ({
      id: p.id,
      name: p.name,
      expr: p.expression,
      ast: p.ast,
      ...(scopeById.get(p.id) ? { scopeSym: scopeById.get(p.id)! } : {}),
    }));
    unsatCore = extractMinimalUnsatCore(db, coreCandidates, undefined);
  }

  return {
    constraints: constraintReports,
    claims,
    narrowedRanges,
    satisfiedCount,
    violatedCount,
    undecidedCount,
    ...(unsatCore ? { unsatCore } : {}),
  };
}
