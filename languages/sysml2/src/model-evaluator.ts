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
import { computeExactUnitScale } from "./dimensions.js";
import { formatSysML2Expr, parseKermlExpression, type ConstraintVerdict, type SysML2ExprAst } from "./evaluator.js";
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
    const m = header.match(/(?::>>|redefines)\s+([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)/);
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

/** Extracts the value expression (`= <expr>`, `:= <expr>`, `default = <expr>`) of a feature symbol. */
export function extractFeatureValueExpressionText(db: QueryDB, entry: SymbolEntry): string | null {
  const txt = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (!txt) return null;

  // Scan top-level leaves up to `{` or `;` (ignoring nested parentheses/brackets)
  const leaves = collectCstLeaves(parseSysmlSource(txt));
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let eqOffset = -1;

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
      if (t === ";") break;
    }
  }

  if (eqOffset !== -1) {
    // Slice raw text after `=` up to top-level `;` or `{` (handling `{ in x; ... }` lambdas after `->`)
    let endIdx = txt.length;
    let p = 0;
    let br = 0;
    let bc = 0;
    for (let i = eqOffset; i < txt.length; i++) {
      const ch = txt[i]!;
      if (ch === "(") p++;
      else if (ch === ")") p = Math.max(0, p - 1);
      else if (ch === "[") br++;
      else if (ch === "]") br = Math.max(0, br - 1);
      else if (ch === "{") {
        // If `{` starts a declaration body rather than a lambda after `->`, stop before `{`
        const before = txt.slice(eqOffset, i).trimEnd();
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
    const expr = txt.slice(eqOffset, endIdx).trim();
    return expr.length > 0 ? expr : null;
  }

  return null;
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
  const stmts: string[] = [];
  let p = 0;
  let br = 0;
  let bc = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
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

  const stripLeadingComments = (s: string): string =>
    s.replace(/^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*))+/g, "").trimStart();
  const declPrefixes =
    /^(?:in|out|inout|attribute|part|item|port|ref|subject|objective|doc|comment|import|private|public|protected|bind|require|assume|assert|satisfy|verify|calc|constraint|redefines|subsets|references|rep|metadata)\b|^(?:language\s+"|[:@#>])/i;
  const resultStmts = stmts.filter((s) => {
    const cleaned = stripLeadingComments(s);
    return cleaned.length > 0 && !declPrefixes.test(cleaned);
  });
  if (resultStmts.length === 0) return null;

  const last = resultStmts[resultStmts.length - 1]!.replace(/^return\s+/i, "").trim();
  return last || null;
}

export class SysML2ModelEvaluator {
  public readonly db: QueryDB;
  private readonly featureReportCache = new Map<string, EvaluationReport>();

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
        .map(([k, v]) => `${k}=${v.kind}:${formatSysML2Value(v)}`)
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
          .find((c) => !REFERENCE_ONLY_RULES.has(c.ruleName) && getEffectiveMemberName(this.db, c) === name);
        if (hit) return hit;
        const p = this.db.symbol(curScope);
        curScope = p ? p.parentId : null;
      }
      const globalHits = this.db.byName(name).filter((c) => !REFERENCE_ONLY_RULES.has(c.ruleName));
      return globalHits.find((c) => !c.resourceId?.startsWith("sysml2://stdlib/")) ?? globalHits[0] ?? null;
    }

    const candidates = this.db.byName(segments[segments.length - 1]!);
    for (const cand of candidates) {
      if (this.matchesQualifiedSuffix(cand, segments)) return cand;
    }

    // Try walking from root packages
    const roots = this.db.byName(segments[0]!);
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
      if (!cur || cur.name !== segments[i]) return false;
      cur = cur.parentId !== null ? this.db.symbol(cur.parentId) : undefined;
    }
    return true;
  }

  /** Gets direct supertypes/typed definitions of a symbol (inheritance + typing). */
  public getDirectTypes(entry: SymbolEntry): SymbolEntry[] {
    const out: SymbolEntry[] = [];
    const seen = new Set<number>();
    const addType = (nameOrSym: string | SymbolEntry | undefined) => {
      if (!nameOrSym) return;
      const sym =
        typeof nameOrSym === "string"
          ? this.resolveQualified(stripLeadingChars(nameOrSym, "~:"), entry.parentId)
          : nameOrSym;
      if (sym && sym.id !== entry.id && !seen.has(sym.id)) {
        seen.add(sym.id);
        out.push(sym);
      }
    };

    if (entry.inherits) {
      for (const inh of entry.inherits) addType(inh);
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
        addType(child.name);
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

  /** Finds a member inside `owner` or its inherited definitions, prioritizing `:>>` redefinitions on `owner`. */
  public findMemberSymbol(owner: SymbolEntry, memberName: string): SymbolEntry | null {
    // 1. Check direct children & `:>>` redefinitions on owner first
    const children = this.db.childrenOf(owner.id);
    for (const c of children) {
      if (REFERENCE_ONLY_RULES.has(c.ruleName)) continue;
      if (getEffectiveMemberName(this.db, c) === memberName) {
        return c;
      }
    }
    // 2. Walk inherited types
    for (const t of this.collectTypeChain(owner)) {
      if (t.id === owner.id) continue;
      for (const c of this.db.childrenOf(t.id)) {
        if (REFERENCE_ONLY_RULES.has(c.ruleName)) continue;
        if (getEffectiveMemberName(this.db, c) === memberName) {
          return c;
        }
      }
    }
    return null;
  }

  /** Resolves an identifier in the current featuring stack (innermost instance first). */
  private resolveInFeaturingStack(
    name: string,
    ctx: ModelEvalContext,
  ): { sym: SymbolEntry; owner?: SymbolEntry } | null {
    // Innermost featuring context wins (supports `:>>` shadowing)
    for (let i = ctx.featuringStack.length - 1; i >= 0; i--) {
      const owner = ctx.featuringStack[i]!;
      const mem = this.findMemberSymbol(owner, name);
      if (mem) return { sym: mem, owner };
    }
    // Enclosing lexical scope
    const topOwner = ctx.featuringStack[ctx.featuringStack.length - 1];
    const resolved = this.resolveQualified(name, topOwner?.id ?? null);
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
          if (!sym) return makeUndecided("unbound_feature", `Unresolved qualified name '${node.name}'`, node.name);
          return this.evaluateFeature(sym, ctx);
        }
        const hit = this.resolveInFeaturingStack(node.name, ctx);
        if (hit) return this.evaluateFeature(hit.sym, ctx);
        if (lexicalScopeId !== null) {
          const scoped = this.resolveQualified(node.name, lexicalScopeId);
          if (scoped) return this.evaluateFeature(scoped, ctx);
        }
        return makeUndecided("unbound_feature", `Unbound feature '${node.name}'`, node.name);
      }
      case "MemberExpr": {
        // Metadata reflection (`X.metadata`)
        if (node.member === "metadata" && node.target.kind === "Identifier") {
          const targetSym =
            ctx.symbolAliases?.get(node.target.name) ??
            this.resolveInFeaturingStack(node.target.name, ctx)?.sym ??
            this.resolveQualified(node.target.name, lexicalScopeId);
          if (targetSym) {
            return this.collectMetadataObjects(targetSym);
          }
        }

        // If target is an identifier referring to a model feature or part usage, handle featuring-context rollups
        if (node.target.kind === "Identifier" && !ctx.locals.has(node.target.name)) {
          const aliasedTarget = ctx.symbolAliases?.get(node.target.name);
          const targetSym =
            aliasedTarget ??
            this.resolveInFeaturingStack(node.target.name, ctx)?.sym ??
            this.resolveQualified(node.target.name, lexicalScopeId);
          if (targetSym) {
            const boundExprText = extractFeatureValueExpressionText(this.db, targetSym);
            // If targetSym is an attribute/value binding (e.g. `attribute pt = new Point(x = 7);`), evaluate its value directly
            if (boundExprText !== null && targetSym.ruleName === "AttributeUsage") {
              const evalTarget = this.evaluateFeature(targetSym, ctx);
              if (evalTarget.kind === "undecided") return evalTarget;
              if (evalTarget.kind === "instance") {
                return (
                  evalTarget.fields.get(node.member) ??
                  makeUndecided("unbound_feature", `Field '${node.member}' not found on '${evalTarget.typeName}'`)
                );
              }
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
        if (targetVal.kind === "undecided") return targetVal;
        if (targetVal.kind === "instance") {
          return (
            targetVal.fields.get(node.member) ??
            makeUndecided("unbound_feature", `Field '${node.member}' not found on '${targetVal.typeName}'`)
          );
        }
        if (targetVal.kind === "sequence") {
          return {
            kind: "sequence",
            items: targetVal.items.map((item) =>
              item.kind === "instance"
                ? (item.fields.get(node.member) ?? makeUndecided("unbound_feature", `Unknown field '${node.member}'`))
                : makeUndecided("unsupported_construct", `Cannot access '.${node.member}' on '${item.kind}'`),
            ),
          };
        }
        return makeUndecided("unsupported_construct", `Cannot access '.${node.member}' on '${targetVal.kind}'`);
      }
      case "QuantityExpr": {
        const mag = unwrapSingletonSequence(this.evaluateAst(node.expr, ctx, lexicalScopeId));
        if (mag.kind === "undecided") return mag;
        const unitInfo = computeExactUnitScale(node.unitText, this.db);
        if (!unitInfo) {
          return makeUndecided("unsupported_construct", `Unknown measurement unit '${node.unitText}'`);
        }
        const rat = toRational(mag);
        const num = rat ?? toJsNumber(mag);
        if (num === null) {
          return makeUndecided("unsupported_construct", `Quantity magnitude must be numeric, got '${mag.kind}'`);
        }
        return {
          kind: "quantity",
          magnitude: num,
          dimension: unitInfo.dimension,
          scale: unitInfo.scale,
          unitDisplay: unitInfo.display,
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
        // Check user-defined calc def first
        const calcSym = this.resolveCalcSymbol(node.callee, lexicalScopeId);
        if (calcSym) {
          return this.invokeCalc(calcSym, node.namedArgs ?? node.args.map((value) => ({ value })), ctx, lexicalScopeId);
        }
        // Check model-query intrinsics (`ownedFeature(Demo::Vehicle)`, `all(Type)`)
        const shortFn = (node.callee.includes("::") ? node.callee.split("::").pop()! : node.callee).toLowerCase();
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
            items.push({ kind: "instance", typeName: primaryType, fields });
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
              items.push({ kind: "instance", typeName: this.getQualifiedName(typeSym), fields });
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
          case "+":
            return addSysML2Values(lv, rv);
          case "-":
            return subSysML2Values(lv, rv);
          case "*":
            return mulSysML2Values(lv, rv);
          case "/":
            return divSysML2Values(lv, rv);
          case "%":
            return modSysML2Values(lv, rv);
          case "^":
            return powSysML2Values(lv, rv);
          default: {
            const cmp = compareSysML2Values(node.op, lv, rv);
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

    const resultText = extractBodyResultExpressionText(this.db, calcSym);
    if (!resultText) {
      return makeUndecided("unsupported_construct", `Calculation '${calcSym.name}' has no result expression`);
    }

    return this.evaluateAst(
      parseKermlExpression(resultText),
      {
        featuringStack: [...ctx.featuringStack, calcSym],
        locals: nextLocals,
        visiting: new Set(ctx.visiting),
        depth: ctx.depth + 1,
      },
      calcSym.id,
    );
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
      const sym = this.resolveQualified(val.typeName, lexicalScopeId);
      if (sym) {
        const chain = this.collectTypeChain(sym);
        const hit = chain.some((t) => t.name === targetType || t.name === shortTarget);
        return { kind: "boolean", value: hit };
      }
      return { kind: "boolean", value: val.typeName === targetType || val.typeName === shortTarget };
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

  private resolveSymbolFromAst(
    ast: SysML2ExprAst,
    ctx: ModelEvalContext,
    lexicalScopeId: number | null,
  ): { sym: SymbolEntry; stack: SymbolEntry[] } | null {
    if (ast.kind === "Identifier") {
      if (ctx.locals.has(ast.name)) return null;
      if (ast.name.includes(".")) {
        const parts = ast.name.split(".");
        let cur: SymbolEntry | null =
          ctx.symbolAliases?.get(parts[0]!) ??
          this.resolveInFeaturingStack(parts[0]!, ctx)?.sym ??
          this.resolveQualified(parts[0]!, lexicalScopeId);
        const stack = [...ctx.featuringStack];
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
      if (items.length === 0) return { kind: "integer", value: 0n };
      let acc = items[0]!;
      for (let i = 1; i < items.length; i++) acc = addSysML2Values(acc, items[i]!);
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
        return powSysML2Values(args[0] ?? { kind: "integer", value: 0n }, args[1] ?? { kind: "integer", value: 1n });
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
    const ast = parseKermlExpression(exprText);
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
}
