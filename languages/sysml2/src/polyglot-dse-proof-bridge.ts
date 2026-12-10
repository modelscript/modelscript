// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Architecture-Feasible Polyglot DSE & Cryptographic Proof Certificates.
 *
 * Track 4 Bridge connecting:
 * 1. SysML v2 finite variability (`enum def`, `Boolean`, bounded `Integer`) + exact-rational
 *    `ExactLraSimplexSolver` (`QF_LRA`/`QF_LIA`) constraint pruning with `dse-engine.ts`
 *    Pareto/TOPSIS multi-objective optimization — guaranteeing infeasible architectures
 *    and out-of-bounds parameter combinations are pruned BEFORE invoking costly evaluators.
 * 2. `@modelscript/runtime`'s `ProofManifestGenerator` to emit and verify tamper-evident
 *    SHA-256 `DigitalThreadProofManifest` certificates binding SysML v2 constraint/satisfy
 *    verdicts, exact `Rational`/enum witnesses, interval domains, `EvaluationReport.dependencies`
 *    provenance graphs, and participating polyglot source artifacts (`.sysml`, `.mo`, `.scad`, `.sv`).
 */

import {
  ProofManifestGenerator,
  Rational,
  type DigitalThreadProofManifest,
  type ProofManifestItem,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import {
  SplitMix32PRNG,
  extractParetoFrontier,
  rankTOPSIS,
  type DSECandidate,
  type DSEProblem,
  type DSEResult,
} from "./dse-engine.js";
import {
  evaluateSysML2Constraint,
  formatSysML2Expr,
  parseKermlExpression,
  type ConstraintVerdict,
  type SysML2ExprAst,
} from "./evaluator.js";
import { formatSysML2Value, fromJsNumber, toJsNumber, type SysML2Value } from "./exact-value.js";
import {
  inferSymbolSmtSort,
  translateConstraintToSmtLib,
  type InferredSmtSort,
  type SmtFreeVarInfo,
} from "./exporters/smtlib-exporter.js";
import { formatPropagatedDomain, propagateIntervalDomains, type PropagatedDomain } from "./interval-propagator.js";
import {
  SysML2ModelEvaluator,
  extractFeatureValueExpressionText,
  type EvaluationDependency,
  type InheritedDefaultFailure,
} from "./model-evaluator.js";
import {
  tryInProcessExactLraLia,
  verifyModelConstraints,
  type ModelVerifyReport,
  type SolvedConstraintReport,
} from "./smt-bridge.js";

/** Re-export alias matching `verifyModelConstraints` report type. */
export type VerificationReport = ModelVerifyReport;

// ─────────────────────────────────────────────────────────────────────
// Canonical Serialization & Hashing Helpers
// ─────────────────────────────────────────────────────────────────────

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

function serializeSysmlValueExact(v: SysML2Value): string {
  return formatSysML2Value(v, { style: "exact" });
}

function serializePropagatedDomain(dom: PropagatedDomain): Record<string, unknown> {
  if (dom.kind === "empty") return { kind: "empty" };
  if (dom.kind === "bool") return { kind: "bool", canBeTrue: dom.canBeTrue, canBeFalse: dom.canBeFalse };
  if (dom.kind === "enum") {
    return { kind: "enum", typeName: dom.typeName, literals: Array.from(dom.literals).sort() };
  }
  if (dom.kind === "int") {
    return {
      kind: "int",
      lo: dom.lo === null ? null : dom.lo.toString(),
      hi: dom.hi === null ? null : dom.hi.toString(),
    };
  }
  return {
    kind: "real",
    lo: dom.lo.kind === "fin" ? dom.lo.value.toString() : dom.lo.kind,
    hi: dom.hi.kind === "fin" ? dom.hi.value.toString() : dom.hi.kind,
    ...(dom.unitDisplay ? { unitDisplay: dom.unitDisplay } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────
// 1. Architecture-Feasible Polyglot DSE
// ─────────────────────────────────────────────────────────────────────

export type DiscreteVariableDomain =
  | { kind: "enum"; name: string; enumTypeName: string; literals: string[] }
  | { kind: "bool"; name: string; values: boolean[] }
  | { kind: "int"; name: string; values: number[]; lo: bigint; hi: bigint };

export interface VariableSizingBound {
  min?: number | undefined;
  max?: number | undefined;
  exactMin?: Rational | undefined;
  exactMax?: Rational | undefined;
  loOpen?: boolean | undefined;
  hiOpen?: boolean | undefined;
  isInteger: boolean;
}

export interface FeasibleSysmlConfiguration {
  id: string;
  /** Discrete variability assignment (`Enum` literal name, `boolean`, or `number` for discrete int). */
  discreteValues: Record<string, string | boolean | number>;
  /** Numeric projection suitable for `DSEProblem.evaluate(params)` (enums mapped to 0-based literal index). */
  numericParameters: Record<string, number>;
  /** Exact SysML2Value bindings from `ExactLraSimplexSolver` + discrete assignment. */
  exactWitness: Record<string, SysML2Value>;
  /** Narrowed sizing bounds induced by this discrete configuration. */
  sizingBounds: Record<string, VariableSizingBound>;
}

export interface SolveSysmlConfigurationsOptions {
  scopeFilter?: string | undefined;
  verificationReport?: ModelVerifyReport | undefined;
  /** Maximum number of discrete combinations to enumerate (default: 4096). */
  maxConfigurations?: number | undefined;
  /** Maximum bounded integer span to enumerate as discrete choices when no enum/bool is given or requested (default: 16). */
  maxIntegerEnumSpan?: number | undefined;
  /** Whether bounded integers with small spans should also be enumerated alongside enums/bools (default: false when enums/bools exist, true otherwise). */
  enumerateBoundedIntegers?: boolean | undefined;
  /** Explicit variable names to enumerate as discrete choices. */
  enumerateVariables?: string[] | undefined;
}

export interface SolveSysmlConfigurationsResult {
  feasibleConfigs: FeasibleSysmlConfiguration[];
  prunedCount: number;
  totalCombinationsChecked: number;
  domains: Map<string, PropagatedDomain>;
  discreteDomains: DiscreteVariableDomain[];
  enumMappings: Record<string, string[]>;
  verificationReport: ModelVerifyReport;
}

interface ConstraintEntryInfo {
  report: SolvedConstraintReport;
  ast: SysML2ExprAst;
  scope: SymbolEntry | null;
  vars: SmtFreeVarInfo[];
  enumValueMap: Map<string, string>;
  hasOverApproximatedVar: boolean;
}

const NON_DECISION_RULES = new Set([
  "Package",
  "LibraryPackage",
  "EnumerationDefinition",
  "EnumeratedValue",
  "EnumerationUsage",
  "RequirementDefinition",
  "RequirementUsage",
  "ConstraintDefinition",
  "ConstraintUsage",
  "AssertConstraintUsage",
  "RequirementConstraintUsage",
  "Invariant",
  "SatisfyRequirementUsage",
  "SubjectUsage",
  "CalculationDefinition",
  "CalculationUsage",
  "Import",
  "MembershipImport",
  "NamespaceImport",
]);

function inferFallbackSort(db: QueryDB, sym: SymbolEntry): InferredSmtSort {
  const sort = inferSymbolSmtSort(db, sym);
  if (sort.kind !== "real") return sort;

  const typeNames: string[] = [...(sym.inherits ?? [])];
  for (const ch of db.childrenOf(sym.id)) {
    if (
      (ch.ruleName === "OwnedFeatureTyping" ||
        ch.ruleName === "FeatureTyping" ||
        ch.ruleName === "OwnedSubclassification") &&
      ch.name
    ) {
      typeNames.push(ch.name);
    }
  }
  for (const raw of typeNames) {
    const short = raw.split("::").pop()?.trim() ?? raw;
    if (short === "Boolean") return { kind: "bool" };
    if (short === "Positive") return { kind: "int", lowerBound: 1 };
    if (short === "Natural") return { kind: "int", lowerBound: 0 };
    if (short === "Integer") return { kind: "int" };
  }
  return sort;
}

function collectModelConstraintsAndVars(
  db: QueryDB,
  report: ModelVerifyReport,
  scopeFilter?: string,
): {
  constraints: ConstraintEntryInfo[];
  varByDisplay: Map<string, SmtFreeVarInfo>;
  enumValueMap: Map<string, string>;
  domains: Map<string, PropagatedDomain>;
} {
  const evaluator = new SysML2ModelEvaluator(db);
  const symById = new Map<string, SymbolEntry>();
  for (const sym of db.allEntries()) {
    if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
    symById.set(`c_${sym.id}`, sym);
  }

  const constraints: ConstraintEntryInfo[] = [];
  const varByDisplay = new Map<string, SmtFreeVarInfo>();
  const enumValueMap = new Map<string, string>();
  const domains = new Map<string, PropagatedDomain>();

  for (const [k, dom] of report.narrowedRanges.entries()) {
    domains.set(k, dom);
  }

  const registerVar = (v: SmtFreeVarInfo) => {
    const existing = varByDisplay.get(v.display);
    if (!existing) {
      varByDisplay.set(v.display, v);
    }
    if (!domains.has(v.display)) {
      if (v.sort.kind === "bool") {
        domains.set(v.display, { kind: "bool", canBeTrue: true, canBeFalse: true });
      } else if (v.sort.kind === "int") {
        domains.set(v.display, {
          kind: "int",
          lo: v.sort.lowerBound !== undefined ? BigInt(v.sort.lowerBound) : null,
          hi: null,
        });
      } else if (v.sort.kind === "enum") {
        domains.set(v.display, {
          kind: "enum",
          typeName: v.sort.enumTypeName,
          literals: new Set(v.sort.literals),
        });
      }
    }
  };

  for (const rep of report.constraints) {
    const scope = symById.get(rep.id) ?? null;
    const ast = parseKermlExpression(rep.expression);
    const trans = translateConstraintToSmtLib(db, rep.expression, scope);
    if (trans.ok) {
      for (const v of trans.vars) registerVar(v);
      for (const [k, val] of trans.enumValueMap.entries()) {
        enumValueMap.set(k, val);
      }
      constraints.push({
        report: rep,
        ast,
        scope,
        vars: trans.vars,
        enumValueMap: trans.enumValueMap,
        hasOverApproximatedVar: trans.hasOverApproximatedVar,
      });
    } else {
      constraints.push({
        report: rep,
        ast,
        scope,
        vars: [],
        enumValueMap: new Map(),
        hasOverApproximatedVar: true,
      });
    }
  }

  // Also discover any unbound enum/bool/int/real decision features not referenced in constraints
  const coveredNames = new Set<string>(varByDisplay.keys());
  for (const sym of db.allEntries()) {
    if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
    if (NON_DECISION_RULES.has(sym.ruleName)) continue;
    if (!sym.name || sym.name === "<anonymous>" || sym.name === sym.ruleName) continue;
    if (sym.ruleName !== "AttributeUsage" && sym.ruleName !== "PartUsage" && sym.ruleName !== "DefaultReferenceUsage") {
      continue;
    }
    const fqn = evaluator.getQualifiedName(sym);
    if (scopeFilter && !fqn.includes(scopeFilter)) continue;
    if (extractFeatureValueExpressionText(db, sym) !== null) continue;
    if (coveredNames.has(sym.name) || coveredNames.has(fqn)) continue;
    // Skip dotted references pointing to the same short attribute if already in varByDisplay
    const alreadyAsDotted = Array.from(coveredNames).some((n) => n.endsWith(`.${sym.name}`));
    if (alreadyAsDotted) continue;

    const sort = inferFallbackSort(db, sym);
    if (sort.kind === "enum") {
      for (const lit of sort.literals) {
        const smtCtor = `${sort.enumTypeName}_${lit}`.replace(/[^A-Za-z0-9_]/g, "_");
        enumValueMap.set(smtCtor, `${sort.enumTypeName}::${lit}`);
      }
    }
    registerVar({
      display: sym.name,
      smtSym: sym.name.replace(/[^A-Za-z0-9_]/g, "_"),
      sort,
    });
    coveredNames.add(sym.name);
  }

  return { constraints, varByDisplay, enumValueMap, domains };
}

function astFromSysmlValue(val: SysML2Value): SysML2ExprAst {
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
    case "approx":
      return val.value < 0
        ? {
            kind: "UnaryExpr",
            op: "-",
            operand: { kind: "NumberLiteral", value: -val.value, raw: String(-val.value) },
          }
        : { kind: "NumberLiteral", value: val.value, raw: String(val.value) };
    case "enum":
      return { kind: "Identifier", name: val.typeName ? `${val.typeName}::${val.literal}` : val.literal };
    default:
      return { kind: "NumberLiteral", value: 0, raw: "0" };
  }
}

function parseEnumIdent(
  node: SysML2ExprAst,
  enumTypeByVar: ReadonlyMap<string, { enumTypeName: string; literals: Set<string> }>,
  partnerEnumType?: string,
): { typeName?: string; literal: string } | null {
  if (node.kind !== "Identifier") return null;
  if (node.name.includes("::")) {
    const idx = node.name.lastIndexOf("::");
    return { typeName: node.name.slice(0, idx), literal: node.name.slice(idx + 2) };
  }
  if (partnerEnumType) {
    for (const info of enumTypeByVar.values()) {
      if (
        (info.enumTypeName === partnerEnumType || info.enumTypeName.endsWith(`::${partnerEnumType}`)) &&
        info.literals.has(node.name)
      ) {
        return { typeName: info.enumTypeName, literal: node.name };
      }
    }
  }
  return null;
}

function evalConstNum(node: SysML2ExprAst): Rational | null {
  if (node.kind === "NumberLiteral") {
    if (node.raw?.includes("/")) {
      const [n, d] = node.raw.split("/");
      if (n && d) {
        try {
          return new Rational(BigInt(n), BigInt(d));
        } catch {
          return null;
        }
      }
    }
    if (node.raw !== undefined) {
      try {
        return Rational.fromDecimalString(node.raw);
      } catch {
        return Number.isFinite(node.value) ? Rational.fromNumber(node.value) : null;
      }
    }
    return Number.isFinite(node.value) ? Rational.fromNumber(node.value) : null;
  }
  if (node.kind === "UnaryExpr") {
    const inner = evalConstNum(node.operand);
    if (!inner) return null;
    if (node.op === "+") return inner;
    if (node.op === "-") return inner.neg();
  }
  return null;
}

function simplifySubstitutedAst(
  node: SysML2ExprAst,
  subs: ReadonlyMap<string, SysML2Value>,
  enumTypeByVar: ReadonlyMap<string, { enumTypeName: string; literals: Set<string> }>,
): SysML2ExprAst {
  switch (node.kind) {
    case "Identifier": {
      const hit = subs.get(node.name);
      if (hit) return astFromSysmlValue(hit);
      return node;
    }
    case "UnaryExpr": {
      const operand = simplifySubstitutedAst(node.operand, subs, enumTypeByVar);
      if (node.op === "not" && operand.kind === "BooleanLiteral") {
        return { kind: "BooleanLiteral", value: !operand.value };
      }
      if (node.op === "-" && operand.kind === "UnaryExpr" && operand.op === "-") {
        return operand.operand;
      }
      return { ...node, operand };
    }
    case "ConditionalExpr": {
      const cond = simplifySubstitutedAst(node.condition, subs, enumTypeByVar);
      const t = simplifySubstitutedAst(node.thenExpr, subs, enumTypeByVar);
      const e = simplifySubstitutedAst(node.elseExpr, subs, enumTypeByVar);
      if (cond.kind === "BooleanLiteral") return cond.value ? t : e;
      return { kind: "ConditionalExpr", condition: cond, thenExpr: t, elseExpr: e };
    }
    case "QuantityExpr": {
      return { ...node, expr: simplifySubstitutedAst(node.expr, subs, enumTypeByVar) };
    }
    case "BinaryExpr": {
      const left = simplifySubstitutedAst(node.left, subs, enumTypeByVar);
      const right = simplifySubstitutedAst(node.right, subs, enumTypeByVar);

      if (node.op === "and") {
        if ((left.kind === "BooleanLiteral" && !left.value) || (right.kind === "BooleanLiteral" && !right.value)) {
          return { kind: "BooleanLiteral", value: false };
        }
        if (left.kind === "BooleanLiteral" && left.value) return right;
        if (right.kind === "BooleanLiteral" && right.value) return left;
      } else if (node.op === "or") {
        if ((left.kind === "BooleanLiteral" && left.value) || (right.kind === "BooleanLiteral" && right.value)) {
          return { kind: "BooleanLiteral", value: true };
        }
        if (left.kind === "BooleanLiteral" && !left.value) return right;
        if (right.kind === "BooleanLiteral" && !right.value) return left;
      } else if (node.op === "implies") {
        if (left.kind === "BooleanLiteral" && !left.value) return { kind: "BooleanLiteral", value: true };
        if (left.kind === "BooleanLiteral" && left.value) return right;
        if (right.kind === "BooleanLiteral" && right.value) return { kind: "BooleanLiteral", value: true };
      } else if (node.op === "xor") {
        if (left.kind === "BooleanLiteral" && right.kind === "BooleanLiteral") {
          return { kind: "BooleanLiteral", value: left.value !== right.value };
        }
      } else if (node.op === "==" || node.op === "!=") {
        if (left.kind === "BooleanLiteral" && right.kind === "BooleanLiteral") {
          return {
            kind: "BooleanLiteral",
            value: node.op === "==" ? left.value === right.value : left.value !== right.value,
          };
        }
        const lEnum = parseEnumIdent(left, enumTypeByVar);
        const rEnum = parseEnumIdent(right, enumTypeByVar, lEnum?.typeName);
        const lEnumResolved = lEnum ?? parseEnumIdent(left, enumTypeByVar, rEnum?.typeName);
        if (lEnumResolved && rEnum) {
          const sameLit = lEnumResolved.literal === rEnum.literal;
          const compatType =
            !lEnumResolved.typeName ||
            !rEnum.typeName ||
            lEnumResolved.typeName === rEnum.typeName ||
            lEnumResolved.typeName.endsWith(`::${rEnum.typeName}`) ||
            rEnum.typeName.endsWith(`::${lEnumResolved.typeName}`);
          const eq = sameLit && compatType;
          return { kind: "BooleanLiteral", value: node.op === "==" ? eq : !eq };
        }
      }

      if (
        node.op === "<=" ||
        node.op === "<" ||
        node.op === ">=" ||
        node.op === ">" ||
        node.op === "==" ||
        node.op === "!="
      ) {
        const lNum = evalConstNum(left);
        const rNum = evalConstNum(right);
        if (lNum && rNum) {
          const cmp = lNum.cmp(rNum);
          const ok =
            node.op === "<="
              ? cmp <= 0
              : node.op === "<"
                ? cmp < 0
                : node.op === ">="
                  ? cmp >= 0
                  : node.op === ">"
                    ? cmp > 0
                    : node.op === "=="
                      ? cmp === 0
                      : cmp !== 0;
          return { kind: "BooleanLiteral", value: ok };
        }
      }

      return { ...node, left, right };
    }
    default:
      return node;
  }
}

function conjoinAsts(asts: SysML2ExprAst[]): SysML2ExprAst | null {
  if (asts.length === 0) return null;
  let acc = asts[0]!;
  for (let i = 1; i < asts.length; i++) {
    acc = { kind: "BinaryExpr", op: "and", left: acc, right: asts[i]! };
  }
  return acc;
}

function extractSizingBounds(
  domains: ReadonlyMap<string, PropagatedDomain>,
  varByDisplay: ReadonlyMap<string, SmtFreeVarInfo>,
): Record<string, VariableSizingBound> {
  const out: Record<string, VariableSizingBound> = {};
  for (const [name, dom] of domains.entries()) {
    const vInfo = varByDisplay.get(name);
    if (dom.kind === "int") {
      const min = dom.lo !== null ? Number(dom.lo) : vInfo?.sort.kind === "int" ? vInfo.sort.lowerBound : undefined;
      const max = dom.hi !== null ? Number(dom.hi) : undefined;
      out[name] = {
        ...(min !== undefined && Number.isFinite(min) ? { min, exactMin: Rational.fromNumber(min) } : {}),
        ...(max !== undefined && Number.isFinite(max) ? { max, exactMax: Rational.fromNumber(max) } : {}),
        isInteger: true,
      };
    } else if (dom.kind === "real") {
      const loOpen = Boolean((dom as { loOpen?: boolean }).loOpen);
      const hiOpen = Boolean((dom as { hiOpen?: boolean }).hiOpen);
      out[name] = {
        ...(dom.lo.kind === "fin" ? { min: dom.lo.value.toNumber(), exactMin: dom.lo.value } : {}),
        ...(dom.hi.kind === "fin" ? { max: dom.hi.value.toNumber(), exactMax: dom.hi.value } : {}),
        ...(loOpen ? { loOpen } : {}),
        ...(hiOpen ? { hiOpen } : {}),
        isInteger: false,
      };
    } else if (dom.kind === "bool") {
      out[name] = {
        min: dom.canBeFalse ? 0 : 1,
        max: dom.canBeTrue ? 1 : 0,
        exactMin: dom.canBeFalse ? Rational.ZERO : Rational.ONE,
        exactMax: dom.canBeTrue ? Rational.ONE : Rational.ZERO,
        isInteger: true,
      };
    }
  }
  return out;
}

/**
 * Checks whether a single concrete numeric+discrete assignment satisfies all SysML v2
 * constraints using exact rational arithmetic + `ExactLraSimplexSolver` (`QF_LRA`/`QF_LIA`).
 */
function checkConcreteCandidateConstraints(
  constraints: readonly ConstraintEntryInfo[],
  subs: ReadonlyMap<string, SysML2Value>,
  remainingVars: readonly SmtFreeVarInfo[],
  domains: ReadonlyMap<string, PropagatedDomain>,
  enumValueMap: ReadonlyMap<string, string>,
  enumTypeByVar: ReadonlyMap<string, { enumTypeName: string; literals: Set<string> }>,
): { feasible: boolean; witness: Record<string, SysML2Value> } {
  const simplifiedList: SysML2ExprAst[] = [];
  for (const c of constraints) {
    const simp = simplifySubstitutedAst(c.ast, subs, enumTypeByVar);
    if (simp.kind === "BooleanLiteral") {
      if (!simp.value) return { feasible: false, witness: {} };
      continue;
    }
    simplifiedList.push(simp);
  }

  if (simplifiedList.length === 0) {
    const witness: Record<string, SysML2Value> = {};
    for (const [k, v] of subs.entries()) witness[k] = v;
    return { feasible: true, witness };
  }

  const combined = conjoinAsts(simplifiedList)!;
  const exactRes = tryInProcessExactLraLia(combined, domains, remainingVars, enumValueMap);
  if (exactRes.status === "unsatisfiable") {
    return { feasible: false, witness: {} };
  }
  if (exactRes.status === "satisfiable") {
    const witness: Record<string, SysML2Value> = {};
    for (const [k, v] of subs.entries()) witness[k] = v;
    for (const [k, v] of Object.entries(exactRes.witness)) witness[k] = v;
    return { feasible: true, witness };
  }

  // Fallback for non-linear fragments when all referenced vars are bound in `subs`:
  const evalEnv: Record<string, number | boolean | string> = {};
  for (const [k, v] of subs.entries()) {
    if (v.kind === "boolean") evalEnv[k] = v.value;
    else if (v.kind === "enum") evalEnv[k] = v.typeName ? `${v.typeName}::${v.literal}` : v.literal;
    else {
      const num = toJsNumber(v);
      if (num !== null) evalEnv[k] = num;
    }
  }
  for (const simp of simplifiedList) {
    const res = evaluateSysML2Constraint(simp, evalEnv);
    if (res.verdict === "violated") {
      return { feasible: false, witness: {} };
    }
  }
  const witness: Record<string, SysML2Value> = {};
  for (const [k, v] of subs.entries()) witness[k] = v;
  return { feasible: true, witness };
}

/**
 * Enumerates finite discrete SysML v2 architectural configurations (`Enum`, `Boolean`, and
 * optionally bounded `Integer` choices) and prunes infeasible configurations via exact
 * interval propagation + `ExactLraSimplexSolver` (`QF_LRA`/`QF_LIA`).
 */
export async function solveFeasibleSysmlConfigurations(
  db: QueryDB,
  options: SolveSysmlConfigurationsOptions = {},
): Promise<SolveSysmlConfigurationsResult> {
  const verificationReport =
    options.verificationReport ??
    (await verifyModelConstraints(db, {
      ranges: true,
      solve: true,
      scopeFilter: options.scopeFilter,
    }));

  const { constraints, varByDisplay, enumValueMap, domains } = collectModelConstraintsAndVars(
    db,
    verificationReport,
    options.scopeFilter,
  );

  const enumTypeByVar = new Map<string, { enumTypeName: string; literals: Set<string> }>();
  const enumMappings: Record<string, string[]> = {};
  const discreteDomains: DiscreteVariableDomain[] = [];
  const maxIntSpan = options.maxIntegerEnumSpan ?? 16;

  // Identify enum and bool variables first
  const explicitSet = options.enumerateVariables ? new Set(options.enumerateVariables) : null;
  let hasEnumOrBool = false;

  for (const [name, vInfo] of varByDisplay.entries()) {
    if (vInfo.sort.kind === "enum") {
      hasEnumOrBool = true;
      const dom = domains.get(name);
      const allowedSet = dom?.kind === "enum" ? dom.literals : new Set(vInfo.sort.literals);
      const literals = vInfo.sort.literals.filter((l) => allowedSet.has(l));
      enumTypeByVar.set(name, { enumTypeName: vInfo.sort.enumTypeName, literals: new Set(vInfo.sort.literals) });
      enumMappings[name] = [...vInfo.sort.literals];
      if (!explicitSet || explicitSet.has(name)) {
        discreteDomains.push({
          kind: "enum",
          name,
          enumTypeName: vInfo.sort.enumTypeName,
          literals,
        });
      }
    } else if (vInfo.sort.kind === "bool") {
      hasEnumOrBool = true;
      const dom = domains.get(name);
      const values: boolean[] = [];
      if (dom?.kind === "bool") {
        if (dom.canBeFalse) values.push(false);
        if (dom.canBeTrue) values.push(true);
      } else {
        values.push(false, true);
      }
      if (!explicitSet || explicitSet.has(name)) {
        discreteDomains.push({ kind: "bool", name, values });
      }
    }
  }

  // Optionally enumerate small bounded integers when requested or when no enum/bool exists
  const shouldEnumInts = options.enumerateBoundedIntegers ?? !hasEnumOrBool;
  if (shouldEnumInts || explicitSet) {
    for (const [name, vInfo] of varByDisplay.entries()) {
      if (vInfo.sort.kind !== "int") continue;
      if (explicitSet && !explicitSet.has(name)) continue;
      if (!explicitSet && !shouldEnumInts) continue;
      const dom = domains.get(name);
      if (dom?.kind === "int" && dom.lo !== null && dom.hi !== null) {
        const span = dom.hi - dom.lo + 1n;
        if (span >= 0n && span <= BigInt(maxIntSpan)) {
          const values: number[] = [];
          for (let cur = dom.lo; cur <= dom.hi; cur += 1n) {
            values.push(Number(cur));
          }
          discreteDomains.push({ kind: "int", name, values, lo: dom.lo, hi: dom.hi });
        }
      }
    }
  }

  // Sort discrete domains deterministically by name
  discreteDomains.sort((a, b) => a.name.localeCompare(b.name));

  // Check if any unconditionally violated / unsatisfiable constraint already falsifies the entire model
  const modelGloballyUnsat =
    constraints.some((c) => c.report.verdict === "violated" || c.report.solve?.status === "unsatisfiable") ||
    Array.from(domains.values()).some((d) => d.kind === "empty");

  const maxConfigs = options.maxConfigurations ?? 4096;
  const discreteNames = new Set(discreteDomains.map((d) => d.name));
  const remainingVars = Array.from(varByDisplay.values()).filter((v) => !discreteNames.has(v.display));
  const remainingInitialDomains = new Map<string, PropagatedDomain>();
  for (const [k, d] of domains.entries()) {
    if (!discreteNames.has(k)) remainingInitialDomains.set(k, d);
  }

  const feasibleConfigs: FeasibleSysmlConfiguration[] = [];
  let prunedCount = 0;
  let totalCombinationsChecked = 0;

  if (discreteDomains.length === 0) {
    totalCombinationsChecked = 1;
    if (modelGloballyUnsat) {
      prunedCount = 1;
    } else {
      const check = checkConcreteCandidateConstraints(
        constraints,
        new Map(),
        remainingVars,
        remainingInitialDomains,
        enumValueMap,
        enumTypeByVar,
      );
      if (check.feasible) {
        feasibleConfigs.push({
          id: "config_1",
          discreteValues: {},
          numericParameters: {},
          exactWitness: check.witness,
          sizingBounds: extractSizingBounds(domains, varByDisplay),
        });
      } else {
        prunedCount = 1;
      }
    }
    return {
      feasibleConfigs,
      prunedCount,
      totalCombinationsChecked,
      domains,
      discreteDomains,
      enumMappings,
      verificationReport,
    };
  }

  // Check if any discrete domain is already empty
  let totalCartesian = 1;
  for (const d of discreteDomains) {
    const len = d.kind === "enum" ? d.literals.length : d.values.length;
    totalCartesian *= len;
  }

  if (totalCartesian === 0 || modelGloballyUnsat) {
    // Count full Cartesian space (using full enum literal counts when narrowed domain is empty)
    let rawTotal = 1;
    for (const d of discreteDomains) {
      if (d.kind === "enum") {
        const fullCount = enumMappings[d.name]?.length ?? d.literals.length;
        rawTotal *= Math.max(1, fullCount);
      } else {
        rawTotal *= Math.max(1, d.values.length);
      }
    }
    return {
      feasibleConfigs: [],
      prunedCount: rawTotal,
      totalCombinationsChecked: rawTotal,
      domains,
      discreteDomains,
      enumMappings,
      verificationReport,
    };
  }

  // Cartesian backtracking over discrete choices
  const currentDiscreteValues: Record<string, string | boolean | number> = {};
  const currentNumericParams: Record<string, number> = {};
  const currentSubs = new Map<string, SysML2Value>();

  const enumerate = (idx: number) => {
    if (totalCombinationsChecked >= maxConfigs) return;
    if (idx === discreteDomains.length) {
      totalCombinationsChecked++;
      const check = checkConcreteCandidateConstraints(
        constraints,
        currentSubs,
        remainingVars,
        remainingInitialDomains,
        enumValueMap,
        enumTypeByVar,
      );
      if (!check.feasible) {
        prunedCount++;
        return;
      }

      // Compute configuration-specific narrowed sizing bounds via interval propagation
      const simplifiedPropInputs = constraints.map((c) => {
        const simp = simplifySubstitutedAst(c.ast, currentSubs, enumTypeByVar);
        return {
          id: c.report.id,
          name: c.report.name,
          expression: formatSysML2Expr(simp),
          ast: simp,
          asserted: c.report.asserted,
        };
      });
      const propRes = propagateIntervalDomains(simplifiedPropInputs, remainingInitialDomains);
      const mergedBoundsDomains = new Map<string, PropagatedDomain>(remainingInitialDomains);
      for (const [k, d] of propRes.domains.entries()) {
        mergedBoundsDomains.set(k, d);
      }

      const sizingBounds = extractSizingBounds(mergedBoundsDomains, varByDisplay);
      const numericParameters: Record<string, number> = { ...currentNumericParams };
      for (const [k, v] of Object.entries(check.witness)) {
        if (k in numericParameters) continue;
        const jsNum = toJsNumber(v);
        if (jsNum !== null && Number.isFinite(jsNum)) {
          numericParameters[k] = jsNum;
        }
      }

      feasibleConfigs.push({
        id: `config_${feasibleConfigs.length + 1}`,
        discreteValues: { ...currentDiscreteValues },
        numericParameters,
        exactWitness: check.witness,
        sizingBounds,
      });
      return;
    }

    const dom = discreteDomains[idx]!;
    if (dom.kind === "enum") {
      const fullLiterals = enumMappings[dom.name] ?? dom.literals;
      for (let litIdx = 0; litIdx < fullLiterals.length; litIdx++) {
        const lit = fullLiterals[litIdx]!;
        if (!dom.literals.includes(lit)) {
          // Count combinations pruned by domain narrowing
          let tail = 1;
          for (let j = idx + 1; j < discreteDomains.length; j++) {
            const td = discreteDomains[j]!;
            tail *= td.kind === "enum" ? (enumMappings[td.name]?.length ?? td.literals.length) : td.values.length;
          }
          totalCombinationsChecked += tail;
          prunedCount += tail;
          continue;
        }
        currentDiscreteValues[dom.name] = lit;
        currentNumericParams[dom.name] = litIdx;
        currentSubs.set(dom.name, { kind: "enum", typeName: dom.enumTypeName, literal: lit });
        enumerate(idx + 1);
      }
      currentSubs.delete(dom.name);
      Reflect.deleteProperty(currentDiscreteValues, dom.name);
      Reflect.deleteProperty(currentNumericParams, dom.name);
    } else if (dom.kind === "bool") {
      for (const b of dom.values) {
        currentDiscreteValues[dom.name] = b;
        currentNumericParams[dom.name] = b ? 1 : 0;
        currentSubs.set(dom.name, { kind: "boolean", value: b });
        enumerate(idx + 1);
      }
      currentSubs.delete(dom.name);
      Reflect.deleteProperty(currentDiscreteValues, dom.name);
      Reflect.deleteProperty(currentNumericParams, dom.name);
    } else {
      for (const n of dom.values) {
        currentDiscreteValues[dom.name] = n;
        currentNumericParams[dom.name] = n;
        currentSubs.set(dom.name, { kind: "integer", value: BigInt(n) });
        enumerate(idx + 1);
      }
      currentSubs.delete(dom.name);
      Reflect.deleteProperty(currentDiscreteValues, dom.name);
      Reflect.deleteProperty(currentNumericParams, dom.name);
    }
  };

  enumerate(0);

  return {
    feasibleConfigs,
    prunedCount,
    totalCombinationsChecked,
    domains,
    discreteDomains,
    enumMappings,
    verificationReport,
  };
}

export interface ArchitectureFeasibleDseProblem extends DSEProblem {
  scopeFilter?: string | undefined;
  verificationReport?: ModelVerifyReport | undefined;
  solveOptions?: SolveSysmlConfigurationsOptions | undefined;
  /** Optional custom evaluator override that also receives the matched feasible SysML configuration. */
  evaluateWithConfig?: (
    params: Record<string, number>,
    config?: FeasibleSysmlConfiguration,
  ) => Promise<Record<string, number>> | Record<string, number>;
}

export interface ArchitectureFeasibleDseCandidate extends DSECandidate {
  discreteConfig?: Record<string, string | boolean | number> | undefined;
  configId?: string | undefined;
}

export interface ArchitectureFeasibleDseResult extends DSEResult {
  candidates: ArchitectureFeasibleDseCandidate[];
  paretoFrontier: ArchitectureFeasibleDseCandidate[];
  recommendedCandidate?: ArchitectureFeasibleDseCandidate | undefined;
  /** Number of evaluations actually executed (`problem.evaluate` invocations). */
  evaluatedCount: number;
  /** Total formal prunings (infeasible discrete architectures + infeasible sampled points). */
  prunedByFormalConstraintsCount: number;
  /** Discrete architectures pruned by `solveFeasibleSysmlConfigurations`. */
  prunedDiscreteConfigsCount: number;
  /** Sampled parameter points pruned before calling `problem.evaluate`. */
  prunedSamplesCount: number;
  feasibleConfigurations: FeasibleSysmlConfiguration[];
  enumMappings: Record<string, string[]>;
  verificationReport: ModelVerifyReport;
}

function doesValueSatisfyBound(val: number, bound: VariableSizingBound | undefined): boolean {
  if (!bound) return true;
  if (!Number.isFinite(val)) return false;
  if (bound.isInteger && !Number.isInteger(val)) return false;
  const rVal = Rational.fromNumber(val);
  if (bound.exactMin !== undefined) {
    const cmp = rVal.cmp(bound.exactMin);
    if (bound.loOpen ? cmp <= 0 : cmp < 0) return false;
  }
  if (bound.exactMax !== undefined) {
    const cmp = rVal.cmp(bound.exactMax);
    if (bound.hiOpen ? cmp >= 0 : cmp > 0) return false;
  }
  return true;
}

function buildValueForVar(val: number, info: SmtFreeVarInfo | undefined): SysML2Value {
  if (info?.sort.kind === "bool") {
    return { kind: "boolean", value: val !== 0 };
  }
  if (info?.sort.kind === "int" && Number.isInteger(val)) {
    return { kind: "integer", value: BigInt(val) };
  }
  return fromJsNumber(val);
}

/**
 * Integrates SysML v2 finite-variability & exact-rational `ExactLraSimplexSolver`
 * constraint pruning with `dse-engine.ts` Pareto ranking and TOPSIS multi-criteria selection.
 *
 * Candidates violating SysML v2 discrete variability choices, algebraic constraints, or
 * exact-rational interval bounds are pruned *before* invoking `problem.evaluate`.
 */
export async function runArchitectureFeasibleDse(
  db: QueryDB,
  problem: ArchitectureFeasibleDseProblem,
): Promise<ArchitectureFeasibleDseResult> {
  const configResult = await solveFeasibleSysmlConfigurations(db, {
    scopeFilter: problem.scopeFilter,
    verificationReport: problem.verificationReport,
    ...problem.solveOptions,
  });

  const { feasibleConfigs, prunedCount: prunedDiscreteConfigsCount, enumMappings, verificationReport } = configResult;
  const { constraints, varByDisplay, enumValueMap } = collectModelConstraintsAndVars(
    db,
    verificationReport,
    problem.scopeFilter,
  );

  const enumTypeByVar = new Map<string, { enumTypeName: string; literals: Set<string> }>();
  for (const [name, vInfo] of varByDisplay.entries()) {
    if (vInfo.sort.kind === "enum") {
      enumTypeByVar.set(name, { enumTypeName: vInfo.sort.enumTypeName, literals: new Set(vInfo.sort.literals) });
    }
  }

  const discreteVarNames = new Set(configResult.discreteDomains.map((d) => d.name));
  const sampleCount = problem.sampleCount ?? 32;
  const rng = new SplitMix32PRNG(problem.seed ?? 123456789);

  // Verify whether a concrete parameter vector + discrete config satisfies all SysML v2 formal constraints
  const checkPointFeasible = (paramVals: Record<string, number>, cfg: FeasibleSysmlConfiguration): boolean => {
    // 1. Discrete variables present in `paramVals` must match `cfg.numericParameters`
    for (const dName of discreteVarNames) {
      if (dName in paramVals && paramVals[dName] !== cfg.numericParameters[dName]) {
        return false;
      }
    }
    // 2. Every numeric parameter must lie inside exact-rational sizing bounds
    for (const [k, val] of Object.entries(paramVals)) {
      if (discreteVarNames.has(k)) continue;
      if (!doesValueSatisfyBound(val, cfg.sizingBounds[k])) {
        return false;
      }
    }
    // 3. Full formal constraint check (including multi-variable linear/algebraic inequalities)
    const subs = new Map<string, SysML2Value>();
    for (const [k, v] of Object.entries(cfg.exactWitness)) {
      if (discreteVarNames.has(k)) subs.set(k, v);
    }
    for (const [k, numVal] of Object.entries(paramVals)) {
      if (discreteVarNames.has(k)) continue;
      subs.set(k, buildValueForVar(numVal, varByDisplay.get(k)));
    }
    const remainingVars = Array.from(varByDisplay.values()).filter((v) => !subs.has(v.display));
    const check = checkConcreteCandidateConstraints(
      constraints,
      subs,
      remainingVars,
      configResult.domains,
      enumValueMap,
      enumTypeByVar,
    );
    return check.feasible;
  };

  // Match a raw parameter vector to a feasible discrete configuration (if any)
  const matchFeasibleConfig = (paramVals: Record<string, number>): FeasibleSysmlConfiguration | null => {
    if (feasibleConfigs.length === 0) return null;
    for (const cfg of feasibleConfigs) {
      let matches = true;
      for (const dName of discreteVarNames) {
        if (dName in paramVals && paramVals[dName] !== cfg.numericParameters[dName]) {
          matches = false;
          break;
        }
      }
      if (matches) return cfg;
    }
    return null;
  };

  const acceptedQueue: Array<{ params: Record<string, number>; config: FeasibleSysmlConfiguration }> = [];
  let prunedSamplesCount = 0;

  if (feasibleConfigs.length > 0 && problem.parameters.length > 0) {
    // Phase A: Generate Latin Hypercube samples over `problem.parameters` and prune infeasible ones
    const permutations: number[][] = [];
    for (let pIdx = 0; pIdx < problem.parameters.length; pIdx++) {
      const perm = Array.from({ length: sampleCount }, (_, idx) => idx);
      for (let k = sampleCount - 1; k > 0; k--) {
        const j = Math.floor(rng.next() * (k + 1));
        const tmp = perm[k]!;
        perm[k] = perm[j]!;
        perm[j] = tmp;
      }
      permutations.push(perm);
    }

    const problemHasDiscreteParam = problem.parameters.some((p) => discreteVarNames.has(p.name));

    for (let i = 0; i < sampleCount; i++) {
      const rawParams: Record<string, number> = {};
      for (let pIdx = 0; pIdx < problem.parameters.length; pIdx++) {
        const p = problem.parameters[pIdx]!;
        const bin = permutations[pIdx]![i]!;
        const slice = (bin + rng.next()) / sampleCount;
        let val = p.min + slice * (p.max - p.min);
        if (p.step) {
          val = p.min + Math.round((val - p.min) / p.step) * p.step;
        }
        if (p.isInteger || discreteVarNames.has(p.name)) {
          val = Math.round(val);
        }
        rawParams[p.name] = val;
      }

      if (problemHasDiscreteParam) {
        const matched = matchFeasibleConfig(rawParams);
        if (!matched) {
          prunedSamplesCount++;
          continue;
        }
        const mergedParams: Record<string, number> = { ...matched.numericParameters, ...rawParams };
        if (!checkPointFeasible(mergedParams, matched)) {
          prunedSamplesCount++;
          continue;
        }
        acceptedQueue.push({ params: mergedParams, config: matched });
      } else {
        // Assign round-robin to feasible discrete configs if discrete params are not in problem.parameters
        const cfg = feasibleConfigs[i % feasibleConfigs.length]!;
        const mergedParams: Record<string, number> = { ...cfg.numericParameters, ...rawParams };
        if (!checkPointFeasible(mergedParams, cfg)) {
          prunedSamplesCount++;
          continue;
        }
        acceptedQueue.push({ params: mergedParams, config: cfg });
      }
    }

    // Phase B: Architecture-guided feasible sampling within exact-rational sizingBounds
    // Ensures every feasible architecture receives valid samples when raw LHS misses narrow bands.
    const coveredConfigs = new Set(acceptedQueue.map((item) => item.config.id));
    let attempts = 0;
    const maxAttempts = Math.max(sampleCount * 8, feasibleConfigs.length * 12);

    while (
      (acceptedQueue.length < sampleCount || coveredConfigs.size < feasibleConfigs.length) &&
      attempts < maxAttempts
    ) {
      const cfg = feasibleConfigs[attempts % feasibleConfigs.length]!;
      attempts++;

      const guidedParams: Record<string, number> = { ...cfg.numericParameters };
      let boundsCompatible = true;
      for (const p of problem.parameters) {
        if (discreteVarNames.has(p.name)) {
          const dVal = cfg.numericParameters[p.name];
          if (dVal !== undefined) {
            if (dVal < p.min || dVal > p.max) boundsCompatible = false;
            guidedParams[p.name] = dVal;
          }
          continue;
        }

        const bound = cfg.sizingBounds[p.name];
        const effMin = bound?.min !== undefined ? Math.max(p.min, bound.min) : p.min;
        const effMax = bound?.max !== undefined ? Math.min(p.max, bound.max) : p.max;
        if (effMin > effMax + 1e-12) {
          boundsCompatible = false;
          break;
        }

        const clampedMin = Math.min(effMin, effMax);
        const clampedMax = Math.max(effMin, effMax);
        let val =
          Math.abs(clampedMax - clampedMin) < 1e-12 ? clampedMin : clampedMin + rng.next() * (clampedMax - clampedMin);

        if (p.step) {
          val = p.min + Math.round((val - p.min) / p.step) * p.step;
          val = Math.min(clampedMax, Math.max(clampedMin, val));
        }
        if (p.isInteger || bound?.isInteger) {
          val = Math.round(val);
          if (val < clampedMin) val = Math.ceil(clampedMin);
          if (val > clampedMax) val = Math.floor(clampedMax);
        }
        guidedParams[p.name] = val;
      }

      if (!boundsCompatible) continue;
      if (!checkPointFeasible(guidedParams, cfg)) {
        // Fallback to exact Simplex witness projected into parameter bounds
        const witnessParams: Record<string, number> = { ...cfg.numericParameters };
        let witnessOk = true;
        for (const p of problem.parameters) {
          const wVal = witnessParams[p.name];
          if (wVal === undefined || wVal < p.min || wVal > p.max) {
            witnessOk = false;
            break;
          }
        }
        if (witnessOk && checkPointFeasible(witnessParams, cfg) && !coveredConfigs.has(cfg.id)) {
          acceptedQueue.push({ params: witnessParams, config: cfg });
          coveredConfigs.add(cfg.id);
        }
        continue;
      }

      if (acceptedQueue.length < sampleCount || !coveredConfigs.has(cfg.id)) {
        acceptedQueue.push({ params: guidedParams, config: cfg });
        coveredConfigs.add(cfg.id);
      }
    }
  } else if (feasibleConfigs.length > 0 && problem.parameters.length === 0) {
    // Pure discrete architectural trade study (0 continuous parameters)
    for (const cfg of feasibleConfigs) {
      if (checkPointFeasible(cfg.numericParameters, cfg)) {
        acceptedQueue.push({ params: { ...cfg.numericParameters }, config: cfg });
      }
    }
  } else {
    // Globally unsatisfiable model: every requested sample is pruned before evaluation
    prunedSamplesCount = problem.parameters.length > 0 ? sampleCount : 0;
  }

  // Execute costly external evaluator ONLY on formally feasible candidates
  const candidates: ArchitectureFeasibleDseCandidate[] = [];
  const evalFn = problem.evaluateWithConfig ?? problem.evaluate;
  const userConstraints = problem.constraints ?? [];

  for (let i = 0; i < acceptedQueue.length; i++) {
    const { params, config } = acceptedQueue[i]!;
    const objVals = await evalFn(params, config);

    let isFeasible = true;
    for (const c of userConstraints) {
      if (!c.evaluate(params, objVals)) {
        isFeasible = false;
        break;
      }
    }

    candidates.push({
      id: `candidate_${i + 1}`,
      parameters: params,
      objectives: objVals,
      isFeasible,
      configId: config.id,
      discreteConfig: { ...config.discreteValues },
    });
  }

  const paretoFrontier = extractParetoFrontier(candidates, problem.objectives) as ArchitectureFeasibleDseCandidate[];
  const rankedFrontier = rankTOPSIS(paretoFrontier, problem.objectives) as ArchitectureFeasibleDseCandidate[];
  const recommendedCandidate = rankedFrontier[0];

  const evaluatedCount = candidates.length;
  const prunedByFormalConstraintsCount = prunedDiscreteConfigsCount + prunedSamplesCount;
  const feasiblePostEvalCount = candidates.filter((c) => c.isFeasible).length;

  const summary =
    `Architecture-Feasible DSE evaluated ${evaluatedCount} formally valid designs (${feasiblePostEvalCount} post-eval feasible), ` +
    `pruned ${prunedByFormalConstraintsCount} infeasible points/configs (${prunedDiscreteConfigsCount} discrete, ${prunedSamplesCount} sampled). ` +
    `Identified ${paretoFrontier.length} non-dominated Pareto designs.` +
    (recommendedCandidate
      ? ` Optimal tradeoff: ${recommendedCandidate.id} (TOPSIS Score: ${(recommendedCandidate.topsisScore ?? 0).toFixed(4)}).`
      : "");

  return {
    candidates,
    paretoFrontier: rankedFrontier,
    recommendedCandidate,
    summary,
    evaluatedCount,
    prunedByFormalConstraintsCount,
    prunedDiscreteConfigsCount,
    prunedSamplesCount,
    feasibleConfigurations: feasibleConfigs,
    enumMappings,
    verificationReport,
  };
}

// ─────────────────────────────────────────────────────────────────────
// 2. Cryptographic Polyglot Proof Certificates
// ─────────────────────────────────────────────────────────────────────

export interface PolyglotArtifactInput {
  domain: string;
  pathOrUri: string;
  content: string;
  sha256?: string | undefined;
}

export interface PolyglotCertificateOptions {
  artifacts?: PolyglotArtifactInput[] | undefined;
  verificationReport?: ModelVerifyReport | undefined;
  evaluatedTargets?: string[] | undefined;
  signWithHmacSecret?: string | undefined;
  modelName?: string | undefined;
  gitCommitSha?: string | undefined;
  scopeFilter?: string | undefined;
}

export interface SerializedConstraintVerdictRecord {
  id: string;
  name: string;
  elementType: string;
  asserted: boolean;
  expression: string;
  verdict: ConstraintVerdict;
  solverTier: "exact-evaluator" | "interval-propagator" | "smt-in-process";
  solveStatus?: "valid" | "unsatisfiable" | "satisfiable" | "unknown" | undefined;
  witnessStrings: Record<string, string>;
  bindingStrings: Record<string, string>;
  reason?: string | undefined;
  coveredBySatisfiedClaim?: boolean | undefined;
  manifestItemIdentifier: string;
  manifestStatus: ProofManifestItem["verificationStatus"];
}

export interface SerializedClaimRecord {
  requirementName: string;
  subjectName: string;
  negated: boolean;
  verdict: ConstraintVerdict;
  vacuous: boolean;
  traces: Array<{
    expression: string;
    verdict: ConstraintVerdict;
    bindings: Record<string, string>;
    reason?: string | undefined;
  }>;
  manifestItemIdentifier: string;
  manifestStatus: ProofManifestItem["verificationStatus"];
}

export interface SerializedTargetEvaluationRecord {
  target: string;
  value: string;
  dependencies: EvaluationDependency[];
  hiddenDefaultFailures: InheritedDefaultFailure[];
}

export interface PolyglotCertificatePayload {
  modelName: string;
  artifacts: Array<{
    domain: string;
    manifestDomain: ProofManifestItem["domain"];
    pathOrUri: string;
    sha256: string;
  }>;
  constraints: SerializedConstraintVerdictRecord[];
  claims: SerializedClaimRecord[];
  intervalDomains: Record<string, Record<string, unknown>>;
  evaluationTargets: SerializedTargetEvaluationRecord[];
  ledgerItemIdentifier: string;
}

export interface PolyglotDigitalThreadProofManifest extends DigitalThreadProofManifest {
  polyglotCertificate?: PolyglotCertificatePayload | undefined;
  hmacSignature?: string | undefined;
}

export interface PolyglotVerificationCertificateResult {
  manifest: PolyglotDigitalThreadProofManifest;
  digest: string;
  isCertifiedAllSatisfied: boolean;
  hasViolations: boolean;
  verificationReport: ModelVerifyReport;
}

export type ArtifactContentsInput =
  | Record<string, string | Uint8Array>
  | ReadonlyMap<string, string | Uint8Array>
  | ReadonlyArray<{ pathOrUri: string; content: string | Uint8Array }>;

export interface VerifyPolyglotCertificateResult {
  valid: boolean;
  reason?: string | undefined;
}

function mapArtifactDomain(rawDomain: string): ProofManifestItem["domain"] {
  const lower = rawDomain.trim().toLowerCase().replace(/^\./, "");
  if (lower === "sysml" || lower === "sysml2" || lower === "kerml") return "sysml";
  if (lower === "modelica" || lower === "mo" || lower === "fmu") return "modelica";
  if (lower === "formal_proof" || lower === "smt" || lower === "smt2") return "formal_proof";
  return "cad";
}

function resolveEvaluationTarget(
  db: QueryDB,
  evaluator: SysML2ModelEvaluator,
  target: string,
): { sym: SymbolEntry | null; featuringStack: SymbolEntry[] } {
  const colonTarget = target.includes(".") && !target.includes("::") ? target.replaceAll(".", "::") : target;
  const direct = evaluator.resolveQualified(colonTarget);
  if (direct) {
    const stack: SymbolEntry[] = [];
    let cur = direct.parentId !== null ? db.symbol(direct.parentId) : undefined;
    let guard = 0;
    while (cur && guard++ < 32) {
      if (cur.ruleName !== "Package" && cur.ruleName !== "LibraryPackage" && cur.kind !== "Module") {
        stack.unshift(cur);
      }
      cur = cur.parentId !== null ? db.symbol(cur.parentId) : undefined;
    }
    return { sym: direct, featuringStack: stack };
  }

  if (target.includes(".")) {
    const parts = target.split(".").filter(Boolean);
    if (parts.length >= 2) {
      let cur = evaluator.resolveQualified(parts[0]!);
      const stack: SymbolEntry[] = [];
      for (let i = 1; i < parts.length && cur; i++) {
        if (cur.ruleName !== "Package" && cur.ruleName !== "LibraryPackage" && cur.kind !== "Module") {
          stack.push(cur);
        }
        cur = evaluator.findMemberSymbol(cur, parts[i]!);
      }
      if (cur) return { sym: cur, featuringStack: stack };
    }
  }

  return { sym: null, featuringStack: [] };
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

const utf8Encoder = new TextEncoder();

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const len = data.length;
  // Pad with 0x80, zero bytes, and 64-bit big-endian bit length
  const totalLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(totalLen);
  padded.set(data, 0);
  padded[len] = 0x80;

  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const dv = new DataView(padded.buffer);
  dv.setUint32(totalLen - 8, bitLenHi, false);
  dv.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15]!, 7) ^ rotr32(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr32(w[i - 2]!, 17) ^ rotr32(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/**
 * Pure-TypeScript RFC 2104 HMAC-SHA256 returning lowercase hex (browser-safe).
 */
export function computeHmacSha256Hex(key: string, payload: string): string {
  const blockSize = 64;
  let keyBytes: Uint8Array = utf8Encoder.encode(key);
  if (keyBytes.length > blockSize) {
    keyBytes = sha256Bytes(keyBytes);
  }
  const paddedKey = new Uint8Array(blockSize);
  paddedKey.set(keyBytes, 0);

  const payloadBytes = utf8Encoder.encode(payload);
  const innerInput = new Uint8Array(blockSize + payloadBytes.length);
  for (let i = 0; i < blockSize; i++) {
    innerInput[i] = paddedKey[i]! ^ 0x36;
  }
  innerInput.set(payloadBytes, blockSize);
  const innerHash = sha256Bytes(innerInput);

  const outerInput = new Uint8Array(blockSize + 32);
  for (let i = 0; i < blockSize; i++) {
    outerInput[i] = paddedKey[i]! ^ 0x5c;
  }
  outerInput.set(innerHash, blockSize);
  const mac = sha256Bytes(outerInput);

  let hex = "";
  for (let i = 0; i < mac.length; i++) {
    hex += mac[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

/**
 * Constant-time hex string equality check over decoded byte XOR (browser-safe).
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0 || (a.length & 1) !== 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 2) {
    const aHi = hexNibble(a.charCodeAt(i));
    const aLo = hexNibble(a.charCodeAt(i + 1));
    const bHi = hexNibble(b.charCodeAt(i));
    const bLo = hexNibble(b.charCodeAt(i + 1));
    if (aHi < 0 || aLo < 0 || bHi < 0 || bLo < 0) {
      diff |= 1;
    } else {
      const byteA = (aHi << 4) | aLo;
      const byteB = (bHi << 4) | bLo;
      diff |= byteA ^ byteB;
    }
  }
  return diff === 0;
}

function computeHmacSignature(manifest: PolyglotDigitalThreadProofManifest, secret: string): string {
  const payload = canonicalJson({
    compositeRootHash: manifest.compositeRootHash,
    gitCommitSha: manifest.gitCommitSha,
    timestamp: manifest.timestamp,
    isCertifiedCompliant: manifest.isCertifiedCompliant,
    signatureToken: manifest.signatureToken,
    items: manifest.items.map((it) => ({
      domain: it.domain,
      identifier: it.identifier,
      sha256: it.sha256,
      verificationStatus: it.verificationStatus,
    })),
    ...(manifest.polyglotCertificate ? { polyglotCertificate: manifest.polyglotCertificate } : {}),
  });
  return computeHmacSha256Hex(secret, payload);
}

function computeLedgerDigest(cert: PolyglotCertificatePayload): string {
  return ProofManifestGenerator.hashContent(
    canonicalJson({
      modelName: cert.modelName,
      artifacts: cert.artifacts,
      constraints: cert.constraints,
      claims: cert.claims,
      intervalDomains: cert.intervalDomains,
      evaluationTargets: cert.evaluationTargets,
    }),
  );
}

function computeConstraintRecordDigest(rec: SerializedConstraintVerdictRecord): string {
  return ProofManifestGenerator.hashContent(canonicalJson(rec));
}

function computeClaimRecordDigest(rec: SerializedClaimRecord): string {
  return ProofManifestGenerator.hashContent(canonicalJson(rec));
}

function expectedStatusForConstraint(rec: SerializedConstraintVerdictRecord): ProofManifestItem["verificationStatus"] {
  if (rec.verdict === "violated" || rec.solveStatus === "unsatisfiable") return "FALSIFIED";
  if (rec.verdict === "satisfied" || rec.solveStatus === "valid" || rec.coveredBySatisfiedClaim)
    return "CERTIFIED_SAFE";
  return "UNCHECKED";
}

function expectedStatusForClaim(rec: SerializedClaimRecord): ProofManifestItem["verificationStatus"] {
  if (rec.verdict === "violated") return "FALSIFIED";
  if (rec.verdict === "satisfied") return "CERTIFIED_SAFE";
  return "UNCHECKED";
}

/**
 * Generates a tamper-evident SHA-256 `DigitalThreadProofManifest` linking SysML v2
 * constraint & satisfy verdicts, exact `Rational`/enum witnesses, interval domains,
 * `EvaluationReport.dependencies` provenance graphs, and polyglot source artifact digests.
 */
export async function generatePolyglotVerificationCertificate(
  db: QueryDB,
  options: PolyglotCertificateOptions = {},
): Promise<PolyglotVerificationCertificateResult> {
  const verificationReport =
    options.verificationReport ??
    (await verifyModelConstraints(db, {
      ranges: true,
      solve: true,
      scopeFilter: options.scopeFilter,
    }));

  const evaluator = new SysML2ModelEvaluator(db);
  const evaluationTargets: SerializedTargetEvaluationRecord[] = [];
  let hasHiddenEvalFailures = false;

  for (const target of options.evaluatedTargets ?? []) {
    const resolved = resolveEvaluationTarget(db, evaluator, target);
    const evalRep = resolved.sym
      ? evaluator.evaluateFeatureReport(resolved.sym, evaluator.createContext(resolved.featuringStack))
      : evaluator.evaluateExpressionReport(target);

    if (evalRep.hiddenDefaultFailures.length > 0) {
      hasHiddenEvalFailures = true;
    }

    // Deduplicate dependencies deterministically
    const seenDep = new Set<string>();
    const deps: EvaluationDependency[] = [];
    for (const d of evalRep.dependencies) {
      const key = `${d.symbolId}::${d.qualifiedName}`;
      if (!seenDep.has(key)) {
        seenDep.add(key);
        deps.push({ symbolId: d.symbolId, qualifiedName: d.qualifiedName, ruleName: d.ruleName });
      }
    }

    evaluationTargets.push({
      target,
      value: serializeSysmlValueExact(evalRep.value),
      dependencies: deps,
      hiddenDefaultFailures: evalRep.hiddenDefaultFailures.map((f) => ({ ...f })),
    });
  }

  const satisfiedClaimTraceIds = new Set<string>();
  for (const cl of verificationReport.claims) {
    if (cl.verdict === "satisfied") {
      for (const tr of cl.traces) {
        if (tr.verdict === "satisfied") {
          satisfiedClaimTraceIds.add(`c_${tr.symbol.id}`);
        }
      }
    }
  }

  const isConstraintCertified = (c: SolvedConstraintReport): boolean => {
    if (c.verdict === "satisfied") return true;
    if (c.verdict === "violated" || c.solve?.status === "unsatisfiable") return false;
    if (c.solve?.status === "valid") return true;
    if (c.elementType === "RequirementConstraintUsage" && satisfiedClaimTraceIds.has(c.id)) {
      return true;
    }
    return false;
  };

  const hasViolations =
    verificationReport.violatedCount > 0 ||
    verificationReport.constraints.some((c) => c.verdict === "violated" || c.solve?.status === "unsatisfiable") ||
    verificationReport.claims.some((c) => c.verdict === "violated");

  const hasUndecided =
    verificationReport.constraints.some(
      (c) => !isConstraintCertified(c) && c.verdict !== "violated" && c.solve?.status !== "unsatisfiable",
    ) || verificationReport.claims.some((c) => c.verdict === "undecided");

  const isCertifiedAllSatisfied =
    !hasViolations &&
    !hasUndecided &&
    !hasHiddenEvalFailures &&
    (verificationReport.constraints.length > 0 || verificationReport.claims.length > 0);

  const overallFormalStatus: ProofManifestItem["verificationStatus"] = hasViolations
    ? "FALSIFIED"
    : isCertifiedAllSatisfied
      ? "CERTIFIED_SAFE"
      : "UNCHECKED";

  const items: ProofManifestItem[] = [];
  const artifactRecords: PolyglotCertificatePayload["artifacts"] = [];
  const providedPaths = new Set<string>();

  for (const art of options.artifacts ?? []) {
    const sha256 = art.sha256 ?? ProofManifestGenerator.hashContent(art.content);
    const manifestDomain = mapArtifactDomain(art.domain);
    providedPaths.add(art.pathOrUri);
    artifactRecords.push({
      domain: art.domain,
      manifestDomain,
      pathOrUri: art.pathOrUri,
      sha256,
    });
    items.push({
      domain: manifestDomain,
      identifier: art.pathOrUri,
      sha256,
      verificationStatus: overallFormalStatus,
      engine: "sysml2-polyglot-artifact",
      rigor: "rigorous",
    });
  }

  // Include non-stdlib SysML resource digests from QueryDB if not already supplied in `options.artifacts`
  const dbResources = new Map<string, string[]>();
  for (const sym of db.allEntries()) {
    if (!sym.resourceId || sym.resourceId.startsWith("sysml2://stdlib/")) continue;
    if (providedPaths.has(sym.resourceId)) continue;
    if (sym.parentId !== null) continue;
    const txt = db.cstText(sym.startOffset, sym.endOffset, sym);
    if (!txt) continue;
    const list = dbResources.get(sym.resourceId) ?? [];
    list.push(txt);
    dbResources.set(sym.resourceId, list);
  }
  for (const [uri, chunks] of dbResources.entries()) {
    const sha256 = ProofManifestGenerator.hashContent(chunks.join("\n"));
    artifactRecords.push({
      domain: "sysml2",
      manifestDomain: "sysml",
      pathOrUri: uri,
      sha256,
    });
    items.push({
      domain: "sysml",
      identifier: uri,
      sha256,
      verificationStatus: overallFormalStatus,
      engine: "sysml2-querydb-cst",
      rigor: "rigorous",
    });
  }

  // Serialize constraint verdicts
  const constraintRecords: SerializedConstraintVerdictRecord[] = [];
  for (const c of verificationReport.constraints) {
    const bindingStrings: Record<string, string> = {};
    for (const k of Object.keys(c.bindings).sort()) {
      bindingStrings[k] = serializeSysmlValueExact(c.bindings[k]!);
    }

    const witnessStrings: Record<string, string> = {};
    if (c.solve?.status === "satisfiable") {
      for (const k of Object.keys(c.solve.witness).sort()) {
        witnessStrings[k] = serializeSysmlValueExact(c.solve.witness[k]!);
      }
    }

    const solverTier: SerializedConstraintVerdictRecord["solverTier"] = c.solve
      ? "smt-in-process"
      : c.reason?.toLowerCase().includes("interval") || c.reason?.toLowerCase().includes("domain")
        ? "interval-propagator"
        : "exact-evaluator";

    const coveredBySatisfiedClaim =
      c.elementType === "RequirementConstraintUsage" && c.verdict === "undecided" && satisfiedClaimTraceIds.has(c.id);

    const manifestStatus: ProofManifestItem["verificationStatus"] =
      c.verdict === "violated" || c.solve?.status === "unsatisfiable"
        ? "FALSIFIED"
        : isConstraintCertified(c)
          ? "CERTIFIED_SAFE"
          : "UNCHECKED";

    const identifier = `sysml2::constraint::${c.id}::${c.name}`;
    const rec: SerializedConstraintVerdictRecord = {
      id: c.id,
      name: c.name,
      elementType: c.elementType,
      asserted: c.asserted,
      expression: c.expression,
      verdict: c.verdict,
      solverTier,
      ...(c.solve ? { solveStatus: c.solve.status } : {}),
      witnessStrings,
      bindingStrings,
      ...(c.reason ? { reason: c.reason } : {}),
      ...(coveredBySatisfiedClaim ? { coveredBySatisfiedClaim: true } : {}),
      manifestItemIdentifier: identifier,
      manifestStatus,
    };
    constraintRecords.push(rec);

    items.push({
      domain: "formal_proof",
      identifier,
      sha256: computeConstraintRecordDigest(rec),
      verificationStatus: manifestStatus,
      engine: solverTier,
      rigor: "rigorous",
    });
  }

  // Serialize satisfy claims
  const claimRecords: SerializedClaimRecord[] = [];
  for (let i = 0; i < verificationReport.claims.length; i++) {
    const cl = verificationReport.claims[i]!;
    const manifestStatus: ProofManifestItem["verificationStatus"] =
      cl.verdict === "violated" ? "FALSIFIED" : cl.verdict === "satisfied" ? "CERTIFIED_SAFE" : "UNCHECKED";
    const identifier = `sysml2::satisfy::${i + 1}::${cl.requirementName}`;
    const rec: SerializedClaimRecord = {
      requirementName: cl.requirementName,
      subjectName: cl.subjectName,
      negated: cl.negated,
      verdict: cl.verdict,
      vacuous: cl.vacuous,
      traces: cl.traces.map((t) => {
        const bStr: Record<string, string> = {};
        for (const k of Object.keys(t.bindings).sort()) {
          bStr[k] = serializeSysmlValueExact(t.bindings[k]!);
        }
        return {
          expression: t.expression,
          verdict: t.verdict,
          bindings: bStr,
          ...(t.reason ? { reason: t.reason } : {}),
        };
      }),
      manifestItemIdentifier: identifier,
      manifestStatus,
    };
    claimRecords.push(rec);

    items.push({
      domain: "formal_proof",
      identifier,
      sha256: computeClaimRecordDigest(rec),
      verificationStatus: manifestStatus,
      engine: "sysml2-satisfy-evaluator",
      rigor: "rigorous",
    });
  }

  // Serialize interval domains
  const intervalDomains: Record<string, Record<string, unknown>> = {};
  for (const key of Array.from(verificationReport.narrowedRanges.keys()).sort()) {
    const dom = verificationReport.narrowedRanges.get(key)!;
    intervalDomains[key] = {
      ...serializePropagatedDomain(dom),
      display: formatPropagatedDomain(dom),
    };
  }

  const modelName = options.modelName ?? "SysML2PolyglotModel";
  const gitCommitSha = options.gitCommitSha ?? "HEAD";
  const ledgerItemIdentifier = `sysml2::provenance-ledger::${modelName}`;

  const polyglotCertificate: PolyglotCertificatePayload = {
    modelName,
    artifacts: artifactRecords,
    constraints: constraintRecords,
    claims: claimRecords,
    intervalDomains,
    evaluationTargets,
    ledgerItemIdentifier,
  };

  items.push({
    domain: "formal_proof",
    identifier: ledgerItemIdentifier,
    sha256: computeLedgerDigest(polyglotCertificate),
    verificationStatus: overallFormalStatus,
    engine: "sysml2-polyglot-proof-ledger",
    rigor: "rigorous",
  });

  const baseManifest = ProofManifestGenerator.generateManifest(items, gitCommitSha);
  const manifest: PolyglotDigitalThreadProofManifest = {
    ...baseManifest,
    polyglotCertificate,
  };

  if (options.signWithHmacSecret !== undefined) {
    manifest.hmacSignature = computeHmacSignature(manifest, options.signWithHmacSecret);
  }

  return {
    manifest,
    digest: manifest.compositeRootHash,
    isCertifiedAllSatisfied,
    hasViolations,
    verificationReport,
  };
}

function normalizeArtifactContents(input?: ArtifactContentsInput): Map<string, string | Uint8Array> {
  const map = new Map<string, string | Uint8Array>();
  if (!input) return map;
  if (Array.isArray(input)) {
    for (const item of input) {
      map.set(item.pathOrUri, item.content);
    }
    return map;
  }
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      map.set(k, v);
    }
    return map;
  }
  for (const [k, v] of Object.entries(input as Record<string, string | Uint8Array>)) {
    map.set(k, v);
  }
  return map;
}

/**
 * Verifies the cryptographic integrity of a polyglot proof certificate (`DigitalThreadProofManifest`),
 * checking Merkle root & token validity via `ProofManifestGenerator`, optional HMAC-SHA256 signatures,
 * serialized constraint/claim/provenance ledger consistency, and participating artifact SHA-256 digests.
 */
export function verifyPolyglotCertificate(
  manifest: PolyglotDigitalThreadProofManifest,
  artifactContents?: ArtifactContentsInput,
  hmacSecret?: string,
): VerifyPolyglotCertificateResult {
  if (!manifest || !Array.isArray(manifest.items)) {
    return { valid: false, reason: "Invalid proof manifest structure." };
  }

  const baseRes = ProofManifestGenerator.verifyManifest(manifest);
  if (!baseRes.isValid) {
    return { valid: false, reason: baseRes.reason ?? "Proof manifest verification failed." };
  }

  // Ensure compliance flag matches manifest items
  const expectedCompliant =
    manifest.items.length > 0 &&
    manifest.items.every(
      (it) =>
        it.domain !== "formal_proof" ||
        ((it.verificationStatus === "CERTIFIED_SAFE" || it.verificationStatus === "UNSAT") && it.rigor !== "heuristic"),
    );
  if (expectedCompliant !== manifest.isCertifiedCompliant) {
    return { valid: false, reason: "Manifest compliance flag does not match formal proof item statuses." };
  }

  // Optional HMAC verification
  if (hmacSecret !== undefined) {
    if (!manifest.hmacSignature) {
      return { valid: false, reason: "Missing HMAC signature on manifest." };
    }
    const expectedHmac = computeHmacSignature(manifest, hmacSecret);
    if (!constantTimeEqualHex(manifest.hmacSignature, expectedHmac)) {
      return { valid: false, reason: "HMAC signature verification failed: manifest has been tampered with." };
    }
  }

  // Verify attached polyglot evidence matches hashed ProofManifestItems
  const itemsById = new Map<string, ProofManifestItem>(manifest.items.map((it) => [it.identifier, it]));
  if (manifest.polyglotCertificate) {
    const cert = manifest.polyglotCertificate;
    const ledgerItem = itemsById.get(cert.ledgerItemIdentifier);
    if (!ledgerItem) {
      return { valid: false, reason: `Missing provenance ledger item '${cert.ledgerItemIdentifier}' in manifest.` };
    }
    const expectedLedgerSha = computeLedgerDigest(cert);
    if (expectedLedgerSha !== ledgerItem.sha256) {
      return {
        valid: false,
        reason: "Provenance ledger digest mismatch: verdicts, witnesses, or dependencies were altered.",
      };
    }

    for (const cRec of cert.constraints) {
      const cItem = itemsById.get(cRec.manifestItemIdentifier);
      if (!cItem) {
        return { valid: false, reason: `Missing constraint item '${cRec.manifestItemIdentifier}' in manifest.` };
      }
      if (computeConstraintRecordDigest(cRec) !== cItem.sha256) {
        return {
          valid: false,
          reason: `Constraint verdict digest mismatch for '${cRec.manifestItemIdentifier}'.`,
        };
      }
      if (
        expectedStatusForConstraint(cRec) !== cItem.verificationStatus ||
        cRec.manifestStatus !== cItem.verificationStatus
      ) {
        return {
          valid: false,
          reason: `Constraint verdict status mismatch for '${cRec.manifestItemIdentifier}'.`,
        };
      }
      if (
        cRec.coveredBySatisfiedClaim &&
        !cert.claims.some(
          (cl) =>
            cl.verdict === "satisfied" &&
            cl.traces.some((tr) => tr.expression === cRec.expression && tr.verdict === "satisfied"),
        )
      ) {
        return {
          valid: false,
          reason: `Constraint '${cRec.manifestItemIdentifier}' claims coverage without a matching satisfied claim trace.`,
        };
      }
    }

    for (const clRec of cert.claims) {
      const clItem = itemsById.get(clRec.manifestItemIdentifier);
      if (!clItem) {
        return { valid: false, reason: `Missing satisfy claim item '${clRec.manifestItemIdentifier}' in manifest.` };
      }
      if (computeClaimRecordDigest(clRec) !== clItem.sha256) {
        return {
          valid: false,
          reason: `Satisfy claim digest mismatch for '${clRec.manifestItemIdentifier}'.`,
        };
      }
      if (
        expectedStatusForClaim(clRec) !== clItem.verificationStatus ||
        clRec.manifestStatus !== clItem.verificationStatus
      ) {
        return {
          valid: false,
          reason: `Satisfy claim status mismatch for '${clRec.manifestItemIdentifier}'.`,
        };
      }
    }

    for (const artRec of cert.artifacts) {
      const artItem = itemsById.get(artRec.pathOrUri);
      if (!artItem || artItem.sha256 !== artRec.sha256) {
        return {
          valid: false,
          reason: `Artifact digest registration mismatch for '${artRec.pathOrUri}'.`,
        };
      }
    }
  }

  // Verify supplied polyglot artifact file contents against manifest SHA-256 digests
  const providedContents = normalizeArtifactContents(artifactContents);
  for (const [pathOrUri, content] of providedContents.entries()) {
    const item = itemsById.get(pathOrUri);
    if (!item) {
      return { valid: false, reason: `Artifact '${pathOrUri}' is not registered in proof manifest.` };
    }
    const actualSha = ProofManifestGenerator.hashContent(content);
    if (actualSha !== item.sha256) {
      return {
        valid: false,
        reason: `Artifact SHA-256 mismatch for '${pathOrUri}': expected ${item.sha256}, got ${actualSha}.`,
      };
    }
  }

  return { valid: true };
}
