// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_CODE_PREVIEW_LINES = 12;
const MAX_PARSE_CHARS = 24_000;

const DEFAULT_TOKEN_TYPES = [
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

// Matches msx-sandbox-light and msx-sandbox-dark in sandbox-monaco.ts
const SEMANTIC_TOKEN_COLORS: Record<string, { light: string; dark: string }> = {
  keyword: { light: "#0000FF", dark: "#569CD6" },
  type: { light: "#267F99", dark: "#4EC9B0" },
  class: { light: "#267F99", dark: "#4EC9B0" },
  struct: { light: "#267F99", dark: "#4EC9B0" },
  interface: { light: "#267F99", dark: "#4EC9B0" },
  namespace: { light: "#267F99", dark: "#4EC9B0" },
  function: { light: "#795E26", dark: "#DCDCAA" },
  method: { light: "#795E26", dark: "#DCDCAA" },
  annotation: { light: "#795E26", dark: "#DCDCAA" },
  parameter: { light: "#001080", dark: "#9CDCFE" },
  variable: { light: "#001080", dark: "#9CDCFE" },
  property: { light: "#001080", dark: "#9CDCFE" },
  enumMember: { light: "#0070C1", dark: "#4FC1FF" },
  macro: { light: "#0000FF", dark: "#569CD6" },
  identifier: { light: "#000000", dark: "#D4D4D4" },
  string: { light: "#A31515", dark: "#CE9178" },
  number: { light: "#098658", dark: "#B5CEA8" },
  comment: { light: "#008000", dark: "#6A9955" },
  operator: { light: "#000000", dark: "#D4D4D4" },
  delimiter: { light: "#000000", dark: "#D4D4D4" },
  constant: { light: "#0070C1", dark: "#4FC1FF" },
  label: { light: "#795E26", dark: "#DCDCAA" },
  regexp: { light: "#811F3F", dark: "#D16969" },
};

const DEFAULT_COLOR = { light: "#000000", dark: "#D4D4D4" };

interface CharColor {
  light: string;
  dark: string;
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseShikiLineColors(lineHtml: string | undefined, lineLen: number): CharColor[] {
  const colors: CharColor[] = Array.from({ length: lineLen }, () => ({ ...DEFAULT_COLOR }));
  if (!lineHtml) return colors;

  const spanRe = /<span\s+style="([^"]*)"[^>]*>([\s\S]*?)<\/span>/g;
  let pos = 0;
  let lastEnd = 0;
  let m: RegExpExecArray | null;

  while ((m = spanRe.exec(lineHtml)) !== null) {
    if (m.index > lastEnd) {
      const plain = decodeHtmlEntities(lineHtml.slice(lastEnd, m.index).replace(/<[^>]+>/g, ""));
      pos += plain.length;
    }
    const style = m[1] ?? "";
    const text = decodeHtmlEntities(m[2] ?? "");
    const lightMatch = /--shiki-light:\s*([^;"]+)/i.exec(style);
    const darkMatch = /--shiki-dark:\s*([^;"]+)/i.exec(style);
    const colorMatch = /(?:^|;)\s*color:\s*([^;"]+)/i.exec(style);
    const light = lightMatch?.[1]?.trim() || colorMatch?.[1]?.trim() || DEFAULT_COLOR.light;
    const dark = darkMatch?.[1]?.trim() || colorMatch?.[1]?.trim() || DEFAULT_COLOR.dark;
    for (let i = 0; i < text.length && pos + i < lineLen; i++) {
      colors[pos + i] = { light, dark };
    }
    pos += text.length;
    lastEnd = m.index + m[0].length;
  }

  return colors;
}

function renderColoredLine(rawLine: string, colors: CharColor[]): string {
  if (rawLine.length === 0) return " ";
  const out: string[] = [];
  let runStart = 0;
  let runLight = colors[0]?.light ?? DEFAULT_COLOR.light;
  let runDark = colors[0]?.dark ?? DEFAULT_COLOR.dark;

  for (let i = 1; i <= rawLine.length; i++) {
    const c = colors[i];
    if (i === rawLine.length || !c || c.light !== runLight || c.dark !== runDark) {
      const slice = escapeHtml(rawLine.slice(runStart, i));
      out.push(`<span style="--shiki-light:${runLight};--shiki-dark:${runDark}">${slice}</span>`);
      if (i < rawLine.length && c) {
        runStart = i;
        runLight = c.light;
        runDark = c.dark;
      }
    }
  }
  return out.join("");
}

interface LoadedParserHandle {
  parser: { parse(text: string): { rootNode?: unknown; delete?: () => void } };
  facade: { getSemanticTokens?(rootPtr: number, sourceCode?: string): Uint32Array | null | undefined };
  tokenTypes: string[];
}

async function loadLangWasmParser(repoRoot: string, slug: string): Promise<LoadedParserHandle | null> {
  const langDir = path.join(repoRoot, "languages", slug);
  if (!fs.existsSync(langDir)) return null;

  const coreWasmPath = path.join(repoRoot, "packages/dsl/dist/modelscript-core.wasm");
  const distTables = path.join(langDir, "dist", "parser.tables.bin");
  const distWasm = path.join(langDir, "dist", "parser.wasm");
  const rootWasm = path.join(langDir, "parser.wasm");
  const distBindings = path.join(langDir, "dist", "src-gen", "bindings.js");
  const srcGenBindings = path.join(langDir, "src-gen", "bindings.js");
  const bindingsPath = fs.existsSync(distBindings)
    ? distBindings
    : fs.existsSync(srcGenBindings)
      ? srcGenBindings
      : null;

  let syntaxNames: string[] | undefined;
  let fieldNames: Record<string, number> | undefined;
  let tokenTypes = DEFAULT_TOKEN_TYPES;

  if (bindingsPath) {
    try {
      const mod = (await import(pathToFileURL(bindingsPath).href)) as {
        SYNTAX_NAMES?: string[];
        FIELD_NAMES?: Record<string, number>;
        semanticLegend?: { tokenTypes?: string[] };
      };
      if (Array.isArray(mod.SYNTAX_NAMES) && mod.SYNTAX_NAMES.length > 0) syntaxNames = mod.SYNTAX_NAMES;
      if (mod.FIELD_NAMES && typeof mod.FIELD_NAMES === "object") fieldNames = mod.FIELD_NAMES;
      if (Array.isArray(mod.semanticLegend?.tokenTypes) && mod.semanticLegend.tokenTypes.length > 0) {
        tokenTypes = mod.semanticLegend.tokenTypes;
      }
    } catch {
      // Optional companion bindings
    }
  }

  try {
    if (fs.existsSync(distTables) && fs.existsSync(coreWasmPath)) {
      const { parser, facade } = await createWasmParser(coreWasmPath, {
        tablesBlob: distTables,
        syntaxNames,
        fieldNames,
      });
      return { parser, facade, tokenTypes };
    }
    const wasmSrc = fs.existsSync(distWasm) ? distWasm : fs.existsSync(rootWasm) ? rootWasm : null;
    if (wasmSrc) {
      const { parser, facade } = await createWasmParser(wasmSrc, { syntaxNames, fieldNames });
      return { parser, facade, tokenTypes };
    }
  } catch {
    return null;
  }

  return null;
}

export interface SemanticPreviewStats {
  wasmEnhanced: number;
  shikiFallback: number;
}

export async function buildSemanticCodePreviewLines(
  repoRoot: string,
  slug: string,
  code: string,
  shikiHighlightedLines: unknown,
  stats?: SemanticPreviewStats,
): Promise<string[]> {
  const rawLines = code.split(/\r?\n/);
  const previewLines = rawLines.slice(0, MAX_CODE_PREVIEW_LINES);
  const shikiArr = Array.isArray(shikiHighlightedLines) ? shikiHighlightedLines.map((l) => String(l)) : [];

  const handle = await loadLangWasmParser(repoRoot, slug);
  if (!handle || typeof handle.facade.getSemanticTokens !== "function") {
    if (stats) stats.shikiFallback++;
    if (shikiArr.length > 0) return shikiArr.slice(0, MAX_CODE_PREVIEW_LINES);
    return previewLines.map((l) => (l ? `<span>${escapeHtml(l)}</span>` : " "));
  }

  const parseCode = code.length > MAX_PARSE_CHARS ? code.slice(0, MAX_PARSE_CHARS) : code;
  let tree: { rootNode?: unknown; delete?: () => void } | null = null;
  let wasmTokens: Uint32Array | null | undefined = null;

  try {
    tree = handle.parser.parse(parseCode);
    const rootNode = tree?.rootNode as { getPtr?: () => number; ptr?: number; id?: number } | undefined;
    const treeAny = tree as { rootPtr?: number } | null;
    const rawPtr =
      typeof rootNode?.getPtr === "function" ? rootNode.getPtr() : (rootNode?.ptr ?? rootNode?.id ?? treeAny?.rootPtr);
    const rootPtr = typeof rawPtr === "number" && rawPtr > 0 ? rawPtr : 0;
    if (rootPtr > 0) {
      wasmTokens = handle.facade.getSemanticTokens(rootPtr, parseCode);
    }
  } catch {
    wasmTokens = null;
  } finally {
    try {
      tree?.delete?.();
    } catch {
      // ignore cleanup errors
    }
  }

  if (!wasmTokens || wasmTokens.length < 4) {
    if (stats) stats.shikiFallback++;
    if (shikiArr.length > 0) return shikiArr.slice(0, MAX_CODE_PREVIEW_LINES);
    return previewLines.map((l) => (l ? `<span>${escapeHtml(l)}</span>` : " "));
  }

  // Compute line start/end offsets in `code` for the first MAX_CODE_PREVIEW_LINES lines
  const lineOffsets: Array<{ start: number; end: number; raw: string }> = [];
  let cursor = 0;
  for (let i = 0; i < previewLines.length; i++) {
    const raw = previewLines[i]!;
    const start = cursor;
    const end = start + raw.length;
    lineOffsets.push({ start, end, raw });
    // Advance past \r\n or \n
    cursor = end;
    if (code[cursor] === "\r") cursor++;
    if (code[cursor] === "\n") cursor++;
  }
  const previewEndOffset = lineOffsets.length > 0 ? lineOffsets[lineOffsets.length - 1]!.end : 0;

  const lineColors = lineOffsets.map((lo, idx) => parseShikiLineColors(shikiArr[idx], lo.raw.length));

  let appliedCount = 0;
  for (let i = 0; i + 3 < wasmTokens.length; i += 4) {
    const startOff = wasmTokens[i]!;
    const len = wasmTokens[i + 1]!;
    const typeId = wasmTokens[i + 2]!;
    if (len <= 0 || startOff >= previewEndOffset) continue;
    const typeName = handle.tokenTypes[typeId] ?? DEFAULT_TOKEN_TYPES[typeId];
    const tokColor = typeName ? SEMANTIC_TOKEN_COLORS[typeName] : undefined;
    if (!tokColor) continue;

    const tokEnd = Math.min(previewEndOffset, startOff + len);
    for (let li = 0; li < lineOffsets.length; li++) {
      const lo = lineOffsets[li]!;
      if (tokEnd <= lo.start || startOff >= lo.end) continue;
      const localStart = Math.max(0, startOff - lo.start);
      const localEnd = Math.min(lo.raw.length, tokEnd - lo.start);
      const cols = lineColors[li]!;
      for (let ci = localStart; ci < localEnd; ci++) {
        cols[ci] = { light: tokColor.light, dark: tokColor.dark };
      }
      appliedCount++;
    }
  }

  if (appliedCount === 0) {
    if (stats) stats.shikiFallback++;
    if (shikiArr.length > 0) return shikiArr.slice(0, MAX_CODE_PREVIEW_LINES);
    return previewLines.map((l) => (l ? `<span>${escapeHtml(l)}</span>` : " "));
  }

  if (stats) stats.wasmEnhanced++;
  return lineOffsets.map((lo, idx) => renderColoredLine(lo.raw, lineColors[idx]!));
}
