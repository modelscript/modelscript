// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Direct Linear-Memory CST Flattener and Lowerer into DAEBuilder.
 *
 * Compiles SysML v2 / KerML syntax trees directly into `DAEBuilder` integer IDs (ExprId, EqId)
 * without intermediate AST wrapper allocations.
 *
 * Supports:
 *   1. Full expression lowering from GLR CST nodes (relational, arithmetic, boolean, invocations, der()).
 *   2. Class inheritance & specialization (`:>`).
 *   3. Array multiplicities (`part wheels : Wheel[4];`).
 *   4. Conjugated physical ports (`~PortDef`) with explicit `flow` Kirchhoff balance.
 *   5. Hierarchical component elaboration, unit scaling (`[unit]`), and symbolic bindings.
 *   6. Binding connectors (`bind a = b;`) and directed flows (`flow from a to b;`).
 *   7. Hybrid state machines (`state def`, `state`, `exhibit state`, `transition`, `entry`/`do`/`exit`).
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  type LanguageWorkspaceIndex,
  type QueryDB,
  UnaryOp,
  VarAttrKind,
  Variability,
  VarType,
  type WorkspaceIndex,
} from "@modelscript/runtime";
import {
  collectCstLeaves,
  type CstLeaf,
  extractLinearNodeText,
  findCstChildren,
  findCstDescendants,
  findFirstDescendant,
  findMatchingBraceLeaf,
  isDigitsOnly,
  isSysmlIdentLeaf,
  parseSignedNumberFromLeaves,
  parseSysmlSource,
  readDottedChainFromLeaves,
  stripLeadingChars,
  type SysmlCstNode,
  type SysmlCstNodeConstructor,
  type SysmlCstTree,
  trimTrailingSemicolon,
} from "../cst-utils.js";
import { KNOWN_DIMENSIONS } from "../dimensions.js";
import { lowerDirectCstExpression } from "./expression-lowerer.js";
import {
  lowerSysmlExpr,
  prefixSysmlExpression,
  type SysML2Token,
  SYSML_KEYWORDS,
  SysmlExprParser,
  tokenizeSysml,
} from "./string-expr-parser.js";

export {
  extractLinearNodeText,
  findCstChildren,
  findCstDescendants,
  findFirstDescendant,
  lowerSysmlExpr,
  prefixSysmlExpression,
  SYSML_KEYWORDS,
  SysmlExprParser,
  tokenizeSysml,
  type SysML2Token,
  type SysmlCstNode,
  type SysmlCstNodeConstructor,
  type SysmlCstTree,
};

/**
 * Result produced by lowering a SysML v2 CST into a `DAEBuilder` arena.
 */
export interface LoweredSysml2CstResult {
  /** Populated linear-memory `DAEBuilder` arena containing variables and equations. */
  arena: DAEBuilder;
  /** Resolved top-level component or system definition name. */
  rootName: string;
  /** Flattened parameter variable names. */
  parameters: string[];
  /** Flattened continuous state and algebraic variable names. */
  states: string[];
  /** Derivative expression identifiers (`der(x)`) referenced in equations. */
  derivatives: string[];
  /** Total number of equations emitted into the arena. */
  eqCount: number;
}

/**
 * Configuration options for `SysML2CstFlattener`.
 */
export interface CstFlattenerOptions {
  /** Existing `DAEBuilder` arena to append into; allocates a new arena if omitted. */
  arena?: DAEBuilder | undefined;
  /** Top-level parameter value overrides keyed by attribute name. */
  overrides?: Record<string, number> | undefined;
  /** Explicit root component definition name to elaborate. */
  rootComponentName?: string | undefined;
  /** Raw SysML v2 source text for experiment configuration extraction. */
  sourceText?: string | undefined;
  /** Optional Salsa QueryDB for cross-file multi-package symbol and CST resolution. */
  queryDb?: QueryDB | undefined;
  /** Optional multi-file workspace index for cross-document resolution. */
  workspaceIndex?: WorkspaceIndex | LanguageWorkspaceIndex | undefined;
}

/**
 * Metadata extracted from a `port def` declaration, separating across (potential)
 * and through (flow) physical attributes.
 */
export interface PortMeta {
  /** Port definition type name (e.g. `"Pin"`, `"Flange"`). */
  name: string;
  /** Potential (across) attribute names (e.g. `["v"]`), equated across connected ports. */
  potentialAttrs: string[];
  /** Flow (through) attribute names (e.g. `["i"]`), summed to zero at connection junctions. */
  flowAttrs: string[];
}

/**
 * Elaborated port instance inside a flattened component hierarchy.
 */
export interface ActivePortInstance {
  /** Hierarchical dot-prefixed port path (e.g. `"r1.p"`). */
  fullName: string;
  /** Unconjugated base port definition name. */
  portType: string;
  /** True if the port typing uses the conjugation prefix (`~PortDef`), inverting flow sign. */
  isConjugated: boolean;
  /** Potential (across) attributes declared on the port type. */
  potentialAttrs: string[];
  /** Flow (through) attributes declared on the port type. */
  flowAttrs: string[];
  /** True if this port itself was registered as a scalar variable in the arena. */
  hasScalarVar?: boolean | undefined;
}

const SYSML_DECL_KEYWORDS = new Set([
  "attribute",
  "item",
  "part",
  "port",
  "action",
  "calc",
  "constraint",
  "def",
  "import",
  "package",
  "alias",
  "metadata",
  "bind",
  "binding",
  "flow",
  "state",
  "exhibit",
  "transition",
  "entry",
  "do",
  "exit",
]);

const SYSML_VIS_DIR_KEYWORDS = new Set([
  "in",
  "out",
  "inout",
  "private",
  "protected",
  "public",
  "constant",
  "ref",
  "derived",
]);
const SYSML_CONFIG_KEYS = new Set(["starttime", "stoptime", "interval", "step", "tolerance"]);
const SCALAR_TYPE_NAMES = new Set(["Real", "Integer", "Boolean", "String", "Natural", "Positive"]);

const SI_PREFIX_SCALES: Record<string, number> = {
  Y: 1e24,
  Z: 1e21,
  E: 1e18,
  P: 1e15,
  T: 1e12,
  G: 1e9,
  M: 1e6,
  k: 1e3,
  h: 1e2,
  da: 10,
  d: 1e-1,
  c: 1e-2,
  m: 1e-3,
  u: 1e-6,
  µ: 1e-6,
  n: 1e-9,
  p: 1e-12,
  f: 1e-15,
};

const BASE_UNIT_SCALES: Record<string, number> = {
  // Base SI
  m: 1,
  Metre: 1,
  Meter: 1,
  kg: 1,
  Kilogram: 1,
  g: 1e-3,
  s: 1,
  Second: 1,
  A: 1,
  Ampere: 1,
  K: 1,
  Kelvin: 1,
  mol: 1,
  Mole: 1,
  cd: 1,
  Candela: 1,
  // Length customary
  ft: 0.3048,
  in: 0.0254,
  yd: 0.9144,
  mi: 1609.344,
  // Mass non-SI
  t: 1000,
  lb: 0.45359237,
  oz: 0.028349523125,
  // Time non-SI
  min: 60,
  h: 3600,
  hr: 3600,
  d: 86400,
  // Derived SI
  N: 1,
  Newton: 1,
  lbf: 4.4482216152605,
  Pa: 1,
  Pascal: 1,
  bar: 1e5,
  psi: 6894.757293168,
  atm: 101325,
  J: 1,
  Joule: 1,
  Wh: 3600,
  cal: 4.184,
  W: 1,
  Watt: 1,
  VA: 1,
  var: 1,
  V: 1,
  Volt: 1,
  Ohm: 1,
  Ω: 1,
  C: 1,
  Coulomb: 1,
  Ah: 3600,
  F: 1,
  Farad: 1,
  S: 1,
  Siemens: 1,
  Wb: 1,
  Weber: 1,
  T: 1,
  Tesla: 1,
  H: 1,
  Henry: 1,
  Hz: 1,
  Hertz: 1,
  lm: 1,
  Lumen: 1,
  lx: 1,
  Lux: 1,
  Bq: 1,
  Becquerel: 1,
  Gy: 1,
  Gray: 1,
  Sv: 1,
  Sievert: 1,
  kat: 1,
  Katal: 1,
  // Angles & dimensionless
  rad: 1,
  sr: 1,
  deg: Math.PI / 180,
  rev: 2 * Math.PI,
  rpm: (2 * Math.PI) / 60,
  "1": 1,
  "%": 0.01,
  ppm: 1e-6,
  // Area / volume
  m2: 1,
  "m²": 1,
  m3: 1,
  "m³": 1,
  l: 1e-3,
  L: 1e-3,
};

function lookupAtomScale(rawAtom: string): number | null {
  const atom = rawAtom.replace(/^(?:SI|SIBaseUnits|SIDerivedUnits|USCustomaryUnits|ISQ)::/i, "").trim();
  if (!atom) return null;
  if (BASE_UNIT_SCALES[atom] !== undefined) return BASE_UNIT_SCALES[atom]!;

  for (const [pfx, pfxScale] of Object.entries(SI_PREFIX_SCALES)) {
    if (atom.length > pfx.length && atom.startsWith(pfx)) {
      const stem = atom.slice(pfx.length);
      if (stem !== "kg" && BASE_UNIT_SCALES[stem] !== undefined) {
        return pfxScale * BASE_UNIT_SCALES[stem]!;
      }
    }
  }
  if (KNOWN_DIMENSIONS[atom] !== undefined) return 1;
  return null;
}

function parseUnitFactorScale(rawFactor: string): number | null {
  const s = rawFactor.trim();
  if (!s) return null;

  if (s.endsWith("²") || s.endsWith("\u00B2")) {
    const base = lookupAtomScale(s.slice(0, -1));
    return base !== null ? base * base : null;
  }
  if (s.endsWith("³") || s.endsWith("\u00B3")) {
    const base = lookupAtomScale(s.slice(0, -1));
    return base !== null ? base * base * base : null;
  }

  const expMatch = s.match(/^(.+?)(?:\*\*|\^)\s*([-+]?\d+)$/);
  if (expMatch) {
    const base = lookupAtomScale(expMatch[1]!);
    const exp = parseInt(expMatch[2]!, 10);
    return base !== null && Number.isFinite(exp) ? Math.pow(base, exp) : null;
  }

  const direct = lookupAtomScale(s);
  if (direct !== null) return direct;

  const trailMatch = s.match(/^([A-Za-zµΩ]+?)(\d+)$/);
  if (trailMatch) {
    const base = lookupAtomScale(trailMatch[1]!);
    const exp = parseInt(trailMatch[2]!, 10);
    return base !== null && Number.isFinite(exp) ? Math.pow(base, exp) : null;
  }

  return null;
}

/**
 * Computes the multiplicative scale factor converting a SysML v2 `[unit]` expression
 * (e.g. `"g"`, `"cm"`, `"ms"`, `"km/h"`, `"kN"`, `"mV"`, `"bar"`) to coherent SI base units.
 * Returns `null` if the string is not a recognized physical unit expression.
 */
export function computeUnitSiScaleFactor(unitStr: string): number | null {
  const trimmed = unitStr.trim();
  if (!trimmed || /^\d+$/.test(trimmed) || /^\d+\s*\.\.\s*(?:\d+|\*)$/.test(trimmed) || trimmed === "*") {
    return null;
  }

  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "*" && trimmed[i + 1] === "*") {
      tokens.push("**");
      i += 2;
      continue;
    }
    if (ch === "*" || ch === "." || ch === "/" || ch === "^" || ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    const start = i;
    while (i < trimmed.length) {
      const c = trimmed[i]!;
      if (c === " " || c === "\t" || c === "*" || c === "." || c === "/" || c === "^" || c === "(" || c === ")") {
        break;
      }
      i++;
    }
    tokens.push(trimmed.slice(start, i));
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseProduct(): number | null {
    let acc = parsePower();
    if (acc === null) return null;
    while (peek() === "*" || peek() === "." || peek() === "/") {
      const op = next()!;
      const rhs = parsePower();
      if (rhs === null) return null;
      acc = op === "/" ? acc / rhs : acc * rhs;
    }
    return acc;
  }

  function parsePower(): number | null {
    const base = parsePrimary();
    if (base === null) return null;
    if (peek() === "^" || peek() === "**") {
      next();
      const expTok = next();
      if (!expTok) return null;
      const exp = parseInt(expTok, 10);
      if (!Number.isFinite(exp)) return null;
      return Math.pow(base, exp);
    }
    return base;
  }

  function parsePrimary(): number | null {
    const tok = peek();
    if (!tok) return null;
    if (tok === "(") {
      next();
      const inner = parseProduct();
      if (peek() === ")") next();
      return inner;
    }
    next();
    return parseUnitFactorScale(tok);
  }

  const res = parseProduct();
  return pos === tokens.length && res !== null && Number.isFinite(res) ? res : null;
}

/**
 * Lowers a SysML v2 / KerML CST expression node directly into an integer `ExprId` in `DAEBuilder`.
 */
export function lowerCstExpression(
  node: SysmlCstNode | null | undefined,
  arena: DAEBuilder,
  prefix = "",
  localNames?: Set<string>,
): number {
  const txt = node?.text?.trim();
  if (txt && txt.endsWith(";")) {
    return lowerSysmlExpr(
      prefixSysmlExpression(trimTrailingSemicolon(txt), prefix, localNames ?? new Set<string>()),
      arena,
    );
  }
  return lowerDirectCstExpression(node, arena, prefix, localNames ?? new Set<string>());
}

function getLeadingModifierKeywords(node: SysmlCstNode, stopName: string): Set<string> {
  const mods = new Set<string>();
  const leaves = collectCstLeaves(node);
  for (const lf of leaves) {
    if (lf.text === stopName || lf.text === ":" || lf.text === "=" || lf.text === ":=" || lf.text === "{") {
      break;
    }
    mods.add(lf.text);
  }
  return mods;
}

function extractPortMetaFromNode(name: string, pNode: SysmlCstNode): PortMeta {
  const potentialAttrs: string[] = [];
  const flowAttrs: string[] = [];

  const attrNodes = findCstDescendants(pNode, "AttributeUsage");
  for (const an of attrNodes) {
    const attrNameNode = findFirstDescendant(an, "Name") || findFirstDescendant(an, "ID");
    const attrName = attrNameNode?.text?.trim();
    if (!attrName) continue;

    const mods = getLeadingModifierKeywords(an, attrName);
    if (mods.has("flow")) {
      flowAttrs.push(attrName);
    } else {
      potentialAttrs.push(attrName);
    }
  }

  const flowUsageNodes = findCstDescendants(pNode, "FlowUsage");
  for (const fn of flowUsageNodes) {
    const flowNameNode = findFirstDescendant(fn, "Name") || findFirstDescendant(fn, "ID");
    const flowName = flowNameNode?.text?.trim();
    if (flowName && !flowAttrs.includes(flowName)) flowAttrs.push(flowName);
  }

  const itemUsageNodes = findCstDescendants(pNode, "ItemUsage");
  for (const it of itemUsageNodes) {
    const itemNameNode = findFirstDescendant(it, "Name") || findFirstDescendant(it, "ID");
    const itemName = itemNameNode?.text?.trim();
    if (!itemName) continue;
    const mods = getLeadingModifierKeywords(it, itemName);
    if (mods.has("flow")) {
      if (!flowAttrs.includes(itemName)) flowAttrs.push(itemName);
    } else if (mods.has("in") || mods.has("out") || mods.has("inout")) {
      if (!potentialAttrs.includes(itemName)) potentialAttrs.push(itemName);
    }
  }

  return {
    name,
    potentialAttrs,
    flowAttrs,
  };
}

interface ParsedAttrValueInfo {
  kind: "literal" | "expr";
  numericValue?: number | undefined;
  boolValue?: boolean | undefined;
  varType: VarType;
  exprNode?: SysmlCstNode | undefined;
  exprText?: string | undefined;
  unitScale?: number | undefined;
}

function tryEvalNumericLiteralWithUnit(
  exprNode: SysmlCstNode | null | undefined,
  declUnitScale: number | null,
): { value: number } | null {
  if (!exprNode) return null;
  let curr: SysmlCstNode = exprNode;
  while (
    curr.type === "FeatureValue" ||
    curr.type === "OwnedExpression" ||
    curr.type === "OwnedExpressionMember" ||
    curr.type === "_Expression" ||
    curr.type === "_BaseExpression"
  ) {
    const inner = (curr.children || []).find(
      (c) => c.type !== "=" && c.type !== ":=" && c.type !== "default" && c.type !== "(" && c.type !== ")",
    );
    if (!inner || inner === curr) break;
    curr = inner;
  }

  let sign = 1;
  if (curr.type === "UnaryExpression") {
    const op = curr.childForFieldName?.("operator")?.text?.trim() || curr.children?.[0]?.text?.trim();
    const operand = curr.childForFieldName?.("operand") || curr.children?.[1];
    if (op === "-") sign = -1;
    else if (op !== "+") return null;
    if (!operand) return null;
    curr = operand;
  }

  if (curr.type === "MeasurementExpression") {
    const valNode = curr.childForFieldName?.("value") ?? curr.children?.[0];
    const unitNode = curr.childForFieldName?.("unit");
    const valLeaves = collectCstLeaves(valNode);
    const numParsed = parseSignedNumberFromLeaves(valLeaves, 0);
    if (!numParsed || numParsed.nextIdx !== valLeaves.length) return null;
    const unitText = unitNode?.text?.trim() ?? "";
    const scale = unitText ? (computeUnitSiScaleFactor(unitText) ?? 1) : (declUnitScale ?? 1);
    return { value: sign * numParsed.value * scale };
  }

  const leaves = collectCstLeaves(curr);
  // Check for `num [ unit ... ]` when parser didn't produce MeasurementExpression
  const brIdx = leaves.findIndex((lf) => lf.text === "[");
  if (brIdx > 0 && leaves[leaves.length - 1]?.text === "]") {
    const numParsed = parseSignedNumberFromLeaves(leaves, 0);
    if (numParsed && numParsed.nextIdx === brIdx) {
      const unitStr = leaves
        .slice(brIdx + 1, leaves.length - 1)
        .map((lf) => lf.text)
        .join("");
      const scale = computeUnitSiScaleFactor(unitStr) ?? declUnitScale ?? 1;
      return { value: sign * numParsed.value * scale };
    }
  }

  const numParsed = parseSignedNumberFromLeaves(leaves, 0);
  if (numParsed && numParsed.nextIdx === leaves.length) {
    return { value: sign * numParsed.value * (declUnitScale ?? 1) };
  }

  return null;
}

interface StateActionAssignment {
  target: string;
  exprText: string;
}

interface StateDoEquation {
  lhsText: string;
  rhsText: string;
}

interface ParsedTransitionInfo {
  fromState: string;
  toState: string;
  guardText?: string | undefined;
  triggerText?: string | undefined;
  effectAssignments: StateActionAssignment[];
}

function prefixWithScopes(
  exprText: string,
  smPrefix: string,
  smLocalNames: Set<string>,
  parentPrefix: string,
  parentLocalNames: Set<string>,
): string {
  let res = exprText;
  if (smPrefix && smLocalNames.size > 0) {
    res = prefixSysmlExpression(res, smPrefix, smLocalNames);
  }
  if (parentPrefix && parentLocalNames.size > 0) {
    // Only prefix identifiers not already prefixed by smPrefix
    const tokens = tokenizeSysml(res);
    const out: string[] = [];
    for (const t of tokens) {
      if (t.type === "ident") {
        const root = t.val.split(".")[0]!;
        if (parentLocalNames.has(root) && !(smPrefix && t.val.startsWith(smPrefix))) {
          out.push(parentPrefix + t.val);
        } else {
          out.push(t.val);
        }
      } else {
        out.push(t.val);
      }
    }
    res = out.join(" ");
  }
  return res;
}

/**
 * Compiles a parsed SysML v2 CST tree directly into a `DAEBuilder` arena.
 */
export class SysML2CstFlattener {
  private arena: DAEBuilder;
  private portDefs = new Map<string, PortMeta>();
  private compDefs = new Map<string, SysmlCstNode>();
  private stateDefs = new Map<string, SysmlCstNode>();
  private activePorts = new Map<string, ActivePortInstance>();
  private connections: { p1: string; p2: string }[] = [];
  private parameters: string[] = [];
  private states: string[] = [];
  private derivatives: string[] = [];
  private overrides: Record<string, number>;
  private rootCompName: string;
  private sourceText?: string | undefined;
  private rootNode?: SysmlCstNode | undefined;
  private queryDb?: QueryDB | undefined;
  private workspaceIndex?: WorkspaceIndex | LanguageWorkspaceIndex | undefined;

  /**
   * @param options - Arena instance, parameter overrides, and target root component configuration.
   */
  constructor(options: CstFlattenerOptions = {}) {
    this.arena = options.arena ?? new DAEBuilder();
    this.overrides = options.overrides ?? {};
    this.rootCompName = options.rootComponentName ?? "";
    this.sourceText = options.sourceText;
    this.queryDb = options.queryDb;
    this.workspaceIndex = options.workspaceIndex;
    if (!this.queryDb && this.workspaceIndex) {
      const idx = this.workspaceIndex as {
        getIndex?: (opts: { eager: boolean }) => { toQueryDB?: () => QueryDB | undefined };
      };
      if (typeof idx.getIndex === "function") {
        const unified = idx.getIndex({ eager: true });
        if (typeof unified.toQueryDB === "function") {
          this.queryDb = unified.toQueryDB();
        }
      }
    }
  }

  /**
   * Main entry point to flatten a parsed SysML v2 root CST node into the DAE arena.
   *
   * @param rootNode - Root CST node returned by the SysML v2 WASM GLR parser.
   * @returns Lowered DAE arena and variable/equation summary metadata.
   */
  public flatten(rootNode: SysmlCstNode): LoweredSysml2CstResult {
    this.rootNode = rootNode;
    const initialEqCount = this.arena.eqCount;

    // 0. Extract experiment configs from CST leaves if present
    const rawRootLeaves = collectCstLeaves(rootNode);
    const rootLeaves =
      rawRootLeaves.length > 0 ? rawRootLeaves : collectCstLeaves(parseSysmlSource(this.sourceText || ""));
    const seenCfg = new Set<"start" | "stop" | "interval" | "tol">();
    for (let i = 0; i < rootLeaves.length; i++) {
      const key = rootLeaves[i]!.text;
      let cfgKind: "start" | "stop" | "interval" | "tol" | undefined;
      if (key === "startTime") cfgKind = "start";
      else if (key === "stopTime") cfgKind = "stop";
      else if (key === "interval" || key === "step") cfgKind = "interval";
      else if (key === "tolerance") cfgKind = "tol";
      if (!cfgKind || seenCfg.has(cfgKind)) continue;

      let j = i + 1;
      if (rootLeaves[j]?.text === ":") {
        j++;
        while (
          j < rootLeaves.length &&
          rootLeaves[j]!.text !== "=" &&
          rootLeaves[j]!.text !== ";" &&
          rootLeaves[j]!.text !== "{" &&
          rootLeaves[j]!.text !== "}"
        ) {
          j++;
        }
      }
      if (rootLeaves[j]?.text === "=") {
        const parsedNum = parseSignedNumberFromLeaves(rootLeaves, j + 1);
        if (parsedNum) {
          seenCfg.add(cfgKind);
          if (cfgKind === "start") this.arena.experiment.startTime = parsedNum.value;
          else if (cfgKind === "stop") this.arena.experiment.stopTime = parsedNum.value;
          else if (cfgKind === "interval") this.arena.experiment.interval = parsedNum.value;
          else this.arena.experiment.tolerance = parsedNum.value;
        }
      }
    }

    // 1. Ingest port definitions
    this.collectPortDefinitions(rootNode);

    // 2. Ingest all part/constraint/state definitions
    this.collectComponentDefinitions(rootNode);
    this.collectStateDefinitions(rootNode);

    // 3. Determine root component
    if (!this.rootCompName) {
      this.rootCompName = this.determineRootComponent(rootNode);
    }

    const rootDefNode = this.compDefs.get(this.rootCompName) ?? this.stateDefs.get(this.rootCompName);
    if (rootDefNode) {
      this.elaborateComponent(rootDefNode, "", this.overrides);
    } else {
      this.elaborateComponent(rootNode, "", this.overrides);
    }

    // 4. Resolve global connection topology and Kirchhoff port conservation
    this.processGlobalConnections();

    return {
      arena: this.arena,
      rootName: this.rootCompName,
      parameters: this.parameters,
      states: this.states,
      derivatives: this.derivatives,
      eqCount: this.arena.eqCount - initialEqCount,
    };
  }

  /**
   * Scans the CST for `PortDefinition` nodes and classifies their attributes into
   * potential (across) and explicit `flow` (through) variables.
   */
  private collectPortDefinitions(rootNode: SysmlCstNode | null | undefined): void {
    const portDefNodes = findCstDescendants(rootNode, "PortDefinition");
    for (const pNode of portDefNodes) {
      const nameNode = findFirstDescendant(pNode, "Name") || findFirstDescendant(pNode, "ID");
      const name = nameNode?.text?.trim();
      if (!name) continue;
      this.portDefs.set(name, extractPortMetaFromNode(name, pNode));
    }

    if (this.queryDb) {
      const allEntries = Array.from(this.queryDb.allEntries());
      const portEntries = allEntries.filter(
        (e) => e.ruleName === "PortDefinition" || (e.metadata && e.metadata["defKind"] === "port"),
      );
      for (const pe of portEntries) {
        if (!this.portDefs.has(pe.name)) {
          const cstNode = this.queryDb.cstNode(pe.id) as SysmlCstNode | null;
          if (cstNode) {
            this.portDefs.set(pe.name, extractPortMetaFromNode(pe.name, cstNode));
          }
        }
      }
    }
  }

  /**
   * Indexes all `PartDefinition` and `ConstraintDefinition` CST nodes by declared name.
   */
  private collectComponentDefinitions(rootNode: SysmlCstNode | null | undefined): void {
    const partDefNodes = findCstDescendants(rootNode, "PartDefinition");
    const constraintDefNodes = findCstDescendants(rootNode, "ConstraintDefinition");

    for (const node of [...partDefNodes, ...constraintDefNodes]) {
      const nameNode = findFirstDescendant(node, "Name") || findFirstDescendant(node, "ID");
      const name = nameNode?.text?.trim();
      if (name) {
        this.compDefs.set(name, node);
      }
    }

    if (this.queryDb) {
      const allEntries = Array.from(this.queryDb.allEntries());
      const compEntries = allEntries.filter(
        (e) =>
          e.ruleName === "PartDefinition" ||
          e.ruleName === "ConstraintDefinition" ||
          (e.metadata && (e.metadata["defKind"] === "part" || e.metadata["defKind"] === "constraint")),
      );
      for (const ce of compEntries) {
        if (!this.compDefs.has(ce.name)) {
          const cstNode = this.queryDb.cstNode(ce.id) as SysmlCstNode | null;
          if (cstNode) {
            this.compDefs.set(ce.name, cstNode);
          }
        }
      }
    }
  }

  /**
   * Indexes all `StateDefinition` CST nodes by declared name.
   */
  private collectStateDefinitions(rootNode: SysmlCstNode | null | undefined): void {
    const stateDefNodes = findCstDescendants(rootNode, "StateDefinition");
    for (const node of stateDefNodes) {
      const nameNode = findFirstDescendant(node, "Name") || findFirstDescendant(node, "ID");
      const name = nameNode?.text?.trim();
      if (name) {
        this.stateDefs.set(name, node);
      }
    }

    if (this.queryDb) {
      const allEntries = Array.from(this.queryDb.allEntries());
      const stateEntries = allEntries.filter(
        (e) => e.ruleName === "StateDefinition" || (e.metadata && e.metadata["defKind"] === "state"),
      );
      for (const se of stateEntries) {
        if (!this.stateDefs.has(se.name)) {
          const cstNode = this.queryDb.cstNode(se.id) as SysmlCstNode | null;
          if (cstNode) {
            this.stateDefs.set(se.name, cstNode);
          }
        }
      }
    }
  }

  private resolveStateDefNode(name: string): SysmlCstNode | undefined {
    const clean = name.includes("::") ? name.split("::").pop()!.trim() : name.trim();
    let def = this.stateDefs.get(clean) ?? this.stateDefs.get(name);
    if (!def && this.queryDb) {
      const matches = this.queryDb.byName(clean);
      const match = matches.find(
        (m) => m.ruleName === "StateDefinition" || (m.metadata && m.metadata["defKind"] === "state"),
      );
      if (match) {
        const node = this.queryDb.cstNode(match.id) as SysmlCstNode | null;
        if (node) {
          this.stateDefs.set(clean, node);
          def = node;
        }
      }
    }
    return def;
  }

  /**
   * Heuristically selects the top-level system definition by finding a component that is
   * neither instantiated as a child `PartUsage` nor specialized as a superclass (`:>`).
   */
  private determineRootComponent(rootNode?: SysmlCstNode | null): string {
    if (this.compDefs.size === 0) {
      if (this.stateDefs.size > 0) {
        return Array.from(this.stateDefs.keys())[0]!;
      }
      const nameNode = findFirstDescendant(rootNode, "Name") || findFirstDescendant(rootNode, "ID");
      return nameNode?.text?.trim() || "SysmlModel";
    }
    if (this.compDefs.size === 1) return Array.from(this.compDefs.keys())[0]!;

    // Find component not instantiated as subpart in others
    const instantiatedTypes = new Set<string>();
    const superclasses = new Set<string>();

    for (const compNode of this.compDefs.values()) {
      const partUsages = findCstDescendants(compNode, "PartUsage");
      for (const pu of partUsages) {
        const typeNode = findFirstDescendant(pu, "FeatureTyping") || findFirstDescendant(pu, "OwnedFeatureTyping");
        const typeName = stripLeadingChars(typeNode?.text, ": \t\r\n");
        if (typeName) instantiatedTypes.add(typeName);
      }

      const subclassificationNodes = findCstDescendants(compNode, "OwnedSubclassification");
      for (const sc of subclassificationNodes) {
        const superName = stripLeadingChars(sc.text, ":> \t\r\n");
        if (superName) superclasses.add(superName);
      }
    }

    // Prefer components that are neither subparts nor superclasses
    for (const name of this.compDefs.keys()) {
      if (!instantiatedTypes.has(name) && !superclasses.has(name)) {
        return name;
      }
    }

    for (const name of this.compDefs.keys()) {
      if (!instantiatedTypes.has(name)) {
        return name;
      }
    }

    return Array.from(this.compDefs.keys())[0]!;
  }

  private extractComponentFullText(sourceText: string, compName: string): string | null {
    const leaves = collectCstLeaves(parseSysmlSource(sourceText));
    for (let i = 0; i < leaves.length; i++) {
      const kw = leaves[i]!.text;
      if (kw !== "part" && kw !== "constraint" && kw !== "model" && kw !== "package" && kw !== "state") continue;
      let j = i + 1;
      if (leaves[j]?.text === "def") j++;
      if (leaves[j]?.text !== compName) continue;
      let k = j + 1;
      while (k < leaves.length && leaves[k]!.text !== "{" && leaves[k]!.text !== ";") {
        k++;
      }
      if (leaves[k]?.text === "{") {
        const closeIdx = findMatchingBraceLeaf(leaves, k);
        return sourceText.slice(leaves[i]!.start, leaves[closeIdx]!.end);
      }
    }
    return null;
  }

  private getCompText(compNode: SysmlCstNode): string {
    const compNameNode = findFirstDescendant(compNode, "Name") || findFirstDescendant(compNode, "ID");
    const compName = compNameNode?.text?.trim() || compNode.name;
    if (compName && this.sourceText) {
      const full = this.extractComponentFullText(this.sourceText, compName);
      if (full && full.length > (compNode.text?.length || 0)) {
        return full;
      }
    }
    return compNode.text || "";
  }

  /**
   * Collects local attribute names that are solved for in non-der algebraic equations,
   * `when` assignments, `bind`/`flow` usages, or state machine actions/equations.
   */
  private collectSolvedVariableNames(compNode: SysmlCstNode): Set<string> {
    const solved = new Set<string>();

    const checkEqSides = (lhsRaw: string, rhsRaw: string) => {
      const lhs = lhsRaw.trim();
      const rhs = rhsRaw.trim();
      if (!lhs || !rhs) return;
      if (lhs.includes("der(") || rhs.includes("der(")) return;
      if (isSysmlIdentLeaf(lhs) && !SYSML_CONFIG_KEYS.has(lhs.toLowerCase())) {
        solved.add(lhs);
      }
      if (isSysmlIdentLeaf(rhs) && !SYSML_CONFIG_KEYS.has(rhs.toLowerCase())) {
        solved.add(rhs);
      }
    };

    // 1. ConstraintUsage / AssertConstraintUsage equations
    const constraintNodes = [
      ...findCstDescendants(compNode, "AssertConstraintUsage"),
      ...findCstDescendants(compNode, "ConstraintUsage"),
      ...findCstDescendants(compNode, "ResultExpressionMember"),
    ];
    for (const cn of constraintNodes) {
      if (this.isDescendantOfPartUsage(cn, compNode)) continue;
      if (this.isDescendantOfActionOrCalc(cn, compNode)) continue;
      for (const eqNode of findCstDescendants(cn, "EqualityExpression")) {
        if ((eqNode.childCount ?? 0) >= 3) {
          const l = (eqNode.child ? eqNode.child(0) : eqNode.children?.[0])?.text || "";
          const r = (eqNode.child ? eqNode.child(2) : eqNode.children?.[2])?.text || "";
          checkEqSides(l, r);
        }
      }
    }

    // 2. Bare algebraic equations and `when` assignments
    const compText = this.getCompText(compNode);
    const leaves = collectCstLeaves(parseSysmlSource(compText));
    for (let i = 0; i < leaves.length; i++) {
      const tok = leaves[i]!.text;
      if (tok === "when") {
        const openIdx = leaves.findIndex((lf, idx) => idx > i && lf.text === "{");
        if (openIdx !== -1) {
          const closeIdx = findMatchingBraceLeaf(leaves, openIdx);
          for (let k = openIdx + 1; k < closeIdx; k++) {
            if (leaves[k]!.text === ":=" || leaves[k]!.text === "=") {
              const targetTok = leaves[k - 1]?.text;
              if (isSysmlIdentLeaf(targetTok)) solved.add(targetTok);
            }
          }
          i = closeIdx;
        }
        continue;
      }
      if ((tok === "==" || tok === "=") && i > 0 && i + 1 < leaves.length) {
        const prev = leaves[i - 1]!.text;
        const next = leaves[i + 1]!.text;
        if (prev === ":" || prev === "<" || prev === ">" || prev === "!" || next === "=" || next === ">") continue;
        // Scan back to statement start
        let s = i - 1;
        while (s > 0 && leaves[s - 1]!.text !== ";" && leaves[s - 1]!.text !== "{" && leaves[s - 1]!.text !== "}") {
          s--;
        }
        let e = i + 1;
        while (e + 1 < leaves.length && leaves[e + 1]!.text !== ";" && leaves[e + 1]!.text !== "}") {
          e++;
        }
        const stmtStartTok = leaves[s]!.text;
        if (
          stmtStartTok === "attribute" ||
          stmtStartTok === "part" ||
          stmtStartTok === "port" ||
          stmtStartTok === "in" ||
          stmtStartTok === "out" ||
          stmtStartTok === "constant"
        ) {
          continue;
        }
        const lhsText = compText.slice(leaves[s]!.start, leaves[i - 1]!.end).trim();
        const rhsText = compText.slice(leaves[i + 1]!.start, leaves[e]!.end).trim();
        checkEqSides(lhsText, rhsText);
      }
    }

    // 3. BindingConnectorAsUsage & FlowUsage
    for (const bc of findCstDescendants(compNode, "BindingConnectorAsUsage")) {
      if (this.isDescendantOfPartUsage(bc, compNode)) continue;
      for (const em of findCstDescendants(bc, "ConnectorEndMember")) {
        const root = em.text.trim().split(".")[0]?.trim();
        if (root && isSysmlIdentLeaf(root)) solved.add(root);
      }
    }
    for (const fl of findCstDescendants(compNode, "FlowUsage")) {
      if (this.isDescendantOfPartUsage(fl, compNode)) continue;
      const ends = findCstDescendants(fl, "FlowEndMember");
      if (ends.length >= 2) {
        const tgtRoot = ends[1]!.text.trim().split(".")[0]?.trim();
        if (tgtRoot && isSysmlIdentLeaf(tgtRoot)) solved.add(tgtRoot);
      }
    }

    // 4. State machines (inline or exhibited)
    const collectSmSolved = (smRoot: SysmlCstNode) => {
      for (const act of [
        ...findCstDescendants(smRoot, "EntryActionMember"),
        ...findCstDescendants(smRoot, "DoActionMember"),
        ...findCstDescendants(smRoot, "ExitActionMember"),
        ...findCstDescendants(smRoot, "TransitionUsage"),
      ]) {
        const aLeaves = collectCstLeaves(act);
        for (let k = 0; k < aLeaves.length; k++) {
          if (aLeaves[k]!.text === "assign" && isSysmlIdentLeaf(aLeaves[k + 1]?.text)) {
            solved.add(aLeaves[k + 1]!.text);
          } else if (
            (aLeaves[k]!.text === ":=" || aLeaves[k]!.text === "==" || aLeaves[k]!.text === "=") &&
            k > 0 &&
            isSysmlIdentLeaf(aLeaves[k - 1]?.text)
          ) {
            const prevPrev = k >= 2 ? aLeaves[k - 2]?.text : undefined;
            if (prevPrev !== "if" && prevPrev !== "attribute") {
              solved.add(aLeaves[k - 1]!.text);
            }
          }
        }
      }
      for (const cn of [
        ...findCstDescendants(smRoot, "AssertConstraintUsage"),
        ...findCstDescendants(smRoot, "ConstraintUsage"),
      ]) {
        for (const eqNode of findCstDescendants(cn, "EqualityExpression")) {
          if ((eqNode.childCount ?? 0) >= 3) {
            const l = (eqNode.child ? eqNode.child(0) : eqNode.children?.[0])?.text || "";
            const r = (eqNode.child ? eqNode.child(2) : eqNode.children?.[2])?.text || "";
            checkEqSides(l, r);
          }
        }
      }
    };

    collectSmSolved(compNode);
    for (const ex of findCstDescendants(compNode, "ExhibitStateUsage")) {
      if (this.isDescendantOfPartUsage(ex, compNode)) continue;
      const typeNode =
        findFirstDescendant(ex, "FeatureTyping") ||
        findFirstDescendant(ex, "OwnedFeatureTyping") ||
        findFirstDescendant(ex, "OwnedReferenceSubsetting");
      const rawType = stripLeadingChars(typeNode?.text, ": \t\r\n");
      const stateDef = rawType ? this.resolveStateDefNode(rawType) : undefined;
      if (stateDef) collectSmSolved(stateDef);
    }

    return solved;
  }

  /**
   * Elaborates a component definition: attributes, ports, subparts, inheritance, equations, state machines.
   * Uses visitedDefs set to prevent unbounded recursion on circular inheritance cycles.
   */
  private elaborateComponent(
    compNode: SysmlCstNode,
    prefix: string,
    overrides: Record<string, number>,
    visitedDefs = new Set<string>(),
  ): void {
    const compNameNode = findFirstDescendant(compNode, "Name") || findFirstDescendant(compNode, "ID");
    const compName = compNameNode?.text?.trim() || "";
    const visitKey = `${prefix}::${compName}`;
    if (visitedDefs.has(visitKey)) return;
    visitedDefs.add(visitKey);

    const localNames = new Set<string>();

    // Collect all state variables referenced via der(x) in CST equations (zero-regex)
    const derStateNames = new Set<string>();
    const invNodes = findCstDescendants(compNode, "InvocationExpression");
    for (const inv of invNodes) {
      const fnNode = findFirstDescendant(inv, "ID") || inv.childForFieldName?.("instantiatedType");
      if (fnNode?.text?.trim() === "der" || inv.text?.trim().startsWith("der(")) {
        const argNode = findFirstDescendant(inv, "Argument") || findFirstDescendant(inv, "FeatureReferenceExpression");
        let argText = argNode?.text?.trim();
        if (!argText) {
          const invLeaves = collectCstLeaves(inv);
          if (invLeaves[0]?.text === "der" && invLeaves[1]?.text === "(" && isSysmlIdentLeaf(invLeaves[2]?.text)) {
            argText = invLeaves[2]!.text;
          }
        }
        if (argText) {
          const dotIdx = argText.indexOf(".");
          const baseName = dotIdx === -1 ? argText : argText.slice(0, dotIdx);
          derStateNames.add(baseName);
        }
      }
    }

    // Also scan exhibited state definitions for `der(x)`
    for (const ex of findCstDescendants(compNode, "ExhibitStateUsage")) {
      if (this.isDescendantOfPartUsage(ex, compNode)) continue;
      const typeNode =
        findFirstDescendant(ex, "FeatureTyping") ||
        findFirstDescendant(ex, "OwnedFeatureTyping") ||
        findFirstDescendant(ex, "OwnedReferenceSubsetting");
      const rawType = stripLeadingChars(typeNode?.text, ": \t\r\n");
      const stateDef = rawType ? this.resolveStateDefNode(rawType) : undefined;
      if (stateDef) {
        for (const lf of collectCstLeaves(stateDef)) {
          void lf;
        }
        const sdLeaves = collectCstLeaves(stateDef);
        for (let i = 0; i + 2 < sdLeaves.length; i++) {
          if (sdLeaves[i]!.text === "der" && sdLeaves[i + 1]!.text === "(" && isSysmlIdentLeaf(sdLeaves[i + 2]!.text)) {
            derStateNames.add(sdLeaves[i + 2]!.text);
          }
        }
      }
    }

    // Fallback: if naked differential equations der(x) == ... are located inside
    // a part def or error recovery node, extract base state names directly from CST leaves.
    const scanNode = prefix === "" && this.rootNode ? this.rootNode : compNode;
    const compLeaves = collectCstLeaves(scanNode);
    for (let i = 0; i + 2 < compLeaves.length; i++) {
      if (
        compLeaves[i]!.text === "der" &&
        compLeaves[i + 1]!.text === "(" &&
        isSysmlIdentLeaf(compLeaves[i + 2]!.text)
      ) {
        derStateNames.add(compLeaves[i + 2]!.text);
      }
    }

    const solvedAttrNames = this.collectSolvedVariableNames(compNode);

    // 1. Process Inheritance (:>)
    const subclassificationNodes = findCstChildren(compNode, "OwnedSubclassification");
    for (const sc of subclassificationNodes) {
      const superName = stripLeadingChars(sc.text, ":> \t\r\n");
      let superDefNode = this.compDefs.get(superName) ?? this.stateDefs.get(superName);
      if (!superDefNode && this.queryDb) {
        const matches = this.queryDb.byName(superName);
        const match = matches.find(
          (m) =>
            m.ruleName === "PartDefinition" ||
            m.ruleName === "ConstraintDefinition" ||
            m.ruleName === "StateDefinition" ||
            (m.metadata &&
              (m.metadata["defKind"] === "part" ||
                m.metadata["defKind"] === "constraint" ||
                m.metadata["defKind"] === "state")),
        );
        if (match) {
          const node = this.queryDb.cstNode(match.id) as SysmlCstNode | null;
          if (node) {
            this.compDefs.set(superName, node);
            superDefNode = node;
          }
        }
      }
      if (superDefNode && superDefNode !== compNode) {
        // Inherit members of superclass first with cycle guard
        this.elaborateComponent(superDefNode, prefix, overrides, visitedDefs);
      }
    }

    // 2. Process Ports
    const portUsages = findCstDescendants(compNode, "PortUsage");
    for (const pu of portUsages) {
      if (this.isDescendantOfPartUsage(pu, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(pu, compNode)) continue;

      const nameNode = findFirstDescendant(pu, "Name") || findFirstDescendant(pu, "ID");
      const portName = nameNode?.text?.trim();
      if (!portName) continue;

      localNames.add(portName);
      const portFullName = prefix + portName;

      const typeNode = findFirstDescendant(pu, "FeatureTyping") || findFirstDescendant(pu, "OwnedFeatureTyping");
      const rawType = stripLeadingChars(typeNode?.text, ": \t\r\n");
      const isConjugated = pu.text.includes("~") || rawType.startsWith("~");
      const cleanType = stripLeadingChars(rawType, "~ \t\r\n");

      let pDef = this.portDefs.get(cleanType);
      if (!pDef && this.queryDb && cleanType) {
        const matches = this.queryDb.byName(cleanType);
        const match = matches.find(
          (m) => m.ruleName === "PortDefinition" || (m.metadata && m.metadata["defKind"] === "port"),
        );
        if (match) {
          const pNode = this.queryDb.cstNode(match.id) as SysmlCstNode | null;
          if (pNode) {
            pDef = extractPortMetaFromNode(cleanType, pNode);
            this.portDefs.set(cleanType, pDef);
          }
        }
      }

      const potentialAttrs = pDef ? pDef.potentialAttrs : [];
      const flowAttrs = pDef ? pDef.flowAttrs : [];

      for (const pot of potentialAttrs) {
        const varName = `${portFullName}.${pot}`;
        if (this.arena.lookupVariable(varName) === -1) {
          this.arena.addVariable(varName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        }
      }
      for (const fl of flowAttrs) {
        const varName = `${portFullName}.${fl}`;
        if (this.arena.lookupVariable(varName) === -1) {
          this.arena.addVariable(varName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        }
      }

      // Only register a scalar port variable when explicitly directional (`in`/`out`) or scalar-typed (`Real`)
      // and the port definition has no structured potential/flow members.
      let hasScalarVar = false;
      if (potentialAttrs.length === 0 && flowAttrs.length === 0) {
        const portMods = getLeadingModifierKeywords(pu, portName);
        const isDirectional = portMods.has("in") || portMods.has("out");
        const leafType = cleanType.split("::").pop()?.trim() || "";
        const isScalarType = SCALAR_TYPE_NAMES.has(leafType);
        if (isDirectional || isScalarType) {
          const causality = portMods.has("in")
            ? Causality.Input
            : portMods.has("out")
              ? Causality.Output
              : Causality.Local;
          const vType =
            leafType === "Boolean" ? VarType.Boolean : leafType === "Integer" ? VarType.Integer : VarType.Real;
          if (this.arena.lookupVariable(portFullName) === -1) {
            this.arena.addVariable(portFullName, vType, Variability.Continuous, causality, 0.0);
          }
          hasScalarVar = true;
        }
      }

      this.activePorts.set(portFullName, {
        fullName: portFullName,
        portType: cleanType,
        isConjugated,
        potentialAttrs,
        flowAttrs,
        hasScalarVar,
      });
    }

    // 3. Process Attributes (pass 1: declarations & literals, pass 2: symbolic expression bindings)
    const deferredSymbolicBindings: {
      fullName: string;
      varIdx: number;
      exprNode?: SysmlCstNode | undefined;
      exprText?: string | undefined;
      isParam: boolean;
      isStateOrInit: boolean;
    }[] = [];

    const attrUsages = findCstDescendants(compNode, "AttributeUsage");
    for (const au of attrUsages) {
      if (this.isDescendantOfPartUsage(au, compNode)) continue;
      if (this.isDescendantOfActionOrCalc(au, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(au, compNode)) continue;

      const nameNode = findFirstDescendant(au, "Name") || findFirstDescendant(au, "ID");
      const attrName = nameNode?.text?.trim();
      if (!attrName) continue;

      localNames.add(attrName);
      const fullName = prefix + attrName;

      const mods = getLeadingModifierKeywords(au, attrName);
      const isConstant = mods.has("constant");
      const isInput = mods.has("in");
      const isOutput = mods.has("out");
      const causality = isInput ? Causality.Input : isOutput ? Causality.Output : Causality.Local;

      // Determine declared type & declaration-level unit `[unit]` (if any)
      const typeNode = findFirstDescendant(au, "FeatureTyping") || findFirstDescendant(au, "OwnedFeatureTyping");
      const rawTypeName = stripLeadingChars(typeNode?.text, ": \t\r\n").split("::").pop()?.trim() || "";
      let varType = VarType.Real;
      if (rawTypeName === "Boolean" || rawTypeName === "Bool") varType = VarType.Boolean;
      else if (rawTypeName === "Integer" || rawTypeName === "Int") varType = VarType.Integer;

      let declUnitScale: number | null = null;
      const multNode = findFirstDescendant(au, "OwnedMultiplicity") || findFirstDescendant(au, "MultiplicityRange");
      if (multNode) {
        const inner = multNode.text.trim();
        const stripped = inner.startsWith("[") && inner.endsWith("]") ? inner.slice(1, -1).trim() : inner;
        declUnitScale = computeUnitSiScaleFactor(stripped);
      }

      const valNode = findFirstDescendant(au, "FeatureValue") || findFirstDescendant(au, "OwnedExpression");
      const isInitialAssign = Boolean(valNode?.text?.trimStart().startsWith(":="));
      const isState = derStateNames.has(attrName);
      const isSolvedInEq = solvedAttrNames.has(attrName);

      let parsedAttrVal: ParsedAttrValueInfo | null = null;
      if (valNode) {
        const exprNode =
          valNode.type === "FeatureValue"
            ? (valNode.childForFieldName?.("ownedRelatedElement") ??
              findFirstDescendant(valNode, "OwnedExpression") ??
              valNode)
            : valNode;
        const rawText = stripLeadingChars(valNode.text, "=: \t\r\n");

        if (rawText === "true" || rawText === "false") {
          parsedAttrVal = {
            kind: "literal",
            boolValue: rawText === "true",
            numericValue: rawText === "true" ? 1 : 0,
            varType: VarType.Boolean,
          };
          varType = VarType.Boolean;
        } else {
          const litUnit = tryEvalNumericLiteralWithUnit(exprNode, declUnitScale);
          if (litUnit !== null) {
            parsedAttrVal = {
              kind: "literal",
              numericValue: litUnit.value,
              varType,
            };
          } else if (rawText.length > 0) {
            parsedAttrVal = {
              kind: "expr",
              exprNode,
              exprText: rawText,
              varType,
            };
          }
        }
      }

      let defaultVal = parsedAttrVal?.numericValue ?? 0.0;
      if (overrides[attrName] !== undefined) {
        defaultVal = overrides[attrName]!;
      }

      const hasLiteralDefault = parsedAttrVal?.kind === "literal" || overrides[attrName] !== undefined;
      const isSymbolicExpr = parsedAttrVal?.kind === "expr" && overrides[attrName] === undefined;
      const isParam =
        !isState &&
        !isInitialAssign &&
        !isSolvedInEq &&
        (isConstant || isInput || (hasLiteralDefault && !isSymbolicExpr));
      const variability = isConstant ? Variability.Constant : isParam ? Variability.Parameter : Variability.Continuous;

      if (isParam) {
        this.parameters.push(fullName);
      } else {
        this.states.push(fullName);
      }

      const existingIdx = this.arena.lookupVariable(fullName);
      const varIdx =
        existingIdx !== -1
          ? existingIdx
          : this.arena.addVariable(fullName, varType, variability, causality, defaultVal);

      if (isState) {
        const startExpr = this.arena.addRealLiteral(defaultVal);
        this.arena.setVarAttrExpr(varIdx, VarAttrKind.Start, startExpr);
        const fixedExpr = this.arena.addBoolLiteral(true);
        this.arena.setVarAttrExpr(varIdx, VarAttrKind.Fixed, fixedExpr);
        this.arena.setVarFixed(varIdx, true);
        this.derivatives.push(`der(${fullName})`);
      }

      if (isSymbolicExpr && parsedAttrVal) {
        deferredSymbolicBindings.push({
          fullName,
          varIdx,
          exprNode: parsedAttrVal.exprNode,
          exprText: parsedAttrVal.exprText,
          isParam,
          isStateOrInit: isState || isInitialAssign,
        });
      }
    }

    // Fallback attribute scanning for flattened/recovered CST nodes
    if (attrUsages.length === 0) {
      const localBody = this.getCompText(compNode);
      const leaves = collectCstLeaves(parseSysmlSource(localBody));
      for (let i = 0; i < leaves.length; i++) {
        const tok = leaves[i]!.text;
        // Skip braced subpart `part name : Type { ... }`
        if (
          tok === "part" &&
          isSysmlIdentLeaf(leaves[i + 1]?.text) &&
          leaves[i + 2]?.text === ":" &&
          isSysmlIdentLeaf(leaves[i + 3]?.text) &&
          leaves[i + 4]?.text === "{"
        ) {
          i = findMatchingBraceLeaf(leaves, i + 4);
          continue;
        }
        // Skip braced `(action | calc | state) [def] name { ... }`
        if (tok === "action" || tok === "calc" || tok === "state") {
          let k = i + 1;
          if (leaves[k]?.text === "def") k++;
          if (isSysmlIdentLeaf(leaves[k]?.text) && leaves[k + 1]?.text === "{") {
            i = findMatchingBraceLeaf(leaves, k + 1);
            continue;
          }
        }
        if (tok !== "attribute") continue;

        const dirTok = i > 0 ? leaves[i - 1]!.text : undefined;
        const isConstant = dirTok === "constant";
        const isInput = dirTok === "in";
        const isOutput = dirTok === "out";
        let j = i + 1;
        if (leaves[j]?.text === "item") j++;
        const attrName = leaves[j]?.text;
        if (!isSysmlIdentLeaf(attrName)) continue;
        j++;

        let declUnitScale: number | null = null;
        if (leaves[j]?.text === ":") {
          j++;
          while (
            j < leaves.length &&
            leaves[j]!.text !== "=" &&
            leaves[j]!.text !== ":=" &&
            leaves[j]!.text !== ";" &&
            leaves[j]!.text !== "{" &&
            leaves[j]!.text !== "}"
          ) {
            if (leaves[j]!.text === "[") {
              const closeBr = leaves.findIndex((lf, idx) => idx > j && lf.text === "]");
              if (closeBr > j + 1) {
                const uTxt = localBody.slice(leaves[j + 1]!.start, leaves[closeBr - 1]!.end).trim();
                declUnitScale = computeUnitSiScaleFactor(uTxt);
                j = closeBr + 1;
                continue;
              }
            }
            j++;
          }
        }

        let rawVal: string | undefined;
        let isInitialAssign = false;
        if (leaves[j]?.text === "=" || leaves[j]?.text === ":=") {
          isInitialAssign = leaves[j]!.text === ":=";
          const valStartIdx = j + 1;
          let valEndIdx = valStartIdx;
          while (valEndIdx < leaves.length && leaves[valEndIdx]!.text !== ";" && leaves[valEndIdx]!.text !== "}") {
            valEndIdx++;
          }
          if (valEndIdx > valStartIdx) {
            rawVal = localBody.slice(leaves[valStartIdx]!.start, leaves[valEndIdx - 1]!.end).trim();
          }
          i = valEndIdx;
        } else {
          i = j - 1;
        }

        if (localNames.has(attrName)) continue;
        localNames.add(attrName);
        const fullName = prefix + attrName;

        let defaultVal = 0.0;
        let hasLitVal = false;
        let isSymbolicExpr = false;
        if (rawVal !== undefined) {
          const valLeaves = collectCstLeaves(parseSysmlSource(rawVal));
          const brIdx = valLeaves.findIndex((lf) => lf.text === "[");
          if (brIdx > 0 && valLeaves[valLeaves.length - 1]?.text === "]") {
            const numParsed = parseSignedNumberFromLeaves(valLeaves, 0);
            if (numParsed && numParsed.nextIdx === brIdx) {
              const uStr = valLeaves
                .slice(brIdx + 1, valLeaves.length - 1)
                .map((lf) => lf.text)
                .join("");
              const scale = computeUnitSiScaleFactor(uStr) ?? declUnitScale ?? 1;
              defaultVal = numParsed.value * scale;
              hasLitVal = true;
            } else {
              isSymbolicExpr = true;
            }
          } else {
            const numParsed = parseSignedNumberFromLeaves(valLeaves, 0);
            if (numParsed && numParsed.nextIdx === valLeaves.length) {
              defaultVal = numParsed.value * (declUnitScale ?? 1);
              hasLitVal = true;
            } else if (rawVal === "true" || rawVal === "false") {
              defaultVal = rawVal === "true" ? 1 : 0;
              hasLitVal = true;
            } else {
              isSymbolicExpr = true;
            }
          }
        }
        if (overrides[attrName] !== undefined) {
          defaultVal = overrides[attrName]!;
          hasLitVal = true;
          isSymbolicExpr = false;
        }

        const causality = isInput ? Causality.Input : isOutput ? Causality.Output : Causality.Local;
        const isState = derStateNames.has(attrName);
        const isSolvedInEq = solvedAttrNames.has(attrName);
        const isParam =
          !isState && !isInitialAssign && !isSolvedInEq && (isConstant || isInput || (hasLitVal && !isSymbolicExpr));
        const variability = isConstant
          ? Variability.Constant
          : isParam
            ? Variability.Parameter
            : Variability.Continuous;

        if (isParam) {
          this.parameters.push(fullName);
        } else {
          this.states.push(fullName);
        }

        const existingIdx = this.arena.lookupVariable(fullName);
        const varIdx =
          existingIdx !== -1
            ? existingIdx
            : this.arena.addVariable(fullName, VarType.Real, variability, causality, defaultVal);

        if (isState) {
          const startExpr = this.arena.addRealLiteral(defaultVal);
          this.arena.setVarAttrExpr(varIdx, VarAttrKind.Start, startExpr);
          const fixedExpr = this.arena.addBoolLiteral(true);
          this.arena.setVarAttrExpr(varIdx, VarAttrKind.Fixed, fixedExpr);
          this.arena.setVarFixed(varIdx, true);
          this.derivatives.push(`der(${fullName})`);
        }

        if (isSymbolicExpr && rawVal) {
          deferredSymbolicBindings.push({
            fullName,
            varIdx,
            exprText: rawVal,
            isParam,
            isStateOrInit: isState || isInitialAssign,
          });
        }
      }
    }

    // 4. Process Subparts & Multiplicities (before lowering symbolic bindings so subpart refs are in localNames)
    const partUsages = findCstDescendants(compNode, "PartUsage");
    for (const pu of partUsages) {
      if (this.isDescendantOfPartUsage(pu, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(pu, compNode)) continue;

      const nameNode = findFirstDescendant(pu, "Name") || findFirstDescendant(pu, "ID");
      const partName = nameNode?.text?.trim();
      if (!partName) continue;

      localNames.add(partName);

      const typeNode = findFirstDescendant(pu, "FeatureTyping") || findFirstDescendant(pu, "OwnedFeatureTyping");
      const subTypeName = stripLeadingChars(typeNode?.text, ": \t\r\n");

      // Extract multiplicity: e.g. [4], [1..4], [0..4]
      let multiplicity = 1;
      const multNode = findFirstDescendant(pu, "OwnedMultiplicity") || findFirstDescendant(pu, "MultiplicityRange");
      if (multNode) {
        const multLeaves = collectCstLeaves(multNode);
        const openBr = multLeaves.findIndex((lf) => lf.text === "[");
        if (openBr !== -1) {
          let lastDigits: string | undefined;
          for (let m = openBr + 1; m < multLeaves.length && multLeaves[m]!.text !== "]"; m++) {
            if (isDigitsOnly(multLeaves[m]!.text)) lastDigits = multLeaves[m]!.text;
          }
          if (lastDigits !== undefined) {
            multiplicity = parseInt(lastDigits, 10);
          }
        }
      }

      // Extract subpart overrides from child AttributeUsage CST nodes and redefinitions
      const subOverrides: Record<string, number> = {};
      const subAttrUsages = findCstDescendants(pu, "AttributeUsage");
      for (const sau of subAttrUsages) {
        if (this.isDescendantOfPartUsage(sau, pu)) continue;
        const sauNameNode = findFirstDescendant(sau, "Name") || findFirstDescendant(sau, "ID");
        const sauName = sauNameNode?.text?.trim();
        if (!sauName) continue;
        const valNode = findFirstDescendant(sau, "FeatureValue") || findFirstDescendant(sau, "OwnedExpression");
        if (valNode) {
          const lit = tryEvalNumericLiteralWithUnit(valNode, null);
          if (lit !== null) {
            subOverrides[sauName] = lit.value;
          }
        }
      }
      const puLeaves = collectCstLeaves(pu);
      for (let i = 0; i < puLeaves.length; i++) {
        const tok = puLeaves[i]!.text;
        let nameIdx = -1;
        if (tok === "attribute" || tok === "redefines" || tok === ":>>") {
          nameIdx = i + 1;
        } else if (tok === ":" && puLeaves[i + 1]?.text === ">>") {
          nameIdx = i + 2;
        } else if (tok === ":" && puLeaves[i + 1]?.text === ">" && puLeaves[i + 2]?.text === ">") {
          nameIdx = i + 3;
        }
        if (nameIdx === -1) continue;
        const attrKey = puLeaves[nameIdx]?.text;
        if (!isSysmlIdentLeaf(attrKey)) continue;
        let j = nameIdx + 1;
        if (puLeaves[j]?.text === ":") {
          j++;
          while (
            j < puLeaves.length &&
            puLeaves[j]!.text !== "=" &&
            puLeaves[j]!.text !== ";" &&
            puLeaves[j]!.text !== "{" &&
            puLeaves[j]!.text !== "}"
          ) {
            j++;
          }
        }
        if (puLeaves[j]?.text === "=" && subOverrides[attrKey] === undefined) {
          const parsedNum = parseSignedNumberFromLeaves(puLeaves, j + 1);
          if (parsedNum) {
            let scale = 1;
            if (puLeaves[parsedNum.nextIdx]?.text === "[") {
              const closeBr = puLeaves.findIndex((lf, idx) => idx > parsedNum.nextIdx && lf.text === "]");
              if (closeBr > parsedNum.nextIdx + 1) {
                const uStr = puLeaves
                  .slice(parsedNum.nextIdx + 1, closeBr)
                  .map((lf) => lf.text)
                  .join("");
                scale = computeUnitSiScaleFactor(uStr) ?? 1;
              }
            }
            subOverrides[attrKey] = parsedNum.value * scale;
          }
        }
      }

      let subCompDef = this.compDefs.get(subTypeName);
      if (!subCompDef && this.queryDb) {
        const matches = this.queryDb.byName(subTypeName);
        const match = matches.find(
          (m) =>
            m.ruleName === "PartDefinition" ||
            m.ruleName === "ConstraintDefinition" ||
            (m.metadata && (m.metadata["defKind"] === "part" || m.metadata["defKind"] === "constraint")),
        );
        if (match) {
          const node = this.queryDb.cstNode(match.id) as SysmlCstNode | null;
          if (node) {
            this.compDefs.set(subTypeName, node);
            subCompDef = node;
          }
        }
      }

      if (subCompDef) {
        if (multiplicity > 1) {
          for (let i = 1; i <= multiplicity; i++) {
            const subPrefix = `${prefix}${partName}[${i}].`;
            this.elaborateComponent(subCompDef, subPrefix, subOverrides, new Set<string>());
          }
        } else {
          const subPrefix = `${prefix}${partName}.`;
          this.elaborateComponent(subCompDef, subPrefix, subOverrides, new Set<string>());
        }
      }
    }

    // Emit deferred symbolic attribute bindings now that all localNames are registered
    for (const sb of deferredSymbolicBindings) {
      const rhsExprId = sb.exprNode
        ? lowerCstExpression(sb.exprNode, this.arena, prefix, localNames)
        : lowerSysmlExpr(prefixSysmlExpression(sb.exprText ?? "0", prefix, localNames), this.arena);

      if (sb.isParam) {
        this.arena.setVarExpression(sb.varIdx, rhsExprId);
      } else if (sb.isStateOrInit) {
        this.arena.setVarAttrExpr(sb.varIdx, VarAttrKind.Start, rhsExprId);
        const fixedExpr = this.arena.addBoolLiteral(true);
        this.arena.setVarAttrExpr(sb.varIdx, VarAttrKind.Fixed, fixedExpr);
        this.arena.setVarFixed(sb.varIdx, true);
      } else {
        const lhsExprId = this.arena.addName(this.arena.interner.intern(sb.fullName));
        this.arena.addEquation(EqKind.Simple, lhsExprId, rhsExprId);
      }
    }

    // 5. Process Equations & Assert Constraints
    this.elaborateEquations(compNode, prefix, localNames);

    // 5b. Process When Clauses
    this.elaborateWhenClauses(compNode, prefix, localNames);

    // 5c. Process State Machines (`state def`, `exhibit state`, nested `state` + `transition`)
    this.elaborateStateMachines(compNode, prefix, localNames, derStateNames);

    // 6. Collect Connections, Bindings, and Flows
    this.elaborateConnections(compNode, prefix, localNames);
  }

  private getNodeSpan(node: SysmlCstNode): [number, number] {
    const start = node.startOffset ?? node.startIndex ?? node._startOffset ?? 0;
    const len = node._cachedLen ?? (node.endOffset !== undefined ? node.endOffset - start : 0);
    const end = node.endOffset ?? node.endIndex ?? start + (node._cachedPad ?? 0) + len;
    return [start, end];
  }

  private isSameCstNode(a: SysmlCstNode, b: SysmlCstNode): boolean {
    if (a === b) return true;
    if (a.ptr && b.ptr && a.ptr === b.ptr) return true;
    const [aS, aE] = this.getNodeSpan(a);
    const [bS, bE] = this.getNodeSpan(b);
    return a.type === b.type && aS === bS && aE === bE && aE > aS;
  }

  private isDescendantOfAnyType(node: SysmlCstNode, currentComp: SysmlCstNode, types: ReadonlySet<string>): boolean {
    let p = node.parent;
    while (p && !this.isSameCstNode(p, currentComp)) {
      if (types.has(p.type)) return true;
      p = p.parent;
    }
    const [nStart, nEnd] = this.getNodeSpan(node);
    if (nEnd > nStart) {
      for (const t of types) {
        const candidates = findCstDescendants(currentComp, t);
        for (const cand of candidates) {
          if (this.isSameCstNode(cand, node) || this.isSameCstNode(cand, currentComp)) continue;
          const [cStart, cEnd] = this.getNodeSpan(cand);
          const isStrictDescendant = (nStart > cStart && nEnd <= cEnd) || (nStart >= cStart && nEnd < cEnd);
          if (isStrictDescendant) return true;
        }
      }
    }
    return false;
  }

  private isDescendantOfPartUsage(node: SysmlCstNode, currentComp: SysmlCstNode): boolean {
    return this.isDescendantOfAnyType(node, currentComp, new Set(["PartUsage"]));
  }

  private isDescendantOfActionOrCalc(node: SysmlCstNode, currentComp: SysmlCstNode): boolean {
    return this.isDescendantOfAnyType(
      node,
      currentComp,
      new Set(["ActionDefinition", "ActionUsage", "CalculationDefinition", "CalculationUsage"]),
    );
  }

  private isDescendantOfStateOrTransition(node: SysmlCstNode, currentComp: SysmlCstNode): boolean {
    return this.isDescendantOfAnyType(
      node,
      currentComp,
      new Set([
        "StateDefinition",
        "StateUsage",
        "ExhibitStateUsage",
        "TransitionUsage",
        "EntryActionMember",
        "DoActionMember",
        "ExitActionMember",
      ]),
    );
  }

  private isDescendantOfError(node: SysmlCstNode, currentComp: SysmlCstNode): boolean {
    const nodeHasError = (n: SysmlCstNode) =>
      n.type === "ERROR" || (typeof n.hasError === "function" ? n.hasError() : Boolean(n.hasError));
    if (nodeHasError(node)) return true;
    let p = node.parent;
    while (p && p !== currentComp) {
      if (nodeHasError(p)) return true;
      p = p.parent;
    }
    return false;
  }

  private isDescendantOf(node: SysmlCstNode, ancestor: SysmlCstNode): boolean {
    let p = node.parent;
    while (p) {
      if (p === ancestor) return true;
      p = p.parent;
    }
    return false;
  }

  /**
   * Lowers `AssertConstraintUsage`, `ConstraintUsage`, `ResultExpressionMember`, and bare equations
   * within `compNode` into simple equations (`lhs == rhs`) inside `this.arena`.
   */
  private elaborateEquations(compNode: SysmlCstNode, prefix: string, localNames: Set<string>): void {
    const initialEqCount = this.arena.eqCount;

    // 1. Process official SysML v2 AssertConstraintUsage and ConstraintUsage
    const assertUsages = [
      ...findCstDescendants(compNode, "AssertConstraintUsage"),
      ...findCstDescendants(compNode, "ConstraintUsage"),
    ];
    for (const au of assertUsages) {
      if (this.isDescendantOfPartUsage(au, compNode)) continue;
      if (this.isDescendantOfActionOrCalc(au, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(au, compNode)) continue;

      const eqNodes = findCstDescendants(au, "EqualityExpression");
      if (eqNodes.length > 0) {
        for (const eqNode of eqNodes) {
          if ((eqNode.childCount ?? 0) >= 3) {
            const lhsNode = eqNode.child ? eqNode.child(0) : eqNode.children?.[0];
            const rhsNode = eqNode.child ? eqNode.child(2) : eqNode.children?.[2];

            const lhsId = lowerCstExpression(lhsNode, this.arena, prefix, localNames);
            const rhsId = lowerCstExpression(rhsNode, this.arena, prefix, localNames);
            this.arena.addEquation(EqKind.Simple, lhsId, rhsId);
          }
        }
      } else {
        const resultExpr =
          findFirstDescendant(au, "ResultExpressionMember") || findFirstDescendant(au, "OwnedExpression");
        if (resultExpr) {
          const exprId = lowerCstExpression(resultExpr, this.arena, prefix, localNames);
          const trueId = this.arena.addBoolLiteral(true);
          this.arena.addEquation(EqKind.Simple, exprId, trueId);
        }
      }
    }

    // 2. Direct ResultExpressionMember in ConstraintDefinition
    const directResultExprs = findCstDescendants(compNode, "ResultExpressionMember");
    for (const re of directResultExprs) {
      if (this.isDescendantOfPartUsage(re, compNode)) continue;
      if (this.isDescendantOfActionOrCalc(re, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(re, compNode)) continue;
      if (this.isDescendantOfError(re, compNode)) continue;
      const trimmedText = trimTrailingSemicolon(re.text);
      if (!trimmedText || trimmedText === ";") continue;
      if (assertUsages.some((au) => this.isDescendantOf(re, au) || (au.text && re.text && au.text.includes(re.text))))
        continue;

      const eqNode = findFirstDescendant(re, "EqualityExpression");
      if (eqNode && (eqNode.childCount ?? 0) >= 3) {
        const lhsNode = eqNode.child ? eqNode.child(0) : eqNode.children?.[0];
        const rhsNode = eqNode.child ? eqNode.child(2) : eqNode.children?.[2];

        const lhsId = lowerCstExpression(lhsNode, this.arena, prefix, localNames);
        const rhsId = lowerCstExpression(rhsNode, this.arena, prefix, localNames);
        this.arena.addEquation(EqKind.Simple, lhsId, rhsId);
      } else if (trimmedText.includes("==")) {
        const dblEqIdx = trimmedText.indexOf("==");
        const lhs = trimmedText.slice(0, dblEqIdx).trim();
        const rhs = trimmedText.slice(dblEqIdx + 2).trim();
        const lhsId = lowerSysmlExpr(prefixSysmlExpression(lhs, prefix, localNames), this.arena);
        const rhsId = lowerSysmlExpr(prefixSysmlExpression(rhs, prefix, localNames), this.arena);
        this.arena.addEquation(EqKind.Simple, lhsId, rhsId);
      } else {
        const exprId = lowerCstExpression(re, this.arena, prefix, localNames);
        const trueId = this.arena.addBoolLiteral(true);
        this.arena.addEquation(EqKind.Simple, exprId, trueId);
      }
    }

    // 3. Fallback / Bare Equations (e.g. in Resistor or physical definitions without assert constraint wrapper)
    const emittedFromCst = this.arena.eqCount - initialEqCount;
    const compText = this.getCompText(compNode);
    const leaves = collectCstLeaves(parseSysmlSource(compText));

    // Partition leaves into top-level `;` statements while skipping braced subparts, `when`, `action`/`calc`, and `state`/`exhibit`/`transition` blocks
    const stmts: CstLeaf[][] = [];
    let curStmt: CstLeaf[] = [];
    for (let i = 0; i < leaves.length; i++) {
      const lf = leaves[i]!;
      const tok = lf.text;
      // Skip braced subpart `part name : Type { ... }`
      if (
        tok === "part" &&
        isSysmlIdentLeaf(leaves[i + 1]?.text) &&
        leaves[i + 2]?.text === ":" &&
        isSysmlIdentLeaf(leaves[i + 3]?.text) &&
        leaves[i + 4]?.text === "{"
      ) {
        curStmt = [];
        i = findMatchingBraceLeaf(leaves, i + 4);
        continue;
      }
      // Skip `when ... { ... }` blocks
      if (tok === "when") {
        let openIdx = -1;
        for (let k = i + 1; k < leaves.length; k++) {
          if (leaves[k]!.text === "{") {
            openIdx = k;
            break;
          }
        }
        if (openIdx !== -1) {
          curStmt = [];
          i = findMatchingBraceLeaf(leaves, openIdx);
          continue;
        }
      }
      // Skip braced `(action | calc) [def] name { ... }` blocks
      if (tok === "action" || tok === "calc") {
        let j = i + 1;
        if (leaves[j]?.text === "def") j++;
        if (isSysmlIdentLeaf(leaves[j]?.text) && leaves[j + 1]?.text === "{") {
          curStmt = [];
          i = findMatchingBraceLeaf(leaves, j + 1);
          continue;
        }
      }
      // Skip `state ... { ... }` / `exhibit ... { ... }` / `transition ... { ... }` blocks when inside PartDefinition
      if (
        (tok === "state" ||
          tok === "exhibit" ||
          tok === "transition" ||
          tok === "entry" ||
          tok === "do" ||
          tok === "exit") &&
        compNode.type !== "StateDefinition"
      ) {
        let k = i + 1;
        while (k < leaves.length && leaves[k]!.text !== "{" && leaves[k]!.text !== ";") k++;
        if (leaves[k]?.text === "{") {
          curStmt = [];
          i = findMatchingBraceLeaf(leaves, k);
          continue;
        }
        if (leaves[k]?.text === ";") {
          curStmt = [];
          i = k;
          continue;
        }
      }
      if (tok === ";") {
        if (curStmt.length > 0) {
          stmts.push(curStmt);
          curStmt = [];
        }
        continue;
      }
      curStmt.push(lf);
    }
    if (curStmt.length > 0) {
      stmts.push(curStmt);
    }

    for (const rawStmtLeaves of stmts) {
      let start = 0;
      while (
        start < rawStmtLeaves.length &&
        (rawStmtLeaves[start]!.text === "{" || rawStmtLeaves[start]!.text === "}")
      ) {
        start++;
      }
      if (start >= rawStmtLeaves.length) continue;
      const stmtLeaves = rawStmtLeaves.slice(start);
      const stmt = compText.slice(stmtLeaves[0]!.start, stmtLeaves[stmtLeaves.length - 1]!.end).trim();
      if (!stmt) continue;

      const k0 = stmtLeaves[0]!.text;
      const k1 = stmtLeaves[1]?.text;
      if (SYSML_DECL_KEYWORDS.has(k0) || (SYSML_VIS_DIR_KEYWORDS.has(k0) && k1 && SYSML_DECL_KEYWORDS.has(k1))) {
        continue;
      }
      if (SYSML_CONFIG_KEYS.has(k0.toLowerCase()) && k1 === "=") {
        continue;
      }
      if (k0 === "connect") {
        continue;
      }

      let eqLeafIdx = stmtLeaves.findIndex((lf) => lf.text === "==");
      if (eqLeafIdx === -1) {
        eqLeafIdx = stmtLeaves.findIndex((lf, idx) => {
          if (lf.text !== "=") return false;
          const prev = stmtLeaves[idx - 1]?.text;
          const next = stmtLeaves[idx + 1]?.text;
          return prev !== ":" && prev !== "<" && prev !== ">" && prev !== "!" && next !== "=" && next !== ">";
        });
      }

      if (eqLeafIdx > 0 && eqLeafIdx < stmtLeaves.length - 1) {
        let lhsStart = 0;
        if (stmtLeaves[0]!.text === "assert" && stmtLeaves[1]?.text === "constraint") {
          lhsStart = 2;
        }
        while (lhsStart < eqLeafIdx && stmtLeaves[lhsStart]!.text === "{") {
          lhsStart++;
        }
        let rhsEnd = stmtLeaves.length - 1;
        while (rhsEnd > eqLeafIdx && stmtLeaves[rhsEnd]!.text === "}") {
          rhsEnd--;
        }

        const lhsText =
          lhsStart < eqLeafIdx
            ? compText.slice(stmtLeaves[lhsStart]!.start, stmtLeaves[eqLeafIdx - 1]!.end).trim()
            : "";
        const rhsText =
          rhsEnd > eqLeafIdx ? compText.slice(stmtLeaves[eqLeafIdx + 1]!.start, stmtLeaves[rhsEnd]!.end).trim() : "";

        if (
          lhsText &&
          rhsText &&
          !lhsText.includes("{") &&
          !lhsText.includes("}") &&
          !rhsText.includes("{") &&
          !rhsText.includes("}")
        ) {
          if (emittedFromCst > 0 && assertUsages.length > 0) {
            const normTarget = `${lhsText}==${rhsText}`.replace(/\s+/g, "");
            const isDupAssert = assertUsages.some((au) => {
              if (au.text.replace(/\s+/g, "").includes(normTarget)) return true;
              const eqNodes = findCstDescendants(au, "EqualityExpression");
              return eqNodes.some((eq) => {
                const eqText = trimTrailingSemicolon(eq.text);
                return (
                  stmt === eqText || `${lhsText} == ${rhsText}` === eqText || eqText.replace(/\s+/g, "") === normTarget
                );
              });
            });
            if (isDupAssert) {
              continue;
            }
          }
          if (emittedFromCst > 0 && directResultExprs.length > 0) {
            const isDup = directResultExprs.some((re) => {
              if (this.isDescendantOfError(re, compNode)) return false;
              const reText = trimTrailingSemicolon(re.text);
              return stmt === reText || `${lhsText} == ${rhsText}` === reText;
            });
            if (isDup) {
              continue;
            }
          }

          const prefixedLhs = prefixSysmlExpression(lhsText, prefix, localNames);
          const prefixedRhs = prefixSysmlExpression(rhsText, prefix, localNames);
          const lhsExprId = lowerSysmlExpr(prefixedLhs, this.arena);
          const rhsExprId = lowerSysmlExpr(prefixedRhs, this.arena);
          this.arena.addEquation(EqKind.Simple, lhsExprId, rhsExprId);
        }
      }
    }
  }

  /**
   * Lowers hybrid continuous-discrete `when` event blocks directly into `DAEBuilder` when equations.
   */
  private elaborateWhenClauses(compNode: SysmlCstNode, prefix: string, localNames: Set<string>): void {
    const compText = this.getCompText(compNode);
    const leaves = collectCstLeaves(parseSysmlSource(compText));
    for (let i = 0; i < leaves.length; i++) {
      if (leaves[i]!.text !== "when") continue;
      let openBraceIdx = -1;
      for (let k = i + 1; k < leaves.length; k++) {
        if (leaves[k]!.text === "{") {
          openBraceIdx = k;
          break;
        }
      }
      if (openBraceIdx === -1) break;
      const closeBraceIdx = findMatchingBraceLeaf(leaves, openBraceIdx);
      const condLeaves = leaves.slice(i + 1, openBraceIdx);
      let condStr =
        condLeaves.length > 0
          ? compText.slice(condLeaves[0]!.start, condLeaves[condLeaves.length - 1]!.end).trim()
          : "";
      if (condStr.startsWith("(") && condStr.endsWith(")")) {
        condStr = condStr.slice(1, -1).trim();
      }

      const prefixedCond = prefixSysmlExpression(condStr, prefix, localNames);
      const condExprId = lowerSysmlExpr(prefixedCond, this.arena);
      const whenIdx = this.arena.addWhenEquation(condExprId);

      const bodyLeaves = leaves.slice(openBraceIdx + 1, closeBraceIdx);
      let stmtStart = 0;
      for (let b = 0; b < bodyLeaves.length; b++) {
        if (bodyLeaves[b]!.text !== ";") continue;
        let sIdx = stmtStart;
        if (bodyLeaves[sIdx]?.text === "assign") sIdx++;
        const targetChain = readDottedChainFromLeaves(bodyLeaves, sIdx);
        const assignOp = targetChain ? bodyLeaves[targetChain.nextIdx]?.text : undefined;
        if (targetChain && (assignOp === ":=" || assignOp === "=") && targetChain.nextIdx + 1 < b) {
          const rhsStart = bodyLeaves[targetChain.nextIdx + 1]!.start;
          const rhsEnd = bodyLeaves[b - 1]!.end;
          const rawTarget = targetChain.text;
          const rawExpr = compText.slice(rhsStart, rhsEnd).trim();
          if (rawTarget && rawExpr) {
            const target = prefixSysmlExpression(rawTarget, prefix, localNames);
            const expr = prefixSysmlExpression(rawExpr, prefix, localNames);

            const targetNameId = this.arena.interner.intern(target);
            const targetExprId = this.arena.addName(targetNameId);
            const rhsExprId = lowerSysmlExpr(expr, this.arena);
            this.arena.addWhenBodyEquation(whenIdx, EqKind.Simple, targetExprId, rhsExprId);

            if (!this.states.includes(target) && !this.parameters.includes(target)) {
              this.states.push(target);
            }
          }
        }
        stmtStart = b + 1;
      }

      i = closeBraceIdx;
    }
  }

  /**
   * Lowers exhibited or nested SysML v2 state machines (`state def`, `state`, `exhibit state`,
   * `transition`, `entry`/`do`/`exit`) into discrete mode variables, `when` + `reinit` transitions,
   * and state-gated `ExprKind.IfElse` equations so `simulateSysml2()` can simulate hybrid state machines.
   */
  private elaborateStateMachines(
    compNode: SysmlCstNode,
    prefix: string,
    localNames: Set<string>,
    derStateNames: Set<string>,
  ): void {
    // 1. Exhibited state machines (`exhibit state sm : StateDef;` / `exhibit StateDef;` / inline `exhibit state sm { ... }`)
    const exhibits = findCstDescendants(compNode, "ExhibitStateUsage").filter(
      (ex) => !this.isDescendantOfPartUsage(ex, compNode) && !this.isDescendantOfStateOrTransition(ex, compNode),
    );
    const handledNodes = new Set<SysmlCstNode>();

    for (const ex of exhibits) {
      handledNodes.add(ex);
      const nameNode = findFirstDescendant(ex, "Name") || findFirstDescendant(ex, "ID");
      const typeNode = findFirstDescendant(ex, "FeatureTyping") || findFirstDescendant(ex, "OwnedFeatureTyping");
      const refSubNode = findFirstDescendant(ex, "OwnedReferenceSubsetting");

      let smInstName = "";
      let stateDefName = "";
      if (typeNode) {
        smInstName = nameNode?.text?.trim() || "";
        stateDefName = stripLeadingChars(typeNode.text, ": \t\r\n");
      } else if (refSubNode) {
        stateDefName = refSubNode.text?.trim() || "";
      } else {
        smInstName = nameNode?.text?.trim() || "";
      }

      const smDef = stateDefName ? this.resolveStateDefNode(stateDefName) : undefined;
      const smPrefix = smInstName
        ? `${prefix}${smInstName}.`
        : exhibits.length > 1 && stateDefName
          ? `${prefix}${stateDefName.split("::").pop()!.trim()}.`
          : prefix;

      if (smDef) {
        this.elaborateSingleStateMachine(smDef, smPrefix, prefix, localNames, derStateNames);
      } else {
        this.elaborateSingleStateMachine(ex, smPrefix, prefix, localNames, derStateNames);
      }
    }

    // 2. If compNode itself is a StateDefinition, elaborate it directly
    if (compNode.type === "StateDefinition") {
      this.elaborateSingleStateMachine(compNode, prefix, prefix, localNames, derStateNames);
      return;
    }

    // 3. Direct StateUsage children inside compNode
    const directStates = findCstDescendants(compNode, "StateUsage").filter(
      (su) =>
        !this.isDescendantOfPartUsage(su, compNode) &&
        !this.isDescendantOfStateOrTransition(su, compNode) &&
        !handledNodes.has(su),
    );

    if (directStates.length === 0) return;

    const directTransitions = findCstDescendants(compNode, "TransitionUsage").filter(
      (tr) => !this.isDescendantOfPartUsage(tr, compNode) && !this.isDescendantOfStateOrTransition(tr, compNode),
    );

    if (directStates.length === 1 && directTransitions.length === 0) {
      // Single composite state container (e.g. `state controller { state off; state on; transition ... }`)
      const onlyState = directStates[0]!;
      const sName = (findFirstDescendant(onlyState, "Name") || findFirstDescendant(onlyState, "ID"))?.text?.trim();
      const smPrefix = sName ? `${prefix}${sName}.` : prefix;
      this.elaborateSingleStateMachine(onlyState, smPrefix, prefix, localNames, derStateNames);
    } else {
      // Multiple sibling states directly inside PartDefinition
      this.elaborateSingleStateMachine(compNode, prefix, prefix, localNames, derStateNames);
    }
  }

  private extractActionAssignments(actionContainer: SysmlCstNode): StateActionAssignment[] {
    const out: StateActionAssignment[] = [];
    const text = actionContainer.text || "";
    const leaves = collectCstLeaves(parseSysmlSource(text));
    const openIdx = leaves.findIndex((lf) => lf.text === "{");
    const closeIdx = openIdx !== -1 ? findMatchingBraceLeaf(leaves, openIdx) : leaves.length - 1;
    const scanStart = openIdx !== -1 ? openIdx + 1 : 0;
    const scanEnd = openIdx !== -1 ? closeIdx : leaves.length;

    let stmtStart = scanStart;
    for (let i = scanStart; i <= scanEnd; i++) {
      const isEnd = i === scanEnd || leaves[i]!.text === ";";
      if (!isEnd) continue;
      if (i > stmtStart) {
        let s = stmtStart;
        if (leaves[s]?.text === "assign") s++;
        const targetChain = readDottedChainFromLeaves(leaves, s);
        const op = targetChain ? leaves[targetChain.nextIdx]?.text : undefined;
        if (targetChain && (op === ":=" || op === "=" || op === "==") && targetChain.nextIdx + 1 < i) {
          const rhsText = text.slice(leaves[targetChain.nextIdx + 1]!.start, leaves[i - 1]!.end).trim();
          if (targetChain.text && rhsText) {
            out.push({ target: targetChain.text, exprText: rhsText });
          }
        }
      }
      stmtStart = i + 1;
    }
    return out;
  }

  private extractStateDoEquations(stateNode: SysmlCstNode): StateDoEquation[] {
    const eqs: StateDoEquation[] = [];

    // 1. DoActionMember blocks (`do action { assign x := expr; }` / `do { x == expr; }`)
    const doMembers = findCstDescendants(stateNode, "DoActionMember").filter(
      (dm) => !this.isDescendantOfStateOrTransition(dm, stateNode),
    );
    for (const dm of doMembers) {
      for (const a of this.extractActionAssignments(dm)) {
        eqs.push({ lhsText: a.target, rhsText: a.exprText });
      }
    }

    // 2. AssertConstraintUsage / ConstraintUsage directly inside the state
    const cUsages = [
      ...findCstDescendants(stateNode, "AssertConstraintUsage"),
      ...findCstDescendants(stateNode, "ConstraintUsage"),
    ].filter((cu) => !this.isDescendantOfStateOrTransition(cu, stateNode));

    for (const cu of cUsages) {
      for (const eqNode of findCstDescendants(cu, "EqualityExpression")) {
        if ((eqNode.childCount ?? 0) >= 3) {
          const l = (eqNode.child ? eqNode.child(0) : eqNode.children?.[0])?.text?.trim() || "";
          const r = (eqNode.child ? eqNode.child(2) : eqNode.children?.[2])?.text?.trim() || "";
          if (l && r) eqs.push({ lhsText: l, rhsText: r });
        }
      }
    }

    // 3. Bare `lhs == rhs;` or `lhs = rhs;` directly inside the state body (outside entry/do/exit/transition/nested state)
    const rawText = stateNode.text || "";
    const leaves = collectCstLeaves(parseSysmlSource(rawText));
    const openIdx = leaves.findIndex((lf) => lf.text === "{");
    const closeIdx = openIdx !== -1 ? findMatchingBraceLeaf(leaves, openIdx) : -1;
    if (openIdx !== -1 && closeIdx > openIdx) {
      let curStmt: CstLeaf[] = [];
      for (let i = openIdx + 1; i < closeIdx; i++) {
        const tok = leaves[i]!.text;
        if (
          tok === "entry" ||
          tok === "do" ||
          tok === "exit" ||
          tok === "transition" ||
          tok === "state" ||
          tok === "exhibit" ||
          tok === "assert" ||
          tok === "constraint"
        ) {
          let k = i + 1;
          while (k < closeIdx && leaves[k]!.text !== "{" && leaves[k]!.text !== ";") k++;
          if (leaves[k]?.text === "{") {
            i = findMatchingBraceLeaf(leaves, k);
          } else {
            i = k;
          }
          curStmt = [];
          continue;
        }
        if (tok === ";") {
          if (curStmt.length >= 3) {
            const eqIdx = curStmt.findIndex((lf) => lf.text === "==" || lf.text === "=" || lf.text === ":=");
            if (eqIdx > 0 && eqIdx < curStmt.length - 1) {
              const l = rawText.slice(curStmt[0]!.start, curStmt[eqIdx - 1]!.end).trim();
              const r = rawText.slice(curStmt[eqIdx + 1]!.start, curStmt[curStmt.length - 1]!.end).trim();
              if (l && r && !eqs.some((e) => e.lhsText === l && e.rhsText === r)) {
                eqs.push({ lhsText: l, rhsText: r });
              }
            }
          }
          curStmt = [];
          continue;
        }
        curStmt.push(leaves[i]!);
      }
    }

    return eqs;
  }

  private extractTransitionInfo(
    trNode: SysmlCstNode,
    siblingStateNames: ReadonlySet<string>,
    implicitSource?: string,
  ): ParsedTransitionInfo | null {
    const rawText = trNode.text || "";
    const allLeaves = collectCstLeaves(parseSysmlSource(rawText));

    // Split header (before `{` or `;`) vs body (`{ ... }`)
    const headerLeaves: CstLeaf[] = [];
    let bodyOpenIdx = -1;
    let delimDepth = 0;
    for (let i = 0; i < allLeaves.length; i++) {
      const lf = allLeaves[i]!;
      if (lf.text === "(" || lf.text === "[") delimDepth++;
      else if (lf.text === ")" || lf.text === "]") delimDepth = Math.max(0, delimDepth - 1);
      else if (delimDepth === 0 && (lf.text === "{" || lf.text === ";")) {
        if (lf.text === "{") bodyOpenIdx = i;
        break;
      }
      headerLeaves.push(lf);
    }

    const TRANS_KW = new Set(["accept", "if", "do", "then", "via"]);
    let source = "";
    let triggerText: string | undefined;
    let guardText: string | undefined;
    let target = "";
    const effectAssignments: StateActionAssignment[] = [];

    let idx = 0;
    if (
      headerLeaves[idx]?.text === "public" ||
      headerLeaves[idx]?.text === "private" ||
      headerLeaves[idx]?.text === "protected"
    ) {
      idx++;
    }
    if (headerLeaves[idx]?.text === "transition" || headerLeaves[idx]?.text === "succession") {
      idx++;
      if (headerLeaves[idx]?.text === "first") {
        const src = readDottedChainFromLeaves(headerLeaves, idx + 1);
        if (src) {
          source = src.text;
          idx = src.nextIdx;
        }
      } else if (idx < headerLeaves.length && !TRANS_KW.has(headerLeaves[idx]!.text)) {
        const c1 = readDottedChainFromLeaves(headerLeaves, idx);
        if (c1) {
          const afterC1 = headerLeaves[c1.nextIdx]?.text;
          if (afterC1 === "first") {
            const src = readDottedChainFromLeaves(headerLeaves, c1.nextIdx + 1);
            if (src) {
              source = src.text;
              idx = src.nextIdx;
            } else {
              idx = c1.nextIdx + 1;
            }
          } else if (afterC1 && TRANS_KW.has(afterC1)) {
            const rootSeg = c1.text.split(".")[0]!;
            if (siblingStateNames.has(c1.text) || siblingStateNames.has(rootSeg) || !implicitSource) {
              source = c1.text;
            } else {
              source = implicitSource;
            }
            idx = c1.nextIdx;
          }
        }
      }
    }

    let depth = 0;
    for (let i = idx; i < headerLeaves.length; i++) {
      const tok = headerLeaves[i]!.text;
      if (tok === "(" || tok === "[") {
        depth++;
        continue;
      }
      if (tok === ")" || tok === "]") {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth > 0) continue;

      if (tok === "accept" && triggerText === undefined) {
        let endIdx = headerLeaves.length;
        let innerDepth = 0;
        for (let j = i + 1; j < headerLeaves.length; j++) {
          const jt = headerLeaves[j]!.text;
          if (jt === "(" || jt === "[") innerDepth++;
          else if (jt === ")" || jt === "]") innerDepth = Math.max(0, innerDepth - 1);
          else if (innerDepth === 0 && (jt === "if" || jt === "do" || jt === "then")) {
            endIdx = j;
            break;
          }
        }
        if (endIdx > i + 1) {
          triggerText = rawText.slice(headerLeaves[i + 1]!.start, headerLeaves[endIdx - 1]!.end).trim();
        }
      } else if (tok === "if" && guardText === undefined) {
        let endIdx = headerLeaves.length;
        let innerDepth = 0;
        for (let j = i + 1; j < headerLeaves.length; j++) {
          const jt = headerLeaves[j]!.text;
          if (jt === "(" || jt === "[") innerDepth++;
          else if (jt === ")" || jt === "]") innerDepth = Math.max(0, innerDepth - 1);
          else if (innerDepth === 0 && (jt === "do" || jt === "then")) {
            endIdx = j;
            break;
          }
        }
        if (endIdx > i + 1) {
          guardText = rawText.slice(headerLeaves[i + 1]!.start, headerLeaves[endIdx - 1]!.end).trim();
        }
      } else if (tok === "then" && !target) {
        const tgt = readDottedChainFromLeaves(headerLeaves, i + 1);
        if (tgt) target = tgt.text;
      }
    }

    if (!source && implicitSource) source = implicitSource;
    if (!source || !target) return null;

    // Extract any `do` effect or body `{ assign ... }`
    const effectNodes = findCstDescendants(trNode, "StateActionUsage");
    for (const eff of effectNodes) {
      effectAssignments.push(...this.extractActionAssignments(eff));
    }
    if (effectNodes.length === 0 && bodyOpenIdx !== -1) {
      const bodyCloseIdx = findMatchingBraceLeaf(allLeaves, bodyOpenIdx);
      const bodySlice = rawText.slice(allLeaves[bodyOpenIdx]!.start, allLeaves[bodyCloseIdx]!.end);
      effectAssignments.push(...this.extractActionAssignments({ type: "Block", text: bodySlice }));
    }

    const normFrom = source.includes(".") ? source.split(".").pop()!.trim() : source.trim();
    const normTo = target.includes(".") ? target.split(".").pop()!.trim() : target.trim();

    return {
      fromState: normFrom,
      toState: normTo,
      guardText,
      triggerText,
      effectAssignments,
    };
  }

  private elaborateSingleStateMachine(
    machineNode: SysmlCstNode,
    smPrefix: string,
    parentPrefix: string,
    parentLocalNames: Set<string>,
    derStateNames: Set<string>,
  ): void {
    const substates = [
      ...findCstDescendants(machineNode, "StateUsage"),
      ...findCstDescendants(machineNode, "ExhibitStateUsage"),
    ].filter(
      (s) =>
        !this.isSameCstNode(s, machineNode) &&
        !this.isDescendantOfPartUsage(s, machineNode) &&
        !this.isDescendantOfStateOrTransition(s, machineNode),
    );

    if (substates.length === 0) return;

    const stateIndexMap = new Map<string, number>();
    const stateNodesByName = new Map<string, SysmlCstNode>();
    for (const sn of substates) {
      const sName = (findFirstDescendant(sn, "Name") || findFirstDescendant(sn, "ID"))?.text?.trim();
      if (!sName || stateIndexMap.has(sName)) continue;
      stateIndexMap.set(sName, stateIndexMap.size);
      stateNodesByName.set(sName, sn);
    }
    if (stateIndexMap.size === 0) return;

    const smLocalNames = new Set<string>();
    // Register any attributes owned directly by a StateDefinition (when distinct from parent PartDefinition)
    if (machineNode.type === "StateDefinition") {
      const smAttrs = findCstDescendants(machineNode, "AttributeUsage").filter(
        (au) =>
          !this.isDescendantOfStateOrTransition(au, machineNode) && !this.isDescendantOfPartUsage(au, machineNode),
      );
      for (const au of smAttrs) {
        const aName = (findFirstDescendant(au, "Name") || findFirstDescendant(au, "ID"))?.text?.trim();
        if (!aName || parentLocalNames.has(aName)) continue;
        smLocalNames.add(aName);
        const fullName = `${smPrefix}${aName}`;
        if (this.arena.lookupVariable(fullName) === -1) {
          const valNode = findFirstDescendant(au, "FeatureValue") || findFirstDescendant(au, "OwnedExpression");
          const lit = valNode ? tryEvalNumericLiteralWithUnit(valNode, null) : null;
          this.arena.addVariable(fullName, VarType.Real, Variability.Discrete, Causality.Local, lit?.value ?? 0.0);
          this.states.push(fullName);
        }
      }
    }

    // Determine initial state from `entry; then <target>;`
    let initialStateName = Array.from(stateIndexMap.keys())[0]!;
    const entryMembers = findCstDescendants(machineNode, "EntryActionMember").filter(
      (em) => !this.isDescendantOfStateOrTransition(em, machineNode),
    );
    for (const em of entryMembers) {
      const tgt = findFirstDescendant(em, "ConnectorEndMember") || findFirstDescendant(em, "ConnectorEnd");
      const tgtName = tgt?.text?.trim();
      if (tgtName && stateIndexMap.has(tgtName)) {
        initialStateName = tgtName;
        break;
      }
      // Leaf fallback for `entry; then <state>;`
      const emLeaves = collectCstLeaves(em);
      const thenIdx = emLeaves.findIndex((lf) => lf.text === "then");
      if (thenIdx !== -1 && emLeaves[thenIdx + 1] && stateIndexMap.has(emLeaves[thenIdx + 1]!.text)) {
        initialStateName = emLeaves[thenIdx + 1]!.text;
        break;
      }
    }
    const initialIdx = stateIndexMap.get(initialStateName) ?? 0;

    // Register discrete mode variable `<prefix>state`
    const modeVarName = `${smPrefix}state`;
    if (this.arena.lookupVariable(modeVarName) === -1) {
      this.arena.addVariable(modeVarName, VarType.Integer, Variability.Discrete, Causality.Local, initialIdx);
    } else {
      this.arena.setVarStartValue(this.arena.lookupVariable(modeVarName), initialIdx);
    }
    if (!this.states.includes(modeVarName)) {
      this.states.push(modeVarName);
    }
    const modeNameId = this.arena.interner.intern(modeVarName);

    // Collect entry/exit/do per substate
    const entryByState = new Map<string, StateActionAssignment[]>();
    const exitByState = new Map<string, StateActionAssignment[]>();
    const doEqsByLhs = new Map<string, { stateIdx: number; rhsText: string }[]>();

    for (const [sName, sIdx] of stateIndexMap) {
      const sNode = stateNodesByName.get(sName)!;
      const entries: StateActionAssignment[] = [];
      for (const em of findCstDescendants(sNode, "EntryActionMember")) {
        if (this.isDescendantOfStateOrTransition(em, sNode)) continue;
        entries.push(...this.extractActionAssignments(em));
      }
      entryByState.set(sName, entries);

      // Apply initial state's literal entry assignments as start values
      if (sName === initialStateName) {
        for (const ea of entries) {
          const targetFull = prefixWithScopes(ea.target, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
          const vIdx = this.arena.lookupVariable(targetFull);
          const num = Number(ea.exprText);
          if (vIdx >= 0 && Number.isFinite(num) && ea.exprText !== "") {
            this.arena.setVarStartValue(vIdx, num);
          }
        }
      }

      const exits: StateActionAssignment[] = [];
      for (const xm of findCstDescendants(sNode, "ExitActionMember")) {
        if (this.isDescendantOfStateOrTransition(xm, sNode)) continue;
        exits.push(...this.extractActionAssignments(xm));
      }
      exitByState.set(sName, exits);

      for (const eq of this.extractStateDoEquations(sNode)) {
        const lhsPref = prefixWithScopes(eq.lhsText, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
        const rhsPref = prefixWithScopes(eq.rhsText, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
        let list = doEqsByLhs.get(lhsPref);
        if (!list) {
          list = [];
          doEqsByLhs.set(lhsPref, list);
        }
        list.push({ stateIdx: sIdx, rhsText: rhsPref });
      }
    }

    // Emit multiplexed continuous/algebraic equations gated by active state (`ExprKind.IfElse`)
    for (const [lhsPref, branches] of doEqsByLhs) {
      if (branches.length === 0) continue;
      // Ensure scalar target variable exists if not der(...)
      if (!lhsPref.startsWith("der(") && isSysmlIdentLeaf(lhsPref) && this.arena.lookupVariable(lhsPref) === -1) {
        this.arena.addVariable(lhsPref, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
        this.states.push(lhsPref);
      }

      const lhsExprId = lowerSysmlExpr(lhsPref, this.arena);

      // Build fallback `else` branch: last defined branch if all states are covered, else start value
      let accExprId: number;
      let limit = branches.length;
      if (branches.length >= stateIndexMap.size) {
        accExprId = lowerSysmlExpr(branches[branches.length - 1]!.rhsText, this.arena);
        limit = branches.length - 1;
      } else {
        const vIdx = this.arena.lookupVariable(lhsPref);
        const fallbackVal = vIdx >= 0 ? this.arena.getVarStartValue(vIdx) : 0.0;
        accExprId = this.arena.addRealLiteral(fallbackVal);
      }

      for (let b = limit - 1; b >= 0; b--) {
        const br = branches[b]!;
        const condExpr = this.arena.addBinaryExpr(
          BinOp.Eq,
          this.arena.addName(modeNameId),
          this.arena.addIntLiteral(br.stateIdx),
        );
        const thenExpr = lowerSysmlExpr(br.rhsText, this.arena);
        accExprId = this.arena.addIfElseExpr(condExpr, thenExpr, accExprId);
      }

      this.arena.addEquation(EqKind.Simple, lhsExprId, accExprId);
    }

    // Collect and lower TransitionUsages into `when <guard> and pre(state) == <fromIdx> then reinit(state, <toIdx>)`
    const siblingNames = new Set(stateIndexMap.keys());
    const transitions: ParsedTransitionInfo[] = [];

    for (const tr of findCstDescendants(machineNode, "TransitionUsage")) {
      if (this.isDescendantOfPartUsage(tr, machineNode)) continue;
      if (this.isDescendantOfStateOrTransition(tr, machineNode)) continue;
      const info = this.extractTransitionInfo(tr, siblingNames);
      if (info) transitions.push(info);
    }

    // Source-less outgoing transitions nested directly inside a leaf state
    for (const [sName, sNode] of stateNodesByName) {
      const hasNestedStates = findCstDescendants(sNode, "StateUsage").some((c) => !this.isSameCstNode(c, sNode));
      if (hasNestedStates) continue;
      for (const tr of findCstDescendants(sNode, "TransitionUsage")) {
        if (this.isDescendantOfStateOrTransition(tr, sNode)) continue;
        const info = this.extractTransitionInfo(tr, siblingNames, sName);
        if (info) transitions.push(info);
      }
    }

    for (const tr of transitions) {
      const fromIdx = stateIndexMap.get(tr.fromState);
      const toIdx = stateIndexMap.get(tr.toState);
      if (fromIdx === undefined || toIdx === undefined) continue;

      let guardExprId: number;
      if (tr.guardText) {
        const gPref = prefixWithScopes(tr.guardText, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
        guardExprId = lowerSysmlExpr(gPref, this.arena);
      } else if (tr.triggerText) {
        const tPref = prefixWithScopes(tr.triggerText, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
        guardExprId = lowerSysmlExpr(tPref, this.arena);
      } else {
        guardExprId = this.arena.addBoolLiteral(true);
      }

      const preModeExpr = this.arena.addPreExpr(this.arena.addName(modeNameId));
      const isFromExpr = this.arena.addBinaryExpr(BinOp.Eq, preModeExpr, this.arena.addIntLiteral(fromIdx));
      const whenCondExpr = this.arena.addBinaryExpr(BinOp.And, guardExprId, isFromExpr);
      const whenIdx = this.arena.addWhenEquation(whenCondExpr);

      // Reinitialize discrete mode variable: reinit(state, toIdx)
      const reinitModeCall = this.arena.addCallExpr("reinit", [
        this.arena.addName(modeNameId),
        this.arena.addIntLiteral(toIdx),
      ]);
      this.arena.addWhenBodyEquation(whenIdx, EqKind.FunctionCall, reinitModeCall, -1);

      // Emit exit(fromState), transition effect, and entry(toState) discrete actions
      const orderedActions = [
        ...(exitByState.get(tr.fromState) ?? []),
        ...tr.effectAssignments,
        ...(entryByState.get(tr.toState) ?? []),
      ];

      for (const act of orderedActions) {
        const targetFull = prefixWithScopes(act.target, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
        const exprPref = prefixWithScopes(act.exprText, smPrefix, smLocalNames, parentPrefix, parentLocalNames);
        if (this.arena.lookupVariable(targetFull) === -1) {
          this.arena.addVariable(targetFull, VarType.Real, Variability.Discrete, Causality.Local, 0.0);
          if (!this.states.includes(targetFull)) this.states.push(targetFull);
        }
        const targetNameExpr = this.arena.addName(this.arena.interner.intern(targetFull));
        const rhsExprId = lowerSysmlExpr(exprPref, this.arena);

        const rawBase = act.target.split(".")[0]?.trim() || "";
        if (derStateNames.has(rawBase)) {
          const reinitCall = this.arena.addCallExpr("reinit", [targetNameExpr, rhsExprId]);
          this.arena.addWhenBodyEquation(whenIdx, EqKind.FunctionCall, reinitCall, -1);
        } else {
          this.arena.addWhenBodyEquation(whenIdx, EqKind.Simple, targetNameExpr, rhsExprId);
        }
      }
    }

    // Recurse into any composite substates
    for (const [sName, sNode] of stateNodesByName) {
      const hasSubstates = findCstDescendants(sNode, "StateUsage").some((c) => !this.isSameCstNode(c, sNode));
      if (hasSubstates) {
        this.elaborateSingleStateMachine(sNode, `${smPrefix}${sName}.`, parentPrefix, parentLocalNames, derStateNames);
      }
    }
  }

  /**
   * Extracts `ConnectionUsage` (`connect p1 to p2;`), `BindingConnectorAsUsage` (`bind a = b;`),
   * and `FlowUsage` (`flow from a to b;`) equations.
   */
  private elaborateConnections(compNode: SysmlCstNode, prefix: string, localNames: Set<string>): void {
    const searchNode = prefix === "" && this.rootNode ? this.rootNode : compNode;
    const connUsages = findCstDescendants(searchNode, "ConnectionUsage");
    for (const cu of connUsages) {
      if (this.isDescendantOfPartUsage(cu, searchNode)) continue;
      if (this.isDescendantOfStateOrTransition(cu, searchNode)) continue;

      let refNodes = findCstDescendants(cu, "ConnectorEnd");
      if (refNodes.length < 2) {
        refNodes = findCstDescendants(cu, "ConnectorEndMember");
      }
      if (refNodes.length < 2) {
        refNodes = findCstDescendants(cu, "FeatureReferenceExpression");
      }
      if (refNodes.length >= 2) {
        for (let i = 0; i < refNodes.length - 1; i++) {
          const p1Raw = refNodes[i]!.text.trim();
          const p2Raw = refNodes[i + 1]!.text.trim();

          const p1 = prefix + p1Raw;
          const p2 = prefix + p2Raw;

          this.connections.push({ p1, p2 });
        }
      } else {
        const m = cu.text.trim().match(/^connect\s+([A-Za-z_][\w.]*)\s+to\s+([A-Za-z_][\w.]*)\s*;?$/);
        if (m) {
          this.connections.push({ p1: prefix + m[1]!, p2: prefix + m[2]! });
        }
      }
    }

    // BindingConnectorAsUsage (`bind a = b;` / `binding b1 bind a = b;`)
    const bindingUsages = findCstDescendants(compNode, "BindingConnectorAsUsage");
    for (const bu of bindingUsages) {
      if (this.isDescendantOfPartUsage(bu, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(bu, compNode)) continue;

      const endMembers = findCstDescendants(bu, "ConnectorEndMember");
      let aRaw = endMembers[0]?.text?.trim();
      let bRaw = endMembers[1]?.text?.trim();
      if (!aRaw || !bRaw) {
        const bLeaves = collectCstLeaves(bu);
        const bindIdx = bLeaves.findIndex((lf) => lf.text === "bind");
        const eqIdx = bLeaves.findIndex((lf, idx) => idx > bindIdx && lf.text === "=");
        if (bindIdx !== -1 && eqIdx > bindIdx + 1) {
          const c1 = readDottedChainFromLeaves(bLeaves, bindIdx + 1);
          const c2 = readDottedChainFromLeaves(bLeaves, eqIdx + 1);
          if (c1) aRaw = c1.text;
          if (c2) bRaw = c2.text;
        }
      }
      if (aRaw && bRaw) {
        const aFull = prefixSysmlExpression(aRaw, prefix, localNames);
        const bFull = prefixSysmlExpression(bRaw, prefix, localNames);
        const portA = this.activePorts.get(prefix + aRaw);
        const portB = this.activePorts.get(prefix + bRaw);
        if (portA && portB && portA.potentialAttrs.length > 0 && portB.potentialAttrs.length > 0) {
          for (const pot of portA.potentialAttrs) {
            if (portB.potentialAttrs.includes(pot)) {
              const e1 = this.arena.addName(this.arena.interner.intern(`${portA.fullName}.${pot}`));
              const e2 = this.arena.addName(this.arena.interner.intern(`${portB.fullName}.${pot}`));
              this.arena.addEquation(EqKind.Simple, e1, e2);
            }
          }
        } else {
          const e1 = lowerSysmlExpr(aFull, this.arena);
          const e2 = lowerSysmlExpr(bFull, this.arena);
          this.arena.addEquation(EqKind.Simple, e1, e2);
        }
      }
    }

    // FlowUsage (`flow [name] [of Payload] [from] a to b;`)
    const flowUsages = findCstDescendants(compNode, "FlowUsage");
    for (const fu of flowUsages) {
      if (this.isDescendantOfPartUsage(fu, compNode)) continue;
      if (this.isDescendantOfStateOrTransition(fu, compNode)) continue;

      const endMembers = findCstDescendants(fu, "FlowEndMember");
      if (endMembers.length < 2) continue;

      const srcRaw = endMembers[0]!.text.trim();
      const tgtRaw = endMembers[1]!.text.trim();
      if (!srcRaw || !tgtRaw) continue;

      const srcPort = this.activePorts.get(prefix + srcRaw);
      const tgtPort = this.activePorts.get(prefix + tgtRaw);

      if (srcPort && tgtPort && srcPort.flowAttrs.length > 0 && tgtPort.flowAttrs.length > 0) {
        this.connections.push({ p1: srcPort.fullName, p2: tgtPort.fullName });
      } else if (srcPort && tgtPort && srcPort.potentialAttrs.length > 0 && tgtPort.potentialAttrs.length > 0) {
        let matched = false;
        for (const pot of srcPort.potentialAttrs) {
          if (tgtPort.potentialAttrs.includes(pot)) {
            const lhs = this.arena.addName(this.arena.interner.intern(`${tgtPort.fullName}.${pot}`));
            const rhs = this.arena.addName(this.arena.interner.intern(`${srcPort.fullName}.${pot}`));
            this.arena.addEquation(EqKind.Simple, lhs, rhs);
            matched = true;
          }
        }
        if (!matched && srcPort.potentialAttrs.length === 1 && tgtPort.potentialAttrs.length === 1) {
          const lhs = this.arena.addName(
            this.arena.interner.intern(`${tgtPort.fullName}.${tgtPort.potentialAttrs[0]!}`),
          );
          const rhs = this.arena.addName(
            this.arena.interner.intern(`${srcPort.fullName}.${srcPort.potentialAttrs[0]!}`),
          );
          this.arena.addEquation(EqKind.Simple, lhs, rhs);
        }
      } else {
        const srcExpr = lowerSysmlExpr(prefixSysmlExpression(srcRaw, prefix, localNames), this.arena);
        const tgtExpr = lowerSysmlExpr(prefixSysmlExpression(tgtRaw, prefix, localNames), this.arena);
        this.arena.addEquation(EqKind.Simple, tgtExpr, srcExpr);
      }
    }

    // Also scan compNode (or rootNode at root level) leaves for bare connect statements if any were missed by CST due to parse errors
    const leaves = collectCstLeaves(
      parseSysmlSource(prefix === "" && this.sourceText ? this.sourceText : this.getCompText(compNode)),
    );
    for (let i = 0; i < leaves.length; i++) {
      if (leaves[i]!.text !== "connect") continue;
      const c1 = readDottedChainFromLeaves(leaves, i + 1);
      if (!c1 || leaves[c1.nextIdx]?.text !== "to") continue;
      const c2 = readDottedChainFromLeaves(leaves, c1.nextIdx + 1);
      if (!c2 || leaves[c2.nextIdx]?.text !== ";") continue;
      const p1 = prefix + c1.text;
      const p2 = prefix + c2.text;
      if (!this.connections.some((c) => c.p1 === p1 && c.p2 === p2)) {
        this.connections.push({ p1, p2 });
      }
      i = c2.nextIdx;
    }
  }

  /**
   * Post-processes all connections across the model using a Disjoint Set (Union-Find)
   * to strictly balance Kirchhoff potential equalities and multi-port sum-to-zero flow conservation.
   */
  private processGlobalConnections(): void {
    const unionMap = new Map<string, string>();
    const findRoot = (x: string): string => {
      let curr = x;
      while (unionMap.has(curr)) curr = unionMap.get(curr)!;
      return curr;
    };
    const union = (a: string, b: string) => {
      const ra = findRoot(a);
      const rb = findRoot(b);
      if (ra !== rb) unionMap.set(rb, ra);
    };

    for (const conn of this.connections) {
      const port1 = this.activePorts.get(conn.p1);
      const port2 = this.activePorts.get(conn.p2);

      if (port1 && port2) {
        const hasStructuredAttrs =
          port1.potentialAttrs.length > 0 ||
          port1.flowAttrs.length > 0 ||
          port2.potentialAttrs.length > 0 ||
          port2.flowAttrs.length > 0;

        if (hasStructuredAttrs) {
          // 1. Potential attributes equal: p1.v == p2.v
          for (const pot of port1.potentialAttrs) {
            if (port2.potentialAttrs.includes(pot)) {
              const v1Name = this.arena.interner.intern(`${conn.p1}.${pot}`);
              const v2Name = this.arena.interner.intern(`${conn.p2}.${pot}`);
              const v1Expr = this.arena.addName(v1Name);
              const v2Expr = this.arena.addName(v2Name);
              this.arena.addEquation(EqKind.Simple, v1Expr, v2Expr);
            }
          }

          // 2. Group flow terminals into the same junction equivalence class
          for (const fl of port1.flowAttrs) {
            if (port2.flowAttrs.includes(fl)) {
              union(`${conn.p1}.${fl}`, `${conn.p2}.${fl}`);
            }
          }
        } else if (port1.hasScalarVar || port2.hasScalarVar) {
          // Scalar/directional port connection (no fabricated .v/.i)
          const n1 = this.arena.interner.intern(conn.p1);
          const n2 = this.arena.interner.intern(conn.p2);
          this.arena.addEquation(EqKind.Simple, this.arena.addName(n1), this.arena.addName(n2));
        }
      } else {
        // Direct scalar variable connection
        const n1 = this.arena.interner.intern(conn.p1);
        const n2 = this.arena.interner.intern(conn.p2);
        const e1 = this.arena.addName(n1);
        const e2 = this.arena.addName(n2);
        this.arena.addEquation(EqKind.Simple, e1, e2);
      }
    }

    // Group flow pins by junction root
    const junctionGroups = new Map<string, string[]>();
    for (const port of this.activePorts.values()) {
      for (const fl of port.flowAttrs) {
        const pinName = `${port.fullName}.${fl}`;
        const root = findRoot(pinName);
        if (!junctionGroups.has(root)) junctionGroups.set(root, []);
        junctionGroups.get(root)!.push(pinName);
      }
    }

    // Emit single Kirchhoff flow sum-to-zero conservation equation per junction (with conjugation sign)
    for (const pins of junctionGroups.values()) {
      if (pins.length >= 2) {
        let sumExpr: number | null = null;
        for (const pinName of pins) {
          const dotIdx = pinName.lastIndexOf(".");
          const portFullName = dotIdx !== -1 ? pinName.slice(0, dotIdx) : pinName;
          const port = this.activePorts.get(portFullName);
          const nameId = this.arena.interner.intern(pinName);
          const exprId = this.arena.addName(nameId);
          const signedExpr = port?.isConjugated ? this.arena.addUnaryExpr(UnaryOp.Negate, exprId) : exprId;

          if (sumExpr === null) {
            sumExpr = signedExpr;
          } else {
            sumExpr = this.arena.addBinaryExpr(BinOp.Add, sumExpr, signedExpr);
          }
        }
        if (sumExpr !== null) {
          const zeroExpr = this.arena.addRealLiteral(0.0);
          this.arena.addEquation(EqKind.Simple, sumExpr, zeroExpr);
        }
      }
    }
  }
}
