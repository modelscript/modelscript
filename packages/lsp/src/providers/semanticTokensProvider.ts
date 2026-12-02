// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Connection,
  Range,
  SemanticTokens,
  SemanticTokensBuilder,
  SemanticTokensLegend,
  TextDocuments,
} from "vscode-languageserver";

import { TextDocument } from "vscode-languageserver-textdocument";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import type { CstNodeLike, CstParserLike, CstTreeLike } from "../utils/ast-utils.js";

const tokenTypes = [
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
];

const tokenModifiers = ["declaration", "readonly"];

const TOKEN_TYPE_INDEX = new Map<string, number>(tokenTypes.map((t, i) => [t, i]));
const TOKEN_TYPE_ALIASES: Record<string, string> = {
  identifier: "variable",
};

const legend: SemanticTokensLegend = { tokenTypes, tokenModifiers };

export { legend };

interface RawSemanticToken {
  line: number;
  char: number;
  length: number;
  typeIndex: number;
  modifier: number;
}

export interface WasmSemanticFacade {
  getSemanticTokens?: ((rootPtr: number, sourceCode?: string) => Uint32Array | null | undefined) | undefined;
  getSemanticTokensRange?:
    | ((rootPtr: number, startOffset: number, endOffset: number, sourceCode?: string) => Uint32Array | null | undefined)
    | undefined;
  exports?: Record<string, unknown> | undefined;
}

/**
 * Maps flat UTF-16 character offsets to zero-based `(line, char)` coordinates
 * without duplicating per-handler line splitting.
 */
class LineIndex {
  private readonly lineStarts: number[];
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
    this.lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        this.lineStarts.push(i + 1);
      }
    }
  }

  public lineRange(lineIdx: number): { start: number; end: number } {
    const start = this.lineStarts[lineIdx] ?? this.text.length;
    const rawEnd = lineIdx + 1 < this.lineStarts.length ? this.lineStarts[lineIdx + 1]! - 1 : this.text.length;
    const end = rawEnd > start && this.text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    return { start, end };
  }

  public positionAt(offset: number): { line: number; char: number } {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = this.lineStarts[mid]!;
      if (start <= clamped) {
        if (mid + 1 >= this.lineStarts.length || this.lineStarts[mid + 1]! > clamped) {
          return { line: mid, char: clamped - start };
        }
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return { line: 0, char: clamped };
  }
}

/**
 * Shared token buffer handling deduplication, sorting, overlap prevention, and multi-line emission.
 */
class TokenCollector {
  private readonly rawTokens: RawSemanticToken[] = [];
  private readonly seenPositions = new Set<string>();

  public push(line: number, char: number, length: number, typeName: string, modifier = 0): void {
    if (length <= 0 || line < 0 || char < 0) return;
    const canonicalType = TOKEN_TYPE_INDEX.has(typeName) ? typeName : TOKEN_TYPE_ALIASES[typeName];
    const typeIndex = canonicalType !== undefined ? TOKEN_TYPE_INDEX.get(canonicalType) : undefined;
    if (typeIndex === undefined) return;
    const key = `${line}:${char}`;
    if (this.seenPositions.has(key)) return;
    this.seenPositions.add(key);
    this.rawTokens.push({ line, char, length, typeIndex, modifier });
  }

  public pushOffsetSpan(
    lineIndex: LineIndex,
    startOffset: number,
    endOffset: number,
    typeName: string,
    modifier = 0,
    filterRange?: { startOffset: number; endOffset: number },
  ): void {
    if (endOffset <= startOffset) return;
    if (filterRange && (endOffset <= filterRange.startOffset || startOffset >= filterRange.endOffset)) {
      return;
    }
    const startPos = lineIndex.positionAt(startOffset);
    const endPos = lineIndex.positionAt(endOffset);
    if (startPos.line === endPos.line) {
      this.push(startPos.line, startPos.char, endPos.char - startPos.char, typeName, modifier);
      return;
    }
    for (let line = startPos.line; line <= endPos.line; line++) {
      const range = lineIndex.lineRange(line);
      const segStart = line === startPos.line ? startOffset : range.start;
      const segEnd = line === endPos.line ? Math.min(endOffset, range.end) : range.end;
      const len = segEnd - segStart;
      if (len > 0) {
        if (filterRange && (segEnd <= filterRange.startOffset || segStart >= filterRange.endOffset)) {
          continue;
        }
        this.push(line, segStart - range.start, len, typeName, modifier);
      }
    }
  }

  public flushToData(): number[] {
    const builder = new SemanticTokensBuilder();
    this.rawTokens.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.char - b.char));
    let lastLine = -1;
    let lastEndChar = -1;
    for (const token of this.rawTokens) {
      if (token.line > lastLine || token.char >= lastEndChar) {
        lastLine = token.line;
        lastEndChar = token.char + token.length;
        builder.push(token.line, token.char, token.length, token.typeIndex, token.modifier);
      }
    }
    return builder.build().data;
  }
}

/**
 * Resolves the linear-memory WASM CST root pointer and parser facade from a parsed tree
 * and optional registered plugin.
 */
export function resolveWasmFacadeAndRoot(
  tree: CstTreeLike | null | undefined,
  plugin?: { facade?: WasmSemanticFacade | null | undefined } | null,
): {
  rootPtr: number | undefined;
  wasmFacade: WasmSemanticFacade | undefined;
} {
  let pluginFacade: WasmSemanticFacade | undefined;
  const readPluginFacade = (): WasmSemanticFacade | undefined => {
    if (pluginFacade !== undefined || !plugin) return pluginFacade;
    try {
      pluginFacade = plugin.facade ?? undefined;
    } catch {
      pluginFacade = undefined;
    }
    return pluginFacade;
  };
  if (!tree?.rootNode) {
    return { rootPtr: undefined, wasmFacade: readPluginFacade() };
  }
  const rootNodeAny = tree.rootNode as CstNodeLike & { getPtr?: () => number; ptr?: number; id?: number };
  const treeAny = tree as CstTreeLike & { rootPtr?: number; facade?: WasmSemanticFacade | null };
  const rawPtr =
    typeof rootNodeAny.getPtr === "function"
      ? rootNodeAny.getPtr()
      : (rootNodeAny.ptr ?? rootNodeAny.id ?? treeAny.rootPtr);
  const rootPtr = typeof rawPtr === "number" && rawPtr > 0 ? rawPtr : undefined;
  const treeFacade = treeAny.facade ?? undefined;
  const wasmFacade =
    typeof treeFacade?.getSemanticTokens === "function" ? treeFacade : (readPluginFacade() ?? treeFacade);
  return { rootPtr, wasmFacade };
}

/**
 * Converts native WASM `getSemanticTokens` / `getSemanticTokensRange` flat 4-tuples
 * `[startOffset, length, localTypeId, localModifierMask]` into delta-encoded LSP 5-tuples.
 */
export function encodeWasmSemanticTokensToLspData(
  wasmTokens: Uint32Array | readonly number[],
  text: string,
  localLegend?: SemanticTokensLegend,
  filterRange?: { startOffset: number; endOffset: number },
): number[] {
  const lineIndex = new LineIndex(text);
  const collector = new TokenCollector();
  for (let i = 0; i + 3 < wasmTokens.length; i += 4) {
    const startOff = wasmTokens[i]!;
    const len = wasmTokens[i + 1]!;
    const localTypeId = wasmTokens[i + 2]!;
    const localModMask = wasmTokens[i + 3]!;
    if (len <= 0) continue;
    const typeName = localLegend?.tokenTypes?.[localTypeId] ?? tokenTypes[localTypeId];
    if (!typeName) continue;
    let remappedMod = 0;
    if (localModMask !== 0 && localLegend?.tokenModifiers?.length) {
      for (let bit = 0; bit < localLegend.tokenModifiers.length; bit++) {
        if ((localModMask & (1 << bit)) !== 0) {
          const globalModIdx = tokenModifiers.indexOf(localLegend.tokenModifiers[bit]!);
          if (globalModIdx >= 0) remappedMod |= 1 << globalModIdx;
        }
      }
    } else {
      remappedMod = localModMask;
    }
    collector.pushOffsetSpan(lineIndex, startOff, startOff + len, typeName, remappedMod, filterRange);
  }
  return collector.flushToData();
}

/**
 * Slices a delta-encoded LSP semantic tokens `data` array to tokens overlapping `range`,
 * re-encoding `(deltaLine, deltaStartChar)` relative to the start of the filtered list.
 */
export function sliceSemanticTokensData(data: readonly number[], range: Range): number[] {
  const out: number[] = [];
  let line = 0;
  let char = 0;
  let prevLine = 0;
  let prevChar = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    const dLine = data[i]!;
    const dChar = data[i + 1]!;
    const length = data[i + 2]!;
    const type = data[i + 3]!;
    const mod = data[i + 4]!;
    line += dLine;
    char = dLine === 0 ? char + dChar : dChar;

    if (line > range.end.line) break;
    if (line < range.start.line) continue;
    if (line === range.start.line && char + length <= range.start.character) continue;
    if (line === range.end.line && char >= range.end.character) continue;

    const outDeltaLine = line - prevLine;
    const outDeltaChar = outDeltaLine === 0 ? char - prevChar : char;
    out.push(outDeltaLine, outDeltaChar, length, type, mod);
    prevLine = line;
    prevChar = char;
  }
  return out;
}

function extractUriExtension(uri: string): string {
  const cleanUri = uri.split(/[?#]/)[0] || "";
  const dot = cleanUri.lastIndexOf(".");
  if (dot === -1) return ".mo";
  const slash = Math.max(cleanUri.lastIndexOf("/"), cleanUri.lastIndexOf("\\"));
  return dot > slash ? cleanUri.slice(dot) : ".mo";
}

interface DocumentTreeEntryLike {
  tree?: CstTreeLike | null;
  text?: string;
}

export function registerSemanticTokensProvider(
  connection: Connection,
  documents: TextDocuments<TextDocument>,
  getDocumentTree: (uri: string) => DocumentTreeEntryLike | CstTreeLike | null | undefined,
  _getSysml2Parser?: () => CstParserLike | null | undefined,
  _isSysml2ParserReady?: () => boolean,
  parseFallback?: (
    ext: string,
    text: string,
    languageId?: string,
  ) => DocumentTreeEntryLike | CstTreeLike | null | undefined,
  ensureParserLoaded?: (languageIdOrUri: string) => Promise<void>,
) {
  const tokensCache = new Map<string, { version: number; tokens: SemanticTokens }>();

  documents.onDidClose((e) => {
    tokensCache.delete(e.document.uri);
  });

  function resolveDocumentTree(
    textDocument: TextDocument,
    text: string,
  ): { tree: CstTreeLike | null | undefined; ownsFallbackTree: boolean } {
    const docTree = getDocumentTree(textDocument.uri);
    let tree: CstTreeLike | null | undefined =
      docTree && typeof docTree === "object" && "tree" in docTree
        ? docTree.tree
        : (docTree as CstTreeLike | null | undefined);
    const treeText = docTree && typeof docTree === "object" && "text" in docTree ? docTree.text : tree?.sourceCode;
    let ownsFallbackTree = false;

    if ((!tree || !tree.rootNode || (treeText && treeText !== text)) && parseFallback) {
      try {
        const ext = extractUriExtension(textDocument.uri);
        const fallbackTree = parseFallback(ext, text, textDocument.languageId);
        if (fallbackTree) {
          tree =
            typeof fallbackTree === "object" && "tree" in fallbackTree
              ? fallbackTree.tree
              : (fallbackTree as CstTreeLike);
          ownsFallbackTree = true;
        }
      } catch {
        // Ignore parse fallback error; callers return empty tokens
      }
    }
    return { tree, ownsFallbackTree };
  }

  function computeSemanticTokens(textDocument: TextDocument): SemanticTokens {
    const cached = tokensCache.get(textDocument.uri);
    if (cached && cached.version === textDocument.version) {
      return cached.tokens;
    }

    const text = textDocument.getText();
    const { tree, ownsFallbackTree } = resolveDocumentTree(textDocument, text);
    try {
      if (!tree || !tree.rootNode) {
        return { data: [] };
      }
      const pluginForTokens = globalLanguageRegistry.getPluginForLanguageIdOrUri(
        textDocument.languageId,
        textDocument.uri,
        text,
      );
      const { rootPtr, wasmFacade } = resolveWasmFacadeAndRoot(tree, pluginForTokens);
      if (!rootPtr || typeof wasmFacade?.getSemanticTokens !== "function") {
        return { data: [] };
      }
      const wasmTokens = wasmFacade.getSemanticTokens(rootPtr, text);
      const data =
        wasmTokens && wasmTokens.length >= 4
          ? encodeWasmSemanticTokensToLspData(wasmTokens, text, pluginForTokens?.semanticLegend)
          : [];
      const tokens: SemanticTokens = { data };
      tokensCache.set(textDocument.uri, { version: textDocument.version, tokens });
      return tokens;
    } catch {
      return { data: [] };
    } finally {
      if (ownsFallbackTree) {
        tree?.delete?.();
      }
    }
  }

  function computeSemanticTokensRange(textDocument: TextDocument, range: Range): SemanticTokens {
    const cached = tokensCache.get(textDocument.uri);
    if (cached && cached.version === textDocument.version) {
      return { data: sliceSemanticTokensData(cached.tokens.data, range) };
    }

    const startOffset = textDocument.offsetAt(range.start);
    const endOffset = textDocument.offsetAt(range.end);
    if (endOffset <= startOffset) {
      return { data: [] };
    }

    const text = textDocument.getText();
    const pluginForTokens = globalLanguageRegistry.getPluginForLanguageIdOrUri(
      textDocument.languageId,
      textDocument.uri,
      text,
    );

    const { tree, ownsFallbackTree } = resolveDocumentTree(textDocument, text);
    try {
      if (tree && tree.rootNode) {
        const { rootPtr, wasmFacade } = resolveWasmFacadeAndRoot(tree, pluginForTokens);
        const hasNativeRange =
          typeof wasmFacade?.getSemanticTokensRange === "function" &&
          (!("exports" in wasmFacade) || typeof wasmFacade.exports?.["lsp_semanticTokens_range"] === "function");
        if (rootPtr && hasNativeRange) {
          const wasmTokens = wasmFacade.getSemanticTokensRange!(rootPtr, startOffset, endOffset, text);
          if (wasmTokens) {
            const filterRange = { startOffset, endOffset };
            return {
              data: encodeWasmSemanticTokensToLspData(wasmTokens, text, pluginForTokens?.semanticLegend, filterRange),
            };
          }
        }
      }
    } catch {
      // Fall through to full computation + slicing
    } finally {
      if (ownsFallbackTree) {
        tree?.delete?.();
      }
    }

    const full = computeSemanticTokens(textDocument);
    return { data: sliceSemanticTokensData(full.data, range) };
  }

  function handleSemanticTokensRequest(
    uri: string,
    compute: (doc: TextDocument) => SemanticTokens,
  ): SemanticTokens | Promise<SemanticTokens> {
    const document = documents.get(uri);
    if (!document) {
      return { data: [] };
    }
    if (ensureParserLoaded && !getDocumentTree(document.uri)) {
      return ensureParserLoaded(document.languageId || document.uri).then(
        () => compute(document),
        () => compute(document),
      );
    }
    return compute(document);
  }

  connection.onRequest("textDocument/semanticTokens/full", (params) => {
    return handleSemanticTokensRequest(params.textDocument.uri, computeSemanticTokens);
  });

  connection.onRequest("textDocument/semanticTokens/range", (params) => {
    return handleSemanticTokensRequest(params.textDocument.uri, (doc) => computeSemanticTokensRange(doc, params.range));
  });
}
