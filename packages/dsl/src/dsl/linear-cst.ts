// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-allocation linear-memory CST traversal helpers over WASM GLR `Tree` buffers.
 *
 * Reads node headers, sibling/child pointers, byte spans, and line offsets
 * directly from `tree.mem32` without instantiating JS `SyntaxNode` objects
 * or touching `tree.rootNode`.
 */

import type { WasmSyntaxErrorSpan } from "../bindings/javascript/bindings.js";

const AST_FLAG_IS_LEAF_WORD0 = 8192 << 16;
const AST_FLAG_INVISIBLE = 4;
const AST_FLAG_HAS_ERROR = 128;
const AST_FLAG_IS_MISSING = 256;

/** Raw linear-memory view over a parsed WASM `Tree`. */
export interface LinearCstView {
  mem32: Uint32Array;
  rootPtr: number;
  sourceCode: string;
  syntaxNames: readonly string[];
  encMult: number;
  encoding: number;
  isCharKernel: boolean;
  lineStarts: readonly number[];
  byteToOffset?: ((byteOffset: number) => number) | undefined;
}

/** A single leaf token extracted from linear memory without `SyntaxNode` allocation. */
export interface LinearCstToken {
  type: string;
  text: string;
  startOffset: number;
  endOffset: number;
  row: number;
}

/** Leaf tokens grouped by 0-based source line row. */
export interface LinearCstLine {
  row: number;
  tokens: LinearCstToken[];
}

/** Generic S-expression node decoded from a `Document -> SExpr` linear CST. */
export type LinearSExprItem =
  | {
      kind: "list";
      head: string;
      items: LinearSExprItem[];
      startOffset: number;
      endOffset: number;
    }
  | {
      kind: "atom";
      tokenType: string;
      rawText: string;
      startOffset: number;
      endOffset: number;
    };

/** JSON value types produced by `parseJsonFromLinearCst`. */
export type LinearJsonValue = null | boolean | number | string | LinearJsonValue[] | { [key: string]: LinearJsonValue };

interface RawTreeLike {
  rootPtr?: number;
  mem32?: Uint32Array;
  sourceCode?: string;
  _encMult?: number;
  _encoding?: number;
  lineStarts?: readonly number[];
  byteToOffset?: (byteOffset: number) => number;
  facade?: {
    syntaxNames?: readonly string[];
    isCharOffsetKernel?: () => boolean;
    getInputEncoding?: () => number;
  };
}

/** Reads the 16-bit grammar symbol `typeId` from a WASM CST node header. */
export function readLinearTypeId(mem32: Uint32Array, ptr: number): number {
  return mem32[ptr >>> 2]! & 0xffff;
}

/** Reads the upper 16-bit node flags from a WASM CST node header. */
export function readLinearFlags(mem32: Uint32Array, ptr: number): number {
  return mem32[ptr >>> 2]! >>> 16;
}

/** Reads the raw encoded byte/char length of a WASM CST node. */
export function readLinearByteLength(mem32: Uint32Array, ptr: number): number {
  const w1 = mem32[(ptr + 4) >>> 2]!;
  return (mem32[ptr >>> 2]! & AST_FLAG_IS_LEAF_WORD0) !== 0 ? w1 & 0xfff : w1;
}

/** Reads the raw leading trivia padding before a WASM CST node. */
export function readLinearPadding(mem32: Uint32Array, ptr: number): number {
  return (mem32[ptr >>> 2]! & AST_FLAG_IS_LEAF_WORD0) !== 0
    ? (mem32[(ptr + 4) >>> 2]! >>> 12) & 0xfff
    : mem32[(ptr + 8) >>> 2]!;
}

/** Reads the first child pointer of a WASM CST node (`0` for leaves). */
export function readLinearFirstChild(mem32: Uint32Array, ptr: number): number {
  return (mem32[ptr >>> 2]! & AST_FLAG_IS_LEAF_WORD0) !== 0 ? 0 : mem32[(ptr + 12) >>> 2]!;
}

/** Reads the next sibling pointer of a WASM CST node (`0` if last sibling). */
export function readLinearNextSibling(mem32: Uint32Array, ptr: number): number {
  return (mem32[ptr >>> 2]! & AST_FLAG_IS_LEAF_WORD0) !== 0 ? mem32[(ptr + 8) >>> 2]! : mem32[(ptr + 16) >>> 2]!;
}

/**
 * Creates a zero-allocation `LinearCstView` from a parsed WASM `Tree`.
 * Never accesses `tree.rootNode` or allocates any `SyntaxNode`.
 */
export function createLinearCstView(tree: unknown): LinearCstView | null {
  if (!tree || typeof tree !== "object") return null;
  const t = tree as RawTreeLike;
  if (typeof t.rootPtr !== "number" || t.rootPtr <= 0 || !t.mem32) return null;
  const enc = typeof t._encoding === "number" ? t._encoding : (t.facade?.getInputEncoding?.() ?? 1);
  const isCharKernel = Boolean(t.facade?.isCharOffsetKernel?.());
  const encMult =
    typeof t._encMult === "number"
      ? t._encMult
      : isCharKernel
        ? 1
        : enc === 1 || enc === 2
          ? 2
          : enc === 3 || enc === 4
            ? 4
            : 1;
  return {
    mem32: t.mem32,
    rootPtr: t.rootPtr,
    sourceCode: typeof t.sourceCode === "string" ? t.sourceCode : "",
    syntaxNames: t.facade?.syntaxNames ?? [],
    encMult,
    encoding: enc,
    isCharKernel,
    lineStarts: Array.isArray(t.lineStarts) ? t.lineStarts : [0],
    byteToOffset: typeof t.byteToOffset === "function" ? (b: number) => t.byteToOffset!(b) : undefined,
  };
}

/** Resolves a WASM `typeId` to its normalized grammar type name (`T_` stripped, `0` -> `"ERROR"`). */
export function getLinearTypeName(view: LinearCstView, typeId: number): string {
  if (typeId === 0) return "ERROR";
  let name = view.syntaxNames[typeId] ?? `node_${typeId}`;
  if (name.startsWith("T_")) name = name.substring(2);
  return name;
}

/** Converts a raw WASM offset into a UTF-16 character index in `view.sourceCode`. */
export function rawToCharOffset(view: LinearCstView, rawOffset: number): number {
  if (rawOffset <= 0) return 0;
  if (!view.isCharKernel && view.encoding === 0 && view.byteToOffset) {
    return view.byteToOffset(rawOffset);
  }
  return Math.floor(rawOffset / view.encMult);
}

/** Computes the 0-based source line row for a raw WASM offset via binary search over `lineStarts`. */
export function rawOffsetToRow(view: LinearCstView, rawOffset: number): number {
  const ls = view.lineStarts;
  let low = 0;
  let high = ls.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (ls[mid]! <= rawOffset) {
      if (mid === ls.length - 1 || ls[mid + 1]! > rawOffset) return mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return 0;
}

/** Computes `[startChar, endChar]` character offsets for a node at `(ptr, rawOffset)`. */
export function getLinearCharSpan(view: LinearCstView, ptr: number, rawOffset: number): [number, number] {
  const pad = readLinearPadding(view.mem32, ptr);
  const len = readLinearByteLength(view.mem32, ptr);
  const startRaw = rawOffset + pad;
  const endRaw = startRaw + len;
  return [rawToCharOffset(view, startRaw), rawToCharOffset(view, endRaw)];
}

/** Slices the source text for a node at `(ptr, rawOffset)` without allocating any node wrapper. */
export function getLinearNodeText(view: LinearCstView, ptr: number, rawOffset: number): string {
  const [startChar, endChar] = getLinearCharSpan(view, ptr, rawOffset);
  return view.sourceCode.slice(startChar, endChar);
}

/**
 * Visits all visible children of `ptr` (flattening `_`-prefixed and invisible nodes iteratively)
 * using flat integer stacks and zero `SyntaxNode` allocations.
 * Return `false` from `visitor` to stop early.
 */
export function visitVisibleChildren(
  view: LinearCstView,
  ptr: number,
  rawOffset: number,
  visitor: (childPtr: number, childRawOffset: number, typeName: string, typeId: number, flags: number) => unknown,
): void {
  const mem32 = view.mem32;
  const pad = readLinearPadding(mem32, ptr);
  let curPtr = readLinearFirstChild(mem32, ptr);
  let curOff = rawOffset + pad;
  const stackPtr: number[] = [];
  const stackOff: number[] = [];

  while (true) {
    if (curPtr !== 0) {
      const typeId = readLinearTypeId(mem32, curPtr);
      const flags = readLinearFlags(mem32, curPtr);
      const cPad = readLinearPadding(mem32, curPtr);
      const cLen = readLinearByteLength(mem32, curPtr);
      const nextPtr = readLinearNextSibling(mem32, curPtr);
      const nextOff = curOff + cPad + cLen;
      const rawName = typeId === 0 ? "ERROR" : (view.syntaxNames[typeId] ?? `node_${typeId}`);
      const isInvisible = (flags & AST_FLAG_INVISIBLE) !== 0 || rawName.startsWith("_");

      if (isInvisible) {
        stackPtr.push(nextPtr);
        stackOff.push(nextOff);
        curPtr = readLinearFirstChild(mem32, curPtr);
        curOff = curOff + cPad;
        continue;
      }

      const typeName = rawName.startsWith("T_") ? rawName.substring(2) : rawName;
      if (visitor(curPtr, curOff, typeName, typeId, flags) === false) {
        return;
      }
      curPtr = nextPtr;
      curOff = nextOff;
    } else {
      if (stackPtr.length === 0) break;
      curPtr = stackPtr.pop()!;
      curOff = stackOff.pop()!;
    }
  }
}

/**
 * Walks all visible leaf tokens in document order, invoking `visitor` for each non-empty leaf.
 */
export function forEachLinearLeaf(
  view: LinearCstView,
  visitor: (ptr: number, startOffset: number, endOffset: number, row: number, typeName: string, text: string) => void,
): void {
  const walk = (ptr: number, rawOffset: number, typeName: string, typeId: number): void => {
    const firstChild = readLinearFirstChild(view.mem32, ptr);
    if (firstChild === 0) {
      if (typeId === 0) return;
      const pad = readLinearPadding(view.mem32, ptr);
      const len = readLinearByteLength(view.mem32, ptr);
      const startRaw = rawOffset + pad;
      const startOffset = rawToCharOffset(view, startRaw);
      const endOffset = rawToCharOffset(view, startRaw + len);
      if (endOffset <= startOffset) return;
      const text = view.sourceCode.slice(startOffset, endOffset);
      if (!text) return;
      const row = rawOffsetToRow(view, startRaw);
      visitor(ptr, startOffset, endOffset, row, typeName, text);
      return;
    }
    visitVisibleChildren(view, ptr, rawOffset, (childPtr, childOff, childType, childTypeId) => {
      walk(childPtr, childOff, childType, childTypeId);
    });
  };

  const rootTypeId = readLinearTypeId(view.mem32, view.rootPtr);
  walk(view.rootPtr, 0, getLinearTypeName(view, rootTypeId), rootTypeId);
}

/**
 * Groups all visible non-error leaf tokens from a WASM `Tree` by 0-based source line row.
 */
export function collectLinearLines(tree: unknown): LinearCstLine[] {
  const view = createLinearCstView(tree);
  if (!view) return [];
  const lines: LinearCstLine[] = [];
  let currentLine: LinearCstLine | null = null;

  forEachLinearLeaf(view, (_ptr, startOffset, endOffset, row, type, text) => {
    if (!currentLine || currentLine.row !== row) {
      currentLine = { row, tokens: [] };
      lines.push(currentLine);
    }
    currentLine.tokens.push({ type, text, startOffset, endOffset, row });
  });

  return lines;
}

/**
 * Streams visible non-error leaf tokens grouped by 0-based source line row
 * without allocating an outer line array. Supports optional `[startRow, endRow]`
 * bounds for incremental re-decoding and skips comment token types.
 */
export function iterateLinearCstLines(
  view: LinearCstView,
  onLine: (row: number, tokens: readonly LinearCstToken[]) => void,
  options?: {
    startRow?: number | undefined;
    endRow?: number | undefined;
    skipTypes?: ReadonlySet<string> | undefined;
  },
): void {
  const startRow = options?.startRow ?? 0;
  const endRow = options?.endRow ?? Number.MAX_SAFE_INTEGER;
  const skipTypes = options?.skipTypes;
  let currentRow = -1;
  let buf: LinearCstToken[] = [];

  forEachLinearLeaf(view, (_ptr, startOffset, endOffset, row, type, text) => {
    if (row < startRow || row > endRow) return;
    if (skipTypes?.has(type)) return;
    if (row !== currentRow) {
      if (buf.length > 0) {
        onLine(currentRow, buf);
        buf = [];
      }
      currentRow = row;
    }
    buf.push({ type, text, startOffset, endOffset, row });
  });

  if (buf.length > 0) {
    onLine(currentRow, buf);
  }
}

/** Fast numeric parser for a `LinearCstToken` text slice (`NaN` if invalid). */
export function parseLinearTokenF64(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return Number.NaN;
  return Number(trimmed);
}

/**
 * Merges contiguous WASM tokens on a `LinearCstLine` (where `prev.endOffset === cur.startOffset`)
 * into whitespace-separated words without regex line splitting.
 */
export function linearLineToWords(line: LinearCstLine): string[] {
  const words: string[] = [];
  let prevEnd = -1;
  for (const tok of line.tokens) {
    if (words.length > 0 && tok.startOffset === prevEnd) {
      words[words.length - 1] += tok.text;
    } else {
      words.push(tok.text);
    }
    prevEnd = tok.endOffset;
  }
  return words;
}

/**
 * Reconstructs normalized text for a `LinearCstLine` from its WASM tokens
 * (comments already stripped by `extras`), preserving token adjacency.
 */
export function linearLineToText(line: LinearCstLine): string {
  return linearLineToWords(line).join(" ");
}

/**
 * Splits a `LinearCstLine` on unquoted `,` tokens, preserving adjacency within each field.
 */
export function linearLineToCommaFields(line: LinearCstLine): string[] {
  const fields: string[] = [];
  let current = "";
  let prevEnd = -1;
  for (const tok of line.tokens) {
    if (tok.text === ",") {
      fields.push(current.trim());
      current = "";
      prevEnd = -1;
      continue;
    }
    if (current.length > 0) {
      current += tok.startOffset === prevEnd ? tok.text : ` ${tok.text}`;
    } else {
      current = tok.text;
    }
    prevEnd = tok.endOffset;
  }
  if (current.length > 0 || fields.length > 0) {
    fields.push(current.trim());
  }
  return fields;
}

/**
 * Walks a WASM `Tree` directly in linear memory and extracts bounded `ERROR` / `isMissing`
 * syntax error spans (1-indexed lines and columns) without allocating `SyntaxNode` objects.
 */
export function collectLinearSyntaxErrors(tree: unknown, maxErrors = 25): WasmSyntaxErrorSpan[] {
  const view = createLinearCstView(tree);
  if (!view) return [];
  const out: WasmSyntaxErrorSpan[] = [];
  const ls = view.lineStarts;

  const toLineCol = (rawPos: number, charOffset: number): { line: number; col: number } => {
    const row = rawOffsetToRow(view, rawPos);
    const lineStartChar = rawToCharOffset(view, ls[row] ?? 0);
    return { line: row + 1, col: Math.max(1, charOffset - lineStartChar + 1) };
  };

  const visit = (ptr: number, rawOffset: number, typeName: string, typeId: number, flags: number): void => {
    if (out.length >= maxErrors) return;
    const isMissing = (flags & AST_FLAG_IS_MISSING) !== 0;
    const isError = typeId === 0 || typeName === "ERROR";
    if (isError || isMissing) {
      const pad = readLinearPadding(view.mem32, ptr);
      const len = readLinearByteLength(view.mem32, ptr);
      const startRaw = rawOffset + pad;
      const endRaw = startRaw + len;
      const startOffset = rawToCharOffset(view, startRaw);
      const endOffset = Math.max(startOffset, rawToCharOffset(view, endRaw));
      const startLC = toLineCol(startRaw, startOffset);
      const endLC = toLineCol(endRaw, endOffset);
      const rawText = view.sourceCode.slice(startOffset, endOffset).trim().replace(/\s+/g, " ");
      const snippet = rawText.length > 32 ? `${rawText.slice(0, 32)}...` : rawText;
      out.push({
        message: isMissing
          ? `Missing expected syntax element${typeName && typeName !== "ERROR" ? ` '${typeName}'` : ""}.`
          : snippet
            ? `Unexpected syntax near '${snippet}'.`
            : "Syntax error in input.",
        startLine: startLC.line,
        startColumn: startLC.col,
        endLine: endLC.line,
        endColumn: Math.max(startLC.col + 1, endLC.col),
        startOffset,
        endOffset,
      });
      return;
    }
    const hasError = (flags & (AST_FLAG_HAS_ERROR | AST_FLAG_IS_MISSING)) !== 0;
    if (!hasError) return;
    visitVisibleChildren(view, ptr, rawOffset, (childPtr, childOff, childType, childTypeId, childFlags) => {
      if (out.length >= maxErrors) return false;
      visit(childPtr, childOff, childType, childTypeId, childFlags);
      return true;
    });
  };

  const rootTypeId = readLinearTypeId(view.mem32, view.rootPtr);
  const rootFlags = readLinearFlags(view.mem32, view.rootPtr);
  visit(view.rootPtr, 0, getLinearTypeName(view, rootTypeId), rootTypeId, rootFlags);
  return out;
}

/** Decodes a JSON string token slice (including escape sequences) without `JSON.parse`. */
function decodeJsonStringLiteral(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"') return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= inner.length) break;
    const esc = inner[i]!;
    switch (esc) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "/":
        out += "/";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += "\\u";
        }
        break;
      }
      default:
        out += esc;
        break;
    }
  }
  return out;
}

/**
 * Evaluates a WASM `Tree` parsed with `jsonRules` directly into JS values from linear memory,
 * without `JSON.parse` or `SyntaxNode` allocations.
 */
export function parseJsonFromLinearCst(tree: unknown): {
  value: LinearJsonValue | undefined;
  errors: WasmSyntaxErrorSpan[];
} {
  const view = createLinearCstView(tree);
  if (!view) {
    return {
      value: undefined,
      errors: [
        {
          message: "Failed to create WASM linear CST view for JSON input.",
          startLine: 1,
          startColumn: 1,
          endLine: 1,
          endColumn: 2,
          startOffset: 0,
          endOffset: 0,
        },
      ],
    };
  }
  const errors = collectLinearSyntaxErrors(tree, 10);

  const evalNode = (ptr: number, rawOffset: number, typeName: string): LinearJsonValue | undefined => {
    switch (typeName) {
      case "JsonNull":
        return null;
      case "JsonBoolean":
        return getLinearNodeText(view, ptr, rawOffset).trim() === "true";
      case "JsonNumber": {
        const num = Number(getLinearNodeText(view, ptr, rawOffset).trim());
        return Number.isFinite(num) ? num : 0;
      }
      case "JsonString":
        return decodeJsonStringLiteral(getLinearNodeText(view, ptr, rawOffset).trim());
      case "JsonArray": {
        const arr: LinearJsonValue[] = [];
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "JsonValue" || ct.startsWith("Json")) {
            const v = evalNode(cp, coff, ct);
            if (v !== undefined) arr.push(v);
          }
        });
        return arr;
      }
      case "JsonObject": {
        const obj: Record<string, LinearJsonValue> = {};
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "JsonPair") {
            let key: string | null = null;
            let val: LinearJsonValue | undefined;
            visitVisibleChildren(view, cp, coff, (pp, poff, pt) => {
              if (pt === "JsonString" && key === null) {
                key = decodeJsonStringLiteral(getLinearNodeText(view, pp, poff).trim());
              } else if (pt === "JsonValue" || (pt.startsWith("Json") && key !== null)) {
                val = evalNode(pp, poff, pt);
              }
            });
            if (key !== null && val !== undefined) {
              obj[key] = val;
            }
          }
        });
        return obj;
      }
      default: {
        let found: LinearJsonValue | undefined;
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (found !== undefined) return false;
          if (ct.startsWith("Json")) {
            found = evalNode(cp, coff, ct);
            if (found !== undefined) return false;
          }
          return true;
        });
        return found;
      }
    }
  };

  const rootTypeId = readLinearTypeId(view.mem32, view.rootPtr);
  const value = evalNode(view.rootPtr, 0, getLinearTypeName(view, rootTypeId));
  return { value, errors };
}

/**
 * Extracts top-level S-expression lists and atoms from a WASM `Tree`
 * using `Document -> SExpr` linear memory traversal with zero `SyntaxNode` allocations.
 */
export function parseSExprFromLinearCst(tree: unknown): {
  roots: LinearSExprItem[];
  errors: WasmSyntaxErrorSpan[];
} {
  const view = createLinearCstView(tree);
  if (!view) return { roots: [], errors: [] };
  const errors = collectLinearSyntaxErrors(tree, 25);
  const roots: LinearSExprItem[] = [];

  const readAtom = (ptr: number, rawOffset: number, typeName: string): LinearSExprItem => {
    const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
    return {
      kind: "atom",
      tokenType: typeName,
      rawText: view.sourceCode.slice(startOffset, endOffset),
      startOffset,
      endOffset,
    };
  };

  const readSExpr = (ptr: number, rawOffset: number): LinearSExprItem => {
    const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
    let head = "";
    const items: LinearSExprItem[] = [];
    visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct, cTypeId) => {
      if (cTypeId === 0 || ct === "ERROR") return;
      if (ct === "(" || ct === ")") return;
      if (ct === "HeadSymbol") {
        head = getLinearNodeText(view, cp, coff);
      } else if (ct === "SExpr") {
        items.push(readSExpr(cp, coff));
      } else if (ct === "Item") {
        // Unwrap Item wrapper to its inner SExpr or atom
        let innerAdded = false;
        visitVisibleChildren(view, cp, coff, (ip, icoff, it, iTypeId) => {
          if (iTypeId === 0 || it === "ERROR") return;
          innerAdded = true;
          if (it === "SExpr") {
            items.push(readSExpr(ip, icoff));
          } else {
            items.push(readAtom(ip, icoff, it));
          }
        });
        if (!innerAdded) {
          items.push(readAtom(cp, coff, ct));
        }
      } else {
        const text = getLinearNodeText(view, cp, coff);
        if (text === "(" || text === ")") return;
        items.push(readAtom(cp, coff, ct));
      }
    });
    return { kind: "list", head, items, startOffset, endOffset };
  };

  const collectTop = (ptr: number, rawOffset: number, typeName: string, typeId: number): void => {
    if (typeId === 0 || typeName === "ERROR") return;
    if (typeName === "SExpr") {
      roots.push(readSExpr(ptr, rawOffset));
      return;
    }
    visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct, cTypeId) => {
      collectTop(cp, coff, ct, cTypeId);
    });
  };

  const rootTypeId = readLinearTypeId(view.mem32, view.rootPtr);
  collectTop(view.rootPtr, 0, getLinearTypeName(view, rootTypeId), rootTypeId);
  return { roots, errors };
}
