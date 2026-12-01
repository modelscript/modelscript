// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad Project (`.kicad_pro`) Parser & Design Rules Bridge.
 *
 * Parses KiCad 6/7/8/9 JSON project files (`.kicad_pro`), extracting board
 * design rules and net classes and projecting them onto `@modelscript/cad`'s
 * `DesignRules` for DRC signoff.
 */

import type { DesignRules } from "@modelscript/cad/ecad";
import { DEFAULT_DESIGN_RULES } from "@modelscript/cad/ecad";
import { parseKiCadSExpr } from "./parser/kicad-parser.js";
import type { KiCadDiagnostic, SExprList } from "./types.js";

export interface KiCadNetClass {
  name: string;
  clearance?: number;
  trackWidth?: number;
  viaDiameter?: number;
  viaDrill?: number;
  diffPairWidth?: number;
  diffPairGap?: number;
}

export interface KiCadBoardDesignRules {
  minTrackWidth?: number;
  minClearance?: number;
  minViaDiameter?: number;
  minViaAnnularWidth?: number;
  minThroughHoleDiameter?: number;
  minCopperEdgeClearance?: number;
}

export interface KiCadProject {
  filename?: string;
  version?: number;
  rules: KiCadBoardDesignRules;
  netClasses: KiCadNetClass[];
  diagnostics: KiCadDiagnostic[];
}

function optPosNum(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

function asObj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/**
 * Parses a KiCad `.kicad_pro` JSON project file.
 */
export function parseKiCadProject(source: string): KiCadProject {
  const diagnostics: KiCadDiagnostic[] = [];
  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(source) as unknown;
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      diagnostics.push({
        code: "K1001",
        severity: "error",
        message: "Invalid .kicad_pro project JSON: expected top-level object.",
      });
      return { rules: {}, netClasses: [], diagnostics };
    }
    parsed = val as Record<string, unknown>;
  } catch (err) {
    diagnostics.push({
      code: "K1001",
      severity: "error",
      message: `Invalid .kicad_pro JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { rules: {}, netClasses: [], diagnostics };
  }

  const meta = asObj(parsed["meta"]);
  const filename = typeof meta["filename"] === "string" ? meta["filename"] : undefined;
  const version = typeof meta["version"] === "number" ? meta["version"] : undefined;

  const board = asObj(parsed["board"]);
  const designSettings = asObj(board["design_settings"]);
  const rawRules = asObj(designSettings["rules"]);

  const rules: KiCadBoardDesignRules = {};
  const minTrackWidth = optPosNum(rawRules["min_track_width"]);
  if (minTrackWidth !== undefined) rules.minTrackWidth = minTrackWidth;
  const minClearance = optPosNum(rawRules["min_clearance"]);
  if (minClearance !== undefined) rules.minClearance = minClearance;
  const minViaDiameter = optPosNum(rawRules["min_via_diameter"]);
  if (minViaDiameter !== undefined) rules.minViaDiameter = minViaDiameter;
  const minViaAnnularWidth = optPosNum(rawRules["min_via_annular_width"]);
  if (minViaAnnularWidth !== undefined) rules.minViaAnnularWidth = minViaAnnularWidth;
  const minThroughHoleDiameter = optPosNum(rawRules["min_through_hole_diameter"]);
  if (minThroughHoleDiameter !== undefined) rules.minThroughHoleDiameter = minThroughHoleDiameter;
  const minCopperEdgeClearance = optPosNum(rawRules["min_copper_edge_clearance"]);
  if (minCopperEdgeClearance !== undefined) rules.minCopperEdgeClearance = minCopperEdgeClearance;

  const netSettings = asObj(parsed["net_settings"]);
  const rawClasses = Array.isArray(netSettings["classes"]) ? netSettings["classes"] : [];
  const netClasses: KiCadNetClass[] = [];
  for (const item of rawClasses) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj["name"] === "string" ? obj["name"] : "";
    if (!name) continue;
    const nc: KiCadNetClass = { name };
    const clearance = optPosNum(obj["clearance"]);
    if (clearance !== undefined) nc.clearance = clearance;
    const trackWidth = optPosNum(obj["track_width"]);
    if (trackWidth !== undefined) nc.trackWidth = trackWidth;
    const viaDiameter = optPosNum(obj["via_diameter"]);
    if (viaDiameter !== undefined) nc.viaDiameter = viaDiameter;
    const viaDrill = optPosNum(obj["via_drill"]);
    if (viaDrill !== undefined) nc.viaDrill = viaDrill;
    const diffPairWidth = optPosNum(obj["diff_pair_width"]);
    if (diffPairWidth !== undefined) nc.diffPairWidth = diffPairWidth;
    const diffPairGap = optPosNum(obj["diff_pair_gap"]);
    if (diffPairGap !== undefined) nc.diffPairGap = diffPairGap;
    netClasses.push(nc);
  }

  return {
    ...(filename !== undefined ? { filename } : {}),
    ...(version !== undefined ? { version } : {}),
    rules,
    netClasses,
    diagnostics,
  };
}

/**
 * Projects parsed `.kicad_pro` design rules onto `@modelscript/cad`'s `DesignRules`.
 */
export function kicadProjectToDesignRules(
  project: KiCadProject,
  base: DesignRules = DEFAULT_DESIGN_RULES,
): DesignRules {
  const r = project.rules;
  const minViaDrill = r.minThroughHoleDiameter ?? base.minViaDrill;
  let minAnnularRing = r.minViaAnnularWidth ?? base.minAnnularRing;
  if (r.minViaAnnularWidth === undefined && r.minViaDiameter !== undefined) {
    const derived = (r.minViaDiameter - minViaDrill) * 0.5;
    if (Number.isFinite(derived) && derived > 0) {
      minAnnularRing = derived;
    }
  }

  return {
    ...base,
    minClearance: r.minClearance ?? base.minClearance,
    minTraceWidth: r.minTrackWidth ?? base.minTraceWidth,
    minViaDrill,
    minAnnularRing,
    boardEdgeClearance: r.minCopperEdgeClearance ?? base.boardEdgeClearance,
  };
}

// ── Custom Design Rules (.kicad_dru) Parser ──

export interface KiCadDruConstraint {
  kind: string;
  minMm?: number;
  optMm?: number;
  maxMm?: number;
}

export interface KiCadDruRule {
  name: string;
  condition?: string;
  severity?: "error" | "warning" | "ignore";
  constraints: KiCadDruConstraint[];
}

export interface KiCadDruRuleset {
  version: number;
  rules: KiCadDruRule[];
  diagnostics: KiCadDiagnostic[];
}

function parseDruDimensionMm(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^(-?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|mil|um|in)?$/i.exec(raw.trim());
  if (!m) return undefined;
  const val = Number.parseFloat(m[1]!);
  if (!Number.isFinite(val)) return undefined;
  const unit = (m[2] ?? "mm").toLowerCase();
  if (unit === "mil") return val * 0.0254;
  if (unit === "um") return val * 1e-3;
  if (unit === "in") return val * 25.4;
  return val;
}

function druChildLists(list: SExprList | undefined, head?: string): SExprList[] {
  if (!list) return [];
  return list.items.filter((it): it is SExprList => it.kind === "list" && (head === undefined || it.head === head));
}

function druAtomAt(list: SExprList | undefined, idx: number): string | undefined {
  const it = list?.items[idx];
  return it && it.kind === "atom" ? it.value : undefined;
}

/**
 * Parses a KiCad `.kicad_dru` custom DRC rules S-expression file.
 */
export function parseKiCadDru(source: string): KiCadDruRuleset {
  const { roots, diagnostics } = parseKiCadSExpr(source);
  const verNode = roots.find((r) => r.head === "version");
  const version = verNode ? Math.round(Number.parseFloat(druAtomAt(verNode, 0) ?? "1") || 1) : 1;

  const rules: KiCadDruRule[] = [];
  for (const rNode of roots.filter((r) => r.head === "rule")) {
    const name = druAtomAt(rNode, 0) ?? `Rule_${rules.length + 1}`;
    const condNode = druChildLists(rNode, "condition")[0];
    const condition = druAtomAt(condNode, 0);
    const sevNode = druChildLists(rNode, "severity")[0];
    const rawSev = druAtomAt(sevNode, 0)?.toLowerCase();
    const severity = rawSev === "error" || rawSev === "warning" || rawSev === "ignore" ? rawSev : undefined;

    const constraints: KiCadDruConstraint[] = [];
    for (const cNode of druChildLists(rNode, "constraint")) {
      const kind = (druAtomAt(cNode, 0) ?? "").toLowerCase();
      if (!kind) continue;
      const c: KiCadDruConstraint = { kind };
      const minVal = parseDruDimensionMm(druAtomAt(druChildLists(cNode, "min")[0], 0));
      const optVal = parseDruDimensionMm(druAtomAt(druChildLists(cNode, "opt")[0], 0));
      const maxVal = parseDruDimensionMm(druAtomAt(druChildLists(cNode, "max")[0], 0));
      if (minVal !== undefined) c.minMm = minVal;
      if (optVal !== undefined) c.optMm = optVal;
      if (maxVal !== undefined) c.maxMm = maxVal;
      constraints.push(c);
    }

    const entry: KiCadDruRule = { name, constraints };
    if (condition !== undefined) entry.condition = condition;
    if (severity !== undefined) entry.severity = severity;
    rules.push(entry);
  }

  return { version, rules, diagnostics };
}

/**
 * Applies unconditional `.kicad_dru` constraints onto `@modelscript/cad`'s `DesignRules`.
 */
export function applyKiCadDruToDesignRules(
  dru: KiCadDruRuleset,
  base: DesignRules = DEFAULT_DESIGN_RULES,
): DesignRules {
  let minClearance = base.minClearance;
  let minTraceWidth = base.minTraceWidth;
  let minViaDrill = base.minViaDrill;
  let minAnnularRing = base.minAnnularRing;
  let boardEdgeClearance = base.boardEdgeClearance;
  let explicitAnnular = false;
  let viaDiam: number | undefined;

  for (const rule of dru.rules) {
    if (rule.severity === "ignore" || rule.condition) continue;
    for (const c of rule.constraints) {
      const v = c.minMm ?? c.optMm;
      if (v === undefined || v <= 0) continue;
      if (c.kind === "clearance") minClearance = v;
      else if (c.kind === "track_width") minTraceWidth = v;
      else if (c.kind === "hole_size") minViaDrill = v;
      else if (c.kind === "annular_width") {
        minAnnularRing = v;
        explicitAnnular = true;
      } else if (c.kind === "edge_clearance") boardEdgeClearance = v;
      else if (c.kind === "via_diameter") viaDiam = v;
    }
  }

  if (!explicitAnnular && viaDiam !== undefined) {
    const derived = (viaDiam - minViaDrill) * 0.5;
    if (Number.isFinite(derived) && derived > 0) minAnnularRing = derived;
  }

  return {
    ...base,
    minClearance,
    minTraceWidth,
    minViaDrill,
    minAnnularRing,
    boardEdgeClearance,
  };
}

export interface KiCadDruEvalContext {
  netClass?: string;
  layer?: string;
  netName?: string;
  type?: string;
  diffPair?: boolean;
  areas?: string[];
}

type DruToken =
  { kind: "lparen" | "rparen" | "not" | "and" | "or" | "eq" | "neq" } | { kind: "str" | "ident"; value: string };

function tokenizeDruCondition(input: string): DruToken[] {
  const tokens: DruToken[] = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    if (ch === "&" && input[i + 1] === "&") {
      tokens.push({ kind: "and" });
      i += 2;
      continue;
    }
    if (ch === "|" && input[i + 1] === "|") {
      tokens.push({ kind: "or" });
      i += 2;
      continue;
    }
    if (ch === "=" && input[i + 1] === "=") {
      tokens.push({ kind: "eq" });
      i += 2;
      continue;
    }
    if (ch === "!" && input[i + 1] === "=") {
      tokens.push({ kind: "neq" });
      i += 2;
      continue;
    }
    if (ch === "!") {
      tokens.push({ kind: "not" });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      let val = "";
      while (i < len && input[i] !== q) {
        if (input[i] === "\\" && i + 1 < len) {
          val += input[i + 1]!;
          i += 2;
        } else {
          val += input[i]!;
          i++;
        }
      }
      if (input[i] === q) i++;
      tokens.push({ kind: "str", value: val });
      continue;
    }
    const start = i;
    while (i < len && !/[\s()&|=!'"]/.test(input[i]!)) i++;
    tokens.push({ kind: "ident", value: input.slice(start, i) });
  }
  return tokens;
}

function pickDruContext(ident: string, ctx: KiCadDruEvalContext, ctxB?: KiCadDruEvalContext): KiCadDruEvalContext {
  if (ctxB !== undefined && /^B\./i.test(ident)) {
    return ctxB;
  }
  return ctx;
}

function resolveDruField(ident: string, ctx: KiCadDruEvalContext, ctxB?: KiCadDruEvalContext): string {
  const target = pickDruContext(ident, ctx, ctxB);
  const norm = ident.replace(/^[AB]\./i, "").toLowerCase();
  if (norm === "netclass") return target.netClass ?? "";
  if (norm === "layer") return target.layer ?? "";
  if (norm === "netname" || norm === "net") return target.netName ?? "";
  if (norm === "type") return target.type ?? "";
  return "";
}

function matchDruPattern(actual: string, pattern: string): boolean {
  if (!pattern.includes("*")) return actual === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(actual);
}

/**
 * Evaluates a KiCad `.kicad_dru` rule `(condition "...")` boolean expression
 * against a target board context (netClass, layer, netName, type, diffPair, areas).
 * When `ctxB` is provided, `A.*` resolves against `ctx` and `B.*` resolves against `ctxB`.
 */
export function evaluateKiCadDruCondition(
  condition: string,
  ctx: KiCadDruEvalContext,
  ctxB?: KiCadDruEvalContext,
): boolean {
  const tokens = tokenizeDruCondition(condition);
  if (tokens.length === 0) return true;
  let pos = 0;

  const peek = (): DruToken | undefined => tokens[pos];
  const consume = (): DruToken | undefined => tokens[pos++];

  const parseOperand = (): { isLiteral: boolean; value: string } => {
    const tok = consume();
    if (!tok) return { isLiteral: true, value: "" };
    if (tok.kind === "str") return { isLiteral: true, value: tok.value };
    if (tok.kind === "ident") return { isLiteral: false, value: tok.value };
    return { isLiteral: true, value: "" };
  };

  const consumeParenArg = (): string => {
    let arg = "";
    if (peek()?.kind === "lparen") {
      consume();
      let depth = 1;
      while (pos < tokens.length && depth > 0) {
        const t = consume()!;
        if (t.kind === "lparen") depth++;
        else if (t.kind === "rparen") depth--;
        else if (depth === 1 && !arg && (t.kind === "str" || t.kind === "ident")) {
          arg = t.value;
        }
      }
    }
    return arg;
  };

  const parseOr = (): boolean => {
    let val = parseAnd();
    while (peek()?.kind === "or") {
      consume();
      const rhs = parseAnd();
      val = val || rhs;
    }
    return val;
  };

  const parseAnd = (): boolean => {
    let val = parseUnary();
    while (peek()?.kind === "and") {
      consume();
      const rhs = parseUnary();
      val = val && rhs;
    }
    return val;
  };

  const parseUnary = (): boolean => {
    if (peek()?.kind === "not") {
      consume();
      return !parseUnary();
    }
    return parsePrimary();
  };

  const parsePrimary = (): boolean => {
    const tok = peek();
    if (!tok) return false;
    if (tok.kind === "lparen") {
      consume();
      const inner = parseOr();
      if (peek()?.kind === "rparen") consume();
      return inner;
    }
    const lhs = parseOperand();
    const next = peek();
    if (next && (next.kind === "eq" || next.kind === "neq")) {
      consume();
      const rhs = parseOperand();
      const actual = lhs.isLiteral ? lhs.value : resolveDruField(lhs.value, ctx, ctxB);
      const pattern = rhs.isLiteral ? rhs.value : resolveDruField(rhs.value, ctx, ctxB);
      const matched = matchDruPattern(actual, pattern);
      return next.kind === "eq" ? matched : !matched;
    }
    if (!lhs.isLiteral) {
      const low = lhs.value.toLowerCase();
      if (low === "true") return true;
      if (low === "false") return false;
      const target = pickDruContext(lhs.value, ctx, ctxB);
      if (low.includes("indiffpair")) {
        consumeParenArg();
        return Boolean(target.diffPair);
      }
      if (low.includes("insidearea") || low.includes("inarea")) {
        const areaName = consumeParenArg();
        if (!areaName) return Boolean(target.areas && target.areas.length > 0);
        return Boolean(target.areas?.some((a) => matchDruPattern(a, areaName)));
      }
      return Boolean(resolveDruField(lhs.value, ctx, ctxB));
    }
    return Boolean(lhs.value);
  };

  return parseOr();
}

export interface KiCadDruPairwiseRuleResult {
  clearanceMm: number;
  severity: "error" | "warning" | "ignore";
  ruleName?: string;
}

/**
 * Resolves the strictest applicable pairwise `.kicad_dru` clearance constraint
 * for two board objects `(ctxA, ctxB)`, evaluating conditions symmetrically in
 * both `(ctxA, ctxB)` and `(ctxB, ctxA)` orientations and skipping `"ignore"` rules.
 */
export function resolveKiCadDruPairwiseClearance(
  dru: KiCadDruRuleset,
  ctxA: KiCadDruEvalContext,
  ctxB: KiCadDruEvalContext,
  baseClearanceMm: number,
): KiCadDruPairwiseRuleResult {
  let bestClearance = baseClearanceMm;
  let bestSeverity: "error" | "warning" | "ignore" = "error";
  let bestRuleName: string | undefined;

  for (const rule of dru.rules) {
    if (rule.severity === "ignore") continue;
    let ruleMaxClearance: number | undefined;
    for (const c of rule.constraints) {
      if (c.kind !== "clearance") continue;
      const v = c.minMm ?? c.optMm;
      if (v === undefined || !Number.isFinite(v) || v <= 0) continue;
      if (ruleMaxClearance === undefined || v > ruleMaxClearance) {
        ruleMaxClearance = v;
      }
    }
    if (ruleMaxClearance === undefined) continue;

    const matches =
      !rule.condition ||
      evaluateKiCadDruCondition(rule.condition, ctxA, ctxB) ||
      evaluateKiCadDruCondition(rule.condition, ctxB, ctxA);
    if (!matches) continue;

    if (
      ruleMaxClearance > bestClearance ||
      (ruleMaxClearance === bestClearance && bestRuleName === undefined && rule.condition !== undefined)
    ) {
      bestClearance = ruleMaxClearance;
      bestSeverity = rule.severity ?? "error";
      bestRuleName = rule.name;
    }
  }

  return {
    clearanceMm: bestClearance,
    severity: bestSeverity,
    ...(bestRuleName !== undefined ? { ruleName: bestRuleName } : {}),
  };
}

/**
 * Resolves effective `DesignRules` for a specific `.kicad_dru` context by
 * applying unconditional rules first and matching conditional overrides second.
 */
export function resolveKiCadDruRulesForContext(
  dru: KiCadDruRuleset,
  ctx: KiCadDruEvalContext,
  base: DesignRules = DEFAULT_DESIGN_RULES,
): DesignRules {
  const applyList = (rules: KiCadDruRule[], current: DesignRules): DesignRules => {
    let minClearance = current.minClearance;
    let minTraceWidth = current.minTraceWidth;
    let minViaDrill = current.minViaDrill;
    let minAnnularRing = current.minAnnularRing;
    let boardEdgeClearance = current.boardEdgeClearance;
    let explicitAnnular = false;
    let viaDiam: number | undefined;

    for (const rule of rules) {
      if (rule.severity === "ignore") continue;
      for (const c of rule.constraints) {
        const v = c.minMm ?? c.optMm;
        if (v === undefined || v <= 0) continue;
        if (c.kind === "clearance") minClearance = v;
        else if (c.kind === "track_width") minTraceWidth = v;
        else if (c.kind === "hole_size") minViaDrill = v;
        else if (c.kind === "annular_width") {
          minAnnularRing = v;
          explicitAnnular = true;
        } else if (c.kind === "edge_clearance") boardEdgeClearance = v;
        else if (c.kind === "via_diameter") viaDiam = v;
      }
    }

    if (!explicitAnnular && viaDiam !== undefined) {
      const derived = (viaDiam - minViaDrill) * 0.5;
      if (Number.isFinite(derived) && derived > 0) minAnnularRing = derived;
    }

    return {
      ...current,
      minClearance,
      minTraceWidth,
      minViaDrill,
      minAnnularRing,
      boardEdgeClearance,
    };
  };

  const unconditional = dru.rules.filter((r) => !r.condition);
  const matchingConditional = dru.rules.filter((r) => r.condition && evaluateKiCadDruCondition(r.condition, ctx));
  return applyList(matchingConditional, applyList(unconditional, base));
}
