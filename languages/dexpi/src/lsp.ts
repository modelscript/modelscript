// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";
import { lowerDexpiToDae } from "./dae/dexpi-to-dae.js";
import { lintDexpi } from "./lints/index.js";
import { parseDexpi } from "./parser/dexpi-parser.js";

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

function dexpiSpanToLspRange(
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

export function validateDexpi(text: string, cstTree?: { rootNode?: unknown } | null): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const doc = parseDexpi(text, undefined, { cstTree });
    const diags = lintDexpi(doc);

    return diags.map((d) => {
      let sev: 1 | 2 | 3 = 1;
      if (d.severity === "warning") sev = 2;
      if (d.severity === "info") sev = 3;

      return {
        range: dexpiSpanToLspRange(d.range, lines),
        severity: sev,
        code: `M${d.code}`,
        rule: d.rule,
        source: "dexpi-linter",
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
        code: "M8900",
        rule: "parse-error",
        source: "dexpi-parser",
        message: `DEXPI parse error: ${errMsg}`,
      },
    ];
  }
}

export function getDexpiDocumentSymbols(text: string): LspDocumentSymbol[] {
  const doc = parseDexpi(text);
  const model = doc.model;
  const lines = text.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = lines[lastLineIdx]?.trimEnd().length ?? 0;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: Math.max(1, lastLineLen) },
  };

  const children: LspDocumentSymbol[] = [];

  for (const eq of model.equipment) {
    const r = dexpiSpanToLspRange(eq.range, lines);
    const eqChildren: LspDocumentSymbol[] = eq.nozzles.map((noz) => {
      const nr = dexpiSpanToLspRange(noz.range, lines);
      return {
        name: noz.tagName || noz.id || "Nozzle",
        detail: noz.componentClass || "Nozzle",
        kind: LspSymbolKind.Interface,
        range: nr,
        selectionRange: nr,
      };
    });
    children.push({
      name: eq.tagName || eq.id || "Equipment",
      detail: eq.componentClass || "Equipment",
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
      ...(eqChildren.length > 0 ? { children: eqChildren } : {}),
    });
  }

  for (const sys of model.pipingSystems) {
    const r = dexpiSpanToLspRange(sys.range, lines);
    const segChildren: LspDocumentSymbol[] = sys.segments.map((seg) => {
      const sr = dexpiSpanToLspRange(seg.range, lines);
      const fromRef = seg.connection?.fromId ?? seg.connection?.fromNode ?? "?";
      const toRef = seg.connection?.toId ?? seg.connection?.toNode ?? "?";
      return {
        name: seg.tagName || seg.id || "Segment",
        detail: `${fromRef} -> ${toRef}`,
        kind: LspSymbolKind.Variable,
        range: sr,
        selectionRange: sr,
      };
    });
    children.push({
      name: sys.tagName || sys.id || "PipingNetworkSystem",
      detail: `PipingNetworkSystem (${sys.segments.length} segments)`,
      kind: LspSymbolKind.Module,
      range: r,
      selectionRange: r,
      ...(segChildren.length > 0 ? { children: segChildren } : {}),
    });
  }

  for (const inst of model.instruments) {
    const r = dexpiSpanToLspRange(inst.range, lines);
    children.push({
      name: inst.tagName || inst.id || "Instrument",
      detail: inst.componentClass || "ProcessInstrument",
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  return [
    {
      name: model.name || model.id || "DexpiPlantModel",
      detail: `DEXPI PlantModel (${model.equipment.length} equipment, ${model.pipingSystems.length} piping systems)`,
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

const HOVER_TAGS = new Set([
  "equipment",
  "nozzle",
  "pipingnetworksystem",
  "pipingnetworksegment",
  "connection",
  "processinstrument",
  "processinstrumentationfunction",
]);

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

export function getDexpiHover(text: string, position: LspPosition): LspHover | null {
  const doc = parseDexpi(text);
  const model = doc.model;
  const xmlDoc = parseXmlSync(text);
  if (!xmlDoc.root) return null;

  const { lineStart, lineEnd } = computeLineBounds(text, position.line);
  const offset = Math.min(lineStart + Math.max(0, position.character), lineEnd);

  const exactElem = findDeepestElementAtOffset(xmlDoc.root, offset);
  const lineElem = findElementStartingOnLine(xmlDoc.root, lineStart, lineEnd);

  const candidates: XmlElement[] = [];
  if (exactElem) candidates.push(exactElem);
  if (lineElem && lineElem !== exactElem) candidates.push(lineElem);

  for (const elem of candidates) {
    const tag = localTag(elem.name);
    const idVal = getXmlAttrValue(elem, "id");
    const tagNameVal = getXmlAttrValue(elem, "tagname");

    if (tag === "equipment") {
      const eq = model.equipment.find((e) => (idVal && e.id === idVal) || (tagNameVal && e.tagName === tagNameVal));
      if (eq) {
        const lines = [
          `### DEXPI Equipment: **${eq.tagName || eq.id}**`,
          `- **ID:** \`${eq.id}\``,
          `- **ComponentClass:** \`${eq.componentClass || "(missing)"}\``,
          `- **Nozzles:** ${eq.nozzles.length}`,
        ];
        if (eq.designPressureBar !== undefined) lines.push(`- **Design Pressure:** ${eq.designPressureBar} bar`);
        if (eq.volumeM3 !== undefined) lines.push(`- **Volume:** ${eq.volumeM3} m^3`);
        return { contents: { kind: "markdown", value: lines.join("\n") } };
      }
    }

    if (tag === "pipingnetworksystem") {
      const sys = model.pipingSystems.find(
        (s) => (idVal && s.id === idVal) || (tagNameVal && s.tagName === tagNameVal),
      );
      if (sys) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### DEXPI PipingNetworkSystem: **${sys.tagName || sys.id}**`,
              `- **ID:** \`${sys.id}\``,
              `- **ComponentClass:** \`${sys.componentClass}\``,
              `- **Segments:** ${sys.segments.length}`,
              ...(sys.fluidCode ? [`- **FluidCode:** \`${sys.fluidCode}\``] : []),
            ].join("\n"),
          },
        };
      }
    }

    if (tag === "pipingnetworksegment") {
      for (const sys of model.pipingSystems) {
        const seg = sys.segments.find((s) => (idVal && s.id === idVal) || (tagNameVal && s.tagName === tagNameVal));
        if (seg) {
          const fromRef = seg.connection?.fromId ?? seg.connection?.fromNode ?? "unconnected";
          const toRef = seg.connection?.toId ?? seg.connection?.toNode ?? "unconnected";
          return {
            contents: {
              kind: "markdown",
              value: [
                `### DEXPI PipingNetworkSegment: **${seg.tagName || seg.id}**`,
                `- **System:** \`${sys.tagName || sys.id}\``,
                `- **Connection:** \`${fromRef}\` -> \`${toRef}\``,
                ...(seg.nominalDiameterMm !== undefined ? [`- **Nominal Diameter:** ${seg.nominalDiameterMm} mm`] : []),
              ].join("\n"),
            },
          };
        }
      }
    }

    if (tag === "processinstrument" || tag === "processinstrumentationfunction") {
      const inst = model.instruments.find((i) => (idVal && i.id === idVal) || (tagNameVal && i.tagName === tagNameVal));
      if (inst) {
        return {
          contents: {
            kind: "markdown",
            value: [
              `### DEXPI ProcessInstrument: **${inst.tagName || inst.id}**`,
              `- **ID:** \`${inst.id}\``,
              `- **ComponentClass:** \`${inst.componentClass || "(unspecified)"}\``,
              ...(inst.measuredVariable ? [`- **Measured Variable:** \`${inst.measuredVariable}\``] : []),
            ].join("\n"),
          },
        };
      }
    }
  }

  return null;
}

export async function executeDexpiAction(action: "lint_dexpi", text: string): Promise<ReturnType<typeof lintDexpi>>;
export async function executeDexpiAction(
  action: "dexpi_to_dae",
  text: string,
): Promise<{ modelName: string; variableCount: number; equationCount: number }>;
export async function executeDexpiAction(action: string, text: string): Promise<unknown>;
export async function executeDexpiAction(action: string, text: string): Promise<unknown> {
  const doc = parseDexpi(text);
  switch (action) {
    case "lint_dexpi":
      return lintDexpi(doc);
    case "dexpi_to_dae": {
      const dae = lowerDexpiToDae(doc);
      return {
        modelName: doc.model.name || doc.model.id || "DexpiPlantModel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    default:
      throw new Error(`Unknown DEXPI action: ${action}`);
  }
}
