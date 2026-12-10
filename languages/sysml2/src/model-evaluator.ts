// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Normative Model-Level KerML / SysML v2 Expression & Feature Evaluator.
 *
 * Evaluates SysML v2 and KerML expressions against a resolved `QueryDB`:
 * - Exact `BigInt` / `Rational` arithmetic & SI-coherent unit rescaling
 * - Featuring-context rollups (`car.totalMass` with `:>>` redefinition shadowing)
 * - Exact-multiplicity rollups (`part wheels : Wheel[4]` -> `sum(wheels.mass)`)
 * - `bind` connector propagation (`bind a = b;`)
 * - User-defined `calc def` invocations (positional & named, bounded recursion)
 * - Constructor evaluation (`new T(...)`)
 * - KerML Function Library sequence/control intrinsics (`select`, `collect`, `reject`, `forAll`, `exists`, `reduce`)
 * - Open-world classification (`istype`, `hastype`, `as`) & KerML 9.2 metadata reflection
 * - Strict three-valued soundness (`undecided` with explicit provenance reasons)
 */

import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import { Rational } from "@modelscript/runtime";
import { collectCstLeaves, parseSysmlSource, stripLeadingChars, stripSurroundingQuotes } from "./cst-utils.js";
import { ACCELERATION, computeExactUnitScale, DIMENSIONLESS, TIME, type ExactUnitInfo } from "./dimensions.js";
import {
  formatSysML2Expr,
  parseKermlExpression,
  unwrapConstraintBody,
  type ConstraintVerdict,
  type SysML2ExprAst,
} from "./evaluator.js";
import {
  addSysML2Values,
  compareSysML2Values,
  divSysML2Values,
  formatSysML2Value,
  fromJsNumber,
  fromNumberLiteralText,
  isNumericValue,
  makeUndecided,
  modSysML2Values,
  mulSysML2Values,
  negSysML2Value,
  normalizeNumericScalar,
  powSysML2Values,
  subSysML2Values,
  toJsNumber,
  toRational,
  unwrapSingletonSequence,
  type SysML2Value,
} from "./exact-value.js";

export interface EvaluationDependency {
  symbolId: number;
  qualifiedName: string;
  ruleName: string;
}

export interface InheritedDefaultFailure {
  featureName: string;
  generalName: string;
  reason: string;
}

export interface EvaluationReport {
  value: SysML2Value;
  dependencies: EvaluationDependency[];
  hiddenDefaultFailures: InheritedDefaultFailure[];
  intoCheckedResult: () =>
    { ok: true; value: SysML2Value } | { ok: false; reason: string; failures: InheritedDefaultFailure[] };
}

export interface ModelEvalContext {
  /** Stack of featuring owners (outermost to innermost instance). */
  featuringStack: SymbolEntry[];
  /** Local parameter/lambda/let bindings. */
  locals: Map<string, SysML2Value>;
  /** Symbol aliases (e.g., bound `subject w` -> `wagon1` or `in w = unit`). */
  symbolAliases?: Map<string, SymbolEntry> | undefined;
  /** Cycle guard for feature evaluation (`symbolId:ownerId`). */
  visiting: Set<string>;
  /** Recursion depth for user-defined calc invocations. */
  depth: number;
  /** Optional dependency/failure collectors for `evaluate*Report`. */
  dependencies?: EvaluationDependency[] | undefined;
  hiddenDefaultFailures?: InheritedDefaultFailure[] | undefined;
}

export interface MultiplicityBounds {
  lower: number;
  upper: number | null; // null = *
  isImplicitOpen: boolean;
}

const MAX_CALC_DEPTH = 64;

function exactBigIntSqrt(n: bigint): bigint | null {
  if (n < 0n) return null;
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) >> 1n;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }
  return x * x === n ? x : null;
}

function exactSqrtRational(r: Rational): Rational | null {
  if (r.isNegative()) return null;
  const sn = exactBigIntSqrt(r.num);
  const sd = exactBigIntSqrt(r.den);
  if (sn === null || sd === null) return null;
  return new Rational(sn, sd);
}

export interface AnalysisConstraintResult {
  expression: string;
  verdict: ConstraintVerdict;
  reason?: string | undefined;
}

export interface AnalysisCaseEvaluationResult {
  name: string;
  subjectName?: string | undefined;
  outputs: Record<string, SysML2Value>;
  constraints: AnalysisConstraintResult[];
  diagnostics: string[];
}

const STRUCTURAL_SYMBOL_RULES = new Set([
  "PartUsage",
  "PartDefinition",
  "SubjectUsage",
  "ItemUsage",
  "ItemDefinition",
  "OccurrenceUsage",
  "OccurrenceDefinition",
  "StateUsage",
  "StateDefinition",
  "ExhibitStateUsage",
  "ActionUsage",
  "PortUsage",
]);

function isStructuralSymbol(entry: SymbolEntry): boolean {
  return STRUCTURAL_SYMBOL_RULES.has(entry.ruleName);
}

const SUPERSCRIPT_CHAR_MAP: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
  "⁻": "-",
  "⁺": "+",
};

function normalizeUnitExpression(raw: string): string {
  const unquoted = stripSurroundingQuotes(raw.trim());
  const dotReplaced = unquoted.replace(/[⋅·]/g, "*");
  return dotReplaced.replace(/[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (seq) => {
    let ascii = "";
    for (const ch of seq) {
      ascii += SUPERSCRIPT_CHAR_MAP[ch] ?? ch;
    }
    return `^${ascii}`;
  });
}

type ResolvedUnitScale = { kind: "percent" } | { kind: "unit"; info: ExactUnitInfo };

function resolveExactUnitScale(unitText: string, db: QueryDB): ResolvedUnitScale | null {
  const trimmed = stripSurroundingQuotes(unitText.trim());
  if (!trimmed) return null;
  if (trimmed === "%" || trimmed === "percent" || trimmed === "per cent") {
    return { kind: "percent" };
  }
  if (trimmed === "$" || trimmed === "dollar" || trimmed === "USD") {
    return { kind: "unit", info: { dimension: DIMENSIONLESS, scale: Rational.ONE, display: "$" } };
  }
  if (trimmed === "€" || trimmed === "euro" || trimmed === "EUR") {
    return { kind: "unit", info: { dimension: DIMENSIONLESS, scale: Rational.ONE, display: "€" } };
  }
  if (trimmed === "gn" || trimmed === "standardgravity") {
    return {
      kind: "unit",
      info: { dimension: ACCELERATION, scale: Rational.fromDecimalString("9.80665"), display: "gn" },
    };
  }
  if (trimmed === "yr" || trimmed === "year") {
    return {
      kind: "unit",
      info: { dimension: TIME, scale: new Rational(31536000n, 1n, true), display: "yr" },
    };
  }
  const normalized = normalizeUnitExpression(trimmed);
  const direct = computeExactUnitScale(normalized, db);
  if (direct) {
    return { kind: "unit", info: { ...direct, display: trimmed } };
  }
  const fallback = computeExactUnitScale(unitText, db);
  return fallback ? { kind: "unit", info: fallback } : null;
}

function normalizeSingleEqualsForConstraint(exprText: string): string {
  let out = "";
  let i = 0;
  const n = exprText.length;
  const parenKinds: Array<"call" | "group"> = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let lastNonWsIdent = false;

  while (i < n) {
    const ch = exprText[i]!;
    if (ch === '"' || ch === "'") {
      const q = ch;
      const start = i++;
      while (i < n && exprText[i] !== q) {
        if (exprText[i] === "\\" && i + 1 < n) i++;
        i++;
      }
      if (i < n) i++;
      out += exprText.slice(start, i);
      lastNonWsIdent = q === "'";
      continue;
    }
    if (ch === "/" && exprText[i + 1] === "/") {
      const start = i;
      while (i < n && exprText[i] !== "\n") i++;
      out += exprText.slice(start, i);
      continue;
    }
    if (ch === "/" && exprText[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i + 1 < n && !(exprText[i] === "*" && exprText[i + 1] === "/")) i++;
      if (i + 1 < n) i += 2;
      out += exprText.slice(start, i);
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      continue;
    }
    if (ch === "(") {
      parenKinds.push(lastNonWsIdent ? "call" : "group");
      out += ch;
      lastNonWsIdent = false;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenKinds.length > 0) parenKinds.pop();
      out += ch;
      lastNonWsIdent = false;
      i++;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      out += ch;
      lastNonWsIdent = false;
      i++;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      out += ch;
      lastNonWsIdent = false;
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      out += ch;
      lastNonWsIdent = false;
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      out += ch;
      lastNonWsIdent = false;
      i++;
      continue;
    }

    const two = exprText.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === ":=" || two === "=>") {
      out += two;
      lastNonWsIdent = false;
      i += 2;
      continue;
    }
    if (ch === "=" && braceDepth === 0 && bracketDepth === 0 && parenKinds[parenKinds.length - 1] !== "call") {
      out += "==";
      lastNonWsIdent = false;
      i++;
      continue;
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      const start = i++;
      while (i < n && /[A-Za-z0-9_]/.test(exprText[i]!)) i++;
      const word = exprText.slice(start, i);
      out += word;
      lastNonWsIdent = !/^(?:and|or|xor|implies|not|if|then|else|istype|hastype|as|meta)$/.test(word);
      continue;
    }
    out += ch;
    lastNonWsIdent = false;
    i++;
  }
  return out;
}

function formatSiDimensionUnit(dim: readonly number[]): string {
  const labels = ["m", "kg", "s", "A", "K", "mol", "cd"];
  const parts: string[] = [];
  for (let i = 0; i < 7; i++) {
    const exp = dim[i] ?? 0;
    if (exp === 0) continue;
    parts.push(exp === 1 ? labels[i]! : `${labels[i]}^${exp}`);
  }
  return parts.length > 0 ? parts.join("*") : "1";
}

function isPackageLike(entry: SymbolEntry): boolean {
  return entry.ruleName === "Package" || entry.ruleName === "LibraryPackage" || entry.kind === "Module";
}

function isUsageLike(entry: SymbolEntry): boolean {
  return entry.kind === "Usage" || entry.ruleName.endsWith("Usage");
}

function isRedefinitionSymbol(db: QueryDB, entry: SymbolEntry): string | null {
  const txt = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (txt) {
    const header = txt.split(/[={;]/)[0] ?? "";
    const m = header.match(
      /(?::>>|redefines)\s+('[^']+'|[A-Za-z_][A-Za-z0-9_]*(?:::(?:'[^']+'|[A-Za-z_][A-Za-z0-9_]*))*)/,
    );
    if (m) return m[1]!;
  }
  for (const child of db.childrenOf(entry.id)) {
    if (child.ruleName === "OwnedRedefinition" && child.name) {
      return child.name;
    }
  }
  return null;
}

function getEffectiveMemberName(db: QueryDB, entry: SymbolEntry): string {
  if (entry.name && entry.name !== entry.ruleName && entry.name !== "<anonymous>") {
    return entry.name;
  }
  const redef = isRedefinitionSymbol(db, entry);
  if (redef) return redef.split("::").pop()!;
  return entry.name;
}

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

/** Extracts `[N]`, `[N..M]`, `[N..*]`, or implicit open multiplicity on a symbol. */
export function getSymbolMultiplicity(db: QueryDB, entry: SymbolEntry): MultiplicityBounds {
  const metaLower = entry.metadata?.["multiplicityLower"];
  const metaUpper = entry.metadata?.["multiplicityUpper"];
  if (metaLower != null || metaUpper != null) {
    const lo = metaLower != null ? parseInt(String(metaLower), 10) : 1;
    const upStr = metaUpper != null ? String(metaUpper).trim() : String(lo);
    const up = upStr === "*" ? null : parseInt(upStr, 10);
    return {
      lower: Number.isNaN(lo) ? 0 : lo,
      upper: up !== null && Number.isNaN(up) ? null : up,
      isImplicitOpen: false,
    };
  }

  const txt = db.cstText(entry.startOffset, entry.endOffset, entry) ?? "";
  const header = txt.split(/[={;]/)[0] ?? "";
  if (/^\s*individual\b/.test(header)) {
    return { lower: 1, upper: 1, isImplicitOpen: false };
  }
  const bracketMatch = header.match(/\[\s*([^\]]+)\s*\]/);
  if (bracketMatch) {
    const inner = bracketMatch[1]!.trim();
    if (inner === "*") return { lower: 0, upper: null, isImplicitOpen: false };
    const dotDot = inner.indexOf("..");
    if (dotDot !== -1) {
      const loRaw = inner.slice(0, dotDot).trim();
      const upRaw = inner.slice(dotDot + 2).trim();
      const lo = parseInt(loRaw, 10);
      const up = upRaw === "*" ? null : parseInt(upRaw, 10);
      return {
        lower: Number.isNaN(lo) ? 0 : lo,
        upper: up !== null && Number.isNaN(up) ? null : up,
        isImplicitOpen: false,
      };
    }
    const exact = parseInt(inner, 10);
    if (!Number.isNaN(exact)) {
      return { lower: exact, upper: exact, isImplicitOpen: false };
    }
  }

  // Implicit default: package-owned parts/attributes/items/ports without `[...]` have open multiplicity `0..*`.
  // Attributes/features inside a definition/usage default to `1..1` if typed or bound, or implicit open at package level.
  const parent = entry.parentId !== null ? db.symbol(entry.parentId) : undefined;
  if (parent && isPackageLike(parent) && isUsageLike(entry)) {
    return { lower: 0, upper: null, isImplicitOpen: true };
  }
  return { lower: 1, upper: 1, isImplicitOpen: false };
}

/** Extracts the value expression (`= <expr>`, `:= <expr>`, `default = <expr>`, `default <expr>`) of a feature symbol. */
export function extractFeatureValueExpressionText(db: QueryDB, entry: SymbolEntry): string | null {
  const txt = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (!txt) return null;

  // Scan top-level leaves up to `{` or `;` (ignoring nested parentheses/brackets)
  const leaves = collectCstLeaves(parseSysmlSource(txt));
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let eqOffset = -1;
  let defaultOffset = -1;

  for (let i = 0; i < leaves.length; i++) {
    const t = leaves[i]!.text;
    if (t === "(") parenDepth++;
    else if (t === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (t === "[") bracketDepth++;
    else if (t === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (t === "{") braceDepth++;
    else if (t === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (t === "=" || t === ":=") {
        eqOffset = leaves[i]!.end;
        break;
      }
      if (t === "default" && defaultOffset === -1) {
        const nextTok = leaves[i + 1]?.text;
        if (nextTok && nextTok !== ":" && nextTok !== ":>" && nextTok !== ";" && nextTok !== "{") {
          defaultOffset = leaves[i]!.end;
        }
      }
      if (t === ";") break;
    }
  }

  const startOffset = eqOffset !== -1 ? eqOffset : defaultOffset;
  if (startOffset !== -1) {
    // Slice raw text after `=`/`default` up to top-level `;` or `{` (handling `{ in x; ... }` lambdas after `->`)
    let endIdx = txt.length;
    let p = 0;
    let br = 0;
    let bc = 0;
    for (let i = startOffset; i < txt.length; i++) {
      const ch = txt[i]!;
      if (ch === "(") p++;
      else if (ch === ")") p = Math.max(0, p - 1);
      else if (ch === "[") br++;
      else if (ch === "]") br = Math.max(0, br - 1);
      else if (ch === "{") {
        // If `{` starts a declaration body rather than a lambda after `->`, stop before `{`
        const before = txt.slice(startOffset, i).trimEnd();
        if (
          p === 0 &&
          br === 0 &&
          bc === 0 &&
          !before.endsWith("->select") &&
          !before.endsWith("->collect") &&
          !before.endsWith("->reject") &&
          !before.endsWith("->forAll") &&
          !before.endsWith("->exists") &&
          !before.endsWith("->reduce")
        ) {
          endIdx = i;
          break;
        }
        bc++;
      } else if (ch === "}") {
        bc = Math.max(0, bc - 1);
      } else if (ch === ";" && p === 0 && br === 0 && bc === 0) {
        endIdx = i;
        break;
      }
    }
    const expr = txt.slice(startOffset, endIdx).trim();
    return expr.length > 0 ? expr : null;
  }

  return null;
}

function splitTopLevelBodyStatements(inner: string): string[] {
  const stmts: string[] = [];
  let p = 0;
  let br = 0;
  let bc = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < inner.length && inner[i] !== q) {
        if (inner[i] === "\\" && i + 1 < inner.length) i++;
        i++;
      }
      continue;
    }
    if (ch === "(") p++;
    else if (ch === ")") p = Math.max(0, p - 1);
    else if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (ch === "{") bc++;
    else if (ch === "}") bc = Math.max(0, bc - 1);
    else if (ch === ";" && p === 0 && br === 0 && bc === 0) {
      const part = inner.slice(start, i).trim();
      if (part) stmts.push(part);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) stmts.push(tail);
  return stmts;
}

function findTopLevelAssignIndex(text: string): number {
  let p = 0;
  let br = 0;
  let bc = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < text.length && text[i] !== q) {
        if (text[i] === "\\" && i + 1 < text.length) i++;
        i++;
      }
      continue;
    }
    if (ch === "(") p++;
    else if (ch === ")") p = Math.max(0, p - 1);
    else if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (ch === "{") bc++;
    else if (ch === "}") bc = Math.max(0, bc - 1);
    else if (p === 0 && br === 0 && bc === 0) {
      const two = text.slice(i, i + 2);
      if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "=>") {
        i++;
        continue;
      }
      if (two === ":=") {
        return i + 1;
      }
      if (ch === "=") {
        return i;
      }
    }
  }
  return -1;
}

function extractReturnExpressionFromStmt(stmt: string): string {
  const cleaned = stmt.replace(/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*))+/g, "").trim();
  if (!/^return\b/i.test(cleaned)) return cleaned;
  const afterReturn = cleaned.replace(/^return\b/i, "").trim();
  const eqIdx = findTopLevelAssignIndex(afterReturn);
  if (eqIdx !== -1) {
    const lhs = afterReturn.slice(0, eqIdx).trim();
    if (lhs.length === 0 || lhs.startsWith(":") || /^(?:'[^']+'|[A-Za-z_][A-Za-z0-9_]*)\s*(?:$|:)/.test(lhs)) {
      const rhs = afterReturn.slice(eqIdx + 1).trim();
      if (rhs.length > 0) return rhs;
    }
  }
  return afterReturn;
}

function extractCalcIntermediateBindings(db: QueryDB, entry: SymbolEntry): Array<{ name: string; expr: string }> {
  const txt = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (!txt) return [];
  const openBrace = txt.indexOf("{");
  const closeBrace = txt.lastIndexOf("}");
  if (openBrace === -1 || closeBrace <= openBrace) return [];
  const inner = txt.slice(openBrace + 1, closeBrace).trim();
  if (!inner) return [];

  const stmts = splitTopLevelBodyStatements(inner);
  const stripLeadingComments = (s: string): string =>
    s.replace(/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*))+/g, "").trimStart();
  const skipPrefixes =
    /^(?:in|out|inout|return|part|item|port|ref|subject|objective|doc|comment|import|bind|require|assume|assert|satisfy|verify|calc|constraint|redefines|subsets|references|rep|metadata)\b|^(?:language\s+"|[:@#>])/i;

  const out: Array<{ name: string; expr: string }> = [];
  for (let idx = 0; idx < stmts.length; idx++) {
    const cleaned = stripLeadingComments(stmts[idx]!);
    if (!cleaned || skipPrefixes.test(cleaned)) continue;
    const withoutVis = cleaned
      .replace(/^(?:private|public|protected)\s+/, "")
      .replace(/^attribute\s+/, "")
      .trim();
    const eqIdx = findTopLevelAssignIndex(withoutVis);
    if (eqIdx === -1) continue;
    const lhs = withoutVis.slice(0, eqIdx).trim();
    const nameMatch = lhs.match(/^('[^']+'|[A-Za-z_][A-Za-z0-9_]*)(?:\s*[:>]|$)/);
    if (!nameMatch) continue;
    const name = stripSurroundingQuotes(nameMatch[1]!);
    const expr = withoutVis.slice(eqIdx + 1).trim();
    if (name && expr) {
      out.push({ name, expr });
    }
  }
  return out;
}

/** Extracts the trailing result expression from a `calc def` or `constraint` block body. */
export function extractBodyResultExpressionText(db: QueryDB, entry: SymbolEntry): string | null {
  const txt = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (!txt) return null;
  const openBrace = txt.indexOf("{");
  const closeBrace = txt.lastIndexOf("}");
  if (openBrace === -1 || closeBrace <= openBrace) return null;

  const inner = txt.slice(openBrace + 1, closeBrace).trim();
  if (!inner) return null;

  // Split top-level semicolon statements, skip declarations (`in `, `out `, `attribute `, `doc `, etc.)
  const stmts = splitTopLevelBodyStatements(inner);

  const stripLeadingComments = (s: string): string =>
    s.replace(/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*))+/g, "").trimStart();
  const declPrefixes =
    /^(?:in|out|inout|attribute|part|item|port|ref|subject|objective|doc|comment|import|private|public|protected|bind|require|assume|assert|satisfy|verify|calc|constraint|redefines|subsets|references|rep|metadata)\b|^(?:language\s+"|[:@#>])/i;
  const resultStmts = stmts.filter((s) => {
    const cleaned = stripLeadingComments(s);
    return cleaned.length > 0 && !declPrefixes.test(cleaned);
  });
  if (resultStmts.length === 0) return null;

  const last = extractReturnExpressionFromStmt(resultStmts[resultStmts.length - 1]!);
  return last || null;
}

export class SysML2ModelEvaluator {
  public readonly db: QueryDB;
  private readonly featureReportCache = new Map<string, EvaluationReport>();
  private readonly symbolInstanceMap = new WeakMap<object, { sym: SymbolEntry; featuringStack: SymbolEntry[] }>();
  private readonly emptySumZeros = new WeakSet<object>();

  constructor(db: QueryDB) {
    this.db = db;
  }

  public clearCache(): void {
    this.featureReportCache.clear();
  }

  private buildFeatureCacheKey(sym: SymbolEntry, ctx: ModelEvalContext): string {
    const stackKey = ctx.featuringStack.map((s) => s.id).join(",");
    let localsKey = "";
    if (ctx.locals.size > 0) {
      localsKey = Array.from(ctx.locals.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => {
          const symInfo = v.kind === "instance" ? this.symbolInstanceMap.get(v) : undefined;
          return symInfo ? `${k}=sym:${symInfo.sym.id}` : `${k}=${v.kind}:${formatSysML2Value(v)}`;
        })
        .join(";");
    }
    let aliasesKey = "";
    if (ctx.symbolAliases && ctx.symbolAliases.size > 0) {
      aliasesKey = Array.from(ctx.symbolAliases.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, s]) => `${k}=${s.id}`)
        .join(";");
    }
    return `${sym.id}|${stackKey}|${localsKey}|${aliasesKey}`;
  }

  public createContext(featuringStack: SymbolEntry[] = [], locals?: Record<string, SysML2Value>): ModelEvalContext {
    return {
      featuringStack: [...featuringStack],
      locals: new Map(locals ? Object.entries(locals) : []),
      visiting: new Set(),
      depth: 0,
    };
  }

  public makeSymbolInstance(
    sym: SymbolEntry,
    featuringStack: SymbolEntry[] = [],
  ): Extract<SysML2Value, { kind: "instance" }> {
    const directTypes = this.getDirectTypes(sym);
    const primaryType = directTypes[0]
      ? stripSurroundingQuotes(directTypes[0].name || directTypes[0].ruleName)
      : stripSurroundingQuotes(sym.name || sym.ruleName);
    const inst: Extract<SysML2Value, { kind: "instance" }> = {
      kind: "instance",
      typeName: primaryType,
      fields: new Map(),
    };
    this.symbolInstanceMap.set(inst, { sym, featuringStack: [...featuringStack] });
    return inst;
  }

  public getInstanceSymbol(val: SysML2Value): SymbolEntry | null {
    if (val.kind !== "instance") return null;
    return this.symbolInstanceMap.get(val)?.sym ?? null;
  }

  private lookupByNameUnquoted(name: string): SymbolEntry[] {
    const direct = this.db.byName(name);
    if (direct.length > 0) return direct;
    const quoted = `'${name}'`;
    return this.db.byName(quoted);
  }

  /** Resolves a symbol by qualified name (`Demo::carTotal` or `Demo::Vehicle::totalMass`). */
  public resolveQualified(fqn: string, scopeId: number | null = null): SymbolEntry | null {
    const segments = fqn
      .split("::")
      .map((s) => stripSurroundingQuotes(s.trim()))
      .filter(Boolean);
    if (segments.length === 0) return null;

    if (segments.length === 1) {
      const name = segments[0]!;
      // Walk up from scopeId first
      let curScope = scopeId;
      let guard = 0;
      while (curScope !== null && guard++ < 64) {
        const hit = this.db
          .childrenOf(curScope)
          .find(
            (c) =>
              !REFERENCE_ONLY_RULES.has(c.ruleName) &&
              stripSurroundingQuotes(getEffectiveMemberName(this.db, c)) === name,
          );
        if (hit) return hit;
        const p = this.db.symbol(curScope);
        curScope = p ? p.parentId : null;
      }
      const globalHits = this.lookupByNameUnquoted(name).filter((c) => !REFERENCE_ONLY_RULES.has(c.ruleName));
      return globalHits.find((c) => !c.resourceId?.startsWith("sysml2://stdlib/")) ?? globalHits[0] ?? null;
    }

    const candidates = this.lookupByNameUnquoted(segments[segments.length - 1]!);
    for (const cand of candidates) {
      if (this.matchesQualifiedSuffix(cand, segments)) return cand;
    }

    // Try walking from root packages
    const roots = this.lookupByNameUnquoted(segments[0]!);
    for (const root of roots) {
      let cur: SymbolEntry | undefined = root;
      for (let i = 1; i < segments.length && cur; i++) {
        const seg = segments[i]!;
        cur = this.findMemberSymbol(cur, seg) ?? undefined;
      }
      if (cur) return cur;
    }
    return null;
  }

  private matchesQualifiedSuffix(entry: SymbolEntry, segments: string[]): boolean {
    let cur: SymbolEntry | undefined = entry;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (!cur || stripSurroundingQuotes(cur.name) !== segments[i]) return false;
      cur = cur.parentId !== null ? this.db.symbol(cur.parentId) : undefined;
    }
    return true;
  }

  /** Gets direct supertypes/typed definitions of a symbol (inheritance + typing). */
  public getDirectTypes(entry: SymbolEntry): SymbolEntry[] {
    const out: SymbolEntry[] = [];
    const seen = new Set<number>();
    const addType = (nameOrSym: string | SymbolEntry | undefined, isRedefOrSubset = false) => {
      if (!nameOrSym) return;
      let sym: SymbolEntry | null =
        typeof nameOrSym === "string"
          ? this.resolveQualified(stripLeadingChars(nameOrSym, "~:"), entry.parentId)
          : nameOrSym;
      if (
        isRedefOrSubset &&
        typeof nameOrSym === "string" &&
        (!sym || sym.id === entry.id) &&
        entry.parentId !== null
      ) {
        const parentSym = this.db.symbol(entry.parentId);
        if (parentSym) {
          const shortName = stripSurroundingQuotes(stripLeadingChars(nameOrSym, "~:").split("::").pop()!);
          for (const sup of this.collectTypeChain(parentSym)) {
            if (sup.id === parentSym.id) continue;
            const hit = this.findMemberSymbol(sup, shortName);
            if (hit && hit.id !== entry.id) {
              sym = hit;
              break;
            }
          }
        }
      }
      if (sym && sym.id !== entry.id && !seen.has(sym.id)) {
        seen.add(sym.id);
        out.push(sym);
      }
    };

    if (entry.inherits) {
      for (const inh of entry.inherits) addType(inh, true);
    }
    for (const child of this.db.childrenOf(entry.id)) {
      if (
        (child.ruleName === "FeatureTyping" ||
          child.ruleName === "OwnedFeatureTyping" ||
          child.ruleName === "Subclassification" ||
          child.ruleName === "OwnedSubclassification" ||
          child.ruleName === "OwnedSubsetting" ||
          child.ruleName === "OwnedRedefinition") &&
        child.name
      ) {
        addType(child.name, child.ruleName === "OwnedRedefinition" || child.ruleName === "OwnedSubsetting");
      }
    }
    return out;
  }

  /** Collects type linearization (self + supertypes, BFS, cycle-guarded). */
  public collectTypeChain(entry: SymbolEntry): SymbolEntry[] {
    const chain: SymbolEntry[] = [];
    const visited = new Set<number>();
    const queue: SymbolEntry[] = [entry];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      chain.push(cur);
      for (const sup of this.getDirectTypes(cur)) {
        if (!visited.has(sup.id)) queue.push(sup);
      }
    }
    return chain;
  }

  private matchesMemberName(c: SymbolEntry, cleanName: string): boolean {
    if (stripSurroundingQuotes(getEffectiveMemberName(this.db, c)) === cleanName) {
      return true;
    }
    const redef = isRedefinitionSymbol(this.db, c);
    if (redef) {
      const redefShort = stripSurroundingQuotes(redef.split("::").pop() ?? "");
      if (redefShort === cleanName) return true;
    }
    return false;
  }

  private findBoundOccurrenceOverride(owner: SymbolEntry, cleanName: string, depth = 0): SymbolEntry | null {
    if (depth > 2) return null;
    for (const c of this.db.childrenOf(owner.id)) {
      if (c.ruleName === "OccurrenceUsage") {
        for (const sub of this.db.childrenOf(c.id)) {
          if (REFERENCE_ONLY_RULES.has(sub.ruleName)) continue;
          if (this.matchesMemberName(sub, cleanName) && extractFeatureValueExpressionText(this.db, sub) !== null) {
            return sub;
          }
        }
        const nested = this.findBoundOccurrenceOverride(c, cleanName, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  }

  /** Finds a member inside `owner` or its inherited definitions, prioritizing `:>>` redefinitions on `owner`. */
  public findMemberSymbol(owner: SymbolEntry, memberName: string): SymbolEntry | null {
    const cleanName = stripSurroundingQuotes(memberName.trim());
    // 1. Check direct children & `:>>` redefinitions on owner first
    const children = this.db.childrenOf(owner.id);
    for (const c of children) {
      if (REFERENCE_ONLY_RULES.has(c.ruleName)) continue;
      if (this.matchesMemberName(c, cleanName)) {
        return c;
      }
    }
    // 2. Walk inherited types
    let fallback: SymbolEntry | null = null;
    for (const t of this.collectTypeChain(owner)) {
      if (t.id === owner.id) continue;
      for (const c of this.db.childrenOf(t.id)) {
        if (REFERENCE_ONLY_RULES.has(c.ruleName)) continue;
        if (this.matchesMemberName(c, cleanName)) {
          if (extractFeatureValueExpressionText(this.db, c) !== null || !fallback) {
            fallback = c;
          }
          if (extractFeatureValueExpressionText(this.db, c) !== null) {
            return fallback;
          }
        }
      }
    }
    // 3. If inherited member is unbound (e.g. declared on Individual PartDef and bound in timeslices), check OccurrenceUsage children
    if (fallback && extractFeatureValueExpressionText(this.db, fallback) === null) {
      const occOverride = this.findBoundOccurrenceOverride(owner, cleanName);
      if (occOverride) return occOverride;
    }
    return fallback;
  }

  /** Recursively collects all owned and inherited/redefined (`:>>`) `PartUsage` descendants as symbol instances. */
  public collectSubpartsValue(ownerSym: SymbolEntry, featuringStack: SymbolEntry[] = []): SysML2Value {
    const items: SysML2Value[] = [];
    const activePath = new Set<number>();

    const walkOwner = (curOwner: SymbolEntry, curStack: SymbolEntry[], depth: number): void => {
      if (depth > 32 || activePath.has(curOwner.id)) return;
      activePath.add(curOwner.id);
      try {
        const chain = this.collectTypeChain(curOwner);
        const subsettedSlots = new Set<string>();
        const candidateParts: SymbolEntry[] = [];

        for (const cls of chain) {
          if (cls.resourceId?.startsWith("sysml2://stdlib/")) continue;
          for (const c of this.db.childrenOf(cls.id)) {
            if (c.ruleName !== "PartUsage") continue;
            candidateParts.push(c);
            for (const rel of this.db.childrenOf(c.id)) {
              if (rel.ruleName === "OwnedSubsetting" && rel.name) {
                subsettedSlots.add(stripSurroundingQuotes(rel.name.split("::").pop() ?? ""));
              }
            }
          }
        }

        const seenNames = new Set<string>();
        const childStack = [...curStack, curOwner];

        for (const c of candidateParts) {
          const effName = stripSurroundingQuotes(getEffectiveMemberName(this.db, c));
          const redef = isRedefinitionSymbol(this.db, c);
          const redefShort = redef ? stripSurroundingQuotes(redef.split("::").pop() ?? "") : "";

          if ((effName && seenNames.has(effName)) || (redefShort && seenNames.has(redefShort))) {
            continue;
          }
          if (effName) seenNames.add(effName);
          if (redefShort) seenNames.add(redefShort);

          const rawText = this.db.cstText(c.startOffset, c.endOffset, c) ?? "";
          if (/^\s*abstract\b/.test(rawText)) continue;

          const valText = extractFeatureValueExpressionText(this.db, c);
          if (valText === "null") continue;
          // Sequence alias redefinition like `part :>> stages[3] = (stage1, stage2, stage3);`
          if (valText && valText.startsWith("(")) continue;

          const mult = getSymbolMultiplicity(this.db, c);
          const hasPartChildren = this.db.childrenOf(c.id).some((gc) => gc.ruleName === "PartUsage");
          if (subsettedSlots.has(effName) && mult.upper === null && !hasPartChildren && valText === null) {
            continue;
          }
          if (mult.upper === null && !hasPartChildren && valText === null && effName === "subcomponents") {
            continue;
          }

          const count = mult.upper !== null && mult.lower === mult.upper && mult.upper > 1 ? mult.upper : 1;
          for (let k = 0; k < count; k++) {
            items.push(this.makeSymbolInstance(c, childStack));
          }
          walkOwner(c, childStack, depth + 1);
        }
      } finally {
        activePath.delete(curOwner.id);
      }
    };

    walkOwner(ownerSym, featuringStack, 0);
    return { kind: "sequence", items };
  }

  /** Resolves an identifier in the current featuring stack (innermost instance first). */
  private resolveInFeaturingStack(
    name: string,
    ctx: ModelEvalContext,
    lexicalScopeId: number | null = null,
  ): { sym: SymbolEntry; owner?: SymbolEntry } | null {
    // Innermost featuring context wins (supports `:>>` shadowing)
    for (let i = ctx.featuringStack.length - 1; i >= 0; i--) {
      const owner = ctx.featuringStack[i]!;
      const mem = this.findMemberSymbol(owner, name);
      if (mem) return { sym: mem, owner };
    }
    // Enclosing lexical scope
    const topOwner = ctx.featuringStack[ctx.featuringStack.length - 1];
    const resolved = this.resolveQualified(name, lexicalScopeId ?? topOwner?.id ?? null);
    if (resolved) return { sym: resolved };
    return null;
  }

  /** Checks `bind lhs = rhs;` connectors on the current featuring owner when `target` has no own expression. */
  private findBindingPartnerExpression(owner: SymbolEntry, memberName: string): string | null {
    for (const scope of this.collectTypeChain(owner)) {
      for (const child of this.db.childrenOf(scope.id)) {
        if (child.ruleName !== "BindingConnectorAsUsage") continue;
        const txt = this.db.cstText(child.startOffset, child.endOffset, child) ?? "";
        const m = txt.match(/bind\s+([A-Za-z0-9_.]+)\s*=\s*([A-Za-z0-9_.]+)\s*;/);
        if (!m) continue;
        const lhs = m[1]!;
        const rhs = m[2]!;
        if (lhs === memberName) return rhs;
        if (rhs === memberName) return lhs;
      }
    }
    return null;
  }

  /** Evaluates a feature symbol (e.g. `Demo::carTotal`) to an exact `SysML2Value`. */
  public evaluateFeature(sym: SymbolEntry, ctx: ModelEvalContext = this.createContext()): SysML2Value {
    return this.evaluateFeatureReport(sym, ctx).value;
  }

  private evaluateFeatureUncached(sym: SymbolEntry, ctx: ModelEvalContext): SysML2Value {
    const owner = ctx.featuringStack[ctx.featuringStack.length - 1];
    const visitKey = `${sym.id}:${owner?.id ?? "root"}`;
    if (ctx.visiting.has(visitKey)) {
      return makeUndecided("other", `Cyclic feature value reference on '${sym.name}'`, sym.name);
    }

    // Check enum literal
    if (sym.ruleName === "EnumeratedValue" || sym.ruleName === "EnumerationUsage") {
      const parent = sym.parentId !== null ? this.db.symbol(sym.parentId) : undefined;
      return { kind: "enum", typeName: parent?.name ?? "", literal: sym.name };
    }

    // Check if an outer featuring frame redefines this feature
    const targetMemberName = getEffectiveMemberName(this.db, sym);
    ctx.dependencies?.push({
      symbolId: sym.id,
      qualifiedName: this.getQualifiedName(sym),
      ruleName: sym.ruleName,
    });
    let effectiveSym = sym;
    let inheritedFallback: { sym: SymbolEntry; generalName: string } | null = null;
    const receiverOwner = ctx.featuringStack[ctx.featuringStack.length - 1];
    for (let i = ctx.featuringStack.length - 1; i >= 0; i--) {
      const frameOwner = ctx.featuringStack[i]!;
      const mem = this.findMemberSymbol(frameOwner, targetMemberName);
      if (mem && extractFeatureValueExpressionText(this.db, mem) !== null) {
        if (receiverOwner && mem.parentId !== receiverOwner.id) {
          const genSym = mem.parentId !== null ? this.db.symbol(mem.parentId) : undefined;
          inheritedFallback = { sym: mem, generalName: genSym?.name || frameOwner.name || frameOwner.ruleName };
        }
        effectiveSym = mem;
        break;
      }
    }

    const exprText = extractFeatureValueExpressionText(this.db, effectiveSym);
    if (exprText !== null) {
      ctx.visiting.add(visitKey);
      try {
        const ast = parseKermlExpression(exprText);
        const ownerForFeature = effectiveSym.parentId !== null ? this.db.symbol(effectiveSym.parentId) : owner;
        const nextStack =
          ownerForFeature &&
          !isPackageLike(ownerForFeature) &&
          !ctx.featuringStack.some((s) => s.id === ownerForFeature.id)
            ? ctx.featuringStack.length === 0
              ? [ownerForFeature]
              : [ownerForFeature, ...ctx.featuringStack]
            : ctx.featuringStack;
        const val = this.evaluateAst(
          ast,
          {
            ...ctx,
            featuringStack: nextStack,
          },
          effectiveSym.parentId,
        );
        if (val.kind === "undecided" && inheritedFallback) {
          ctx.hiddenDefaultFailures?.push({
            featureName: targetMemberName,
            generalName: inheritedFallback.generalName,
            reason: val.message,
          });
        }
        return val;
      } finally {
        ctx.visiting.delete(visitKey);
      }
    }

    // Check bind connector propagation on owner
    if (owner) {
      const partner = this.findBindingPartnerExpression(owner, sym.name);
      if (partner) {
        ctx.visiting.add(visitKey);
        try {
          return this.evaluateAst(parseKermlExpression(partner), ctx);
        } finally {
          ctx.visiting.delete(visitKey);
        }
      }
    }

    // Structural symbols (PartUsage, PartDefinition, SubjectUsage, OccurrenceUsage, etc.) materialize as symbol-backed instances
    if (isStructuralSymbol(effectiveSym)) {
      return this.makeSymbolInstance(effectiveSym, ctx.featuringStack);
    }

    // Check subsetting (`:>`) single-value inheritance when no own value exists
    const mult = getSymbolMultiplicity(this.db, effectiveSym);
    if (mult.upper === 1) {
      for (const child of this.db.childrenOf(effectiveSym.id)) {
        if (child.ruleName === "OwnedSubsetting" && child.name) {
          const target = this.resolveQualified(child.name, effectiveSym.parentId);
          if (target) {
            const targetMult = getSymbolMultiplicity(this.db, target);
            if (targetMult.upper === 1) {
              ctx.visiting.add(visitKey);
              try {
                return this.evaluateFeature(target, ctx);
              } finally {
                ctx.visiting.delete(visitKey);
              }
            }
          }
        }
      }
    }

    if (mult.isImplicitOpen) {
      return makeUndecided(
        "implicit_open_multiplicity",
        `\`${sym.name}\` declares no multiplicity, so it is a collection of any size; declare \`[1]\` for one value`,
        sym.name,
      );
    }

    return makeUndecided("unbound_feature", `Feature '${sym.name}' has no bound value`, sym.name);
  }

  /** Evaluates an expression string in an optional scope/featuring context. */
  public evaluateExpression(
    exprText: string,
    scope?: SymbolEntry | null,
    extraLocals?: Record<string, SysML2Value>,
  ): SysML2Value {
    const stack = scope && !isPackageLike(scope) ? [scope] : [];
    const ctx = this.createContext(stack, extraLocals);
    if (scope && isPackageLike(scope)) {
      // Seed package scope via temporary scope lookup
      const ast = parseKermlExpression(exprText);
      return this.evaluateAst(ast, ctx, scope.id);
    }
    return this.evaluateAst(parseKermlExpression(exprText), ctx, scope?.id ?? null);
  }

  private resolveMemberOnValue(targetVal: SysML2Value, memberName: string, ctx: ModelEvalContext): SysML2Value {
    if (targetVal.kind === "undecided") return targetVal;
    if (targetVal.kind === "instance") {
      const symInfo = this.symbolInstanceMap.get(targetVal);
      if (symInfo) {
        if (memberName === "subparts") {
          return this.collectSubpartsValue(symInfo.sym, symInfo.featuringStack);
        }
        if (memberName === "metadata") {
          return this.collectMetadataObjects(symInfo.sym);
        }
        if ((memberName === "declaredName" || memberName === "qualifiedName") && targetVal.fields.has(memberName)) {
          return targetVal.fields.get(memberName)!;
        }
        const memberSym = this.findMemberSymbol(symInfo.sym, memberName);
        if (memberSym) {
          const nextStack = [...symInfo.featuringStack, symInfo.sym];
          const boundExpr = extractFeatureValueExpressionText(this.db, memberSym);
          if (boundExpr === null && !isStructuralSymbol(memberSym)) {
            const mult = getSymbolMultiplicity(this.db, memberSym);
            if (mult.upper !== null && mult.lower === mult.upper && mult.upper > 1) {
              return {
                kind: "sequence",
                items: Array.from({ length: mult.upper }, () =>
                  this.evaluateFeature(memberSym, { ...ctx, featuringStack: nextStack }),
                ),
              };
            }
          }
          if (boundExpr === null && memberSym.ruleName === "PartUsage") {
            const mult = getSymbolMultiplicity(this.db, memberSym);
            if (mult.upper !== null && mult.lower === mult.upper && mult.upper > 1) {
              return {
                kind: "sequence",
                items: Array.from({ length: mult.upper }, () => this.makeSymbolInstance(memberSym, nextStack)),
              };
            }
          }
          return this.evaluateFeature(memberSym, { ...ctx, featuringStack: nextStack });
        }
      }
      return (
        targetVal.fields.get(memberName) ??
        makeUndecided("unbound_feature", `Field '${memberName}' not found on '${targetVal.typeName}'`)
      );
    }
    if (targetVal.kind === "sequence") {
      const projected: SysML2Value[] = [];
      for (const item of targetVal.items) {
        const res = this.resolveMemberOnValue(item, memberName, ctx);
        if (res.kind === "sequence") {
          projected.push(...res.items);
        } else {
          projected.push(res);
        }
      }
      return { kind: "sequence", items: projected };
    }
    return makeUndecided("unsupported_construct", `Cannot access '.${memberName}' on '${targetVal.kind}'`);
  }

  /** Evaluates a parsed `SysML2ExprAst` against `QueryDB`. */
  public evaluateAst(node: SysML2ExprAst, ctx: ModelEvalContext, lexicalScopeId: number | null = null): SysML2Value {
    switch (node.kind) {
      case "NumberLiteral":
        return node.raw ? fromNumberLiteralText(node.raw) : fromJsNumber(node.value);
      case "BooleanLiteral":
        return { kind: "boolean", value: node.value };
      case "StringLiteral":
        return { kind: "string", value: node.value };
      case "NullLiteral":
        return { kind: "sequence", items: [] };
      case "Identifier": {
        if (ctx.locals.has(node.name)) {
          return ctx.locals.get(node.name)!;
        }
        if (ctx.symbolAliases?.has(node.name)) {
          return this.evaluateFeature(ctx.symbolAliases.get(node.name)!, ctx);
        }
        // Handle `a.b.c` or `Pkg::a::b`
        if (node.name.includes(".")) {
          const parts = node.name.split(".");
          let curAst: SysML2ExprAst = { kind: "Identifier", name: parts[0]! };
          for (let i = 1; i < parts.length; i++) {
            curAst = { kind: "MemberExpr", target: curAst, member: parts[i]! };
          }
          return this.evaluateAst(curAst, ctx, lexicalScopeId);
        }
        if (node.name.includes("::")) {
          const sym = this.resolveQualified(node.name, lexicalScopeId);
          if (!sym) {
            if (node.name.endsWith("::eulerNumber")) {
              return { kind: "approx", value: Math.E };
            }
            return makeUndecided("unbound_feature", `Unresolved qualified name '${node.name}'`, node.name);
          }
          if (
            node.name.endsWith("::eulerNumber") &&
            sym.resourceId?.startsWith("sysml2://stdlib/") &&
            extractFeatureValueExpressionText(this.db, sym) === null
          ) {
            return { kind: "approx", value: Math.E };
          }
          return this.evaluateFeature(sym, ctx);
        }
        const hit = this.resolveInFeaturingStack(node.name, ctx, lexicalScopeId);
        if (hit) {
          if (
            node.name === "eulerNumber" &&
            hit.sym.resourceId?.startsWith("sysml2://stdlib/") &&
            extractFeatureValueExpressionText(this.db, hit.sym) === null
          ) {
            return { kind: "approx", value: Math.E };
          }
          return this.evaluateFeature(hit.sym, ctx);
        }
        if (lexicalScopeId !== null) {
          const scoped = this.resolveQualified(node.name, lexicalScopeId);
          if (scoped) {
            if (
              node.name === "eulerNumber" &&
              scoped.resourceId?.startsWith("sysml2://stdlib/") &&
              extractFeatureValueExpressionText(this.db, scoped) === null
            ) {
              return { kind: "approx", value: Math.E };
            }
            return this.evaluateFeature(scoped, ctx);
          }
        }
        if (node.name === "eulerNumber") {
          return { kind: "approx", value: Math.E };
        }
        return makeUndecided("unbound_feature", `Unbound feature '${node.name}'`, node.name);
      }
      case "MemberExpr": {
        // Metadata reflection (`X.metadata`)
        if (node.member === "metadata" && node.target.kind === "Identifier" && !ctx.locals.has(node.target.name)) {
          const targetSym =
            ctx.symbolAliases?.get(node.target.name) ??
            this.resolveInFeaturingStack(node.target.name, ctx, lexicalScopeId)?.sym ??
            this.resolveQualified(node.target.name, lexicalScopeId);
          if (targetSym) {
            return this.collectMetadataObjects(targetSym);
          }
        }

        // Reflective `.subparts` on any identifier referencing a PartUsage / PartDefinition / SubjectUsage
        if (node.member === "subparts" && node.target.kind === "Identifier" && !ctx.locals.has(node.target.name)) {
          const targetSym =
            ctx.symbolAliases?.get(node.target.name) ??
            this.resolveInFeaturingStack(node.target.name, ctx, lexicalScopeId)?.sym ??
            this.resolveQualified(node.target.name, lexicalScopeId);
          if (targetSym) {
            const boundExprText = extractFeatureValueExpressionText(this.db, targetSym);
            if (boundExprText !== null) {
              const evalTarget = this.evaluateFeature(targetSym, ctx);
              return this.resolveMemberOnValue(evalTarget, "subparts", ctx);
            }
            return this.collectSubpartsValue(targetSym, ctx.featuringStack);
          }
        }

        // If target is an identifier referring to a model feature or part usage, handle featuring-context rollups
        if (node.target.kind === "Identifier" && !ctx.locals.has(node.target.name)) {
          const aliasedTarget = ctx.symbolAliases?.get(node.target.name);
          const targetSym =
            aliasedTarget ??
            this.resolveInFeaturingStack(node.target.name, ctx, lexicalScopeId)?.sym ??
            this.resolveQualified(node.target.name, lexicalScopeId);
          if (targetSym) {
            const boundExprText = extractFeatureValueExpressionText(this.db, targetSym);
            // If targetSym has a value binding (e.g. `attribute pt = new Point(x = 7);`, `sic = launchVehicle.stage1;`, `default null`), evaluate its value directly
            if (boundExprText !== null) {
              const evalTarget = this.evaluateFeature(targetSym, ctx);
              return this.resolveMemberOnValue(evalTarget, node.member, ctx);
            }
            const memberSym = this.findMemberSymbol(targetSym, node.member);
            const mult = getSymbolMultiplicity(this.db, targetSym);
            if (!aliasedTarget && mult.isImplicitOpen) {
              return makeUndecided(
                "implicit_open_multiplicity",
                `a chain through \`${targetSym.name}\`, which declares no multiplicity and so is a collection of any size; declare \`[1]\` on it for one value`,
                targetSym.name,
              );
            }
            if (!aliasedTarget && (mult.upper === null || mult.lower !== mult.upper)) {
              return makeUndecided(
                "non_scalar_collection",
                `a chain through an unbound collection \`${targetSym.name}\``,
                targetSym.name,
              );
            }
            if (!memberSym) {
              return makeUndecided("unbound_feature", `Member '${node.member}' not found on '${targetSym.name}'`);
            }
            if (aliasedTarget || mult.upper === 1) {
              return this.evaluateFeature(memberSym, {
                ...ctx,
                featuringStack: [...ctx.featuringStack, targetSym],
              });
            }
            // Exact multiplicity > 1 (e.g. `part wheels : Wheel[4]; wheels.mass`)
            const count = mult.upper ?? 0;
            const items: SysML2Value[] = [];
            for (let idx = 0; idx < count; idx++) {
              items.push(
                this.evaluateFeature(memberSym, {
                  ...ctx,
                  featuringStack: [...ctx.featuringStack, targetSym],
                }),
              );
            }
            return { kind: "sequence", items };
          }
        }

        const targetVal = this.evaluateAst(node.target, ctx, lexicalScopeId);
        return this.resolveMemberOnValue(targetVal, node.member, ctx);
      }
      case "QuantityExpr": {
        const mag = unwrapSingletonSequence(this.evaluateAst(node.expr, ctx, lexicalScopeId));
        if (mag.kind === "undecided") return mag;
        const unitResolved = resolveExactUnitScale(node.unitText, this.db);
        if (!unitResolved) {
          return makeUndecided("unsupported_construct", `Unknown measurement unit '${node.unitText}'`);
        }
        const rat = toRational(mag);
        const num = rat ?? toJsNumber(mag);
        if (num === null) {
          return makeUndecided("unsupported_construct", `Quantity magnitude must be numeric, got '${mag.kind}'`);
        }
        if (unitResolved.kind === "percent") {
          const pctRat = new Rational(1n, 100n, true);
          return typeof num === "number"
            ? { kind: "approx", value: num * 0.01 }
            : normalizeNumericScalar(num.mul(pctRat));
        }
        return {
          kind: "quantity",
          magnitude: num,
          dimension: unitResolved.info.dimension,
          scale: unitResolved.info.scale,
          unitDisplay: unitResolved.info.display,
        };
      }
      case "SequenceExpr":
        return { kind: "sequence", items: node.items.map((i) => this.evaluateAst(i, ctx, lexicalScopeId)) };
      case "RangeExpr": {
        const sVal = unwrapSingletonSequence(this.evaluateAst(node.start, ctx, lexicalScopeId));
        const eVal = unwrapSingletonSequence(this.evaluateAst(node.end, ctx, lexicalScopeId));
        if (sVal.kind === "undecided") return sVal;
        if (eVal.kind === "undecided") return eVal;
        if (sVal.kind !== "integer" || eVal.kind !== "integer") {
          return makeUndecided("unsupported_construct", "Range bounds must be integers");
        }
        if (eVal.value - sVal.value > 10_000n) {
          return makeUndecided("unsupported_construct", "Range exceeds evaluation limit (10,000 elements)");
        }
        const items: SysML2Value[] = [];
        for (let k = sVal.value; k <= eVal.value; k += 1n) items.push({ kind: "integer", value: k });
        return { kind: "sequence", items };
      }
      case "NewExpr":
        return this.evaluateConstructor(node.typeName, node.args, ctx, lexicalScopeId);
      case "CallExpr": {
        const shortFn = (node.callee.includes("::") ? node.callee.split("::").pop()! : node.callee).toLowerCase();
        // Check OccurrenceFunctions::isDuring(phase) before stdlib calc resolution
        if (shortFn === "isduring" && node.args.length >= 1) {
          return this.evaluateIsDuring(node.args[0]!, ctx, lexicalScopeId);
        }
        // Check user-defined calc def
        const calcSym = this.resolveCalcSymbol(node.callee, lexicalScopeId);
        if (calcSym) {
          return this.invokeCalc(calcSym, node.namedArgs ?? node.args.map((value) => ({ value })), ctx, lexicalScopeId);
        }
        // Check model-query intrinsics (`ownedFeature(Demo::Vehicle)`, `all(Type)`)
        if (shortFn === "ownedfeature" && node.args.length === 1 && node.args[0]!.kind === "Identifier") {
          const ownerSym =
            this.resolveInFeaturingStack(node.args[0]!.name, ctx)?.sym ??
            this.resolveQualified(node.args[0]!.name, lexicalScopeId);
          if (!ownerSym) {
            return makeUndecided("unbound_feature", `Unknown element '${node.args[0]!.name}' in ownedFeature()`);
          }
          const items: SysML2Value[] = [];
          for (const child of this.db.childrenOf(ownerSym.id)) {
            if (REFERENCE_ONLY_RULES.has(child.ruleName)) continue;
            if (!isUsageLike(child)) continue;
            const fields = new Map<string, SysML2Value>();
            fields.set("declaredName", { kind: "string", value: getEffectiveMemberName(this.db, child) });
            fields.set("qualifiedName", { kind: "string", value: this.getQualifiedName(child) });
            const types = this.getDirectTypes(child);
            const primaryType = types[0] ? this.getQualifiedName(types[0]) : child.ruleName;
            const inst: Extract<SysML2Value, { kind: "instance" }> = {
              kind: "instance",
              typeName: primaryType,
              fields,
            };
            this.symbolInstanceMap.set(inst, { sym: child, featuringStack: [...ctx.featuringStack, ownerSym] });
            items.push(inst);
          }
          return { kind: "sequence", items };
        }
        if (shortFn === "all" && node.args.length === 1 && node.args[0]!.kind === "Identifier") {
          const typeSym = this.resolveQualified(node.args[0]!.name, lexicalScopeId);
          if (!typeSym) return { kind: "sequence", items: [] };
          const items: SysML2Value[] = [];
          for (const sym of this.db.allEntries()) {
            if (sym.resourceId?.startsWith("sysml2://stdlib/") || REFERENCE_ONLY_RULES.has(sym.ruleName)) continue;
            if (!isUsageLike(sym)) continue;
            if (this.collectTypeChain(sym).some((t) => t.id === typeSym.id)) {
              const fields = new Map<string, SysML2Value>();
              fields.set("declaredName", { kind: "string", value: getEffectiveMemberName(this.db, sym) });
              fields.set("qualifiedName", { kind: "string", value: this.getQualifiedName(sym) });
              const inst: Extract<SysML2Value, { kind: "instance" }> = {
                kind: "instance",
                typeName: this.getQualifiedName(typeSym),
                fields,
              };
              this.symbolInstanceMap.set(inst, { sym, featuringStack: [...ctx.featuringStack] });
              items.push(inst);
            }
          }
          return { kind: "sequence", items };
        }
        // Check cardinality intrinsics directly on feature symbols (`size(xs)`, `isEmpty(xs)`, `notEmpty(xs)`)
        if (
          (shortFn === "size" || shortFn === "isempty" || shortFn === "notempty") &&
          node.args.length === 1 &&
          node.args[0]!.kind === "Identifier" &&
          !ctx.locals.has(node.args[0]!.name)
        ) {
          const sym =
            this.resolveInFeaturingStack(node.args[0]!.name, ctx)?.sym ??
            this.resolveQualified(node.args[0]!.name, lexicalScopeId);
          if (sym) {
            const mult = getSymbolMultiplicity(this.db, sym);
            if (shortFn === "size") {
              if (mult.upper !== null && mult.lower === mult.upper) {
                return { kind: "integer", value: BigInt(mult.upper) };
              }
              return makeUndecided("non_scalar_collection", `Cardinality of '${sym.name}' is not fixed`);
            }
            if (shortFn === "notempty") {
              if (mult.lower >= 1) return { kind: "boolean", value: true };
              if (mult.upper === 0) return { kind: "boolean", value: false };
              return makeUndecided("non_scalar_collection", `Emptiness of '${sym.name}' is undecided`);
            }
            if (shortFn === "isempty") {
              if (mult.upper === 0) return { kind: "boolean", value: true };
              if (mult.lower >= 1) return { kind: "boolean", value: false };
              return makeUndecided("non_scalar_collection", `Emptiness of '${sym.name}' is undecided`);
            }
          }
        }
        // Check KerML Time::TimeOf / Time::DurationOf on occurrence symbols before evaluating args
        if ((shortFn === "timeof" || shortFn === "durationof") && node.args.length >= 1) {
          const targetRef = this.resolveSymbolFromAst(node.args[0]!, ctx, lexicalScopeId);
          if (targetRef) {
            return this.evaluateOccurrenceTiming(shortFn, targetRef.sym, ctx, targetRef.stack);
          }
        }
        const argVals = node.args.map((a) => this.evaluateAst(a, ctx, lexicalScopeId));
        return this.evalIntrinsic(shortFn, argVals);
      }
      case "ArrowExpr": {
        const targetVal = this.evaluateAst(node.target, ctx, lexicalScopeId);
        const argVals = (node.args ?? []).map((a) => this.evaluateAst(a, ctx, lexicalScopeId));
        const fnLower = node.fn.toLowerCase();
        if (node.lambda) {
          if (targetVal.kind === "undecided") return targetVal;
          const items = targetVal.kind === "sequence" ? targetVal.items : [targetVal];
          const p0 = node.lambda.params[0] ?? "x";
          if (fnLower === "select" || fnLower === "reject") {
            const kept: SysML2Value[] = [];
            for (const item of items) {
              const baseLocals = new Map(ctx.locals);
              baseLocals.set(p0, item);
              const nextLocals = this.bindLambdaLocals(node.lambda, baseLocals, ctx, lexicalScopeId);
              const res = unwrapSingletonSequence(
                this.evaluateAst(node.lambda.body, { ...ctx, locals: nextLocals }, lexicalScopeId),
              );
              if (res.kind === "undecided") return res;
              if (res.kind !== "boolean") {
                return makeUndecided("unsupported_construct", `${node.fn} predicate must evaluate to Boolean`);
              }
              if ((fnLower === "select" && res.value) || (fnLower === "reject" && !res.value)) kept.push(item);
            }
            return { kind: "sequence", items: kept };
          }
          if (fnLower === "collect") {
            return {
              kind: "sequence",
              items: items.map((item) => {
                const baseLocals = new Map(ctx.locals);
                baseLocals.set(p0, item);
                const nextLocals = this.bindLambdaLocals(node.lambda!, baseLocals, ctx, lexicalScopeId);
                return this.evaluateAst(node.lambda!.body, { ...ctx, locals: nextLocals }, lexicalScopeId);
              }),
            };
          }
          if (fnLower === "forall" || fnLower === "exists") {
            let undecidedSeen: SysML2Value | null = null;
            for (const item of items) {
              const baseLocals = new Map(ctx.locals);
              baseLocals.set(p0, item);
              const nextLocals = this.bindLambdaLocals(node.lambda, baseLocals, ctx, lexicalScopeId);
              const res = unwrapSingletonSequence(
                this.evaluateAst(node.lambda.body, { ...ctx, locals: nextLocals }, lexicalScopeId),
              );
              if (res.kind === "boolean") {
                if (fnLower === "forall" && !res.value) return { kind: "boolean", value: false };
                if (fnLower === "exists" && res.value) return { kind: "boolean", value: true };
              } else if (res.kind === "undecided") {
                undecidedSeen = res;
              }
            }
            return undecidedSeen ?? { kind: "boolean", value: fnLower === "forall" };
          }
          if (fnLower === "reduce") {
            if (items.length === 0) return { kind: "sequence", items: [] };
            const p1 = node.lambda.params[1] ?? "y";
            let acc = items[0]!;
            for (let i = 1; i < items.length; i++) {
              const baseLocals = new Map(ctx.locals);
              baseLocals.set(p0, acc);
              baseLocals.set(p1, items[i]!);
              const nextLocals = this.bindLambdaLocals(node.lambda, baseLocals, ctx, lexicalScopeId);
              acc = this.evaluateAst(node.lambda.body, { ...ctx, locals: nextLocals }, lexicalScopeId);
              if (acc.kind === "undecided") return acc;
            }
            return acc;
          }
        }
        return this.evalIntrinsic(fnLower, [targetVal, ...argVals]);
      }
      case "TypeOpExpr":
        return this.evaluateTypeOp(node.op, node.expr, node.targetType, ctx, lexicalScopeId);
      case "UnaryExpr": {
        const v = unwrapSingletonSequence(this.evaluateAst(node.operand, ctx, lexicalScopeId));
        if (node.op === "not") {
          if (v.kind === "undecided") return v;
          if (v.kind === "boolean") return { kind: "boolean", value: !v.value };
          return makeUndecided("unsupported_construct", `Cannot negate '${v.kind}'`);
        }
        return node.op === "-" ? negSysML2Value(v) : v;
      }
      case "ConditionalExpr": {
        const c = unwrapSingletonSequence(this.evaluateAst(node.condition, ctx, lexicalScopeId));
        if (c.kind === "undecided") return c;
        if (c.kind !== "boolean") return makeUndecided("unsupported_construct", "Condition must be Boolean");
        return c.value
          ? this.evaluateAst(node.thenExpr, ctx, lexicalScopeId)
          : this.evaluateAst(node.elseExpr, ctx, lexicalScopeId);
      }
      case "IndexExpr": {
        const target = this.evaluateAst(node.target, ctx, lexicalScopeId);
        const idx = unwrapSingletonSequence(this.evaluateAst(node.index, ctx, lexicalScopeId));
        if (target.kind === "undecided") return target;
        if (idx.kind === "undecided") return idx;
        if (idx.kind !== "integer") return makeUndecided("unsupported_construct", "Index must be an integer");
        const items = target.kind === "sequence" ? target.items : [target];
        const i = Number(idx.value) - 1;
        return i >= 0 && i < items.length ? items[i]! : { kind: "sequence", items: [] };
      }
      case "BinaryExpr": {
        if (node.op === "??") {
          const l = this.evaluateAst(node.left, ctx, lexicalScopeId);
          if (l.kind === "sequence" && l.items.length === 0) return this.evaluateAst(node.right, ctx, lexicalScopeId);
          return l;
        }
        if (node.op === "and" || node.op === "or" || node.op === "implies" || node.op === "xor") {
          const l = unwrapSingletonSequence(this.evaluateAst(node.left, ctx, lexicalScopeId));
          if (node.op === "and" && l.kind === "boolean" && !l.value) return { kind: "boolean", value: false };
          if (node.op === "or" && l.kind === "boolean" && l.value) return { kind: "boolean", value: true };
          if (node.op === "implies" && l.kind === "boolean" && !l.value) return { kind: "boolean", value: true };
          const r = unwrapSingletonSequence(this.evaluateAst(node.right, ctx, lexicalScopeId));
          if (node.op === "and" && r.kind === "boolean" && !r.value) return { kind: "boolean", value: false };
          if (node.op === "or" && r.kind === "boolean" && r.value) return { kind: "boolean", value: true };
          if (node.op === "implies" && r.kind === "boolean" && r.value) return { kind: "boolean", value: true };
          if (l.kind === "undecided") return l;
          if (r.kind === "undecided") return r;
          if (l.kind === "boolean" && r.kind === "boolean") {
            if (node.op === "and") return { kind: "boolean", value: l.value && r.value };
            if (node.op === "or") return { kind: "boolean", value: l.value || r.value };
            if (node.op === "xor") return { kind: "boolean", value: l.value !== r.value };
            return { kind: "boolean", value: !l.value || r.value };
          }
          return makeUndecided("unsupported_construct", `Operator '${node.op}' requires boolean operands`);
        }
        const lv = this.evaluateAst(node.left, ctx, lexicalScopeId);
        const rv = this.evaluateAst(node.right, ctx, lexicalScopeId);
        switch (node.op) {
          case "+": {
            if (lv.kind === "quantity" && this.emptySumZeros.has(rv)) return lv;
            if (rv.kind === "quantity" && this.emptySumZeros.has(lv)) return rv;
            if (this.emptySumZeros.has(lv) && this.emptySumZeros.has(rv)) {
              const z: SysML2Value = { kind: "integer", value: 0n };
              this.emptySumZeros.add(z);
              return z;
            }
            return addSysML2Values(lv, rv);
          }
          case "-": {
            if (lv.kind === "quantity" && this.emptySumZeros.has(rv)) return lv;
            if (rv.kind === "quantity" && this.emptySumZeros.has(lv)) return negSysML2Value(rv);
            if (this.emptySumZeros.has(lv) && this.emptySumZeros.has(rv)) {
              const z: SysML2Value = { kind: "integer", value: 0n };
              this.emptySumZeros.add(z);
              return z;
            }
            return subSysML2Values(lv, rv);
          }
          case "*":
            return mulSysML2Values(lv, rv);
          case "/":
            return divSysML2Values(lv, rv);
          case "%":
            return modSysML2Values(lv, rv);
          case "^":
            return this.powEnhanced(lv, rv);
          default: {
            if ((node.op === "==" || node.op === "!=") && lv.kind === "instance" && rv.kind === "instance") {
              const lSym = this.symbolInstanceMap.get(lv);
              const rSym = this.symbolInstanceMap.get(rv);
              if (lSym && rSym) {
                const eq = lSym.sym.id === rSym.sym.id;
                return { kind: "boolean", value: node.op === "==" ? eq : !eq };
              }
            }
            let cmpLeft = lv;
            let cmpRight = rv;
            if (lv.kind === "quantity" && this.emptySumZeros.has(rv)) {
              cmpRight = {
                kind: "quantity",
                magnitude: Rational.ZERO,
                dimension: lv.dimension,
                scale: lv.scale,
                unitDisplay: lv.unitDisplay,
              };
            } else if (rv.kind === "quantity" && this.emptySumZeros.has(lv)) {
              cmpLeft = {
                kind: "quantity",
                magnitude: Rational.ZERO,
                dimension: rv.dimension,
                scale: rv.scale,
                unitDisplay: rv.unitDisplay,
              };
            }
            const cmp = compareSysML2Values(node.op, cmpLeft, cmpRight);
            if (cmp.verdict === "undecided") {
              return makeUndecided("unbound_feature", cmp.reason ?? "Indeterminate comparison");
            }
            return { kind: "boolean", value: cmp.verdict === "satisfied" };
          }
        }
      }
      case "LambdaExpr":
        return makeUndecided("unsupported_construct", "Standalone lambda cannot be evaluated without application");
      case "QuantifiedExpr":
        return makeUndecided(
          "unsupported_construct",
          `Unbounded quantifier '${node.quantifier} ${node.varName}' requires formal solver verification`,
        );
    }
  }

  private bindLambdaLocals(
    lambda: Extract<SysML2ExprAst, { kind: "LambdaExpr" }>,
    baseLocals: Map<string, SysML2Value>,
    ctx: ModelEvalContext,
    scopeId: number | null,
  ): Map<string, SysML2Value> {
    const nextLocals = new Map(baseLocals);
    if (lambda.localBindings) {
      for (const b of lambda.localBindings) {
        const val = this.evaluateAst(b.expr, { ...ctx, locals: nextLocals }, scopeId);
        nextLocals.set(b.name, val);
      }
    }
    return nextLocals;
  }

  private resolveCalcSymbol(name: string, scopeId: number | null): SymbolEntry | null {
    const sym = this.resolveQualified(name, scopeId);
    if (!sym) return null;
    if (
      sym.ruleName === "CalculationDefinition" ||
      sym.ruleName === "CalculationUsage" ||
      sym.ruleName === "Function"
    ) {
      // Ignore abstract stdlib declarations with no body so built-in intrinsics (`sum`, `sin`, etc.) handle them
      if (sym.resourceId?.startsWith("sysml2://stdlib/") && extractBodyResultExpressionText(this.db, sym) === null) {
        return null;
      }
      return sym;
    }
    return null;
  }

  /** Invokes a `calc def` with positional and named arguments (bounded recursion). */
  public invokeCalc(
    calcSym: SymbolEntry,
    args: readonly { name?: string | undefined; value: SysML2ExprAst }[],
    ctx: ModelEvalContext,
    lexicalScopeId: number | null,
  ): SysML2Value {
    if (ctx.depth >= MAX_CALC_DEPTH) {
      return makeUndecided(
        "unsupported_construct",
        `Calculation '${calcSym.name}' exceeded recursion depth ${MAX_CALC_DEPTH}`,
      );
    }

    const params = this.db.childrenOf(calcSym.id).filter((c) => {
      const dir = (c.metadata?.["direction"] as string | undefined) ?? "";
      if (dir === "in" || dir === "inout") return true;
      const txt = this.db.cstText(c.startOffset, c.endOffset, c) ?? "";
      return /^\s*in\b/.test(txt);
    });

    const nextLocals = new Map<string, SysML2Value>();
    let posIdx = 0;
    for (const arg of args) {
      const val = this.evaluateAst(arg.value, ctx, lexicalScopeId);
      if (arg.name) {
        nextLocals.set(arg.name, val);
      } else {
        const param = params[posIdx++];
        if (param?.name) nextLocals.set(param.name, val);
      }
    }

    // Bind defaults for any omitted parameter
    for (const p of params) {
      if (p.name && !nextLocals.has(p.name)) {
        const defText = extractFeatureValueExpressionText(this.db, p);
        if (defText) {
          nextLocals.set(
            p.name,
            this.evaluateAst(parseKermlExpression(defText), { ...ctx, locals: nextLocals }, calcSym.id),
          );
        }
      }
    }

    const bodyCtx: ModelEvalContext = {
      featuringStack: [...ctx.featuringStack, calcSym],
      locals: nextLocals,
      visiting: new Set(ctx.visiting),
      depth: ctx.depth + 1,
    };

    // Evaluate intermediate local bindings inside calc body (`payloadMass = ...; initialMass = ...;`)
    const intermediates = extractCalcIntermediateBindings(this.db, calcSym);
    for (const inter of intermediates) {
      const val = this.evaluateAst(parseKermlExpression(inter.expr), bodyCtx, calcSym.id);
      nextLocals.set(inter.name, val);
    }

    const resultText = extractBodyResultExpressionText(this.db, calcSym);
    if (!resultText) {
      return makeUndecided("unsupported_construct", `Calculation '${calcSym.name}' has no result expression`);
    }

    return this.evaluateAst(parseKermlExpression(resultText), bodyCtx, calcSym.id);
  }

  private evaluateConstructor(
    typeName: string,
    args: readonly { name?: string | undefined; value: SysML2ExprAst }[],
    ctx: ModelEvalContext,
    lexicalScopeId: number | null,
  ): SysML2Value {
    const typeSym = this.resolveQualified(typeName, lexicalScopeId);
    if (!typeSym) {
      return makeUndecided("unbound_feature", `Unknown constructor type '${typeName}'`);
    }

    // Collect public features: own in declaration order, then inherited ones
    const features: SymbolEntry[] = [];
    const seen = new Set<string>();
    for (const cls of this.collectTypeChain(typeSym)) {
      for (const c of this.db.childrenOf(cls.id)) {
        if (!c.name || !isUsageLike(c) || seen.has(c.name)) continue;
        seen.add(c.name);
        features.push(c);
      }
    }

    const fields = new Map<string, SysML2Value>();
    let posIdx = 0;
    for (const arg of args) {
      const val = this.evaluateAst(arg.value, ctx, lexicalScopeId);
      if (arg.name) {
        fields.set(arg.name, val);
      } else {
        const feat = features[posIdx++];
        if (feat) fields.set(feat.name, val);
      }
    }

    for (const feat of features) {
      if (!fields.has(feat.name)) {
        const defExpr = extractFeatureValueExpressionText(this.db, feat);
        if (defExpr) {
          fields.set(feat.name, this.evaluateAst(parseKermlExpression(defExpr), ctx, typeSym.id));
        }
      }
    }

    return { kind: "instance", typeName: typeSym.name, fields };
  }

  private collectMetadataObjects(sym: SymbolEntry): SysML2Value {
    const items: SysML2Value[] = [];
    for (const c of this.db.childrenOf(sym.id)) {
      if (c.ruleName === "MetadataUsage" || c.ruleName === "PrefixMetadataUsage") {
        const fields = new Map<string, SysML2Value>();
        for (const f of this.db.childrenOf(c.id)) {
          const valText = extractFeatureValueExpressionText(this.db, f);
          if (f.name && valText) {
            fields.set(f.name, this.evaluateExpression(valText, c));
          }
        }
        items.push({ kind: "instance", typeName: c.name || "Metadata", fields });
      }
    }
    // Reflective metaclass instance (KerML 9.2)
    const metaFields = new Map<string, SysML2Value>();
    metaFields.set("declaredName", { kind: "string", value: sym.name });
    metaFields.set("metaclass", { kind: "string", value: sym.ruleName });
    items.push({ kind: "instance", typeName: `SysML::${sym.ruleName}`, fields: metaFields });
    return { kind: "sequence", items };
  }

  private evaluateTypeOp(
    op: "istype" | "hastype" | "as" | "meta" | "@" | "@@",
    expr: SysML2ExprAst,
    targetType: string,
    ctx: ModelEvalContext,
    lexicalScopeId: number | null,
  ): SysML2Value {
    if (op === "meta" || op === "@" || op === "@@") {
      if (expr.kind === "Identifier") {
        const sym =
          this.resolveInFeaturingStack(expr.name, ctx)?.sym ?? this.resolveQualified(expr.name, lexicalScopeId);
        if (sym) {
          const metaSeq = this.collectMetadataObjects(sym);
          if (metaSeq.kind === "sequence") {
            const shortTarget = targetType.split("::").pop()!;
            const matching = metaSeq.items.filter(
              (m) => m.kind === "instance" && (m.typeName === targetType || m.typeName.endsWith(`::${shortTarget}`)),
            );
            if (op === "meta") return { kind: "sequence", items: matching };
            if (op === "@") return { kind: "boolean", value: matching.length > 0 };
            return { kind: "boolean", value: matching.length === metaSeq.items.length && matching.length > 0 };
          }
        }
      }
      return makeUndecided("open_world_classification", `Cannot reflect metadata for '${formatSysML2Expr(expr)}'`);
    }

    const val = unwrapSingletonSequence(this.evaluateAst(expr, ctx, lexicalScopeId));
    const shortTarget = targetType.split("::").pop()!;

    if (op === "as") {
      if (val.kind === "undecided") return val;
      return val;
    }

    // Closed scalar & instance classification
    if (val.kind === "instance") {
      const cleanTarget = stripSurroundingQuotes(targetType);
      const cleanShortTarget = stripSurroundingQuotes(shortTarget);
      const symInfo = this.symbolInstanceMap.get(val);
      const sym = symInfo?.sym ?? this.resolveQualified(val.typeName, lexicalScopeId);
      if (sym) {
        if (
          (sym.ruleName === "PartUsage" || sym.ruleName === "PartDefinition") &&
          ["Part", "Item", "Object", "Occurrence", "Anything"].includes(cleanShortTarget)
        ) {
          return { kind: "boolean", value: true };
        }
        const targetSym = this.resolveQualified(targetType, lexicalScopeId);
        const chain = this.collectTypeChain(sym);
        const hit = chain.some(
          (t) =>
            (targetSym !== null && t.id === targetSym.id) ||
            stripSurroundingQuotes(t.name) === cleanTarget ||
            stripSurroundingQuotes(t.name) === cleanShortTarget ||
            this.getQualifiedName(t) === targetType,
        );
        return { kind: "boolean", value: hit };
      }
      return {
        kind: "boolean",
        value:
          stripSurroundingQuotes(val.typeName) === cleanTarget ||
          stripSurroundingQuotes(val.typeName) === cleanShortTarget,
      };
    }
    if (val.kind === "integer") {
      return { kind: "boolean", value: ["Integer", "Real", "Rational", "Number", "ScalarValue"].includes(shortTarget) };
    }
    if (val.kind === "rational" || val.kind === "approx") {
      return { kind: "boolean", value: ["Real", "Rational", "Number", "ScalarValue"].includes(shortTarget) };
    }
    if (val.kind === "boolean") {
      return { kind: "boolean", value: ["Boolean", "ScalarValue"].includes(shortTarget) };
    }
    if (val.kind === "string") {
      return { kind: "boolean", value: ["String", "ScalarValue"].includes(shortTarget) };
    }

    // Open-world check on model element declaration
    if (expr.kind === "Identifier") {
      const sym = this.resolveInFeaturingStack(expr.name, ctx)?.sym ?? this.resolveQualified(expr.name, lexicalScopeId);
      if (sym) {
        const chain = this.collectTypeChain(sym);
        if (chain.some((t) => t.name === targetType || t.name === shortTarget)) {
          return { kind: "boolean", value: true };
        }
      }
    }
    return makeUndecided(
      "open_world_classification",
      `Open-world type test '${formatSysML2Expr(expr)} ${op} ${targetType}' is undecided`,
    );
  }

  private powEnhanced(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
    const a = unwrapSingletonSequence(aIn);
    let b = unwrapSingletonSequence(bIn);
    if (a.kind === "undecided") return a;
    if (b.kind === "undecided") return b;

    if (b.kind === "quantity") {
      if (!b.dimension.every((d) => d === 0)) {
        return makeUndecided("dimension_mismatch", "Exponent must be dimensionless");
      }
      const mag = typeof b.magnitude === "number" ? b.magnitude : b.magnitude.toNumber();
      b = { kind: "approx", value: mag * b.scale.toNumber() };
    }

    if (a.kind === "quantity") {
      if (b.kind === "integer") {
        const exp = Number(b.value);
        const isZero = typeof a.magnitude === "number" ? a.magnitude === 0 : a.magnitude.isZero();
        if (isZero && exp < 0) {
          return makeUndecided("division_by_zero", "Zero quantity raised to negative power");
        }
        return powSysML2Values(a, b);
      }

      const bRat = toRational(b);
      const bNum = toJsNumber(b);
      if (bNum === null || !Number.isFinite(bNum)) {
        return makeUndecided("unsupported_construct", `Cannot raise quantity to exponent '${b.kind}'`);
      }

      const newDim: number[] = [];
      for (let i = 0; i < 7; i++) {
        const d = a.dimension[i] ?? 0;
        if (bRat) {
          const prod = BigInt(d) * bRat.num;
          if (prod % bRat.den !== 0n) {
            return makeUndecided("dimension_mismatch", "Fractional exponent results in non-integer SI dimension");
          }
          newDim.push(Number(prod / bRat.den));
        } else {
          const prod = d * bNum;
          if (Math.abs(prod - Math.round(prod)) > 1e-9) {
            return makeUndecided("dimension_mismatch", "Fractional exponent results in non-integer SI dimension");
          }
          newDim.push(Math.round(prod));
        }
      }
      const dimTuple = newDim as unknown as readonly [number, number, number, number, number, number, number];
      const siBase = (typeof a.magnitude === "number" ? a.magnitude : a.magnitude.toNumber()) * a.scale.toNumber();
      if (siBase === 0 && bNum < 0) {
        return makeUndecided("division_by_zero", "Zero quantity raised to negative power");
      }
      if (siBase < 0 && (bRat ? bRat.den % 2n === 0n : !Number.isInteger(bNum))) {
        return makeUndecided("other", "Negative quantity raised to fractional even-root power");
      }

      if (bRat && bRat.num === 1n && bRat.den === 2n && typeof a.magnitude !== "number") {
        const magSqrt = exactSqrtRational(a.magnitude);
        const scaleSqrt = exactSqrtRational(a.scale);
        if (magSqrt && scaleSqrt) {
          if (dimTuple.every((d) => d === 0)) {
            return normalizeNumericScalar(magSqrt.mul(scaleSqrt));
          }
          return {
            kind: "quantity",
            magnitude: magSqrt,
            dimension: dimTuple,
            scale: scaleSqrt,
            unitDisplay: formatSiDimensionUnit(dimTuple),
          };
        }
      }

      const resMag = Math.pow(siBase, bNum);
      if (dimTuple.every((d) => d === 0)) {
        return { kind: "approx", value: resMag };
      }
      return {
        kind: "quantity",
        magnitude: resMag,
        dimension: dimTuple,
        scale: Rational.ONE,
        unitDisplay: formatSiDimensionUnit(dimTuple),
      };
    }

    if (b.kind === "integer" && Math.abs(Number(b.value)) <= 1024) {
      return powSysML2Values(a, b);
    }

    const aRat = toRational(a);
    const bRat = toRational(b);
    if (aRat && bRat && bRat.den === 2n && (bRat.num === 1n || bRat.num === -1n) && !aRat.isNegative()) {
      const sr = exactSqrtRational(aRat);
      if (sr) {
        if (bRat.num === -1n) {
          if (sr.isZero()) return makeUndecided("division_by_zero", "Zero raised to negative power");
          return normalizeNumericScalar(Rational.ONE.div(sr));
        }
        return normalizeNumericScalar(sr);
      }
    }

    const an = toJsNumber(a);
    const bn = toJsNumber(b);
    if (an !== null && bn !== null) {
      if (an === 0 && bn < 0) return makeUndecided("division_by_zero", "Zero raised to negative power");
      return { kind: "approx", value: Math.pow(an, bn) };
    }
    return makeUndecided("unsupported_construct", `Cannot exponentiate '${a.kind}' and '${b.kind}'`);
  }

  private resolveSymbolFromAst(
    ast: SysML2ExprAst,
    ctx: ModelEvalContext,
    lexicalScopeId: number | null,
  ): { sym: SymbolEntry; stack: SymbolEntry[] } | null {
    if (ast.kind === "Identifier") {
      if (ctx.locals.has(ast.name)) {
        const localVal = ctx.locals.get(ast.name)!;
        const symInfo = this.symbolInstanceMap.get(localVal);
        return symInfo ? { sym: symInfo.sym, stack: symInfo.featuringStack } : null;
      }
      if (ast.name.includes(".")) {
        const parts = ast.name.split(".");
        let cur: SymbolEntry | null = null;
        let stack = [...ctx.featuringStack];
        if (ctx.locals.has(parts[0]!)) {
          const symInfo = this.symbolInstanceMap.get(ctx.locals.get(parts[0]!)!);
          if (!symInfo) return null;
          cur = symInfo.sym;
          stack = [...symInfo.featuringStack];
        } else {
          cur =
            ctx.symbolAliases?.get(parts[0]!) ??
            this.resolveInFeaturingStack(parts[0]!, ctx)?.sym ??
            this.resolveQualified(parts[0]!, lexicalScopeId);
        }
        for (let i = 1; i < parts.length && cur; i++) {
          stack.push(cur);
          cur = this.findMemberSymbol(cur, parts[i]!);
        }
        return cur ? { sym: cur, stack } : null;
      }
      const hit =
        ctx.symbolAliases?.get(ast.name) ??
        this.resolveInFeaturingStack(ast.name, ctx)?.sym ??
        this.resolveQualified(ast.name, lexicalScopeId);
      return hit ? { sym: hit, stack: [...ctx.featuringStack] } : null;
    }
    if (ast.kind === "MemberExpr") {
      const parent = this.resolveSymbolFromAst(ast.target, ctx, lexicalScopeId);
      if (!parent) return null;
      const mem = this.findMemberSymbol(parent.sym, ast.member);
      return mem ? { sym: mem, stack: [...parent.stack, parent.sym] } : null;
    }
    return null;
  }

  private extractOccurrenceInterval(
    sym: SymbolEntry,
    ctx: ModelEvalContext,
  ): { start: SysML2Value; end: SysML2Value } | null {
    const occCtx: ModelEvalContext = { ...ctx, featuringStack: [...ctx.featuringStack, sym] };
    const getAttr = (names: readonly string[]): SysML2Value | null => {
      for (const n of names) {
        const mem = this.findMemberSymbol(sym, n);
        if (!mem) continue;
        const v = unwrapSingletonSequence(this.evaluateFeature(mem, occCtx));
        if (v.kind !== "undecided") return v;
      }
      return null;
    };
    const start = getAttr(["startTime", "start"]);
    const end = getAttr(["endTime", "end"]);
    if (start && end) return { start, end };
    const dur = getAttr(["duration"]);
    if (start && dur) {
      const endSum = addSysML2Values(start, dur);
      if (endSum.kind !== "undecided") return { start, end: endSum };
    }
    const pointTime = getAttr(["missionTime", "time"]);
    if (pointTime) return { start: pointTime, end: pointTime };
    return null;
  }

  private evaluateIsDuring(argAst: SysML2ExprAst, ctx: ModelEvalContext, lexicalScopeId: number | null): SysML2Value {
    let targetSym: SymbolEntry | null = this.resolveSymbolFromAst(argAst, ctx, lexicalScopeId)?.sym ?? null;
    if (!targetSym) {
      const val = unwrapSingletonSequence(this.evaluateAst(argAst, ctx, lexicalScopeId));
      if (val.kind === "instance") {
        targetSym = this.symbolInstanceMap.get(val)?.sym ?? null;
      }
    }
    if (!targetSym) {
      return { kind: "boolean", value: false };
    }

    // Find innermost occurrence/part/state context
    let occSym: SymbolEntry | undefined;
    for (let i = ctx.featuringStack.length - 1; i >= 0; i--) {
      const s = ctx.featuringStack[i]!;
      if (s.ruleName === "OccurrenceUsage" || s.ruleName === "PartUsage" || s.ruleName === "StateUsage") {
        occSym = s;
        break;
      }
    }
    if (!occSym && lexicalScopeId !== null) {
      let cur: SymbolEntry | undefined = this.db.symbol(lexicalScopeId);
      while (cur) {
        if (cur.ruleName === "OccurrenceUsage" || cur.ruleName === "PartUsage" || cur.ruleName === "StateUsage") {
          occSym = cur;
          break;
        }
        cur = cur.parentId !== null ? this.db.symbol(cur.parentId) : undefined;
      }
    }

    if (occSym) {
      // 1. Check explicit numeric time intervals if both sides carry timing
      const occInterval = this.extractOccurrenceInterval(occSym, ctx);
      const phaseInterval = this.extractOccurrenceInterval(targetSym, ctx);
      if (occInterval && phaseInterval) {
        const loOk = compareSysML2Values(">=", occInterval.start, phaseInterval.start);
        const hiOk = compareSysML2Values("<=", occInterval.end, phaseInterval.end);
        if (loOk.verdict !== "undecided" && hiOk.verdict !== "undecided") {
          return { kind: "boolean", value: loOk.verdict === "satisfied" && hiOk.verdict === "satisfied" };
        }
      }

      // 2. Check symbol hierarchy containment (e.g. snapshot inside timeslice or phase)
      let anc: SymbolEntry | undefined = occSym;
      while (anc) {
        if (anc.id === targetSym.id) return { kind: "boolean", value: true };
        anc = anc.parentId !== null ? this.db.symbol(anc.parentId) : undefined;
      }

      // 3. Check asserted `isDuring(declaredPhase)` constraints on occSym or enclosing OccurrenceUsage ancestors
      const assertedTargets: SymbolEntry[] = [];
      let searchSym: SymbolEntry | undefined = occSym;
      let guard = 0;
      while (searchSym && guard++ < 16) {
        if (searchSym.ruleName === "OccurrenceUsage") {
          for (const child of this.db.childrenOf(searchSym.id)) {
            if (child.ruleName !== "AssertConstraintUsage" && child.ruleName !== "ConstraintUsage") continue;
            const raw = this.db.cstText(child.startOffset, child.endOffset, child) ?? "";
            const m = raw.match(/\bisDuring\s*\(\s*([^)]+)\s*\)/);
            if (!m) continue;
            const declaredRef = this.resolveSymbolFromAst(
              parseKermlExpression(m[1]!.trim()),
              { ...ctx, featuringStack: [...ctx.featuringStack, searchSym] },
              searchSym.id,
            );
            if (declaredRef) assertedTargets.push(declaredRef.sym);
          }
          if (assertedTargets.length > 0) break;
        }
        searchSym = searchSym.parentId !== null ? this.db.symbol(searchSym.parentId) : undefined;
      }

      if (assertedTargets.length > 0) {
        const targetClean = stripSurroundingQuotes(getEffectiveMemberName(this.db, targetSym));
        const matched = assertedTargets.some((decl) => {
          if (decl.id === targetSym!.id) return true;
          if (
            decl.parentId !== null &&
            decl.parentId === targetSym!.parentId &&
            stripSurroundingQuotes(getEffectiveMemberName(this.db, decl)) === targetClean
          ) {
            return true;
          }
          let cur: SymbolEntry | undefined = decl;
          while (cur) {
            if (cur.id === targetSym!.id) return true;
            cur = cur.parentId !== null ? this.db.symbol(cur.parentId) : undefined;
          }
          return false;
        });
        return { kind: "boolean", value: matched };
      }
    }

    // 4. Fallback: resolved phase/state/occurrence in scope
    const isPhaseLike =
      targetSym.ruleName === "StateUsage" ||
      targetSym.ruleName === "StateDefinition" ||
      targetSym.ruleName === "OccurrenceUsage" ||
      targetSym.ruleName === "OccurrenceDefinition";
    return { kind: "boolean", value: isPhaseLike };
  }

  private evaluateOccurrenceTiming(
    fnName: "timeof" | "durationof",
    occSym: SymbolEntry,
    ctx: ModelEvalContext,
    baseStack: SymbolEntry[],
  ): SysML2Value {
    const occCtx: ModelEvalContext = { ...ctx, featuringStack: [...baseStack, occSym] };

    const evalMemberAttr = (names: readonly string[]): SysML2Value | null => {
      for (const name of names) {
        const mem = this.findMemberSymbol(occSym, name);
        if (!mem) continue;
        const val = unwrapSingletonSequence(this.evaluateFeature(mem, occCtx));
        if (val.kind !== "undecided") return val;
      }
      return null;
    };

    const evalMetadataTiming = (names: readonly string[]): SysML2Value | null => {
      const nameSet = new Set(names.map((n) => n.toLowerCase()));
      for (const cls of this.collectTypeChain(occSym)) {
        for (const c of this.db.childrenOf(cls.id)) {
          if (c.ruleName !== "MetadataUsage" && c.ruleName !== "PrefixMetadataUsage") continue;
          for (const f of this.db.childrenOf(c.id)) {
            const fname = getEffectiveMemberName(this.db, f).toLowerCase();
            if (!nameSet.has(fname)) continue;
            const valText = extractFeatureValueExpressionText(this.db, f);
            if (!valText) continue;
            const v = unwrapSingletonSequence(this.evaluateExpression(valText, cls));
            if (v.kind !== "undecided") return v;
          }
          const rawMeta = this.db.cstText(c.startOffset, c.endOffset, c) ?? "";
          const openIdx = rawMeta.indexOf("{");
          const closeIdx = rawMeta.lastIndexOf("}");
          if (openIdx !== -1 && closeIdx > openIdx) {
            const body = rawMeta.slice(openIdx + 1, closeIdx);
            for (const stmt of body.split(";")) {
              const m = /^\s*(?:(?:redefines|:>>)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(stmt.trim());
              if (!m || !nameSet.has(m[1]!.toLowerCase())) continue;
              const v = unwrapSingletonSequence(this.evaluateExpression(m[2]!.trim(), cls));
              if (v.kind !== "undecided") return v;
            }
          }
        }
      }
      return null;
    };

    const occDisplay = getEffectiveMemberName(this.db, occSym) || occSym.name;
    if (fnName === "timeof") {
      const direct = evalMemberAttr(["startTime", "start", "time"]);
      if (direct) return direct;
      const meta = evalMetadataTiming(["startTime", "start", "time"]);
      if (meta) return meta;
      return makeUndecided("unbound_feature", `Occurrence '${occDisplay}' has no bound time`, occSym.name);
    }

    const directDur = evalMemberAttr(["duration"]);
    if (directDur) return directDur;
    const endAttr = evalMemberAttr(["endTime", "end"]);
    const startAttr = evalMemberAttr(["startTime", "start"]);
    if (endAttr && startAttr) {
      const diff = subSysML2Values(endAttr, startAttr);
      if (diff.kind !== "undecided") return diff;
    }
    const metaDur = evalMetadataTiming(["duration"]);
    if (metaDur) return metaDur;
    const metaEnd = evalMetadataTiming(["endTime", "end"]);
    const metaStart = evalMetadataTiming(["startTime", "start"]);
    if (metaEnd && metaStart) {
      const diff = subSysML2Values(metaEnd, metaStart);
      if (diff.kind !== "undecided") return diff;
    }
    return makeUndecided("unbound_feature", `Occurrence '${occDisplay}' has no bound duration`, occSym.name);
  }

  private evalIntrinsic(fnName: string, args: SysML2Value[]): SysML2Value {
    const flatItems = (v: SysML2Value): readonly SysML2Value[] => (v.kind === "sequence" ? v.items : [v]);
    if (fnName === "sum") {
      const items = args.length === 1 ? flatItems(args[0]!) : args;
      if (items.length === 0) {
        const z: SysML2Value = { kind: "integer", value: 0n };
        this.emptySumZeros.add(z);
        return z;
      }
      let acc = items[0]!;
      for (let i = 1; i < items.length; i++) {
        const nextItem = items[i]!;
        if (acc.kind === "quantity" && this.emptySumZeros.has(nextItem)) continue;
        if (nextItem.kind === "quantity" && this.emptySumZeros.has(acc)) {
          acc = nextItem;
          continue;
        }
        acc = addSysML2Values(acc, nextItem);
      }
      return acc;
    }
    if (fnName === "product") {
      const items = args.length === 1 ? flatItems(args[0]!) : args;
      if (items.length === 0) return { kind: "integer", value: 1n };
      let acc = items[0]!;
      for (let i = 1; i < items.length; i++) acc = mulSysML2Values(acc, items[i]!);
      return acc;
    }
    if (fnName === "size") {
      const a = args[0];
      if (!a) return { kind: "integer", value: 0n };
      if (a.kind === "undecided") return a;
      return { kind: "integer", value: BigInt(a.kind === "sequence" ? a.items.length : 1) };
    }
    if (fnName === "isempty" || fnName === "notempty") {
      const a = args[0];
      if (!a) return { kind: "boolean", value: fnName === "isempty" };
      if (a.kind === "undecided") return a;
      const empty = a.kind === "sequence" ? a.items.length === 0 : false;
      return { kind: "boolean", value: fnName === "isempty" ? empty : !empty };
    }
    if (fnName === "includes" || fnName === "excludes") {
      const seq = args[0];
      const elem = args[1];
      if (!seq || !elem) return { kind: "boolean", value: fnName === "excludes" };
      if (seq.kind === "undecided") return seq;
      if (elem.kind === "undecided") return elem;
      const items = flatItems(seq);
      for (const item of items) {
        const eq = compareSysML2Values("==", item, elem);
        if (eq.verdict === "satisfied") return { kind: "boolean", value: fnName === "includes" };
      }
      return { kind: "boolean", value: fnName === "excludes" };
    }
    if (fnName === "tostring") {
      const a = args[0];
      if (!a) return { kind: "string", value: "" };
      if (a.kind === "undecided") return a;
      return { kind: "string", value: a.kind === "string" ? a.value : formatSysML2Value(a) };
    }
    if (fnName === "timeof" || fnName === "durationof") {
      const occ = args[0];
      if (!occ) {
        return makeUndecided("unbound_feature", `Missing occurrence argument in '${fnName}()'`);
      }
      if (occ.kind === "undecided") {
        return occ.reason === "unbound_feature" ? occ : makeUndecided("unbound_feature", occ.message, occ.symbol);
      }
      if (occ.kind === "instance") {
        if (fnName === "timeof") {
          const t = occ.fields.get("startTime") ?? occ.fields.get("start") ?? occ.fields.get("time");
          if (t && t.kind !== "undecided") return t;
        } else {
          const d = occ.fields.get("duration");
          if (d && d.kind !== "undecided") return d;
          const end = occ.fields.get("endTime") ?? occ.fields.get("end");
          const start = occ.fields.get("startTime") ?? occ.fields.get("start");
          if (end && start && end.kind !== "undecided" && start.kind !== "undecided") {
            return subSysML2Values(end, start);
          }
        }
      }
      return makeUndecided("unbound_feature", `Occurrence has no bound ${fnName === "timeof" ? "time" : "duration"}`);
    }
    for (const a of args) {
      if (a.kind === "undecided") return a;
    }
    if (fnName === "dot") {
      if (args.length !== 2 || args[0]!.kind !== "sequence" || args[1]!.kind !== "sequence") {
        return makeUndecided("unsupported_construct", "dot(u, v) requires two sequence/vector operands");
      }
      const u = args[0]!.items;
      const v = args[1]!.items;
      if (u.length !== v.length) {
        return makeUndecided("unsupported_construct", `dot() vector length mismatch (${u.length} vs ${v.length})`);
      }
      for (let i = 0; i < u.length; i++) {
        if (
          (!isNumericValue(u[i]!) && u[i]!.kind !== "quantity") ||
          (!isNumericValue(v[i]!) && v[i]!.kind !== "quantity")
        ) {
          return makeUndecided("unsupported_construct", "dot() requires numeric or quantity sequence elements");
        }
      }
      if (u.length === 0) return { kind: "integer", value: 0n };
      let acc = mulSysML2Values(u[0]!, v[0]!);
      if (acc.kind === "undecided") return acc;
      for (let i = 1; i < u.length; i++) {
        const prod = mulSysML2Values(u[i]!, v[i]!);
        if (prod.kind === "undecided") return prod;
        acc = addSysML2Values(acc, prod);
        if (acc.kind === "undecided") return acc;
      }
      return acc;
    }
    if (fnName === "cross") {
      if (args.length !== 2 || args[0]!.kind !== "sequence" || args[1]!.kind !== "sequence") {
        return makeUndecided("unsupported_construct", "cross(u, v) requires two 3D sequence/vector operands");
      }
      const u = args[0]!.items;
      const v = args[1]!.items;
      if (u.length !== 3 || v.length !== 3) {
        return makeUndecided(
          "unsupported_construct",
          `cross() requires 3D vectors (got lengths ${u.length} and ${v.length})`,
        );
      }
      for (let i = 0; i < 3; i++) {
        if (
          (!isNumericValue(u[i]!) && u[i]!.kind !== "quantity") ||
          (!isNumericValue(v[i]!) && v[i]!.kind !== "quantity")
        ) {
          return makeUndecided("unsupported_construct", "cross() requires numeric or quantity sequence elements");
        }
      }
      const c0 = subSysML2Values(mulSysML2Values(u[1]!, v[2]!), mulSysML2Values(u[2]!, v[1]!));
      if (c0.kind === "undecided") return c0;
      const c1 = subSysML2Values(mulSysML2Values(u[2]!, v[0]!), mulSysML2Values(u[0]!, v[2]!));
      if (c1.kind === "undecided") return c1;
      const c2 = subSysML2Values(mulSysML2Values(u[0]!, v[1]!), mulSysML2Values(u[1]!, v[0]!));
      if (c2.kind === "undecided") return c2;
      return { kind: "sequence", items: [c0, c1, c2] };
    }
    if (fnName === "norm") {
      if (args.length !== 1 || args[0]!.kind !== "sequence") {
        return makeUndecided("unsupported_construct", "norm(v) requires one sequence/vector operand");
      }
      const items = args[0]!.items;
      for (const item of items) {
        if (!isNumericValue(item) && item.kind !== "quantity") {
          return makeUndecided("unsupported_construct", "norm() requires numeric or quantity sequence elements");
        }
      }
      if (items.length === 0) return { kind: "integer", value: 0n };
      let sumSq = mulSysML2Values(items[0]!, items[0]!);
      if (sumSq.kind === "undecided") return sumSq;
      for (let i = 1; i < items.length; i++) {
        const sq = mulSysML2Values(items[i]!, items[i]!);
        if (sq.kind === "undecided") return sq;
        sumSq = addSysML2Values(sumSq, sq);
        if (sumSq.kind === "undecided") return sumSq;
      }
      if (sumSq.kind === "quantity") {
        const halfDim = [
          sumSq.dimension[0] / 2,
          sumSq.dimension[1] / 2,
          sumSq.dimension[2] / 2,
          sumSq.dimension[3] / 2,
          sumSq.dimension[4] / 2,
          sumSq.dimension[5] / 2,
          sumSq.dimension[6] / 2,
        ] as const;
        const scaleSqrt = exactSqrtRational(sumSq.scale);
        const firstItem = items[0]!;
        const unitDisp =
          firstItem.kind === "quantity" && sumSq.unitDisplay === `${firstItem.unitDisplay}^2`
            ? firstItem.unitDisplay
            : formatSiDimensionUnit(halfDim);
        if (typeof sumSq.magnitude !== "number" && scaleSqrt) {
          const magSqrt = exactSqrtRational(sumSq.magnitude);
          return {
            kind: "quantity",
            magnitude: magSqrt ?? Math.sqrt(sumSq.magnitude.toNumber()),
            dimension: halfDim,
            scale: scaleSqrt,
            unitDisplay: unitDisp,
          };
        }
        const siSq =
          (typeof sumSq.magnitude === "number" ? sumSq.magnitude : sumSq.magnitude.toNumber()) * sumSq.scale.toNumber();
        return {
          kind: "quantity",
          magnitude: Math.sqrt(siSq),
          dimension: halfDim,
          scale: Rational.ONE,
          unitDisplay: formatSiDimensionUnit(halfDim),
        };
      }
      const r = toRational(sumSq);
      if (r && !r.isNegative()) {
        const sr = exactSqrtRational(r);
        if (sr) return normalizeNumericScalar(sr);
      }
      const n = toJsNumber(sumSq) ?? Number.NaN;
      return { kind: "approx", value: Math.sqrt(n) };
    }
    if (fnName === "min" || fnName === "max") {
      const items = args.length === 1 && args[0]!.kind === "sequence" ? args[0]!.items : args;
      if (items.length === 0) return { kind: "sequence", items: [] };
      let best = items[0]!;
      for (let i = 1; i < items.length; i++) {
        const cmp = compareSysML2Values(fnName === "min" ? "<" : ">", items[i]!, best);
        if (cmp.verdict === "undecided") return makeUndecided("unsupported_construct", cmp.reason ?? "Incomparable");
        if (cmp.verdict === "satisfied") best = items[i]!;
      }
      return best;
    }
    if (fnName === "abs" && args[0]) {
      const a = args[0]!;
      if (a.kind === "integer") return { kind: "integer", value: a.value < 0n ? -a.value : a.value };
      if (a.kind === "rational") return { kind: "rational", value: a.value.abs() };
      if (a.kind === "approx") return { kind: "approx", value: Math.abs(a.value) };
      if (a.kind === "quantity") {
        return { ...a, magnitude: typeof a.magnitude === "number" ? Math.abs(a.magnitude) : a.magnitude.abs() };
      }
    }
    if ((fnName === "floor" || fnName === "ceil" || fnName === "round" || fnName === "sign") && args[0]) {
      const r = toRational(args[0]!);
      if (r) {
        if (fnName === "floor") return { kind: "integer", value: r.floor() };
        if (fnName === "ceil") return { kind: "integer", value: r.ceil() };
        if (fnName === "sign") return { kind: "integer", value: r.isPositive() ? 1n : r.isNegative() ? -1n : 0n };
        const half = new Rational(1n, 2n, true);
        const fl = r.floor();
        return { kind: "integer", value: r.frac().cmp(half) >= 0 ? fl + 1n : fl };
      }
    }
    const x = args[0] ? (toJsNumber(args[0]) ?? Number.NaN) : 0;
    switch (fnName) {
      case "sqrt": {
        const r = args[0] ? toRational(args[0]) : null;
        if (r && !r.isNegative()) {
          const sr = exactSqrtRational(r);
          if (sr) return normalizeNumericScalar(sr);
        }
        return { kind: "approx", value: Math.sqrt(x) };
      }
      case "pow":
        return this.powEnhanced(args[0] ?? { kind: "integer", value: 0n }, args[1] ?? { kind: "integer", value: 1n });
      case "sin":
        return { kind: "approx", value: Math.sin(x) };
      case "cos":
        return { kind: "approx", value: Math.cos(x) };
      case "tan":
        return { kind: "approx", value: Math.tan(x) };
      case "exp":
        return { kind: "approx", value: Math.exp(x) };
      case "ln":
      case "log":
        return { kind: "approx", value: Math.log(x) };
      default:
        return makeUndecided("unsupported_construct", `Unsupported function '${fnName}'`);
    }
  }

  /** Evaluates a constraint expression AST into a 3-valued verdict + bindings. */
  public evaluateConstraintExpression(
    exprText: string,
    scope?: SymbolEntry | null,
    extraLocals?: Record<string, SysML2Value>,
    extraFeaturing?: SymbolEntry[],
    symbolAliases?: Map<string, SymbolEntry>,
  ): { verdict: ConstraintVerdict; reason?: string | undefined; bindings: Record<string, SysML2Value> } {
    const normalized = normalizeSingleEqualsForConstraint(exprText);
    const ast = parseKermlExpression(normalized);
    const baseStack = extraFeaturing ?? (scope && !isPackageLike(scope) ? [scope] : []);
    const ctx = this.createContext(baseStack, extraLocals);
    if (symbolAliases) ctx.symbolAliases = symbolAliases;
    const val = unwrapSingletonSequence(this.evaluateAst(ast, ctx, scope?.id ?? null));
    const bindings: Record<string, SysML2Value> = {};
    this.collectExprBindings(ast, ctx, scope?.id ?? null, bindings);
    if (val.kind === "undecided") {
      return { verdict: "undecided", reason: val.message, bindings };
    }
    if (val.kind === "boolean") {
      return { verdict: val.value ? "satisfied" : "violated", bindings };
    }
    return { verdict: "undecided", reason: `Constraint evaluated to non-boolean '${val.kind}'`, bindings };
  }

  private collectExprBindings(
    node: SysML2ExprAst,
    ctx: ModelEvalContext,
    lexicalScopeId: number | null,
    out: Record<string, SysML2Value>,
  ): void {
    if (node.kind === "Identifier" && !out[node.name]) {
      const v = this.evaluateAst(node, ctx, lexicalScopeId);
      if (v.kind !== "undecided") out[node.name] = v;
      return;
    }
    if (node.kind === "UnaryExpr") this.collectExprBindings(node.operand, ctx, lexicalScopeId, out);
    else if (node.kind === "BinaryExpr") {
      this.collectExprBindings(node.left, ctx, lexicalScopeId, out);
      this.collectExprBindings(node.right, ctx, lexicalScopeId, out);
    } else if (node.kind === "ConditionalExpr") {
      this.collectExprBindings(node.condition, ctx, lexicalScopeId, out);
      this.collectExprBindings(node.thenExpr, ctx, lexicalScopeId, out);
      this.collectExprBindings(node.elseExpr, ctx, lexicalScopeId, out);
    } else if (node.kind === "QuantityExpr") {
      this.collectExprBindings(node.expr, ctx, lexicalScopeId, out);
    } else if (node.kind === "CallExpr") {
      for (const a of node.args) this.collectExprBindings(a, ctx, lexicalScopeId, out);
    }
  }

  /** Evaluates all named bound features in `db` for `msx sysml eval --all`. */
  public evaluateAllFeatures(): Array<{ fqn: string; symbol: SymbolEntry; value: SysML2Value }> {
    const out: Array<{ fqn: string; symbol: SymbolEntry; value: SysML2Value }> = [];
    for (const sym of this.db.allEntries()) {
      if (sym.resourceId?.startsWith("sysml2://stdlib/")) continue;
      if (!sym.name || sym.name === "<anonymous>") continue;
      if (sym.ruleName !== "AttributeUsage" && sym.ruleName !== "DefaultReferenceUsage") continue;
      if (extractFeatureValueExpressionText(this.db, sym) === null) continue;
      const fqn = this.getQualifiedName(sym);
      const stack = sym.parentId !== null ? [this.db.symbol(sym.parentId)!].filter((p) => p && !isPackageLike(p)) : [];
      const value = this.evaluateFeature(sym, this.createContext(stack));
      out.push({ fqn, symbol: sym, value });
    }
    return out;
  }

  /** Evaluates a feature with full dependency provenance and hidden inherited-default failure reporting. */
  public evaluateFeatureReport(sym: SymbolEntry, ctx: ModelEvalContext = this.createContext()): EvaluationReport {
    const canReadCache = ctx.depth === 0;
    const canWriteCache = ctx.visiting.size === 0 && ctx.depth === 0;
    const cacheKey = canReadCache ? this.buildFeatureCacheKey(sym, ctx) : "";

    if (canReadCache) {
      const cached = this.featureReportCache.get(cacheKey);
      if (cached) {
        if (ctx.dependencies) {
          ctx.dependencies.push(...cached.dependencies);
        }
        if (ctx.hiddenDefaultFailures) {
          ctx.hiddenDefaultFailures.push(...cached.hiddenDefaultFailures);
        }
        return cached;
      }
    }

    const dependencies: EvaluationDependency[] = [];
    const hiddenDefaultFailures: InheritedDefaultFailure[] = [];
    const value = this.evaluateFeatureUncached(sym, { ...ctx, dependencies, hiddenDefaultFailures });

    if (ctx.dependencies) {
      ctx.dependencies.push(...dependencies);
    }
    if (ctx.hiddenDefaultFailures) {
      ctx.hiddenDefaultFailures.push(...hiddenDefaultFailures);
    }

    const report: EvaluationReport = {
      value,
      dependencies,
      hiddenDefaultFailures,
      intoCheckedResult: () => {
        if (hiddenDefaultFailures.length > 0) {
          return {
            ok: false,
            reason: hiddenDefaultFailures[0]!.reason,
            failures: hiddenDefaultFailures,
          };
        }
        return { ok: true, value };
      },
    };

    if (canWriteCache) {
      this.featureReportCache.set(cacheKey, report);
    }

    return report;
  }

  /** Evaluates an expression string with full dependency provenance and hidden inherited-default failure reporting. */
  public evaluateExpressionReport(
    exprText: string,
    scope?: SymbolEntry | null,
    extraLocals?: Record<string, SysML2Value>,
  ): EvaluationReport {
    const dependencies: EvaluationDependency[] = [];
    const hiddenDefaultFailures: InheritedDefaultFailure[] = [];
    const stack = scope && !isPackageLike(scope) ? [scope] : [];
    const ctx = this.createContext(stack, extraLocals);
    ctx.dependencies = dependencies;
    ctx.hiddenDefaultFailures = hiddenDefaultFailures;
    const value = this.evaluateAst(parseKermlExpression(exprText), ctx, scope?.id ?? null);
    return {
      value,
      dependencies,
      hiddenDefaultFailures,
      intoCheckedResult: () => {
        if (hiddenDefaultFailures.length > 0) {
          return {
            ok: false,
            reason: hiddenDefaultFailures[0]!.reason,
            failures: hiddenDefaultFailures,
          };
        }
        return { ok: true, value };
      },
    };
  }

  public getQualifiedName(sym: SymbolEntry): string {
    const parts: string[] = [];
    let cur: SymbolEntry | undefined = sym;
    let guard = 0;
    while (cur && guard++ < 32) {
      const eff = getEffectiveMemberName(this.db, cur);
      if (eff && eff !== "<anonymous>" && eff !== cur.ruleName) parts.push(eff);
      cur = cur.parentId !== null ? this.db.symbol(cur.parentId) : undefined;
    }
    return parts.reverse().join("::");
  }

  /** Evaluates an `analysis` / `analysis def` symbol: binds subject, `out` parameters, local intermediates, and `assert constraint` blocks. */
  public evaluateAnalysisCase(
    analysisSym: SymbolEntry,
    subjectOverride?: SymbolEntry | SysML2Value,
  ): AnalysisCaseEvaluationResult {
    const name = stripSurroundingQuotes(
      getEffectiveMemberName(this.db, analysisSym) || analysisSym.name || analysisSym.ruleName,
    );
    const chain = this.collectTypeChain(analysisSym).reverse();

    const allSubjectSyms: SymbolEntry[] = [];
    let primarySubjectSym: SymbolEntry | undefined;
    const orderedMembers = new Map<string, { sym: SymbolEntry; role: "in" | "out" | "local" }>();
    const constraintEntries: SymbolEntry[] = [];
    const namedConstraintIdx = new Map<string, number>();

    for (const cls of chain) {
      if (cls.resourceId?.startsWith("sysml2://stdlib/")) continue;
      for (const child of this.db.childrenOf(cls.id)) {
        if (REFERENCE_ONLY_RULES.has(child.ruleName)) continue;
        if (child.ruleName === "SubjectUsage") {
          allSubjectSyms.push(child);
          primarySubjectSym = child;
          continue;
        }
        if (
          child.ruleName === "AssertConstraintUsage" ||
          child.ruleName === "ConstraintUsage" ||
          child.ruleName === "RequirementConstraintUsage"
        ) {
          const cName = child.name && child.name !== "<anonymous>" && child.name !== child.ruleName ? child.name : "";
          if (cName && namedConstraintIdx.has(cName)) {
            constraintEntries[namedConstraintIdx.get(cName)!] = child;
          } else {
            if (cName) namedConstraintIdx.set(cName, constraintEntries.length);
            constraintEntries.push(child);
          }
          continue;
        }
        if (
          child.ruleName !== "AttributeUsage" &&
          child.ruleName !== "DefaultReferenceUsage" &&
          child.ruleName !== "ReferenceUsage" &&
          child.ruleName !== "PartUsage" &&
          child.ruleName !== "ItemUsage"
        ) {
          continue;
        }

        const memName = stripSurroundingQuotes(getEffectiveMemberName(this.db, child));
        if (!memName || memName === "<anonymous>") continue;

        const dir = (child.metadata?.["direction"] as string | undefined) ?? "";
        const rawText = this.db.cstText(child.startOffset, child.endOffset, child) ?? "";
        let role: "in" | "out" | "local" = "local";
        if (dir === "out" || /^\s*out\b/.test(rawText)) role = "out";
        else if (dir === "in" || dir === "inout" || /^\s*(?:in|inout)\b/.test(rawText)) role = "in";

        orderedMembers.set(memName, { sym: child, role });
      }
    }

    const locals = new Map<string, SysML2Value>();
    const symbolAliases = new Map<string, SymbolEntry>();
    const diagnostics: string[] = [];

    const subjectName = primarySubjectSym
      ? stripSurroundingQuotes(getEffectiveMemberName(this.db, primarySubjectSym))
      : undefined;

    let boundSubjectSym: SymbolEntry | undefined;
    let boundSubjectVal: SysML2Value | undefined;

    if (subjectOverride !== undefined) {
      if (typeof subjectOverride === "object" && "id" in subjectOverride && "ruleName" in subjectOverride) {
        boundSubjectSym = subjectOverride;
        boundSubjectVal = this.makeSymbolInstance(subjectOverride, [analysisSym]);
      } else {
        boundSubjectVal = subjectOverride;
        boundSubjectSym = this.getInstanceSymbol(subjectOverride) ?? undefined;
      }
    } else if (primarySubjectSym) {
      const subExpr = extractFeatureValueExpressionText(this.db, primarySubjectSym);
      if (subExpr !== null) {
        const initCtx = this.createContext([analysisSym]);
        const ast = parseKermlExpression(subExpr);
        const resolvedRef = this.resolveSymbolFromAst(ast, initCtx, analysisSym.id);
        if (resolvedRef) {
          boundSubjectSym = resolvedRef.sym;
          boundSubjectVal = this.makeSymbolInstance(resolvedRef.sym, resolvedRef.stack);
        } else {
          boundSubjectVal = this.evaluateAst(ast, initCtx, analysisSym.id);
          boundSubjectSym = this.getInstanceSymbol(boundSubjectVal) ?? primarySubjectSym;
        }
      } else {
        boundSubjectSym = primarySubjectSym;
        boundSubjectVal = this.makeSymbolInstance(primarySubjectSym, [analysisSym]);
      }
    }

    if (boundSubjectVal) {
      for (const s of allSubjectSyms) {
        const sName = stripSurroundingQuotes(getEffectiveMemberName(this.db, s));
        if (!sName || sName === "<anonymous>") continue;
        locals.set(sName, boundSubjectVal);
        if (boundSubjectSym) symbolAliases.set(sName, boundSubjectSym);
      }
    }

    const evalCtx: ModelEvalContext = {
      featuringStack: [analysisSym],
      locals,
      symbolAliases,
      visiting: new Set(),
      depth: 0,
    };

    const outputs: Record<string, SysML2Value> = {};
    for (const [memName, { sym, role }] of orderedMembers) {
      const exprText = extractFeatureValueExpressionText(this.db, sym);
      if (role === "in") {
        if (exprText !== null) {
          locals.set(
            memName,
            this.evaluateAst(parseKermlExpression(exprText), evalCtx, sym.parentId ?? analysisSym.id),
          );
        }
        continue;
      }
      if (role === "local") {
        if (exprText !== null) {
          const val = this.evaluateAst(parseKermlExpression(exprText), evalCtx, sym.parentId ?? analysisSym.id);
          locals.set(memName, val);
          if (val.kind === "undecided") {
            diagnostics.push(`Intermediate '${memName}' is undecided: ${val.message}`);
          }
        } else if (isStructuralSymbol(sym)) {
          locals.set(memName, this.makeSymbolInstance(sym, [analysisSym]));
        }
        continue;
      }
      const val =
        exprText !== null
          ? this.evaluateAst(parseKermlExpression(exprText), evalCtx, sym.parentId ?? analysisSym.id)
          : this.evaluateFeature(sym, evalCtx);
      locals.set(memName, val);
      outputs[memName] = val;
      if (val.kind === "undecided") {
        diagnostics.push(`Output '${memName}' is undecided: ${val.message}`);
      }
    }

    const constraints: AnalysisConstraintResult[] = [];
    for (const c of constraintEntries) {
      const rawText = this.db.cstText(c.startOffset, c.endOffset, c) ?? "";
      const unwrapped = unwrapConstraintBody(rawText).replace(/;\s*$/, "").trim();
      if (!unwrapped) continue;
      const normalized = normalizeSingleEqualsForConstraint(unwrapped);
      const val = unwrapSingletonSequence(
        this.evaluateAst(parseKermlExpression(normalized), evalCtx, c.parentId ?? analysisSym.id),
      );
      if (val.kind === "boolean") {
        const verdict: ConstraintVerdict = val.value ? "satisfied" : "violated";
        constraints.push({ expression: unwrapped, verdict });
        if (verdict === "violated") {
          diagnostics.push(`Constraint violated: ${unwrapped}`);
        }
      } else if (val.kind === "undecided") {
        constraints.push({ expression: unwrapped, verdict: "undecided", reason: val.message });
        diagnostics.push(`Constraint undecided (${unwrapped}): ${val.message}`);
      } else {
        const reason = `Constraint evaluated to non-boolean '${val.kind}'`;
        constraints.push({ expression: unwrapped, verdict: "undecided", reason });
        diagnostics.push(`Constraint undecided (${unwrapped}): ${reason}`);
      }
    }

    return {
      name,
      ...(subjectName ? { subjectName } : {}),
      outputs,
      constraints,
      diagnostics,
    };
  }
}

/** Evaluates an `analysis` or `analysis def` symbol against `db`. */
export function evaluateAnalysisCase(
  db: QueryDB,
  analysisSym: SymbolEntry,
  subjectOverride?: SymbolEntry | SysML2Value,
): AnalysisCaseEvaluationResult {
  return new SysML2ModelEvaluator(db).evaluateAnalysisCase(analysisSym, subjectOverride);
}

/** Resolves and evaluates an `analysis` or `analysis def` by name or qualified name against `db`. */
export function evaluateAnalysisCaseByName(
  db: QueryDB,
  nameOrFqn: string,
  subjectOverride?: SymbolEntry | SysML2Value,
): AnalysisCaseEvaluationResult {
  const evaluator = new SysML2ModelEvaluator(db);
  let targetSym: SymbolEntry | null = null;
  if (!nameOrFqn.includes("::")) {
    const candidates = db
      .byName(stripSurroundingQuotes(nameOrFqn.trim()))
      .filter(
        (s) =>
          (s.ruleName === "AnalysisCaseUsage" || s.ruleName === "AnalysisCaseDefinition") &&
          !s.resourceId?.startsWith("sysml2://stdlib/"),
      );
    targetSym = candidates.find((s) => s.ruleName === "AnalysisCaseUsage") ?? candidates[0] ?? null;
  }
  if (!targetSym) {
    targetSym = evaluator.resolveQualified(nameOrFqn);
  }
  if (!targetSym) {
    return {
      name: nameOrFqn,
      outputs: {},
      constraints: [],
      diagnostics: [`Analysis case '${nameOrFqn}' not found`],
    };
  }
  return evaluator.evaluateAnalysisCase(targetSym, subjectOverride);
}
