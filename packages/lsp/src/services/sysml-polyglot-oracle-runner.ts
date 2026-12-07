// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module services/sysml-polyglot-oracle-runner
 *
 * Live Background Tier 3 `PolyglotOracle` Runner for `@modelscript/lsp`.
 *
 * Bridges workspace cross-domain bindings (`crossDomainBinding`, `TggCorrespondenceIndexer`,
 * and cached Modelica/polyglot DAE reachability bounds in `ValidationService`) into
 * `runPolyglotCegarVerification`, providing:
 * - Workspace twin & DAE interval binding extraction (`extractWorkspaceBindings`)
 * - Built-in Tier 3 CEGAR oracles (`workspaceTwinMetadataOracle`, `daeReachabilityBoundsOracle`)
 * - Pluggable custom Tier 3 oracle registry (`registerOracle` / `unregisterOracle`)
 * - Normalized-URI result caching and cross-domain invalidation (`verifyDocument`, `getCachedReport`, `invalidateUri`, `invalidateAll`)
 */

import { Rational, type QueryDB, type SymbolEntry, type SymbolId, type SymbolIndex } from "@modelscript/runtime";
import {
  runPolyglotCegarVerification,
  type ConstraintVerifyResult,
  type ExternalPolyglotBinding,
  type PolyglotBoundInput,
  type PolyglotCegarReport,
  type PolyglotOracle,
  type PolyglotOracleResult,
  type PolyglotScalarInput,
  type PolyglotSourceDomain,
  type PropagatedDomain,
} from "@modelscript/sysml2";
import { normalizeUri } from "../utils/lsp-utils.js";

/** Structural subset of `TggCorrespondenceIndexer` required for cross-domain twin resolution. */
export interface TggCorrespondenceIndexerLike {
  getSlotsForSymbol?(symbolId: SymbolId): ReadonlySet<number> | number[];
  slotsBySymbol?: ReadonlyMap<SymbolId, ReadonlySet<number>>;
  slotMap?: ReadonlyMap<SymbolId, number>;
  hypergraph?: {
    getRecord?(slot: number):
      | {
          isRemoved?: boolean;
          domainNodes?: Record<string, number>;
        }
      | undefined;
  };
  syncIndex?(index: SymbolIndex): unknown;
}

/** Structural subset of `UnifiedWorkspace` required by `SysmlPolyglotOracleRunner`. */
export interface OracleRunnerUnifiedWorkspaceLike {
  tggCorrespondenceIndexer?: TggCorrespondenceIndexerLike | undefined;
  getIndex?(options?: { eager?: boolean }): SymbolIndex;
  syncTggCorrespondences?(index: SymbolIndex): unknown;
}

/** Structural subset of `WorkspaceManager` required by `SysmlPolyglotOracleRunner`. */
export interface OracleRunnerWorkspaceManagerLike {
  unifiedWorkspace?: OracleRunnerUnifiedWorkspaceLike | undefined;
}

/** Structural representation of a DAE interval bound (`NumericalInterval` or mock entry). */
export interface DaeBoundValueLike {
  low?: number | undefined;
  high?: number | undefined;
  lo?: number | string | undefined;
  hi?: number | string | undefined;
  min?: number | string | undefined;
  max?: number | string | undefined;
  isTop?: (() => boolean) | undefined;
  isBottom?: (() => boolean) | undefined;
  toString(): string;
}

/** Structural subset of `DaeVerificationEntryLike` holding variable interval bounds. */
export interface DaeVerificationEntryOracleLike {
  issues?: Array<{ severity?: string; message?: string }> | undefined;
  verdict?: { kind?: string } | undefined;
  unboundedVariables?: number | undefined;
  variableBounds?: ReadonlyMap<string, DaeBoundValueLike> | undefined;
}

/** Structural subset of `ValidationService` required by `SysmlPolyglotOracleRunner`. */
export interface OracleRunnerValidationServiceLike {
  daeVerificationResultsByUri?: ReadonlyMap<string, ReadonlyMap<string, DaeVerificationEntryOracleLike>> | undefined;
  modelicaDaeVerificationResultsByUri?:
    ReadonlyMap<string, ReadonlyMap<string, DaeVerificationEntryOracleLike>> | undefined;
}

/** Default maximum number of document reports retained in `SysmlPolyglotOracleRunner`'s LRU cache. */
export const DEFAULT_MAX_ORACLE_CACHE_ENTRIES = 256;

/** Constructor options for {@link SysmlPolyglotOracleRunner}. */
export interface SysmlPolyglotOracleRunnerOptions {
  workspaceManager?: OracleRunnerWorkspaceManagerLike | undefined;
  validationService?: OracleRunnerValidationServiceLike | undefined;
  customOracles?: PolyglotOracle[] | undefined;
  maxCacheEntries?: number | undefined;
}

/** Options for {@link SysmlPolyglotOracleRunner.verifyDocument}. */
export interface VerifyDocumentOracleOptions {
  maxIterations?: number | undefined;
  valueUnits?: "si" | "as-written" | undefined;
  scopeFilter?: string | undefined;
  extraBindings?: ExternalPolyglotBinding[] | undefined;
}

/** Cached CEGAR verification entry stored per normalized document URI. */
export interface CachedPolyglotCegarEntry {
  report: PolyglotCegarReport;
  timestamp: number;
}

const SYSML_EXPRESSION_KEYWORDS = new Set([
  "and",
  "or",
  "xor",
  "not",
  "implies",
  "if",
  "then",
  "else",
  "true",
  "false",
  "null",
  "istype",
  "hastype",
  "as",
  "all",
  "in",
  "out",
  "inout",
  "select",
  "collect",
  "reject",
  "forAll",
  "exists",
  "reduce",
]);

function isStdlibSymbol(sym: SymbolEntry): boolean {
  const res = sym.resourceId ?? "";
  return (
    res.startsWith("sysml2://stdlib") ||
    res.startsWith("kerml://stdlib") ||
    res.includes("kerml-snapshot") ||
    res.includes("sysml-stdlib")
  );
}

function isSysmlUsageSymbol(sym: SymbolEntry): boolean {
  if (!sym.name || sym.name === "<anonymous>") return false;
  if (sym.language) {
    const lang = sym.language.toLowerCase();
    if (lang !== "sysml2" && lang !== "sysml" && lang !== "kerml") {
      return false;
    }
  }
  return sym.kind === "Usage" || sym.ruleName.endsWith("Usage");
}

function buildQualifiedName(qdb: Pick<QueryDB, "symbol">, sym: SymbolEntry): string {
  const parts: string[] = [];
  let cur: SymbolEntry | undefined = sym;
  const visited = new Set<number>();
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (cur.name && cur.name !== "<anonymous>") {
      parts.unshift(cur.name);
    }
    cur = cur.parentId !== null && cur.parentId !== undefined ? qdb.symbol(cur.parentId) : undefined;
  }
  return parts.join("::") || sym.name;
}

/** Infers {@link PolyglotSourceDomain} from an external resource URI/path and optional language ID. */
export function inferPolyglotSourceDomain(resourceId?: string, language?: string): PolyglotSourceDomain {
  const res = (resourceId ?? "").trim().toLowerCase();
  const lang = (language ?? "").trim().toLowerCase();

  if (lang === "modelica" || lang === "mo" || res.endsWith(".mo") || res.endsWith(".mos") || res.endsWith(".msx")) {
    return "modelica";
  }
  if (
    lang === "cad" ||
    lang === "scad" ||
    lang === "openscad" ||
    lang === "step" ||
    res.endsWith(".scad") ||
    res.endsWith(".step") ||
    res.endsWith(".stp") ||
    res.endsWith(".p21") ||
    res.endsWith(".iges") ||
    res.endsWith(".igs")
  ) {
    return "cad";
  }
  if (
    lang === "ecad" ||
    lang === "spice" ||
    lang === "kicad" ||
    lang === "eda" ||
    res.endsWith(".sp") ||
    res.endsWith(".cir") ||
    res.endsWith(".spice") ||
    res.endsWith(".kicad") ||
    res.endsWith(".kicad_sch") ||
    res.endsWith(".kicad_pcb")
  ) {
    return "ecad";
  }
  if (lang === "fea" || res.endsWith(".inp") || res.endsWith(".feb") || res.endsWith(".nas")) {
    return "fea";
  }
  if (lang === "fmu" || res.endsWith(".fmu")) {
    return "fmu";
  }
  if (lang === "verilog" || lang === "systemverilog" || res.endsWith(".sv") || res.endsWith(".v")) {
    return "verilog";
  }
  if (lang === "vhdl" || res.endsWith(".vhd") || res.endsWith(".vhdl")) {
    return "vhdl";
  }
  return "custom";
}

function tryParseNumericString(raw: string): boolean {
  try {
    Rational.fromDecimalString(raw);
    return true;
  } catch {
    return false;
  }
}

function parseMetadataScalar(raw: unknown): { value: PolyglotScalarInput; extractedUnit?: string } | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "boolean") return { value: raw };
  if (typeof raw === "number") return Number.isFinite(raw) ? { value: raw } : null;
  if (raw instanceof Rational) return { value: raw };
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const quantityMatch = trimmed.match(
    /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:\s*\/\s*[+-]?\d+)?)\s*\[\s*([^\]]+)\s*\]$/,
  );
  if (quantityMatch) {
    const numStr = quantityMatch[1]!.replace(/\s+/g, "");
    const unitStr = quantityMatch[2]!.trim();
    if (tryParseNumericString(numStr)) {
      return { value: numStr, ...(unitStr ? { extractedUnit: unitStr } : {}) };
    }
  }

  const lower = trimmed.toLowerCase();
  if (lower === "true") return { value: true };
  if (lower === "false") return { value: false };

  if (/^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+$/.test(trimmed)) {
    return { value: trimmed };
  }

  if (tryParseNumericString(trimmed)) {
    return { value: trimmed };
  }

  return null;
}

function parseMetadataBound(raw: unknown): { bound?: PolyglotBoundInput; isInf?: "neg" | "pos" } | null {
  if (raw === undefined || raw === null) return null;
  if (raw instanceof Rational) return { bound: raw };
  if (typeof raw === "number") {
    if (Number.isNaN(raw)) return null;
    if (raw === -Infinity) return { isInf: "neg" };
    if (raw === Infinity) return { isInf: "pos" };
    return { bound: raw };
  }
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "-inf" || lower === "-infinity" || lower === "-∞") return { isInf: "neg" };
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity" || lower === "∞") {
    return { isInf: "pos" };
  }
  if (tryParseNumericString(trimmed)) {
    return { bound: trimmed };
  }
  return null;
}

interface ParsedIntervalSpec {
  lo?: PolyglotBoundInput | undefined;
  hi?: PolyglotBoundInput | undefined;
  loOpen?: boolean | undefined;
  hiOpen?: boolean | undefined;
}

function parseDaeBoundInterval(bound: DaeBoundValueLike | undefined): ParsedIntervalSpec | null {
  if (!bound) return null;
  if (bound.isTop?.() || bound.isBottom?.()) return null;

  const rawLo = bound.low ?? bound.lo ?? bound.min;
  const rawHi = bound.high ?? bound.hi ?? bound.max;
  if (rawLo !== undefined || rawHi !== undefined) {
    const loParsed = rawLo !== undefined ? parseMetadataBound(rawLo) : { isInf: "neg" as const };
    const hiParsed = rawHi !== undefined ? parseMetadataBound(rawHi) : { isInf: "pos" as const };
    if (!loParsed || !hiParsed) return null;
    if (loParsed.isInf === "neg" && hiParsed.isInf === "pos") return null;
    if (loParsed.bound === undefined && hiParsed.bound === undefined) return null;
    if (typeof loParsed.bound === "number" && typeof hiParsed.bound === "number" && loParsed.bound > hiParsed.bound) {
      return null;
    }
    return {
      ...(loParsed.bound !== undefined ? { lo: loParsed.bound } : {}),
      ...(hiParsed.bound !== undefined ? { hi: hiParsed.bound } : {}),
    };
  }

  const text = typeof bound.toString === "function" ? bound.toString().trim() : "";
  if (!text || text === "⊥") return null;

  const intervalMatch = text.match(/^([[(])\s*([^,\]]+)\s*,\s*([^\])]+)\s*([\])])$/);
  if (!intervalMatch) return null;

  const leftBracket = intervalMatch[1]!;
  const loText = intervalMatch[2]!.trim();
  const hiText = intervalMatch[3]!.trim();
  const rightBracket = intervalMatch[4]!;

  const loParsed = parseMetadataBound(loText);
  const hiParsed = parseMetadataBound(hiText);
  if (!loParsed || !hiParsed) return null;
  if (loParsed.isInf === "neg" && hiParsed.isInf === "pos") return null;
  if (loParsed.bound === undefined && hiParsed.bound === undefined) return null;

  return {
    ...(loParsed.bound !== undefined ? { lo: loParsed.bound } : {}),
    ...(hiParsed.bound !== undefined ? { hi: hiParsed.bound } : {}),
    ...(leftBracket === "(" && loParsed.bound !== undefined ? { loOpen: true } : {}),
    ...(rightBracket === ")" && hiParsed.bound !== undefined ? { hiOpen: true } : {}),
  };
}

function bindingFromMetadata(
  variable: string,
  meta: Readonly<Record<string, unknown>>,
  sourceDomain: PolyglotSourceDomain,
  sourceElement: string,
): ExternalPolyglotBinding | null {
  const unitRaw = meta["unit"] ?? meta["displayUnit"];
  const explicitUnit = typeof unitRaw === "string" && unitRaw.trim() ? unitRaw.trim() : undefined;

  const scalarRaw = meta["value"] ?? meta["defaultValue"] ?? meta["bindingValue"] ?? meta["literalValue"];
  const scalar = parseMetadataScalar(scalarRaw);
  if (scalar) {
    const unit = explicitUnit ?? scalar.extractedUnit;
    return {
      variable,
      value: scalar.value,
      ...(unit ? { unit } : {}),
      sourceDomain,
      sourceElement,
    };
  }

  const loRaw = meta["lo"] ?? meta["min"];
  const hiRaw = meta["hi"] ?? meta["max"];
  if (loRaw !== undefined || hiRaw !== undefined) {
    const loParsed = loRaw !== undefined ? parseMetadataBound(loRaw) : undefined;
    const hiParsed = hiRaw !== undefined ? parseMetadataBound(hiRaw) : undefined;
    if ((loRaw !== undefined && !loParsed) || (hiRaw !== undefined && !hiParsed)) {
      return null;
    }
    const loVal = loParsed?.bound;
    const hiVal = hiParsed?.bound;
    if (loVal === undefined && hiVal === undefined) return null;
    return {
      variable,
      ...(loVal !== undefined ? { lo: loVal } : {}),
      ...(hiVal !== undefined ? { hi: hiVal } : {}),
      ...(explicitUnit ? { unit: explicitUnit } : {}),
      sourceDomain,
      sourceElement,
    };
  }

  return null;
}

function extractCandidateVarRefs(constraints: readonly ConstraintVerifyResult[]): Set<string> {
  const vars = new Set<string>();
  const identPattern = /[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)*/g;

  for (const c of constraints) {
    if (c.bindings) {
      for (const key of Object.keys(c.bindings)) {
        vars.add(key);
      }
    }
    // Remove bracketed physical unit literals like `[kg]` or `[m/s]` before scanning identifiers
    const withoutUnits = c.expression.replace(/\[[^\]]*\]/g, " ");
    let match: RegExpExecArray | null;
    while ((match = identPattern.exec(withoutUnits)) !== null) {
      const token = match[0];
      if (!token || SYSML_EXPRESSION_KEYWORDS.has(token)) continue;
      vars.add(token);
      const tail = (token.includes("::") ? token.split("::").pop()! : token).split(".").pop();
      if (tail && !SYSML_EXPRESSION_KEYWORDS.has(tail)) {
        vars.add(tail);
      }
    }
  }
  return vars;
}

function toFiniteNumber(val: PolyglotBoundInput | PolyglotScalarInput | undefined): number | null {
  if (val === undefined || typeof val === "boolean") return null;
  if (val instanceof Rational) return val.toNumber();
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  try {
    return Rational.fromDecimalString(val).toNumber();
  } catch {
    return null;
  }
}

function shouldEmitLearnedBinding(
  binding: ExternalPolyglotBinding,
  currentRanges: ReadonlyMap<string, PropagatedDomain>,
): boolean {
  const keys = [
    binding.variable,
    binding.variable.replaceAll("::", "."),
    (binding.variable.includes("::") ? binding.variable.split("::").pop()! : binding.variable).split(".").pop()!,
  ];

  let matchedDomain: PropagatedDomain | undefined;
  for (const k of keys) {
    const d = currentRanges.get(k);
    if (d) {
      matchedDomain = d;
      break;
    }
  }

  if (!matchedDomain) return true;
  if (matchedDomain.kind === "empty") return false;
  if (matchedDomain.kind === "bool") {
    return matchedDomain.canBeTrue && matchedDomain.canBeFalse && binding.value !== undefined;
  }
  if (matchedDomain.kind === "enum") {
    return matchedDomain.literals.size > 1 && binding.value !== undefined;
  }
  if (matchedDomain.kind === "int") {
    if (matchedDomain.lo === null && matchedDomain.hi === null) return true;
    const candLo = toFiniteNumber(binding.value ?? binding.lo);
    const candHi = toFiniteNumber(binding.value ?? binding.hi);
    if (candLo !== null && (matchedDomain.lo === null || candLo > Number(matchedDomain.lo))) return true;
    if (candHi !== null && (matchedDomain.hi === null || candHi < Number(matchedDomain.hi))) return true;
    return false;
  }

  // PropagatedDomain kind === "real"
  if (matchedDomain.lo.kind === "negInf" && matchedDomain.hi.kind === "posInf") {
    return true;
  }
  // If binding carries an explicit unit that differs from the domain's current unit display,
  // allow runPolyglotCegarVerification's exact unit rescaler & fingerprint check to decide.
  if (binding.unit && matchedDomain.unitDisplay && binding.unit !== matchedDomain.unitDisplay) {
    return true;
  }
  const candLo = toFiniteNumber(binding.value ?? binding.lo);
  const candHi = toFiniteNumber(binding.value ?? binding.hi);
  if (candLo !== null) {
    if (matchedDomain.lo.kind === "negInf") return true;
    if (matchedDomain.lo.kind === "fin" && candLo > matchedDomain.lo.value.toNumber()) return true;
  }
  if (candHi !== null) {
    if (matchedDomain.hi.kind === "posInf") return true;
    if (matchedDomain.hi.kind === "fin" && candHi < matchedDomain.hi.value.toNumber()) return true;
  }
  return false;
}

function bindingFingerprint(b: ExternalPolyglotBinding): string {
  const valStr = b.value instanceof Rational ? b.value.format("exact") : String(b.value ?? "");
  const loStr = b.lo instanceof Rational ? b.lo.format("exact") : String(b.lo ?? "");
  const hiStr = b.hi instanceof Rational ? b.hi.format("exact") : String(b.hi ?? "");
  return `${b.variable}|${valStr}|${loStr}|${hiStr}|${b.loOpen ? "1" : "0"}|${b.hiOpen ? "1" : "0"}|${b.unit ?? ""}|${b.sourceDomain ?? ""}|${b.sourceElement ?? ""}`;
}

/**
 * Orchestrates live Tier 3 `PolyglotOracle` verification for SysML v2 documents in `@modelscript/lsp`,
 * extracting workspace `@twin` / TGG metadata bindings and cached DAE reachability intervals, running
 * `runPolyglotCegarVerification`, and caching reports per normalized URI.
 */
export class SysmlPolyglotOracleRunner {
  private readonly workspaceManager?: OracleRunnerWorkspaceManagerLike | undefined;
  private readonly validationService?: OracleRunnerValidationServiceLike | undefined;
  private readonly customOracles: PolyglotOracle[] = [];
  private readonly cache = new Map<string, CachedPolyglotCegarEntry>();
  private readonly linkedUrisByDoc = new Map<string, Set<string>>();
  private readonly maxCacheEntries: number;
  private lastQdb: QueryDB | undefined;

  /** Built-in Tier 3 oracle resolving undecided variables via workspace twin/TGG metadata. */
  public readonly workspaceTwinMetadataOracle: PolyglotOracle;
  /** Built-in Tier 3 oracle resolving undecided variables via cached DAE reachability bounds. */
  public readonly daeReachabilityBoundsOracle: PolyglotOracle;

  constructor(options: SysmlPolyglotOracleRunnerOptions = {}) {
    this.workspaceManager = options.workspaceManager;
    this.validationService = options.validationService;
    const rawMax = options.maxCacheEntries ?? DEFAULT_MAX_ORACLE_CACHE_ENTRIES;
    this.maxCacheEntries = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : DEFAULT_MAX_ORACLE_CACHE_ENTRIES;
    if (options.customOracles) {
      for (const oracle of options.customOracles) {
        this.registerOracle(oracle);
      }
    }

    this.workspaceTwinMetadataOracle = {
      name: "workspaceTwinMetadataOracle",
      domain: "polyglot",
      verify: (ctx) => this.runTwinMetadataOracle(ctx.undecidedConstraints, ctx.currentRanges, this.lastQdb),
    };

    this.daeReachabilityBoundsOracle = {
      name: "daeReachabilityBoundsOracle",
      domain: "modelica",
      verify: (ctx) => this.runDaeReachabilityOracle(ctx.undecidedConstraints, ctx.currentRanges, this.lastQdb),
    };
  }

  /** Registers or replaces a custom Tier 3 {@link PolyglotOracle} by name. */
  public registerOracle(oracle: PolyglotOracle): void {
    const idx = this.customOracles.findIndex((o) => o.name === oracle.name);
    if (idx >= 0) {
      this.customOracles[idx] = oracle;
    } else {
      this.customOracles.push(oracle);
    }
  }

  /** Unregisters a custom Tier 3 {@link PolyglotOracle} by name. Returns true if removed. */
  public unregisterOracle(name: string): boolean {
    const idx = this.customOracles.findIndex((o) => o.name === name);
    if (idx < 0) return false;
    this.customOracles.splice(idx, 1);
    return true;
  }

  /** Returns the list of currently registered custom Tier 3 oracles. */
  public getCustomOracles(): readonly PolyglotOracle[] {
    return this.customOracles;
  }

  /**
   * Extracts `ExternalPolyglotBinding[]` for non-stdlib SysML v2 `Usage` symbols from:
   * 1. `qdb.crossDomainBinding` and `workspaceManager.unifiedWorkspace.tggCorrespondenceIndexer`
   * 2. Cached DAE verification `variableBounds` in `validationService`
   */
  public extractWorkspaceBindings(qdb: QueryDB, docUri?: string): ExternalPolyglotBinding[] {
    this.lastQdb = qdb;
    return this.collectWorkspaceBindingsWithLinks(qdb, docUri).bindings;
  }

  /**
   * Runs Tier 1 -> Tier 2 -> Tier 3 CEGAR verification for `docUri` using extracted workspace bindings,
   * built-in Tier 3 oracles (`workspaceTwinMetadataOracle`, `daeReachabilityBoundsOracle`), and
   * registered `customOracles`, caching the resulting {@link PolyglotCegarReport}.
   */
  public async verifyDocument(
    docUri: string,
    qdb: QueryDB,
    options: VerifyDocumentOracleOptions = {},
  ): Promise<PolyglotCegarReport> {
    this.lastQdb = qdb;
    const normDocUri = normalizeUri(docUri);
    const { bindings, linkedUris } = this.collectWorkspaceBindingsWithLinks(qdb, docUri);
    const externalBindings = options.extraBindings ? [...bindings, ...options.extraBindings] : bindings;

    const scopedTwinOracle: PolyglotOracle = {
      name: "workspaceTwinMetadataOracle",
      domain: "polyglot",
      verify: (ctx) => this.runTwinMetadataOracle(ctx.undecidedConstraints, ctx.currentRanges, qdb),
    };
    const scopedDaeOracle: PolyglotOracle = {
      name: "daeReachabilityBoundsOracle",
      domain: "modelica",
      verify: (ctx) => this.runDaeReachabilityOracle(ctx.undecidedConstraints, ctx.currentRanges, qdb, linkedUris),
    };

    const oracles: PolyglotOracle[] = [scopedTwinOracle, scopedDaeOracle, ...this.customOracles];
    const report = await runPolyglotCegarVerification(qdb, {
      externalBindings,
      oracles,
      maxIterations: options.maxIterations ?? 4,
      valueUnits: options.valueUnits ?? "si",
      ...(options.scopeFilter !== undefined ? { scopeFilter: options.scopeFilter } : {}),
    });

    this.cache.delete(normDocUri);
    if (this.maxCacheEntries > 0) {
      this.cache.set(normDocUri, { report, timestamp: Date.now() });
      this.linkedUrisByDoc.set(normDocUri, linkedUris);
      while (this.cache.size > this.maxCacheEntries) {
        const oldestUri = this.cache.keys().next().value;
        if (oldestUri === undefined) break;
        this.cache.delete(oldestUri);
        this.linkedUrisByDoc.delete(oldestUri);
      }
    } else {
      this.linkedUrisByDoc.delete(normDocUri);
    }
    return report;
  }

  /** Returns the cached {@link PolyglotCegarReport} for `docUri`, if present. */
  public getCachedReport(docUri: string): PolyglotCegarReport | undefined {
    const normDocUri = normalizeUri(docUri);
    const entry = this.cache.get(normDocUri);
    if (!entry) return undefined;
    // Refresh Map-order LRU position on cache hit
    this.cache.delete(normDocUri);
    this.cache.set(normDocUri, entry);
    return entry.report;
  }

  /**
   * Invalidates cached verification results for `docUri` AND any SysML v2 documents linked to `docUri`
   * (e.g., when a coupled Modelica, CAD, ECAD, Verilog, or VHDL file is edited).
   */
  public invalidateUri(docUri: string): void {
    const norm = normalizeUri(docUri);
    this.cache.delete(norm);
    this.linkedUrisByDoc.delete(norm);

    for (const [cachedDocUri, linkedSet] of Array.from(this.linkedUrisByDoc.entries())) {
      if (linkedSet.has(norm)) {
        this.cache.delete(cachedDocUri);
        this.linkedUrisByDoc.delete(cachedDocUri);
      }
    }
  }

  /** Clears all cached CEGAR verification reports and dependency links. */
  public invalidateAll(): void {
    this.cache.clear();
    this.linkedUrisByDoc.clear();
  }

  private collectWorkspaceBindingsWithLinks(
    qdb: QueryDB,
    docUri?: string,
  ): { bindings: ExternalPolyglotBinding[]; linkedUris: Set<string> } {
    const bindings: ExternalPolyglotBinding[] = [];
    const seenFingerprints = new Set<string>();
    const linkedUris = new Set<string>();

    const addBinding = (b: ExternalPolyglotBinding) => {
      const fp = bindingFingerprint(b);
      if (!seenFingerprints.has(fp)) {
        seenFingerprints.add(fp);
        bindings.push(b);
      }
    };

    const normDocUri = docUri ? normalizeUri(docUri) : undefined;
    const allEntries = qdb.allEntries();
    const usageSymbols: SymbolEntry[] = [];
    const usageByShortName = new Map<string, SymbolEntry[]>();
    const usageByFqn = new Map<string, SymbolEntry>();

    for (const sym of allEntries) {
      if (isStdlibSymbol(sym) || !isSysmlUsageSymbol(sym)) continue;
      if (normDocUri !== undefined) {
        if (!sym.resourceId || normalizeUri(sym.resourceId) !== normDocUri) {
          continue;
        }
      }
      usageSymbols.push(sym);
      const shortList = usageByShortName.get(sym.name);
      if (shortList) {
        shortList.push(sym);
      } else {
        usageByShortName.set(sym.name, [sym]);
      }
      const fqn = buildQualifiedName(qdb, sym);
      usageByFqn.set(fqn, sym);
      usageByFqn.set(fqn.replaceAll("::", "."), sym);
    }

    const tggIdx = this.workspaceManager?.unifiedWorkspace?.tggCorrespondenceIndexer;
    const unifiedSymbolIndex = this.workspaceManager?.unifiedWorkspace?.getIndex?.();

    for (const sym of usageSymbols) {
      const sysmlVarName = buildQualifiedName(qdb, sym);
      const counterparts = this.collectLinkedCounterparts(qdb, sym, tggIdx, unifiedSymbolIndex);

      for (const target of counterparts) {
        if (target.resourceId) {
          linkedUris.add(normalizeUri(target.resourceId));
        }
        const sourceDomain = inferPolyglotSourceDomain(target.resourceId, target.language);
        const sourceElement = buildQualifiedName(qdb, target);

        if (target.metadata) {
          const metaBinding = bindingFromMetadata(sysmlVarName, target.metadata, sourceDomain, sourceElement);
          if (metaBinding) {
            addBinding(metaBinding);
          }
        }

        const unitMeta = target.metadata?.["unit"] ?? target.metadata?.["displayUnit"];
        const unit = typeof unitMeta === "string" && unitMeta.trim() ? unitMeta.trim() : undefined;
        for (const daeHit of this.lookupDaeBoundsForTarget(target, qdb)) {
          if (daeHit.uri) linkedUris.add(normalizeUri(daeHit.uri));
          addBinding({
            variable: sysmlVarName,
            ...daeHit.interval,
            ...(unit ? { unit } : {}),
            sourceDomain: daeHit.uri ? inferPolyglotSourceDomain(daeHit.uri, target.language) : sourceDomain,
            sourceElement: daeHit.sourceElement,
          });
        }
      }
    }

    // Match cached DAE verification bounds against SysML v2 Usage symbols by variable name
    for (const { uri, className, varName, interval } of this.iterateAllDaeVariableBounds()) {
      const matchedSyms = this.matchDaeVariableToUsageSymbols(varName, usageByFqn, usageByShortName);
      if (matchedSyms.length === 0) continue;
      if (uri) linkedUris.add(normalizeUri(uri));
      const sourceDomain = inferPolyglotSourceDomain(uri);
      for (const sym of matchedSyms) {
        const sysmlVarName = buildQualifiedName(qdb, sym);
        addBinding({
          variable: sysmlVarName,
          ...interval,
          sourceDomain,
          sourceElement: `${className}.${varName}`,
        });
      }
    }

    return { bindings, linkedUris };
  }

  private collectLinkedCounterparts(
    qdb: QueryDB,
    sym: SymbolEntry,
    tggIdx?: TggCorrespondenceIndexerLike,
    unifiedIndex?: SymbolIndex,
  ): SymbolEntry[] {
    const counterparts: SymbolEntry[] = [];
    const seenIds = new Set<number>([sym.id]);

    const addCounterpart = (candidate: SymbolEntry | undefined) => {
      if (!candidate || seenIds.has(candidate.id) || isStdlibSymbol(candidate)) return;
      seenIds.add(candidate.id);
      counterparts.push(candidate);
    };

    if (typeof qdb.crossDomainBinding === "function") {
      try {
        for (const targetId of qdb.crossDomainBinding(sym.id)) {
          addCounterpart(qdb.symbol(targetId) ?? unifiedIndex?.symbols?.get(targetId));
        }
      } catch {
        // Ignore crossDomainBinding resolution failure on partial DBs
      }
    }

    if (tggIdx) {
      try {
        const slots: Iterable<number> =
          tggIdx.getSlotsForSymbol?.(sym.id) ??
          tggIdx.slotsBySymbol?.get(sym.id) ??
          (tggIdx.slotMap?.has(sym.id) ? [tggIdx.slotMap.get(sym.id)!] : []);
        for (const slot of slots) {
          const rec = tggIdx.hypergraph?.getRecord?.(slot);
          if (!rec || rec.isRemoved || !rec.domainNodes) continue;
          for (const memberId of Object.values(rec.domainNodes)) {
            if (typeof memberId === "number" && memberId !== sym.id) {
              addCounterpart(qdb.symbol(memberId) ?? unifiedIndex?.symbols?.get(memberId));
            }
          }
        }
      } catch {
        // Ignore TGG correspondence lookup failure
      }
    }

    if (counterparts.length === 0 && sym.metadata) {
      const twinKeys = ["twin", "counterpart", "implements", "cadBinding", "crossDomainBinding"] as const;
      for (const key of twinKeys) {
        const refVal = sym.metadata[key];
        if (typeof refVal === "number") {
          addCounterpart(qdb.symbol(refVal) ?? unifiedIndex?.symbols?.get(refVal));
        } else if (typeof refVal === "string" && typeof qdb.resolvePolyglotSymbol === "function") {
          const resolvedId = qdb.resolvePolyglotSymbol(refVal);
          if (resolvedId !== null && resolvedId !== undefined) {
            addCounterpart(qdb.symbol(resolvedId) ?? unifiedIndex?.symbols?.get(resolvedId));
          }
        }
      }
    }

    return counterparts;
  }

  private *iterateDaeResultMaps(): IterableIterator<[string, ReadonlyMap<string, DaeVerificationEntryOracleLike>]> {
    const daeMap = this.validationService?.daeVerificationResultsByUri;
    if (daeMap) {
      for (const entry of daeMap.entries()) {
        yield entry;
      }
    }
    const moDaeMap = this.validationService?.modelicaDaeVerificationResultsByUri;
    if (moDaeMap) {
      for (const entry of moDaeMap.entries()) {
        yield entry;
      }
    }
  }

  private *iterateAllDaeVariableBounds(): IterableIterator<{
    uri: string;
    className: string;
    varName: string;
    interval: ParsedIntervalSpec;
  }> {
    const seen = new Set<string>();
    for (const [uri, classMap] of this.iterateDaeResultMaps()) {
      const normUri = normalizeUri(uri);
      for (const [className, daeEntry] of classMap.entries()) {
        if (!daeEntry?.variableBounds) continue;
        for (const [varName, boundVal] of daeEntry.variableBounds.entries()) {
          const interval = parseDaeBoundInterval(boundVal);
          if (!interval) continue;
          const dedupKey = `${normUri}|${className}|${varName}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          yield { uri, className, varName, interval };
        }
      }
    }
  }

  private lookupDaeBoundsForTarget(
    target: SymbolEntry,
    qdb: QueryDB,
  ): Array<{ uri: string; sourceElement: string; interval: ParsedIntervalSpec }> {
    const results: Array<{ uri: string; sourceElement: string; interval: ParsedIntervalSpec }> = [];
    const targetNormUri = target.resourceId ? normalizeUri(target.resourceId) : undefined;
    const targetFqn = buildQualifiedName(qdb, target);
    const targetDot = targetFqn.replaceAll("::", ".");
    const candidateNames = new Set([target.name, targetFqn, targetDot]);

    for (const { uri, className, varName, interval } of this.iterateAllDaeVariableBounds()) {
      if (targetNormUri && normalizeUri(uri) !== targetNormUri) continue;
      const tail = (varName.includes("::") ? varName.split("::").pop()! : varName).split(".").pop()!;
      if (candidateNames.has(varName) || candidateNames.has(tail)) {
        results.push({
          uri,
          sourceElement: `${className}.${varName}`,
          interval,
        });
      }
    }
    return results;
  }

  private matchDaeVariableToUsageSymbols(
    daeVarName: string,
    usageByFqn: ReadonlyMap<string, SymbolEntry>,
    usageByShortName: ReadonlyMap<string, SymbolEntry[]>,
  ): SymbolEntry[] {
    const exact = usageByFqn.get(daeVarName) ?? usageByFqn.get(daeVarName.replaceAll(".", "::"));
    if (exact) return [exact];
    const tail = (daeVarName.includes("::") ? daeVarName.split("::").pop()! : daeVarName).split(".").pop()!;
    return usageByShortName.get(tail) ?? [];
  }

  private runTwinMetadataOracle(
    undecidedConstraints: ConstraintVerifyResult[],
    currentRanges: ReadonlyMap<string, PropagatedDomain>,
    qdb?: QueryDB,
  ): PolyglotOracleResult {
    const varRefs = extractCandidateVarRefs(undecidedConstraints);
    if (varRefs.size === 0) return {};

    const learnedBindings: ExternalPolyglotBinding[] = [];
    const seen = new Set<string>();
    const addLearned = (b: ExternalPolyglotBinding) => {
      if (!shouldEmitLearnedBinding(b, currentRanges)) return;
      const fp = bindingFingerprint(b);
      if (!seen.has(fp)) {
        seen.add(fp);
        learnedBindings.push(b);
      }
    };

    const tggIdx = this.workspaceManager?.unifiedWorkspace?.tggCorrespondenceIndexer;
    const unifiedIndex = this.workspaceManager?.unifiedWorkspace?.getIndex?.();

    const candidateEntries: SymbolEntry[] = qdb
      ? qdb.allEntries()
      : unifiedIndex
        ? Array.from(unifiedIndex.symbols.values())
        : [];

    const lookupSymbol = (id: number): SymbolEntry | undefined => qdb?.symbol(id) ?? unifiedIndex?.symbols?.get(id);

    const resolveFqn = (sym: SymbolEntry): string =>
      qdb ? buildQualifiedName(qdb, sym) : buildQualifiedName({ symbol: lookupSymbol }, sym);

    for (const sym of candidateEntries) {
      if (isStdlibSymbol(sym) || !isSysmlUsageSymbol(sym)) continue;
      const fqn = resolveFqn(sym);
      const dotName = fqn.replaceAll("::", ".");
      const matchesVar = varRefs.has(sym.name) || varRefs.has(fqn) || varRefs.has(dotName);
      if (!matchesVar) continue;

      const counterparts = qdb
        ? this.collectLinkedCounterparts(qdb, sym, tggIdx, unifiedIndex)
        : this.collectLinkedCounterpartsFromIndex(sym, tggIdx, unifiedIndex, lookupSymbol);

      for (const target of counterparts) {
        if (!target.metadata) continue;
        const sourceDomain = inferPolyglotSourceDomain(target.resourceId, target.language);
        const sourceElement = resolveFqn(target);
        const metaBinding = bindingFromMetadata(fqn, target.metadata, sourceDomain, sourceElement);
        if (metaBinding) {
          addLearned(metaBinding);
        }
      }
    }

    return learnedBindings.length > 0 ? { learnedBindings } : {};
  }

  private collectLinkedCounterpartsFromIndex(
    sym: SymbolEntry,
    tggIdx: TggCorrespondenceIndexerLike | undefined,
    unifiedIndex: SymbolIndex | undefined,
    lookupSymbol: (id: number) => SymbolEntry | undefined,
  ): SymbolEntry[] {
    const counterparts: SymbolEntry[] = [];
    const seenIds = new Set<number>([sym.id]);

    if (tggIdx) {
      const slots: Iterable<number> =
        tggIdx.getSlotsForSymbol?.(sym.id) ??
        tggIdx.slotsBySymbol?.get(sym.id) ??
        (tggIdx.slotMap?.has(sym.id) ? [tggIdx.slotMap.get(sym.id)!] : []);
      for (const slot of slots) {
        const rec = tggIdx.hypergraph?.getRecord?.(slot);
        if (!rec || rec.isRemoved || !rec.domainNodes) continue;
        for (const memberId of Object.values(rec.domainNodes)) {
          if (typeof memberId === "number" && !seenIds.has(memberId)) {
            const target = lookupSymbol(memberId) ?? unifiedIndex?.symbols?.get(memberId);
            if (target && !isStdlibSymbol(target)) {
              seenIds.add(target.id);
              counterparts.push(target);
            }
          }
        }
      }
    }
    return counterparts;
  }

  private runDaeReachabilityOracle(
    undecidedConstraints: ConstraintVerifyResult[],
    currentRanges: ReadonlyMap<string, PropagatedDomain>,
    qdb?: QueryDB,
    linkedUrisOut?: Set<string>,
  ): PolyglotOracleResult {
    const varRefs = extractCandidateVarRefs(undecidedConstraints);
    if (varRefs.size === 0) return {};

    const learnedBindings: ExternalPolyglotBinding[] = [];
    const seen = new Set<string>();
    const addLearned = (b: ExternalPolyglotBinding) => {
      if (!shouldEmitLearnedBinding(b, currentRanges)) return;
      const fp = bindingFingerprint(b);
      if (!seen.has(fp)) {
        seen.add(fp);
        learnedBindings.push(b);
      }
    };

    const tggIdx = this.workspaceManager?.unifiedWorkspace?.tggCorrespondenceIndexer;
    const unifiedIndex = this.workspaceManager?.unifiedWorkspace?.getIndex?.();

    // 1. Check linked external counterparts for matching undecided variables
    if (qdb) {
      for (const sym of qdb.allEntries()) {
        if (isStdlibSymbol(sym) || !isSysmlUsageSymbol(sym)) continue;
        const fqn = buildQualifiedName(qdb, sym);
        const dotName = fqn.replaceAll("::", ".");
        if (!varRefs.has(sym.name) && !varRefs.has(fqn) && !varRefs.has(dotName)) continue;

        for (const target of this.collectLinkedCounterparts(qdb, sym, tggIdx, unifiedIndex)) {
          const unitMeta = target.metadata?.["unit"] ?? target.metadata?.["displayUnit"];
          const unit = typeof unitMeta === "string" && unitMeta.trim() ? unitMeta.trim() : undefined;
          for (const daeHit of this.lookupDaeBoundsForTarget(target, qdb)) {
            if (daeHit.uri && linkedUrisOut) linkedUrisOut.add(normalizeUri(daeHit.uri));
            addLearned({
              variable: fqn,
              ...daeHit.interval,
              ...(unit ? { unit } : {}),
              sourceDomain: inferPolyglotSourceDomain(daeHit.uri, target.language),
              sourceElement: daeHit.sourceElement,
            });
          }
        }
      }
    }

    // 2. Match cached DAE variableBounds directly against referenced variables in undecided constraints
    for (const { uri, className, varName, interval } of this.iterateAllDaeVariableBounds()) {
      const dotVar = varName.replaceAll("::", ".");
      const tail = dotVar.split(".").pop()!;
      const matchedRef = varRefs.has(varName)
        ? varName
        : varRefs.has(dotVar)
          ? dotVar
          : varRefs.has(tail)
            ? tail
            : undefined;
      if (!matchedRef) continue;

      if (uri && linkedUrisOut) linkedUrisOut.add(normalizeUri(uri));
      addLearned({
        variable: matchedRef,
        ...interval,
        sourceDomain: inferPolyglotSourceDomain(uri),
        sourceElement: `${className}.${varName}`,
      });
    }

    return learnedBindings.length > 0 ? { learnedBindings } : {};
  }
}
