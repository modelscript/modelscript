// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared formal-gate verification, sandbox execution, blind A/B presentation,
 * set-aware consensus evaluation, and query helpers for the RLHF Arena routes.
 */

import {
  compileRelationalHypergraph,
  SandboxedRolloutExecutor,
  type CircuitBreakerState,
  type RolloutExecutionReport,
  type RolloutExecutionStatus,
  type SandboxContext,
} from "@modelscript/ml";
import type { TreeSitterParser } from "@modelscript/modelica/parser";
import {
  parseUnit,
  unitDivide,
  unitMultiply,
  unitPower,
  unitsCompatible,
  type SIUnit,
} from "@modelscript/modelica/units";
import {
  ConstraintTheoryOracle,
  SemanticTheoryCoordinator,
  type AiGovernancePolicy,
  type FormalCertificateSummary,
  type HypergraphTokenOverride,
  type RlhfChallengeType,
} from "@modelscript/runtime";
import type { Request } from "express";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import type { LibraryDatabase } from "../../database.js";
import type {
  AnnotationDbRow,
  CampaignDbRow,
  CandidateDbRow,
  ChallengeDbRow,
  ConsensusEvaluationResult,
  ConsensusStatus,
  SetDominanceSummary,
} from "../../database/repositories/rlhf-arena.js";

export type { CampaignDbRow, ChallengeDbRow, ConsensusEvaluationResult, ConsensusStatus, SetDominanceSummary };

export const VALID_CHALLENGE_TYPES = new Set<RlhfChallengeType>([
  "pairwise_arena",
  "fix_it_bounty",
  "tolerance_labeling",
]);

export const VALID_CAMPAIGN_CHALLENGE_TYPES = new Set<string>([
  "pairwise_arena",
  "fix_it_bounty",
  "tolerance_labeling",
  "mixed",
]);

export const VALID_CAMPAIGN_STATUSES = new Set<string>(["draft", "active", "paused", "completed", "archived"]);

export const DEFAULT_AI_GOVERNANCE: AiGovernancePolicy = {
  allowRag: true,
  allowPretrain: false,
  allowPosttrain: true,
  tenantScope: "public",
};

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseOptionalPositiveInt(raw: unknown): number | undefined {
  return typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
}

export function isAdminUser(user: Request["user"] | undefined): boolean {
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

export type GateVerifierEngine = "wasm_glr" | "heuristic_fallback";
export type SmtGateEngine = "formal_smt" | "algebraic_rules";

export interface FormalGateDetails {
  unknownsCount?: number | undefined;
  equationsCount?: number | undefined;
  unitsChecked?: number | undefined;
  constraintsChecked?: number | undefined;
  smtEngine?: SmtGateEngine | undefined;
  hasInheritance?: boolean | undefined;
  hasSymbolicLoopOrConnect?: boolean | undefined;
}

export interface FormalGateEvaluationResult extends FormalCertificateSummary {
  verifierEngine: GateVerifierEngine;
  gateDetails?: FormalGateDetails | undefined;
  unknownsCount?: number | undefined;
  equationsCount?: number | undefined;
}

export interface ModelicaWasmParseOutcome {
  ok: boolean;
  diagnostics: string[];
}

type ModelicaParserModule = typeof import("@modelscript/modelica/parser");

let cachedModelicaParser: TreeSitterParser | null = null;
let cachedCollectWasmSyntaxErrors: ModelicaParserModule["collectWasmSyntaxErrors"] | null = null;
let modelicaWarmPromise: Promise<boolean> | null = null;

/**
 * Lazily warms the native `@modelscript/modelica` WASM GLR parser for synchronous Gate 1 verification.
 * Non-blocking and idempotent; returns `true` once the parser is ready.
 */
export function warmModelicaGateParser(): Promise<boolean> {
  if (cachedModelicaParser) {
    return Promise.resolve(true);
  }
  if (!modelicaWarmPromise) {
    modelicaWarmPromise = (async () => {
      try {
        const mod = await import("@modelscript/modelica/parser");
        const req = createRequire(import.meta.url);
        const wasmPath = req.resolve("@modelscript/modelica/parser.tables.bin");
        const { parser } = await mod.createWasmParser(wasmPath);
        cachedModelicaParser = parser;
        cachedCollectWasmSyntaxErrors = mod.collectWasmSyntaxErrors;
        return true;
      } catch {
        modelicaWarmPromise = null;
        return false;
      }
    })();
  }
  return modelicaWarmPromise;
}

/**
 * Synchronously parses Modelica source using the cached WASM GLR parser when warmed.
 * Returns `null` if the parser has not finished loading yet.
 */
export function parseWithCachedModelicaWasm(code: string): ModelicaWasmParseOutcome | null {
  if (!cachedModelicaParser) {
    return null;
  }
  try {
    const tree = cachedModelicaParser.parse(code);
    if (!tree) {
      return { ok: false, diagnostics: ["Gate 1 [WASM GLR]: Parser returned null syntax tree."] };
    }
    try {
      const rootNode = tree.rootNode;
      const hasError = Boolean(rootNode?.hasError);
      const syntaxErrors = hasError && cachedCollectWasmSyntaxErrors ? cachedCollectWasmSyntaxErrors(rootNode, 5) : [];
      if (hasError || syntaxErrors.length > 0) {
        const diags =
          syntaxErrors.length > 0
            ? syntaxErrors.map((err) => `Gate 1 [WASM GLR]: (${err.startLine}:${err.startColumn}) ${err.message}`)
            : ["Gate 1 [WASM GLR]: Syntax error detected by Modelica GLR parser."];
        return { ok: false, diagnostics: diags };
      }
      return { ok: true, diagnostics: [] };
    } finally {
      tree.delete();
    }
  } catch (err) {
    return {
      ok: false,
      diagnostics: [`Gate 1 [WASM GLR]: Parse failed (${err instanceof Error ? err.message : String(err)}).`],
    };
  }
}

function runHeuristicGate1SyntaxCheck(trimmed: string, dialect: string, diagnostics: string[]): boolean {
  let gate1 = true;
  const stack: string[] = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let inString: string | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i++;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (stack.pop() !== pairs[ch]) {
        gate1 = false;
        diagnostics.push(`Gate 1 [Syntax]: Unmatched closing delimiter '${ch}'.`);
        break;
      }
    }
  }
  if (gate1 && inString) {
    gate1 = false;
    diagnostics.push("Gate 1 [Syntax]: Unterminated string literal.");
  }
  if (gate1 && stack.length > 0) {
    gate1 = false;
    diagnostics.push(`Gate 1 [Syntax]: Unclosed delimiter '${stack[stack.length - 1]}'.`);
  }

  // Dialect-specific structural checks
  if (gate1 && dialect === "modelica") {
    gate1 = checkModelicaClassIdentifiers(trimmed, diagnostics);
  }
  return gate1;
}

function checkModelicaClassIdentifiers(trimmed: string, diagnostics: string[]): boolean {
  const cleaned = stripCommentsAndStrings(trimmed);
  const openedNames = Array.from(
    cleaned.matchAll(/\b(?:model|block|class|connector|package|record|function|type)\s+([A-Za-z_]\w*)/g),
  ).map((m) => m[1]!);
  const endNames = Array.from(cleaned.matchAll(/\bend\s+([A-Za-z_]\w*)\s*;/g))
    .map((m) => m[1]!)
    .filter((id) => id !== "for" && id !== "if" && id !== "when" && id !== "while");
  const lastEnd = endNames[endNames.length - 1];
  if (openedNames.length === 0 || !lastEnd) {
    diagnostics.push("Gate 1 [Modelica]: Missing matching 'model <Name> ... end <Name>;' declaration.");
    return false;
  }
  if (!openedNames.includes(lastEnd)) {
    diagnostics.push(`Gate 1 [Modelica]: Identifier mismatch ('${openedNames[0]}' vs 'end ${lastEnd}').`);
    return false;
  }
  return true;
}

const NON_SI_ENGINEERING_UNITS: Record<string, SIUnit> = {
  pu: parseUnit("1")!,
  db: parseUnit("1")!,
  percent: parseUnit("1")!,
  bit: parseUnit("1")!,
  byte: parseUnit("1")!,
  rpm: unitPower(parseUnit("s")!, -1),
  degf: parseUnit("K")!,
  degr: parseUnit("K")!,
  psi: parseUnit("Pa")!,
  atm: parseUnit("Pa")!,
  cal: parseUnit("J")!,
  btu: parseUnit("J")!,
  ft: parseUnit("m")!,
  in: parseUnit("m")!,
  inch: parseUnit("m")!,
  lb: parseUnit("kg")!,
  mph: unitDivide(parseUnit("m")!, parseUnit("s")!),
};

function stripCommentsPreservingStrings(code: string): string {
  if (typeof code !== "string") return "";
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i]!;
    const next = i + 1 < n ? code[i + 1] : "";
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = code[i]!;
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += code[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripCommentsAndStrings(code: string): string {
  if (typeof code !== "string") return "";
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i]!;
    const next = i + 1 < n ? code[i + 1] : "";
    if (ch === '"') {
      i++;
      while (i < n) {
        const c = code[i]!;
        if (c === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === '"') break;
      }
      out += " ";
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripAnnotationBlocks(code: string): string {
  if (typeof code !== "string") return "";
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    if (
      (i === 0 || !/[A-Za-z0-9_]/.test(code[i - 1]!)) &&
      code.startsWith("annotation", i) &&
      (i + 10 >= n || !/[A-Za-z0-9_]/.test(code[i + 10]!))
    ) {
      let j = i + 10;
      while (j < n && /\s/.test(code[j]!)) j++;
      if (j < n && code[j] === "(") {
        let depth = 1;
        j++;
        while (j < n && depth > 0) {
          if (code[j] === "(") depth++;
          else if (code[j] === ")") depth--;
          j++;
        }
        out += " ";
        i = j;
        continue;
      }
    }
    out += code[i]!;
    i++;
  }
  return out;
}

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function splitTopLevel(text: string, sep: string): string[] {
  if (typeof text !== "string") return [];
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === sep && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseQudvUnitExpression(rawUnit: string): {
  ok: boolean;
  siUnit: SIUnit | null;
  reason?: string | undefined;
} {
  const trimmed = rawUnit.trim();
  if (trimmed.length === 0) {
    return { ok: false, siUnit: null, reason: "Empty unit string declared." };
  }
  if (!hasBalancedParens(trimmed)) {
    return { ok: false, siUnit: null, reason: `Unbalanced parentheses in unit expression '${rawUnit}'.` };
  }
  if (/\(\s*\)/.test(trimmed)) {
    return { ok: false, siUnit: null, reason: `Empty parentheses in unit expression '${rawUnit}'.` };
  }
  if (!/^[A-Za-z0-9µ°Ω.%*/^+\-()\s·]+$/.test(trimmed)) {
    return { ok: false, siUnit: null, reason: `Invalid character(s) in unit expression '${rawUnit}'.` };
  }
  if (
    /^[*/.^·]|[*/.^·]$/.test(trimmed) ||
    /(?:\/\/|\*\*|\.\.|··|\^\^|\*\/|\/\*|\/\.|\.\/|\*\^|\^\*|\/\^|\^\/)/.test(trimmed)
  ) {
    return { ok: false, siUnit: null, reason: `Malformed operator syntax in unit expression '${rawUnit}'.` };
  }
  if (/^\d+$/.test(trimmed) && trimmed !== "1") {
    return { ok: false, siUnit: null, reason: `Numeric literal '${rawUnit}' is not a valid SI unit.` };
  }

  const lower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NON_SI_ENGINEERING_UNITS, lower)) {
    return { ok: true, siUnit: NON_SI_ENGINEERING_UNITS[lower]! };
  }

  const parsed = parseUnit(trimmed);
  if (parsed !== null) {
    return { ok: true, siUnit: parsed };
  }

  // Try resolving compound expressions containing known non-SI aliases (e.g. kW/degF, psi/s)
  const replaced = trimmed.replace(/\b([A-Za-z]+)\b/g, (sym) => {
    const l = sym.toLowerCase();
    if (l === "pu" || l === "db" || l === "percent" || l === "bit" || l === "byte") return "1";
    if (l === "rpm") return "Hz";
    if (l === "degf" || l === "degr") return "K";
    if (l === "psi" || l === "atm") return "Pa";
    if (l === "cal" || l === "btu") return "J";
    if (l === "ft" || l === "in" || l === "inch") return "m";
    if (l === "lb") return "kg";
    if (l === "mph") return "m/s";
    return sym;
  });
  const fallbackParsed = replaced !== trimmed ? parseUnit(replaced) : null;
  if (fallbackParsed !== null) {
    return { ok: true, siUnit: fallbackParsed };
  }

  return { ok: false, siUnit: null, reason: `Unrecognized or malformed SI unit expression '${rawUnit}'.` };
}

function inferSimpleExprUnit(expr: string, varUnits: Map<string, SIUnit>): SIUnit | null {
  const s = expr.trim();
  if (!s) return null;
  // Numeric literals are unit-polymorphic in Modelica (§19.1), return null (wildcard)
  if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) return null;
  // Simple identifier
  if (/^[A-Za-z_]\w*$/.test(s)) {
    return varUnits.get(s) ?? null;
  }
  // der(x) -> unit(x) / s
  const derMatch = /^der\s*\(\s*([A-Za-z_]\w*)\s*\)$/.exec(s);
  if (derMatch?.[1]) {
    const inner = varUnits.get(derMatch[1]);
    return inner ? unitDivide(inner, parseUnit("s")!) : null;
  }
  // Strip outer parens
  if (s.startsWith("(") && s.endsWith(")") && hasBalancedParens(s.slice(1, -1))) {
    return inferSimpleExprUnit(s.slice(1, -1), varUnits);
  }
  // Top-level + or - (binary)
  let depth = 0;
  for (let i = s.length - 1; i > 0; i--) {
    const ch = s[i]!;
    if (ch === ")") depth++;
    else if (ch === "(") depth--;
    else if (depth === 0 && (ch === "+" || ch === "-")) {
      const prev = s[i - 1]!;
      if (/[A-Za-z0-9_)\]]/.test(prev) && !/[eE]$/.test(s.slice(0, i))) {
        const lu = inferSimpleExprUnit(s.slice(0, i), varUnits);
        const ru = inferSimpleExprUnit(s.slice(i + 1), varUnits);
        if (lu && ru) {
          return unitsCompatible(lu, ru) ? lu : null;
        }
        return null;
      }
    }
  }
  // Top-level * or /
  depth = 0;
  for (let i = s.length - 1; i > 0; i--) {
    const ch = s[i]!;
    if (ch === ")") depth++;
    else if (ch === "(") depth--;
    else if (depth === 0 && (ch === "*" || ch === "/")) {
      const lu = inferSimpleExprUnit(s.slice(0, i), varUnits);
      const ru = inferSimpleExprUnit(s.slice(i + 1), varUnits);
      if (lu && ru) {
        return ch === "*" ? unitMultiply(lu, ru) : unitDivide(lu, ru);
      }
      return null;
    }
  }
  return null;
}

function runGate2QudvUnitsCheck(
  trimmed: string,
  dialect: string,
  diagnostics: string[],
): { passed: boolean; unitsChecked: number } {
  const withoutComments = stripCommentsPreservingStrings(trimmed);
  let passed = true;
  let unitsChecked = 0;

  // Empty unit="" / unit='' across all dialects
  const unitAttrRe = /\bunit\s*=\s*(["'])([\s\S]*?)\1/gi;
  let um: RegExpExecArray | null;
  while ((um = unitAttrRe.exec(withoutComments)) !== null) {
    unitsChecked++;
    const rawVal = um[2] ?? "";
    if (rawVal.trim().length === 0) {
      passed = false;
      diagnostics.push("Gate 2 [QUDV Units]: Empty unit string declared.");
      continue;
    }
    if (dialect === "modelica" || dialect === "sysml" || dialect === "sysml2" || dialect === "modelscript") {
      const parsed = parseQudvUnitExpression(rawVal);
      if (!parsed.ok) {
        passed = false;
        diagnostics.push(`Gate 2 [QUDV Units]: ${parsed.reason}`);
      }
    }
  }

  if (dialect !== "modelica" && dialect !== "sysml" && dialect !== "sysml2" && dialect !== "modelscript") {
    return { passed, unitsChecked };
  }

  // Also check displayUnit attributes and variable/parameter unit compatibility
  const varUnits = new Map<string, SIUnit>();
  const statements = splitTopLevel(withoutComments, ";");
  for (const rawStmt of statements) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    // Match declarations like: [parameter] Real x(unit="...", displayUnit="...") [= rhs]
    const declRe =
      /(?:^|\s)(?:Real|Integer|attribute\s+[A-Za-z_]\w*\s*:\s*Real)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)(?:\s*=\s*([^"'\n]+(?:"[^"]*")?))?/i;
    const dm = declRe.exec(stmt);
    if (!dm?.[1] || !dm[2]) continue;

    const varName = dm[1];
    const mods = dm[2];
    const bindingRhs = dm[3]?.trim();

    const uMatch = /\bunit\s*=\s*(["'])([\s\S]*?)\1/i.exec(mods);
    const dMatch = /\bdisplayUnit\s*=\s*(["'])([\s\S]*?)\1/i.exec(mods);
    let varUnit: SIUnit | null = null;

    if (uMatch?.[2] !== undefined) {
      const parsed = parseQudvUnitExpression(uMatch[2]);
      if (parsed.ok && parsed.siUnit) {
        varUnit = parsed.siUnit;
        varUnits.set(varName, varUnit);
      }
    }

    if (dMatch?.[2] !== undefined) {
      unitsChecked++;
      const parsedDisp = parseQudvUnitExpression(dMatch[2]);
      if (!parsedDisp.ok) {
        passed = false;
        diagnostics.push(
          `Gate 2 [QUDV Units]: Invalid displayUnit '${dMatch[2]}' on '${varName}': ${parsedDisp.reason}`,
        );
      } else if (varUnit && parsedDisp.siUnit && !unitsCompatible(varUnit, parsedDisp.siUnit)) {
        passed = false;
        diagnostics.push(
          `Gate 2 [QUDV Units]: Incompatible displayUnit '${dMatch[2]}' for '${varName}' with unit '${uMatch?.[2]}'.`,
        );
      }
    }

    if (varUnit && bindingRhs) {
      // Strip trailing Modelica description string if present: `5.0 "desc"`
      const cleanRhs = bindingRhs.replace(/\s+"[^"]*"\s*$/, "").trim();
      // Bracketed unit literal e.g. `5.0 [m]`
      const bracketMatch = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*\[([^\]]+)\]$/.exec(cleanRhs);
      if (bracketMatch?.[1]) {
        const litUnit = parseQudvUnitExpression(bracketMatch[1]);
        if (!litUnit.ok) {
          passed = false;
          diagnostics.push(
            `Gate 2 [QUDV Units]: Invalid bracketed unit literal '[${bracketMatch[1]}]' on '${varName}'.`,
          );
        } else if (litUnit.siUnit && !unitsCompatible(varUnit, litUnit.siUnit)) {
          passed = false;
          diagnostics.push(
            `Gate 2 [QUDV Units]: Incompatible unit literal '[${bracketMatch[1]}]' assigned to '${varName}' (unit='${uMatch?.[2]}').`,
          );
        }
      } else if (/^[A-Za-z_]\w*$/.test(cleanRhs)) {
        const rhsUnit = varUnits.get(cleanRhs);
        if (rhsUnit && !unitsCompatible(varUnit, rhsUnit)) {
          passed = false;
          diagnostics.push(
            `Gate 2 [QUDV Units]: Variable '${varName}' (unit='${uMatch?.[2]}') bound to incompatible variable '${cleanRhs}'.`,
          );
        }
      }
    }
  }

  // Check simple direct equations where both sides have fully resolved explicit SI units
  if (varUnits.size >= 2) {
    const cleanNoStrings = stripAnnotationBlocks(stripCommentsAndStrings(trimmed));
    const eqMatch = /\bequation\b([\s\S]*?)(?:\balgorithm\b|\bend\s+[A-Za-z_]\w*\s*;|$)/i.exec(cleanNoStrings);
    if (eqMatch?.[1]) {
      for (const rawEq of splitTopLevel(eqMatch[1], ";")) {
        const eq = rawEq.trim();
        if (!eq || eq.startsWith("connect(") || eq.startsWith("assert(") || eq.startsWith("for ")) continue;
        const eqIdx = eq.indexOf("=");
        if (
          eqIdx <= 0 ||
          eq[eqIdx - 1] === "<" ||
          eq[eqIdx - 1] === ">" ||
          eq[eqIdx - 1] === "!" ||
          eq[eqIdx + 1] === "="
        ) {
          continue;
        }
        const lhs = eq.slice(0, eqIdx).trim();
        const rhs = eq.slice(eqIdx + 1).trim();
        const lu = inferSimpleExprUnit(lhs, varUnits);
        const ru = inferSimpleExprUnit(rhs, varUnits);
        if (lu && ru && !unitsCompatible(lu, ru)) {
          passed = false;
          diagnostics.push(`Gate 2 [QUDV Units]: Incompatible SI units in equation '${lhs} = ${rhs}'.`);
        }
      }
    }
  }

  return { passed, unitsChecked };
}

function runGate3SmtFeasibilityCheck(
  trimmed: string,
  dialect: string,
  diagnostics: string[],
): { passed: boolean; constraintsChecked: number } {
  const cleaned = stripAnnotationBlocks(stripCommentsAndStrings(trimmed));
  let passed = true;
  let constraintsChecked = 0;

  // 1. Direct assert(false, ...)
  if (/\bassert\s*\(\s*false\b/i.test(cleaned)) {
    passed = false;
    constraintsChecked++;
    diagnostics.push("Gate 3 [SMT]: Contradictory assert(false) detected.");
  }

  // 2. OpenSCAD negative physical geometric dimensions
  if (
    (dialect === "scad" || dialect === "openscad") &&
    /\b(?:wall_thickness|thickness|radius|diameter)\s*=\s*-\s*\d/i.test(cleaned)
  ) {
    passed = false;
    constraintsChecked++;
    diagnostics.push("Gate 3 [SMT/CAD]: Negative physical geometric dimension declared.");
  }

  if (dialect === "modelica" || dialect === "sysml" || dialect === "sysml2" || dialect === "modelscript") {
    // 3. Literal division by zero: `/ 0`, `/ 0.0`, `/ (0)`, `/ (0.0)`
    const divZeroRe =
      /(?<![/*])\/\s*(?:\(\s*0+(?:\.0+)?(?:[eE][+-]?0+)?\s*\)|0+(?:\.0+)?(?:[eE][+-]?0+)?)\s*(?=[;),\n+\-*/\]]|$)/;
    if (divZeroRe.test(cleaned)) {
      passed = false;
      constraintsChecked++;
      diagnostics.push("Gate 3 [SMT]: Literal division by zero detected.");
    }

    // 4. Contradictory min > max bounds inside declaration modifiers (...)
    const modDeclRe = /\b([A-Za-z_]\w*)\s*\(([^()]*)\)/g;
    let mm: RegExpExecArray | null;
    while ((mm = modDeclRe.exec(cleaned)) !== null) {
      const targetName = mm[1]!;
      const modBody = mm[2]!;
      const minMatch = /\bmin\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(modBody);
      const maxMatch = /\bmax\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(modBody);
      if (minMatch?.[1] && maxMatch?.[1]) {
        constraintsChecked++;
        const minVal = Number(minMatch[1]);
        const maxVal = Number(maxMatch[1]);
        if (Number.isFinite(minVal) && Number.isFinite(maxVal) && minVal > maxVal) {
          passed = false;
          diagnostics.push(`Gate 3 [SMT]: Contradictory bounds min=${minVal} > max=${maxVal} on '${targetName}'.`);
        }
      }
    }

    // 5. Negative physical bounds / parameters (thickness < 0, negative R/C/L parameters)
    const stmts = splitTopLevel(cleaned, ";");
    for (const rawStmt of stmts) {
      const stmt = rawStmt
        .trim()
        .replace(/^(?:partial\s+)?(?:model|block|class|connector|package|record|function|type)\s+[A-Za-z_]\w*\s+/i, "")
        .replace(/^(?:public|protected)\s+/i, "");
      if (!stmt) continue;

      const isParam = /\b(?:parameter|constant)\b/.test(stmt);
      const declMatch =
        /^(?:(?:parameter|constant|final|discrete|input|output)\s+)*(?:Real|Integer|attribute\s+[A-Za-z_]\w*\s*:\s*Real)\s+([A-Za-z_]\w*)(?:\s*\([^)]*\))?\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/i.exec(
          stmt,
        );
      if (declMatch?.[1] && declMatch[2]) {
        const name = declMatch[1];
        const val = Number(declMatch[2]);
        const isGeomPositive = /^(?:wall_thickness|thickness|arm_thickness|plate_thickness|radius|diameter)$/i.test(
          name,
        );
        const isPassivePositive =
          isParam &&
          (/^(?:resistance|capacitance|inductance)$/i.test(name) || /^(?:R|C|L)(?:_[A-Za-z0-9]+|\d+)?$/.test(name));
        if ((isGeomPositive || isPassivePositive) && Number.isFinite(val) && val < 0) {
          passed = false;
          constraintsChecked++;
          diagnostics.push(`Gate 3 [SMT]: Invalid negative physical parameter '${name} = ${val}' declared.`);
        }
      }

      // Also catch explicit `thickness < 0` in assertions or max < 0 on thickness
      if (/\b(?:wall_thickness|thickness|radius|diameter)\s*<\s*0\b/i.test(stmt)) {
        passed = false;
        constraintsChecked++;
        diagnostics.push("Gate 3 [SMT]: Negative physical thickness/dimension constraint detected.");
      }
    }
  }

  return { passed, constraintsChecked };
}

type SmtRelOp = "<=" | "<" | ">=" | ">" | "==" | "!=" | "<>";

interface LinearExpr {
  coeffs: Map<string, number>;
  constant: number;
}

const MODELICA_RESERVED_IDENTIFIERS = new Set([
  "true",
  "false",
  "and",
  "or",
  "not",
  "if",
  "then",
  "else",
  "elseif",
  "end",
  "for",
  "loop",
  "when",
  "elsewhen",
  "in",
  "time",
  "der",
  "pre",
  "initial",
  "terminal",
  "noevent",
  "smooth",
  "sample",
  "delay",
]);

function scaleLinearExpr(expr: LinearExpr, factor: number): LinearExpr {
  const coeffs = new Map<string, number>();
  if (factor !== 0) {
    for (const [k, v] of expr.coeffs.entries()) {
      const scaled = v * factor;
      if (Math.abs(scaled) > 1e-12) coeffs.set(k, scaled);
    }
  }
  return { coeffs, constant: expr.constant * factor };
}

function addLinearExpr(a: LinearExpr, b: LinearExpr, sign = 1): LinearExpr {
  const coeffs = new Map<string, number>(a.coeffs);
  for (const [k, v] of b.coeffs.entries()) {
    const sum = (coeffs.get(k) ?? 0) + sign * v;
    if (Math.abs(sum) > 1e-12) coeffs.set(k, sum);
    else coeffs.delete(k);
  }
  return { coeffs, constant: a.constant + sign * b.constant };
}

function parseLinearExpr(raw: string): LinearExpr | null {
  const input = raw.trim();
  if (!input) return null;

  type LinTok =
    | { kind: "num"; val: number }
    | { kind: "id"; val: string }
    | { kind: "op"; val: string }
    | { kind: "paren"; val: "(" | ")" };

  const toks: LinTok[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      toks.push({ kind: "paren", val: ch });
      i++;
      continue;
    }
    if ("+-*/".includes(ch)) {
      toks.push({ kind: "op", val: ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < input.length && /[0-9]/.test(input[i + 1]!))) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(input.slice(i));
      if (!m) return null;
      const num = Number(m[0]);
      if (!Number.isFinite(num)) return null;
      toks.push({ kind: "num", val: num });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/.exec(input.slice(i));
      if (!m) return null;
      const ident = m[0];
      if (MODELICA_RESERVED_IDENTIFIERS.has(ident.toLowerCase())) {
        return null;
      }
      toks.push({ kind: "id", val: ident });
      i += ident.length;
      continue;
    }
    return null;
  }

  if (toks.length === 0) return null;
  let pos = 0;
  const peek = (): LinTok | undefined => toks[pos];
  const consume = (): LinTok | undefined => toks[pos++];

  const parseAdd = (): LinearExpr | null => {
    let left = parseMul();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()!.val === "+" || peek()!.val === "-")) {
      const op = consume()!.val;
      const right = parseMul();
      if (!right) return null;
      left = addLinearExpr(left, right, op === "+" ? 1 : -1);
    }
    return left;
  };

  const parseMul = (): LinearExpr | null => {
    let left = parseUnary();
    if (!left) return null;
    while (peek()?.kind === "op" && (peek()!.val === "*" || peek()!.val === "/")) {
      const op = consume()!.val;
      const right = parseUnary();
      if (!right) return null;
      if (op === "*") {
        if (left.coeffs.size === 0) {
          left = scaleLinearExpr(right, left.constant);
        } else if (right.coeffs.size === 0) {
          left = scaleLinearExpr(left, right.constant);
        } else {
          return null;
        }
      } else {
        if (right.coeffs.size !== 0 || Math.abs(right.constant) <= 1e-18) {
          return null;
        }
        left = scaleLinearExpr(left, 1 / right.constant);
      }
    }
    return left;
  };

  const parseUnary = (): LinearExpr | null => {
    if (peek()?.kind === "op" && (peek()!.val === "+" || peek()!.val === "-")) {
      const op = consume()!.val;
      const inner = parseUnary();
      if (!inner) return null;
      return op === "-" ? scaleLinearExpr(inner, -1) : inner;
    }
    return parsePrimary();
  };

  const parsePrimary = (): LinearExpr | null => {
    const t = peek();
    if (!t) return null;
    if (t.kind === "num") {
      consume();
      return { coeffs: new Map(), constant: t.val };
    }
    if (t.kind === "id") {
      consume();
      // Reject function call syntax foo(...)
      if (peek()?.kind === "paren" && peek()!.val === "(") {
        return null;
      }
      return { coeffs: new Map([[t.val, 1]]), constant: 0 };
    }
    if (t.kind === "paren" && t.val === "(") {
      consume();
      const inner = parseAdd();
      const close = consume();
      if (!inner || close?.kind !== "paren" || close.val !== ")") return null;
      return inner;
    }
    return null;
  };

  const root = parseAdd();
  if (!root || pos !== toks.length) return null;
  return root;
}

function splitTopLevelLogicalAnd(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (i === 0 || !/[A-Za-z0-9_]/.test(expr[i - 1]!))) {
      if (
        expr.slice(i, i + 3).toLowerCase() === "and" &&
        (i + 3 >= expr.length || !/[A-Za-z0-9_]/.test(expr[i + 3]!))
      ) {
        parts.push(expr.slice(start, i).trim());
        start = i + 3;
        i += 2;
      }
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function findTopLevelComparison(expr: string): { lhs: string; op: SmtRelOp; rhs: string } | null {
  let depth = 0;
  let foundIdx = -1;
  let foundOp: SmtRelOp | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (ch === "(" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    const two = expr.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "==" || two === "<>" || two === "!=") {
      if (foundIdx !== -1) return null;
      foundIdx = i;
      foundOp = two;
      i++;
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (foundIdx !== -1) return null;
      foundIdx = i;
      foundOp = ch;
    }
  }
  if (foundIdx <= 0 || !foundOp) return null;
  return {
    lhs: expr.slice(0, foundIdx).trim(),
    op: foundOp,
    rhs: expr.slice(foundIdx + foundOp.length).trim(),
  };
}

function findTopLevelEqAssign(stmt: string): { lhs: string; rhs: string } | null {
  let depth = 0;
  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i]!;
    if (ch === "(" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && ch === "=") {
      const prev = i > 0 ? stmt[i - 1] : "";
      const next = i + 1 < stmt.length ? stmt[i + 1] : "";
      if (prev !== "<" && prev !== ">" && prev !== "!" && prev !== "=" && next !== "=") {
        const lhs = stmt.slice(0, i).trim();
        const rhs = stmt.slice(i + 1).trim();
        if (lhs && rhs) return { lhs, rhs };
        return null;
      }
    }
  }
  return null;
}

function extractBalancedParenCalls(source: string, fnName: string): string[] {
  const results: string[] = [];
  const re = new RegExp(`\\b${fnName}\\s*\\(`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    let j = m.index + m[0].length;
    let depth = 1;
    const argStart = j;
    while (j < source.length && depth > 0) {
      if (source[j] === "(") depth++;
      else if (source[j] === ")") depth--;
      j++;
    }
    if (depth === 0) {
      results.push(source.slice(argStart, j - 1));
    }
  }
  return results;
}

function flipSmtOp(op: SmtRelOp): SmtRelOp {
  switch (op) {
    case "<=":
      return ">=";
    case "<":
      return ">";
    case ">=":
      return "<=";
    case ">":
      return "<";
    default:
      return op;
  }
}

function evaluateConstantLinear(raw: string): number | null {
  const lin = parseLinearExpr(raw);
  if (!lin || lin.coeffs.size > 0) return null;
  return lin.constant;
}

function checkConstantComparison(op: SmtRelOp, rhs: number): boolean {
  const eps = 1e-12 * Math.max(1, Math.abs(rhs));
  switch (op) {
    case "<=":
      return 0 <= rhs + eps;
    case "<":
      return 0 < rhs - eps;
    case ">=":
      return 0 >= rhs - eps;
    case ">":
      return 0 > rhs + eps;
    case "==":
      return Math.abs(rhs) <= eps;
    case "!=":
    case "<>":
      return Math.abs(rhs) > eps;
  }
}

function runFormalSmtGate3Feasibility(
  trimmed: string,
  dialect: string,
  diagnostics: string[],
  emitDiagnostics: boolean,
): { passed: boolean; constraintsAdded: number; smtEngine: SmtGateEngine } {
  if (dialect !== "modelica" && dialect !== "sysml" && dialect !== "sysml2" && dialect !== "modelscript") {
    return { passed: true, constraintsAdded: 0, smtEngine: "algebraic_rules" };
  }

  const cleaned = stripAnnotationBlocks(stripCommentsAndStrings(trimmed));
  const coordinator = new SemanticTheoryCoordinator();
  coordinator.registerOracle(new ConstraintTheoryOracle());

  let constraintsAdded = 0;
  let immediateUnsatReason: string | null = null;

  const assertLinearRelation = (lhs: LinearExpr, op: SmtRelOp, rhs: LinearExpr): void => {
    const diff = addLinearExpr(lhs, rhs, -1);
    const rhsVal = -diff.constant;
    const entries = Array.from(diff.coeffs.entries()).filter(([, c]) => Math.abs(c) > 1e-12);
    constraintsAdded++;

    if (entries.length === 0) {
      if (!checkConstantComparison(op, rhsVal) && !immediateUnsatReason) {
        immediateUnsatReason = `Constant constraint '0 ${op} ${rhsVal}' is unsatisfiable.`;
      }
      return;
    }

    if (entries.length === 1) {
      const [varName, coeff] = entries[0]!;
      const normOp = coeff < 0 ? flipSmtOp(op) : op;
      const boundVal = rhsVal / coeff;
      const oracleOp = normOp === "<>" ? "!=" : normOp;
      coordinator.assertLiteral({
        predicate: "bound",
        args: [varName, oracleOp, boundVal],
        domain: "constraint",
      });
      return;
    }

    if (entries.length === 2 && Math.abs(rhsVal) <= 1e-12) {
      const [v1, k1] = entries[0]!;
      const [v2, k2] = entries[1]!;
      if (op === "==" && Math.abs(k1 + k2) <= 1e-12) {
        coordinator.assertLiteral({
          predicate: "equal",
          args: [v1, v2],
          domain: "constraint",
        });
      } else if ((op === "!=" || op === "<>") && Math.abs(k1 + k2) <= 1e-12) {
        coordinator.assertLiteral({
          predicate: "notEqual",
          args: [v1, v2],
          domain: "constraint",
        });
        return;
      }
    }

    if (op !== "!=" && op !== "<>") {
      const coeffsObj: Record<string, number> = {};
      for (const [k, v] of entries) {
        coeffsObj[k] = v;
      }
      coordinator.assertLiteral({
        predicate: "hyperplane",
        args: [{ coeffs: coeffsObj, op, rhs: rhsVal }],
        domain: "constraint",
      });
    }
  };

  // Split Modelica sections to separate declarations from top-level equation bodies
  const sectionRe = /\b(initial\s+equation|initial\s+algorithm|equation|algorithm)\b/gi;
  const markers: Array<{ kind: string; index: number; end: number }> = [];
  let sm: RegExpExecArray | null;
  while ((sm = sectionRe.exec(cleaned)) !== null) {
    markers.push({
      kind: sm[1]!.toLowerCase().replace(/\s+/g, " "),
      index: sm.index,
      end: sm.index + sm[0].length,
    });
  }

  const declChunk = markers.length > 0 ? cleaned.slice(0, markers[0]!.index) : cleaned;
  const equationChunks: string[] = [];
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    if (cur.kind !== "equation") continue;
    const end = i + 1 < markers.length ? markers[i + 1]!.index : cleaned.length;
    equationChunks.push(cleaned.slice(cur.end, end));
  }

  // 1. Extract intervals, Integer domains, and bindings from declarations
  for (const rawStmt of splitTopLevel(declChunk, ";")) {
    const stmt = rawStmt
      .trim()
      .replace(/^(?:partial\s+)?(?:model|block|class|connector|package|record|function|type)\s+[A-Za-z_]\w*\s+/i, "")
      .replace(/^(?:public|protected)\s+/i, "")
      .trim();
    if (!stmt || /^(?:import|extends|end|within)\b/i.test(stmt)) continue;

    const declMatch =
      /^((?:(?:replaceable|inner|outer|redeclare|final|parameter|constant|flow|stream|discrete|output|input)\s+)*)(Real|Integer|(?:Modelica\.)?(?:Units\.SI|SIunits)\.[A-Za-z_]\w*)\b([\s\S]+)$/.exec(
        stmt,
      );
    if (!declMatch) continue;
    const baseType = declMatch[2]!;
    let rest = (declMatch[3] ?? "").trim();
    if (rest.startsWith("[")) {
      const closeB = rest.indexOf("]");
      if (closeB >= 0) rest = rest.slice(closeB + 1).trim();
    }

    for (const rawItem of splitTopLevel(rest, ",")) {
      const item = rawItem.trim();
      if (!item) continue;
      const itemMatch = /^([A-Za-z_]\w*)(?:\s*\(([^()]*)\))?(?:\s*=\s*([\s\S]+))?$/.exec(item);
      if (!itemMatch?.[1]) continue;
      const varName = itemMatch[1];
      const modBody = itemMatch[2];
      const rhsRaw = itemMatch[3];

      if (baseType === "Integer") {
        coordinator.assertLiteral({
          predicate: "integer",
          args: [varName],
          domain: "constraint",
        });
      }

      if (modBody) {
        let minVal = -Infinity;
        let maxVal = Infinity;
        let hasBound = false;
        for (const modPart of splitTopLevel(modBody, ",")) {
          const kv = /^\s*(min|max)\s*=\s*([\s\S]+)$/.exec(modPart);
          if (!kv?.[1] || !kv[2]) continue;
          const num = evaluateConstantLinear(kv[2]);
          if (num !== null) {
            if (kv[1] === "min") {
              minVal = Math.max(minVal, num);
              hasBound = true;
            } else {
              maxVal = Math.min(maxVal, num);
              hasBound = true;
            }
          }
        }
        if (hasBound) {
          constraintsAdded++;
          coordinator.assertLiteral({
            predicate: "interval",
            args: [varName, minVal, maxVal],
            domain: "constraint",
          });
        }
      }

      if (rhsRaw) {
        const rhsLin = parseLinearExpr(rhsRaw);
        if (rhsLin) {
          assertLinearRelation({ coeffs: new Map([[varName, 1]]), constant: 0 }, "==", rhsLin);
        }
      }
    }
  }

  // 2. Extract constraints from assert(cond, ...) calls anywhere in source
  for (const assertArgsRaw of extractBalancedParenCalls(cleaned, "assert")) {
    const args = splitTopLevel(assertArgsRaw, ",");
    const condRaw = args[0]?.trim();
    if (!condRaw) continue;
    for (const rawConj of splitTopLevelLogicalAnd(condRaw)) {
      let conj = rawConj.trim();
      while (conj.startsWith("(") && conj.endsWith(")") && hasBalancedParens(conj.slice(1, -1))) {
        conj = conj.slice(1, -1).trim();
      }
      if (!conj) continue;
      if (/^false$/i.test(conj)) {
        constraintsAdded++;
        if (!immediateUnsatReason) {
          immediateUnsatReason = "Contradictory assert(false) detected.";
        }
        continue;
      }
      const cmp = findTopLevelComparison(conj);
      if (!cmp) continue;
      const lhsLin = parseLinearExpr(cmp.lhs);
      const rhsLin = parseLinearExpr(cmp.rhs);
      if (lhsLin && rhsLin) {
        assertLinearRelation(lhsLin, cmp.op, rhsLin);
      }
    }
  }

  // 3. Extract invariant equalities & inequalities from top-level equation sections
  for (const eqBody of equationChunks) {
    const topLevelOnly = eqBody
      .replace(/\bfor\b[\s\S]*?\bend\s+for\s*;/gi, ";")
      .replace(/\bif\b[\s\S]*?\bend\s+if\s*;/gi, ";")
      .replace(/\bwhen\b[\s\S]*?\bend\s+when\s*;/gi, ";");

    for (const rawEq of splitTopLevel(topLevelOnly, ";")) {
      const eq = rawEq.trim();
      if (!eq || /^end\s+[A-Za-z_]\w*$/i.test(eq)) continue;
      if (/^(?:connect|assert|terminate|reinit)\s*\(/i.test(eq)) continue;
      if (/\b(?:der|pre|delay|sample|initial|terminal|noEvent|smooth)\s*\(/i.test(eq) || /\btime\b/.test(eq)) {
        continue;
      }

      const cmp = findTopLevelComparison(eq);
      if (cmp) {
        const lhsLin = parseLinearExpr(cmp.lhs);
        const rhsLin = parseLinearExpr(cmp.rhs);
        if (lhsLin && rhsLin) {
          assertLinearRelation(lhsLin, cmp.op, rhsLin);
        }
        continue;
      }

      const eqAssign = findTopLevelEqAssign(eq);
      if (eqAssign) {
        const lhsLin = parseLinearExpr(eqAssign.lhs);
        const rhsLin = parseLinearExpr(eqAssign.rhs);
        if (lhsLin && rhsLin) {
          assertLinearRelation(lhsLin, "==", rhsLin);
        }
      }
    }
  }

  if (immediateUnsatReason) {
    if (emitDiagnostics) {
      diagnostics.push(`Gate 3 [Formal SMT]: ${immediateUnsatReason}`);
    }
    return { passed: false, constraintsAdded, smtEngine: "formal_smt" };
  }

  if (constraintsAdded > 0) {
    const satRes = coordinator.checkSat();
    if (!satRes.isSat) {
      if (emitDiagnostics) {
        diagnostics.push(
          `Gate 3 [Formal SMT]: ${satRes.conflict?.explanation ?? "Unsatisfiable constraint system detected."}`,
        );
      }
      return { passed: false, constraintsAdded, smtEngine: "formal_smt" };
    }
  }

  return { passed: true, constraintsAdded, smtEngine: "formal_smt" };
}

function countEquationsInBlock(
  blockBody: string,
  varDims: Map<string, number>,
): { count: number; hasConnect: boolean; hasSymbolicFor: boolean } {
  let count = 0;
  let hasConnect = false;
  let hasSymbolicFor = false;

  // Handle `for <idx> in <range> loop ... end for;` blocks first
  let residual = blockBody;
  const forRe = /\bfor\s+[A-Za-z_]\w*\s+in\s+([^;\n]+?)\s+loop\b([\s\S]*?)\bend\s+for\s*;/gi;
  residual = residual.replace(forRe, (_full, rangeExpr: string, innerBody: string) => {
    const inner = countEquationsInBlock(innerBody, varDims);
    if (inner.hasConnect) hasConnect = true;
    if (inner.hasSymbolicFor) hasSymbolicFor = true;

    const litRange = /^\s*(-?\d+)\s*:\s*(-?\d+)\s*$/.exec(rangeExpr);
    if (litRange?.[1] && litRange[2]) {
      const start = Number(litRange[1]);
      const end = Number(litRange[2]);
      const iters = end >= start ? end - start + 1 : 0;
      count += iters * Math.max(1, inner.count);
    } else {
      hasSymbolicFor = true;
      count += Math.max(1, inner.count);
    }
    return ";";
  });

  // Handle `if ... then ... [elseif ... then ...] [else ...] end if;` blocks conservatively
  const ifRe = /\bif\b[\s\S]*?\bthen\b([\s\S]*?)(?:\belseif\b[\s\S]*?|\belse\b[\s\S]*?)?\bend\s+if\s*;/gi;
  residual = residual.replace(ifRe, (_full, thenBranch: string) => {
    const branchBody = thenBranch.split(/\b(?:elseif|else)\b/i)[0] ?? thenBranch;
    const inner = countEquationsInBlock(branchBody, varDims);
    if (inner.hasConnect) hasConnect = true;
    if (inner.hasSymbolicFor) hasSymbolicFor = true;
    count += Math.max(1, inner.count);
    return ";";
  });

  // Handle `when ... then ... end when;` blocks (event equations)
  const whenRe = /\bwhen\b[\s\S]*?\bthen\b([\s\S]*?)\bend\s+when\s*;/gi;
  residual = residual.replace(whenRe, () => ";");

  for (const rawStmt of splitTopLevel(residual, ";")) {
    const stmt = rawStmt.trim();
    if (!stmt || /^end\s+[A-Za-z_]\w*$/i.test(stmt)) continue;
    if (/^(?:assert|terminate|reinit)\s*\(/i.test(stmt)) continue;
    if (/^connect\s*\(/i.test(stmt)) {
      hasConnect = true;
      count += 1;
      continue;
    }
    const eqIdx = stmt.indexOf("=");
    if (
      eqIdx > 0 &&
      stmt[eqIdx - 1] !== "<" &&
      stmt[eqIdx - 1] !== ">" &&
      stmt[eqIdx - 1] !== "!" &&
      stmt[eqIdx + 1] !== "="
    ) {
      const lhs = stmt.slice(0, eqIdx).trim();
      const dim = varDims.get(lhs);
      count += dim !== undefined && dim > 1 ? dim : 1;
    }
  }

  return { count, hasConnect, hasSymbolicFor };
}

function runGate4DaeBalanceCheck(
  trimmed: string,
  dialect: string,
  gate1: boolean,
  gate3: boolean,
  diagnostics: string[],
): {
  passed: boolean;
  cadClearance?: boolean | undefined;
  unknownsCount?: number | undefined;
  equationsCount?: number | undefined;
  hasInheritance?: boolean | undefined;
  hasSymbolicLoopOrConnect?: boolean | undefined;
} {
  if (!gate1) {
    return { passed: false };
  }

  if (dialect === "scad" || dialect === "openscad" || dialect === "step" || dialect === "urdf") {
    const hasGeometry =
      /\b(?:cube|sphere|cylinder|linear_extrude|rotate_extrude|polyhedron|hull|union|difference|intersection|ADVANCED_FACE|MANIFOLD_SOLID_BREP|<geometry|<link)\b/i.test(
        trimmed,
      );
    const cadClearance = gate1 && gate3 && hasGeometry;
    if (!hasGeometry) {
      diagnostics.push("Gate 4 [CAD Manifold]: No solid geometry primitive or B-Rep entity found.");
    }
    return { passed: cadClearance, cadClearance };
  }

  if (dialect !== "modelica") {
    return { passed: true };
  }

  const clean = stripAnnotationBlocks(stripCommentsAndStrings(trimmed));
  const nonDaeKind = /^\s*(?:partial\s+(?:model|block|class)|package|function|record|connector|type)\b/i.test(clean);
  const hasInheritance = /\bextends\b/.test(clean);

  // Split sections into declaration chunks, non-initial equation bodies, and algorithm flag
  const sectionRe = /\b(initial\s+equation|initial\s+algorithm|equation|algorithm)\b/gi;
  const markers: { kind: string; index: number; end: number }[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = sectionRe.exec(clean)) !== null) {
    markers.push({
      kind: sm[1]!.toLowerCase().replace(/\s+/g, " "),
      index: sm.index,
      end: sm.index + sm[0].length,
    });
  }

  const declChunks: string[] = [];
  const equationBodies: string[] = [];
  let hasAlgorithm = false;

  if (markers.length === 0) {
    declChunks.push(clean);
  } else {
    declChunks.push(clean.slice(0, markers[0]!.index));
    for (let i = 0; i < markers.length; i++) {
      const cur = markers[i]!;
      const bodyEnd = i + 1 < markers.length ? markers[i + 1]!.index : clean.length;
      const body = clean.slice(cur.end, bodyEnd);
      if (cur.kind === "equation") {
        equationBodies.push(body);
      } else if (cur.kind === "algorithm") {
        hasAlgorithm = true;
      }
      // `initial equation` and `initial algorithm` are intentionally excluded
    }
  }

  // Extract integer parameter values so `Real x[N]` resolves when N is a known parameter
  const intParams = new Map<string, number>();
  const allDeclText = declChunks.join("\n");
  const intParamRe = /\b(?:parameter|constant)\s+Integer\s+([A-Za-z_]\w*)(?:\s*\([^)]*\))?\s*=\s*(\d+)\b/g;
  let ipm: RegExpExecArray | null;
  while ((ipm = intParamRe.exec(allDeclText)) !== null) {
    if (ipm[1] && ipm[2]) {
      intParams.set(ipm[1], Number(ipm[2]));
    }
  }

  const resolveDim = (rawDim: string | undefined): number => {
    if (!rawDim) return 1;
    const parts = rawDim
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) return 1;
    let total = 1;
    for (const part of parts) {
      if (/^\d+$/.test(part)) {
        total *= Math.max(1, Number(part));
      } else if (intParams.has(part)) {
        total *= Math.max(1, intParams.get(part)!);
      }
    }
    return total;
  };

  let unknownsCount = 0;
  let bindingEquations = 0;
  const varDims = new Map<string, number>();

  for (const rawStmt of splitTopLevel(allDeclText, ";")) {
    let stmt = rawStmt.trim();
    if (!stmt) continue;
    stmt = stmt
      .replace(/^(?:partial\s+)?(?:model|block|class|connector|package|record|function|type)\s+[A-Za-z_]\w*\s+/i, "")
      .replace(/^(?:public|protected)\s+/i, "")
      .trim();
    if (!stmt || /^(?:import|extends|end)\b/.test(stmt)) continue;

    const typeMatch =
      /^((?:(?:replaceable|inner|outer|redeclare|final|parameter|constant|flow|stream|discrete|output|input)\s+)*)(?:Real|(?:Modelica\.)?(?:Units\.SI|SIunits)\.[A-Za-z_]\w*)\b([\s\S]*)$/.exec(
        stmt,
      );
    if (!typeMatch) continue;

    const prefixes = typeMatch[1] ?? "";
    if (/\b(?:parameter|constant|input)\b/.test(prefixes)) {
      continue;
    }

    let rest = (typeMatch[2] ?? "").trim();
    let typeLevelDim = 1;
    const prefixDimMatch = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(rest);
    if (prefixDimMatch) {
      typeLevelDim = resolveDim(prefixDimMatch[1]);
      rest = (prefixDimMatch[2] ?? "").trim();
    }

    for (const rawItem of splitTopLevel(rest, ",")) {
      const item = rawItem.trim();
      if (!item) continue;

      // Check for top-level binding equation (`=` outside parentheses/brackets)
      let pDepth = 0;
      let bDepth = 0;
      let bindingIdx = -1;
      for (let i = 0; i < item.length; i++) {
        const ch = item[i]!;
        if (ch === "(") pDepth++;
        else if (ch === ")" && pDepth > 0) pDepth--;
        else if (ch === "[") bDepth++;
        else if (ch === "]" && bDepth > 0) bDepth--;
        else if (ch === "=" && pDepth === 0 && bDepth === 0) {
          bindingIdx = i;
          break;
        }
      }
      if (bindingIdx > 0) {
        bindingEquations += 1;
      }

      const lhsPart = (bindingIdx >= 0 ? item.slice(0, bindingIdx) : item).replace(/\([^)]*\)/g, "").trim();
      const nameAndDim = /^([A-Za-z_]\w*)(?:\s*\[([^\]]+)\])?/.exec(lhsPart);
      if (nameAndDim?.[1]) {
        const dim = typeLevelDim * resolveDim(nameAndDim[2]);
        unknownsCount += dim;
        varDims.set(nameAndDim[1], dim);
      }
    }
  }

  let explicitEquations = 0;
  let hasConnect = false;
  let hasSymbolicFor = false;
  for (const eqBody of equationBodies) {
    const res = countEquationsInBlock(eqBody, varDims);
    explicitEquations += res.count;
    if (res.hasConnect) hasConnect = true;
    if (res.hasSymbolicFor) hasSymbolicFor = true;
  }

  const equationsCount = explicitEquations + bindingEquations;
  const hasSymbolicLoopOrConnect = hasConnect || hasSymbolicFor;

  if (nonDaeKind || unknownsCount === 0 || hasInheritance || hasAlgorithm) {
    return {
      passed: true,
      unknownsCount,
      equationsCount,
      hasInheritance,
      hasSymbolicLoopOrConnect,
    };
  }

  if (hasSymbolicLoopOrConnect && equationsCount > 0) {
    return {
      passed: true,
      unknownsCount,
      equationsCount,
      hasInheritance,
      hasSymbolicLoopOrConnect,
    };
  }

  const balanced = equationsCount === unknownsCount;
  if (!balanced) {
    if (equationsCount === 0) {
      diagnostics.push(`Gate 4 [DAE Balance]: Declared ${unknownsCount} continuous unknown(s) but 0 equations.`);
    } else {
      diagnostics.push(
        `Gate 4 [DAE Balance]: Structurally unbalanced DAE system (${unknownsCount} unknown(s) vs ${equationsCount} equation(s)).`,
      );
    }
  }

  return {
    passed: balanced,
    unknownsCount,
    equationsCount,
    hasInheritance,
    hasSymbolicLoopOrConnect,
  };
}

/**
 * Fast, deterministic 4-gate (+ CAD manifold) formal verifier for RLHF candidates and Fix-It patches.
 * Runs synchronously using the cached Modelica WASM GLR parser when warmed (falling back cleanly to
 * heuristic structural checks while warming) so adversarial crowd/LLM payloads cannot DoS the API.
 */
export function evaluateFormalGatesForCandidate(code: string, dialect: string): FormalGateEvaluationResult {
  const diagnostics: string[] = [];
  const trimmed = (code ?? "").trim();
  const d = (dialect || "modelica").trim().toLowerCase();

  // Gate 1: Real WASM GLR parsing (when warmed for Modelica) or balanced-delimiter heuristic fallback
  let verifierEngine: GateVerifierEngine = "heuristic_fallback";
  let gate1 = trimmed.length > 0;
  if (!gate1) {
    diagnostics.push("Gate 1 [Syntax]: Candidate source is empty.");
  } else if (d === "modelica") {
    if (!cachedModelicaParser) {
      void warmModelicaGateParser();
    }
    const wasmOutcome = parseWithCachedModelicaWasm(trimmed);
    if (wasmOutcome !== null) {
      verifierEngine = "wasm_glr";
      gate1 = wasmOutcome.ok;
      if (!wasmOutcome.ok) {
        diagnostics.push(...wasmOutcome.diagnostics);
      } else {
        gate1 = checkModelicaClassIdentifiers(trimmed, diagnostics);
      }
    } else {
      gate1 = runHeuristicGate1SyntaxCheck(trimmed, d, diagnostics);
    }
  } else {
    gate1 = runHeuristicGate1SyntaxCheck(trimmed, d, diagnostics);
  }

  // Gate 2: QUDV SI-7 unit consistency check
  const gate2Outcome = gate1 ? runGate2QudvUnitsCheck(trimmed, d, diagnostics) : { passed: false, unitsChecked: 0 };
  const gate2 = gate2Outcome.passed;

  // Gate 3: SMT / constraint feasibility
  const gate3Outcome = gate1
    ? runGate3SmtFeasibilityCheck(trimmed, d, diagnostics)
    : { passed: false, constraintsChecked: 0 };
  const gate3 = gate3Outcome.passed;

  // Gate 4: Structural DAE balance / CAD manifold check
  const gate4Outcome = runGate4DaeBalanceCheck(trimmed, d, gate1, gate3, diagnostics);
  const gate4 = gate4Outcome.passed;

  const gateDetails: FormalGateDetails = {
    unitsChecked: gate2Outcome.unitsChecked,
    constraintsChecked: gate3Outcome.constraintsChecked,
    smtEngine: "algebraic_rules",
    ...(gate4Outcome.unknownsCount !== undefined ? { unknownsCount: gate4Outcome.unknownsCount } : {}),
    ...(gate4Outcome.equationsCount !== undefined ? { equationsCount: gate4Outcome.equationsCount } : {}),
    ...(gate4Outcome.hasInheritance !== undefined ? { hasInheritance: gate4Outcome.hasInheritance } : {}),
    ...(gate4Outcome.hasSymbolicLoopOrConnect !== undefined
      ? { hasSymbolicLoopOrConnect: gate4Outcome.hasSymbolicLoopOrConnect }
      : {}),
  };

  return {
    gate1GlrSyntax: gate1,
    gate2QudvUnits: gate2,
    gate3SmtFeasibility: gate3,
    gate4DaeBalance: gate4,
    verifierEngine,
    gateDetails,
    ...(gate4Outcome.unknownsCount !== undefined ? { unknownsCount: gate4Outcome.unknownsCount } : {}),
    ...(gate4Outcome.equationsCount !== undefined ? { equationsCount: gate4Outcome.equationsCount } : {}),
    ...(gate4Outcome.cadClearance !== undefined ? { cadClearance: gate4Outcome.cadClearance } : {}),
    diagnostics,
    verifiedAtIso: new Date().toISOString(),
  };
}

/**
 * Async variant that warms the Modelica WASM GLR parser before evaluating all 4 formal gates
 * and runs formal SMT / interval-constraint feasibility (`SemanticTheoryCoordinator` +
 * `ConstraintTheoryOracle`) for Gate 3, guaranteeing `verifierEngine: "wasm_glr"` for Modelica.
 */
export async function evaluateFormalGatesForCandidateAsync(
  code: string,
  dialect: string,
): Promise<FormalGateEvaluationResult> {
  const d = (dialect || "modelica").trim().toLowerCase();
  if (d === "modelica") {
    await warmModelicaGateParser();
  }
  const cert = evaluateFormalGatesForCandidate(code, dialect);
  if (cert.gate1GlrSyntax && (d === "modelica" || d === "sysml" || d === "sysml2" || d === "modelscript")) {
    const diagnostics = [...cert.diagnostics];
    const smtOutcome = runFormalSmtGate3Feasibility((code ?? "").trim(), d, diagnostics, cert.gate3SmtFeasibility);
    const gate3 = cert.gate3SmtFeasibility && smtOutcome.passed;
    return {
      ...cert,
      gate3SmtFeasibility: gate3,
      gateDetails: {
        ...cert.gateDetails,
        constraintsChecked: (cert.gateDetails?.constraintsChecked ?? 0) + smtOutcome.constraintsAdded,
        smtEngine: smtOutcome.smtEngine,
      },
      diagnostics,
    };
  }
  return cert;
}

export interface RlhfSandboxTelemetry {
  rolloutId: string;
  status: RolloutExecutionStatus;
  fuelUsed: number;
  fuelBudget: number;
  peakMemoryBytes: number;
  memoryLimitBytes: number;
  elapsedMs: number;
  timeoutMs: number;
  circuitState: CircuitBreakerState;
  circuitOpen: boolean;
  deepFormalCheck: boolean;
  retryAfterMs?: number | undefined;
}

/**
 * Shared fuel/memory/timeout-bounded RLVR sandbox executor with per-user anti-DoS circuit breaker.
 */
export const rlhfSandboxExecutor = new SandboxedRolloutExecutor({
  defaultFuelBudget: 200_000,
  defaultMemoryLimitBytes: 16 * 1024 * 1024,
  defaultTimeoutMs: 2_500,
  maxInputBytes: 512 * 1024,
  circuitBreaker: {
    failureThreshold: 5,
    cooldownMs: 30_000,
    slidingWindowMs: 60_000,
    halfOpenSuccessThreshold: 1,
  },
});

export function toSandboxTelemetry<T>(
  report: RolloutExecutionReport<T>,
  deepFormalCheck: boolean,
): RlhfSandboxTelemetry {
  return {
    rolloutId: report.rolloutId,
    status: report.status,
    fuelUsed: report.fuelUsed,
    fuelBudget: report.fuelBudget,
    peakMemoryBytes: report.peakMemoryBytes,
    memoryLimitBytes: report.memoryLimitBytes,
    elapsedMs: report.elapsedMs,
    timeoutMs: report.timeoutMs,
    circuitState: report.circuitState,
    circuitOpen: report.circuitOpen,
    deepFormalCheck,
    ...(report.retryAfterMs !== undefined ? { retryAfterMs: report.retryAfterMs } : {}),
  };
}

export async function runSandboxedFormalCheck(
  executor: SandboxedRolloutExecutor,
  params: {
    code: string;
    dialect: string;
    tenantId: string;
    rolloutId: string;
    deepFormalCheck: boolean;
    uri: string;
  },
): Promise<RolloutExecutionReport<FormalCertificateSummary>> {
  const { code, dialect, tenantId, rolloutId, deepFormalCheck, uri } = params;
  return executor.execute<FormalCertificateSummary>(
    {
      tenantId,
      rolloutId,
      inputPayload: code,
    },
    (ctx: SandboxContext) => {
      ctx.checkDeadline("formal-gate-start");
      const sourceBytes = Buffer.byteLength(code, "utf8");
      const baseFuel = Math.max(10, Math.ceil(code.length / 4));
      ctx.consumeFuel(baseFuel, "formal-gate-scan");

      const workspaceBytes = Math.max(1024, sourceBytes * 2);
      ctx.allocateBytes(workspaceBytes, "formal-gate-workspace");
      try {
        const cert = evaluateFormalGatesForCandidate(code, dialect);
        if (deepFormalCheck && cert.gate1GlrSyntax) {
          ctx.checkDeadline("deep-formal-check");
          const deepFuel = Math.max(25, Math.ceil(code.length / 2));
          ctx.consumeFuel(deepFuel, "deep-formal-check");

          const diagnostics = [...cert.diagnostics];
          const gate2 = cert.gate2QudvUnits;
          let gate3 = cert.gate3SmtFeasibility;
          let gate4 = cert.gate4DaeBalance;

          if (/\b(?:NaN|Infinity|-Infinity)\b/.test(stripCommentsAndStrings(code))) {
            gate3 = false;
            diagnostics.push("Gate 3 [Deep SMT]: Non-finite numeric literal (NaN/Infinity) detected.");
          }

          const hg = compileRelationalHypergraph({
            source: code,
            uri,
            dialect,
            formalCert: cert,
          });
          ctx.consumeFuel(Math.max(10, hg.tokenIds.length), "deep-hypergraph-check");
          if (
            hg.tokenIds.length !== hg.groupIds.length ||
            hg.tokenIds.length !== hg.relTypeIds.length ||
            hg.tokenIds.length !== hg.relSigns.length
          ) {
            gate4 = false;
            diagnostics.push("Gate 4 [Deep Hypergraph]: Relational hypergraph column alignment mismatch.");
          }

          return {
            ...cert,
            gate2QudvUnits: gate2,
            gate3SmtFeasibility: gate3,
            gate4DaeBalance: gate4,
            diagnostics,
          };
        }
        return cert;
      } finally {
        ctx.releaseBytes(workspaceBytes, "formal-gate-workspace");
      }
    },
  );
}

/**
 * Idempotently ensures Migration 0012 tables & columns exist on `database.db`,
 * matching `0012_annotation_campaigns_and_consensus.ts` so routes work seamlessly
 * both before and after migration registration.
 */
export function ensureAnnotationCampaignSchema(database: LibraryDatabase): void {
  database.rlhfArena.ensureAnnotationCampaignSchema();
}

export function passesAllFormalGates(cert: FormalCertificateSummary | null | undefined): boolean {
  if (!cert) return false;
  return Boolean(cert.gate1GlrSyntax && cert.gate2QudvUnits && cert.gate3SmtFeasibility && cert.gate4DaeBalance);
}

function countFailedFormalGates(cert: FormalCertificateSummary | null | undefined): number {
  if (!cert) return 4;
  let failed = 0;
  if (!cert.gate1GlrSyntax) failed++;
  if (!cert.gate2QudvUnits) failed++;
  if (!cert.gate3SmtFeasibility) failed++;
  if (!cert.gate4DaeBalance) failed++;
  return failed;
}

/**
 * Computes queue priority score for an RLHF challenge.
 * Strictly increases for wider Zonotope `deltaTTrigger` uncertainty and formal gate failures/ambiguity.
 */
export function computeChallengePriorityScore(params: {
  deltaTTrigger?: number | null | undefined;
  challengeType: RlhfChallengeType;
  candidates?: { formalCert: FormalCertificateSummary }[] | undefined;
  sourceCode?: string | null | undefined;
  dialect?: string | undefined;
}): number {
  let score = 1.0;

  if (typeof params.deltaTTrigger === "number" && Number.isFinite(params.deltaTTrigger) && params.deltaTTrigger > 0) {
    score += Math.min(20.0, params.deltaTTrigger * 5.0);
  }

  const cands = params.candidates ?? [];
  if (cands.length > 0) {
    let totalFailedGates = 0;
    let passingCount = 0;
    for (const c of cands) {
      const failed = countFailedFormalGates(c.formalCert);
      totalFailedGates += failed;
      if (failed === 0) passingCount++;
    }
    score += Math.min(8.0, totalFailedGates * 0.75);

    if (cands.length >= 2) {
      if (passingCount === 0) {
        // All candidates failed formal checks -> highest triage priority
        score += 2.5;
      } else if (passingCount === cands.length) {
        // Formal gates cannot distinguish candidates -> high epistemic uncertainty
        score += 1.5;
      }
    }
  } else if (params.sourceCode && params.sourceCode.trim()) {
    const srcCert = evaluateFormalGatesForCandidate(params.sourceCode, params.dialect ?? "modelica");
    const failed = countFailedFormalGates(srcCert);
    if (failed > 0) {
      score += 1.5 + failed * 0.5;
    }
  }

  return Number(score.toFixed(4));
}

/**
 * Deterministic per-(user, challenge) Fisher-Yates shuffle producing blind A/B presentation indices.
 */
export function computeBlindPresentationOrder(userId: number, challengeId: number, candidateCount: number): number[] {
  const order = Array.from({ length: Math.max(0, candidateCount) }, (_, idx) => idx);
  if (order.length <= 1) return order;

  for (let i = order.length - 1; i > 0; i--) {
    const digest = crypto.createHash("sha256").update(`blind-ab:v1:${userId}:${challengeId}:${i}`).digest();
    const rand = digest.readUInt32BE(0);
    const j = rand % (i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  return order;
}

/**
 * Set-Aware Consensus Engine:
 * Evaluates weighted annotator agreement alongside formal 4-gate Set Dominance.
 */
export function evaluateSetAwareConsensus(params: {
  challenge: ChallengeDbRow;
  candidates: CandidateDbRow[];
  annotations: AnnotationDbRow[];
  consensusMinVotes: number;
  agreementThreshold: number;
}): ConsensusEvaluationResult {
  const { challenge, candidates, annotations, consensusMinVotes, agreementThreshold } = params;
  const annotationCount = annotations.length;

  // Determine Formal Set Dominance across candidates
  const passingCandidates = candidates.filter((c) =>
    passesAllFormalGates(safeJsonParse<FormalCertificateSummary | null>(c.formal_cert_json, null)),
  );
  const failingCandidates = candidates.filter(
    (c) => !passesAllFormalGates(safeJsonParse<FormalCertificateSummary | null>(c.formal_cert_json, null)),
  );
  const hasFormalDominance = passingCandidates.length === 1 && failingCandidates.length >= 1;
  const dominantCandidateId = hasFormalDominance ? passingCandidates[0]!.id : null;

  if (challenge.challenge_type === "pairwise_arena" && candidates.length >= 2) {
    const candidateWeights = new Map<number, number>();
    let tieWeight = 0;
    let bothBadWeight = 0;
    let totalWeight = 0;

    for (const a of annotations) {
      const w = typeof a.weight === "number" && Number.isFinite(a.weight) && a.weight > 0 ? a.weight : 1.0;
      totalWeight += w;
      if (a.preference_outcome === "tie") {
        tieWeight += w;
      } else if (a.preference_outcome === "both_bad") {
        bothBadWeight += w;
      } else if (a.preferred_candidate_id != null) {
        candidateWeights.set(a.preferred_candidate_id, (candidateWeights.get(a.preferred_candidate_id) ?? 0) + w);
      }
    }

    const ranked = [...candidates].sort((a, b) => {
      const diff = (candidateWeights.get(b.id) ?? 0) - (candidateWeights.get(a.id) ?? 0);
      return diff !== 0 ? diff : a.id - b.id;
    });
    const topCand = ranked[0]!;
    const secondCand = ranked[1];
    const topWeight = candidateWeights.get(topCand.id) ?? 0;
    const secondWeight = secondCand ? (candidateWeights.get(secondCand.id) ?? 0) : 0;

    const hasClearLeader =
      topWeight > 0 && topWeight > secondWeight && topWeight > tieWeight && topWeight > bothBadWeight;
    const agreementRatio = hasClearLeader && totalWeight > 0 ? topWeight / totalWeight : 0;

    const alignedWithVotes = Boolean(hasFormalDominance && hasClearLeader && topCand.id === dominantCandidateId);
    const formalConflict = Boolean(hasFormalDominance && hasClearLeader && topCand.id !== dominantCandidateId);

    if (annotationCount < consensusMinVotes) {
      return {
        status: "pending",
        winningCandidateId: null,
        annotationCount,
        consensusMinVotes,
        agreementThreshold,
        agreementRatio: Number(agreementRatio.toFixed(4)),
        setDominance: {
          hasFormalDominance,
          dominantCandidateId,
          alignedWithVotes,
          formalConflict,
        },
      };
    }

    if (hasClearLeader && agreementRatio >= agreementThreshold && !formalConflict) {
      return {
        status: "consensus_reached",
        winningCandidateId: topCand.id,
        annotationCount,
        consensusMinVotes,
        agreementThreshold,
        agreementRatio: Number(agreementRatio.toFixed(4)),
        setDominance: {
          hasFormalDominance,
          dominantCandidateId,
          alignedWithVotes,
          formalConflict,
        },
      };
    }

    return {
      status: "needs_adjudication",
      winningCandidateId: null,
      annotationCount,
      consensusMinVotes,
      agreementThreshold,
      agreementRatio: Number(agreementRatio.toFixed(4)),
      setDominance: {
        hasFormalDominance,
        dominantCandidateId,
        alignedWithVotes,
        formalConflict,
      },
    };
  }

  // Non-pairwise challenges (`fix_it_bounty`, `tolerance_labeling`)
  let validWeight = 0;
  let totalWeight = 0;
  for (const a of annotations) {
    const w = typeof a.weight === "number" && Number.isFinite(a.weight) && a.weight > 0 ? a.weight : 1.0;
    totalWeight += w;
    if (challenge.challenge_type === "fix_it_bounty") {
      const cert = safeJsonParse<FormalCertificateSummary | null>(a.fixed_formal_cert_json, null);
      if (a.fixed_code && passesAllFormalGates(cert)) validWeight += w;
    } else {
      const overrides = safeJsonParse<HypergraphTokenOverride[]>(a.hypergraph_overrides_json, []);
      if (overrides.length > 0) validWeight += w;
    }
  }
  const agreementRatio = totalWeight > 0 ? validWeight / totalWeight : 0;

  if (annotationCount < consensusMinVotes) {
    return {
      status: "pending",
      winningCandidateId: null,
      annotationCount,
      consensusMinVotes,
      agreementThreshold,
      agreementRatio: Number(agreementRatio.toFixed(4)),
      setDominance: {
        hasFormalDominance: false,
        dominantCandidateId: null,
        alignedWithVotes: false,
        formalConflict: false,
      },
    };
  }

  return {
    status: agreementRatio >= agreementThreshold ? "consensus_reached" : "needs_adjudication",
    winningCandidateId: null,
    annotationCount,
    consensusMinVotes,
    agreementThreshold,
    agreementRatio: Number(agreementRatio.toFixed(4)),
    setDominance: {
      hasFormalDominance: false,
      dominantCandidateId: null,
      alignedWithVotes: false,
      formalConflict: false,
    },
  };
}

export function slugifyCampaignTitle(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || `campaign-${Date.now()}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAPI & Typed Route Schemas
// ─────────────────────────────────────────────────────────────────────────────

export const FORMAL_CERT_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    gate1GlrSyntax: { type: "boolean", required: true },
    gate2QudvUnits: { type: "boolean", required: true },
    gate3SmtFeasibility: { type: "boolean", required: true },
    gate4DaeBalance: { type: "boolean", required: true },
    verifierEngine: { type: "string", enum: ["wasm_glr", "heuristic_fallback"] as const },
    cadClearance: { type: "boolean" },
    simulationVerified: { type: "boolean" },
    diagnostics: { type: "array", required: true, items: { type: "string" } },
    verifiedAtIso: { type: "string", required: true },
  },
} as const;

export const AI_GOVERNANCE_SCHEMA = {
  type: "object",
  properties: {
    allowRag: { type: "boolean", required: true },
    allowPretrain: { type: "boolean", required: true },
    allowPosttrain: { type: "boolean", required: true },
    tenantScope: { type: "string", enum: ["public", "org", "project-private"] as const, required: true },
    license: { type: "string" },
    reciprocalTrainingLicense: { type: "string" },
    attributionRequired: { type: "boolean" },
    royaltyBps: { type: "number" },
    licenseTier: { type: "string", enum: ["open-attribution", "commercial-revshare", "org-private"] as const },
    revocationTombstoneCid: { type: "string" },
  },
} as const;

export const RELATIONAL_HYPERGRAPH_SCHEMA = {
  type: "object",
  properties: {
    exampleId: { type: "string", required: true },
    uri: { type: "string", required: true },
    dialect: { type: "string", required: true },
    mInit: { type: "number", required: true },
    tokenIds: { type: "array", required: true, items: { type: "number" } },
    groupIds: { type: "array", required: true, items: { type: "number" } },
    relTypeIds: { type: "array", required: true, items: { type: "number" } },
    relSigns: { type: "array", required: true, items: { type: "number" } },
    spans: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          index: { type: "number", required: true },
          text: { type: "string", required: true },
          startOffset: { type: "number", required: true },
          endOffset: { type: "number", required: true },
          startLine: { type: "number", required: true },
          startColumn: { type: "number", required: true },
          endLine: { type: "number", required: true },
          endColumn: { type: "number", required: true },
          tokenId: { type: "number", required: true },
          groupId: { type: "number", required: true },
          relTypeId: { type: "number", required: true },
          relSign: { type: "number", required: true },
          symbolName: { type: "string" },
          symbolKind: { type: "string" },
          ontologyIri: { type: "string" },
        },
      },
    },
    groups: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          groupId: { type: "number", required: true },
          label: { type: "string", required: true },
          primaryRelType: { type: "number", required: true },
          tokenCount: { type: "number", required: true },
          symbolName: { type: "string" },
          ontologyIri: { type: "string" },
          toleranceSpec: {
            type: "object",
            properties: {
              lower: { type: "number" },
              upper: { type: "number" },
              unit: { type: "string" },
            },
          },
        },
      },
    },
    formalCert: FORMAL_CERT_SUMMARY_SCHEMA,
  },
} as const;
