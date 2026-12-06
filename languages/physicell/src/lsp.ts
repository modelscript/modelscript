// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — Language Server Protocol (LSP) Services.
 */

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lowerPhysicellToDae } from "./dae/physicell-to-dae.js";
import { lintPhysicell } from "./lints/index.js";
import { parsePhysicell } from "./parser/physicell-parser.js";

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
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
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
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
}

function trimmedLineRange(lines: string[], lineIdx: number): LspRange {
  const safeLine = Math.max(0, Math.min(lineIdx, Math.max(0, lines.length - 1)));
  const lt = lines[safeLine] ?? "";
  let startChar = 0;
  while (startChar < lt.length && (lt[startChar] === " " || lt[startChar] === "\t")) startChar++;
  const endChar = lt.trimEnd().length;
  return {
    start: { line: safeLine, character: Math.min(startChar, endChar) },
    end: { line: safeLine, character: Math.max(startChar + 1, endChar) },
  };
}

function physicellSpanToLspRange(
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | undefined,
  lines: string[],
): LspRange {
  if (!range) {
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0);
  }
  const startLine = Math.max(0, range.startLine - 1);
  const startCol = Math.max(0, range.startColumn - 1);
  const endLine = Math.max(startLine, range.endLine - 1);
  const endLineLen = (lines[endLine] ?? "").trimEnd().length;
  const rawEndCol = range.endColumn > 1 ? range.endColumn - 1 : endLineLen;
  const endCol = endLine === startLine ? Math.max(startCol + 1, rawEndCol) : Math.max(0, rawEndCol);
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

export function validatePhysicell(text: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parsePhysicell(text, undefined, { cstTree });
    const diags = lintPhysicell(doc);
    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;
      return {
        range: physicellSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "physicell-linter",
        message: d.message,
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M9700",
        rule: "parse-error",
        source: "physicell-parser",
        message: `PhysiCell XML parse error: ${errMsg}`,
      },
    ];
  }
}

export function getPhysicellDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parsePhysicell(text);
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  if (doc.domain) {
    const dr = physicellSpanToLspRange(doc.domain.range, lines);
    children.push({
      name: "domain",
      detail: `x:[${doc.domain.xMin ?? "?"}, ${doc.domain.xMax ?? "?"}] y:[${doc.domain.yMin ?? "?"}, ${doc.domain.yMax ?? "?"}]`,
      kind: LspSymbolKind.Namespace,
      range: dr,
      selectionRange: dr,
    });
  }

  for (const sub of doc.substrates) {
    const sr = physicellSpanToLspRange(sub.range, lines);
    children.push({
      name: sub.name,
      detail: `D=${sub.diffusionCoefficient ?? 0}, decay=${sub.decayRate ?? 0}${sub.units ? ` (${sub.units})` : ""}`,
      kind: LspSymbolKind.Variable,
      range: sr,
      selectionRange: sr,
    });
  }

  for (const cell of doc.cellDefinitions) {
    const cr = physicellSpanToLspRange(cell.range, lines);
    const cellChildren: LspDocumentSymbol[] = cell.deathModels.map((dm) => {
      const dmr = physicellSpanToLspRange(dm.range, lines);
      return {
        name: dm.name,
        detail: `rate=${dm.deathRate ?? 0}`,
        kind: LspSymbolKind.Constant,
        range: dmr,
        selectionRange: dmr,
      };
    });
    children.push({
      name: cell.name,
      detail: `cell_definition (ID=${cell.id})`,
      kind: LspSymbolKind.Struct,
      range: cr,
      selectionRange: cr,
      ...(cellChildren.length > 0 ? { children: cellChildren } : {}),
    });
  }

  return [
    {
      name: doc.rootTagName || "PhysiCell_settings",
      detail: `${doc.substrates.length} substrates, ${doc.cellDefinitions.length} cell definitions`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: rootRange,
      children,
    },
  ];
}

function computeLineBounds(text: string, targetLine: number): { lineStart: number; lineEnd: number } {
  let line = 0;
  let lineStart = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    if (line === targetLine) {
      let lineEnd = i;
      while (lineEnd < len && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) {
        lineEnd++;
      }
      return { lineStart, lineEnd };
    }
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { lineStart, lineEnd: len };
}

function localTag(name: string): string {
  const idx = name.indexOf(":");
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
}

function getXmlAttrValue(elem: XmlElement, attrNameLower: string): string | undefined {
  for (const attr of elem.attributes) {
    if (localTag(attr.name) === attrNameLower) {
      return attr.value;
    }
  }
  return undefined;
}

function findDeepestElementAtOffset(root: XmlElement, offset: number): XmlElement | null {
  if (offset < root.start || offset > root.end) return null;
  let current: XmlElement = root;
  while (true) {
    let next: XmlElement | null = null;
    for (const child of current.children) {
      if (offset >= child.start && offset <= child.end) {
        next = child;
        break;
      }
    }
    if (!next) return current;
    current = next;
  }
}

export function getPhysicellHover(text: string, position: LspPosition): LspHover | null {
  const doc = parsePhysicell(text);
  const xmlDoc = parseXmlSync(text);
  if (!xmlDoc.root) return null;

  const { lineStart, lineEnd } = computeLineBounds(text, position.line);
  const offset = Math.min(lineStart + Math.max(0, position.character), lineEnd);
  const elem = findDeepestElementAtOffset(xmlDoc.root, offset);
  if (!elem) return null;

  let cur: XmlElement | null = elem;
  const tag = localTag(cur.name);
  const nameAttr = getXmlAttrValue(cur, "name");

  if (tag === "variable" || cur.parent?.name.toLowerCase() === "variable") {
    const subName = nameAttr ?? (cur.parent ? getXmlAttrValue(cur.parent, "name") : undefined);
    const sub = doc.substrates.find((s) => s.name === subName);
    if (sub) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### PhysiCell Substrate: **${sub.name}**`,
            `- **ID:** \`${sub.id}\``,
            `- **Diffusion Coefficient:** ${sub.diffusionCoefficient ?? "unset"}`,
            `- **Decay Rate:** ${sub.decayRate ?? "unset"}`,
            ...(sub.units ? [`- **Units:** \`${sub.units}\``] : []),
          ].join("\n"),
        },
      };
    }
  }

  if (tag === "cell_definition" && nameAttr) {
    const cell = doc.cellDefinitions.find((c) => c.name === nameAttr);
    if (cell) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### PhysiCell Cell Definition: **${cell.name}**`,
            `- **ID:** \`${cell.id}\``,
            `- **Death Models:** ${cell.deathModels.length}`,
            `- **Secretions:** ${cell.secretions.length}`,
            ...(cell.motility?.speed !== undefined ? [`- **Motility Speed:** ${cell.motility.speed}`] : []),
          ].join("\n"),
        },
      };
    }
  }

  return null;
}

export async function executePhysicellAction(
  action: "lint_physicell",
  text: string,
): Promise<ReturnType<typeof lintPhysicell>>;
export async function executePhysicellAction(
  action: "physicell_to_dae",
  text: string,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executePhysicellAction(action: string, text: string): Promise<unknown>;
export async function executePhysicellAction(action: string, text: string): Promise<unknown> {
  const doc = parsePhysicell(text);
  switch (action) {
    case "lint_physicell":
      return lintPhysicell(doc);
    case "physicell_to_dae": {
      const dae = lowerPhysicellToDae(doc);
      return {
        modelName: doc.rootTagName || "PhysiCellModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown PhysiCell action: ${action}`);
  }
}
