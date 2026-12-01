// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared, leaf-level CST traversal, standalone parsing, class-header inspection,
 * and comment/string utility helpers shared across queries, flattener, and diagnostics.
 *
 * Kept strictly free of imports from `queries/`, `flattener/`, `diagram/`, or `lints/`
 * to guarantee an acyclic module graph.
 */

import { UnifiedWorkspace } from "@modelscript/runtime";
import { Cst, type SyntaxNode } from "../src-gen/bindings.js";
import { collapseAsciiWhitespace, isAsciiIdentContinue, isAsciiWhitespaceCode } from "./ascii.js";

/** Structural CST node interface compatible with WASM `SyntaxNode`, `CstNodeLike`, and `QueryCstNode`. */
export interface SharedCstNodeLike {
  type?: string | undefined;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  childCount?: number | undefined;
  isMissing?: boolean | undefined;
  hasError?: boolean | undefined;
  children?: readonly SharedCstNodeLike[] | null | undefined;
  namedChildren?: readonly SharedCstNodeLike[] | null | undefined;
  parent?: SharedCstNodeLike | null | undefined;
  child?: ((index: number) => SharedCstNodeLike | null | undefined) | undefined;
  childForFieldName?: ((name: string) => SharedCstNodeLike | null | undefined) | undefined;
}

export const TRIVIA_COMMENT_TYPES = new Set(["comment", "line_comment", "block_comment"]);

export const CLASS_HEADER_PREFIX_WORDS = new Set([
  "final",
  "inner",
  "outer",
  "redeclare",
  "replaceable",
  "encapsulated",
  "partial",
  "expandable",
  "pure",
  "impure",
  "operator",
  "class",
  "model",
  "record",
  "block",
  "connector",
  "type",
  "package",
  "function",
  "uniontype",
]);

/** Strips a single leading and/or trailing `ch` from `text` if present. */
export function stripOuterChar(text: string, ch: string): string {
  let out = text;
  if (out.startsWith(ch)) out = out.slice(ch.length);
  if (out.endsWith(ch)) out = out.slice(0, out.length - ch.length);
  return out;
}

/** Strips `//` line comments and `/* ... *\/` block comments from `s`. */
export function stripComments(s: string): string {
  let result = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i + 2);
      i = nl === -1 ? s.length : nl + 1;
    } else if (s[i] === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end === -1 ? s.length : end + 2;
    } else {
      result += s[i];
      i++;
    }
  }
  return result;
}

/** Strips Modelica comments and splits remaining tokens by ASCII whitespace. */
export function tokenizeCommentStrippedWords(s: string): string[] {
  const collapsed = collapseAsciiWhitespace(stripComments(s));
  return collapsed ? collapsed.split(" ") : [];
}

/** Finds the first CST node (pre-order) satisfying `predicate`, or `null`. */
export function findFirstCstNode<T extends SharedCstNodeLike>(
  node: T | null | undefined,
  predicate: (n: T) => boolean,
): T | null {
  if (!node) return null;
  if (predicate(node)) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const found = findFirstCstNode(c as T, predicate);
      if (found) return found;
    }
  }
  return null;
}

/** Walks up `parent` pointers up to `maxHops` looking for an ancestor whose `type === typeName`. */
export function findAncestorByType<T extends SharedCstNodeLike>(
  node: T | null | undefined,
  typeName: string,
  maxHops = 5,
): T | null {
  let cur: SharedCstNodeLike | null | undefined = node;
  for (let i = 0; i < maxHops && cur; i++) {
    if (cur.type === typeName) return cur as T;
    cur = cur.parent;
  }
  return null;
}

/** Recursively finds the first descendant (or self) with `type === "expression"`. */
export function findFirstExpressionCst<T extends SharedCstNodeLike>(n: T | null | undefined): T | null {
  if (!n) return null;
  if (n.type === "expression") return n;
  const count = n.childCount ?? n.children?.length ?? 0;
  for (let i = 0; i < count; i++) {
    const c = n.child ? n.child(i) : n.children?.[i];
    if (!c) continue;
    const res = findFirstExpressionCst(c as T);
    if (res) return res;
  }
  return null;
}

/** Collects non-trivia leaf CST token nodes beneath `node`. */
export function collectCstLeafTokens<T extends SharedCstNodeLike>(
  node: T | null | undefined,
  options?: { skipStrings?: boolean; skipDescription?: boolean },
): T[] {
  const out: T[] = [];
  if (!node) return out;
  const skipStrings = options?.skipStrings ?? true;
  const skipDescription = options?.skipDescription ?? false;
  const visit = (n: SharedCstNodeLike): void => {
    const t = n.type ?? "";
    if (TRIVIA_COMMENT_TYPES.has(t)) return;
    if (skipStrings && (t === "string_literal" || t === "STRING")) return;
    if (skipDescription && (t === "description" || t === "description_string" || t === "annotation_clause")) return;
    if (!Array.isArray(n.children) || n.children.length === 0) {
      if (n.text?.trim()) out.push(n as T);
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(node);
  return out;
}

/** Collects trimmed non-trivia leaf token texts beneath `node`. */
export function collectCstLeafTexts(
  node: SharedCstNodeLike | null | undefined,
  options?: { skipStrings?: boolean; skipDescription?: boolean },
): string[] {
  return collectCstLeafTokens(node, options).map((n) => n.text!.trim());
}

/** Checks iteratively whether a CST node or any descendant has a given node `type`. */
export function cstContainsNodeType(node: SyntaxNode | null | undefined, targetType: string): boolean {
  if (!node) return false;
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === targetType) return true;
    const count = cur.childCount;
    for (let i = count - 1; i >= 0; i--) {
      const ch = cur.child(i);
      if (ch) stack.push(ch);
    }
  }
  return false;
}

/** Checks whether a CST subtree contains any syntax error or missing node. */
export function cstHasError(node: SyntaxNode | null | undefined): boolean {
  if (!node) return true;
  if (typeof node.hasError === "boolean") return node.hasError;
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === "ERROR" || cur.isMissing) return true;
    const count = cur.childCount;
    for (let i = count - 1; i >= 0; i--) {
      const ch = cur.child(i);
      if (ch) stack.push(ch);
    }
  }
  return false;
}

/** Parses an arbitrary Modelica snippet using the registered `.mo` WASM GLR parser. */
export function parseStandaloneMoCst(code: string): SyntaxNode | null {
  const parser = UnifiedWorkspace.getGlobalParser(".mo");
  if (!parser) return null;
  try {
    return (parser.parse(code)?.rootNode as SyntaxNode | null | undefined) ?? null;
  } catch {
    return null;
  }
}

const STANDALONE_EXPR_CACHE_LIMIT = 512;
const standaloneExprCstCache = new Map<string, { tree: unknown; node: SyntaxNode | null }>();

/**
 * Parses a standalone Modelica expression string with the native WASM GLR parser (caching up to 512
 * parsed expressions with their backing `Tree`). Returns `null` if no parser is registered or if the
 * expression fails to parse cleanly.
 */
export function parseStandaloneExpressionCst(exprText: string): SyntaxNode | null {
  const trimmed = exprText.trim();
  if (!trimmed) return null;
  const cached = standaloneExprCstCache.get(trimmed);
  if (cached !== undefined) return cached.node;
  const parser = UnifiedWorkspace.getGlobalParser(".mo");
  if (!parser) return null;
  try {
    const prefix = "model _Tmp equation _x = ";
    const suffix = "; end _Tmp;";
    const tree = parser.parse(`${prefix}${trimmed}${suffix}`);
    const rootNode = tree?.rootNode as unknown as SyntaxNode | undefined;
    if (!rootNode || cstHasError(rootNode)) {
      if (standaloneExprCstCache.size >= STANDALONE_EXPR_CACHE_LIMIT) standaloneExprCstCache.clear();
      standaloneExprCstCache.set(trimmed, { tree, node: null });
      return null;
    }
    const findRhs = (n: SyntaxNode): SyntaxNode | null => {
      if (n.type === "simple_equation") {
        return n.children.find((c) => c.type === "expression") ?? null;
      }
      for (const ch of n.children) {
        const res = findRhs(ch);
        if (res) return res;
      }
      return null;
    };
    const rhs = findRhs(rootNode);
    const valid =
      rhs && rhs.startOffset === prefix.length && rhs.endOffset <= prefix.length + trimmed.length ? rhs : null;
    if (standaloneExprCstCache.size >= STANDALONE_EXPR_CACHE_LIMIT) standaloneExprCstCache.clear();
    standaloneExprCstCache.set(trimmed, { tree, node: valid });
    return valid;
  } catch {
    return null;
  }
}

/**
 * Extracts the `ShortClassSpecifier` CST node from a class definition or specifier wrapper node, if present.
 */
export function getShortClassSpecifierNode<T extends SharedCstNodeLike = SyntaxNode>(
  cst: T | null | undefined,
): (unknown extends T ? T : SyntaxNode) | null {
  if (!cst) return null;
  if (cst.type === "short_class_specifier" || cst.type === "ShortClassSpecifier") {
    return cst as unknown as SyntaxNode as (unknown extends T ? T : SyntaxNode) | null;
  }
  if (
    cst.type === "long_class_specifier" ||
    cst.type === "LongClassSpecifier" ||
    cst.type === "composition" ||
    cst.type === "Composition"
  ) {
    return null;
  }
  const spec = Cst.ClassDefinition.classSpecifier((cst as unknown as SyntaxNode) ?? null);
  if (spec) {
    if (spec.type === "short_class_specifier" || spec.type === "ShortClassSpecifier") {
      return spec as (unknown extends T ? T : SyntaxNode) | null;
    }
    if (spec.type === "class_specifier" || spec.type === "ClassSpecifier") {
      const shortChild = spec.children?.find(
        (c: SyntaxNode) => c.type === "short_class_specifier" || c.type === "ShortClassSpecifier",
      );
      if (shortChild) return shortChild as (unknown extends T ? T : SyntaxNode) | null;
    }
    return null;
  }
  for (const child of cst.children || []) {
    if (
      child.type === "long_class_specifier" ||
      child.type === "LongClassSpecifier" ||
      child.type === "composition" ||
      child.type === "Composition"
    ) {
      return null;
    }
    if (
      child.type === "short_class_specifier" ||
      child.type === "ShortClassSpecifier" ||
      child.type === "short_class_definition" ||
      child.type === "ShortClassDefinition" ||
      child.type === "class_definition" ||
      child.type === "ClassDefinition" ||
      child.type === "class_specifier" ||
      child.type === "ClassSpecifier" ||
      child.type === "element_replaceable" ||
      child.type === "ElementReplaceable" ||
      child.type === "element_redeclaration" ||
      child.type === "ElementRedeclaration"
    ) {
      const found = getShortClassSpecifierNode(child);
      if (found) return found as (unknown extends T ? T : SyntaxNode) | null;
    }
  }
  return null;
}

/** Extracts the header prefix words (`encapsulated`, `partial`, `model`, `operator`, `record`, etc.) from a class CST node. */
export function getClassHeaderWordsCst(cst: SharedCstNodeLike | null | undefined): string[] {
  if (!cst) return [];
  if (cst.type === "class_definition" && Array.isArray(cst.children) && cst.children.length > 0) {
    const words: string[] = [];
    for (const ch of cst.children) {
      if (ch.type === "class_specifier") break;
      words.push(...tokenizeCommentStrippedWords(ch.text ?? ""));
    }
    if (words.length > 0) return words;
  }
  const pfxNode =
    Cst.ClassDefinition.classPrefixes(cst as unknown as SyntaxNode) ??
    cst.children?.find((c) => c.type === "class_prefixes");
  if (pfxNode) {
    return tokenizeCommentStrippedWords(pfxNode.text ?? "");
  }
  const leaves = collectCstLeafTexts(cst, { skipStrings: true });
  const words: string[] = [];
  for (const tok of leaves) {
    if (!CLASS_HEADER_PREFIX_WORDS.has(tok)) break;
    words.push(tok);
  }
  return words;
}

/** Checks whether a class CST header includes a specific keyword token. */
export function hasClassPrefixWordCst(cst: SharedCstNodeLike | null | undefined, word: string): boolean {
  return getClassHeaderWordsCst(cst).includes(word);
}

/** Checks whether a class CST header has the `operator record` prefix sequence. */
export function hasOperatorRecordPrefixCst(cst: SharedCstNodeLike | null | undefined): boolean {
  const words = getClassHeaderWordsCst(cst);
  return words.some((w, i) => w === "operator" && words[i + 1] === "record");
}

/**
 * Shared CST visitor for `__OpenModelica_commandLineOptions` modifications inside `annotation_clause` nodes.
 */
export function someCommandLineOptionModCst<T extends SharedCstNodeLike>(
  rootNode: T | null | undefined,
  predicate: (modNode: T | undefined, elemModNode: T) => boolean,
  options?: { stopAtNestedClasses?: boolean; onlyUnderAnnotationClause?: boolean },
): boolean {
  if (!rootNode) return false;
  const stopAtNestedClasses = options?.stopAtNestedClasses ?? false;
  const onlyUnderAnnotationClause = options?.onlyUnderAnnotationClause ?? false;

  const scanAnnotationSubtree = (annRoot: T): boolean => {
    const modStack: T[] = [annRoot];
    while (modStack.length > 0) {
      const mNode = modStack.pop();
      if (!mNode) continue;
      if (mNode.type === "element_modification") {
        const nameNode =
          mNode.childForFieldName?.("name") ??
          (mNode.children || []).find((c) => c.type === "name" || c.type === "identifier");
        if (nameNode?.text?.trim() === "__OpenModelica_commandLineOptions") {
          const modNode = (mNode.childForFieldName?.("modification") ??
            (mNode.children || []).find((c) => c.type === "modification" || c.type === "modification_expression")) as
            T | undefined;
          if (predicate(modNode, mNode)) return true;
        }
      }
      for (const ch of mNode.children || []) {
        modStack.push(ch as T);
      }
    }
    return false;
  };

  if (!onlyUnderAnnotationClause) {
    const visit = (n: T): boolean => {
      if (stopAtNestedClasses && n !== rootNode && n.type === "class_definition") return false;
      if (n.type === "element_modification") {
        const nameNode =
          n.childForFieldName?.("name") ?? (n.children || []).find((c) => c.type === "name" || c.type === "identifier");
        if (nameNode?.text?.trim() === "__OpenModelica_commandLineOptions") {
          const modNode = (n.childForFieldName?.("modification") ??
            (n.children || []).find((c) => c.type === "modification" || c.type === "modification_expression")) as
            T | undefined;
          if (predicate(modNode, n)) return true;
        }
      }
      for (const c of n.children || []) {
        if (visit(c as T)) return true;
      }
      return false;
    };
    return visit(rootNode);
  }

  const stack: T[] = [rootNode];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.type === "annotation_clause") {
      if (scanAnnotationSubtree(cur)) return true;
      continue;
    }
    const children = cur.children || [];
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i]) stack.push(children[i] as T);
    }
  }
  return false;
}

/** Checks whether `text` contains `word` as a standalone ASCII-identifier-bounded token. */
export function containsAsciiWord(text: string, word: string): boolean {
  if (!text || !word) return false;
  let pos = 0;
  while (pos <= text.length - word.length) {
    const idx = text.indexOf(word, pos);
    if (idx < 0) return false;
    const prevOk = idx === 0 || !isAsciiIdentContinue(text.charCodeAt(idx - 1));
    const end = idx + word.length;
    const nextOk = end >= text.length || !isAsciiIdentContinue(text.charCodeAt(end));
    if (prevOk && nextOk) return true;
    pos = idx + 1;
  }
  return false;
}

/** Trims ASCII whitespace around `s` without regexes. */
export function trimAsciiWhitespace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isAsciiWhitespaceCode(s.charCodeAt(start))) start++;
  while (end > start && isAsciiWhitespaceCode(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}
