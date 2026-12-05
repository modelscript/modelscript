// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad Project (`.kicad_pro`) Parser & Design Rules Bridge.
 *
 * Parses KiCad 6/7/8/9 JSON project files (`.kicad_pro`), extracting board
 * design rules and net classes and projecting them onto `@modelscript/cad`'s
 * `DesignRules` for DRC signoff.
 */

import type { DesignRules } from "@modelscript/eda/ecad";
import { DEFAULT_DESIGN_RULES } from "@modelscript/eda/ecad";
import { parseKiCadSExpr } from "./parser/kicad-parser.js";
import type { KiCadDiagnostic, SExprAtom, SExprList } from "./types.js";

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

export type KiCadDruConstraintKind =
  | "clearance"
  | "track_width"
  | "hole_size"
  | "via_diameter"
  | "hole_clearance"
  | "hole_to_hole"
  | "annular_width"
  | "edge_clearance"
  | "silk_clearance"
  | "disallow"
  | (string & {});

export interface KiCadDruConstraint {
  kind: KiCadDruConstraintKind;
  minMm?: number;
  optMm?: number;
  maxMm?: number;
  disallow?: string[];
}

export interface KiCadDruRule {
  name: string;
  condition?: string;
  severity?: "error" | "warning" | "ignore";
  priority?: number;
  disallow?: string[];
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
    const prioNode = druChildLists(rNode, "priority")[0];
    const rawPrio = druAtomAt(prioNode, 0);
    const parsedPrio = rawPrio !== undefined ? Number.parseFloat(rawPrio) : Number.NaN;
    const priority = Number.isFinite(parsedPrio) ? parsedPrio : undefined;

    const ruleDisallow: string[] = [];
    const constraints: KiCadDruConstraint[] = [];
    for (const cNode of druChildLists(rNode, "constraint")) {
      const kind = (druAtomAt(cNode, 0) ?? "").toLowerCase();
      if (!kind) continue;
      const c: KiCadDruConstraint = { kind };
      if (kind === "disallow") {
        const items = cNode.items
          .slice(1)
          .filter((it): it is SExprAtom => it.kind === "atom")
          .map((it) => it.value.trim().toLowerCase())
          .filter((v) => v.length > 0);
        if (items.length > 0) {
          c.disallow = items;
          for (const item of items) {
            if (!ruleDisallow.includes(item)) ruleDisallow.push(item);
          }
        }
      } else {
        const minVal = parseDruDimensionMm(druAtomAt(druChildLists(cNode, "min")[0], 0));
        const optVal = parseDruDimensionMm(druAtomAt(druChildLists(cNode, "opt")[0], 0));
        const maxVal = parseDruDimensionMm(druAtomAt(druChildLists(cNode, "max")[0], 0));
        if (minVal !== undefined) c.minMm = minVal;
        if (optVal !== undefined) c.optMm = optVal;
        if (maxVal !== undefined) c.maxMm = maxVal;
      }
      constraints.push(c);
    }

    const entry: KiCadDruRule = { name, constraints };
    if (condition !== undefined) entry.condition = condition;
    if (severity !== undefined) entry.severity = severity;
    if (priority !== undefined) entry.priority = priority;
    if (ruleDisallow.length > 0) entry.disallow = ruleDisallow;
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
  const unconditionalRules = dru.rules.filter((r) => !r.condition);
  return resolveRulesFromMatchedList(unconditionalRules, base).designRules;
}

export interface KiCadDruEvalContext {
  netClass?: string;
  layer?: string;
  netName?: string;
  type?: string;
  diffPair?: boolean;
  areas?: string[];
  pinCount?: number;
  thicknessMm?: number;
  widthMm?: number;
  orientationDeg?: number;
  courtyardBbox?: [number, number, number, number];
  intersectsAreas?: string[];
  disallow?: string[];
}

type DruToken =
  | { kind: "lparen" | "rparen" | "not" | "and" | "or" | "eq" | "neq" | "lt" | "lte" | "gt" | "gte" }
  | { kind: "str" | "ident"; value: string };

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
    if (ch === "<" && input[i + 1] === "=") {
      tokens.push({ kind: "lte" });
      i += 2;
      continue;
    }
    if (ch === "<") {
      tokens.push({ kind: "lt" });
      i++;
      continue;
    }
    if (ch === ">" && input[i + 1] === "=") {
      tokens.push({ kind: "gte" });
      i += 2;
      continue;
    }
    if (ch === ">") {
      tokens.push({ kind: "gt" });
      i++;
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
    while (i < len && !/[\s()&|=!<>'"]/.test(input[i]!)) i++;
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
  if (norm === "disallow") return (target.disallow ?? []).join(",");
  return "";
}

function isDruNumericField(ident: string): boolean {
  const norm = ident.replace(/^[AB]\./i, "").toLowerCase();
  return (
    norm === "pin_count" || norm === "pincount" || norm === "thickness" || norm === "width" || norm === "orientation"
  );
}

function resolveDruNumericField(
  ident: string,
  ctx: KiCadDruEvalContext,
  ctxB?: KiCadDruEvalContext,
): number | undefined {
  const target = pickDruContext(ident, ctx, ctxB);
  const norm = ident.replace(/^[AB]\./i, "").toLowerCase();
  if (norm === "pin_count" || norm === "pincount") return target.pinCount;
  if (norm === "thickness") return target.thicknessMm;
  if (norm === "width") return target.widthMm;
  if (norm === "orientation") return target.orientationDeg;
  return undefined;
}

function parseDruNumericLiteral(raw: string): number | undefined {
  const trimmed = raw.trim();
  const degMatch = /^(-?(?:\d+(?:\.\d*)?|\.\d+))\s*deg$/i.exec(trimmed);
  if (degMatch) {
    const val = Number.parseFloat(degMatch[1]!);
    return Number.isFinite(val) ? val : undefined;
  }
  return parseDruDimensionMm(trimmed);
}

function boxesOverlapNonNegativeArea(
  a: [number, number, number, number] | undefined,
  b: [number, number, number, number] | undefined,
): boolean {
  if (!a || !b) return false;
  const axMin = Math.min(a[0], a[2]);
  const axMax = Math.max(a[0], a[2]);
  const ayMin = Math.min(a[1], a[3]);
  const ayMax = Math.max(a[1], a[3]);
  const bxMin = Math.min(b[0], b[2]);
  const bxMax = Math.max(b[0], b[2]);
  const byMin = Math.min(b[1], b[3]);
  const byMax = Math.max(b[1], b[3]);
  return axMin <= bxMax && axMax >= bxMin && ayMin <= byMax && ayMax >= byMin;
}

function matchDruPattern(actual: string, pattern: string): boolean {
  if (!pattern.includes("*")) return actual === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(actual);
}

/**
 * Evaluates a KiCad `.kicad_dru` rule `(condition "...")` boolean expression
 * against a target board context (netClass, layer, netName, type, diffPair, areas,
 * numeric properties, courtyard overlap, and area intersection).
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

  const resolveNumericOperand = (op: { isLiteral: boolean; value: string }): number | undefined => {
    if (!op.isLiteral && isDruNumericField(op.value)) {
      return resolveDruNumericField(op.value, ctx, ctxB);
    }
    return parseDruNumericLiteral(op.value);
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
    if (
      next &&
      (next.kind === "eq" ||
        next.kind === "neq" ||
        next.kind === "lt" ||
        next.kind === "lte" ||
        next.kind === "gt" ||
        next.kind === "gte")
    ) {
      consume();
      const rhs = parseOperand();
      if (next.kind === "lt" || next.kind === "lte" || next.kind === "gt" || next.kind === "gte") {
        const lNum = resolveNumericOperand(lhs);
        const rNum = resolveNumericOperand(rhs);
        if (lNum === undefined || rNum === undefined) return false;
        if (next.kind === "lt") return lNum < rNum;
        if (next.kind === "lte") return lNum <= rNum;
        if (next.kind === "gt") return lNum > rNum;
        return lNum >= rNum;
      }
      if ((!lhs.isLiteral && isDruNumericField(lhs.value)) || (!rhs.isLiteral && isDruNumericField(rhs.value))) {
        const lNum = resolveNumericOperand(lhs);
        const rNum = resolveNumericOperand(rhs);
        if (lNum === undefined || rNum === undefined) return false;
        const equal = Math.abs(lNum - rNum) <= 1e-9;
        return next.kind === "eq" ? equal : !equal;
      }
      const actual = lhs.isLiteral ? lhs.value : resolveDruField(lhs.value, ctx, ctxB);
      const pattern = rhs.isLiteral ? rhs.value : resolveDruField(rhs.value, ctx, ctxB);
      const matched = matchDruPattern(actual, pattern);
      return next.kind === "eq" ? matched : !matched;
    }
    if (!lhs.isLiteral) {
      const low = lhs.value.toLowerCase();
      if (low === "true") return true;
      if (low === "false") return false;
      if (low === "ab.intersectscourtyard" || low === "intersectscourtyard") {
        consumeParenArg();
        return boxesOverlapNonNegativeArea(ctx.courtyardBbox, ctxB?.courtyardBbox);
      }
      const target = pickDruContext(lhs.value, ctx, ctxB);
      if (low.includes("indiffpair")) {
        consumeParenArg();
        return Boolean(target.diffPair);
      }
      if (low.includes("intersectsarea")) {
        const areaName = consumeParenArg();
        const candidateAreas = [...(target.intersectsAreas ?? []), ...(target.areas ?? [])];
        if (!areaName) return candidateAreas.length > 0;
        return candidateAreas.some((a) => matchDruPattern(a, areaName));
      }
      if (low.includes("insidearea") || low.includes("inarea")) {
        const areaName = consumeParenArg();
        if (!areaName) return Boolean(target.areas && target.areas.length > 0);
        return Boolean(target.areas?.some((a) => matchDruPattern(a, areaName)));
      }
      if (isDruNumericField(lhs.value)) {
        return Boolean(resolveDruNumericField(lhs.value, ctx, ctxB));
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
 * Resolves the applicable pairwise `.kicad_dru` clearance constraint
 * for two board objects `(ctxA, ctxB)`, evaluating conditions symmetrically in
 * both `(ctxA, ctxB)` and `(ctxB, ctxA)` orientations and skipping `"ignore"` rules.
 * Higher `(priority <n>)` overrides lower-priority rules (default `0`); within the
 * same priority, the strictest clearance wins.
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
  let bestPriority = Number.NEGATIVE_INFINITY;
  let bestHadCondition = false;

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

    const rulePriority = rule.priority ?? 0;
    const hasCondition = rule.condition !== undefined;
    if (
      rulePriority > bestPriority ||
      (rulePriority === bestPriority &&
        (ruleMaxClearance > bestClearance ||
          (ruleMaxClearance === bestClearance && (bestRuleName === undefined || (hasCondition && !bestHadCondition)))))
    ) {
      bestPriority = rulePriority;
      bestClearance = ruleMaxClearance;
      bestSeverity = rule.severity ?? "error";
      bestRuleName = rule.name;
      bestHadCondition = hasCondition;
    }
  }

  return {
    clearanceMm: bestClearance,
    severity: bestSeverity,
    ...(bestRuleName !== undefined ? { ruleName: bestRuleName } : {}),
  };
}

export interface KiCadDruResolvedConstraints {
  clearance?: number;
  trackWidth?: number;
  holeSize?: number;
  viaDiameter?: number;
  holeClearance?: number;
  holeToHole?: number;
  annularWidth?: number;
  edgeClearance?: number;
  silkClearance?: number;
  disallow: string[];
  appliedRules: string[];
}

interface ScalarSlot {
  priority: number;
  value: number;
}

function applyPriorityScalar(slot: ScalarSlot | undefined, priority: number, value: number): ScalarSlot {
  if (!slot || priority > slot.priority) {
    return { priority, value };
  }
  if (priority === slot.priority && value > slot.value) {
    return { priority, value };
  }
  return slot;
}

function resolveRulesFromMatchedList(
  rules: KiCadDruRule[],
  base?: DesignRules,
): { resolved: KiCadDruResolvedConstraints; designRules: DesignRules } {
  const effectiveBase = base ?? DEFAULT_DESIGN_RULES;
  let clearanceSlot: ScalarSlot | undefined;
  let trackWidthSlot: ScalarSlot | undefined;
  let holeSizeSlot: ScalarSlot | undefined;
  let viaDiamSlot: ScalarSlot | undefined;
  let holeClearanceSlot: ScalarSlot | undefined;
  let holeToHoleSlot: ScalarSlot | undefined;
  let annularSlot: ScalarSlot | undefined;
  let edgeSlot: ScalarSlot | undefined;
  let silkSlot: ScalarSlot | undefined;
  let disallowPriority = Number.NEGATIVE_INFINITY;
  let disallowSet = new Set<string>();
  const appliedRules: string[] = [];

  for (const rule of rules) {
    if (rule.severity === "ignore") continue;
    const priority = rule.priority ?? 0;
    let contributed = false;

    for (const c of rule.constraints) {
      if (c.kind === "disallow") {
        const items = c.disallow ?? [];
        if (items.length > 0) {
          if (priority > disallowPriority) {
            disallowPriority = priority;
            disallowSet = new Set(items);
          } else if (priority === disallowPriority) {
            for (const item of items) disallowSet.add(item);
          }
          contributed = true;
        }
        continue;
      }

      const v = c.minMm ?? c.optMm;
      if (v === undefined || !Number.isFinite(v) || v <= 0) continue;
      if (c.kind === "clearance") {
        clearanceSlot = applyPriorityScalar(clearanceSlot, priority, v);
        contributed = true;
      } else if (c.kind === "track_width") {
        trackWidthSlot = applyPriorityScalar(trackWidthSlot, priority, v);
        contributed = true;
      } else if (c.kind === "hole_size") {
        holeSizeSlot = applyPriorityScalar(holeSizeSlot, priority, v);
        contributed = true;
      } else if (c.kind === "via_diameter") {
        viaDiamSlot = applyPriorityScalar(viaDiamSlot, priority, v);
        contributed = true;
      } else if (c.kind === "hole_clearance") {
        holeClearanceSlot = applyPriorityScalar(holeClearanceSlot, priority, v);
        contributed = true;
      } else if (c.kind === "hole_to_hole") {
        holeToHoleSlot = applyPriorityScalar(holeToHoleSlot, priority, v);
        contributed = true;
      } else if (c.kind === "annular_width") {
        annularSlot = applyPriorityScalar(annularSlot, priority, v);
        contributed = true;
      } else if (c.kind === "edge_clearance") {
        edgeSlot = applyPriorityScalar(edgeSlot, priority, v);
        contributed = true;
      } else if (c.kind === "silk_clearance") {
        silkSlot = applyPriorityScalar(silkSlot, priority, v);
        contributed = true;
      }
    }

    if (rule.disallow && rule.disallow.length > 0 && !rule.constraints.some((c) => c.kind === "disallow")) {
      if (priority > disallowPriority) {
        disallowPriority = priority;
        disallowSet = new Set(rule.disallow);
      } else if (priority === disallowPriority) {
        for (const item of rule.disallow) disallowSet.add(item);
      }
      contributed = true;
    }

    if (contributed) {
      appliedRules.push(rule.name);
    }
  }

  const effectiveHoleSize = holeSizeSlot?.value ?? effectiveBase.minViaDrill;
  let derivedAnnular: number | undefined;
  if (viaDiamSlot !== undefined && (annularSlot === undefined || viaDiamSlot.priority > annularSlot.priority)) {
    const derived = (viaDiamSlot.value - effectiveHoleSize) * 0.5;
    if (Number.isFinite(derived) && derived > 0) {
      derivedAnnular = derived;
    }
  }

  const resolvedClearance = clearanceSlot?.value ?? (base ? base.minClearance : undefined);
  const resolvedTrackWidth = trackWidthSlot?.value ?? (base ? base.minTraceWidth : undefined);
  const resolvedHoleSize = holeSizeSlot?.value ?? (base ? base.minViaDrill : undefined);
  const resolvedAnnular = derivedAnnular ?? annularSlot?.value ?? (base ? base.minAnnularRing : undefined);
  const resolvedEdge = edgeSlot?.value ?? (base ? base.boardEdgeClearance : undefined);

  const resolved: KiCadDruResolvedConstraints = {
    ...(resolvedClearance !== undefined ? { clearance: resolvedClearance } : {}),
    ...(resolvedTrackWidth !== undefined ? { trackWidth: resolvedTrackWidth } : {}),
    ...(resolvedHoleSize !== undefined ? { holeSize: resolvedHoleSize } : {}),
    ...(viaDiamSlot !== undefined ? { viaDiameter: viaDiamSlot.value } : {}),
    ...(holeClearanceSlot !== undefined ? { holeClearance: holeClearanceSlot.value } : {}),
    ...(holeToHoleSlot !== undefined ? { holeToHole: holeToHoleSlot.value } : {}),
    ...(resolvedAnnular !== undefined ? { annularWidth: resolvedAnnular } : {}),
    ...(resolvedEdge !== undefined ? { edgeClearance: resolvedEdge } : {}),
    ...(silkSlot !== undefined ? { silkClearance: silkSlot.value } : {}),
    disallow: [...disallowSet],
    appliedRules,
  };

  const designRules: DesignRules = {
    ...effectiveBase,
    minClearance: clearanceSlot?.value ?? effectiveBase.minClearance,
    minTraceWidth: trackWidthSlot?.value ?? effectiveBase.minTraceWidth,
    minViaDrill: holeSizeSlot?.value ?? effectiveBase.minViaDrill,
    minAnnularRing: derivedAnnular ?? annularSlot?.value ?? effectiveBase.minAnnularRing,
    boardEdgeClearance: edgeSlot?.value ?? effectiveBase.boardEdgeClearance,
  };

  return { resolved, designRules };
}

/**
 * Resolves all applicable `.kicad_dru` constraints (including `hole_clearance`,
 * `hole_to_hole`, `annular_width`, `edge_clearance`, `silk_clearance`, and `disallow`)
 * for a given board context, honoring `(priority <n>)` overrides and strictest-wins
 * semantics within the same priority level.
 */
export function resolveKiCadDruConstraintsForContext(
  dru: KiCadDruRuleset,
  ctx: KiCadDruEvalContext,
  base?: DesignRules,
): KiCadDruResolvedConstraints {
  const matched = dru.rules.filter((r) => !r.condition || evaluateKiCadDruCondition(r.condition, ctx));
  return resolveRulesFromMatchedList(matched, base).resolved;
}

/**
 * Resolves effective `DesignRules` for a specific `.kicad_dru` context, honoring
 * `(priority <n>)` overrides and keeping the strictest constraint within the same priority.
 */
export function resolveKiCadDruRulesForContext(
  dru: KiCadDruRuleset,
  ctx: KiCadDruEvalContext,
  base: DesignRules = DEFAULT_DESIGN_RULES,
): DesignRules {
  const matched = dru.rules.filter((r) => !r.condition || evaluateKiCadDruCondition(r.condition, ctx));
  return resolveRulesFromMatchedList(matched, base).designRules;
}
