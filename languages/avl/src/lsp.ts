// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/avl`:
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintAvl } from "./lints/index.js";
import { parseAvl } from "./parser/index.js";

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

interface AvlKeywordDoc {
  keyword: string;
  detail: string;
  doc: string;
}

const AVL_KEYWORDS: AvlKeywordDoc[] = [
  {
    keyword: "SURFACE",
    detail: "Lifting surface block",
    doc: "Begins a lifting surface definition (wing, horizontal tail, fin) followed by surface name and vortex-lattice spacing (`Nchordwise Cspace [Nspanwise Sspace]`).",
  },
  {
    keyword: "SECTION",
    detail: "Spanwise wing section",
    doc: "Defines a spanwise airfoil section (`Xle Yle Zle Chord Ainc [Nspanwise Sspace]`) inside a `SURFACE` block.",
  },
  {
    keyword: "YDUPLICATE",
    detail: "Spanwise mirror symmetry",
    doc: "Duplicates the preceding `SURFACE` or `BODY` reflected across the `Y = Ydupl` plane.",
  },
  {
    keyword: "NACA",
    detail: "NACA 4-digit airfoil",
    doc: "Specifies a NACA 4-digit camber line for the current `SECTION` (e.g. `2412`, `0012`).",
  },
  {
    keyword: "AFILE",
    detail: "External airfoil file",
    doc: "Loads an XFOIL/Selig `(x, y)` airfoil coordinate file for the current `SECTION`.",
  },
  {
    keyword: "AIRFOIL",
    detail: "Inline airfoil coordinates",
    doc: "Provides inline `(x, y)` camber/contour coordinates directly inside a `SECTION`.",
  },
  {
    keyword: "CONTROL",
    detail: "Control surface deflection",
    doc: "Defines a trailing-edge flap/aileron/elevator/rudder (`name gain Xhinge XYZhvec SgnDup`).",
  },
  {
    keyword: "CDCL",
    detail: "Viscous drag polar",
    doc: "Piecewise-quadratic section profile drag polar (`CL1 CD1 CL2 CD2 CL3 CD3`).",
  },
  {
    keyword: "CLAF",
    detail: "Section lift-curve factor",
    doc: "Overrides thin-airfoil `dCL/dalpha` scaling factor (default `1.0`).",
  },
  {
    keyword: "BODY",
    detail: "Slender fuselage body",
    doc: "Defines an axisymmetric slender body (fuselage/nacelle) with source-doublet distribution.",
  },
  {
    keyword: "SCALE",
    detail: "Geometric scaling",
    doc: "Scales `(X, Y, Z)` coordinates of the current `SURFACE` or `BODY`.",
  },
  {
    keyword: "TRANSLATE",
    detail: "Geometric translation",
    doc: "Offsets `(dX, dY, dZ)` coordinates of the current `SURFACE` or `BODY`.",
  },
  {
    keyword: "ANGLE",
    detail: "Surface incidence shift",
    doc: "Adds an incidence angle increment `dAinc` (degrees) to all sections in the `SURFACE`.",
  },
  {
    keyword: "NOWAKE",
    detail: "Disable trailing wake",
    doc: "Suppresses trailing vortex wake shedding behind the `SURFACE`.",
  },
  {
    keyword: "NOALBE",
    detail: "Freeze alpha/beta",
    doc: "Excludes the `SURFACE` from freestream angle-of-attack and sideslip changes.",
  },
  {
    keyword: "NOLOAD",
    detail: "Exclude from force totals",
    doc: "Excludes aerodynamic forces and moments on the `SURFACE` from configuration totals.",
  },
];

const AVL_HEADER_PARAMS: Array<{ name: string; detail: string; doc: string }> = [
  {
    name: "Mach",
    detail: "Freestream Mach number",
    doc: "Subsonic Mach number used for Prandtl-Glauert compressibility correction `beta = sqrt(1 - Mach^2)`.",
  },
  {
    name: "Sref",
    detail: "Reference wing area",
    doc: "Reference planform area used to non-dimensionalize `CL`, `CD`, and aerodynamic moments.",
  },
  {
    name: "Cref",
    detail: "Reference mean chord",
    doc: "Mean aerodynamic chord used to non-dimensionalize pitching moment `Cm`.",
  },
  {
    name: "Bref",
    detail: "Reference wingspan",
    doc: "Reference span used to non-dimensionalize rolling (`Cl`) and yawing (`Cn`) moments.",
  },
  { name: "Xref", detail: "Moment reference X", doc: "X-coordinate of the aerodynamic moment reference center." },
  { name: "Yref", detail: "Moment reference Y", doc: "Y-coordinate of the aerodynamic moment reference center." },
  { name: "Zref", detail: "Moment reference Z", doc: "Z-coordinate of the aerodynamic moment reference center." },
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
 * Validates an AVL/XFOIL document and returns LSP diagnostics.
 */
export function validateAvl(content: string, uri: string = "aircraft.avl"): LspDiagnostic[] {
  const program = parseAvl(content, uri);
  const diags = lintAvl(program);
  return diags.map((d) => ({
    range: {
      start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
      end: { line: Math.max(0, d.endLine - 1), character: Math.max(1, d.endColumn - 1) },
    },
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-avl",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols for an AVL/XFOIL document.
 */
export function getAvlDocumentSymbols(content: string, uri: string = "aircraft.avl"): LspDocumentSymbol[] {
  const program = parseAvl(content, uri);
  const symbols: LspDocumentSymbol[] = [];

  for (const param of program.parameters) {
    if (param.kind !== "reference" && param.kind !== "flight") continue;
    const r = spanToRange(param.span.line, param.span.col, param.span.endOffset - param.span.startOffset);
    symbols.push({
      name: param.name,
      detail: `${param.name} = ${param.value}`,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const surface of program.surfaces) {
    const children: LspDocumentSymbol[] = [];
    for (const sec of surface.sections) {
      const secRange = spanToRange(sec.span.line, sec.span.col, sec.span.endOffset - sec.span.startOffset);
      const secChildren: LspDocumentSymbol[] = sec.controls.map((ctrl) => {
        const cr = spanToRange(ctrl.span.line, ctrl.span.col, ctrl.span.endOffset - ctrl.span.startOffset);
        return {
          name: ctrl.name,
          detail: `gain=${ctrl.gain}, xHinge=${ctrl.xHinge}`,
          kind: LspSymbolKind.Field,
          range: cr,
          selectionRange: cr,
        };
      });

      children.push({
        name: `Section ${sec.index}`,
        detail: `c=${sec.chord}, y=${sec.yLe}${sec.airfoil ? `, ${sec.airfoil.kind} ${sec.airfoil.value}` : ""}`,
        kind: LspSymbolKind.Property,
        range: secRange,
        selectionRange: secRange,
        children: secChildren.length > 0 ? secChildren : undefined,
      });
    }

    const surfRange = spanToRange(
      surface.span.line,
      surface.span.col,
      surface.span.endOffset - surface.span.startOffset,
    );
    symbols.push({
      name: surface.name,
      detail: `SURFACE (${surface.nChordwise} chordwise, ${surface.sections.length} sections)`,
      kind: LspSymbolKind.Class,
      range: surfRange,
      selectionRange: surfRange,
      children,
    });
  }

  if (program.kind === "airfoil") {
    const rootRange = spanToRange(program.header.titleSpan.line, program.header.titleSpan.col, program.title.length);
    symbols.push({
      name: program.title,
      detail: `XFOIL airfoil (${program.airfoilPoints.length} points)`,
      kind: LspSymbolKind.File,
      range: rootRange,
      selectionRange: rootRange,
    });
  }

  for (const rc of program.runCases) {
    const rcRange = spanToRange(rc.span.line, rc.span.col, rc.span.endOffset - rc.span.startOffset);
    symbols.push({
      name: rc.name,
      detail: `Run case ${rc.index} (${rc.params.length} params)`,
      kind: LspSymbolKind.Function,
      range: rcRange,
      selectionRange: rcRange,
    });
  }

  return symbols;
}

/**
 * Provides markdown hover documentation for AVL/XFOIL keywords, parameters, and parsed symbols.
 */
export function getAvlHover(content: string, position: LspPosition, uri: string = "aircraft.avl"): LspHover | null {
  const hit = wordAtPosition(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const kw = AVL_KEYWORDS.find((k) => k.keyword === upper);
  if (kw) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${kw.keyword}** — *${kw.detail}*\n\n${kw.doc}`,
      },
    };
  }

  const refParam = AVL_HEADER_PARAMS.find((p) => p.name.toLowerCase() === hit.word.toLowerCase());
  if (refParam) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `**${refParam.name}** — *${refParam.detail}*\n\n${refParam.doc}`,
      },
    };
  }

  const program = parseAvl(content, uri);
  for (const surf of program.surfaces) {
    if (surf.name.toLowerCase().includes(hit.word.toLowerCase())) {
      return {
        range: hit.range,
        contents: {
          kind: "markdown",
          value: `**SURFACE \`${surf.name}\`**\n\n- Vortex panels: \`Nchordwise=${surf.nChordwise}\`, \`Cspace=${surf.cSpace}\`\n- Sections: ${surf.sections.length}${surf.yDuplicate !== undefined ? `\n- YDUPLICATE: \`${surf.yDuplicate}\`` : ""}`,
        },
      };
    }
    for (const sec of surf.sections) {
      const ctrl = sec.controls.find((c) => c.name.toLowerCase() === hit.word.toLowerCase());
      if (ctrl) {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `**CONTROL \`${ctrl.name}\`** (surface \`${surf.name}\`)\n\n- Gain: \`${ctrl.gain}\`\n- Hinge fraction: \`${ctrl.xHinge}\`\n- SgnDup: \`${ctrl.sgnDup}\``,
          },
        };
      }
    }
  }

  return null;
}

/**
 * Returns LSP completion items for AVL/XFOIL keywords and reference parameters.
 */
export function getAvlCompletions(
  _content: string,
  _position: LspPosition,
  _uri: string = "aircraft.avl",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];

  for (const kw of AVL_KEYWORDS) {
    items.push({
      label: kw.keyword,
      kind: 14, // Keyword
      detail: kw.detail,
      documentation: kw.doc,
    });
  }

  for (const p of AVL_HEADER_PARAMS) {
    items.push({
      label: p.name,
      kind: 21, // Constant
      detail: p.detail,
      documentation: p.doc,
    });
  }

  return items;
}
