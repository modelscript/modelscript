// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Legacy ASCII VTK (`@modelscript/vtk`).
 */

import { lintVtk } from "./lints/index.js";
import { parseVtk } from "./parser/index.js";
import type { VtkSpan } from "./types.js";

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
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant, 25 = TypeParameter
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface VtkKeywordDoc {
  keyword: string;
  kind: number;
  detail: string;
  doc: string;
}

const VTK_DOCS: VtkKeywordDoc[] = [
  {
    keyword: "ASCII",
    kind: 14,
    detail: "File format",
    doc: "Specifies human-readable ASCII encoding for geometry and attribute data.",
  },
  {
    keyword: "BINARY",
    kind: 14,
    detail: "File format",
    doc: "Specifies big-endian binary encoding for geometry and attribute data.",
  },
  {
    keyword: "DATASET",
    kind: 14,
    detail: "Dataset topology header",
    doc: "Declares the VTK dataset topology (`STRUCTURED_POINTS`, `STRUCTURED_GRID`, `RECTILINEAR_GRID`, `POLYDATA`, `UNSTRUCTURED_GRID`).",
  },
  {
    keyword: "STRUCTURED_POINTS",
    kind: 25,
    detail: "Dataset type",
    doc: "Regular 1D/2D/3D grid defined by `DIMENSIONS`, `ORIGIN`, and `SPACING`.",
  },
  {
    keyword: "STRUCTURED_GRID",
    kind: 25,
    detail: "Dataset type",
    doc: "Topologically regular grid with explicit 3D `POINTS` coordinates and `DIMENSIONS`.",
  },
  {
    keyword: "RECTILINEAR_GRID",
    kind: 25,
    detail: "Dataset type",
    doc: "Axis-aligned non-uniform grid defined by `DIMENSIONS`, `X_COORDINATES`, `Y_COORDINATES`, `Z_COORDINATES`.",
  },
  {
    keyword: "POLYDATA",
    kind: 25,
    detail: "Dataset type",
    doc: "Polygonal surface mesh composed of `POINTS` and `VERTICES`, `LINES`, `POLYGONS`, or `TRIANGLE_STRIPS`.",
  },
  {
    keyword: "UNSTRUCTURED_GRID",
    kind: 25,
    detail: "Dataset type",
    doc: "Arbitrary finite-element / polyhedral mesh defined by `POINTS`, `CELLS`, and `CELL_TYPES`.",
  },
  {
    keyword: "DIMENSIONS",
    kind: 14,
    detail: "Structured grid extents",
    doc: "Syntax: `DIMENSIONS nx ny nz` — number of grid points along X, Y, and Z.",
  },
  {
    keyword: "ORIGIN",
    kind: 14,
    detail: "Structured points origin",
    doc: "Syntax: `ORIGIN ox oy oz` — origin coordinate of a `STRUCTURED_POINTS` grid.",
  },
  {
    keyword: "SPACING",
    kind: 14,
    detail: "Structured points spacing",
    doc: "Syntax: `SPACING sx sy sz` — uniform grid spacing along X, Y, and Z.",
  },
  {
    keyword: "POINTS",
    kind: 14,
    detail: "Vertex coordinate array",
    doc: "Syntax: `POINTS n dataType` — declares `n` 3D coordinates `(x, y, z)`.",
  },
  {
    keyword: "POLYGONS",
    kind: 14,
    detail: "Polygonal cell connectivity",
    doc: "Syntax: `POLYGONS n size` — declares `n` polygons using `size` total integer entries (`k i0 i1 ...`).",
  },
  {
    keyword: "CELLS",
    kind: 14,
    detail: "Unstructured cell connectivity",
    doc: "Syntax: `CELLS n size` — declares `n` cells using `size` total integer entries.",
  },
  {
    keyword: "CELL_TYPES",
    kind: 14,
    detail: "Unstructured cell type IDs",
    doc: "Syntax: `CELL_TYPES n` — declares VTK cell type integers (e.g., 5 = triangle, 9 = quad, 10 = tetra, 12 = hexahedron).",
  },
  {
    keyword: "POINT_DATA",
    kind: 14,
    detail: "Per-point attribute section",
    doc: "Syntax: `POINT_DATA n` — begins scalar/vector/normal field attributes defined on `n` mesh points.",
  },
  {
    keyword: "CELL_DATA",
    kind: 14,
    detail: "Per-cell attribute section",
    doc: "Syntax: `CELL_DATA n` — begins scalar/vector/normal field attributes defined on `n` mesh cells.",
  },
  {
    keyword: "SCALARS",
    kind: 14,
    detail: "Scalar field attribute",
    doc: "Syntax: `SCALARS dataName dataType [numComp]` — defines a scalar attribute array.",
  },
  {
    keyword: "VECTORS",
    kind: 14,
    detail: "Vector field attribute",
    doc: "Syntax: `VECTORS dataName dataType` — defines a 3-component vector attribute array.",
  },
  {
    keyword: "LOOKUP_TABLE",
    kind: 14,
    detail: "Color lookup table",
    doc: "Syntax: `LOOKUP_TABLE tableName [size]` — associates a colormap (usually `default`) with `SCALARS`.",
  },
];

const VTK_DOCS_MAP: Record<string, VtkKeywordDoc> = Object.fromEntries(VTK_DOCS.map((d) => [d.keyword, d]));

function spanToRange(span: VtkSpan): LspRange {
  const startLine = Math.max(0, span.line - 1);
  const startChar = Math.max(0, span.col - 1);
  const len = Math.max(1, span.endOffset - span.startOffset);
  return {
    start: { line: startLine, character: startChar },
    end: { line: startLine, character: startChar + len },
  };
}

function getWordAt(content: string, position: LspPosition): { word: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line];
  if (lineText === undefined) return null;

  const ch = Math.max(0, Math.min(position.character, lineText.length));
  let start = ch;
  while (start > 0 && /[A-Za-z0-9_.-]/.test(lineText[start - 1] ?? "")) {
    start--;
  }
  let end = ch;
  while (end < lineText.length && /[A-Za-z0-9_.-]/.test(lineText[end] ?? "")) {
    end++;
  }
  const word = lineText.slice(start, end);
  if (!word) return null;

  return {
    word,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates a Legacy ASCII VTK document and returns LSP diagnostics.
 */
export function validateVtk(content: string, uri: string = "sample.vtk"): LspDiagnostic[] {
  const program = parseVtk(content, uri);
  const diags = lintVtk(program);
  return diags.map((d) => {
    const startLine = Math.max(0, d.line - 1);
    const startChar = Math.max(0, d.column - 1);
    const len = Math.max(1, d.endOffset - d.startOffset);
    const severity: 1 | 2 | 3 | 4 = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;
    return {
      range: {
        start: { line: startLine, character: startChar },
        end: { line: startLine, character: startChar + len },
      },
      severity,
      code: d.id,
      rule: d.rule,
      source: "vtk",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a Legacy ASCII VTK document.
 */
export function getVtkDocumentSymbols(content: string, uri: string = "sample.vtk"): LspDocumentSymbol[] {
  const program = parseVtk(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLine = Math.max(0, lines.length - 1);
  const lastChar = (lines[lastLine] ?? "").length;
  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: lastChar },
  };

  const children: LspDocumentSymbol[] = [];

  if (program.datasetType && program.datasetSpan) {
    const r = spanToRange(program.datasetSpan);
    children.push({
      name: program.datasetType,
      detail: `DATASET (${program.pointCount} pts, ${program.cellCount} cells)`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  const ptsStmt = program.statements.find((s) => s.kind === "POINTS");
  if (ptsStmt) {
    const r = spanToRange(ptsStmt.span);
    children.push({
      name: "POINTS",
      detail: `${program.pointCount} ${program.pointDataType ?? "float"}`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const grp of program.cellGroups) {
    const r = spanToRange(grp.span);
    children.push({
      name: grp.keyword,
      detail: `${grp.count} cells (${grp.totalIntegers} ints)`,
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
    });
  }

  for (const scalar of program.scalars) {
    const r = spanToRange(scalar.span);
    children.push({
      name: scalar.name,
      detail: `SCALARS ${scalar.dataType} (${scalar.location}, ${scalar.values.length} values)`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const vec of program.vectors) {
    const r = spanToRange(vec.span);
    children.push({
      name: vec.name,
      detail: `${vec.kind} ${vec.dataType} (${vec.location}, ${vec.values.length} vectors)`,
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const lt of program.lookupTables) {
    const r = spanToRange(lt.span);
    children.push({
      name: lt.name,
      detail: "LOOKUP_TABLE",
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: program.title || "VTK Dataset",
      detail: `VTK v${program.version ?? "?"} (${program.datasetType ?? "UNKNOWN"})`,
      kind: LspSymbolKind.Package,
      range: fullRange,
      selectionRange: program.titleSpan ? spanToRange(program.titleSpan) : fullRange,
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for VTK keywords, dataset types, and parsed fields.
 */
export function getVtkHover(content: string, position: LspPosition, uri: string = "sample.vtk"): LspHover | null {
  const hit = getWordAt(content, position);
  if (!hit) return null;

  const upper = hit.word.toUpperCase();
  const doc = VTK_DOCS_MAP[upper];
  if (doc) {
    return {
      contents: {
        kind: "markdown",
        value: `**${doc.keyword}** — *${doc.detail}*\n\n${doc.doc}`,
      },
      range: hit.range,
    };
  }

  const program = parseVtk(content, uri);
  const scalar = program.scalars.find((s) => s.name === hit.word);
  if (scalar) {
    const count = scalar.values.length;
    const min = count > 0 ? Math.min(...scalar.values) : 0;
    const max = count > 0 ? Math.max(...scalar.values) : 0;
    return {
      contents: {
        kind: "markdown",
        value: `**SCALARS \`${scalar.name}\`** (\`${scalar.dataType}\`, ${scalar.location})\n\nValues: ${count} | Range: [${min}, ${max}]`,
      },
      range: hit.range,
    };
  }

  const vec = program.vectors.find((v) => v.name === hit.word);
  if (vec) {
    return {
      contents: {
        kind: "markdown",
        value: `**${vec.kind} \`${vec.name}\`** (\`${vec.dataType}\`, ${vec.location})\n\nVectors: ${vec.values.length}`,
      },
      range: hit.range,
    };
  }

  return null;
}

/**
 * Provides keyword, dataset type, and field completions for Legacy ASCII VTK.
 */
export function getVtkCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.vtk",
): LspCompletionItem[] {
  const hit = getWordAt(content, position);
  const prefix = hit ? hit.word.toUpperCase() : "";

  const items: LspCompletionItem[] = VTK_DOCS.map((d) => ({
    label: d.keyword,
    kind: d.kind,
    detail: d.detail,
    documentation: d.doc,
  }));

  const program = parseVtk(content, uri);
  for (const scalar of program.scalars) {
    items.push({
      label: scalar.name,
      kind: 6,
      detail: `SCALARS ${scalar.dataType} (${scalar.location})`,
      documentation: `Scalar field '${scalar.name}' with ${scalar.values.length} entries.`,
    });
  }
  for (const vec of program.vectors) {
    items.push({
      label: vec.name,
      kind: 6,
      detail: `${vec.kind} ${vec.dataType} (${vec.location})`,
      documentation: `Vector field '${vec.name}' with ${vec.values.length} entries.`,
    });
  }

  if (!prefix) return items;
  return items.filter((item) => item.label.toUpperCase().startsWith(prefix));
}
