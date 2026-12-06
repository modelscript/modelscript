// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/zemax`:
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintZemax } from "./lints/index.js";
import { GLASS_REFRACTIVE_INDEX, lookupGlassRefractiveIndex, parseZemax } from "./parser/index.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface ZemaxKeywordDoc {
  keyword: string;
  detail: string;
  doc: string;
}

const ZEMAX_KEYWORDS: ZemaxKeywordDoc[] = [
  {
    keyword: "VERS",
    detail: "Zemax file version",
    doc: "Declares the Zemax prescription format version and date code.",
  },
  {
    keyword: "NAME",
    detail: "Lens prescription title",
    doc: "Specifies the human-readable optical system title in Zemax `.zmx` files.",
  },
  { keyword: "UNIT", detail: "System units", doc: "Sets lens, source, and wavelength units (e.g. `UNIT MM X W UM`)." },
  {
    keyword: "ENPD",
    detail: "Entrance pupil diameter",
    doc: "Specifies the entrance pupil diameter (EPD) in lens units (mm).",
  },
  {
    keyword: "WAVM",
    detail: "Wavelength entry",
    doc: "Defines wavelength index, wavelength in micrometers (`um`), and spectral weight.",
  },
  {
    keyword: "SURF",
    detail: "Optical surface block",
    doc: "Begins sequential surface definition (`SURF 0` = Object, `1..N-1` = optical surfaces, `N` = Image).",
  },
  {
    keyword: "TYPE",
    detail: "Surface geometry type",
    doc: "Specifies the surface model (`STANDARD`, `EVENASPH`, `PARAXIAL`, `TOROIDAL`).",
  },
  {
    keyword: "CURV",
    detail: "Surface curvature (1/R)",
    doc: "Sets vertex curvature $c = 1/R$ in inverse lens units (`1/mm`). `0.0` denotes a flat surface.",
  },
  {
    keyword: "DISZ",
    detail: "Axial thickness",
    doc: "Sets axial distance to the next surface in lens units, or `INFINITY` for collimated object space.",
  },
  {
    keyword: "GLAS",
    detail: "Optical medium / glass",
    doc: "Assigns the refractive material following this surface (e.g. `N-BK7`, `SF2`, `MIRROR`).",
  },
  {
    keyword: "DIAM",
    detail: "Clear semi-diameter",
    doc: "Specifies the mechanical/optical clear semi-diameter radius of the surface.",
  },
  {
    keyword: "CONI",
    detail: "Conic constant",
    doc: "Sets conic constant $k$ (`0` = sphere, `-1` = paraboloid, `< -1` = hyperboloid).",
  },
  { keyword: "STOP", detail: "Aperture stop marker", doc: "Marks the current surface as the system aperture stop." },
  {
    keyword: "LEN",
    detail: "CODE V new lens",
    doc: "Initializes a new sequential lens prescription in CODE V (`LEN NEW`).",
  },
  {
    keyword: "TITLE",
    detail: "CODE V lens title",
    doc: "Sets the optical system title string in CODE V `.seq` format.",
  },
  { keyword: "EPD", detail: "CODE V entrance pupil", doc: "Sets entrance pupil diameter in CODE V `.seq` format." },
  {
    keyword: "WL",
    detail: "CODE V wavelengths (nm)",
    doc: "Specifies one or more design wavelengths in nanometers (`nm`).",
  },
  { keyword: "S", detail: "CODE V surface", doc: "Begins a sequential surface block in CODE V (`S 1`, `S 2`, ...)." },
  {
    keyword: "RDY",
    detail: "CODE V radius of curvature",
    doc: "Sets surface radius of curvature $R = 1/c$ in lens units (`INFINITY` or `0` = flat).",
  },
  {
    keyword: "THI",
    detail: "CODE V thickness",
    doc: "Sets axial thickness to the next surface in CODE V `.seq` format.",
  },
  {
    keyword: "GLA",
    detail: "CODE V glass material",
    doc: "Assigns optical catalog glass following the surface (e.g. `BK7_SCHOTT`, `SF2_SCHOTT`).",
  },
  { keyword: "GO", detail: "CODE V execute / end", doc: "Terminates the CODE V lens prescription entry block." },
];

function wordAtPosition(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_.-]/.test(ch);
  let start = Math.min(Math.max(0, position.character), lineText.length);
  while (start > 0 && isIdent(lineText[start - 1] ?? "")) start--;
  let end = Math.min(Math.max(0, position.character), lineText.length);
  while (end < lineText.length && isIdent(lineText[end] ?? "")) end++;

  if (end <= start) return null;
  return {
    word: lineText.slice(start, end),
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

function spanToRange(line: number, col: number, length: number): LspRange {
  const zeroLine = Math.max(0, line - 1);
  const startChar = Math.max(0, col - 1);
  return {
    start: { line: zeroLine, character: startChar },
    end: { line: zeroLine, character: startChar + Math.max(1, length) },
  };
}

/**
 * Validates a Zemax or CODE V lens prescription and returns LSP diagnostics.
 */
export function validateZemax(content: string, uri: string = "lens.zmx"): LspDiagnostic[] {
  const program = parseZemax(content, uri);
  const diags = lintZemax(program);
  return diags.map((d) => ({
    range: {
      start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
      end: { line: Math.max(0, d.endLine - 1), character: Math.max(1, d.endColumn - 1) },
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-zemax",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for a Zemax or CODE V lens prescription.
 */
export function getZemaxDocumentSymbols(content: string, uri: string = "lens.zmx"): LspDocumentSymbol[] {
  const program = parseZemax(content, uri);
  const symbols: LspDocumentSymbol[] = [];

  if (program.enpd !== undefined && program.enpdSpan) {
    const r = spanToRange(
      program.enpdSpan.line,
      program.enpdSpan.col,
      program.enpdSpan.endOffset - program.enpdSpan.startOffset,
    );
    symbols.push({
      name: "ENPD",
      detail: `${program.enpd} mm`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const wl of program.wavelengths) {
    const r = spanToRange(wl.span.line, wl.span.col, wl.span.endOffset - wl.span.startOffset);
    symbols.push({
      name: `Wavelength ${wl.index}`,
      detail: `${wl.wavelengthUm} um (w=${wl.weight})`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const surf of program.surfaces) {
    const children: LspDocumentSymbol[] = [];
    if (surf.curvSpan) {
      const cr = spanToRange(
        surf.curvSpan.line,
        surf.curvSpan.col,
        surf.curvSpan.endOffset - surf.curvSpan.startOffset,
      );
      children.push({
        name: "Curvature",
        detail: surf.radius !== null ? `c=${surf.curvature} (R=${surf.radius})` : `c=${surf.curvature} (flat)`,
        kind: LspSymbolKind.Property,
        range: cr,
        selectionRange: cr,
      });
    }
    if (surf.thickSpan) {
      const tr = spanToRange(
        surf.thickSpan.line,
        surf.thickSpan.col,
        surf.thickSpan.endOffset - surf.thickSpan.startOffset,
      );
      children.push({
        name: "Thickness",
        detail: surf.isInfiniteThickness ? "INFINITY" : `${surf.thickness} mm`,
        kind: LspSymbolKind.Property,
        range: tr,
        selectionRange: tr,
      });
    }
    if (surf.glass && surf.glassSpan) {
      const gr = spanToRange(
        surf.glassSpan.line,
        surf.glassSpan.col,
        surf.glassSpan.endOffset - surf.glassSpan.startOffset,
      );
      children.push({
        name: surf.glass,
        detail: `n_d = ${lookupGlassRefractiveIndex(surf.glass).n}`,
        kind: LspSymbolKind.Field,
        range: gr,
        selectionRange: gr,
      });
    }

    const sr = spanToRange(surf.span.line, surf.span.col, surf.span.endOffset - surf.span.startOffset);
    const thickStr = surf.isInfiniteThickness ? "INF" : `${surf.thickness}`;
    symbols.push({
      name: `SURF ${surf.index}`,
      detail: `${surf.surfaceType}, c=${surf.curvature}, t=${thickStr}${surf.glass ? `, ${surf.glass}` : ""}`,
      kind: LspSymbolKind.Class,
      range: sr,
      selectionRange: sr,
      children: children.length > 0 ? children : undefined,
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for Zemax/CODE V directives and optical glasses.
 */
export function getZemaxHover(content: string, position: LspPosition, _uri: string = "lens.zmx"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const kw = ZEMAX_KEYWORDS.find((k) => k.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const glass = lookupGlassRefractiveIndex(upper);
  if (glass.known && (GLASS_REFRACTIVE_INDEX.has(upper) || upper === "MIRROR" || upper === "REFL")) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: glass.isMirror
          ? `**${upper}** — Reflective optical mirror surface`
          : `**${upper}** — Optical Glass Catalog Material ($n_d = ${glass.n}$)`,
      },
    };
  }

  return null;
}

/**
 * Returns LSP completion items for Zemax/CODE V directives and standard glass catalog materials.
 */
export function getZemaxCompletions(
  _content: string,
  _position: LspPosition,
  _uri: string = "lens.zmx",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];

  for (const kw of ZEMAX_KEYWORDS) {
    items.push({
      label: kw.keyword,
      kind: 14, // Keyword
      detail: kw.detail,
      documentation: kw.doc,
    });
  }

  for (const [glassName, indexN] of GLASS_REFRACTIVE_INDEX) {
    items.push({
      label: glassName,
      kind: 21, // Constant
      detail: `Optical material (n_d = ${indexN})`,
    });
  }

  return items;
}
