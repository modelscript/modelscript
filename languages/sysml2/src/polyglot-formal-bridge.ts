// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Polyglot Exact-Rational Digital Thread Propagation & Tiered CEGAR Waterfall.
 *
 * Bridges cross-language `@twin` / TGG-linked engineering bounds (Modelica, CAD, ECAD, FEA,
 * Verilog, VHDL, FMU, custom) into `@modelscript/sysml2` formal verification:
 *
 * - Exact `Rational` unit rescaling into canonical SI `PropagatedDomain` intervals
 * - Static 7D ISQ dimensional conflict detection across SysML v2 & external domains
 * - Bidirectional exact-rational constraint propagation + reverse unit projection
 * - 3-Tier CEGAR Waterfall:
 *   - **Tier 1:** Exact `Rational` + SI evaluator (`SysML2ModelEvaluator`) & bidirectional `IntervalPropagator`
 *   - **Tier 2:** In-process exact SMT (`ExactLraSimplexSolver` `QF_LRA`/`QF_LIA` Gomory cuts, finite `Enum`, `SysML2NRASolver` `QF_NRA`)
 *   - **Tier 3:** Pluggable `PolyglotOracle` loop discharging remaining undecided constraints or feeding back `learnedBindings`
 */

import { Polynomial, Rational, Term, type QueryDB, type SymbolEntry } from "@modelscript/runtime";
import { stripLeadingChars, stripSurroundingQuotes } from "./cst-utils.js";
import {
  areDimensionsEqual,
  computeExactUnitScale,
  DIMENSIONLESS,
  formatDimension,
  isDimensionless,
  resolveTypeDimension,
  type DimensionVector,
  type ExactUnitInfo,
} from "./dimensions.js";
import { parseKermlExpression, type ConstraintVerdict, type SysML2ExprAst } from "./evaluator.js";
import { fromJsNumber, normalizeNumericScalar, toRational, type SysML2Value } from "./exact-value.js";
import { translateConstraintToSmtLib, type SmtFreeVarInfo } from "./exporters/smtlib-exporter.js";
import {
  propagateIntervalDomains,
  type ExtVal,
  type IntervalConstraintInput,
  type PropagatedConstraintVerdict,
  type PropagatedDomain,
} from "./interval-propagator.js";
import {
  extractBodyResultExpressionText,
  extractFeatureValueExpressionText,
  SysML2ModelEvaluator,
} from "./model-evaluator.js";
import { SysML2NRASolver, type NRAPolynomialConstraint } from "./nra-solver.js";
import { getConstraintKind } from "./queries.js";
import {
  tryInProcessExactLraLia,
  verifyModelConstraints,
  type SolvedConstraintReport,
  type SolveOutcome,
} from "./smt-bridge.js";
import { type SatisfactionClaimReport, type SatisfactionTraceItem } from "./verification.js";

/** Re-exported alias for constraint verification results from `smt-bridge`. */
export type ConstraintVerifyResult = SolvedConstraintReport;

/** Supported cross-language engineering source domains for `@twin` / TGG bindings. */
export type PolyglotSourceDomain = "modelica" | "cad" | "ecad" | "fea" | "verilog" | "vhdl" | "fmu" | "custom";

/** Exact scalar input accepted in external polyglot bindings. */
export type PolyglotScalarInput = Rational | number | string | boolean;

/** Exact numeric bound input accepted in external polyglot interval bindings. */
export type PolyglotBoundInput = Rational | number | string;

/**
 * Cross-language `@twin` / TGG-linked value or interval binding for a SysML v2 variable.
 */
export interface ExternalPolyglotBinding {
  /** SysML v2 variable name (short name, dotted path, or `::`-qualified FQN). */
  variable: string;
  /** Exact scalar value (point binding or boolean/enum). */
  value?: PolyglotScalarInput | undefined;
  /** Lower bound of a closed or half-open numeric interval. */
  lo?: PolyglotBoundInput | undefined;
  /** Upper bound of a closed or half-open numeric interval. */
  hi?: PolyglotBoundInput | undefined;
  /** True if the lower bound is strict/open (`>`). Defaults to false (closed). */
  loOpen?: boolean | undefined;
  /** True if the upper bound is strict/open (`<`). Defaults to false (closed). */
  hiOpen?: boolean | undefined;
  /** Optional physical unit string (e.g. `"mm"`, `"m"`, `"kg"`, `"m/s"`, `"MPa"`). */
  unit?: string | undefined;
  /** Originating external engineering domain. */
  sourceDomain?: PolyglotSourceDomain | undefined;
  /** Originating external model element or `@twin` reference identifier. */
  sourceElement?: string | undefined;
}

/**
 * Structured dimensional mismatch between a SysML v2 attribute/unit and an external binding.
 */
export interface DimensionConflict {
  variable: string;
  sysmlUnit: string;
  externalUnit: string;
  message: string;
  sourceDomain?: PolyglotSourceDomain | undefined;
  sourceElement?: string | undefined;
}

/**
 * Post-propagation domain projected back to an external binding's domain and original unit.
 */
export interface TightenedExternalBound {
  name: string;
  sourceDomain?: PolyglotSourceDomain | undefined;
  sourceElement?: string | undefined;
  domain: PropagatedDomain;
  convertedToExternalUnit?: string | undefined;
}

/** Options for {@link propagatePolyglotIntervals}. */
export interface PolyglotIntervalPropagationOptions {
  valueUnits?: "si" | "as-written" | undefined;
  scopeFilter?: string | undefined;
  maxPasses?: number | undefined;
}

/** Constraint verdict produced by {@link propagatePolyglotIntervals}. */
export interface PolyglotConstraintVerdict extends PropagatedConstraintVerdict {
  name?: string | undefined;
}

/** Result of exact-rational polyglot interval propagation across SysML v2 and external bounds. */
export interface PolyglotIntervalPropagationResult {
  sysmlDomains: Map<string, PropagatedDomain>;
  tightenedExternalBounds: TightenedExternalBound[];
  dimensionConflicts: DimensionConflict[];
  emptyDomains: string[];
  verdicts: PolyglotConstraintVerdict[];
}

/** Single constraint verdict emitted by a Tier 3 {@link PolyglotOracle}. */
export interface PolyglotOracleDischargedItem {
  constraintId: string;
  verdict: ConstraintVerdict;
  reason: string;
  witness?: Record<string, unknown> | undefined;
}

/** Return payload from a Tier 3 {@link PolyglotOracle}. */
export interface PolyglotOracleResult {
  discharged?: PolyglotOracleDischargedItem[] | undefined;
  learnedBindings?: ExternalPolyglotBinding[] | undefined;
}

/** Pluggable Tier 3 solver/simulator oracle invoked on remaining undecided constraints. */
export interface PolyglotOracle {
  name: string;
  domain: string;
  verify(ctx: {
    undecidedConstraints: ConstraintVerifyResult[];
    currentRanges: ReadonlyMap<string, PropagatedDomain>;
  }): Promise<PolyglotOracleResult> | PolyglotOracleResult;
}

/** Options for {@link runPolyglotCegarVerification}. */
export interface PolyglotCegarOptions {
  externalBindings?: ExternalPolyglotBinding[] | undefined;
  oracles?: PolyglotOracle[] | undefined;
  maxIterations?: number | undefined;
  valueUnits?: "si" | "as-written" | undefined;
  scopeFilter?: string | undefined;
}

/** Trace record capturing what each CEGAR tier discharged or narrowed in an iteration. */
export interface CegarTierTraceEntry {
  iteration: number;
  tier: 1 | 2 | 3;
  engine: string;
  discharged: Array<{
    constraintId: string;
    name: string;
    verdict: ConstraintVerdict;
    reason: string;
  }>;
  learnedBindingsCount?: number | undefined;
  narrowedVariables?: string[] | undefined;
}

/** Full verification report returned by {@link runPolyglotCegarVerification}. */
export interface PolyglotCegarReport {
  tierTrace: CegarTierTraceEntry[];
  satisfiedCount: number;
  violatedCount: number;
  undecidedCount: number;
  constraints: SolvedConstraintReport[];
  claims: SatisfactionClaimReport[];
  narrowedRanges: Map<string, PropagatedDomain>;
  dimensionConflicts: DimensionConflict[];
  tightenedExternalBounds: TightenedExternalBound[];
  emptyDomains: string[];
  iterations: number;
}

/** Resolved SysML v2 feature unit and dimension metadata. */
export interface FeatureUnitDimensionInfo {
  dimension: DimensionVector;
  unitDisplay: string;
  scale?: Rational | undefined;
  isExplicitUnit: boolean;
}

/** Internal real domain carrying optional open-endpoint flags for exact LRA/interval checks. */
type ExtendedRealDomain = Extract<PropagatedDomain, { kind: "real" }> & {
  loOpen?: boolean | undefined;
  hiOpen?: boolean | undefined;
};

type ExtendedDomain = Exclude<PropagatedDomain, { kind: "real" }> | ExtendedRealDomain;

const NEG_INF: ExtVal = { kind: "negInf" };
const POS_INF: ExtVal = { kind: "posInf" };

const REFERENCE_ONLY_RULES = new Set([
  "FeatureReferenceMember",
  "FeatureChainMember",
  "InstantiatedTypeMember",
  "OwnedFeatureTyping",
  "OwnedReferenceSubsetting",
  "OwnedSubclassification",
  "OwnedSubsetting",
  "OwnedRedefinition",
]);

function makeSiUnitDisplay(dim: DimensionVector): string {
  const labels = ["m", "kg", "s", "A", "K", "mol", "cd"];
  const parts: string[] = [];
  for (let i = 0; i < 7; i++) {
    const exp = dim[i]!;
    if (exp === 0) continue;
    parts.push(exp === 1 ? labels[i]! : `${labels[i]}^${exp}`);
  }
  return parts.length > 0 ? parts.join("*") : "1";
}

function cmpExt(a: ExtVal, b: ExtVal): number {
  if (a.kind === b.kind) {
    if (a.kind !== "fin") return 0;
    return a.value.cmp((b as { kind: "fin"; value: Rational }).value);
  }
  if (a.kind === "negInf" || b.kind === "posInf") return -1;
  return 1;
}

function resolveUnitWithFallback(unitText: string, db?: QueryDB): ExactUnitInfo | null {
  const exact = computeExactUnitScale(unitText, db);
  if (exact) return exact;
  const trimmed = stripSurroundingQuotes(unitText.trim());
  if (trimmed === "1" || trimmed === "rad" || trimmed === "sr") {
    return { dimension: DIMENSIONLESS, scale: Rational.ONE, display: trimmed };
  }
  if (trimmed === "%") {
    return { dimension: DIMENSIONLESS, scale: new Rational(1n, 100n, true), display: "%" };
  }
  return null;
}

function parseRationalInput(raw: PolyglotBoundInput): Rational | null {
  if (raw instanceof Rational) return raw;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return Rational.fromNumber(raw);
  }
  const s = raw.trim();
  if (!s) return null;
  try {
    return Rational.fromDecimalString(s);
  } catch {
    return null;
  }
}

function parseExtBound(raw: PolyglotBoundInput | undefined, fallback: ExtVal): ExtVal | null {
  if (raw === undefined) return fallback;
  if (typeof raw === "number") {
    if (raw === -Infinity) return NEG_INF;
    if (raw === Infinity) return POS_INF;
    if (Number.isNaN(raw)) return null;
    return { kind: "fin", value: Rational.fromNumber(raw) };
  }
  if (typeof raw === "string") {
    const low = raw.trim().toLowerCase();
    if (low === "-inf" || low === "-infinity" || low === "-∞") return NEG_INF;
    if (low === "inf" || low === "+inf" || low === "infinity" || low === "+infinity" || low === "∞") return POS_INF;
  }
  const r = parseRationalInput(raw);
  return r ? { kind: "fin", value: r } : null;
}

function scaleExtVal(v: ExtVal, factor: Rational): ExtVal {
  if (v.kind !== "fin") return v;
  return { kind: "fin", value: v.value.mul(factor) };
}

function divideExtVal(v: ExtVal, divisor: Rational): ExtVal {
  if (v.kind !== "fin" || divisor.isZero()) return v;
  return { kind: "fin", value: v.value.div(divisor) };
}

function makeRealDomain(
  lo: ExtVal,
  hi: ExtVal,
  loOpen = false,
  hiOpen = false,
  unitDisplay?: string,
  dimension?: DimensionVector,
): ExtendedDomain {
  const cmp = cmpExt(lo, hi);
  if (cmp > 0 || (cmp === 0 && (loOpen || hiOpen))) {
    return { kind: "empty" };
  }
  const dom: ExtendedRealDomain = {
    kind: "real",
    lo,
    hi,
    ...(loOpen && lo.kind === "fin" ? { loOpen: true } : {}),
    ...(hiOpen && hi.kind === "fin" ? { hiOpen: true } : {}),
    ...(unitDisplay ? { unitDisplay } : {}),
    ...(dimension ? { dimension } : {}),
  };
  return dom;
}

function makeIntDomain(lo: bigint | null, hi: bigint | null): PropagatedDomain {
  if (lo !== null && hi !== null && lo > hi) return { kind: "empty" };
  return { kind: "int", lo, hi };
}

function domainToRealExt(d: ExtendedDomain): ExtendedRealDomain | null {
  if (d.kind === "real") return d;
  if (d.kind === "int") {
    return {
      kind: "real",
      lo: d.lo === null ? NEG_INF : { kind: "fin", value: new Rational(d.lo, 1n, true) },
      hi: d.hi === null ? POS_INF : { kind: "fin", value: new Rational(d.hi, 1n, true) },
    };
  }
  return null;
}

/**
 * Intersects two propagated domains while preserving exact rational bounds, unit metadata,
 * and open-endpoint strictness (`loOpen` / `hiOpen`).
 */
function intersectPolyglotDomains(a: ExtendedDomain, b: ExtendedDomain): ExtendedDomain {
  if (a.kind === "empty" || b.kind === "empty") return { kind: "empty" };

  if (a.kind === "bool" && b.kind === "bool") {
    const t = a.canBeTrue && b.canBeTrue;
    const f = a.canBeFalse && b.canBeFalse;
    return !t && !f ? { kind: "empty" } : { kind: "bool", canBeTrue: t, canBeFalse: f };
  }

  if (a.kind === "enum" && b.kind === "enum") {
    const lits = new Set<string>();
    for (const l of a.literals) {
      if (b.literals.has(l)) lits.add(l);
    }
    return lits.size === 0 ? { kind: "empty" } : { kind: "enum", typeName: a.typeName || b.typeName, literals: lits };
  }

  if (a.kind === "int" || b.kind === "int") {
    const intDom = a.kind === "int" ? a : (b as Extract<PropagatedDomain, { kind: "int" }>);
    const other = a.kind === "int" ? b : a;
    let oLo: bigint | null = null;
    let oHi: bigint | null = null;
    if (other.kind === "int") {
      oLo = other.lo;
      oHi = other.hi;
    } else if (other.kind === "real") {
      const rOther = other as ExtendedRealDomain;
      if (rOther.lo.kind === "fin") {
        let c = rOther.lo.value.ceil();
        if (rOther.loOpen && rOther.lo.value.isInteger()) c += 1n;
        oLo = c;
      }
      if (rOther.hi.kind === "fin") {
        let f = rOther.hi.value.floor();
        if (rOther.hiOpen && rOther.hi.value.isInteger()) f -= 1n;
        oHi = f;
      }
    } else {
      return { kind: "empty" };
    }
    const lo = intDom.lo === null ? oLo : oLo === null ? intDom.lo : intDom.lo > oLo ? intDom.lo : oLo;
    const hi = intDom.hi === null ? oHi : oHi === null ? intDom.hi : intDom.hi < oHi ? intDom.hi : oHi;
    return makeIntDomain(lo, hi);
  }

  const ar = domainToRealExt(a);
  const br = domainToRealExt(b);
  if (!ar || !br) return { kind: "empty" };

  const cmpLo = cmpExt(ar.lo, br.lo);
  let lo: ExtVal;
  let loOpen: boolean;
  if (cmpLo > 0) {
    lo = ar.lo;
    loOpen = Boolean(ar.loOpen);
  } else if (cmpLo < 0) {
    lo = br.lo;
    loOpen = Boolean(br.loOpen);
  } else {
    lo = ar.lo;
    loOpen = Boolean(ar.loOpen || br.loOpen);
  }

  const cmpHi = cmpExt(ar.hi, br.hi);
  let hi: ExtVal;
  let hiOpen: boolean;
  if (cmpHi < 0) {
    hi = ar.hi;
    hiOpen = Boolean(ar.hiOpen);
  } else if (cmpHi > 0) {
    hi = br.hi;
    hiOpen = Boolean(br.hiOpen);
  } else {
    hi = ar.hi;
    hiOpen = Boolean(ar.hiOpen || br.hiOpen);
  }

  const unit = ar.unitDisplay ?? br.unitDisplay;
  const dim = ar.dimension ?? br.dimension;
  return makeRealDomain(lo, hi, loOpen, hiOpen, unit, dim);
}

/**
 * Converts a scalar value between two dimensionally compatible units using exact `Rational` arithmetic.
 * Returns `null` if either unit is unknown or their physical dimensions differ.
 */
export function convertUnitValue(
  value: Rational | number | string,
  fromUnit: string,
  toUnit: string,
  db?: QueryDB,
): { value: Rational; fromDimension: DimensionVector; toDimension: DimensionVector } | null {
  const fromInfo = resolveUnitWithFallback(fromUnit, db);
  const toInfo = resolveUnitWithFallback(toUnit, db);
  if (!fromInfo || !toInfo) return null;
  if (!areDimensionsEqual(fromInfo.dimension, toInfo.dimension)) return null;
  const r = parseRationalInput(value);
  if (!r || toInfo.scale.isZero()) return null;
  return {
    value: r.mul(fromInfo.scale).div(toInfo.scale),
    fromDimension: fromInfo.dimension,
    toDimension: toInfo.dimension,
  };
}

/**
 * Resolves the declared physical dimension and unit metadata of a SysML v2 feature in `db`
 * via explicit `unit` metadata, value expression `[unit]` annotations, or feature typing (`ISQ::*`).
 */
export function getFeatureUnitDimension(
  db: QueryDB,
  variableOrSymbol: string | SymbolEntry,
): FeatureUnitDimensionInfo | null {
  const evaluator = new SysML2ModelEvaluator(db);
  const sym =
    typeof variableOrSymbol === "string" ? resolveVariableSymbol(db, evaluator, variableOrSymbol) : variableOrSymbol;
  if (!sym) return null;

  // 1. Check explicit metadata["unit"]
  const metaUnit = sym.metadata?.["unit"];
  if (metaUnit) {
    const info = resolveUnitWithFallback(String(metaUnit), db);
    if (info) {
      return {
        dimension: info.dimension,
        unitDisplay: info.display,
        scale: info.scale,
        isExplicitUnit: true,
      };
    }
  }

  // 2. Check defining value expression (`= 500 [mm]`, `= 1.5 [kg]`)
  const exprText = extractFeatureValueExpressionText(db, sym);
  if (exprText) {
    const val = evaluator.evaluateExpression(exprText, sym);
    if (val.kind === "quantity") {
      return {
        dimension: val.dimension,
        unitDisplay: val.unitDisplay,
        scale: val.scale,
        isExplicitUnit: true,
      };
    }
    try {
      const ast = parseKermlExpression(exprText);
      if (ast.kind === "QuantityExpr") {
        const info = resolveUnitWithFallback(ast.unitText, db);
        if (info) {
          return {
            dimension: info.dimension,
            unitDisplay: info.display,
            scale: info.scale,
            isExplicitUnit: true,
          };
        }
      }
    } catch {
      // Ignore parse fallback
    }
  }

  // 3. Check feature typing (`attribute len : LengthValue;`, `: ISQ::MassValue`, etc.)
  const typeNames: string[] = [];
  for (const child of db.childrenOf(sym.id)) {
    if ((child.ruleName === "OwnedFeatureTyping" || child.ruleName === "FeatureTyping") && child.name) {
      typeNames.push(child.name);
    }
  }
  if (sym.metadata?.["typeSpecifier"]) {
    typeNames.push(String(sym.metadata["typeSpecifier"]));
  }
  if (sym.inherits) {
    for (const inh of sym.inherits) typeNames.push(inh);
  }

  for (const typeName of typeNames) {
    const cleaned = stripLeadingChars(typeName.trim(), ":~");
    const dim = resolveTypeDimension(db, cleaned);
    if (dim && !isDimensionless(dim)) {
      return {
        dimension: dim,
        unitDisplay: cleaned,
        scale: Rational.ONE,
        isExplicitUnit: false,
      };
    }
  }

  return null;
}

function resolveVariableSymbol(db: QueryDB, evaluator: SysML2ModelEvaluator, rawName: string): SymbolEntry | null {
  const normalized = rawName.trim();
  if (!normalized) return null;

  const direct = evaluator.resolveQualified(normalized);
  if (direct && !direct.resourceId?.startsWith("sysml2://stdlib/")) return direct;

  if (normalized.includes(".")) {
    const dottedToColons = normalized.replaceAll(".", "::");
    const byColons = evaluator.resolveQualified(dottedToColons);
    if (byColons && !byColons.resourceId?.startsWith("sysml2://stdlib/")) return byColons;

    // Resolve `part1.attr` where `attr` lives on `part1`'s definition
    const segs = normalized.split(".");
    let cur = evaluator.resolveQualified(segs[0]!);
    for (let i = 1; i < segs.length && cur; i++) {
      cur = evaluator.findMemberSymbol(cur, segs[i]!);
    }
    if (cur && !cur.resourceId?.startsWith("sysml2://stdlib/")) return cur;
  }

  const short = (normalized.includes("::") ? normalized.split("::").pop()! : normalized).split(".").pop()!;
  const hits = db
    .byName(short)
    .filter((s) => !s.resourceId?.startsWith("sysml2://stdlib/") && !REFERENCE_ONLY_RULES.has(s.ruleName));
  if (hits.length === 0) return null;
  return hits.find((h) => h.ruleName === "AttributeUsage" || h.ruleName === "DefaultReferenceUsage") ?? hits[0]!;
}

interface ParsedBindingDomain {
  binding: ExternalPolyglotBinding;
  domain: ExtendedDomain;
  unitInfo: ExactUnitInfo | null;
}

function parseExternalBindingToSiDomain(
  db: QueryDB,
  binding: ExternalPolyglotBinding,
): ParsedBindingDomain | { error: string } {
  const unitInfo = binding.unit ? resolveUnitWithFallback(binding.unit, db) : null;

  if (binding.value !== undefined) {
    if (typeof binding.value === "boolean") {
      return {
        binding,
        domain: { kind: "bool", canBeTrue: binding.value, canBeFalse: !binding.value },
        unitInfo,
      };
    }
    if (typeof binding.value === "string") {
      const trimmed = binding.value.trim();
      if (trimmed === "true" || trimmed === "TRUE") {
        return { binding, domain: { kind: "bool", canBeTrue: true, canBeFalse: false }, unitInfo };
      }
      if (trimmed === "false" || trimmed === "FALSE") {
        return { binding, domain: { kind: "bool", canBeTrue: false, canBeFalse: true }, unitInfo };
      }
      if (trimmed.includes("::")) {
        const sep = trimmed.lastIndexOf("::");
        return {
          binding,
          domain: {
            kind: "enum",
            typeName: trimmed.slice(0, sep),
            literals: new Set([trimmed.slice(sep + 2)]),
          },
          unitInfo,
        };
      }
    }
    const r = parseRationalInput(binding.value as PolyglotBoundInput);
    if (!r) {
      return { error: `Invalid numeric scalar value '${String(binding.value)}' for '${binding.variable}'` };
    }
    const scaled = unitInfo ? r.mul(unitInfo.scale) : r;
    const finVal: ExtVal = { kind: "fin", value: scaled };
    const siDisp = unitInfo && !isDimensionless(unitInfo.dimension) ? makeSiUnitDisplay(unitInfo.dimension) : undefined;
    return {
      binding,
      domain: makeRealDomain(finVal, finVal, false, false, siDisp, unitInfo?.dimension),
      unitInfo,
    };
  }

  const rawLo = parseExtBound(binding.lo, NEG_INF);
  const rawHi = parseExtBound(binding.hi, POS_INF);
  if (!rawLo || !rawHi) {
    return { error: `Invalid interval bounds for '${binding.variable}'` };
  }
  const lo = unitInfo ? scaleExtVal(rawLo, unitInfo.scale) : rawLo;
  const hi = unitInfo ? scaleExtVal(rawHi, unitInfo.scale) : rawHi;
  const siDisp = unitInfo && !isDimensionless(unitInfo.dimension) ? makeSiUnitDisplay(unitInfo.dimension) : undefined;
  return {
    binding,
    domain: makeRealDomain(lo, hi, Boolean(binding.loOpen), Boolean(binding.hiOpen), siDisp, unitInfo?.dimension),
    unitInfo,
  };
}

interface ExtractedModelConstraint {
  id: string;
  name: string;
  elementType: string;
  asserted: boolean;
  startOffset: number;
  endOffset: number;
  expression: string;
  scope: SymbolEntry;
  ast: SysML2ExprAst;
  vars: SmtFreeVarInfo[];
  enumValueMap: Map<string, string>;
  hasOverApproximatedVar: boolean;
  overApproximatedVarNames: Set<string>;
  evalVerdict: ConstraintVerdict;
  evalReason?: string | undefined;
  evalBindings: Record<string, SysML2Value>;
}

interface ModelCollection {
  evaluator: SysML2ModelEvaluator;
  constraints: ExtractedModelConstraint[];
  varInfoByDisplay: Map<string, SmtFreeVarInfo>;
  initialSysmlDomains: Map<string, ExtendedDomain>;
  overApproximatedVars: Set<string>;
}

function collectModelConstraintsAndDomains(db: QueryDB, scopeFilter?: string): ModelCollection {
  const evaluator = new SysML2ModelEvaluator(db);
  const constraints: ExtractedModelConstraint[] = [];
  const varInfoByDisplay = new Map<string, SmtFreeVarInfo>();
  const initialSysmlDomains = new Map<string, ExtendedDomain>();
  const overApproximatedVars = new Set<string>();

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
    if (scopeFilter) {
      const fqn = evaluator.getQualifiedName(sym);
      if (!fqn.includes(scopeFilter)) continue;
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
    const trans = translateConstraintToSmtLib(db, expr, sym);

    let vars: SmtFreeVarInfo[] = [];
    let enumValueMap = new Map<string, string>();
    let hasOverApproximatedVar = false;
    const localOverApprox = new Set<string>();

    if (trans.ok) {
      vars = trans.vars;
      enumValueMap = trans.enumValueMap;
      hasOverApproximatedVar = trans.hasOverApproximatedVar;
      for (const ov of trans.overApproximatedVarNames) {
        localOverApprox.add(ov);
        overApproximatedVars.add(ov);
      }
      const freeVarNames = new Set(trans.vars.map((v) => v.display));
      if (Object.keys(evalRes.bindings).length > 0) {
        ast = inlineBindingsInAstLocal(ast, evalRes.bindings, freeVarNames);
      }
      for (const v of trans.vars) {
        if (!varInfoByDisplay.has(v.display)) {
          varInfoByDisplay.set(v.display, v);
        }
        if (!initialSysmlDomains.has(v.display)) {
          if (v.sort.kind === "bool") {
            initialSysmlDomains.set(v.display, { kind: "bool", canBeTrue: true, canBeFalse: true });
          } else if (v.sort.kind === "int") {
            initialSysmlDomains.set(v.display, {
              kind: "int",
              lo: v.sort.lowerBound !== undefined ? BigInt(v.sort.lowerBound) : null,
              hi: null,
            });
          } else if (v.sort.kind === "enum") {
            initialSysmlDomains.set(v.display, {
              kind: "enum",
              typeName: v.sort.enumTypeName,
              literals: new Set(v.sort.literals),
            });
          }
        }
      }
    }

    constraints.push({
      id,
      name: sym.name && sym.name !== "<anonymous>" ? sym.name : "<anonymous>",
      elementType: sym.ruleName,
      asserted,
      startOffset: sym.startOffset,
      endOffset: sym.endOffset,
      expression: expr,
      scope: sym,
      ast,
      vars,
      enumValueMap,
      hasOverApproximatedVar,
      overApproximatedVarNames: localOverApprox,
      evalVerdict: evalRes.verdict,
      ...(evalRes.reason ? { evalReason: evalRes.reason } : {}),
      evalBindings: evalRes.bindings,
    });
  }

  return { evaluator, constraints, varInfoByDisplay, initialSysmlDomains, overApproximatedVars };
}

function valueToAstLocal(val: SysML2Value): SysML2ExprAst | null {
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

function inlineBindingsInAstLocal(
  node: SysML2ExprAst,
  bindings: Readonly<Record<string, SysML2Value>>,
  freeVarNames: ReadonlySet<string>,
): SysML2ExprAst {
  switch (node.kind) {
    case "Identifier": {
      if (!freeVarNames.has(node.name) && Object.prototype.hasOwnProperty.call(bindings, node.name)) {
        const rep = valueToAstLocal(bindings[node.name]!);
        if (rep) return rep;
      }
      return node;
    }
    case "UnaryExpr":
      return { ...node, operand: inlineBindingsInAstLocal(node.operand, bindings, freeVarNames) };
    case "BinaryExpr":
      return {
        ...node,
        left: inlineBindingsInAstLocal(node.left, bindings, freeVarNames),
        right: inlineBindingsInAstLocal(node.right, bindings, freeVarNames),
      };
    case "ConditionalExpr":
      return {
        ...node,
        condition: inlineBindingsInAstLocal(node.condition, bindings, freeVarNames),
        thenExpr: inlineBindingsInAstLocal(node.thenExpr, bindings, freeVarNames),
        elseExpr: inlineBindingsInAstLocal(node.elseExpr, bindings, freeVarNames),
      };
    case "QuantityExpr":
      return { ...node, expr: inlineBindingsInAstLocal(node.expr, bindings, freeVarNames) };
    default:
      return node;
  }
}

/** Resolves all constraint-level variable names matched by an `ExternalPolyglotBinding`. */
function matchBindingToConstraintVars(
  db: QueryDB,
  evaluator: SysML2ModelEvaluator,
  bindingVar: string,
  allConstraintVars: ReadonlySet<string>,
  allBindingVars: ReadonlySet<string>,
): string[] {
  const matched = new Set<string>();
  const trimmed = bindingVar.trim();
  const dotted = trimmed.replaceAll("::", ".");
  const short = (trimmed.includes("::") ? trimmed.split("::").pop()! : trimmed).split(".").pop()!;

  if (allConstraintVars.has(trimmed)) matched.add(trimmed);
  if (allConstraintVars.has(dotted)) matched.add(dotted);

  const sym = resolveVariableSymbol(db, evaluator, trimmed);
  if (sym) {
    const fqn = evaluator.getQualifiedName(sym);
    const fqnDotted = fqn.replaceAll("::", ".");
    if (allConstraintVars.has(fqn)) matched.add(fqn);
    if (allConstraintVars.has(fqnDotted)) matched.add(fqnDotted);
    const parent = sym.parentId !== null ? db.symbol(sym.parentId) : undefined;
    if (parent && sym.name) {
      const partDot = `${parent.name}.${sym.name}`;
      if (allConstraintVars.has(partDot)) matched.add(partDot);
    }
  }

  for (const cv of allConstraintVars) {
    if (cv === short && !allBindingVars.has(`${cv}:conflict`)) {
      // Match short variable name if it resolves to the same symbol or no exact override exists
      if (!sym || resolveVariableSymbol(db, evaluator, cv)?.id === sym.id || !allBindingVars.has(cv)) {
        matched.add(cv);
      }
    } else if (cv.endsWith(`.${short}`) && !trimmed.includes(".") && !trimmed.includes("::")) {
      matched.add(cv);
    } else if (dotted !== short && (cv === dotted || dotted.endsWith(`.${cv}`))) {
      matched.add(cv);
    }
  }

  // Always preserve the binding's own variable key so callers inspecting sysmlDomains by binding name see it
  matched.add(trimmed);
  return Array.from(matched);
}

interface PolyglotSeedState {
  siDomains: Map<string, ExtendedDomain>;
  dimensionConflicts: DimensionConflict[];
  parsedBindings: Array<{
    binding: ExternalPolyglotBinding;
    keys: string[];
    parsed: ParsedBindingDomain;
  }>;
  boundKeys: Set<string>;
}

function seedPolyglotDomains(
  db: QueryDB,
  collection: ModelCollection,
  externalBindings: readonly ExternalPolyglotBinding[],
): PolyglotSeedState {
  const { evaluator, varInfoByDisplay, initialSysmlDomains } = collection;
  const siDomains = new Map<string, ExtendedDomain>(initialSysmlDomains);
  const dimensionConflicts: DimensionConflict[] = [];
  const parsedBindings: PolyglotSeedState["parsedBindings"] = [];
  const boundKeys = new Set<string>();

  const allConstraintVars = new Set<string>(varInfoByDisplay.keys());
  for (const c of collection.constraints) {
    collectAstVarNames(c.ast, allConstraintVars);
  }
  const allBindingNames = new Set(externalBindings.map((b) => b.variable.trim()));

  // Track external dimensions per canonical variable key to detect cross-domain conflicts too
  const seenVarDim = new Map<string, { dim: DimensionVector; unit: string }>();

  // Seed constant SysML v2 attribute definitions into initial SI domains so contradictions are caught
  for (const sym of db.allEntries()) {
    if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
    if (sym.ruleName !== "AttributeUsage" && sym.ruleName !== "DefaultReferenceUsage") continue;
    if (!sym.name || sym.name === "<anonymous>") continue;
    const exprText = extractFeatureValueExpressionText(db, sym);
    if (!exprText) continue;
    const val = evaluator.evaluateExpression(exprText, sym);
    let sysmlDom: ExtendedDomain | null = null;
    if (val.kind === "boolean") {
      sysmlDom = { kind: "bool", canBeTrue: val.value, canBeFalse: !val.value };
    } else if (val.kind === "integer") {
      sysmlDom = { kind: "int", lo: val.value, hi: val.value };
    } else if (val.kind === "rational") {
      const f: ExtVal = { kind: "fin", value: val.value };
      sysmlDom = makeRealDomain(f, f);
    } else if (val.kind === "quantity" && typeof val.magnitude !== "number") {
      const siVal = val.magnitude.mul(val.scale);
      const f: ExtVal = { kind: "fin", value: siVal };
      const disp = isDimensionless(val.dimension) ? undefined : makeSiUnitDisplay(val.dimension);
      sysmlDom = makeRealDomain(f, f, false, false, disp, val.dimension);
    }
    if (sysmlDom) {
      const fqn = evaluator.getQualifiedName(sym);
      for (const k of [sym.name, fqn, fqn.replaceAll("::", ".")]) {
        if (allConstraintVars.has(k) || allBindingNames.has(k)) {
          const prev = siDomains.get(k);
          siDomains.set(k, prev ? intersectPolyglotDomains(prev, sysmlDom) : sysmlDom);
        }
      }
    }
  }

  for (const binding of externalBindings) {
    const parsed = parseExternalBindingToSiDomain(db, binding);
    if ("error" in parsed) continue;

    const keys = matchBindingToConstraintVars(db, evaluator, binding.variable, allConstraintVars, allBindingNames);

    // Check dimensional compatibility against SysML v2 declaration & constraint unit hints
    const sysmlDimInfo = getFeatureUnitDimension(db, binding.variable);
    let constraintUnitDim: { dimension: DimensionVector; unitDisplay: string } | null = null;
    for (const k of keys) {
      const vInfo = varInfoByDisplay.get(k);
      if (vInfo?.unitDimension) {
        constraintUnitDim = {
          dimension: vInfo.unitDimension,
          unitDisplay: vInfo.writtenUnitDisplay ?? vInfo.unitDisplay ?? makeSiUnitDisplay(vInfo.unitDimension),
        };
        break;
      }
    }
    const effectiveSysmlDim =
      sysmlDimInfo ?? (constraintUnitDim ? { ...constraintUnitDim, isExplicitUnit: true } : null);

    let hasConflict = false;
    if (binding.unit) {
      if (!parsed.unitInfo) {
        dimensionConflicts.push({
          variable: binding.variable,
          sysmlUnit: effectiveSysmlDim?.unitDisplay ?? "unknown",
          externalUnit: binding.unit,
          message: `Unknown external unit '${binding.unit}' for '${binding.variable}'`,
          sourceDomain: binding.sourceDomain,
          sourceElement: binding.sourceElement,
        });
        hasConflict = true;
      } else if (
        effectiveSysmlDim &&
        (!isDimensionless(effectiveSysmlDim.dimension) || effectiveSysmlDim.isExplicitUnit) &&
        !areDimensionsEqual(effectiveSysmlDim.dimension, parsed.unitInfo.dimension)
      ) {
        dimensionConflicts.push({
          variable: binding.variable,
          sysmlUnit: effectiveSysmlDim.unitDisplay,
          externalUnit: binding.unit,
          message: `Dimension conflict for '${binding.variable}': SysML v2 declares '${effectiveSysmlDim.unitDisplay}' (${formatDimension(effectiveSysmlDim.dimension)}) whereas ${binding.sourceDomain ?? "external"} provides '${binding.unit}' (${formatDimension(parsed.unitInfo.dimension)})`,
          sourceDomain: binding.sourceDomain,
          sourceElement: binding.sourceElement,
        });
        hasConflict = true;
      } else {
        for (const k of keys) {
          const prevDim = seenVarDim.get(k);
          if (prevDim && !areDimensionsEqual(prevDim.dim, parsed.unitInfo.dimension)) {
            dimensionConflicts.push({
              variable: binding.variable,
              sysmlUnit: prevDim.unit,
              externalUnit: binding.unit,
              message: `Cross-domain dimension conflict for '${binding.variable}': '${prevDim.unit}' (${formatDimension(prevDim.dim)}) vs '${binding.unit}' (${formatDimension(parsed.unitInfo.dimension)})`,
              sourceDomain: binding.sourceDomain,
              sourceElement: binding.sourceElement,
            });
            hasConflict = true;
            break;
          }
        }
      }
    }

    if (hasConflict) continue;

    if (parsed.unitInfo) {
      for (const k of keys) {
        seenVarDim.set(k, { dim: parsed.unitInfo.dimension, unit: binding.unit! });
      }
    }

    parsedBindings.push({ binding, keys, parsed });
    for (const k of keys) {
      boundKeys.add(k);
      const prev = siDomains.get(k);
      siDomains.set(k, prev ? intersectPolyglotDomains(prev, parsed.domain) : parsed.domain);
    }
  }

  return { siDomains, dimensionConflicts, parsedBindings, boundKeys };
}

function collectAstVarNames(node: SysML2ExprAst, out: Set<string>): void {
  if (node.kind === "Identifier") {
    if (!node.name.includes("::")) out.add(node.name);
  } else if (node.kind === "UnaryExpr") {
    collectAstVarNames(node.operand, out);
  } else if (node.kind === "BinaryExpr") {
    collectAstVarNames(node.left, out);
    collectAstVarNames(node.right, out);
  } else if (node.kind === "QuantityExpr") {
    collectAstVarNames(node.expr, out);
  } else if (node.kind === "ConditionalExpr") {
    collectAstVarNames(node.condition, out);
    collectAstVarNames(node.thenExpr, out);
    collectAstVarNames(node.elseExpr, out);
  } else if (node.kind === "CallExpr") {
    for (const a of node.args) collectAstVarNames(a, out);
  }
}

function preserveOpenEndpointsAndUnits(
  propagated: Map<string, PropagatedDomain>,
  seeded: ReadonlyMap<string, ExtendedDomain>,
): Map<string, ExtendedDomain> {
  const out = new Map<string, ExtendedDomain>();
  for (const [k, d] of propagated) {
    const s = seeded.get(k);
    if (d.kind === "real" && s?.kind === "real") {
      const sExt = s as ExtendedRealDomain;
      const loOpen = Boolean(sExt.loOpen && cmpExt(d.lo, sExt.lo) === 0);
      const hiOpen = Boolean(sExt.hiOpen && cmpExt(d.hi, sExt.hi) === 0);
      out.set(
        k,
        makeRealDomain(d.lo, d.hi, loOpen, hiOpen, d.unitDisplay ?? s.unitDisplay, d.dimension ?? s.dimension),
      );
    } else {
      out.set(k, d);
    }
  }
  for (const [k, s] of seeded) {
    if (!out.has(k)) out.set(k, s);
  }
  return out;
}

function projectDomainToUnit(
  dom: ExtendedDomain,
  targetUnitDisplay: string,
  targetScale: Rational,
  targetDim?: DimensionVector,
): PropagatedDomain {
  if (dom.kind !== "real") return dom;
  const { loOpen: _loOpen, hiOpen: _hiOpen, ...base } = dom as ExtendedRealDomain;
  const convLo = divideExtVal(dom.lo, targetScale);
  const convHi = divideExtVal(dom.hi, targetScale);
  return {
    ...base,
    lo: convLo,
    hi: convHi,
    unitDisplay: targetUnitDisplay,
    ...((targetDim ?? dom.dimension) ? { dimension: targetDim ?? dom.dimension } : {}),
  };
}

function formatDomainsForOutput(
  db: QueryDB,
  siDomains: ReadonlyMap<string, ExtendedDomain>,
  varInfoByDisplay: ReadonlyMap<string, SmtFreeVarInfo>,
  valueUnits: "si" | "as-written",
): Map<string, PropagatedDomain> {
  const out = new Map<string, PropagatedDomain>();
  for (const [varName, dom] of siDomains) {
    if (dom.kind !== "real") {
      out.set(varName, dom);
      continue;
    }
    const { loOpen: _lo, hiOpen: _hi, ...cleanDom } = dom as ExtendedRealDomain;
    if (valueUnits === "as-written") {
      const vInfo = varInfoByDisplay.get(varName);
      if (vInfo?.writtenUnitDisplay && vInfo.writtenUnitScale && !vInfo.writtenUnitScale.equals(Rational.ONE)) {
        out.set(
          varName,
          projectDomainToUnit(
            dom,
            vInfo.writtenUnitDisplay,
            vInfo.writtenUnitScale,
            vInfo.unitDimension ?? dom.dimension,
          ),
        );
        continue;
      }
      const featUnit = getFeatureUnitDimension(db, varName);
      if (featUnit?.isExplicitUnit && featUnit.scale && !featUnit.scale.equals(Rational.ONE)) {
        out.set(varName, projectDomainToUnit(dom, featUnit.unitDisplay, featUnit.scale, featUnit.dimension));
        continue;
      }
    }
    out.set(varName, cleanDom);
  }
  return out;
}

function buildTightenedExternalBounds(
  parsedBindings: PolyglotSeedState["parsedBindings"],
  siDomains: ReadonlyMap<string, ExtendedDomain>,
): TightenedExternalBound[] {
  const out: TightenedExternalBound[] = [];
  for (const item of parsedBindings) {
    const { binding, keys, parsed } = item;
    let combined: ExtendedDomain = parsed.domain;
    for (const k of keys) {
      const post = siDomains.get(k);
      if (post) {
        combined = intersectPolyglotDomains(combined, post);
      }
    }
    let projected: PropagatedDomain;
    if (combined.kind === "real" && binding.unit && parsed.unitInfo) {
      projected = projectDomainToUnit(combined, binding.unit, parsed.unitInfo.scale, parsed.unitInfo.dimension);
    } else if (combined.kind === "real") {
      const { loOpen: _lo, hiOpen: _hi, ...clean } = combined as ExtendedRealDomain;
      projected = clean;
    } else {
      projected = combined;
    }

    out.push({
      name: binding.variable,
      ...(binding.sourceDomain ? { sourceDomain: binding.sourceDomain } : {}),
      ...(binding.sourceElement ? { sourceElement: binding.sourceElement } : {}),
      domain: projected,
      ...(binding.unit ? { convertedToExternalUnit: binding.unit } : {}),
    });
  }
  return out;
}

function collectEmptyDomainNames(domains: ReadonlyMap<string, ExtendedDomain>): string[] {
  const empty: string[] = [];
  for (const [k, d] of domains) {
    if (d.kind === "empty") empty.push(k);
  }
  return empty;
}

function runPolyglotPropagationCore(
  db: QueryDB,
  collection: ModelCollection,
  externalBindings: readonly ExternalPolyglotBinding[],
  options: PolyglotIntervalPropagationOptions = {},
): {
  siDomains: Map<string, ExtendedDomain>;
  sysmlDomains: Map<string, PropagatedDomain>;
  tightenedExternalBounds: TightenedExternalBound[];
  dimensionConflicts: DimensionConflict[];
  emptyDomains: string[];
  verdicts: PolyglotConstraintVerdict[];
} {
  const seed = seedPolyglotDomains(db, collection, externalBindings);

  // Any variable enclosed by an external/oracle binding is no longer an unconstrained over-approximation
  const effectiveOverApprox = new Set<string>();
  for (const ov of collection.overApproximatedVars) {
    if (!seed.boundKeys.has(ov)) effectiveOverApprox.add(ov);
  }

  const propInputs: IntervalConstraintInput[] = collection.constraints.map((c) => ({
    id: c.id,
    name: c.name,
    expression: c.expression,
    ast: c.ast,
    asserted: c.asserted,
  }));

  const propRes = propagateIntervalDomains(propInputs, seed.siDomains, effectiveOverApprox, options.maxPasses ?? 64);
  const siDomains = preserveOpenEndpointsAndUnits(propRes.domains, seed.siDomains);

  const valueUnits = options.valueUnits ?? "si";
  const sysmlDomains = formatDomainsForOutput(db, siDomains, collection.varInfoByDisplay, valueUnits);
  const tightenedExternalBounds = buildTightenedExternalBounds(seed.parsedBindings, siDomains);
  const emptyDomains = collectEmptyDomainNames(siDomains);

  const nameById = new Map(collection.constraints.map((c) => [c.id, c.name]));
  const verdicts: PolyglotConstraintVerdict[] = propRes.verdicts.map((v) => ({
    ...v,
    ...(nameById.get(v.id) ? { name: nameById.get(v.id) } : {}),
  }));

  return {
    siDomains,
    sysmlDomains,
    tightenedExternalBounds,
    dimensionConflicts: seed.dimensionConflicts,
    emptyDomains,
    verdicts,
  };
}

/**
 * Converts cross-language {@link ExternalPolyglotBinding} entries into canonical SI
 * `PropagatedDomain` intervals using exact `Rational` arithmetic, checks physical unit
 * dimensions against SysML v2 declarations in `db`, runs bidirectional constraint
 * propagation, and projects tightened bounds back to external units.
 */
export function propagatePolyglotIntervals(
  db: QueryDB,
  externalBindings: readonly ExternalPolyglotBinding[],
  options: PolyglotIntervalPropagationOptions = {},
): PolyglotIntervalPropagationResult {
  const collection = collectModelConstraintsAndDomains(db, options.scopeFilter);
  const core = runPolyglotPropagationCore(db, collection, externalBindings, options);
  return {
    sysmlDomains: core.sysmlDomains,
    tightenedExternalBounds: core.tightenedExternalBounds,
    dimensionConflicts: core.dimensionConflicts,
    emptyDomains: core.emptyDomains,
    verdicts: core.verdicts,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Tier 1 / Tier 2 Helpers for Constraints & `satisfy` Claims
// ─────────────────────────────────────────────────────────────────────

function domainToExactSysML2Value(
  dom: ExtendedDomain,
  unitInfo: ExactUnitInfo | null,
  originalUnit?: string,
): SysML2Value | null {
  if (dom.kind === "bool") {
    if (dom.canBeTrue && !dom.canBeFalse) return { kind: "boolean", value: true };
    if (!dom.canBeTrue && dom.canBeFalse) return { kind: "boolean", value: false };
    return null;
  }
  if (dom.kind === "enum" && dom.literals.size === 1) {
    const lit = Array.from(dom.literals)[0]!;
    return { kind: "enum", typeName: dom.typeName, literal: lit };
  }
  if (dom.kind === "int" && dom.lo !== null && dom.lo === dom.hi) {
    return { kind: "integer", value: dom.lo };
  }
  if (dom.kind === "real" && dom.lo.kind === "fin" && dom.hi.kind === "fin" && dom.lo.value.equals(dom.hi.value)) {
    const r = dom.lo.value;
    if (unitInfo) {
      const mag = r.div(unitInfo.scale);
      return {
        kind: "quantity",
        magnitude: mag,
        dimension: unitInfo.dimension,
        scale: unitInfo.scale,
        unitDisplay: originalUnit ?? unitInfo.display,
      };
    }
    return normalizeNumericScalar(r);
  }
  return null;
}

function buildSingletonLocals(
  db: QueryDB,
  seed: PolyglotSeedState,
  siDomains: ReadonlyMap<string, ExtendedDomain>,
): Record<string, SysML2Value> {
  const locals: Record<string, SysML2Value> = {};
  const unitByVar = new Map<string, { unitInfo: ExactUnitInfo | null; rawUnit?: string }>();
  for (const item of seed.parsedBindings) {
    for (const k of item.keys) {
      unitByVar.set(k, {
        unitInfo: item.parsed.unitInfo,
        ...(item.binding.unit ? { rawUnit: item.binding.unit } : {}),
      });
    }
  }
  for (const [k, dom] of siDomains) {
    const u = unitByVar.get(k);
    let unitInfo = u?.unitInfo ?? null;
    let rawUnit = u?.rawUnit;
    if (!unitInfo && dom.kind === "real" && dom.unitDisplay) {
      unitInfo = resolveUnitWithFallback(dom.unitDisplay, db);
      rawUnit = dom.unitDisplay;
    }
    const val = domainToExactSysML2Value(dom, unitInfo, rawUnit);
    if (val) locals[k] = val;
  }
  return locals;
}

// ── Polynomial / NRA Extraction for Tier 2 Sound Validity & Unsat ───

interface PolyTermData {
  coeff: number;
  degrees: Map<string, number>;
}

function mergePolyTerms(terms: PolyTermData[]): PolyTermData[] {
  const acc = new Map<string, PolyTermData>();
  for (const t of terms) {
    if (Math.abs(t.coeff) < 1e-15) continue;
    const entries = Array.from(t.degrees.entries())
      .filter(([, d]) => d !== 0)
      .sort(([a], [b]) => a.localeCompare(b));
    const key = entries.map(([v, d]) => `${v}^${d}`).join("*");
    const prev = acc.get(key);
    if (prev) {
      prev.coeff += t.coeff;
      if (Math.abs(prev.coeff) < 1e-15) acc.delete(key);
    } else {
      acc.set(key, { coeff: t.coeff, degrees: new Map(entries) });
    }
  }
  return Array.from(acc.values());
}

function mulPolyTerms(a: PolyTermData[], b: PolyTermData[]): PolyTermData[] {
  const res: PolyTermData[] = [];
  for (const ta of a) {
    for (const tb of b) {
      const degs = new Map<string, number>(ta.degrees);
      for (const [v, d] of tb.degrees) {
        degs.set(v, (degs.get(v) ?? 0) + d);
      }
      res.push({ coeff: ta.coeff * tb.coeff, degrees: degs });
    }
  }
  return mergePolyTerms(res);
}

function astToPolyTermsLocal(node: SysML2ExprAst, db: QueryDB): PolyTermData[] | null {
  switch (node.kind) {
    case "NumberLiteral":
      return Math.abs(node.value) < 1e-15 ? [] : [{ coeff: node.value, degrees: new Map() }];
    case "BooleanLiteral":
      return node.value ? [{ coeff: 1, degrees: new Map() }] : [];
    case "Identifier":
      if (node.name.includes("::")) return null;
      return [{ coeff: 1, degrees: new Map([[node.name, 1]]) }];
    case "QuantityExpr": {
      const inner = astToPolyTermsLocal(node.expr, db);
      if (!inner) return null;
      const u = resolveUnitWithFallback(node.unitText, db);
      if (!u) return null;
      const s = u.scale.toNumber();
      return mergePolyTerms(inner.map((t) => ({ coeff: t.coeff * s, degrees: new Map(t.degrees) })));
    }
    case "UnaryExpr": {
      const sub = astToPolyTermsLocal(node.operand, db);
      if (!sub) return null;
      if (node.op === "+") return sub;
      if (node.op === "-") return sub.map((t) => ({ coeff: -t.coeff, degrees: new Map(t.degrees) }));
      return null;
    }
    case "BinaryExpr": {
      if (node.op === "+" || node.op === "-") {
        const l = astToPolyTermsLocal(node.left, db);
        const r = astToPolyTermsLocal(node.right, db);
        if (!l || !r) return null;
        const rSigned = node.op === "+" ? r : r.map((t) => ({ coeff: -t.coeff, degrees: new Map(t.degrees) }));
        return mergePolyTerms([...l, ...rSigned]);
      }
      if (node.op === "*") {
        const l = astToPolyTermsLocal(node.left, db);
        const r = astToPolyTermsLocal(node.right, db);
        if (!l || !r) return null;
        return mulPolyTerms(l, r);
      }
      if (node.op === "/") {
        const l = astToPolyTermsLocal(node.left, db);
        const r = astToPolyTermsLocal(node.right, db);
        if (!l || !r || r.some((t) => t.degrees.size > 0)) return null;
        const denom = r.reduce((s, t) => s + t.coeff, 0);
        if (Math.abs(denom) < 1e-15) return null;
        return mergePolyTerms(l.map((t) => ({ coeff: t.coeff / denom, degrees: new Map(t.degrees) })));
      }
      if (node.op === "^") {
        const base = astToPolyTermsLocal(node.left, db);
        const expTerms = astToPolyTermsLocal(node.right, db);
        if (!base || !expTerms || expTerms.some((t) => t.degrees.size > 0)) return null;
        const exp = expTerms.reduce((s, t) => s + t.coeff, 0);
        if (!Number.isInteger(exp) || exp < 0 || exp > 12) return null;
        let acc: PolyTermData[] = [{ coeff: 1, degrees: new Map() }];
        for (let k = 0; k < exp; k++) acc = mulPolyTerms(acc, base);
        return acc;
      }
      return null;
    }
    default:
      return null;
  }
}

interface NraAtom {
  lhsAst: SysML2ExprAst;
  op: "<=" | "<" | ">=" | ">" | "==";
  rhsAst: SysML2ExprAst;
}

function expandNraDnf(node: SysML2ExprAst, negated: boolean): NraAtom[][] | null {
  if (node.kind === "BooleanLiteral") {
    const val = negated ? !node.value : node.value;
    return val ? [[]] : [];
  }
  if (node.kind === "UnaryExpr" && node.op === "not") {
    return expandNraDnf(node.operand, !negated);
  }
  if (node.kind === "BinaryExpr") {
    if (node.op === "and" || node.op === "or" || node.op === "implies") {
      let effectiveOp: "and" | "or";
      let lNeg = negated;
      let rNeg = negated;
      if (node.op === "implies") {
        effectiveOp = negated ? "and" : "or";
        lNeg = !negated;
        rNeg = negated;
      } else {
        effectiveOp = negated ? (node.op === "and" ? "or" : "and") : node.op;
      }
      const lb = expandNraDnf(node.left, lNeg);
      const rb = expandNraDnf(node.right, rNeg);
      if (!lb || !rb) return null;
      if (effectiveOp === "or") return [...lb, ...rb].slice(0, 64);
      const prod: NraAtom[][] = [];
      for (const l of lb) {
        for (const r of rb) {
          prod.push([...l, ...r]);
          if (prod.length >= 64) return prod;
        }
      }
      return prod;
    }
    if (
      node.op === "<=" ||
      node.op === "<" ||
      node.op === ">=" ||
      node.op === ">" ||
      node.op === "==" ||
      node.op === "!="
    ) {
      let op = node.op;
      if (negated) {
        op = op === "<=" ? ">" : op === "<" ? ">=" : op === ">=" ? "<" : op === ">" ? "<=" : op === "==" ? "!=" : "==";
      }
      if (op === "!=") {
        return [
          [{ lhsAst: node.left, op: "<", rhsAst: node.right }],
          [{ lhsAst: node.left, op: ">", rhsAst: node.right }],
        ];
      }
      return [[{ lhsAst: node.left, op, rhsAst: node.right }]];
    }
  }
  return null;
}

function getFiniteBoundsForVar(varName: string, domains: ReadonlyMap<string, ExtendedDomain>): [number, number] | null {
  const dom = domains.get(varName);
  if (!dom) return null;
  if (dom.kind === "real" && dom.lo.kind === "fin" && dom.hi.kind === "fin") {
    return [dom.lo.value.toNumber(), dom.hi.value.toNumber()];
  }
  if (dom.kind === "int" && dom.lo !== null && dom.hi !== null) {
    return [Number(dom.lo), Number(dom.hi)];
  }
  return null;
}

function tryInProcessNraCheck(
  ast: SysML2ExprAst,
  domains: ReadonlyMap<string, ExtendedDomain>,
  db: QueryDB,
  requireFiniteBounds: boolean,
): { status: "sat" | "unsat" | "unknown"; model?: Record<string, number> | undefined } {
  const branches = expandNraDnf(ast, false);
  if (!branches) return { status: "unknown" };
  if (branches.length === 0) return { status: "unsat" };

  let sawUnknown = false;
  for (const branch of branches) {
    const polyConstraints: NRAPolynomialConstraint[] = [];
    const nraVars: Record<string, [number, number]> = {};
    let branchOk = true;

    for (const atom of branch) {
      const l = astToPolyTermsLocal(atom.lhsAst, db);
      const r = astToPolyTermsLocal(atom.rhsAst, db);
      if (!l || !r) {
        branchOk = false;
        break;
      }
      const diff = mergePolyTerms([...l, ...r.map((t) => ({ coeff: -t.coeff, degrees: new Map(t.degrees) }))]);
      const atomVars = new Set<string>();
      for (const t of diff) {
        for (const v of t.degrees.keys()) {
          atomVars.add(v);
          if (!nraVars[v]) {
            const fb = getFiniteBoundsForVar(v, domains);
            if (!fb && requireFiniteBounds) {
              branchOk = false;
              break;
            }
            nraVars[v] = fb ?? [-1e4, 1e4];
          }
        }
        if (!branchOk) break;
      }
      if (!branchOk) break;
      const pTerms = diff.map((t) => new Term(t.coeff, t.degrees));
      polyConstraints.push({
        polynomial: new Polynomial(pTerms, Array.from(atomVars)),
        op: atom.op,
      });
    }

    if (!branchOk) {
      sawUnknown = true;
      continue;
    }
    if (polyConstraints.length === 0) {
      return { status: "sat", model: {} };
    }
    const res = SysML2NRASolver.solve({ variables: nraVars, constraints: polyConstraints, tolerance: 1e-9 });
    if (res.status === "sat") {
      return { status: "sat", model: res.model };
    }
    if (res.status === "unknown") {
      sawUnknown = true;
    }
  }
  return sawUnknown ? { status: "unknown" } : { status: "unsat" };
}

function formatWitnessFromVars(
  rawWitness: Record<string, SysML2Value>,
  vars: readonly SmtFreeVarInfo[],
  valueUnits: "si" | "as-written",
): Record<string, SysML2Value> {
  const varMap = new Map(vars.map((v) => [v.display, v]));
  const out: Record<string, SysML2Value> = {};
  for (const [k, v] of Object.entries(rawWitness)) {
    const info = varMap.get(k);
    if (
      info &&
      valueUnits === "as-written" &&
      info.writtenUnitDisplay &&
      info.writtenUnitScale &&
      (v.kind === "integer" || v.kind === "rational" || v.kind === "approx" || v.kind === "quantity")
    ) {
      const r =
        v.kind === "quantity" ? toRational({ kind: "rational", value: v.magnitude as Rational }) : toRational(v);
      if (r) {
        const srcScale = v.kind === "quantity" ? v.scale : (info.unitScale ?? Rational.ONE);
        const scaled = r.mul(srcScale).div(info.writtenUnitScale);
        out[k] = {
          kind: "quantity",
          magnitude: scaled,
          dimension: info.unitDimension ?? DIMENSIONLESS,
          scale: info.writtenUnitScale,
          unitDisplay: info.writtenUnitDisplay,
        };
        continue;
      }
    }
    if (info?.unitDisplay && info.unitScale && (v.kind === "integer" || v.kind === "rational")) {
      const r = v.kind === "integer" ? new Rational(v.value, 1n, true) : v.value;
      out[k] = {
        kind: "quantity",
        magnitude: r,
        dimension: info.unitDimension ?? DIMENSIONLESS,
        scale: info.unitScale,
        unitDisplay: info.unitDisplay,
      };
      continue;
    }
    out[k] = v;
  }
  return out;
}

function solveAstWithTier2(
  db: QueryDB,
  ast: SysML2ExprAst,
  domains: ReadonlyMap<string, ExtendedDomain>,
  vars: readonly SmtFreeVarInfo[],
  enumValueMap: ReadonlyMap<string, string>,
  hasOverApproximatedVar: boolean,
  valueUnits: "si" | "as-written",
  coupledAssertedAsts: readonly SysML2ExprAst[] = [],
  coupledVars: readonly SmtFreeVarInfo[] = [],
): { verdict: ConstraintVerdict; reason?: string; solve: SolveOutcome } {
  const negAst: SysML2ExprAst = { kind: "UnaryExpr", op: "not", operand: ast };

  // 1. Exact LRA/LIA + Gomory cuts + finite Enum over current domains
  const negExact = tryInProcessExactLraLia(negAst, domains, vars, enumValueMap);
  if (negExact.status === "unsatisfiable") {
    return {
      verdict: "satisfied",
      reason: "tier2 (ExactLraSimplex): constraint holds for all values in seeded domains",
      solve: { status: "valid" },
    };
  }

  const posExact = tryInProcessExactLraLia(ast, domains, vars, enumValueMap);
  if (posExact.status === "unsatisfiable") {
    return {
      verdict: "violated",
      reason: "tier2 (ExactLraSimplex/Gomory): constraint is unsatisfiable under seeded domains",
      solve: { status: "unsatisfiable" },
    };
  }

  // 1b. Coupled multi-constraint exact LRA/LIA validity/unsat check when other asserted constraints are consistent
  if (coupledAssertedAsts.length > 0 && (negExact.status !== "unknown" || posExact.status !== "unknown")) {
    const mergedVarsMap = new Map<string, SmtFreeVarInfo>();
    for (const v of vars) mergedVarsMap.set(v.display, v);
    for (const v of coupledVars) if (!mergedVarsMap.has(v.display)) mergedVarsMap.set(v.display, v);
    const mergedVars = Array.from(mergedVarsMap.values());

    let coupledConj = coupledAssertedAsts[0]!;
    for (let i = 1; i < coupledAssertedAsts.length; i++) {
      coupledConj = { kind: "BinaryExpr", op: "and", left: coupledConj, right: coupledAssertedAsts[i]! };
    }
    const coupledSat = tryInProcessExactLraLia(coupledConj, domains, mergedVars, enumValueMap);
    if (coupledSat.status === "satisfiable") {
      const negCoupled: SysML2ExprAst = { kind: "BinaryExpr", op: "and", left: negAst, right: coupledConj };
      if (tryInProcessExactLraLia(negCoupled, domains, mergedVars, enumValueMap).status === "unsatisfiable") {
        return {
          verdict: "satisfied",
          reason: "tier2 (ExactLraSimplex): implied by coupled asserted constraints and seeded bounds",
          solve: { status: "valid" },
        };
      }
      const posCoupled: SysML2ExprAst = { kind: "BinaryExpr", op: "and", left: ast, right: coupledConj };
      if (tryInProcessExactLraLia(posCoupled, domains, mergedVars, enumValueMap).status === "unsatisfiable") {
        return {
          verdict: "violated",
          reason: "tier2 (ExactLraSimplex): contradicts coupled asserted constraints and seeded bounds",
          solve: { status: "unsatisfiable" },
        };
      }
    }
  }

  // 2. Nonlinear QF_NRA spatial branch-and-bound + Gröbner basis fallback
  if (negExact.status === "unknown" || posExact.status === "unknown") {
    const negNra = tryInProcessNraCheck(negAst, domains, db, true);
    if (negNra.status === "unsat") {
      return {
        verdict: "satisfied",
        reason: "tier2 (SysML2NRASolver): nonlinear constraint holds over entire seeded domain box",
        solve: { status: "valid" },
      };
    }
    const posNra = tryInProcessNraCheck(ast, domains, db, true);
    if (posNra.status === "unsat") {
      return {
        verdict: "violated",
        reason: "tier2 (SysML2NRASolver): nonlinear constraint is unsatisfiable over seeded domain box",
        solve: { status: "unsatisfiable" },
      };
    }
    if (!hasOverApproximatedVar && posNra.status === "sat" && posNra.model) {
      const witness: Record<string, SysML2Value> = {};
      for (const [k, val] of Object.entries(posNra.model)) {
        witness[k] = fromJsNumber(val);
      }
      return {
        verdict: "undecided",
        solve: { status: "satisfiable", witness: formatWitnessFromVars(witness, vars, valueUnits) },
      };
    }
  }

  if (hasOverApproximatedVar) {
    return {
      verdict: "undecided",
      solve: {
        status: "unknown",
        reason: "over-approximated defining expression cannot prove satisfiability",
      },
    };
  }

  if (posExact.status === "satisfiable") {
    return {
      verdict: "undecided",
      solve: { status: "satisfiable", witness: formatWitnessFromVars(posExact.witness, vars, valueUnits) },
    };
  }

  return {
    verdict: "undecided",
    solve: { status: "unknown", reason: "contingent or outside decidable in-process fragment" },
  };
}

// ─────────────────────────────────────────────────────────────────────
// Subject-Scoped `satisfy` Claim Re-Evaluation with Polyglot Domains
// ─────────────────────────────────────────────────────────────────────

function resolveSubjectDomain(
  evaluator: SysML2ModelEvaluator,
  subjectSym: SymbolEntry | null,
  varName: string,
  seed: PolyglotSeedState,
  siDomains: ReadonlyMap<string, ExtendedDomain>,
): ExtendedDomain | null {
  const parts = varName.split(".");
  const attrName = parts[parts.length - 1]!;
  if (subjectSym) {
    const subjFqn = evaluator.getQualifiedName(subjectSym);
    const subjDot = subjFqn.replaceAll("::", ".");
    const candidates = [`${subjectSym.name}.${attrName}`, `${subjFqn}::${attrName}`, `${subjDot}.${attrName}`];
    for (const t of evaluator.collectTypeChain(subjectSym)) {
      const tFqn = evaluator.getQualifiedName(t);
      candidates.push(`${t.name}.${attrName}`, `${tFqn}::${attrName}`);
    }
    for (const c of candidates) {
      if (siDomains.has(c)) return siDomains.get(c)!;
    }
    // Check bindings directly for member match when subject has no overriding binding
    for (const item of seed.parsedBindings) {
      const bv = item.binding.variable.trim();
      const bShort = (bv.includes("::") ? bv.split("::").pop()! : bv).split(".").pop()!;
      if (bShort === attrName && !bv.includes(".") && !bv.includes("::")) {
        return siDomains.get(bv) ?? item.parsed.domain;
      }
      if (candidates.includes(bv)) {
        return siDomains.get(bv) ?? item.parsed.domain;
      }
    }
  }
  if (siDomains.has(varName)) return siDomains.get(varName)!;
  return siDomains.get(attrName) ?? null;
}

function buildSubjectLocals(
  db: QueryDB,
  evaluator: SysML2ModelEvaluator,
  subjectSym: SymbolEntry | null,
  seed: PolyglotSeedState,
  siDomains: ReadonlyMap<string, ExtendedDomain>,
  exprAst: SysML2ExprAst,
): { locals: Record<string, SysML2Value>; scopedDomains: Map<string, ExtendedDomain> } {
  const vars = new Set<string>();
  collectAstVarNames(exprAst, vars);

  const locals: Record<string, SysML2Value> = {};
  const scopedDomains = new Map<string, ExtendedDomain>();
  const unitByKey = new Map<string, { unitInfo: ExactUnitInfo | null; rawUnit?: string }>();
  for (const item of seed.parsedBindings) {
    unitByKey.set(item.binding.variable.trim(), {
      unitInfo: item.parsed.unitInfo,
      ...(item.binding.unit ? { rawUnit: item.binding.unit } : {}),
    });
    for (const k of item.keys) {
      unitByKey.set(k, {
        unitInfo: item.parsed.unitInfo,
        ...(item.binding.unit ? { rawUnit: item.binding.unit } : {}),
      });
    }
  }

  for (const v of vars) {
    const dom = resolveSubjectDomain(evaluator, subjectSym, v, seed, siDomains);
    if (!dom) continue;
    scopedDomains.set(v, dom);
    let unitInfo: ExactUnitInfo | null = null;
    let rawUnit: string | undefined;
    if (unitByKey.has(v)) {
      unitInfo = unitByKey.get(v)!.unitInfo;
      rawUnit = unitByKey.get(v)!.rawUnit;
    } else if (dom.kind === "real" && dom.unitDisplay) {
      unitInfo = resolveUnitWithFallback(dom.unitDisplay, db);
      rawUnit = dom.unitDisplay;
    }
    const val = domainToExactSysML2Value(dom, unitInfo, rawUnit);
    if (val) {
      locals[v] = val;
      const short = v.split(".").pop()!;
      if (!(short in locals)) locals[short] = val;
    }
  }

  return { locals, scopedDomains };
}

function evaluateSatisfyClaimsWithPolyglot(
  db: QueryDB,
  evaluator: SysML2ModelEvaluator,
  baseClaims: readonly SatisfactionClaimReport[],
  seed: PolyglotSeedState,
  siDomains: ReadonlyMap<string, ExtendedDomain>,
  valueUnits: "si" | "as-written",
): {
  claims: SatisfactionClaimReport[];
  tier1Resolved: Array<{ id: string; name: string; verdict: ConstraintVerdict; reason: string }>;
  tier2Resolved: Array<{ id: string; name: string; verdict: ConstraintVerdict; reason: string }>;
} {
  const tier1Resolved: Array<{ id: string; name: string; verdict: ConstraintVerdict; reason: string }> = [];
  const tier2Resolved: Array<{ id: string; name: string; verdict: ConstraintVerdict; reason: string }> = [];

  const updatedClaims: SatisfactionClaimReport[] = baseClaims.map((claim) => {
    if (claim.verdict !== "undecided" || claim.traces.length === 0) {
      return claim;
    }

    const updatedTraces: SatisfactionTraceItem[] = [];
    let hasViolated = false;
    let hasUndecided = false;

    for (const trace of claim.traces) {
      if (trace.verdict !== "undecided") {
        updatedTraces.push(trace);
        if (trace.verdict === "violated") hasViolated = true;
        continue;
      }

      const ast = parseKermlExpression(trace.expression);
      const { locals, scopedDomains } = buildSubjectLocals(db, evaluator, claim.subjectSymbol, seed, siDomains, ast);

      // Tier 1a: Exact model-level evaluation with subject-scoped singleton external bindings
      if (Object.keys(locals).length > 0) {
        const evalRes = evaluator.evaluateConstraintExpression(trace.expression, trace.symbol, locals);
        if (evalRes.verdict !== "undecided") {
          const reason = `tier1 (ExactRational): ${evalRes.verdict} under polyglot subject bindings`;
          updatedTraces.push({
            ...trace,
            verdict: evalRes.verdict,
            bindings: { ...trace.bindings, ...evalRes.bindings, ...locals },
            reason,
          });
          if (evalRes.verdict === "violated") hasViolated = true;
          continue;
        }
      }

      // Tier 1b: Interval evaluation & propagation on trace expression
      if (scopedDomains.size > 0) {
        const prop = propagateIntervalDomains(
          [{ id: "trace", expression: trace.expression, ast, asserted: false }],
          scopedDomains,
        );
        const pv = prop.verdicts[0];
        if (pv && pv.verdict !== "undecided") {
          updatedTraces.push({
            ...trace,
            verdict: pv.verdict,
            bindings: { ...trace.bindings, ...locals },
            reason: `tier1 (IntervalPropagator): ${pv.reason}`,
          });
          if (pv.verdict === "violated") hasViolated = true;
          continue;
        }

        // Tier 2: Exact LRA/LIA/Enum/NRA check on trace expression
        const trans = translateConstraintToSmtLib(db, trace.expression, trace.symbol);
        const vars = trans.ok ? trans.vars : [];
        const enumMap = trans.ok ? trans.enumValueMap : new Map<string, string>();
        const t2 = solveAstWithTier2(db, ast, scopedDomains, vars, enumMap, false, valueUnits);
        if (t2.verdict !== "undecided") {
          updatedTraces.push({
            ...trace,
            verdict: t2.verdict,
            bindings: { ...trace.bindings, ...locals },
            reason: t2.reason ?? trace.reason,
          });
          if (t2.verdict === "violated") hasViolated = true;
          tier2Resolved.push({
            id: `claim_${claim.claimSymbol.id}`,
            name: claim.requirementName,
            verdict: t2.verdict,
            reason: t2.reason ?? "tier2 resolved satisfy trace",
          });
          continue;
        }
      }

      updatedTraces.push(trace);
      hasUndecided = true;
    }

    let rawVerdict: ConstraintVerdict = hasViolated ? "violated" : hasUndecided ? "undecided" : "satisfied";
    if (claim.negated) {
      if (rawVerdict === "satisfied") rawVerdict = "violated";
      else if (rawVerdict === "violated") rawVerdict = "satisfied";
    }

    if (rawVerdict !== "undecided") {
      const alreadyT2 = tier2Resolved.some((r) => r.id === `claim_${claim.claimSymbol.id}`);
      if (!alreadyT2) {
        tier1Resolved.push({
          id: `claim_${claim.claimSymbol.id}`,
          name: claim.requirementName,
          verdict: rawVerdict,
          reason: `satisfy claim '${claim.requirementName}' resolved to ${rawVerdict} via polyglot bindings`,
        });
      }
    }

    return {
      ...claim,
      verdict: rawVerdict,
      traces: updatedTraces,
    };
  });

  return { claims: updatedClaims, tier1Resolved, tier2Resolved };
}

// ─────────────────────────────────────────────────────────────────────
// Tiered CEGAR Waterfall Verification Loop
// ─────────────────────────────────────────────────────────────────────

function mergeExternalBindings(
  base: readonly ExternalPolyglotBinding[],
  incoming: readonly ExternalPolyglotBinding[],
): ExternalPolyglotBinding[] {
  return [...base, ...incoming];
}

function domainMapFingerprint(domains: ReadonlyMap<string, ExtendedDomain>): string {
  const keys = Array.from(domains.keys()).sort();
  return keys
    .map((k) => {
      const d = domains.get(k)!;
      if (d.kind === "empty") return `${k}:empty`;
      if (d.kind === "bool") return `${k}:bool(${d.canBeTrue},${d.canBeFalse})`;
      if (d.kind === "int") return `${k}:int(${d.lo ?? "-inf"},${d.hi ?? "+inf"})`;
      if (d.kind === "enum") return `${k}:enum(${Array.from(d.literals).sort().join(",")})`;
      const r = d as ExtendedRealDomain;
      const loStr = r.lo.kind === "fin" ? r.lo.value.format("exact") : r.lo.kind;
      const hiStr = r.hi.kind === "fin" ? r.hi.value.format("exact") : r.hi.kind;
      return `${k}:real(${r.loOpen ? "(" : "["}${loStr},${hiStr}${r.hiOpen ? ")" : "]"})`;
    })
    .join("|");
}

function serializeWitnessValues(raw?: Record<string, unknown>): Record<string, SysML2Value> {
  const out: Record<string, SysML2Value> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === "object" && "kind" in v) {
      out[k] = v as SysML2Value;
    } else if (typeof v === "boolean") {
      out[k] = { kind: "boolean", value: v };
    } else if (typeof v === "number") {
      out[k] = fromJsNumber(v);
    } else if (v instanceof Rational) {
      out[k] = normalizeNumericScalar(v);
    } else if (typeof v === "string") {
      const r = parseRationalInput(v);
      out[k] = r ? normalizeNumericScalar(r) : { kind: "string", value: v };
    }
  }
  return out;
}

/**
 * Runs the 3-Tier Polyglot CEGAR Verification Waterfall against a SysML v2 `QueryDB`:
 *
 * - **Tier 1:** Exact `Rational` + SI evaluator (`SysML2ModelEvaluator`) and bidirectional
 *   `IntervalPropagator` seeded with external + oracle-learned bindings.
 * - **Tier 2:** In-process `verifyModelConstraints` + `ExactLraSimplexSolver` (`QF_LRA`/`QF_LIA`
 *   Gomory cuts), finite `Enum`, and `SysML2NRASolver` (`QF_NRA`) with injected external range bounds.
 * - **Tier 3:** Pluggable `PolyglotOracle` verification loop discharging remaining `undecided`
 *   constraints or feeding back tightened `learnedBindings` until fixpoint or `maxIterations`.
 */
export async function runPolyglotCegarVerification(
  db: QueryDB,
  options: PolyglotCegarOptions = {},
): Promise<PolyglotCegarReport> {
  const maxIterations = Math.max(1, options.maxIterations ?? 5);
  const valueUnits = options.valueUnits ?? "si";
  const oracles = options.oracles ?? [];
  let activeBindings: ExternalPolyglotBinding[] = [...(options.externalBindings ?? [])];

  // Baseline Tier 2 report from smt-bridge for structural metadata, witness defaults, and satisfy claims
  const baselineReport = await verifyModelConstraints(db, {
    ranges: true,
    solve: true,
    backend: "in-process",
    scopeFilter: options.scopeFilter,
    valueUnits,
  });

  const collection = collectModelConstraintsAndDomains(db, options.scopeFilter);
  const baselineById = new Map(baselineReport.constraints.map((c) => [c.id, c]));
  const extractedById = new Map(collection.constraints.map((c) => [c.id, c]));

  // Mutable working state across CEGAR iterations; start from exact model-eval verdicts
  // so Tier 1 & Tier 2 accurately trace and check constraints under external/learned bounds.
  const reports: SolvedConstraintReport[] = collection.constraints.map((c) => {
    const base = baselineById.get(c.id);
    return {
      id: c.id,
      name: c.name,
      elementType: c.elementType,
      asserted: c.asserted,
      startOffset: c.startOffset,
      endOffset: c.endOffset,
      expression: c.expression,
      verdict: c.evalVerdict,
      ...(c.evalReason ? { reason: c.evalReason } : {}),
      bindings: base?.bindings ?? c.evalBindings,
    };
  });

  let claims: SatisfactionClaimReport[] = baselineReport.claims.map((c) => ({ ...c }));
  const tierTrace: CegarTierTraceEntry[] = [];
  let latestSiDomains = new Map<string, ExtendedDomain>();
  let latestSysmlDomains = new Map<string, PropagatedDomain>();
  let latestTightened: TightenedExternalBound[] = [];
  let latestConflicts: DimensionConflict[] = [];
  let latestEmpty: string[] = [];
  let prevFingerprint = "";
  let iterations = 0;

  for (let iter = 1; iter <= maxIterations; iter++) {
    iterations = iter;
    const seed = seedPolyglotDomains(db, collection, activeBindings);
    const propCore = runPolyglotPropagationCore(db, collection, activeBindings, {
      valueUnits,
      scopeFilter: options.scopeFilter,
    });

    latestSiDomains = propCore.siDomains;
    latestSysmlDomains = propCore.sysmlDomains;
    latestTightened = propCore.tightenedExternalBounds;
    latestConflicts = propCore.dimensionConflicts;
    latestEmpty = propCore.emptyDomains;

    const currentFingerprint = domainMapFingerprint(latestSiDomains);
    const domainsChanged = iter === 1 || currentFingerprint !== prevFingerprint;
    prevFingerprint = currentFingerprint;

    // ── TIER 1: Exact Rational + SI Evaluator + Bidirectional Interval Propagator ──
    const tier1Discharged: CegarTierTraceEntry["discharged"] = [];
    const verdictById = new Map(propCore.verdicts.map((v) => [v.id, v]));
    const singletonLocals = buildSingletonLocals(db, seed, latestSiDomains);

    for (const rep of reports) {
      const pv = verdictById.get(rep.id);
      if (rep.verdict === "satisfied" && pv?.verdict === "violated" && propCore.emptyDomains.length > 0) {
        rep.verdict = "violated";
        rep.reason = pv.reason;
        tier1Discharged.push({
          constraintId: rep.id,
          name: rep.name,
          verdict: "violated",
          reason: pv.reason,
        });
        continue;
      }
      if (rep.verdict !== "undecided") continue;
      if (pv && pv.verdict !== "undecided") {
        rep.verdict = pv.verdict;
        rep.reason = pv.reason;
        tier1Discharged.push({
          constraintId: rep.id,
          name: rep.name,
          verdict: pv.verdict,
          reason: pv.reason,
        });
        continue;
      }

      // Direct exact evaluation when all relevant external bindings are singletons
      if (Object.keys(singletonLocals).length > 0) {
        const ext = extractedById.get(rep.id);
        if (ext) {
          const evalRes = collection.evaluator.evaluateConstraintExpression(rep.expression, ext.scope, singletonLocals);
          if (evalRes.verdict !== "undecided") {
            rep.verdict = evalRes.verdict;
            rep.reason = `tier1 (ExactRational): evaluated to ${evalRes.verdict} with external bindings`;
            rep.bindings = { ...rep.bindings, ...evalRes.bindings, ...singletonLocals };
            tier1Discharged.push({
              constraintId: rep.id,
              name: rep.name,
              verdict: evalRes.verdict,
              reason: rep.reason,
            });
          }
        }
      }
    }

    // Re-evaluate undecided `satisfy` claims against Tier 1 + Tier 2 polyglot domains
    const claimEval = evaluateSatisfyClaimsWithPolyglot(
      db,
      collection.evaluator,
      claims,
      seed,
      latestSiDomains,
      valueUnits,
    );
    claims = claimEval.claims;
    for (const cr of claimEval.tier1Resolved) {
      tier1Discharged.push({
        constraintId: cr.id,
        name: cr.name,
        verdict: cr.verdict,
        reason: cr.reason,
      });
    }

    const narrowedVariables: string[] = [];
    for (const [k, d] of latestSiDomains) {
      if (d.kind === "empty" || d.kind === "bool" || d.kind === "enum") {
        narrowedVariables.push(k);
      } else if (d.kind === "int" && (d.lo !== null || d.hi !== null)) {
        narrowedVariables.push(k);
      } else if (d.kind === "real" && (d.lo.kind === "fin" || d.hi.kind === "fin")) {
        narrowedVariables.push(k);
      }
    }

    tierTrace.push({
      iteration: iter,
      tier: 1,
      engine: "ExactRational+IntervalPropagator",
      discharged: tier1Discharged,
      ...(narrowedVariables.length > 0 ? { narrowedVariables } : {}),
    });

    // ── TIER 2: In-Process SMT (ExactLraSimplex + Gomory + Finite Enum + SysML2NRASolver) ──
    const tier2Discharged: CegarTierTraceEntry["discharged"] = [];
    for (const cr of claimEval.tier2Resolved) {
      tier2Discharged.push({
        constraintId: cr.id,
        name: cr.name,
        verdict: cr.verdict,
        reason: cr.reason,
      });
    }

    const undecidedAfterTier1 = reports.filter((r) => r.verdict === "undecided");
    if (undecidedAfterTier1.length > 0) {
      for (const rep of undecidedAfterTier1) {
        const ext = extractedById.get(rep.id);
        if (!ext) continue;

        // Gather other consistent asserted linear constraints for coupled Tier 2 inference
        const coupledAsts: SysML2ExprAst[] = [];
        const coupledVars: SmtFreeVarInfo[] = [];
        for (const other of collection.constraints) {
          if (other.id === rep.id || !other.asserted) continue;
          const otherRep = reports.find((r) => r.id === other.id);
          if (otherRep?.verdict === "violated") continue;
          coupledAsts.push(other.ast);
          coupledVars.push(...other.vars);
        }

        const effectiveOverApprox = ext.hasOverApproximatedVar
          ? Array.from(ext.overApproximatedVarNames).some((ov) => !seed.boundKeys.has(ov))
          : false;

        const t2 = solveAstWithTier2(
          db,
          ext.ast,
          latestSiDomains,
          ext.vars,
          ext.enumValueMap,
          effectiveOverApprox,
          valueUnits,
          coupledAsts,
          coupledVars,
        );

        rep.solve = t2.solve;
        if (t2.verdict !== "undecided") {
          rep.verdict = t2.verdict;
          if (t2.reason) rep.reason = t2.reason;
          tier2Discharged.push({
            constraintId: rep.id,
            name: rep.name,
            verdict: t2.verdict,
            reason: t2.reason ?? "tier2 solved",
          });
        }
      }
    }

    if (undecidedAfterTier1.length > 0 || tier2Discharged.length > 0) {
      tierTrace.push({
        iteration: iter,
        tier: 2,
        engine: "InProcessSMT(ExactLraSimplex+Gomory+Enum+NRA)",
        discharged: tier2Discharged,
      });
    }

    // ── TIER 3: External Oracles & Counterexample-Guided Refinement ──
    const undecidedAfterTier2 = reports.filter((r) => r.verdict === "undecided");
    if (undecidedAfterTier2.length === 0 || oracles.length === 0) {
      break;
    }

    let anyOracleDischarged = false;
    const learnedThisIter: ExternalPolyglotBinding[] = [];
    const tier3Discharged: CegarTierTraceEntry["discharged"] = [];
    const oracleNames: string[] = [];

    for (const oracle of oracles) {
      const stillUndecided = reports.filter((r) => r.verdict === "undecided");
      if (stillUndecided.length === 0) break;
      oracleNames.push(`${oracle.name}(${oracle.domain})`);

      const res = await oracle.verify({
        undecidedConstraints: stillUndecided.map((c) => ({ ...c })),
        currentRanges: latestSysmlDomains,
      });

      if (res.discharged && res.discharged.length > 0) {
        for (const item of res.discharged) {
          const target = reports.find((r) => r.id === item.constraintId);
          if (!target || target.verdict !== "undecided") continue;
          if (item.verdict !== "undecided") {
            target.verdict = item.verdict;
            target.reason = `[${oracle.name}/${oracle.domain}] ${item.reason}`;
            if (item.witness) {
              target.solve = {
                status: item.verdict === "satisfied" ? "valid" : "unsatisfiable",
              };
              const serialized = serializeWitnessValues(item.witness);
              if (Object.keys(serialized).length > 0) {
                target.bindings = { ...target.bindings, ...serialized };
              }
            }
            anyOracleDischarged = true;
            tier3Discharged.push({
              constraintId: target.id,
              name: target.name,
              verdict: item.verdict,
              reason: target.reason,
            });
          }
        }
      }

      if (res.learnedBindings && res.learnedBindings.length > 0) {
        learnedThisIter.push(...res.learnedBindings);
      }
    }

    tierTrace.push({
      iteration: iter,
      tier: 3,
      engine: oracleNames.length > 0 ? oracleNames.join(", ") : "PolyglotOracle",
      discharged: tier3Discharged,
      learnedBindingsCount: learnedThisIter.length,
    });

    if (learnedThisIter.length === 0) {
      // No new learned intervals to refine Tier 1 / Tier 2; fixpoint reached
      if (!anyOracleDischarged || !domainsChanged) break;
      break;
    }

    // Check if learnedBindings actually tighten any domain or introduce a new bound
    const candidateBindings = mergeExternalBindings(activeBindings, learnedThisIter);
    const nextSeed = seedPolyglotDomains(db, collection, candidateBindings);
    const nextFingerprint = domainMapFingerprint(nextSeed.siDomains);
    const learnedTightened = nextFingerprint !== currentFingerprint;

    activeBindings = candidateBindings;
    if (!learnedTightened && !anyOracleDischarged) {
      break;
    }

    const remainingUndecided =
      reports.some((r) => r.verdict === "undecided") || claims.some((c) => c.verdict === "undecided");
    if (!remainingUndecided) {
      // One more quick Tier 1/2 check isn't needed if nothing remains undecided, unless domains tightened for report output
      const finalCore = runPolyglotPropagationCore(db, collection, activeBindings, {
        valueUnits,
        scopeFilter: options.scopeFilter,
      });
      latestSysmlDomains = finalCore.sysmlDomains;
      latestTightened = finalCore.tightenedExternalBounds;
      latestConflicts = finalCore.dimensionConflicts;
      latestEmpty = finalCore.emptyDomains;
      break;
    }
  }

  let satisfiedCount = 0;
  let violatedCount = 0;
  let undecidedCount = 0;
  for (const r of reports) {
    if (r.verdict === "satisfied") satisfiedCount++;
    else if (r.verdict === "violated") violatedCount++;
    else undecidedCount++;
  }
  for (const c of claims) {
    if (c.verdict === "satisfied") satisfiedCount++;
    else if (c.verdict === "violated") violatedCount++;
    else undecidedCount++;
  }

  return {
    tierTrace,
    satisfiedCount,
    violatedCount,
    undecidedCount,
    constraints: reports,
    claims,
    narrowedRanges: latestSysmlDomains,
    dimensionConflicts: latestConflicts,
    tightenedExternalBounds: latestTightened,
    emptyDomains: latestEmpty,
    iterations,
  };
}
