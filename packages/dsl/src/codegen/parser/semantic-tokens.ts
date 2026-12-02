// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileRuleToRegex, NormalizedGrammar, type GrammarRuleNode } from "../../dsl/grammar.js";
import type { Rule } from "../../dsl/language.js";

/**
 * Canonical global LSP semantic token legend shared across all compiled WASM parsers
 * and the JavaScript bindings wrapper.
 */
export const CANONICAL_TOKEN_TYPES = [
  "keyword",
  "type",
  "class",
  "variable",
  "parameter",
  "function",
  "string",
  "number",
  "operator",
  "comment",
  "namespace",
  "enumMember",
  "property",
  "macro",
] as const;

export const CANONICAL_TOKEN_MODIFIERS = ["declaration", "readonly"] as const;

export interface SemanticAnnotation {
  type: string;
  modifiers: unknown;
}

export interface ExtraSemanticEntry {
  symId: number;
  symName: string;
  type: string;
  modifiers: unknown;
}

const WORD_KEYWORD_LITERAL_RE = /^"[a-zA-Z_][a-zA-Z0-9_.-]*(?:\s+[a-zA-Z_][a-zA-Z0-9_.-]*)*"$/;

export function extractSemanticModifierNames(modifiers: unknown): string[] {
  if (!modifiers) return [];
  return Array.isArray(modifiers) ? modifiers.map(String) : Object.keys(modifiers);
}

function isWhitespaceOnlyPattern(pattern: string): boolean {
  if (!pattern) return true;
  try {
    const re = new RegExp(`^(?:${pattern})$`);
    return (
      re.test(" ") || re.test("\t") || re.test("\r") || re.test("\n") || re.test("\r\n") || re.test("  ") || re.test("")
    );
  } catch {
    return false;
  }
}

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Walks `normalized.extras` (following symbol references and `semanticToken(...)` wrappers)
 * to discover every terminal symbol ID produced as skipped trivia/padding and its semantic token metadata.
 */
export function collectExtraSemanticTerminals(normalized: NormalizedGrammar): ExtraSemanticEntry[] {
  if (!normalized.extras || normalized.extras.length === 0) return [];

  const results: ExtraSemanticEntry[] = [];
  const seenSyms = new Set<number>();

  const recordTerminal = (symName: string, sem: SemanticAnnotation | undefined, pattern?: string) => {
    const symId = normalized.symToInt.get(symName);
    if (symId === undefined || symId < 1 || seenSyms.has(symId)) return;

    if (sem) {
      seenSyms.add(symId);
      results.push({ symId, symName, type: sem.type, modifiers: sem.modifiers });
      return;
    }

    const effectivePattern =
      pattern ??
      (symName.startsWith("/") && symName.endsWith("/") && symName.length > 2
        ? symName.slice(1, -1)
        : symName.startsWith('"') && symName.endsWith('"') && symName.length >= 2
          ? escapeRegExpLiteral(symName.slice(1, -1))
          : undefined);

    if (effectivePattern !== undefined && isWhitespaceOnlyPattern(effectivePattern)) {
      return;
    }

    if (effectivePattern !== undefined) {
      seenSyms.add(symId);
      results.push({ symId, symName, type: "comment", modifiers: [] });
    }
  };

  type WalkNode =
    | Rule<string>
    | (GrammarRuleNode & { rule?: unknown; arg?: unknown; child?: unknown; args?: unknown[] })
    | string
    | RegExp
    | null
    | undefined;

  const visit = (node: WalkNode, inheritedSem: SemanticAnnotation | undefined, visitedRules: Set<string>) => {
    if (!node) return;

    if (typeof node === "string") {
      const symName = normalized.symToInt.has(node) ? node : `"${node}"`;
      const pattern =
        node.startsWith("/") && node.endsWith("/") && node.length > 2 ? node.slice(1, -1) : escapeRegExpLiteral(node);
      recordTerminal(symName, inheritedSem, pattern);
      return;
    }

    if (node instanceof RegExp || Object.prototype.toString.call(node) === "[object RegExp]") {
      const re = node as RegExp;
      recordTerminal(re.toString(), inheritedSem, re.source);
      return;
    }

    if (typeof node !== "object") return;
    const obj = node as GrammarRuleNode & { rule?: unknown; arg?: unknown; child?: unknown; args?: unknown[] };
    const t = (obj.type || "").toUpperCase();

    if (t === "SEMANTIC" || t === "SEMANTIC_TOKEN") {
      const ownSem = obj.value as SemanticAnnotation | undefined;
      const effectiveSem = inheritedSem ?? ownSem;
      if (obj.children) {
        for (const c of obj.children) visit(c as WalkNode, effectiveSem, visitedRules);
      }
      if (obj.rule) visit(obj.rule as WalkNode, effectiveSem, visitedRules);
      if (obj.arg) visit(obj.arg as WalkNode, effectiveSem, visitedRules);
      if (obj.child) visit(obj.child as WalkNode, effectiveSem, visitedRules);
      return;
    }

    if (t === "SYMBOL") {
      const symName = obj.name || String(obj.value ?? "");
      if (!symName) return;
      if (normalized.evaluatedRules[symName]) {
        if (!visitedRules.has(symName)) {
          visitedRules.add(symName);
          visit(normalized.evaluatedRules[symName] as WalkNode, inheritedSem, visitedRules);
        }
      } else if (normalized.symToInt.has(symName)) {
        // External scanner or synthetic terminal extra
        const symId = normalized.symToInt.get(symName);
        if (symId !== undefined && symId >= 1 && !seenSyms.has(symId) && inheritedSem) {
          seenSyms.add(symId);
          results.push({ symId, symName, type: inheritedSem.type, modifiers: inheritedSem.modifiers });
        }
      }
      return;
    }

    if (t === "TOKEN" || t === "TOKEN_IMMEDIATE") {
      if (obj.value !== undefined) {
        if (typeof obj.value === "string") {
          const isRegexStr = obj.value.startsWith("/") && obj.value.endsWith("/") && obj.value.length > 2;
          const symName = isRegexStr ? obj.value : `"${obj.value}"`;
          const pattern = isRegexStr ? obj.value.slice(1, -1) : escapeRegExpLiteral(obj.value);
          recordTerminal(symName, inheritedSem, pattern);
        } else if (obj.value instanceof RegExp || Object.prototype.toString.call(obj.value) === "[object RegExp]") {
          const re = obj.value as RegExp;
          recordTerminal(re.toString(), inheritedSem, re.source);
        }
        return;
      }
      if (obj.children && obj.children.length > 0) {
        const compiled = compileRuleToRegex(obj.children[0] ?? null);
        if (compiled !== null && compiled.length > 0) {
          recordTerminal(`/${compiled}/`, inheritedSem, compiled);
          return;
        }
        for (const c of obj.children) visit(c as WalkNode, inheritedSem, visitedRules);
        return;
      }
    }

    if (obj.rule) visit(obj.rule as WalkNode, inheritedSem, visitedRules);
    if (obj.arg) visit(obj.arg as WalkNode, inheritedSem, visitedRules);
    if (obj.child) visit(obj.child as WalkNode, inheritedSem, visitedRules);
    if (obj.children) {
      for (const c of obj.children) visit(c as WalkNode, inheritedSem, visitedRules);
    }
    if (obj.args) {
      for (const c of obj.args) visit(c as WalkNode, inheritedSem, visitedRules);
    }
  };

  for (const extra of normalized.extras) {
    visit(extra as WalkNode, undefined, new Set<string>());
  }

  return results;
}

/**
 * Computes the semantic token type/modifier index maps and legend for a normalized grammar,
 * including both production annotations and `extras` annotations.
 */
export function buildSemanticLegendState(normalized: NormalizedGrammar): {
  tokenTypesMap: Map<string, number>;
  tokenModifiersMap: Map<string, number>;
  legend: { tokenTypes: string[]; tokenModifiers: string[] };
  extraSemantics: ExtraSemanticEntry[];
} {
  const tokenTypesMap = new Map<string, number>(CANONICAL_TOKEN_TYPES.map((t, i) => [t, i]));
  const tokenModifiersMap = new Map<string, number>(CANONICAL_TOKEN_MODIFIERS.map((m, i) => [m, i]));

  const registerTypeAndMods = (type: string, modifiers: unknown) => {
    if (!tokenTypesMap.has(type)) tokenTypesMap.set(type, tokenTypesMap.size);
    for (const m of extractSemanticModifierNames(modifiers)) {
      if (!tokenModifiersMap.has(m)) tokenModifiersMap.set(m, tokenModifiersMap.size);
    }
  };

  const sortedProds = [...normalized.productions].sort((a, b) => a.id - b.id);
  for (const p of sortedProds) {
    if (!p.semantics) continue;
    for (const s of p.semantics) {
      registerTypeAndMods(s.type, s.modifiers);
    }
  }

  const extraSemantics = collectExtraSemanticTerminals(normalized);
  for (const ex of extraSemantics) {
    registerTypeAndMods(ex.type, ex.modifiers);
  }

  return {
    tokenTypesMap,
    tokenModifiersMap,
    legend: {
      tokenTypes: Array.from(tokenTypesMap.keys()),
      tokenModifiers: Array.from(tokenModifiersMap.keys()),
    },
    extraSemantics,
  };
}

/**
 * Classifies an unannotated terminal symbol strictly by its structural/lexical shape
 * (word-like quoted literals and lexical regex probes), without hardcoded rule-name lists.
 */
export function classifyTerminalByStructure(symName: string): string | null {
  if (WORD_KEYWORD_LITERAL_RE.test(symName)) {
    return "keyword";
  }

  if (symName.startsWith("/") && symName.endsWith("/") && symName.length > 2) {
    const pattern = symName.slice(1, -1);
    let re: RegExp;
    try {
      re = new RegExp(`^(?:${pattern})$`);
    } catch {
      return null;
    }

    if (re.test(" ") || re.test("\t") || re.test("\n") || re.test("")) {
      return null;
    }

    if ((re.test('"a"') || re.test("'a'")) && !re.test("a") && !re.test("42")) {
      return "string";
    }

    if ((re.test("42") || re.test("3.14") || re.test("0x1A")) && !re.test("abc") && !re.test("abc_1")) {
      return "number";
    }

    if (
      ((re.test("abc_1") && re.test("xyz_2")) ||
        (re.test("abc1") && re.test("xyz2")) ||
        (re.test("ABC_1") && re.test("XYZ_2"))) &&
      !re.test("42") &&
      !re.test("+") &&
      !re.test('"a"')
    ) {
      return "variable";
    }
  }

  return null;
}
