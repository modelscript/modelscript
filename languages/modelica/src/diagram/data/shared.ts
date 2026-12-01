// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SyntaxNode } from "../../../src-gen/bindings.js";
import {
  isAsciiDigitsOnly,
  isAsciiIdentContinue,
  isAsciiWhitespaceCode,
  stripLeadingEquals,
} from "../../flattener/expressions/index.js";
import type { ModelicaClassInstance, ModelicaComponentInstance } from "../types.js";

/** Yield control back to the event loop so the WebWorker can process incoming LSP messages. */
export const yieldToEventLoop = () => new Promise<void>((r) => setTimeout(r, 0));

export interface DataSyntaxNode {
  type?: string | undefined;
  typeId?: number | undefined;
  text?: string | undefined;
  name?: string | undefined;
  value?: unknown;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  parent?: DataSyntaxNode | null | undefined;
  children?: DataSyntaxNode[] | undefined;
  tree?: { sourceCode?: string | undefined } | undefined;
}

export interface DataConnectEquationLike {
  lhs?: string | undefined;
  rhs?: string | undefined;
  componentReference1?:
    | {
        parts?:
          Array<{ identifier?: { text?: string | undefined } | undefined; text?: string | undefined }> | undefined;
      }
    | undefined;
  componentReference2?:
    | {
        parts?:
          Array<{ identifier?: { text?: string | undefined } | undefined; text?: string | undefined }> | undefined;
      }
    | undefined;
  annotation?: ((key: string) => unknown) | undefined;
}

export interface DataSymbolMetadataLike {
  typeSpecifier?: string | undefined;
  classKind?: string | undefined;
  classPrefixes?: string[] | undefined;
  typePrefixes?: string[] | undefined;
  isProtected?: boolean | undefined;
  isOuter?: boolean | undefined;
  variability?: string | undefined;
  iconSvg?: string | undefined;
  defaultValue?: unknown;
  description?: string | undefined;
  unit?: unknown;
}

export interface DataSymbolEntryLike {
  id: number;
  name: string;
  kind?: string | undefined;
  classKind?: string | undefined;
  resourceId?: string | undefined;
  fullName?: string | undefined;
  isProtected?: boolean | undefined;
  isOuter?: boolean | undefined;
  visibility?: string | undefined;
  variability?: string | undefined;
  metadata?: DataSymbolMetadataLike | undefined;
}

export interface DataResourceContextLike {
  resolveURI?: ((uri: string) => string | null | undefined) | undefined;
  fs?:
    | {
        readBinary?: ((path: string) => Uint8Array | null | undefined) | undefined;
        extname?: ((path: string) => string) | undefined;
      }
    | undefined;
}

export interface DataQueryDbLike {
  childrenOf?: ((id: number) => DataSymbolEntryLike[] | undefined) | undefined;
  query?: ((name: string, id: number) => unknown) | undefined;
  symbol?: ((id: number) => DataSymbolEntryLike | null | undefined) | undefined;
  cstNode?: ((id: number) => DataSyntaxNode | null | undefined) | undefined;
  context?: DataResourceContextLike | undefined;
}

export interface DataModificationArgLike {
  expression?: unknown;
  classModification?:
    { getModificationArgument?: ((name: string) => DataModificationArgLike | undefined) | undefined } | undefined;
}

export interface DataModificationLike {
  expression?: unknown;
  getModificationArgument?: ((name: string) => DataModificationArgLike | undefined) | undefined;
}

export interface DataElementLike {
  id?: number | undefined;
  name?: string | undefined;
  kind?: string | undefined;
  isComponentInstance?: boolean | undefined;
  variability?: string | undefined;
  description?: string | undefined;
  defaultValue?: unknown;
  unit?: unknown;
  declaration?: DataSymbolEntryLike | undefined;
  entry?: DataSymbolEntryLike | undefined;
  classInstance?:
    | (ModelicaClassInstance & {
        modification?: DataModificationLike | undefined;
        enumLiterals?: Array<string | { name?: string | undefined }> | undefined;
      })
    | null
    | undefined;
  modification?: DataModificationLike | undefined;
  cstNode?: DataSyntaxNode | undefined;
  abstractSyntaxNode?: DataSyntaxNode | undefined;
  db?: DataQueryDbLike | undefined;
  annotation?: ((key?: string, ...args: unknown[]) => unknown) | undefined;
}

export interface NodeFsLike {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string) => { toString: (encoding: string) => string };
  readdirSync: (p: string, opts: { withFileTypes: true }) => Array<{ name: string; isDirectory: () => boolean }>;
}

export interface NodePathLike {
  dirname: (p: string) => string;
  basename: (p: string) => string;
  join: (...parts: string[]) => string;
}

export interface NodeProcessLike {
  getBuiltinModule?: ((id: string) => unknown) | undefined;
  cwd?: (() => string) | undefined;
  env?: Record<string, string | undefined> | undefined;
}

export interface DialogAnnotationLike {
  tab?: unknown;
  group?: unknown;
  enable?: unknown;
  colorSelector?: unknown;
  loadSelector?: unknown;
  saveSelector?: unknown;
  showStartAttribute?: unknown;
}

export interface ChoicesAnnotationLike {
  choice?: unknown;
  choices?: unknown;
}

export function asDataSyntaxNode(node: DataSyntaxNode | null | undefined): SyntaxNode | null | undefined {
  return node as SyntaxNode | null | undefined;
}

export function matchesCiKeywordAt(text: string, pos: number, kwLower: string): boolean {
  const end = pos + kwLower.length;
  if (end > text.length) return false;
  if (pos > 0 && isAsciiIdentContinue(text.charCodeAt(pos - 1))) return false;
  if (end < text.length && isAsciiIdentContinue(text.charCodeAt(end))) return false;
  return text.slice(pos, end).toLowerCase() === kwLower;
}

export function hasTrailingNumericArraySubscript(name: string): boolean {
  if (!name.endsWith("]")) return false;
  const open = name.lastIndexOf("[");
  if (open === -1) return false;
  const inner = name.slice(open + 1, -1).trim();
  return inner.length > 0 && isAsciiDigitsOnly(inner);
}

export function readValueAfterEqualsAt(
  text: string,
  eqPos: number,
  stopChars: string,
  trackBalancedParens: boolean,
): string | undefined {
  let start = eqPos + 1;
  while (start < text.length && isAsciiWhitespaceCode(text.charCodeAt(start))) start++;
  let pos = start;
  let depth = 0;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (trackBalancedParens) {
      if (ch === "(") {
        depth++;
        pos++;
        continue;
      }
      if (ch === ")") {
        if (depth > 0) {
          depth--;
          pos++;
          continue;
        }
        break;
      }
    }
    if (depth === 0 && stopChars.includes(ch)) break;
    pos++;
  }
  const val = text.slice(start, pos).trim();
  return val.length > 0 ? val : undefined;
}

export function readValueAfterEqualsExcluding(
  text: string,
  stopChars: string,
  stopOnUnbalancedParens = false,
): string | undefined {
  const eqPos = text.indexOf("=");
  if (eqPos === -1) return undefined;
  return readValueAfterEqualsAt(text, eqPos, stopChars, stopOnUnbalancedParens);
}

export function extractNamedModAssignmentFallback(
  text: string,
  name: string,
  caseInsensitive: boolean,
): string | undefined {
  if (!text || !name) return undefined;
  const hay = caseInsensitive ? text.toLowerCase() : text;
  const needle = caseInsensitive ? name.toLowerCase() : name;
  let pos = 0;
  while (pos <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, pos);
    if (idx === -1) return undefined;
    const prevOk = idx === 0 || !isAsciiIdentContinue(hay.charCodeAt(idx - 1));
    const afterName = idx + needle.length;
    const nextOk = afterName >= hay.length || !isAsciiIdentContinue(hay.charCodeAt(afterName));
    if (prevOk && nextOk) {
      let j = afterName;
      while (j < text.length && isAsciiWhitespaceCode(text.charCodeAt(j))) j++;
      if (j < text.length && text[j] === "=") {
        const val = readValueAfterEqualsAt(text, j, ",", true);
        if (val !== undefined) return val;
      }
    }
    pos = idx + needle.length;
  }
  return undefined;
}

export function stripLeadingEqualsAndTrailingSemi(s: string): string {
  let res = stripLeadingEquals(s);
  if (res.endsWith(";")) res = res.slice(0, -1).trim();
  return res;
}

export function stripTransformStyleDecls(style: string, fnName: "scale" | "rotate"): string {
  let s = style;
  let searchFrom = 0;
  for (;;) {
    const idx = s.indexOf("transform-origin:", searchFrom);
    if (idx === -1) break;
    const valStart = idx + "transform-origin:".length;
    const semi = s.indexOf(";", valStart);
    const end = semi === -1 ? s.length : semi + 1;
    if ((semi === -1 ? s.length : semi) <= valStart) {
      searchFrom = valStart;
      continue;
    }
    s = s.slice(0, idx) + s.slice(end);
    searchFrom = idx;
  }
  const fnPrefix = `${fnName}(`;
  searchFrom = 0;
  for (;;) {
    const idx = s.indexOf("transform:", searchFrom);
    if (idx === -1) break;
    let p = idx + "transform:".length;
    while (p < s.length && isAsciiWhitespaceCode(s.charCodeAt(p))) p++;
    if (!s.startsWith(fnPrefix, p)) {
      searchFrom = p;
      continue;
    }
    const argStart = p + fnPrefix.length;
    const closeParen = s.indexOf(")", argStart);
    if (closeParen <= argStart) {
      searchFrom = argStart;
      continue;
    }
    let end = closeParen + 1;
    if (end < s.length && s[end] === ";") end++;
    s = s.slice(0, idx) + s.slice(end);
    searchFrom = idx;
  }
  return s.trim();
}

export function postfixSvgDefRefs(svg: string, openMarker: string, closeCh: string, suffix: string): string {
  let out = "";
  let pos = 0;
  while (pos < svg.length) {
    const idx = svg.indexOf(openMarker, pos);
    if (idx === -1) {
      out += svg.slice(pos);
      break;
    }
    const valStart = idx + openMarker.length;
    const endIdx = svg.indexOf(closeCh, valStart);
    if (endIdx === -1) {
      out += svg.slice(pos);
      break;
    }
    const id = svg.slice(valStart, endIdx);
    if (id.startsWith("gradient-") || id.startsWith("pattern-")) {
      out += svg.slice(pos, endIdx) + suffix + closeCh;
      pos = endIdx + closeCh.length;
    } else {
      out += svg.slice(pos, valStart);
      pos = valStart;
    }
  }
  return out;
}

export function toDashedSlugId(label: string): string {
  const lower = label.toLowerCase();
  let out = "";
  let lastDash = false;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlnum) {
      out += lower[i]!;
      lastDash = false;
    } else if (out.length > 0 && !lastDash) {
      out += "-";
      lastDash = true;
    }
  }
  return out.endsWith("-") ? out.slice(0, -1) : out;
}

export function formatPropertyValue(expr: unknown): string | undefined {
  if (expr == null) return undefined;
  if (typeof expr === "string" || typeof expr === "number" || typeof expr === "boolean") {
    return String(expr);
  }
  if (typeof expr === "object") {
    const obj = expr as { text?: unknown; value?: unknown; toJSON?: unknown };
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.value === "string" || typeof obj.value === "number" || typeof obj.value === "boolean") {
      return String(obj.value);
    }
    const json = typeof obj.toJSON === "function" ? (obj.toJSON as () => unknown)() : obj.toJSON;
    if (json != null && typeof json !== "object") {
      return String(json);
    }
  }
  return undefined;
}

export function collectAllComponents(
  ci: ModelicaClassInstance,
  visited = new Set<ModelicaClassInstance>(),
): ModelicaComponentInstance[] {
  if (!ci || visited.has(ci)) return [];
  visited.add(ci);
  const byName = new Map<string, ModelicaComponentInstance>();
  const extendsList = ci.extendsClassInstances ?? [];
  for (const ext of extendsList) {
    const base = ext?.classInstance ?? ext;
    if (base && typeof base === "object") {
      for (const comp of collectAllComponents(base, visited)) {
        if (comp.name) byName.set(comp.name, comp);
      }
    }
  }
  if (ci.components) {
    for (const comp of ci.components) {
      if (comp.name) byName.set(comp.name, comp);
    }
  }
  return Array.from(byName.values());
}

export function stripQuotes(val: string): string {
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  return val;
}

export function stripCommentsAndStrings(text: string): string {
  let out = "";
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i]!;
    if (ch === "/" && i + 1 < len && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end !== -1) {
        out += " ";
        i = end + 2;
        continue;
      }
    } else if (ch === "/" && i + 1 < len && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      out += " ";
      i = nl === -1 ? len : nl;
      continue;
    } else if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        if (text[j] === "\\") {
          j += 2;
        } else if (text[j] === '"') {
          j++;
          closed = true;
          break;
        } else {
          j++;
        }
      }
      if (closed) {
        out += " ";
        i = j;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function stripAnnotationsAndComments(text: string): string {
  const stripped = stripCommentsAndStrings(text);
  let out = "";
  let i = 0;
  const len = stripped.length;
  while (i < len) {
    if (matchesCiKeywordAt(stripped, i, "annotation")) {
      let j = i + "annotation".length;
      while (j < len && isAsciiWhitespaceCode(stripped.charCodeAt(j))) j++;
      if (j < len && stripped[j] === "(") {
        let depth = 1;
        let k = j + 1;
        let stoppedOnSemi = false;
        while (k < len && depth > 0) {
          const c = stripped[k]!;
          if (c === ";") {
            stoppedOnSemi = true;
            break;
          }
          if (c === "(") depth++;
          else if (c === ")") depth--;
          k++;
        }
        if (!stoppedOnSemi && depth === 0) {
          out += " ";
          i = k;
          continue;
        }
      }
    }
    out += stripped[i]!;
    i++;
  }
  return out;
}

/**
 * Returns true when a connect equation is nested inside a conditional/when equation
 * or an inheritance `break connect(...)` modification, so it should not be emitted as
 * an unconditional graphical diagram connection (`for`-loop connects are kept).
 */
export function isNonGraphicalConnectEquation(conn: unknown): boolean {
  if (!conn || typeof conn !== "object") return false;
  const obj = conn as { cstNode?: DataSyntaxNode | null; abstractSyntaxNode?: DataSyntaxNode | null };
  let curr = (obj.cstNode ?? obj.abstractSyntaxNode)?.parent ?? null;
  while (curr) {
    const t = curr.type;
    if (
      t === "if_equation" ||
      t === "IfEquation" ||
      t === "when_equation" ||
      t === "WhenEquation" ||
      t === "inheritance_modification" ||
      t === "InheritanceModification"
    ) {
      return true;
    }
    if (
      t === "equation_section" ||
      t === "EquationSection" ||
      t === "class_specifier" ||
      t === "ClassSpecifier" ||
      t === "class_definition" ||
      t === "ClassDefinition"
    ) {
      return false;
    }
    curr = curr.parent ?? null;
  }
  return false;
}
