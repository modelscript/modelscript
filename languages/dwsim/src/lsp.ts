// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lowerDwsimToDae } from "./dae/dwsim-to-dae.js";
import { lintDwsim } from "./lints/index.js";
import { parseDwsim } from "./parser/dwsim-parser.js";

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
  tags?: ("unnecessary" | "deprecated")[] | undefined;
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

function dwsimSpanToLspRange(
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

export function validateDwsim(text: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parseDwsim(text, undefined, { cstTree });
    const diags = lintDwsim(doc);

    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: dwsimSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "dwsim-linter",
        message: d.message,
        ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
      };
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
    return [
      {
        range: trimmedLineRange(lines, firstNonEmpty >= 0 ? firstNonEmpty : 0),
        severity: 1,
        code: "M9600",
        rule: "parse-error",
        source: "dwsim-parser",
        message: `DWSIM parse error: ${errMsg}`,
      },
    ];
  }
}

export function getDwsimDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseDwsim(text);
  const model = doc.model;
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const pkg of model.propertyPackages) {
    const r = dwsimSpanToLspRange(pkg.range, lines);
    children.push({
      name: pkg.name || pkg.id || "PropertyPackage",
      detail: pkg.packageType,
      kind: LspSymbolKind.Module,
      range: r,
      selectionRange: r,
    });
  }

  for (const ms of model.materialStreams) {
    const r = dwsimSpanToLspRange(ms.range, lines);
    const detailParts: string[] = ["MaterialStream"];
    if (ms.temperatureK !== undefined) detailParts.push(`T=${ms.temperatureK} K`);
    if (ms.pressurePa !== undefined) detailParts.push(`P=${ms.pressurePa} Pa`);
    children.push({
      name: ms.tag || ms.name || ms.id || "MaterialStream",
      detail: detailParts.join(", "),
      kind: LspSymbolKind.Variable,
      range: r,
      selectionRange: r,
    });
  }

  for (const es of model.energyStreams) {
    const r = dwsimSpanToLspRange(es.range, lines);
    children.push({
      name: es.tag || es.name || es.id || "EnergyStream",
      detail: es.energyFlowW !== undefined ? `EnergyStream (${es.energyFlowW} W)` : "EnergyStream",
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const unit of model.unitOperations) {
    const r = dwsimSpanToLspRange(unit.range, lines);
    children.push({
      name: unit.tag || unit.name || unit.id || "UnitOperation",
      detail: unit.unitType,
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: model.name || model.id || "DwsimFlowsheet",
      detail: `DWSIM Flowsheet (${model.materialStreams.length} streams, ${model.unitOperations.length} unit ops)`,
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

function getFieldVal(elem: XmlElement, fieldNamesLower: string[]): string | undefined {
  for (const target of fieldNamesLower) {
    for (const attr of elem.attributes) {
      if (localTag(attr.name) === target && attr.value.trim() !== "") return attr.value.trim();
    }
    for (const child of elem.children) {
      if (localTag(child.name) === target && child.text.trim() !== "") return child.text.trim();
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

const HOVER_TAGS = new Set([
  "simulationobject",
  "materialstream",
  "energystream",
  "unitoperation",
  "propertypackage",
  "compound",
  "connection",
]);

function findHoverAncestor(root: XmlElement, offset: number): XmlElement | null {
  if (offset < root.start || offset > root.end) return null;
  const path: XmlElement[] = [root];
  let current: XmlElement = root;
  while (true) {
    let next: XmlElement | null = null;
    for (const child of current.children) {
      if (offset >= child.start && offset <= child.end) {
        next = child;
        break;
      }
    }
    if (!next) break;
    path.push(next);
    current = next;
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const el = path[i]!;
    if (HOVER_TAGS.has(localTag(el.name))) return el;
  }
  return null;
}

function findElementStartingOnLine(root: XmlElement, lineStart: number, lineEnd: number): XmlElement | null {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const elem = stack.pop();
    if (!elem) continue;
    if (elem.start >= lineStart && elem.start <= lineEnd && HOVER_TAGS.has(localTag(elem.name))) {
      return elem;
    }
    for (let i = elem.children.length - 1; i >= 0; i--) {
      const child = elem.children[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

export function getDwsimHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseDwsim(text);
  const model = doc.model;
  const xmlDoc = parseXmlSync(text);
  if (!xmlDoc.root) return null;

  const { lineStart, lineEnd } = computeLineBounds(text, position.line);
  const offset = Math.min(lineStart + Math.max(0, position.character), lineEnd);

  const exactElem = findHoverAncestor(xmlDoc.root, offset) ?? findDeepestElementAtOffset(xmlDoc.root, offset);
  const lineElem = findElementStartingOnLine(xmlDoc.root, lineStart, lineEnd);

  const candidates: XmlElement[] = [];
  if (exactElem) candidates.push(exactElem);
  if (lineElem && lineElem !== exactElem) candidates.push(lineElem);

  for (const elem of candidates) {
    const tag = localTag(elem.name);
    const idOrName = getFieldVal(elem, ["name", "id", "componentid", "uniqueid", "tag"]);

    if (tag === "propertypackage" || tag.endsWith("propertypackage")) {
      const pkg = model.propertyPackages.find((p) => (idOrName && (p.id === idOrName || p.name === idOrName)) || false);
      if (pkg) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### DWSIM PropertyPackage: **${pkg.name}**`,
              `- **ID:** \`${pkg.id}\``,
              `- **Model:** \`${pkg.packageType}\``,
            ].join("\n"),
          },
        };
      }
    }

    if (tag === "simulationobject" || tag === "materialstream" || tag === "energystream" || tag === "unitoperation") {
      const ms = model.materialStreams.find(
        (s) => idOrName && (s.id === idOrName || s.name === idOrName || s.tag === idOrName),
      );
      if (ms) {
        const lines = [
          `### DWSIM MaterialStream: **${ms.tag || ms.name}**`,
          `- **ID:** \`${ms.id}\``,
          `- **Type:** \`${ms.objectType}\``,
        ];
        if (ms.temperatureK !== undefined) lines.push(`- **Temperature:** ${ms.temperatureK} K`);
        if (ms.pressurePa !== undefined) lines.push(`- **Pressure:** ${ms.pressurePa} Pa`);
        if (ms.massFlowKgS !== undefined) lines.push(`- **Mass Flow:** ${ms.massFlowKgS} kg/s`);
        return { contents: { kind: "markdown", value: lines.join("\n") } };
      }

      const es = model.energyStreams.find(
        (e) => idOrName && (e.id === idOrName || e.name === idOrName || e.tag === idOrName),
      );
      if (es) {
        const lines = [
          `### DWSIM EnergyStream: **${es.tag || es.name}**`,
          `- **ID:** \`${es.id}\``,
          ...(es.energyFlowW !== undefined ? [`- **Energy Flow:** ${es.energyFlowW} W`] : []),
        ];
        return { contents: { kind: "markdown", value: lines.join("\n") } };
      }

      const unit = model.unitOperations.find(
        (u) => idOrName && (u.id === idOrName || u.name === idOrName || u.tag === idOrName),
      );
      if (unit) {
        const lines = [
          `### DWSIM UnitOperation: **${unit.tag || unit.name}**`,
          `- **ID:** \`${unit.id}\``,
          `- **UnitType:** \`${unit.unitType}\``,
          `- **Inlets:** ${unit.inletStreamIds.join(", ") || "none"}`,
          `- **Outlets:** ${unit.outletStreamIds.join(", ") || "none"}`,
        ];
        if (unit.heatDutyW !== undefined) lines.push(`- **Heat Duty:** ${unit.heatDutyW} W`);
        if (unit.pressureDropPa !== undefined) lines.push(`- **Pressure Drop:** ${unit.pressureDropPa} Pa`);
        return { contents: { kind: "markdown", value: lines.join("\n") } };
      }
    }
  }

  return null;
}

export async function executeDwsimAction(action: "lint_dwsim", text: string): Promise<ReturnType<typeof lintDwsim>>;
export async function executeDwsimAction(
  action: "dwsim_to_dae",
  text: string,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeDwsimAction(action: string, text: string): Promise<unknown>;
export async function executeDwsimAction(action: string, text: string): Promise<unknown> {
  const doc = parseDwsim(text);
  switch (action) {
    case "lint_dwsim":
      return lintDwsim(doc);
    case "dwsim_to_dae": {
      const dae = lowerDwsimToDae(doc);
      return {
        modelName: doc.model.name || doc.model.id || "DwsimFlowsheet",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown DWSIM action: ${action}`);
  }
}
