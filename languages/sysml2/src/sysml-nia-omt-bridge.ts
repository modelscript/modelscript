// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Exact QF_NIA Nonlinear Integer/Mixed Arithmetic Solver & Exact-Rational OMT Bridge.
 *
 * Provides two in-process exact decision and optimization procedures for SysML v2 / KerML:
 * 1. `solveSysmlQfNia`: Solves QF_NIA / QF_NIRA polynomial and arithmetic constraints over
 *    `Integer`, `Natural`, `Positive`, `Boolean`, and `Real` variables using exact `BigInt`/`Rational`
 *    arithmetic, HC4 interval contraction, linear MILP sub-checks (`ExactLraSimplexSolver.checkSatLia`),
 *    unbounded algebraic/modular/square impossibility detection, divisor factoring, and spatial/integer
 *    branch-and-bound with strict `SysML2ModelEvaluator` witness verification.
 * 2. `optimizeSysmlObjective`: Exact-rational OMT (Optimization Modulo Theories) minimization and
 *    maximization over SysML v2 linear/MILP and bounded nonlinear constraints.
 */

import {
  ExactLraSimplexSolver,
  Hc4Contractor,
  Interval,
  Rational,
  type ExprNode,
  type NonlinearConstraint,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import { computeExactUnitScale } from "./dimensions.js";
import { formatSysML2Expr, parseKermlExpression, type SysML2ExprAst } from "./evaluator.js";
import { fromNumberLiteralText, normalizeNumericScalar, toRational, type SysML2Value } from "./exact-value.js";
import type { PropagatedDomain } from "./interval-propagator.js";
import {
  extractBodyResultExpressionText,
  extractFeatureValueExpressionText,
  SysML2ModelEvaluator,
} from "./model-evaluator.js";
import { getConstraintKind } from "./queries.js";
import { solveSysmlDisjunctiveCdclT } from "./sysml-unsat-core.js";

// ─────────────────────────────────────────────────────────────────────
// Public Types
// ─────────────────────────────────────────────────────────────────────

export type SysmlVarKind = "integer" | "natural" | "positive" | "real" | "boolean";

export interface NlpCandidateVariableInfo {
  name: string;
  isInteger: boolean;
  lowerBound: number | null;
  upperBound: number | null;
}

export interface NlpCandidateRequest {
  ast: SysML2ExprAst;
  expression: string;
  variables: NlpCandidateVariableInfo[];
  objective?:
    | {
        expr: string;
        ast: SysML2ExprAst;
        direction: "minimize" | "maximize";
      }
    | undefined;
}

/**
 * Pluggable NLP/MINLP witness oracle callback (avoids hard dependency on `@modelscript/ampl`).
 * Returned candidates are rounded (for integer vars) and strictly verified via `SysML2ModelEvaluator`.
 */
export type NlpCandidateOracle = (
  request: NlpCandidateRequest,
) => Record<string, number | bigint | Rational> | null | undefined;

export interface QfNiaSolveOptions {
  maxNodes?: number | undefined;
  maxDnfBranches?: number | undefined;
  nlpCandidateHint?: NlpCandidateOracle | undefined;
  varTypes?: ReadonlyMap<string, SysmlVarKind> | undefined;
  defaultInteger?: boolean | undefined;
}

export type QfNiaSolveResult =
  | { status: "satisfiable"; witness: Record<string, SysML2Value>; nodesExplored: number }
  | { status: "unsatisfiable"; reason?: string | undefined; nodesExplored: number }
  | { status: "unknown"; reason?: string | undefined; nodesExplored: number };

export interface SysmlOmtConstraintInput {
  name?: string | undefined;
  expr: string;
  scopeSym?: SymbolEntry | undefined;
}

export interface OptimizeSysmlObjectiveOptions {
  objectiveExpr: string;
  direction: "minimize" | "maximize";
  constraints?: SysmlOmtConstraintInput[] | undefined;
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain> | undefined;
  maxIterations?: number | undefined;
  maxNodes?: number | undefined;
  scopeSym?: SymbolEntry | undefined;
  nlpCandidateHint?: NlpCandidateOracle | undefined;
  varTypes?: ReadonlyMap<string, SysmlVarKind> | undefined;
  tolerance?: Rational | undefined;
}

export interface OptimizeSysmlObjectiveResult {
  status: "optimal" | "feasible" | "unsatisfiable" | "unbounded" | "unknown";
  objectiveValue?: SysML2Value | undefined;
  witness?: Record<string, SysML2Value> | undefined;
  iterations: number;
  reason?: string | undefined;
}

// ─────────────────────────────────────────────────────────────────────
// Internal Domain & Polynomial Data Structures
// ─────────────────────────────────────────────────────────────────────

type ComparisonOp = "<=" | "<" | ">=" | ">" | "==" | "!=";

interface VarDomain {
  name: string;
  isInteger: boolean;
  isBoolean: boolean;
  lo: Rational | null;
  hi: Rational | null;
  loOpen: boolean;
  hiOpen: boolean;
  unitScale?: Rational | undefined;
  unitDisplay?: string | undefined;
  enumMeta?: { typeName: string; literals: readonly string[] } | undefined;
}

interface RatInterval {
  lo: Rational | null;
  hi: Rational | null;
  loOpen: boolean;
  hiOpen: boolean;
}

/**
 * Exact multivariate polynomial with `Rational` coefficients.
 * Monomials map canonical key `v1^e1*v2^e2` (or `""` for constant) to `degrees` and `coeff`.
 */
interface ExactPolyTerm {
  degrees: Map<string, number>;
  coeff: Rational;
}

interface ExactPoly {
  terms: Map<string, ExactPolyTerm>;
  vars: Set<string>;
  maxDegree: number;
}

interface DnfAtom {
  lhsAst: SysML2ExprAst;
  op: ComparisonOp;
  rhsAst: SysML2ExprAst;
  diffAst: SysML2ExprAst;
  expression: string;
}

interface CompiledAtom {
  atom: DnfAtom;
  poly: ExactPoly | null;
  hc4: ExprNode | null;
  vars: Set<string>;
}

// ─────────────────────────────────────────────────────────────────────
// Exact BigInt & Rational Helpers
// ─────────────────────────────────────────────────────────────────────

const TWO = new Rational(2n, 1n, true);
const DEFAULT_MAX_NODES = 4096;
const DEFAULT_MAX_DNF_BRANCHES = 128;

function absBigInt(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = absBigInt(a);
  let y = absBigInt(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function lcmBigInt(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  return (absBigInt(a) / gcdBigInt(a, b)) * absBigInt(b);
}

/** Computes floor(sqrt(n)) for n >= 0n. */
function floorSqrtBigInt(n: bigint): bigint {
  if (n < 0n) throw new RangeError("floorSqrtBigInt requires non-negative input");
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) >> 1n;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }
  return x;
}

/** Exact BigInt integer k-th root (`r^k === n`) for n >= 0n, k >= 1. */
function exactKthRootBigInt(n: bigint, k: number): bigint | null {
  if (n < 0n || k <= 0) return null;
  if (n === 0n) return 0n;
  if (n === 1n) return 1n;
  if (k === 1) return n;
  if (k === 2) {
    const s = floorSqrtBigInt(n);
    return s * s === n ? s : null;
  }
  let lo = 1n;
  let hi = 1n << BigInt(Math.ceil(n.toString(2).length / k) + 1);
  const ek = BigInt(k);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1n;
    const p = mid ** ek;
    if (p === n) return mid;
    if (p < n) lo = mid + 1n;
    else hi = mid - 1n;
  }
  return null;
}

function exactSqrtRational(r: Rational): Rational | null {
  if (r.isNegative()) return null;
  if (r.isZero()) return Rational.ZERO;
  const sn = floorSqrtBigInt(r.num);
  if (sn * sn !== r.num) return null;
  const sd = floorSqrtBigInt(r.den);
  if (sd * sd !== r.den) return null;
  return new Rational(sn, sd, true);
}

function toRationalExact(raw: number | bigint | Rational): Rational | null {
  if (raw instanceof Rational) return raw;
  if (typeof raw === "bigint") return new Rational(raw, 1n, true);
  if (typeof raw === "number" && Number.isFinite(raw)) return Rational.fromNumber(raw);
  return null;
}

function ratMin(a: Rational, b: Rational): Rational {
  return a.cmp(b) <= 0 ? a : b;
}

function ratMax(a: Rational, b: Rational): Rational {
  return a.cmp(b) >= 0 ? a : b;
}

/** Normalizes integer bounds (`loOpen`/`hiOpen` eliminated, fractional bounds tightened via ceil/floor). */
function normalizeVarDomain(dom: VarDomain): VarDomain | null {
  let { lo, hi, loOpen, hiOpen } = dom;
  if (dom.isBoolean) {
    const z = Rational.ZERO;
    const o = Rational.ONE;
    lo = lo === null || lo.cmp(z) < 0 ? z : lo;
    hi = hi === null || hi.cmp(o) > 0 ? o : hi;
  }
  if (dom.isInteger) {
    if (lo !== null) {
      if (loOpen) {
        lo = new Rational(lo.isInteger() ? lo.num + 1n : lo.ceil(), 1n, true);
        loOpen = false;
      } else if (!lo.isInteger()) {
        lo = new Rational(lo.ceil(), 1n, true);
      }
    }
    if (hi !== null) {
      if (hiOpen) {
        hi = new Rational(hi.isInteger() ? hi.num - 1n : hi.floor(), 1n, true);
        hiOpen = false;
      } else if (!hi.isInteger()) {
        hi = new Rational(hi.floor(), 1n, true);
      }
    }
  }
  if (lo !== null && hi !== null) {
    const c = lo.cmp(hi);
    if (c > 0 || (c === 0 && (loOpen || hiOpen))) {
      return null;
    }
  }
  return { ...dom, lo, hi, loOpen, hiOpen };
}

function cloneBox(box: ReadonlyMap<string, VarDomain>): Map<string, VarDomain> {
  const out = new Map<string, VarDomain>();
  for (const [k, v] of box) out.set(k, { ...v });
  return out;
}

function tightenBoxBound(
  box: Map<string, VarDomain>,
  name: string,
  newLo: Rational | null,
  newHi: Rational | null,
  newLoOpen = false,
  newHiOpen = false,
): boolean {
  const cur = box.get(name);
  if (!cur) return false;
  let lo = cur.lo;
  let loOpen = cur.loOpen;
  if (newLo !== null) {
    if (lo === null) {
      lo = newLo;
      loOpen = newLoOpen;
    } else {
      const c = newLo.cmp(lo);
      if (c > 0) {
        lo = newLo;
        loOpen = newLoOpen;
      } else if (c === 0 && newLoOpen) {
        loOpen = true;
      }
    }
  }
  let hi = cur.hi;
  let hiOpen = cur.hiOpen;
  if (newHi !== null) {
    if (hi === null) {
      hi = newHi;
      hiOpen = newHiOpen;
    } else {
      const c = newHi.cmp(hi);
      if (c < 0) {
        hi = newHi;
        hiOpen = newHiOpen;
      } else if (c === 0 && newHiOpen) {
        hiOpen = true;
      }
    }
  }
  const next = normalizeVarDomain({ ...cur, lo, hi, loOpen, hiOpen });
  if (!next) return false;
  box.set(name, next);
  return true;
}

/** Computes the simplest rational `p/q` inside `[lo, hi]` using continued fractions / Stern-Brocot. */
function simplestRationalInInterval(lo: Rational, hi: Rational): Rational {
  if (lo.cmp(hi) === 0) return lo;
  const loCeil = lo.ceil();
  const hiFloor = hi.floor();
  if (loCeil <= hiFloor) {
    if (loCeil <= 0n && 0n <= hiFloor) return Rational.ZERO;
    const midInt = (loCeil + hiFloor) >> 1n;
    return new Rational(midInt, 1n, true);
  }
  // Both lie strictly between k and k + 1
  const k = lo.floor();
  const kRat = new Rational(k, 1n, true);
  let a = lo.sub(kRat);
  let b = hi.sub(kRat);
  // Build continued fraction coefficients until interval spans an integer
  const cf: bigint[] = [k];
  for (let depth = 0; depth < 48; depth++) {
    if (a.isZero()) {
      cf.push(0n);
      break;
    }
    const invLo = Rational.ONE.div(b);
    const invHi = Rational.ONE.div(a);
    const cLo = invLo.ceil();
    const cHi = invHi.floor();
    if (cLo <= cHi) {
      cf.push(cLo);
      break;
    }
    const q = invLo.floor();
    cf.push(q);
    const qRat = new Rational(q, 1n, true);
    a = invLo.sub(qRat);
    b = invHi.sub(qRat);
    if (a.cmp(b) > 0) {
      const tmp = a;
      a = b;
      b = tmp;
    }
  }
  let acc = new Rational(cf[cf.length - 1]!, 1n, true);
  for (let i = cf.length - 2; i >= 0; i--) {
    if (acc.isZero()) return lo.add(hi).div(TWO);
    acc = new Rational(cf[i]!, 1n, true).add(Rational.ONE.div(acc));
  }
  if (acc.cmp(lo) >= 0 && acc.cmp(hi) <= 0) return acc;
  return lo.add(hi).div(TWO);
}

// ─────────────────────────────────────────────────────────────────────
// AST Normalization, Feature Inlining, & Type Inference
// ─────────────────────────────────────────────────────────────────────

function isPackageLike(entry: SymbolEntry): boolean {
  return entry.ruleName === "Package" || entry.ruleName === "LibraryPackage" || entry.kind === "Module";
}

function memberChainToName(node: SysML2ExprAst): string | null {
  if (node.kind === "Identifier") return node.name;
  if (node.kind === "MemberExpr") {
    const base = memberChainToName(node.target);
    return base ? `${base}.${node.member}` : null;
  }
  return null;
}

function resolveMemberChainSymbol(
  evaluator: SysML2ModelEvaluator,
  dottedName: string,
  scopeSym?: SymbolEntry | null,
): SymbolEntry | null {
  const parts = dottedName.split(".");
  if (parts.length === 1) {
    const direct = evaluator.resolveQualified(parts[0]!, scopeSym?.id ?? null);
    if (direct) return direct;
    const hits = evaluator.db.byName(parts[0]!);
    return hits.find((h) => !h.resourceId?.startsWith("sysml2://stdlib/")) ?? hits[0] ?? null;
  }
  let cur = evaluator.resolveQualified(parts[0]!, scopeSym?.id ?? null);
  for (let i = 1; i < parts.length && cur; i++) {
    cur = evaluator.findMemberSymbol(cur, parts[i]!);
  }
  return cur;
}

function numberLiteralFromAst(node: Extract<SysML2ExprAst, { kind: "NumberLiteral" }>): Rational | null {
  if (node.raw) {
    const v = fromNumberLiteralText(node.raw);
    const r = toRational(v);
    if (r) return r;
  }
  if (!Number.isFinite(node.value)) return null;
  return Rational.fromNumber(node.value);
}

function rationalToAst(r: Rational): SysML2ExprAst {
  const neg = r.isNegative();
  const absR = neg ? r.neg() : r;
  const numNode: SysML2ExprAst =
    absR.den === 1n
      ? { kind: "NumberLiteral", value: Number(absR.num), raw: absR.num.toString() }
      : {
          kind: "BinaryExpr",
          op: "/",
          left: { kind: "NumberLiteral", value: Number(absR.num), raw: absR.num.toString() },
          right: { kind: "NumberLiteral", value: Number(absR.den), raw: absR.den.toString() },
        };
  return neg ? { kind: "UnaryExpr", op: "-", operand: numNode } : numNode;
}

function valueToAst(v: SysML2Value): SysML2ExprAst | null {
  if (v.kind === "boolean") return { kind: "BooleanLiteral", value: v.value };
  if (v.kind === "integer") return rationalToAst(new Rational(v.value, 1n, true));
  if (v.kind === "rational") return rationalToAst(v.value);
  return null;
}

/**
 * Normalizes AST by flattening unbound `MemberExpr` chains to dotted `Identifier`s,
 * expanding `QuantityExpr` scales, and inlining bound features from `db` unless overridden
 * in `pinnedVars`.
 */
function normalizeAstWithDb(
  node: SysML2ExprAst,
  evaluator: SysML2ModelEvaluator,
  scopeSym: SymbolEntry | null | undefined,
  pinnedVars: ReadonlySet<string>,
  visiting: Set<number>,
  unitScaleOut?: Map<string, { scale: Rational; display: string }>,
): SysML2ExprAst {
  switch (node.kind) {
    case "MemberExpr": {
      const dotted = memberChainToName(node);
      if (dotted) {
        return normalizeAstWithDb(
          { kind: "Identifier", name: dotted },
          evaluator,
          scopeSym,
          pinnedVars,
          visiting,
          unitScaleOut,
        );
      }
      return {
        ...node,
        target: normalizeAstWithDb(node.target, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
      };
    }
    case "Identifier": {
      if (pinnedVars.has(node.name)) return node;
      const sym = resolveMemberChainSymbol(evaluator, node.name, scopeSym);
      if (
        sym &&
        (sym.ruleName === "EnumeratedValue" || sym.ruleName === "EnumerationUsage") &&
        sym.parentId !== null &&
        sym.parentId !== undefined
      ) {
        const parentSym = evaluator.db.symbol(sym.parentId);
        if (parentSym?.ruleName === "EnumerationDefinition") {
          const literals = evaluator.db
            .childrenOf(parentSym.id)
            .filter((c) => (c.ruleName === "EnumeratedValue" || c.ruleName === "EnumerationUsage") && c.name)
            .map((c) => c.name);
          const idx = literals.indexOf(sym.name);
          if (idx >= 0) {
            return { kind: "NumberLiteral", value: idx, raw: String(idx) };
          }
        }
      }
      if (sym && !visiting.has(sym.id)) {
        const exprText = extractFeatureValueExpressionText(evaluator.db, sym);
        if (exprText !== null) {
          visiting.add(sym.id);
          try {
            const evalVal = evaluator.evaluateFeature(sym);
            const litAst = valueToAst(evalVal);
            if (litAst) return litAst;
            const parsed = parseKermlExpression(exprText);
            return normalizeAstWithDb(parsed, evaluator, sym, pinnedVars, visiting, unitScaleOut);
          } finally {
            visiting.delete(sym.id);
          }
        }
      }
      return node;
    }
    case "UnaryExpr":
      return {
        ...node,
        operand: normalizeAstWithDb(node.operand, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
      };
    case "BinaryExpr":
      return {
        ...node,
        left: normalizeAstWithDb(node.left, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
        right: normalizeAstWithDb(node.right, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
      };
    case "ConditionalExpr":
      return {
        ...node,
        condition: normalizeAstWithDb(node.condition, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
        thenExpr: normalizeAstWithDb(node.thenExpr, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
        elseExpr: normalizeAstWithDb(node.elseExpr, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
      };
    case "QuantityExpr": {
      const inner = normalizeAstWithDb(node.expr, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut);
      const unitInfo = computeExactUnitScale(node.unitText, evaluator.db);
      if (!unitInfo) return inner;
      if (inner.kind === "Identifier" && unitScaleOut && !unitScaleOut.has(inner.name)) {
        unitScaleOut.set(inner.name, { scale: unitInfo.scale, display: unitInfo.display });
      }
      if (unitInfo.scale.equals(Rational.ONE)) return inner;
      return {
        kind: "BinaryExpr",
        op: "*",
        left: inner,
        right: rationalToAst(unitInfo.scale),
      };
    }
    case "CallExpr": {
      const shortFn = (node.callee.includes("::") ? node.callee.split("::").pop()! : node.callee).toLowerCase();
      if (shortFn === "pow" && node.args.length === 2) {
        return {
          kind: "BinaryExpr",
          op: "^",
          left: normalizeAstWithDb(node.args[0]!, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
          right: normalizeAstWithDb(node.args[1]!, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
        };
      }
      if (shortFn === "sqr" && node.args.length === 1) {
        return {
          kind: "BinaryExpr",
          op: "^",
          left: normalizeAstWithDb(node.args[0]!, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut),
          right: { kind: "NumberLiteral", value: 2, raw: "2" },
        };
      }
      return {
        ...node,
        args: node.args.map((a) => normalizeAstWithDb(a, evaluator, scopeSym, pinnedVars, visiting, unitScaleOut)),
      };
    }
    default:
      return node;
  }
}

function inferVarDomainFromDb(
  name: string,
  evaluator: SysML2ModelEvaluator,
  scopeSym: SymbolEntry | null | undefined,
  narrowedRanges: ReadonlyMap<string, PropagatedDomain> | null | undefined,
  varTypes: ReadonlyMap<string, SysmlVarKind> | undefined,
  defaultInteger: boolean,
  unitInfo?: { scale: Rational; display: string },
): VarDomain | null {
  let isInteger = defaultInteger;
  let isBoolean = false;
  let lo: Rational | null = null;
  let hi: Rational | null = null;
  let loOpen = false;
  let hiOpen = false;
  let enumMeta: { typeName: string; literals: readonly string[] } | undefined;

  const explicitType = varTypes?.get(name);
  if (explicitType) {
    if (explicitType === "boolean") {
      isInteger = true;
      isBoolean = true;
      lo = Rational.ZERO;
      hi = Rational.ONE;
    } else if (explicitType === "positive") {
      isInteger = true;
      lo = Rational.ONE;
    } else if (explicitType === "natural") {
      isInteger = true;
      lo = Rational.ZERO;
    } else if (explicitType === "integer") {
      isInteger = true;
    } else {
      isInteger = false;
    }
  } else {
    const sym = resolveMemberChainSymbol(evaluator, name, scopeSym);
    if (sym) {
      const chain = evaluator.collectTypeChain(sym);
      for (const t of chain) {
        const short = t.name.split("::").pop() ?? t.name;
        if (short === "Boolean") {
          isInteger = true;
          isBoolean = true;
          lo = Rational.ZERO;
          hi = Rational.ONE;
          break;
        }
        if (short === "Positive") {
          isInteger = true;
          lo = Rational.ONE;
          break;
        }
        if (short === "Natural") {
          isInteger = true;
          lo = Rational.ZERO;
          break;
        }
        if (short === "Integer") {
          isInteger = true;
          break;
        }
        if (short === "Real" || short === "Rational" || short === "Number") {
          isInteger = false;
          break;
        }
        if (t.ruleName === "EnumerationDefinition") {
          const literals = evaluator.db
            .childrenOf(t.id)
            .filter((c) => (c.ruleName === "EnumeratedValue" || c.ruleName === "EnumerationUsage") && c.name)
            .map((c) => c.name);
          if (literals.length > 0) {
            isInteger = true;
            lo = Rational.ZERO;
            hi = new Rational(BigInt(literals.length - 1), 1n, true);
            enumMeta = { typeName: t.name, literals };
            break;
          }
        }
      }
    }
  }

  const dom = narrowedRanges?.get(name);
  if (dom) {
    if (dom.kind === "empty") return null;
    if (dom.kind === "bool") {
      if (!dom.canBeTrue && !dom.canBeFalse) return null;
      isInteger = true;
      isBoolean = true;
      lo = dom.canBeFalse ? Rational.ZERO : Rational.ONE;
      hi = dom.canBeTrue ? Rational.ONE : Rational.ZERO;
    } else if (dom.kind === "int") {
      isInteger = true;
      if (dom.lo !== null) {
        const r = new Rational(dom.lo, 1n, true);
        lo = lo === null ? r : ratMax(lo, r);
      }
      if (dom.hi !== null) {
        const r = new Rational(dom.hi, 1n, true);
        hi = hi === null ? r : ratMin(hi, r);
      }
    } else if (dom.kind === "real") {
      if (dom.lo.kind === "fin") {
        lo = lo === null ? dom.lo.value : ratMax(lo, dom.lo.value);
        loOpen = Boolean((dom as { loOpen?: boolean }).loOpen);
      }
      if (dom.hi.kind === "fin") {
        hi = hi === null ? dom.hi.value : ratMin(hi, dom.hi.value);
        hiOpen = Boolean((dom as { hiOpen?: boolean }).hiOpen);
      }
    }
  }

  return normalizeVarDomain({
    name,
    isInteger,
    isBoolean,
    lo,
    hi,
    loOpen,
    hiOpen,
    ...(unitInfo ? { unitScale: unitInfo.scale, unitDisplay: unitInfo.display } : {}),
    ...(enumMeta ? { enumMeta } : {}),
  });
}

function collectVariablesFromAst(node: SysML2ExprAst, out = new Set<string>()): Set<string> {
  switch (node.kind) {
    case "Identifier":
      out.add(node.name);
      break;
    case "UnaryExpr":
      collectVariablesFromAst(node.operand, out);
      break;
    case "BinaryExpr":
      collectVariablesFromAst(node.left, out);
      collectVariablesFromAst(node.right, out);
      break;
    case "ConditionalExpr":
      collectVariablesFromAst(node.condition, out);
      collectVariablesFromAst(node.thenExpr, out);
      collectVariablesFromAst(node.elseExpr, out);
      break;
    case "QuantityExpr":
      collectVariablesFromAst(node.expr, out);
      break;
    case "CallExpr":
      for (const a of node.args) collectVariablesFromAst(a, out);
      break;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────
// DNF Expansion
// ─────────────────────────────────────────────────────────────────────

function flipComparisonOp(op: ComparisonOp): ComparisonOp {
  switch (op) {
    case "<=":
      return ">";
    case "<":
      return ">=";
    case ">=":
      return "<";
    case ">":
      return "<=";
    case "==":
      return "!=";
    case "!=":
      return "==";
  }
}

function makeAtom(lhsAst: SysML2ExprAst, op: ComparisonOp, rhsAst: SysML2ExprAst): DnfAtom {
  const diffAst: SysML2ExprAst = { kind: "BinaryExpr", op: "-", left: lhsAst, right: rhsAst };
  return {
    lhsAst,
    op,
    rhsAst,
    diffAst,
    expression: `${formatSysML2Expr(lhsAst)} ${op} ${formatSysML2Expr(rhsAst)}`,
  };
}

function expandToDnf(
  node: SysML2ExprAst,
  negated: boolean,
  maxBranches: number,
): { branches: DnfAtom[][]; hitBranchCap: boolean; unsupported: boolean } {
  let hitBranchCap = false;
  let unsupported = false;

  const rec = (cur: SysML2ExprAst, neg: boolean): DnfAtom[][] => {
    if (cur.kind === "BooleanLiteral") {
      const val = neg ? !cur.value : cur.value;
      return val ? [[]] : [];
    }
    if (cur.kind === "Identifier") {
      return [[makeAtom(cur, "==", { kind: "NumberLiteral", value: neg ? 0 : 1, raw: neg ? "0" : "1" })]];
    }
    if (cur.kind === "UnaryExpr" && cur.op === "not") {
      return rec(cur.operand, !neg);
    }
    if (cur.kind === "ConditionalExpr") {
      const asOr: SysML2ExprAst = {
        kind: "BinaryExpr",
        op: "or",
        left: { kind: "BinaryExpr", op: "and", left: cur.condition, right: cur.thenExpr },
        right: {
          kind: "BinaryExpr",
          op: "and",
          left: { kind: "UnaryExpr", op: "not", operand: cur.condition },
          right: cur.elseExpr,
        },
      };
      return rec(asOr, neg);
    }
    if (cur.kind === "BinaryExpr") {
      if (cur.op === "xor") {
        const rewritten: SysML2ExprAst = !neg
          ? {
              kind: "BinaryExpr",
              op: "or",
              left: {
                kind: "BinaryExpr",
                op: "and",
                left: cur.left,
                right: { kind: "UnaryExpr", op: "not", operand: cur.right },
              },
              right: {
                kind: "BinaryExpr",
                op: "and",
                left: { kind: "UnaryExpr", op: "not", operand: cur.left },
                right: cur.right,
              },
            }
          : {
              kind: "BinaryExpr",
              op: "or",
              left: { kind: "BinaryExpr", op: "and", left: cur.left, right: cur.right },
              right: {
                kind: "BinaryExpr",
                op: "and",
                left: { kind: "UnaryExpr", op: "not", operand: cur.left },
                right: { kind: "UnaryExpr", op: "not", operand: cur.right },
              },
            };
        return rec(rewritten, false);
      }
      if (cur.op === "and" || cur.op === "or" || cur.op === "implies") {
        let effectiveOp: "and" | "or";
        let lNeg = neg;
        let rNeg = neg;
        if (cur.op === "implies") {
          if (!neg) {
            effectiveOp = "or";
            lNeg = true;
            rNeg = false;
          } else {
            effectiveOp = "and";
            lNeg = false;
            rNeg = true;
          }
        } else {
          effectiveOp = neg ? (cur.op === "and" ? "or" : "and") : cur.op;
        }
        const lb = rec(cur.left, lNeg);
        const rb = rec(cur.right, rNeg);
        if (effectiveOp === "or") {
          const combined = [...lb, ...rb];
          if (combined.length > maxBranches) {
            hitBranchCap = true;
            return combined.slice(0, maxBranches);
          }
          return combined;
        }
        const product: DnfAtom[][] = [];
        for (const l of lb) {
          for (const r of rb) {
            product.push([...l, ...r]);
            if (product.length >= maxBranches) {
              hitBranchCap = true;
              return product;
            }
          }
        }
        return product;
      }
      if (
        cur.op === "<=" ||
        cur.op === "<" ||
        cur.op === ">=" ||
        cur.op === ">" ||
        cur.op === "==" ||
        cur.op === "!="
      ) {
        const op = neg ? flipComparisonOp(cur.op) : cur.op;
        return [[makeAtom(cur.left, op, cur.right)]];
      }
    }
    unsupported = true;
    return [[]];
  };

  const branches = rec(node, negated);
  return { branches, hitBranchCap, unsupported };
}

// ─────────────────────────────────────────────────────────────────────
// Exact Rational Polynomial Algebra
// ─────────────────────────────────────────────────────────────────────

function monomialKey(degrees: ReadonlyMap<string, number>): string {
  const entries = Array.from(degrees.entries())
    .filter(([, d]) => d > 0)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return entries.map(([v, d]) => (d === 1 ? v : `${v}^${d}`)).join("*");
}

function makePolyFromTerms(rawTerms: ExactPolyTerm[]): ExactPoly {
  const terms = new Map<string, ExactPolyTerm>();
  const vars = new Set<string>();
  let maxDegree = 0;

  for (const t of rawTerms) {
    if (t.coeff.isZero()) continue;
    const cleanDegs = new Map<string, number>();
    for (const [v, d] of t.degrees) {
      if (d > 0) {
        cleanDegs.set(v, d);
      }
    }
    const key = monomialKey(cleanDegs);
    const prev = terms.get(key);
    if (prev) {
      const nextCoeff = prev.coeff.add(t.coeff);
      if (nextCoeff.isZero()) terms.delete(key);
      else prev.coeff = nextCoeff;
    } else {
      terms.set(key, { degrees: cleanDegs, coeff: t.coeff });
    }
  }

  for (const t of terms.values()) {
    let deg = 0;
    for (const [v, d] of t.degrees) {
      vars.add(v);
      deg += d;
    }
    if (deg > maxDegree) maxDegree = deg;
  }

  return { terms, vars, maxDegree };
}

function addPolys(a: ExactPoly, b: ExactPoly, sign = 1): ExactPoly {
  const raw: ExactPolyTerm[] = [];
  for (const t of a.terms.values()) {
    raw.push({ degrees: new Map(t.degrees), coeff: t.coeff });
  }
  for (const t of b.terms.values()) {
    raw.push({ degrees: new Map(t.degrees), coeff: sign < 0 ? t.coeff.neg() : t.coeff });
  }
  return makePolyFromTerms(raw);
}

function scalePoly(a: ExactPoly, k: Rational): ExactPoly {
  if (k.isZero()) return makePolyFromTerms([]);
  const raw: ExactPolyTerm[] = [];
  for (const t of a.terms.values()) {
    raw.push({ degrees: new Map(t.degrees), coeff: t.coeff.mul(k) });
  }
  return makePolyFromTerms(raw);
}

function mulPolys(a: ExactPoly, b: ExactPoly): ExactPoly {
  const raw: ExactPolyTerm[] = [];
  for (const ta of a.terms.values()) {
    for (const tb of b.terms.values()) {
      const degs = new Map<string, number>(ta.degrees);
      for (const [v, d] of tb.degrees) {
        degs.set(v, (degs.get(v) ?? 0) + d);
      }
      raw.push({ degrees: degs, coeff: ta.coeff.mul(tb.coeff) });
    }
  }
  return makePolyFromTerms(raw);
}

function polyConstantTerm(p: ExactPoly): Rational {
  return p.terms.get("")?.coeff ?? Rational.ZERO;
}

function astToExactPoly(node: SysML2ExprAst): ExactPoly | null {
  switch (node.kind) {
    case "NumberLiteral": {
      const r = numberLiteralFromAst(node);
      if (!r) return null;
      return makePolyFromTerms([{ degrees: new Map(), coeff: r }]);
    }
    case "BooleanLiteral":
      return makePolyFromTerms([{ degrees: new Map(), coeff: node.value ? Rational.ONE : Rational.ZERO }]);
    case "Identifier": {
      if (node.name.includes("::")) return null;
      return makePolyFromTerms([{ degrees: new Map([[node.name, 1]]), coeff: Rational.ONE }]);
    }
    case "UnaryExpr": {
      const sub = astToExactPoly(node.operand);
      if (!sub) return null;
      if (node.op === "+") return sub;
      if (node.op === "-") return scalePoly(sub, Rational.NEG_ONE);
      return null;
    }
    case "BinaryExpr": {
      if (node.op === "+" || node.op === "-") {
        const l = astToExactPoly(node.left);
        const r = astToExactPoly(node.right);
        if (!l || !r) return null;
        return addPolys(l, r, node.op === "+" ? 1 : -1);
      }
      if (node.op === "*") {
        const l = astToExactPoly(node.left);
        const r = astToExactPoly(node.right);
        if (!l || !r) return null;
        return mulPolys(l, r);
      }
      if (node.op === "/") {
        const l = astToExactPoly(node.left);
        const r = astToExactPoly(node.right);
        if (!l || !r || r.vars.size > 0) return null;
        const c = polyConstantTerm(r);
        if (c.isZero()) return null;
        return scalePoly(l, Rational.ONE.div(c));
      }
      if (node.op === "^") {
        const base = astToExactPoly(node.left);
        const expPoly = astToExactPoly(node.right);
        if (!base || !expPoly || expPoly.vars.size > 0) return null;
        const expRat = polyConstantTerm(expPoly);
        if (!expRat.isInteger()) return null;
        const exp = Number(expRat.num);
        if (!Number.isSafeInteger(exp) || exp < 0 || exp > 16) return null;
        let acc = makePolyFromTerms([{ degrees: new Map(), coeff: Rational.ONE }]);
        for (let i = 0; i < exp; i++) {
          acc = mulPolys(acc, base);
          if (acc.terms.size > 256) return null;
        }
        return acc;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Substitutes `targetVar := affinePoly` into `poly`. */
function substituteVarInPoly(poly: ExactPoly, targetVar: string, replacement: ExactPoly): ExactPoly {
  if (!poly.vars.has(targetVar)) return poly;
  let acc = makePolyFromTerms([]);
  for (const term of poly.terms.values()) {
    const deg = term.degrees.get(targetVar) ?? 0;
    const remDegs = new Map(term.degrees);
    remDegs.delete(targetVar);
    let termPoly = makePolyFromTerms([{ degrees: remDegs, coeff: term.coeff }]);
    for (let i = 0; i < deg; i++) {
      termPoly = mulPolys(termPoly, replacement);
    }
    acc = addPolys(acc, termPoly);
  }
  return acc;
}

/** Extracts linear coefficients `{ coeffs, constant }` if `poly.maxDegree <= 1`. */
function polyToLinear(poly: ExactPoly): { coeffs: Record<string, Rational>; constant: Rational } | null {
  if (poly.maxDegree > 1) return null;
  const coeffs: Record<string, Rational> = {};
  let constant = Rational.ZERO;
  for (const t of poly.terms.values()) {
    if (t.degrees.size === 0) {
      constant = t.coeff;
    } else if (t.degrees.size === 1) {
      const [v] = t.degrees.keys();
      coeffs[v!] = t.coeff;
    } else {
      return null;
    }
  }
  return { coeffs, constant };
}

// ─────────────────────────────────────────────────────────────────────
// HC4 ExprNode Conversion & Safe Float64 Interval Mapping
// ─────────────────────────────────────────────────────────────────────

function rationalToSafeLoFloat(r: Rational): number {
  const f = r.toNumber();
  if (!Number.isFinite(f)) return -Infinity;
  try {
    const back = Rational.fromNumber(f);
    if (back.cmp(r) > 0) {
      return f - Math.max(1e-12, Math.abs(f) * 1e-12);
    }
  } catch {
    return -Infinity;
  }
  return f;
}

function rationalToSafeHiFloat(r: Rational): number {
  const f = r.toNumber();
  if (!Number.isFinite(f)) return Infinity;
  try {
    const back = Rational.fromNumber(f);
    if (back.cmp(r) < 0) {
      return f + Math.max(1e-12, Math.abs(f) * 1e-12);
    }
  } catch {
    return Infinity;
  }
  return f;
}

function astToHc4ExprNode(node: SysML2ExprAst): ExprNode | null {
  switch (node.kind) {
    case "NumberLiteral": {
      const r = numberLiteralFromAst(node);
      if (!r) return null;
      const n = r.toNumber();
      return Number.isFinite(n) ? { kind: "const", value: n } : null;
    }
    case "BooleanLiteral":
      return { kind: "const", value: node.value ? 1 : 0 };
    case "Identifier":
      return node.name.includes("::") ? null : { kind: "var", name: node.name };
    case "UnaryExpr": {
      const c = astToHc4ExprNode(node.operand);
      if (!c) return null;
      if (node.op === "+") return c;
      if (node.op === "-") return { kind: "neg", child: c };
      return null;
    }
    case "BinaryExpr": {
      const l = astToHc4ExprNode(node.left);
      const r = astToHc4ExprNode(node.right);
      if (!l || !r) return null;
      if (node.op === "+") return { kind: "add", left: l, right: r };
      if (node.op === "-") return { kind: "sub", left: l, right: r };
      if (node.op === "*") return { kind: "mul", left: l, right: r };
      if (node.op === "/") return { kind: "div", left: l, right: r };
      if (node.op === "^") {
        if (r.kind === "const" && r.value === 2) return { kind: "sqr", child: l };
        return { kind: "pow", left: l, right: r };
      }
      return null;
    }
    case "CallExpr": {
      const fn = node.callee.toLowerCase();
      if (fn === "abs" && node.args.length === 1) {
        const a0 = astToHc4ExprNode(node.args[0]!);
        return a0 ? { kind: "call", fn: "abs", args: [a0] } : null;
      }
      if (fn === "sqrt" && node.args.length === 1) {
        const a0 = astToHc4ExprNode(node.args[0]!);
        return a0 ? { kind: "sqrt", child: a0 } : null;
      }
      return null;
    }
    default:
      return null;
  }
}

function applyHc4Contraction(atoms: readonly CompiledAtom[], box: Map<string, VarDomain>): boolean {
  const hc4Box = new Map<string, Interval>();
  for (const [name, dom] of box) {
    const lo = dom.lo !== null ? rationalToSafeLoFloat(dom.lo) : -Infinity;
    const hi = dom.hi !== null ? rationalToSafeHiFloat(dom.hi) : Infinity;
    hc4Box.set(name, new Interval(lo, hi));
  }

  for (const ca of atoms) {
    if (!ca.hc4) continue;
    // Only invoke Float64 HC4 contractor when all variables in this atom have finite bounds
    // and forward interval evaluation is finite (avoids IEEE-754 `0 * Infinity = NaN` false UNSAT).
    let allFinite = true;
    for (const v of ca.vars) {
      const iv = hc4Box.get(v);
      if (!iv || !Number.isFinite(iv.lo) || !Number.isFinite(iv.hi)) {
        allFinite = false;
        break;
      }
    }
    if (!allFinite) continue;
    const fwd = Hc4Contractor.evalInterval(ca.hc4, hc4Box);
    if (!Number.isFinite(fwd.lo) || !Number.isFinite(fwd.hi)) continue;

    const rel: NonlinearConstraint["rel"] = ca.atom.op;
    const ok = Hc4Contractor.revise({ expr: ca.hc4, rel, rhs: 0 }, hc4Box);
    if (!ok) return false;
  }

  for (const [name, iv] of hc4Box) {
    const cur = box.get(name);
    if (!cur) continue;
    if (Number.isNaN(iv.lo) || Number.isNaN(iv.hi) || iv.lo > iv.hi) return false;
    let newLo: Rational | null = null;
    let newHi: Rational | null = null;
    if (Number.isFinite(iv.lo) && Math.abs(iv.lo) <= Number.MAX_SAFE_INTEGER) {
      newLo = cur.isInteger ? new Rational(BigInt(Math.ceil(iv.lo)), 1n, true) : Rational.fromNumber(iv.lo);
    }
    if (Number.isFinite(iv.hi) && Math.abs(iv.hi) <= Number.MAX_SAFE_INTEGER) {
      newHi = cur.isInteger ? new Rational(BigInt(Math.floor(iv.hi)), 1n, true) : Rational.fromNumber(iv.hi);
    }
    if (!tightenBoxBound(box, name, newLo, newHi, false, false)) return false;
  }
  return true;
}

// ─────────────────────────────────────────────────────────────────────
// Exact Rational Interval Arithmetic on Polynomials
// ─────────────────────────────────────────────────────────────────────

function ratIntervalAdd(a: RatInterval, b: RatInterval): RatInterval {
  const lo = a.lo !== null && b.lo !== null ? a.lo.add(b.lo) : null;
  const hi = a.hi !== null && b.hi !== null ? a.hi.add(b.hi) : null;
  return { lo, hi, loOpen: a.loOpen || b.loOpen, hiOpen: a.hiOpen || b.hiOpen };
}

function ratIntervalMul(a: RatInterval, b: RatInterval): RatInterval {
  if (a.lo && a.hi && a.lo.isZero() && a.hi.isZero() && !a.loOpen && !a.hiOpen) {
    return { lo: Rational.ZERO, hi: Rational.ZERO, loOpen: false, hiOpen: false };
  }
  if (b.lo && b.hi && b.lo.isZero() && b.hi.isZero() && !b.loOpen && !b.hiOpen) {
    return { lo: Rational.ZERO, hi: Rational.ZERO, loOpen: false, hiOpen: false };
  }
  if (a.lo !== null && a.hi !== null && b.lo !== null && b.hi !== null) {
    const products = [
      { v: a.lo.mul(b.lo), o: a.loOpen || b.loOpen },
      { v: a.lo.mul(b.hi), o: a.loOpen || b.hiOpen },
      { v: a.hi.mul(b.lo), o: a.hiOpen || b.loOpen },
      { v: a.hi.mul(b.hi), o: a.hiOpen || b.hiOpen },
    ];
    let minP = products[0]!;
    let maxP = products[0]!;
    for (let i = 1; i < products.length; i++) {
      const p = products[i]!;
      const cMin = p.v.cmp(minP.v);
      if (cMin < 0 || (cMin === 0 && !p.o && minP.o)) minP = p;
      const cMax = p.v.cmp(maxP.v);
      if (cMax > 0 || (cMax === 0 && !p.o && maxP.o)) maxP = p;
    }
    return { lo: minP.v, hi: maxP.v, loOpen: minP.o, hiOpen: maxP.o };
  }
  // Handle semi-infinite sign combinations cleanly when one interval is strictly non-negative/non-positive
  const aNonNeg = a.lo !== null && !a.lo.isNegative();
  const aNonPos = a.hi !== null && !a.hi.isPositive();
  const bNonNeg = b.lo !== null && !b.lo.isNegative();
  const bNonPos = b.hi !== null && !b.hi.isPositive();
  if (aNonNeg && bNonNeg) {
    return {
      lo: a.lo !== null && b.lo !== null ? a.lo.mul(b.lo) : Rational.ZERO,
      hi: a.hi !== null && b.hi !== null ? a.hi.mul(b.hi) : null,
      loOpen: a.loOpen || b.loOpen,
      hiOpen: a.hiOpen || b.hiOpen,
    };
  }
  if (aNonPos && bNonPos) {
    return {
      lo: a.hi !== null && b.hi !== null ? a.hi.mul(b.hi) : Rational.ZERO,
      hi: a.lo !== null && b.lo !== null ? a.lo.mul(b.lo) : null,
      loOpen: a.hiOpen || b.hiOpen,
      hiOpen: a.loOpen || b.loOpen,
    };
  }
  if (aNonNeg && bNonPos) {
    return {
      lo: a.hi !== null && b.lo !== null ? a.hi.mul(b.lo) : null,
      hi: a.lo !== null && b.hi !== null ? a.lo.mul(b.hi) : Rational.ZERO,
      loOpen: a.hiOpen || b.loOpen,
      hiOpen: a.loOpen || b.hiOpen,
    };
  }
  if (aNonPos && bNonNeg) {
    return {
      lo: a.lo !== null && b.hi !== null ? a.lo.mul(b.hi) : null,
      hi: a.hi !== null && b.lo !== null ? a.hi.mul(b.lo) : Rational.ZERO,
      loOpen: a.loOpen || b.hiOpen,
      hiOpen: a.hiOpen || b.loOpen,
    };
  }
  return { lo: null, hi: null, loOpen: false, hiOpen: false };
}

function ratIntervalPow(dom: VarDomain, deg: number): RatInterval {
  if (deg === 0) return { lo: Rational.ONE, hi: Rational.ONE, loOpen: false, hiOpen: false };
  if (deg === 1) return { lo: dom.lo, hi: dom.hi, loOpen: dom.loOpen, hiOpen: dom.hiOpen };
  if (deg % 2 === 0) {
    if (dom.lo !== null && !dom.lo.isNegative()) {
      return {
        lo: dom.lo.pow(deg),
        hi: dom.hi !== null ? dom.hi.pow(deg) : null,
        loOpen: dom.loOpen,
        hiOpen: dom.hiOpen,
      };
    }
    if (dom.hi !== null && !dom.hi.isPositive()) {
      return {
        lo: dom.hi.pow(deg),
        hi: dom.lo !== null ? dom.lo.pow(deg) : null,
        loOpen: dom.hiOpen,
        hiOpen: dom.loOpen,
      };
    }
    let hi: Rational | null = null;
    let hiOpen = false;
    if (dom.lo !== null && dom.hi !== null) {
      const pLo = dom.lo.pow(deg);
      const pHi = dom.hi.pow(deg);
      const c = pLo.cmp(pHi);
      if (c > 0) {
        hi = pLo;
        hiOpen = dom.loOpen;
      } else if (c < 0) {
        hi = pHi;
        hiOpen = dom.hiOpen;
      } else {
        hi = pLo;
        hiOpen = dom.loOpen && dom.hiOpen;
      }
    }
    return { lo: Rational.ZERO, hi, loOpen: false, hiOpen };
  }
  return {
    lo: dom.lo !== null ? dom.lo.pow(deg) : null,
    hi: dom.hi !== null ? dom.hi.pow(deg) : null,
    loOpen: dom.loOpen,
    hiOpen: dom.hiOpen,
  };
}

function evalPolyExactInterval(poly: ExactPoly, box: ReadonlyMap<string, VarDomain>): RatInterval {
  let acc: RatInterval = { lo: Rational.ZERO, hi: Rational.ZERO, loOpen: false, hiOpen: false };
  for (const term of poly.terms.values()) {
    let tIv: RatInterval = { lo: term.coeff, hi: term.coeff, loOpen: false, hiOpen: false };
    for (const [v, d] of term.degrees) {
      const dom = box.get(v);
      if (!dom) {
        tIv = { lo: null, hi: null, loOpen: false, hiOpen: false };
        break;
      }
      tIv = ratIntervalMul(tIv, ratIntervalPow(dom, d));
    }
    acc = ratIntervalAdd(acc, tIv);
  }
  return acc;
}

function checkPolyIntervalConsistent(iv: RatInterval, op: ComparisonOp): boolean {
  if (op === "==") {
    if (iv.lo !== null && (iv.lo.isPositive() || (iv.lo.isZero() && iv.loOpen))) return false;
    if (iv.hi !== null && (iv.hi.isNegative() || (iv.hi.isZero() && iv.hiOpen))) return false;
    return true;
  }
  if (op === "!=") {
    if (iv.lo !== null && iv.hi !== null && iv.lo.isZero() && iv.hi.isZero()) return false;
    return true;
  }
  if (op === "<=") {
    if (iv.lo !== null && (iv.lo.isPositive() || (iv.lo.isZero() && iv.loOpen))) return false;
    return true;
  }
  if (op === "<") {
    if (iv.lo !== null && !iv.lo.isNegative()) return false;
    return true;
  }
  if (op === ">=") {
    if (iv.hi !== null && (iv.hi.isNegative() || (iv.hi.isZero() && iv.hiOpen))) return false;
    return true;
  }
  // op === ">"
  if (iv.hi !== null && !iv.hi.isPositive()) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────────────
// Algebraic, Univariate, Modular, & Factoring Reasoning
// ─────────────────────────────────────────────────────────────────────

/** Clears rational denominators of an integer-variable polynomial to integer coefficients. */
function clearPolyDenominators(poly: ExactPoly): { coeffs: Map<string, bigint>; poly: ExactPoly } | null {
  if (poly.terms.size === 0) return { coeffs: new Map(), poly };
  let denLcm = 1n;
  for (const t of poly.terms.values()) {
    denLcm = lcmBigInt(denLcm, t.coeff.den);
    if (denLcm > 10n ** 18n) return null;
  }
  const lcmRat = new Rational(denLcm, 1n, true);
  const coeffs = new Map<string, bigint>();
  let coeffGcd = 0n;
  for (const [k, t] of poly.terms) {
    const intVal = t.coeff.mul(lcmRat).num;
    coeffs.set(k, intVal);
    coeffGcd = coeffGcd === 0n ? absBigInt(intVal) : gcdBigInt(coeffGcd, intVal);
  }
  if (coeffGcd > 1n) {
    for (const [k, v] of coeffs) coeffs.set(k, v / coeffGcd);
  }
  return { coeffs, poly };
}

/** Checks small-modulus congruence impossibility for an integer polynomial equality `P == 0`. */
function checkModularImpossibility(poly: ExactPoly, box: ReadonlyMap<string, VarDomain>): string | null {
  if (poly.vars.size === 0 || poly.vars.size > 5) return null;
  for (const v of poly.vars) {
    if (!box.get(v)?.isInteger) return null;
  }
  const cleared = clearPolyDenominators(poly);
  if (!cleared) return null;

  const varList = Array.from(poly.vars);
  const terms: Array<{ vars: Array<{ idx: number; deg: number }>; coeff: bigint }> = [];
  let constTerm = 0n;
  for (const [k, c] of cleared.coeffs) {
    if (k === "") {
      constTerm = c;
      continue;
    }
    const t = poly.terms.get(k)!;
    const vs: Array<{ idx: number; deg: number }> = [];
    for (const [vn, deg] of t.degrees) {
      vs.push({ idx: varList.indexOf(vn), deg });
    }
    terms.push({ vars: vs, coeff: c });
  }

  // Linear GCD check: `sum(a_i * x_i) + c == 0` -> `gcd(a_i) | c`
  if (poly.maxDegree === 1) {
    let g = 0n;
    for (const t of terms) {
      g = g === 0n ? absBigInt(t.coeff) : gcdBigInt(g, t.coeff);
    }
    if (g > 1n && absBigInt(constTerm) % g !== 0n) {
      return `Linear integer Diophantine GCD impossibility (gcd=${g} does not divide ${constTerm})`;
    }
  }

  const moduli = [2n, 3n, 4n, 5n, 8n];
  for (const m of moduli) {
    const k = varList.length;
    const totalTuples = Number(m) ** k;
    if (totalTuples > 256) continue;

    // Build per-variable allowed residues modulo m
    const allowedPerVar: bigint[][] = [];
    for (const v of varList) {
      const dom = box.get(v)!;
      if (dom.lo !== null && dom.hi !== null && dom.lo.equals(dom.hi)) {
        const res = ((dom.lo.num % m) + m) % m;
        allowedPerVar.push([res]);
      } else {
        const all: bigint[] = [];
        for (let r = 0n; r < m; r++) all.push(r);
        allowedPerVar.push(all);
      }
    }

    let comboCount = 1;
    for (const a of allowedPerVar) comboCount *= a.length;
    if (comboCount > 256) continue;

    let anyZero = false;
    const assignment = new Array<bigint>(k).fill(0n);
    const search = (pos: number): void => {
      if (anyZero) return;
      if (pos === k) {
        let sum = ((constTerm % m) + m) % m;
        for (const t of terms) {
          let prod = ((t.coeff % m) + m) % m;
          for (const vd of t.vars) {
            const base = assignment[vd.idx]!;
            let p = 1n;
            for (let e = 0; e < vd.deg; e++) p = (p * base) % m;
            prod = (prod * p) % m;
          }
          sum = (sum + prod) % m;
        }
        if (sum === 0n) anyZero = true;
        return;
      }
      for (const r of allowedPerVar[pos]!) {
        assignment[pos] = r;
        search(pos + 1);
        if (anyZero) return;
      }
    };
    search(0);
    if (!anyZero) {
      return `Modular arithmetic impossibility modulo ${m}`;
    }
  }
  return null;
}

/** Checks sum-of-even-powers positivity/negativity and derives finite bounds from `sum(c_i * x_i^{2k}) == C`. */
function analyzeEvenPowerSum(
  poly: ExactPoly,
  op: ComparisonOp,
  box: Map<string, VarDomain>,
): { satPossible: boolean; reason?: string } {
  let constTerm = Rational.ZERO;
  const evenTerms: Array<{ varName: string; deg: number; coeff: Rational }> = [];
  for (const t of poly.terms.values()) {
    if (t.degrees.size === 0) {
      constTerm = t.coeff;
      continue;
    }
    if (t.degrees.size !== 1) return { satPossible: true };
    const firstEntry = t.degrees.entries().next();
    if (firstEntry.done) continue;
    const [varName, deg] = firstEntry.value;
    if (deg % 2 !== 0) return { satPossible: true };
    evenTerms.push({ varName, deg, coeff: t.coeff });
  }
  if (evenTerms.length === 0) return { satPossible: true };

  const allPos = evenTerms.every((e) => e.coeff.isPositive());
  const allNeg = evenTerms.every((e) => e.coeff.isNegative());
  if (!allPos && !allNeg) return { satPossible: true };

  // Normalize so all even-power coefficients are positive: `sum(c_i * x_i^{2k}) + constVal op 0`
  const normConst = allPos ? constTerm : constTerm.neg();
  const normOp: ComparisonOp = allPos ? op : flipComparisonOpKeepEq(op);

  if (normConst.isPositive() && (normOp === "==" || normOp === "<=" || normOp === "<")) {
    return { satPossible: false, reason: "Strictly positive sum of even powers cannot be <= 0" };
  }
  if (!normConst.isNegative() && normOp === "<") {
    return { satPossible: false, reason: "Non-negative sum of even powers cannot be < 0" };
  }

  // If `sum(c_i * x_i^{2k}) <= -normConst` (or `== -normConst`, `< -normConst`), each term is bounded by `-normConst`
  if ((normOp === "==" || normOp === "<=" || normOp === "<") && !normConst.isPositive()) {
    const rhs = normConst.neg();
    for (const et of evenTerms) {
      const cPos = et.coeff.abs();
      const maxPow = rhs.div(cPos); // >= 0
      const boundF = Math.pow(maxPow.toNumber(), 1 / et.deg);
      if (Number.isFinite(boundF)) {
        const bInt = BigInt(Math.ceil(boundF)) + 1n;
        const bRat = new Rational(bInt, 1n, true);
        if (!tightenBoxBound(box, et.varName, bRat.neg(), bRat, false, false)) {
          return { satPossible: false, reason: "Even-power bound tightened variable domain to empty" };
        }
      }
    }
  }
  return { satPossible: true };
}

function flipComparisonOpKeepEq(op: ComparisonOp): ComparisonOp {
  if (op === "<=") return ">=";
  if (op === "<") return ">";
  if (op === ">=") return "<=";
  if (op === ">") return "<";
  return op;
}

interface UnivariateResult {
  satPossible: boolean;
  candidates?: Rational[] | undefined;
  reason?: string | undefined;
}

/**
 * Exact univariate polynomial analysis for `P(x) op 0`:
 * - Exact quadratic discriminant & rational square check
 * - Exact k-th root check for `a*x^k + c == 0`
 * - Cauchy root bound + Rational Root Theorem for higher degrees
 */
function analyzeUnivariatePoly(poly: ExactPoly, op: ComparisonOp, box: Map<string, VarDomain>): UnivariateResult {
  if (poly.vars.size !== 1) return { satPossible: true };
  const [varName] = Array.from(poly.vars);
  const dom = box.get(varName!);
  if (!dom) return { satPossible: true };

  // Extract dense rational coefficients c[0..deg]
  const deg = poly.maxDegree;
  const c: Rational[] = Array.from({ length: deg + 1 }, () => Rational.ZERO);
  for (const t of poly.terms.values()) {
    const d = t.degrees.get(varName!) ?? 0;
    c[d] = c[d]!.add(t.coeff);
  }
  const lead = c[deg]!;
  if (lead.isZero()) return { satPossible: true };

  const inDomain = (r: Rational): boolean => {
    if (dom.isInteger && !r.isInteger()) return false;
    if (dom.lo !== null) {
      const cmp = r.cmp(dom.lo);
      if (cmp < 0 || (cmp === 0 && dom.loOpen)) return false;
    }
    if (dom.hi !== null) {
      const cmp = r.cmp(dom.hi);
      if (cmp > 0 || (cmp === 0 && dom.hiOpen)) return false;
    }
    return true;
  };

  // Quadratic case (degree 2): `a*x^2 + b*x + c0 op 0`
  if (deg === 2) {
    const a = c[2]!;
    const b = c[1]!;
    const c0 = c[0]!;
    const disc = b.mul(b).sub(new Rational(4n, 1n, true).mul(a).mul(c0));

    if (op === "==") {
      if (disc.isNegative()) {
        return { satPossible: false, reason: `Negative quadratic discriminant (${disc.toString()})` };
      }
      const sqrtD = exactSqrtRational(disc);
      if (sqrtD !== null) {
        const twoA = TWO.mul(a);
        const r1 = b.neg().sub(sqrtD).div(twoA);
        const r2 = b.neg().add(sqrtD).div(twoA);
        const valid = [r1, r2].filter(inDomain);
        if (valid.length === 0) {
          return { satPossible: false, reason: `Quadratic roots for '${varName}' fall outside variable domain` };
        }
        const loR = valid.length === 1 ? valid[0]! : ratMin(valid[0]!, valid[1]!);
        const hiR = valid.length === 1 ? valid[0]! : ratMax(valid[0]!, valid[1]!);
        if (!tightenBoxBound(box, varName!, loR, hiR, false, false)) {
          return { satPossible: false, reason: "Quadratic root outside domain" };
        }
        return { satPossible: true, candidates: valid };
      }
      if (dom.isInteger) {
        return {
          satPossible: false,
          reason: `Quadratic integer equation for '${varName}' has irrational discriminant ${disc.toString()}`,
        };
      }
    } else {
      // Inequality on quadratic with no real roots (disc < 0) or double root (disc == 0)
      if (disc.isNegative()) {
        const signPos = a.isPositive();
        if (signPos && (op === "<=" || op === "<")) {
          return { satPossible: false, reason: "Positive-definite quadratic cannot be <= 0" };
        }
        if (!signPos && (op === ">=" || op === ">")) {
          return { satPossible: false, reason: "Negative-definite quadratic cannot be >= 0" };
        }
      } else if (disc.isZero()) {
        if (a.isPositive() && op === "<") {
          return { satPossible: false, reason: "Non-negative quadratic cannot be < 0" };
        }
        if (a.isNegative() && op === ">") {
          return { satPossible: false, reason: "Non-positive quadratic cannot be > 0" };
        }
      }
    }
  }

  // Pure power equality: `a * x^deg + c0 == 0` (`deg >= 2`)
  if (op === "==") {
    let onlyLeadAndConst = true;
    for (let i = 1; i < deg; i++) {
      if (!c[i]!.isZero()) {
        onlyLeadAndConst = false;
        break;
      }
    }
    if (onlyLeadAndConst) {
      const rhs = c[0]!.neg().div(lead); // x^deg == rhs
      if (deg % 2 === 0 && rhs.isNegative()) {
        return {
          satPossible: false,
          reason: `Even power '${varName}^${deg} == ${rhs.toString()}' has no real solution`,
        };
      }
      if (dom.isInteger) {
        if (!rhs.isInteger()) {
          return {
            satPossible: false,
            reason: `Integer power '${varName}^${deg} == ${rhs.toString()}' is non-integer`,
          };
        }
        const rootAbs = exactKthRootBigInt(absBigInt(rhs.num), deg);
        if (rootAbs === null) {
          return { satPossible: false, reason: `Integer '${rhs.num}' is not an exact ${deg}-th power` };
        }
        const candidates: Rational[] = [];
        if (rootAbs === 0n) {
          candidates.push(Rational.ZERO);
        } else if (deg % 2 === 0) {
          candidates.push(new Rational(rootAbs, 1n, true), new Rational(-rootAbs, 1n, true));
        } else {
          candidates.push(new Rational(rhs.num < 0n ? -rootAbs : rootAbs, 1n, true));
        }
        const valid = candidates.filter(inDomain);
        if (valid.length === 0) {
          return { satPossible: false, reason: `Power root for '${varName}' falls outside domain` };
        }
        const loR = valid.length === 1 ? valid[0]! : ratMin(valid[0]!, valid[1]!);
        const hiR = valid.length === 1 ? valid[0]! : ratMax(valid[0]!, valid[1]!);
        tightenBoxBound(box, varName!, loR, hiR, false, false);
        return { satPossible: true, candidates: valid };
      }
    }

    // General equality `P(x) == 0`: Cauchy root bound `|x| <= 1 + max_{i < deg} |c_i / lead|`
    let maxRatio = Rational.ZERO;
    for (let i = 0; i < deg; i++) {
      const ratio = c[i]!.div(lead).abs();
      if (ratio.cmp(maxRatio) > 0) maxRatio = ratio;
    }
    const cauchyBound = new Rational(1n + maxRatio.ceil(), 1n, true);
    if (!tightenBoxBound(box, varName!, cauchyBound.neg(), cauchyBound, false, false)) {
      return {
        satPossible: false,
        reason: `Cauchy root bound [-${cauchyBound}, ${cauchyBound}] empty for '${varName}'`,
      };
    }

    // Integer Rational Root Theorem when constant term is small enough to factor divisors
    if (dom.isInteger) {
      const cleared = clearPolyDenominators(poly);
      if (cleared) {
        const a0 = cleared.coeffs.get("") ?? 0n;
        if (a0 !== 0n && absBigInt(a0) <= 1_000_000n) {
          const divs = enumerateIntegerDivisors(absBigInt(a0));
          const validRoots: Rational[] = [];
          for (const d of divs) {
            for (const cand of [new Rational(d, 1n, true), new Rational(-d, 1n, true)]) {
              if (!inDomain(cand)) continue;
              if (evalUnivariatePoly(c, cand).isZero()) validRoots.push(cand);
            }
          }
          if (validRoots.length === 0) {
            return { satPossible: false, reason: `Univariate integer equation for '${varName}' has no integer roots` };
          }
          return { satPossible: true, candidates: validRoots };
        }
      }
    }
  }

  return { satPossible: true };
}

function evalUnivariatePoly(coeffs: readonly Rational[], x: Rational): Rational {
  let acc = Rational.ZERO;
  for (let i = coeffs.length - 1; i >= 0; i--) {
    acc = acc.mul(x).add(coeffs[i]!);
  }
  return acc;
}

/** Enumerates all positive divisors of `n > 0n` (sorted ascending). */
function enumerateIntegerDivisors(n: bigint): bigint[] {
  if (n <= 0n) return [];
  const small: bigint[] = [];
  const large: bigint[] = [];
  const limit = floorSqrtBigInt(n);
  for (let d = 1n; d <= limit; d++) {
    if (n % d === 0n) {
      small.push(d);
      const q = n / d;
      if (q !== d) large.push(q);
    }
  }
  large.reverse();
  return [...small, ...large];
}

/**
 * Checks integer product equations of the form `a * prod(x_i^{e_i}) + c == 0`
 * (e.g. `n1 * n2 == 120`, `x * y == 7`).
 * Tightens domains and returns exact finite branching candidates when `|target|` is tractable.
 */
function analyzeProductEquality(
  poly: ExactPoly,
  box: Map<string, VarDomain>,
): { satPossible: boolean; splitVar?: string; candidates?: Rational[]; reason?: string } {
  if (poly.terms.size === 0 || poly.terms.size > 2) return { satPossible: true };
  let prodTerm: ExactPolyTerm | null = null;
  let constTerm = Rational.ZERO;
  for (const t of poly.terms.values()) {
    if (t.degrees.size === 0) constTerm = t.coeff;
    else if (!prodTerm) prodTerm = t;
    else return { satPossible: true };
  }
  if (!prodTerm || prodTerm.degrees.size < 2) return { satPossible: true };
  for (const v of prodTerm.degrees.keys()) {
    if (!box.get(v)?.isInteger) return { satPossible: true };
  }

  const target = constTerm.neg().div(prodTerm.coeff); // prod(x_i^{e_i}) == target
  if (!target.isInteger()) {
    return { satPossible: false, reason: `Integer product cannot equal non-integer '${target.toString()}'` };
  }
  const T = target.num;
  if (T === 0n) {
    // At least one variable must be able to take 0
    const anyCanBeZero = Array.from(prodTerm.degrees.keys()).some((v) => {
      const d = box.get(v)!;
      return (d.lo === null || d.lo.num <= 0n) && (d.hi === null || d.hi.num >= 0n);
    });
    if (!anyCanBeZero) {
      return { satPossible: false, reason: "Product equals 0 but no factor domain contains 0" };
    }
    return { satPossible: true };
  }

  // Non-zero integer product: every variable with exponent e_i must satisfy |x_i|^{e_i} <= |T|
  const absT = absBigInt(T);
  const factors = Array.from(prodTerm.degrees.entries());
  for (const [v, exp] of factors) {
    const dom = box.get(v)!;
    // Upper bound on |x_i| is |T| (or root(|T|))
    const maxMag = exp === 1 ? absT : floorSqrtBigInt(absT);
    const maxRat = new Rational(maxMag, 1n, true);
    if (!tightenBoxBound(box, v, maxRat.neg(), maxRat, false, false)) {
      return { satPossible: false, reason: `Factor '${v}' bounds exclude all divisors of ${T}` };
    }
    // Re-check if exponent > 1 and no divisor matches
    if (dom.lo !== null && dom.hi !== null && dom.lo.equals(dom.hi)) {
      const val = dom.lo.num;
      if (val === 0n) {
        return { satPossible: false, reason: `Factor '${v}' is 0 in non-zero product ${T}` };
      }
      const p = val ** BigInt(exp);
      if (absT % absBigInt(p) !== 0n) {
        return { satPossible: false, reason: `Fixed factor '${v}=${val}' does not divide ${T}` };
      }
    }
  }

  if (absT <= 1_000_000n) {
    const divs = enumerateIntegerDivisors(absT);
    // Pick the first unfixed variable with smallest candidate count
    let bestVar: string | undefined;
    let bestCands: Rational[] | undefined;
    for (const [v, exp] of factors) {
      const dom = box.get(v)!;
      if (dom.lo !== null && dom.hi !== null && dom.lo.equals(dom.hi)) continue;
      const cands: Rational[] = [];
      for (const d of divs) {
        const powD = exp === 1 ? d : d ** BigInt(exp);
        if (absT % powD !== 0n) continue;
        for (const signed of [d, -d]) {
          const r = new Rational(signed, 1n, true);
          if ((dom.lo === null || r.cmp(dom.lo) >= 0) && (dom.hi === null || r.cmp(dom.hi) <= 0)) {
            cands.push(r);
          }
        }
      }
      if (cands.length === 0) {
        return { satPossible: false, reason: `No integer divisor of ${T} fits domain of '${v}'` };
      }
      if (!bestCands || cands.length < bestCands.length) {
        bestVar = v;
        bestCands = cands;
      }
    }
    if (bestVar && bestCands && bestCands.length <= 64) {
      return { satPossible: true, splitVar: bestVar, candidates: bestCands };
    }
  }

  return { satPossible: true };
}

// ─────────────────────────────────────────────────────────────────────
// Linear / MILP Exact Simplex Wrapper
// ─────────────────────────────────────────────────────────────────────

interface ExactSimplexCheckOutcome {
  status: "sat" | "unsat" | "unknown";
  model?: Map<string, Rational> | undefined;
}

function buildAndCheckSimplex(
  box: ReadonlyMap<string, VarDomain>,
  linearAtoms: ReadonlyArray<{ coeffs: Record<string, Rational>; op: ComparisonOp; constant: Rational }>,
  extraConstraints?: ReadonlyArray<{
    coeffs: Record<string, Rational>;
    op: "<=" | "<" | ">=" | ">" | "==";
    rhs: Rational;
  }>,
  maxLiaNodes = 256,
  maxLiaCuts = 24,
): ExactSimplexCheckOutcome {
  const solver = new ExactLraSimplexSolver();
  for (const [name, dom] of box) {
    if (dom.isInteger) solver.markIntegerVar(name);
    solver.assertVarBound(name, dom.lo, dom.hi, dom.loOpen, dom.hiOpen);
  }
  let litId = 1;
  for (const la of linearAtoms) {
    if (la.op === "!=") continue;
    solver.assertConstraint({
      coeffs: la.coeffs,
      op: la.op,
      rhs: la.constant.neg(),
      litId: litId++,
    });
  }
  if (extraConstraints) {
    for (const ec of extraConstraints) {
      solver.assertConstraint({
        coeffs: ec.coeffs,
        op: ec.op,
        rhs: ec.rhs,
        litId: litId++,
      });
    }
  }

  const res = solver.checkSatLia(maxLiaNodes, maxLiaCuts);
  if (!res.isSat) return { status: "unsat" };
  if (!res.model) return { status: "unknown" };

  // Strictly verify integrality in case node budget terminated early
  for (const [name, dom] of box) {
    if (dom.isInteger) {
      const val = res.model.get(name);
      if (!val || !val.isInteger()) return { status: "unknown" };
    }
  }
  return { status: "sat", model: res.model };
}

// ─────────────────────────────────────────────────────────────────────
// Exact Candidate Construction & Verification via SysML2ModelEvaluator
// ─────────────────────────────────────────────────────────────────────

function rationalMapToWitness(
  vals: ReadonlyMap<string, Rational>,
  domains: ReadonlyMap<string, VarDomain>,
): Record<string, SysML2Value> {
  const out: Record<string, SysML2Value> = {};
  for (const [name, r] of vals) {
    const dom = domains.get(name);
    if (dom?.enumMeta && r.isInteger()) {
      const idx = Number(r.num);
      const lit = dom.enumMeta.literals[idx];
      if (lit !== undefined) {
        out[name] = { kind: "enum", typeName: dom.enumMeta.typeName, literal: lit };
        continue;
      }
    }
    if (dom?.isBoolean) {
      out[name] = { kind: "boolean", value: !r.isZero() };
    } else if (dom?.isInteger) {
      out[name] = { kind: "integer", value: r.num };
    } else {
      out[name] = normalizeNumericScalar(r);
    }
  }
  return out;
}

function buildDottedLocalBindings(witness: Readonly<Record<string, SysML2Value>>): Record<string, SysML2Value> {
  const locals: Record<string, SysML2Value> = { ...witness };
  // Also populate nested instance stubs for dotted paths like `car.mass` if evaluated on original MemberExpr AST
  const rootFields = new Map<string, Map<string, SysML2Value>>();
  for (const [k, v] of Object.entries(witness)) {
    if (!k.includes(".")) continue;
    const parts = k.split(".");
    if (parts.length === 2) {
      let fm = rootFields.get(parts[0]!);
      if (!fm) {
        fm = new Map();
        rootFields.set(parts[0]!, fm);
      }
      fm.set(parts[1]!, v);
    }
  }
  for (const [root, fields] of rootFields) {
    if (!(root in locals)) {
      locals[root] = { kind: "instance", typeName: "SymbolicContext", fields };
    }
  }
  return locals;
}

function verifyWitnessWithEvaluator(
  evaluator: SysML2ModelEvaluator,
  normalizedAst: SysML2ExprAst,
  witness: Readonly<Record<string, SysML2Value>>,
  domains: ReadonlyMap<string, VarDomain>,
  scopeSym?: SymbolEntry | null,
): boolean {
  const normalizedWitness: Record<string, SysML2Value> = { ...witness };
  for (const [name, dom] of domains) {
    const v = witness[name];
    if (!v) return false;
    let r: Rational | null = null;
    if (v.kind === "boolean") {
      r = v.value ? Rational.ONE : Rational.ZERO;
    } else if (v.kind === "enum" && dom.enumMeta) {
      const idx = dom.enumMeta.literals.indexOf(v.literal);
      if (idx < 0) return false;
      r = new Rational(BigInt(idx), 1n, true);
      normalizedWitness[name] = { kind: "integer", value: BigInt(idx) };
    } else {
      r = toRational(v);
    }
    if (!r) return false;
    if (dom.isInteger && !r.isInteger()) return false;
    if (dom.isBoolean && !r.isZero() && !r.equals(Rational.ONE)) return false;
    if (dom.lo !== null) {
      const c = r.cmp(dom.lo);
      if (c < 0 || (c === 0 && dom.loOpen)) return false;
    }
    if (dom.hi !== null) {
      const c = r.cmp(dom.hi);
      if (c > 0 || (c === 0 && dom.hiOpen)) return false;
    }
  }

  const stack = scopeSym && !isPackageLike(scopeSym) ? [scopeSym] : [];
  const locals = buildDottedLocalBindings(normalizedWitness);
  const ctx = evaluator.createContext(stack, locals);
  const val = evaluator.evaluateAst(normalizedAst, ctx, scopeSym?.id ?? null);
  return val.kind === "boolean" && val.value === true;
}

function tryNlpHintCandidates(
  oracle: NlpCandidateOracle,
  ast: SysML2ExprAst,
  domains: ReadonlyMap<string, VarDomain>,
  evaluator: SysML2ModelEvaluator,
  scopeSym: SymbolEntry | null | undefined,
  objective?: { expr: string; ast: SysML2ExprAst; direction: "minimize" | "maximize" },
): Record<string, SysML2Value> | null {
  const vars: NlpCandidateVariableInfo[] = Array.from(domains.values()).map((d) => ({
    name: d.name,
    isInteger: d.isInteger,
    lowerBound: d.lo !== null ? d.lo.toNumber() : null,
    upperBound: d.hi !== null ? d.hi.toNumber() : null,
  }));
  let rawHint: Record<string, number | bigint | Rational> | null | undefined;
  try {
    rawHint = oracle({
      ast,
      expression: formatSysML2Expr(ast),
      variables: vars,
      ...(objective ? { objective } : {}),
    });
  } catch {
    return null;
  }
  if (!rawHint) return null;

  // Build base rational assignment + rounded integer candidates (up to 3 fractional integer vars -> 2^3 neighbors)
  const baseMap = new Map<string, Rational>();
  const fractionalIntVars: Array<{ name: string; fl: bigint; ce: bigint }> = [];
  for (const [name, dom] of domains) {
    const raw = rawHint[name];
    if (raw === undefined) return null;
    const r = toRationalExact(raw);
    if (!r) return null;
    if (dom.isInteger && !r.isInteger()) {
      const fl = r.floor();
      const ce = r.ceil();
      const half = new Rational(1n, 2n, true);
      const rounded = r.frac().cmp(half) >= 0 ? ce : fl;
      baseMap.set(name, new Rational(rounded, 1n, true));
      if (fractionalIntVars.length < 3) {
        fractionalIntVars.push({ name, fl, ce });
      }
    } else {
      baseMap.set(name, r);
    }
  }

  const firstWitness = rationalMapToWitness(baseMap, domains);
  if (verifyWitnessWithEvaluator(evaluator, ast, firstWitness, domains, scopeSym)) {
    return firstWitness;
  }

  // Try neighbor floor/ceil combinations if rounding shifted across a boundary
  if (fractionalIntVars.length > 0) {
    const total = 1 << fractionalIntVars.length;
    for (let mask = 0; mask < total; mask++) {
      const alt = new Map(baseMap);
      for (let i = 0; i < fractionalIntVars.length; i++) {
        const fi = fractionalIntVars[i]!;
        const v = (mask & (1 << i)) === 0 ? fi.fl : fi.ce;
        alt.set(fi.name, new Rational(v, 1n, true));
      }
      const altWitness = rationalMapToWitness(alt, domains);
      if (verifyWitnessWithEvaluator(evaluator, ast, altWitness, domains, scopeSym)) {
        return altWitness;
      }
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────
// Branch-and-Bound Core for solveSysmlQfNia
// ─────────────────────────────────────────────────────────────────────

function pickLeafOrMidpoint(box: ReadonlyMap<string, VarDomain>): Map<string, Rational> | null {
  const pts = new Map<string, Rational>();
  for (const [name, dom] of box) {
    if (dom.lo !== null && dom.hi !== null) {
      if (dom.lo.equals(dom.hi)) {
        if (dom.loOpen || dom.hiOpen) return null;
        pts.set(name, dom.lo);
      } else if (dom.isInteger) {
        const mid = dom.lo.add(dom.hi).div(TWO).floor();
        pts.set(name, new Rational(mid, 1n, true));
      } else {
        pts.set(name, dom.lo.add(dom.hi).div(TWO));
      }
    } else if (dom.lo !== null) {
      if (dom.isInteger) {
        pts.set(name, dom.loOpen ? new Rational(dom.lo.num + 1n, 1n, true) : dom.lo);
      } else {
        pts.set(name, dom.loOpen ? dom.lo.add(Rational.ONE) : dom.lo);
      }
    } else if (dom.hi !== null) {
      if (dom.isInteger) {
        pts.set(name, dom.hiOpen ? new Rational(dom.hi.num - 1n, 1n, true) : dom.hi);
      } else {
        pts.set(name, dom.hiOpen ? dom.hi.sub(Rational.ONE) : dom.hi);
      }
    } else {
      pts.set(name, Rational.ZERO);
    }
  }
  return pts;
}

function isPointBox(box: ReadonlyMap<string, VarDomain>): boolean {
  for (const dom of box.values()) {
    if (dom.lo === null || dom.hi === null || !dom.lo.equals(dom.hi)) return false;
  }
  return true;
}

function boxPriorityScore(box: ReadonlyMap<string, VarDomain>): number {
  let unboundedCount = 0;
  let totalLogSpan = 0;
  for (const dom of box.values()) {
    if (dom.lo === null || dom.hi === null) {
      unboundedCount++;
    } else {
      const diff = Math.abs(dom.hi.sub(dom.lo).toNumber());
      if (Number.isFinite(diff) && diff > 0) totalLogSpan += Math.log2(1 + diff);
    }
  }
  return unboundedCount * 1000 + totalLogSpan;
}

function selectBranchVariable(
  box: ReadonlyMap<string, VarDomain>,
): { varName: string; splits: Array<Map<string, VarDomain>>; precisionCapped: boolean } | null {
  const vars = Array.from(box.values());
  // 1. Prefer bounded integer variables with width > 1 (smallest width > 1 first to collapse quickly)
  let bestInt: VarDomain | null = null;
  let bestIntSpan: bigint | null = null;
  for (const d of vars) {
    if (d.isInteger && d.lo !== null && d.hi !== null && d.lo.cmp(d.hi) < 0) {
      const span = d.hi.num - d.lo.num;
      if (bestIntSpan === null || span < bestIntSpan) {
        bestInt = d;
        bestIntSpan = span;
      }
    }
  }
  if (bestInt) {
    const mid = bestInt.lo!.add(bestInt.hi!).div(TWO).floor();
    const left = cloneBox(box);
    const right = cloneBox(box);
    const okL = tightenBoxBound(left, bestInt.name, null, new Rational(mid, 1n, true), false, false);
    const okR = tightenBoxBound(right, bestInt.name, new Rational(mid + 1n, 1n, true), null, false, false);
    const splits: Array<Map<string, VarDomain>> = [];
    if (okL) splits.push(left);
    if (okR) splits.push(right);
    return { varName: bestInt.name, splits, precisionCapped: false };
  }

  // 2. Unbounded or half-bounded integer variables
  for (const d of vars) {
    if (d.isInteger && (d.lo === null || d.hi === null)) {
      const left = cloneBox(box);
      const right = cloneBox(box);
      const splits: Array<Map<string, VarDomain>> = [];
      if (d.lo === null && d.hi === null) {
        if (tightenBoxBound(left, d.name, Rational.ZERO, null)) splits.push(left);
        if (tightenBoxBound(right, d.name, null, Rational.NEG_ONE)) splits.push(right);
      } else if (d.lo !== null) {
        const pivot = d.lo.num + 16n;
        if (tightenBoxBound(left, d.name, null, new Rational(pivot, 1n, true))) splits.push(left);
        if (tightenBoxBound(right, d.name, new Rational(pivot + 1n, 1n, true), null)) splits.push(right);
      } else {
        const pivot = d.hi!.num - 16n;
        if (tightenBoxBound(left, d.name, new Rational(pivot, 1n, true), null)) splits.push(left);
        if (tightenBoxBound(right, d.name, null, new Rational(pivot - 1n, 1n, true))) splits.push(right);
      }
      return { varName: d.name, splits, precisionCapped: false };
    }
  }

  // 3. Real variables: widest bounded interval first, then unbounded
  const realMinWidth = new Rational(1n, 1_000_000n, true);
  let bestReal: VarDomain | null = null;
  let bestRealWidth: Rational | null = null;
  for (const d of vars) {
    if (!d.isInteger && d.lo !== null && d.hi !== null) {
      const w = d.hi.sub(d.lo);
      if (w.cmp(realMinWidth) > 0 && (bestRealWidth === null || w.cmp(bestRealWidth) > 0)) {
        bestReal = d;
        bestRealWidth = w;
      }
    }
  }
  if (bestReal) {
    const mid = bestReal.lo!.add(bestReal.hi!).div(TWO);
    const left = cloneBox(box);
    const right = cloneBox(box);
    const okL = tightenBoxBound(left, bestReal.name, null, mid, false, false);
    const okR = tightenBoxBound(right, bestReal.name, mid, null, false, false);
    const splits: Array<Map<string, VarDomain>> = [];
    if (okL) splits.push(left);
    if (okR) splits.push(right);
    return { varName: bestReal.name, splits, precisionCapped: false };
  }

  for (const d of vars) {
    if (!d.isInteger && (d.lo === null || d.hi === null)) {
      const left = cloneBox(box);
      const right = cloneBox(box);
      const splits: Array<Map<string, VarDomain>> = [];
      if (d.lo === null && d.hi === null) {
        if (tightenBoxBound(left, d.name, Rational.ZERO, null)) splits.push(left);
        if (tightenBoxBound(right, d.name, null, Rational.ZERO)) splits.push(right);
      } else if (d.lo !== null) {
        const pivot = d.lo.add(new Rational(16n, 1n, true));
        if (tightenBoxBound(left, d.name, null, pivot)) splits.push(left);
        if (tightenBoxBound(right, d.name, pivot, null)) splits.push(right);
      } else {
        const pivot = d.hi!.sub(new Rational(16n, 1n, true));
        if (tightenBoxBound(left, d.name, pivot, null)) splits.push(left);
        if (tightenBoxBound(right, d.name, null, pivot)) splits.push(right);
      }
      return { varName: d.name, splits, precisionCapped: false };
    }
  }

  // Only tiny real intervals remain (< 1e-6 width)
  return { varName: "", splits: [], precisionCapped: true };
}

function solveDnfBranch(
  atoms: readonly DnfAtom[],
  evaluator: SysML2ModelEvaluator,
  normalizedAst: SysML2ExprAst,
  scopeSym: SymbolEntry | null | undefined,
  narrowedRanges: ReadonlyMap<string, PropagatedDomain> | null | undefined,
  unitScales: ReadonlyMap<string, { scale: Rational; display: string }>,
  options: QfNiaSolveOptions,
  nodeBudget: { remaining: number; explored: number },
):
  | { status: "satisfiable"; witness: Record<string, SysML2Value> }
  | { status: "unsatisfiable"; reason: string }
  | { status: "unknown"; reason: string } {
  const varNames = new Set<string>();
  const compiledAtoms: CompiledAtom[] = [];
  const linearAtoms: Array<{ coeffs: Record<string, Rational>; op: ComparisonOp; constant: Rational }> = [];

  for (const atom of atoms) {
    const poly = astToExactPoly(atom.diffAst);
    const hc4 = astToHc4ExprNode(atom.diffAst);
    const vs = collectVariablesFromAst(atom.diffAst);
    for (const v of vs) varNames.add(v);

    if (vs.size === 0) {
      // Constant comparison
      if (poly) {
        const c = polyConstantTerm(poly);
        const sat =
          (atom.op === "==" && c.isZero()) ||
          (atom.op === "!=" && !c.isZero()) ||
          (atom.op === "<=" && !c.isPositive()) ||
          (atom.op === "<" && c.isNegative()) ||
          (atom.op === ">=" && !c.isNegative()) ||
          (atom.op === ">" && c.isPositive());
        if (!sat) {
          return { status: "unsatisfiable", reason: `Constant constraint '${atom.expression}' is false` };
        }
        continue;
      }
    }

    if (poly && poly.maxDegree <= 1) {
      const lin = polyToLinear(poly);
      if (lin) linearAtoms.push({ coeffs: lin.coeffs, op: atom.op, constant: lin.constant });
    }
    compiledAtoms.push({ atom, poly, hc4, vars: vs });
  }

  // Initialize variable domains
  const initialBox = new Map<string, VarDomain>();
  for (const v of varNames) {
    const dom = inferVarDomainFromDb(
      v,
      evaluator,
      scopeSym,
      narrowedRanges,
      options.varTypes,
      Boolean(options.defaultInteger),
      unitScales.get(v),
    );
    if (!dom) {
      return { status: "unsatisfiable", reason: `Empty initial domain for '${v}'` };
    }
    initialBox.set(v, dom);
  }

  // Trivial true branch (no constraints left after constant elimination)
  if (compiledAtoms.length === 0) {
    const pts = pickLeafOrMidpoint(initialBox);
    if (pts) {
      const w = rationalMapToWitness(pts, initialBox);
      if (verifyWitnessWithEvaluator(evaluator, normalizedAst, w, initialBox, scopeSym)) {
        return { status: "satisfiable", witness: w };
      }
    }
  }

  // 1. Optional NLP/MINLP candidate hint first
  if (options.nlpCandidateHint) {
    const hintWitness = tryNlpHintCandidates(options.nlpCandidateHint, normalizedAst, initialBox, evaluator, scopeSym);
    if (hintWitness) {
      return { status: "satisfiable", witness: hintWitness };
    }
  }

  // 2. Linear-equality substitution pass (derives univariate polynomials e.g. n1 + n2 == 22 -> n2 = 22 - n1)
  const derivedPolys: Array<{ poly: ExactPoly; op: ComparisonOp }> = [];
  const affineSubstitutions = new Map<string, ExactPoly>();
  for (const la of linearAtoms) {
    if (la.op !== "==") continue;
    const entries = Object.entries(la.coeffs);
    if (entries.length >= 2 && entries.length <= 4) {
      const [pivotVar, pivotCoeff] = entries[0]!;
      const pivotDom = initialBox.get(pivotVar);
      if (pivotDom && !affineSubstitutions.has(pivotVar)) {
        const rhsTerms: ExactPolyTerm[] = [{ degrees: new Map(), coeff: la.constant.neg().div(pivotCoeff) }];
        for (let i = 1; i < entries.length; i++) {
          const [ov, oc] = entries[i]!;
          rhsTerms.push({ degrees: new Map([[ov, 1]]), coeff: oc.neg().div(pivotCoeff) });
        }
        const rep = makePolyFromTerms(rhsTerms);
        if (!rep.vars.has(pivotVar)) {
          affineSubstitutions.set(pivotVar, rep);
        }
      }
    }
  }
  if (affineSubstitutions.size > 0) {
    for (const ca of compiledAtoms) {
      if (!ca.poly || ca.poly.maxDegree < 2) continue;
      let curPoly = ca.poly;
      for (const [v, rep] of affineSubstitutions) {
        if (curPoly.vars.has(v)) {
          curPoly = substituteVarInPoly(curPoly, v, rep);
        }
      }
      if (curPoly !== ca.poly && curPoly.vars.size <= 1) {
        derivedPolys.push({ poly: curPoly, op: ca.atom.op });
      }
    }
  }

  // 3. Static algebraic, modular, even-power, and linear simplex checks
  const hasNonlinear = compiledAtoms.some((c) => !c.poly || c.poly.maxDegree > 1 || c.atom.op === "!=");
  const baseSimplex = buildAndCheckSimplex(initialBox, linearAtoms);
  if (baseSimplex.status === "unsat") {
    return { status: "unsatisfiable", reason: "Linear MILP sub-constraints are unsatisfiable" };
  }
  if (baseSimplex.status === "sat" && baseSimplex.model) {
    const w = rationalMapToWitness(baseSimplex.model, initialBox);
    if (verifyWitnessWithEvaluator(evaluator, normalizedAst, w, initialBox, scopeSym)) {
      return { status: "satisfiable", witness: w };
    }
    if (!hasNonlinear) {
      return { status: "unknown", reason: "Linear model did not pass exact evaluator check" };
    }
  }

  for (const ca of compiledAtoms) {
    if (!ca.poly) continue;
    if (ca.atom.op === "==") {
      const modReason = checkModularImpossibility(ca.poly, initialBox);
      if (modReason) return { status: "unsatisfiable", reason: modReason };
    }
    const evenCheck = analyzeEvenPowerSum(ca.poly, ca.atom.op, initialBox);
    if (!evenCheck.satPossible) {
      return { status: "unsatisfiable", reason: evenCheck.reason ?? "Even-power impossibility" };
    }
    if (ca.poly.vars.size === 1) {
      const uni = analyzeUnivariatePoly(ca.poly, ca.atom.op, initialBox);
      if (!uni.satPossible) {
        return { status: "unsatisfiable", reason: uni.reason ?? "Univariate impossibility" };
      }
    }
  }
  for (const dp of derivedPolys) {
    if (dp.op === "==") {
      const modReason = checkModularImpossibility(dp.poly, initialBox);
      if (modReason) return { status: "unsatisfiable", reason: modReason };
    }
    const evenCheck = analyzeEvenPowerSum(dp.poly, dp.op, initialBox);
    if (!evenCheck.satPossible) {
      return { status: "unsatisfiable", reason: evenCheck.reason ?? "Derived even-power impossibility" };
    }
    if (dp.poly.vars.size === 1) {
      const uni = analyzeUnivariatePoly(dp.poly, dp.op, initialBox);
      if (!uni.satPossible) {
        return { status: "unsatisfiable", reason: uni.reason ?? "Derived univariate impossibility" };
      }
      if (uni.candidates && uni.candidates.length > 0 && dp.poly.vars.size === 1) {
        const [v] = Array.from(dp.poly.vars);
        for (const cand of uni.candidates) {
          const candBox = cloneBox(initialBox);
          if (!tightenBoxBound(candBox, v!, cand, cand)) continue;
          const linRes = buildAndCheckSimplex(candBox, linearAtoms);
          if (linRes.status === "sat" && linRes.model) {
            const w = rationalMapToWitness(linRes.model, candBox);
            if (verifyWitnessWithEvaluator(evaluator, normalizedAst, w, candBox, scopeSym)) {
              return { status: "satisfiable", witness: w };
            }
          }
        }
      }
    }
  }

  // 4. Spatial & Integer Branch-and-Bound Queue (best-first by boundedness & span)
  const queue: Array<{ box: Map<string, VarDomain>; score: number }> = [
    { box: initialBox, score: boxPriorityScore(initialBox) },
  ];
  let hadUnknownLeaf = false;

  const pushBox = (b: Map<string, VarDomain>) => {
    const score = boxPriorityScore(b);
    queue.push({ box: b, score });
  };

  while (queue.length > 0) {
    if (nodeBudget.remaining <= 0) {
      return { status: "unknown", reason: "QF_NIA branch-and-bound node budget exhausted" };
    }
    // Pop lowest score (most constrained / bounded box first)
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i++) {
      if (queue[i]!.score < queue[bestIdx]!.score) bestIdx = i;
    }
    const current = queue.splice(bestIdx, 1)[0]!.box;
    nodeBudget.remaining--;
    nodeBudget.explored++;

    // 4a. Contract box via HC4 + exact polynomial interval evaluation + factoring + univariate
    let pruned = false;
    let forcedBranch: Array<Map<string, VarDomain>> | null = null;

    for (let round = 0; round < 3; round++) {
      if (!applyHc4Contraction(compiledAtoms, current)) {
        pruned = true;
        break;
      }

      for (const ca of compiledAtoms) {
        if (!ca.poly) continue;
        // Substitute any fixed variables in current box to detect newly-univariate polynomials
        let curPoly = ca.poly;
        for (const v of ca.poly.vars) {
          const dom = current.get(v);
          if (dom && dom.lo !== null && dom.hi !== null && dom.lo.equals(dom.hi)) {
            curPoly = substituteVarInPoly(curPoly, v, makePolyFromTerms([{ degrees: new Map(), coeff: dom.lo }]));
          }
        }

        const iv = evalPolyExactInterval(curPoly, current);
        if (!checkPolyIntervalConsistent(iv, ca.atom.op)) {
          pruned = true;
          break;
        }

        if (curPoly.vars.size === 1) {
          const uni = analyzeUnivariatePoly(curPoly, ca.atom.op, current);
          if (!uni.satPossible) {
            pruned = true;
            break;
          }
        }

        if (ca.atom.op === "==") {
          const prod = analyzeProductEquality(curPoly, current);
          if (!prod.satPossible) {
            pruned = true;
            break;
          }
          if (prod.splitVar && prod.candidates && !forcedBranch) {
            const branches: Array<Map<string, VarDomain>> = [];
            for (const c of prod.candidates) {
              const nb = cloneBox(current);
              if (tightenBoxBound(nb, prod.splitVar, c, c)) branches.push(nb);
            }
            forcedBranch = branches;
          }
        }
      }
      if (pruned) break;
    }
    if (pruned) continue;

    // 4b. Linear MILP consistency check inside current box
    const simplexRes = buildAndCheckSimplex(current, linearAtoms, undefined, 128, 12);
    if (simplexRes.status === "unsat") continue;
    if (simplexRes.status === "sat" && simplexRes.model) {
      const w = rationalMapToWitness(simplexRes.model, current);
      if (verifyWitnessWithEvaluator(evaluator, normalizedAst, w, current, scopeSym)) {
        return { status: "satisfiable", witness: w };
      }
    }

    // 4c. Leaf / midpoint probe
    const midPt = pickLeafOrMidpoint(current);
    if (midPt) {
      const w = rationalMapToWitness(midPt, current);
      if (verifyWitnessWithEvaluator(evaluator, normalizedAst, w, current, scopeSym)) {
        return { status: "satisfiable", witness: w };
      }
      if (isPointBox(current)) continue; // Exact point failed -> prune
    }

    // 4d. Branch
    if (forcedBranch) {
      for (const b of forcedBranch) pushBox(b);
      continue;
    }

    const split = selectBranchVariable(current);
    if (!split || split.precisionCapped) {
      hadUnknownLeaf = true;
      continue;
    }
    for (const s of split.splits) pushBox(s);
  }

  if (hadUnknownLeaf) {
    return { status: "unknown", reason: "Real interval precision limit reached without verifying witness" };
  }
  return { status: "unsatisfiable", reason: "All branch-and-bound subproblems pruned" };
}

// ─────────────────────────────────────────────────────────────────────
// Public API 1: solveSysmlQfNia
// ─────────────────────────────────────────────────────────────────────

/**
 * Solves bounded or unbounded Nonlinear Integer (`QF_NIA`) and mixed Integer-Real (`QF_NIRA`)
 * constraints over SysML v2 / KerML expressions using exact `BigInt`/`Rational` arithmetic.
 */
export function solveSysmlQfNia(
  db: QueryDB,
  astOrExpr: SysML2ExprAst | string,
  scopeSym?: SymbolEntry | null,
  narrowedRanges?: ReadonlyMap<string, PropagatedDomain> | null,
  options: QfNiaSolveOptions = {},
): QfNiaSolveResult {
  const evaluator = new SysML2ModelEvaluator(db);
  const rawAst = typeof astOrExpr === "string" ? parseKermlExpression(astOrExpr) : astOrExpr;

  const pinnedVars = new Set<string>();
  if (narrowedRanges) {
    for (const k of narrowedRanges.keys()) pinnedVars.add(k);
  }
  if (options.varTypes) {
    for (const k of options.varTypes.keys()) pinnedVars.add(k);
  }

  const unitScales = new Map<string, { scale: Rational; display: string }>();
  const normalizedAst = normalizeAstWithDb(rawAst, evaluator, scopeSym, pinnedVars, new Set(), unitScales);

  const maxDnf = options.maxDnfBranches ?? DEFAULT_MAX_DNF_BRANCHES;
  const dnf = expandToDnf(normalizedAst, false, maxDnf);
  if (dnf.unsupported) {
    return {
      status: "unknown",
      reason: "Expression contains construct outside QF_NIA/QF_NIRA fragment",
      nodesExplored: 0,
    };
  }
  if (dnf.branches.length === 0) {
    return { status: "unsatisfiable", reason: "Constraint simplified to false", nodesExplored: 0 };
  }

  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const nodeBudget = { remaining: maxNodes, explored: 0 };
  let sawUnknown = dnf.hitBranchCap;
  let lastReason: string | undefined;

  for (const branch of dnf.branches) {
    const res = solveDnfBranch(
      branch,
      evaluator,
      normalizedAst,
      scopeSym,
      narrowedRanges,
      unitScales,
      options,
      nodeBudget,
    );
    if (res.status === "satisfiable") {
      return { status: "satisfiable", witness: res.witness, nodesExplored: nodeBudget.explored };
    }
    if (res.status === "unknown") {
      sawUnknown = true;
      lastReason = res.reason;
    } else {
      lastReason = res.reason;
    }
  }

  if (sawUnknown) {
    return {
      status: "unknown",
      reason: lastReason ?? "Could not decide branch satisfiability",
      nodesExplored: nodeBudget.explored,
    };
  }
  return {
    status: "unsatisfiable",
    reason: lastReason ?? "All DNF branches unsatisfiable",
    nodesExplored: nodeBudget.explored,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Public API 2: optimizeSysmlObjective (Exact-Rational OMT)
// ─────────────────────────────────────────────────────────────────────

function collectModelAssertedConstraints(
  db: QueryDB,
  scopeSym?: SymbolEntry | null,
): Array<SysmlOmtConstraintInput & { isAssert: boolean }> {
  const evaluator = new SysML2ModelEvaluator(db);
  const scopePrefix = scopeSym ? evaluator.getQualifiedName(scopeSym) : null;
  const isRequirementScope =
    scopeSym?.ruleName === "RequirementDefinition" || scopeSym?.ruleName === "RequirementUsage";
  const all: Array<SysmlOmtConstraintInput & { isAssert: boolean }> = [];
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
    if (scopePrefix) {
      const fqn = evaluator.getQualifiedName(sym);
      if (!fqn.startsWith(scopePrefix)) continue;
    }
    if (sym.ruleName === "RequirementConstraintUsage" && getConstraintKind(db, sym) === "assume") continue;
    const txt = db.cstText(sym.startOffset, sym.endOffset, sym) ?? "";
    if (/^\s*assume\b/i.test(txt)) continue;
    const expr = extractBodyResultExpressionText(db, sym);
    if (!expr) continue;
    const isAssert =
      sym.ruleName === "AssertConstraintUsage" || sym.ruleName === "Invariant" || /^\s*assert\b/i.test(txt);
    all.push({ name: sym.name, expr, scopeSym: sym, isAssert });
  }
  if (!isRequirementScope) {
    const strictAsserts = all.filter((c) => c.isAssert);
    if (strictAsserts.length > 0) return strictAsserts;
  }
  return all;
}

function inferCommonConstraintScope(
  db: QueryDB,
  constraints: ReadonlyArray<SysmlOmtConstraintInput>,
): SymbolEntry | undefined {
  let commonParent: SymbolEntry | undefined;
  for (const c of constraints) {
    const pid = c.scopeSym?.parentId;
    if (pid === null || pid === undefined) continue;
    const parent = db.symbol(pid);
    if (!parent || isPackageLike(parent)) continue;
    if (!commonParent) {
      commonParent = parent;
    } else if (commonParent.id !== parent.id) {
      return undefined;
    }
  }
  return commonParent;
}

function evalObjectiveRational(
  evaluator: SysML2ModelEvaluator,
  objAst: SysML2ExprAst,
  witness: Readonly<Record<string, SysML2Value>>,
  scopeSym?: SymbolEntry | null,
): Rational | null {
  const stack = scopeSym && !isPackageLike(scopeSym) ? [scopeSym] : [];
  const locals = buildDottedLocalBindings(witness);
  const ctx = evaluator.createContext(stack, locals);
  const val = evaluator.evaluateAst(objAst, ctx, scopeSym?.id ?? null);
  return toRational(val);
}

/**
 * Checks LP/MILP unboundedness in direction `minimize`/`maximize` using the homogenized recession cone:
 * `{ d | A_homog * d <= 0, d_i >= 0 if lo_i == null? ... }` where `c^T d <= -1` (min) or `>= 1` (max).
 */
function checkLinearUnbounded(
  box: ReadonlyMap<string, VarDomain>,
  linearAtoms: ReadonlyArray<{ coeffs: Record<string, Rational>; op: ComparisonOp; constant: Rational }>,
  objCoeffs: Record<string, Rational>,
  direction: "minimize" | "maximize",
): boolean {
  const rayBox = new Map<string, VarDomain>();
  for (const [name, dom] of box) {
    // Direction d can only go + if hi is null, only - if lo is null, 0 if both finite
    const lo = dom.lo !== null ? Rational.ZERO : null;
    const hi = dom.hi !== null ? Rational.ZERO : null;
    rayBox.set(name, {
      ...dom,
      lo,
      hi,
      loOpen: false,
      hiOpen: false,
      isBoolean: false,
    });
  }
  const homogAtoms = linearAtoms
    .filter((la) => la.op !== "!=")
    .map((la) => ({
      coeffs: la.coeffs,
      op: la.op === "<" ? ("<=" as const) : la.op === ">" ? (">=" as const) : la.op,
      constant: Rational.ZERO,
    }));
  const objConstraint = {
    coeffs: objCoeffs,
    op: direction === "minimize" ? ("<=" as const) : (">=" as const),
    rhs: direction === "minimize" ? Rational.NEG_ONE : Rational.ONE,
  };
  const res = buildAndCheckSimplex(rayBox, homogAtoms, [objConstraint], 128, 8);
  return res.status === "sat";
}

/**
 * Computes the finest rational granularity `1 / stepDenom` when all objective variables are integers
 * and the objective is a polynomial with rational coefficients.
 */
function computeIntegerObjectiveStep(
  objPoly: ExactPoly | null,
  domains: ReadonlyMap<string, VarDomain>,
): Rational | null {
  if (!objPoly) return null;
  for (const v of objPoly.vars) {
    if (!domains.get(v)?.isInteger) return null;
  }
  let denLcm = 1n;
  for (const t of objPoly.terms.values()) {
    denLcm = lcmBigInt(denLcm, t.coeff.den);
    if (denLcm > 10n ** 12n) return null;
  }
  return new Rational(1n, denLcm, true);
}

/**
 * Exact-Rational OMT (Optimization Modulo Theories) Solver over SysML v2 linear, MILP, and
 * bounded nonlinear constraints.
 */
export function optimizeSysmlObjective(
  db: QueryDB,
  options: OptimizeSysmlObjectiveOptions,
): OptimizeSysmlObjectiveResult {
  const evaluator = new SysML2ModelEvaluator(db);
  const maxIterations = options.maxIterations ?? 64;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const tol = options.tolerance ?? new Rational(1n, 1_000_000_000n, true);
  const isMin = options.direction === "minimize";

  const pinnedVars = new Set<string>();
  if (options.narrowedRanges) {
    for (const k of options.narrowedRanges.keys()) pinnedVars.add(k);
  }
  if (options.varTypes) {
    for (const k of options.varTypes.keys()) pinnedVars.add(k);
  }

  const unitScales = new Map<string, { scale: Rational; display: string }>();
  const rawObjAst = parseKermlExpression(options.objectiveExpr);
  const autoCollected = options.constraints === undefined;
  const constraintInputs = options.constraints ?? collectModelAssertedConstraints(db, options.scopeSym);
  const effectiveScopeSym = options.scopeSym ?? inferCommonConstraintScope(db, constraintInputs);
  const objAst = normalizeAstWithDb(rawObjAst, evaluator, effectiveScopeSym, pinnedVars, new Set(), unitScales);

  const rawConstraintAsts: SysML2ExprAst[] = [];
  const normalizedConstraintAsts: SysML2ExprAst[] = [];
  for (const c of constraintInputs) {
    const cAst = parseKermlExpression(c.expr);
    const normAst = normalizeAstWithDb(
      cAst,
      evaluator,
      c.scopeSym ?? effectiveScopeSym,
      pinnedVars,
      new Set(),
      unitScales,
    );
    rawConstraintAsts.push(cAst);
    normalizedConstraintAsts.push(normAst);
  }

  // When constraints are auto-collected across a multi-file workspace, unrelated components
  // (e.g. temporal `isDuring(...)` assertions in an execution trace) may lie outside QF_NIA/QF_NIRA.
  // Keep every constraint in the objective's connected component (failing honestly if any of those
  // are unsupported) and keep all supported constraints in other components, while skipping
  // disconnected constraints that lie outside QF_NIA/QF_NIRA.
  if (autoCollected && normalizedConstraintAsts.length > 0) {
    const varSets = normalizedConstraintAsts.map((ast) => collectVariablesFromAst(ast));
    const reachableVars = new Set<string>(collectVariablesFromAst(objAst));
    let changed = true;
    while (changed) {
      changed = false;
      for (const vs of varSets) {
        let touches = false;
        for (const v of vs) {
          if (reachableVars.has(v)) {
            touches = true;
            break;
          }
        }
        if (touches) {
          for (const v of vs) {
            if (!reachableVars.has(v)) {
              reachableVars.add(v);
              changed = true;
            }
          }
        }
      }
    }
    const keptRaw: SysML2ExprAst[] = [];
    const keptNorm: SysML2ExprAst[] = [];
    for (let i = 0; i < normalizedConstraintAsts.length; i++) {
      const vs = varSets[i]!;
      let inObjComponent = false;
      for (const v of vs) {
        if (reachableVars.has(v)) {
          inObjComponent = true;
          break;
        }
      }
      if (inObjComponent || !expandToDnf(normalizedConstraintAsts[i]!, false, 16).unsupported) {
        keptRaw.push(rawConstraintAsts[i]!);
        keptNorm.push(normalizedConstraintAsts[i]!);
      }
    }
    rawConstraintAsts.length = 0;
    rawConstraintAsts.push(...keptRaw);
    normalizedConstraintAsts.length = 0;
    normalizedConstraintAsts.push(...keptNorm);
  }

  let rawCombinedConstraintsAst: SysML2ExprAst = { kind: "BooleanLiteral", value: true };
  if (rawConstraintAsts.length > 0) {
    rawCombinedConstraintsAst = rawConstraintAsts[0]!;
    for (let i = 1; i < rawConstraintAsts.length; i++) {
      rawCombinedConstraintsAst = {
        kind: "BinaryExpr",
        op: "and",
        left: rawCombinedConstraintsAst,
        right: rawConstraintAsts[i]!,
      };
    }
  }

  let combinedConstraintsAst: SysML2ExprAst = { kind: "BooleanLiteral", value: true };
  if (normalizedConstraintAsts.length > 0) {
    combinedConstraintsAst = normalizedConstraintAsts[0]!;
    for (let i = 1; i < normalizedConstraintAsts.length; i++) {
      combinedConstraintsAst = {
        kind: "BinaryExpr",
        op: "and",
        left: combinedConstraintsAst,
        right: normalizedConstraintAsts[i]!,
      };
    }
  }

  // Collect all variables across objective + constraints
  const allVars = collectVariablesFromAst(objAst);
  collectVariablesFromAst(combinedConstraintsAst, allVars);

  const domains = new Map<string, VarDomain>();
  for (const v of allVars) {
    const dom = inferVarDomainFromDb(
      v,
      evaluator,
      effectiveScopeSym,
      options.narrowedRanges,
      options.varTypes,
      false,
      unitScales.get(v),
    );
    if (!dom) {
      return { status: "unsatisfiable", iterations: 0, reason: `Empty domain for '${v}'` };
    }
    domains.set(v, dom);
  }

  const objPoly = astToExactPoly(objAst);
  const objLin = objPoly && objPoly.maxDegree <= 1 ? polyToLinear(objPoly) : null;
  const intStep = computeIntegerObjectiveStep(objPoly, domains);

  // Constant objective fast path
  if (objPoly && objPoly.vars.size === 0) {
    const constObj = polyConstantTerm(objPoly);
    const sat = solveSysmlQfNia(db, combinedConstraintsAst, effectiveScopeSym, options.narrowedRanges, {
      maxNodes,
      nlpCandidateHint: options.nlpCandidateHint,
      varTypes: options.varTypes,
    });
    if (sat.status === "unsatisfiable") {
      return { status: "unsatisfiable", iterations: 1, reason: sat.reason };
    }
    if (sat.status === "unknown") {
      return { status: "unknown", iterations: 1, reason: sat.reason };
    }
    return {
      status: "optimal",
      objectiveValue: normalizeNumericScalar(constObj),
      witness: sat.witness,
      iterations: 1,
    };
  }

  // Detect whether problem is pure single-branch Linear / MILP
  const dnf = expandToDnf(combinedConstraintsAst, false, DEFAULT_MAX_DNF_BRANCHES);
  const linearAtoms: Array<{ coeffs: Record<string, Rational>; op: ComparisonOp; constant: Rational }> = [];
  let isPureLinearMilp = !dnf.unsupported && !dnf.hitBranchCap && dnf.branches.length === 1 && objLin !== null;
  if (isPureLinearMilp) {
    for (const atom of dnf.branches[0]!) {
      if (atom.op === "!=") {
        isPureLinearMilp = false;
        break;
      }
      const p = astToExactPoly(atom.diffAst);
      const l = p ? polyToLinear(p) : null;
      if (!l) {
        isPureLinearMilp = false;
        break;
      }
      linearAtoms.push({ coeffs: l.coeffs, op: atom.op, constant: l.constant });
    }
  }

  const canUseDisjunctiveCdclT = !isPureLinearMilp && objLin !== null && !options.varTypes && !options.narrowedRanges;

  // Helper to solve `constraints && (obj op bound)` using exact LP/MILP, Lazy CDCL(T), or QF_NIA
  let iterations = 0;
  const checkBoundFeasible = (
    op: "<=" | "<" | ">=" | ">",
    bound: Rational,
  ):
    | { status: "sat"; witness: Record<string, SysML2Value>; objVal: Rational }
    | { status: "unsat" }
    | { status: "unknown"; reason?: string | undefined } => {
    iterations++;
    if (isPureLinearMilp && objLin) {
      const rhs = bound.sub(objLin.constant);
      const res = buildAndCheckSimplex(domains, linearAtoms, [{ coeffs: objLin.coeffs, op, rhs }], 512, 24);
      if (res.status === "unsat") return { status: "unsat" };
      if (res.status === "unknown" || !res.model) return { status: "unknown" };
      const witness = rationalMapToWitness(res.model, domains);
      if (!verifyWitnessWithEvaluator(evaluator, combinedConstraintsAst, witness, domains, effectiveScopeSym)) {
        return { status: "unknown" };
      }
      const objVal = evalObjectiveRational(evaluator, objAst, witness, effectiveScopeSym);
      if (objVal === null) return { status: "unknown" };
      return { status: "sat", witness, objVal };
    }

    const boundAst: SysML2ExprAst = {
      kind: "BinaryExpr",
      op,
      left: objAst,
      right: rationalToAst(bound),
    };

    if (canUseDisjunctiveCdclT) {
      const rawQueryAst: SysML2ExprAst =
        rawConstraintAsts.length === 0
          ? boundAst
          : { kind: "BinaryExpr", op: "and", left: rawCombinedConstraintsAst, right: boundAst };
      const cdclRes = solveSysmlDisjunctiveCdclT(db, rawQueryAst, effectiveScopeSym);
      if (cdclRes.status === "unsatisfiable") return { status: "unsat" };
      if (cdclRes.status === "satisfiable") {
        const objVal = evalObjectiveRational(evaluator, objAst, cdclRes.witness, effectiveScopeSym);
        if (objVal !== null) {
          return { status: "sat", witness: cdclRes.witness, objVal };
        }
      }
    }

    const queryAst: SysML2ExprAst =
      normalizedConstraintAsts.length === 0
        ? boundAst
        : { kind: "BinaryExpr", op: "and", left: combinedConstraintsAst, right: boundAst };
    const res = solveSysmlQfNia(db, queryAst, effectiveScopeSym, options.narrowedRanges, {
      maxNodes,
      varTypes: options.varTypes,
    });
    if (res.status === "unsatisfiable") return { status: "unsat" };
    if (res.status === "unknown") return { status: "unknown", reason: res.reason };
    const objVal = evalObjectiveRational(evaluator, objAst, res.witness, effectiveScopeSym);
    if (objVal === null) return { status: "unknown" };
    return { status: "sat", witness: res.witness, objVal };
  };

  // Step 1: Initial feasible witness (also check optional NLP hint)
  let bestWitness: Record<string, SysML2Value> | undefined;
  let bestObj: Rational | undefined;

  if (options.nlpCandidateHint) {
    const hint = tryNlpHintCandidates(
      options.nlpCandidateHint,
      combinedConstraintsAst,
      domains,
      evaluator,
      effectiveScopeSym,
      { expr: options.objectiveExpr, ast: objAst, direction: options.direction },
    );
    if (hint) {
      const hv = evalObjectiveRational(evaluator, objAst, hint, effectiveScopeSym);
      if (hv !== null) {
        bestWitness = hint;
        bestObj = hv;
      }
    }
  }

  if (!bestWitness || bestObj === undefined) {
    iterations++;
    if (isPureLinearMilp) {
      const initSimplex = buildAndCheckSimplex(domains, linearAtoms, undefined, 512, 24);
      if (initSimplex.status === "unsat") {
        return { status: "unsatisfiable", iterations, reason: "Linear MILP constraints are unsatisfiable" };
      }
      if (initSimplex.status === "sat" && initSimplex.model) {
        const w = rationalMapToWitness(initSimplex.model, domains);
        if (verifyWitnessWithEvaluator(evaluator, combinedConstraintsAst, w, domains, effectiveScopeSym)) {
          const ov = evalObjectiveRational(evaluator, objAst, w, effectiveScopeSym);
          if (ov !== null) {
            bestWitness = w;
            bestObj = ov;
          }
        }
      }
    } else if (canUseDisjunctiveCdclT && rawConstraintAsts.length > 0) {
      const initCdcl = solveSysmlDisjunctiveCdclT(db, rawCombinedConstraintsAst, effectiveScopeSym);
      if (initCdcl.status === "unsatisfiable") {
        return { status: "unsatisfiable", iterations, reason: "Disjunctive CDCL(T) constraints are unsatisfiable" };
      }
      if (initCdcl.status === "satisfiable") {
        const ov = evalObjectiveRational(evaluator, objAst, initCdcl.witness, effectiveScopeSym);
        if (ov !== null) {
          bestWitness = initCdcl.witness;
          bestObj = ov;
        }
      }
    }
    if (!bestWitness || bestObj === undefined) {
      const initQfnia = solveSysmlQfNia(db, combinedConstraintsAst, effectiveScopeSym, options.narrowedRanges, {
        maxNodes,
        nlpCandidateHint: options.nlpCandidateHint,
        varTypes: options.varTypes,
      });
      if (initQfnia.status === "unsatisfiable") {
        return { status: "unsatisfiable", iterations, reason: initQfnia.reason };
      }
      if (initQfnia.status === "unknown") {
        return { status: "unknown", iterations, reason: initQfnia.reason };
      }
      const ov = evalObjectiveRational(evaluator, objAst, initQfnia.witness, effectiveScopeSym);
      if (ov === null) {
        return { status: "unknown", iterations, reason: "Could not evaluate objective exactly at feasible witness" };
      }
      bestWitness = initQfnia.witness;
      bestObj = ov;
    }
  }

  // Step 2: Sound LP/MILP unboundedness check
  if (isPureLinearMilp && objLin && checkLinearUnbounded(domains, linearAtoms, objLin.coeffs, options.direction)) {
    return {
      status: "unbounded",
      objectiveValue: normalizeNumericScalar(bestObj),
      witness: bestWitness,
      iterations,
      reason: `Objective is unbounded along recession ray (${options.direction})`,
    };
  }

  // Step 3: Bracket objective `[lo, hi]`
  let lo: Rational | null = null;
  let hi: Rational | null = null;
  if (isMin) hi = bestObj;
  else lo = bestObj;

  if (objPoly) {
    const objIv = evalPolyExactInterval(objPoly, domains);
    if (isMin && objIv.lo !== null) {
      // Sound outer lower bound from variable intervals: verify `obj < objIv.lo` is not needed, it's guaranteed!
      lo = objIv.lo;
    } else if (!isMin && objIv.hi !== null) {
      hi = objIv.hi;
    }
  }

  // Exponential probing if the target side of the bracket is still open
  let step = Rational.ONE;
  let bracketProved = isMin ? lo !== null : hi !== null;
  for (let probe = 0; probe < 24 && !bracketProved && iterations < maxIterations; probe++) {
    const cand = isMin ? bestObj.sub(step) : bestObj.add(step);
    const res = checkBoundFeasible(isMin ? "<=" : ">=", cand);
    if (res.status === "unsat") {
      if (isMin) lo = cand;
      else hi = cand;
      bracketProved = true;
      break;
    }
    if (res.status === "sat") {
      bestWitness = res.witness;
      bestObj = res.objVal;
      if (isMin) hi = bestObj;
      else lo = bestObj;
      step = step.mul(TWO);
    } else {
      break;
    }
  }

  if (lo === null || hi === null) {
    return {
      status: "feasible",
      objectiveValue: normalizeNumericScalar(bestObj),
      witness: bestWitness,
      iterations,
      reason: "Could not establish finite objective bracket",
    };
  }

  let curLo: Rational = lo;
  let curHi: Rational = hi;

  // Step 4: Exact Binary / Integer-Grid / Simplest-Rational Tightening
  let certifiedExact = false;
  if (intStep) {
    // Scale to exact integer grid `k = obj / intStep`
    let kLo = isMin ? curLo.div(intStep).ceil() : curLo.div(intStep).floor();
    let kHi = isMin ? curHi.div(intStep).floor() : curHi.div(intStep).ceil();

    // If initial interval lower bound is feasible, check it immediately
    if (isMin && kLo < kHi) {
      const kLoVal = new Rational(kLo, 1n, true).mul(intStep);
      const lowRes = checkBoundFeasible("<=", kLoVal);
      if (lowRes.status === "sat") {
        bestWitness = lowRes.witness;
        bestObj = lowRes.objVal;
        kHi = bestObj.div(intStep).floor();
      }
    } else if (!isMin && kLo < kHi) {
      const kHiVal = new Rational(kHi, 1n, true).mul(intStep);
      const hiRes = checkBoundFeasible(">=", kHiVal);
      if (hiRes.status === "sat") {
        bestWitness = hiRes.witness;
        bestObj = hiRes.objVal;
        kLo = bestObj.div(intStep).ceil();
      }
    }

    while (kLo < kHi && iterations < maxIterations) {
      if (isMin) {
        const kMid = (kLo + kHi) >> 1n; // kMid < kHi
        const midVal = new Rational(kMid, 1n, true).mul(intStep);
        const res = checkBoundFeasible("<=", midVal);
        if (res.status === "sat") {
          bestWitness = res.witness;
          bestObj = res.objVal;
          kHi = bestObj.div(intStep).floor();
        } else if (res.status === "unsat") {
          kLo = kMid + 1n;
        } else {
          break;
        }
      } else {
        const kMid = (kLo + kHi + 1n) >> 1n; // kMid > kLo
        const midVal = new Rational(kMid, 1n, true).mul(intStep);
        const res = checkBoundFeasible(">=", midVal);
        if (res.status === "sat") {
          bestWitness = res.witness;
          bestObj = res.objVal;
          kLo = bestObj.div(intStep).ceil();
        } else if (res.status === "unsat") {
          kHi = kMid - 1n;
        } else {
          break;
        }
      }
    }

    if (kLo >= kHi) {
      certifiedExact = true;
    }
    if (isMin) curHi = bestObj;
    else curLo = bestObj;
  } else {
    // Continuous / Mixed Rational OMT tightening
    // First check strict improvement over `bestObj` — if already UNSAT, we are immediately exact optimal!
    const strictFirst = checkBoundFeasible(isMin ? "<" : ">", bestObj);
    if (strictFirst.status === "unsat") {
      certifiedExact = true;
    } else if (strictFirst.status === "sat") {
      bestWitness = strictFirst.witness;
      bestObj = strictFirst.objVal;
      if (isMin) curHi = bestObj;
      else curLo = bestObj;
    }

    while (!certifiedExact && curLo.cmp(curHi) < 0 && iterations < maxIterations) {
      // Try simplest rational inside [curLo, curHi] when bracket is small enough or every few steps
      const span = curHi.sub(curLo);
      const qCand = simplestRationalInInterval(curLo, curHi);
      const mid: Rational = qCand.cmp(curLo) > 0 && qCand.cmp(curHi) < 0 ? qCand : curLo.add(curHi).div(TWO);

      const res = checkBoundFeasible(isMin ? "<=" : ">=", mid);
      if (res.status === "sat") {
        bestWitness = res.witness;
        bestObj = res.objVal;
        if (isMin) curHi = bestObj;
        else curLo = bestObj;

        // Check strict optimality at updated `bestObj` once span is tight or candidate was snapped
        if (mid.equals(qCand) || span.cmp(tol) <= 0) {
          const strictCheck = checkBoundFeasible(isMin ? "<" : ">", bestObj);
          if (strictCheck.status === "unsat") {
            certifiedExact = true;
            break;
          }
          if (strictCheck.status === "sat") {
            bestWitness = strictCheck.witness;
            bestObj = strictCheck.objVal;
            if (isMin) curHi = bestObj;
            else curLo = bestObj;
          }
        }
      } else if (res.status === "unsat") {
        if (isMin) curLo = mid;
        else curHi = mid;
        // Also check strict optimality if `curLo` just met `curHi` or `span` is tight
        if (curHi.sub(curLo).cmp(tol) <= 0) {
          const strictCheck = checkBoundFeasible(isMin ? "<" : ">", bestObj);
          if (strictCheck.status === "unsat") {
            certifiedExact = true;
            break;
          }
        }
      } else {
        break;
      }

      if (curHi.sub(curLo).cmp(tol) <= 0) {
        // One final simplest-rational + strict check before concluding
        const snapped = simplestRationalInInterval(curLo, curHi);
        if (!snapped.equals(bestObj)) {
          const snapRes = checkBoundFeasible(isMin ? "<=" : ">=", snapped);
          if (snapRes.status === "sat") {
            bestWitness = snapRes.witness;
            bestObj = snapRes.objVal;
          }
        }
        const finalStrict = checkBoundFeasible(isMin ? "<" : ">", bestObj);
        if (finalStrict.status === "unsat") {
          certifiedExact = true;
        }
        break;
      }
    }
  }

  const finalSpan = curHi.sub(curLo);
  const status: OptimizeSysmlObjectiveResult["status"] =
    certifiedExact || finalSpan.cmp(tol) <= 0 ? "optimal" : "feasible";

  return {
    status,
    objectiveValue: normalizeNumericScalar(bestObj),
    witness: bestWitness,
    iterations,
  };
}
