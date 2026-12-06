// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseEdtfRange } from "./edtf.js";
import { computeHarrisMatrix, type HarrisUnitRecord } from "./lints.js";

export interface HarrisMatrixLspPosition {
  line: number;
  character: number;
}

export interface HarrisMatrixLspRange {
  start: HarrisMatrixLspPosition;
  end: HarrisMatrixLspPosition;
}

export interface HarrisMatrixLspLocation {
  uri: string;
  range: HarrisMatrixLspRange;
}

export enum HarrisMatrixLspSymbolKind {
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

export interface HarrisMatrixLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: HarrisMatrixLspSymbolKind;
  range: HarrisMatrixLspRange;
  selectionRange: HarrisMatrixLspRange;
  children?: HarrisMatrixLspDocumentSymbol[] | undefined;
}

export interface HarrisMatrixLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: HarrisMatrixLspRange | undefined;
}

export interface HarrisMatrixLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

interface ScannedProp {
  key: string;
  value: string;
  range: HarrisMatrixLspRange;
}

interface ScannedUnit {
  id: string;
  range: HarrisMatrixLspRange;
  idRange: HarrisMatrixLspRange;
  props: ScannedProp[];
}

interface ScannedMatrix {
  name: string;
  range: HarrisMatrixLspRange;
  nameRange: HarrisMatrixLspRange;
  units: ScannedUnit[];
}

const KEYWORD_DOCS: Readonly<Record<string, string>> = {
  matrix: "Declares an archaeological Harris Matrix stratigraphic sequence block.",
  unit: "Declares a stratigraphic context unit (`deposit`, `cut`, `fill`, `structure`, or `interface`).",
  type: "Stratigraphic unit classification (`deposit | cut | fill | structure | interface`).",
  period: "Cultural or archaeological phase label for the context unit.",
  edtf: "ISO 8601-2 EDTF date or interval used for chronological inversion checking.",
  above: "Declares that this unit lies stratigraphically above (later than) the listed unit IDs.",
  below: "Declares that this unit lies stratigraphically below (earlier than) the listed unit IDs.",
  cuts: "Declares that this negative feature (cut) truncates the listed unit IDs (later than them).",
  equal: "Declares stratigraphic equivalence (same-as relation) between context units.",
  deposit: "Stratigraphic unit formed by natural or anthropogenic deposition.",
  cut: "Negative stratigraphic feature representing truncation or excavation.",
  fill: "Deposit filling a cut feature.",
  structure: "Built structural remains (wall, floor, foundation).",
  interface: "Abstract stratigraphic surface or boundary between contexts.",
};

function scanHarrisMatrices(text: string): ScannedMatrix[] {
  const lines = text.split(/\r?\n/);
  const matrices: ScannedMatrix[] = [];
  let activeMatrix: ScannedMatrix | null = null;
  let activeUnit: ScannedUnit | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const raw = lines[lineIdx]!;
    const stripped = raw.replace(/\/\/.*$/, "").replace(/#.*$/, "");
    const trimmed = stripped.trim();
    if (!trimmed) continue;

    const matrixMatch = /^matrix\s+([A-Za-z0-9_.-]+|"[^"]*"|'[^']*')\s*\{?/.exec(trimmed);
    if (matrixMatch) {
      const rawName = matrixMatch[1]!;
      const name = rawName.replace(/^["']|["']$/g, "");
      const lead = raw.indexOf(trimmed);
      const nameStart = raw.indexOf(rawName, lead);
      activeMatrix = {
        name,
        range: {
          start: { line: lineIdx, character: lead },
          end: { line: lineIdx, character: raw.trimEnd().length },
        },
        nameRange: {
          start: { line: lineIdx, character: nameStart },
          end: { line: lineIdx, character: nameStart + rawName.length },
        },
        units: [],
      };
      matrices.push(activeMatrix);
      activeUnit = null;
      continue;
    }

    const unitMatch = /^unit\s+([A-Za-z0-9_.-]+)\s*\{?/.exec(trimmed);
    if (unitMatch) {
      const id = unitMatch[1]!;
      const lead = raw.indexOf(trimmed);
      const idStart = raw.indexOf(id, lead + 4);
      const u: ScannedUnit = {
        id,
        range: {
          start: { line: lineIdx, character: lead },
          end: { line: lineIdx, character: raw.trimEnd().length },
        },
        idRange: {
          start: { line: lineIdx, character: idStart },
          end: { line: lineIdx, character: idStart + id.length },
        },
        props: [],
      };
      if (activeMatrix) {
        activeMatrix.units.push(u);
      } else {
        activeMatrix = {
          name: "HarrisMatrix",
          range: u.range,
          nameRange: u.idRange,
          units: [u],
        };
        matrices.push(activeMatrix);
      }
      activeUnit = u;
      continue;
    }

    if (trimmed === "}" || trimmed.startsWith("}")) {
      if (activeUnit) {
        activeUnit.range = {
          start: activeUnit.range.start,
          end: { line: lineIdx, character: raw.indexOf("}") + 1 },
        };
        activeUnit = null;
      } else if (activeMatrix) {
        activeMatrix.range = {
          start: activeMatrix.range.start,
          end: { line: lineIdx, character: raw.indexOf("}") + 1 },
        };
        activeMatrix = null;
      }
      continue;
    }

    const propMatch = /^(type|period|edtf|above|below|cuts|equal)\s*:\s*([^;]+);?/.exec(trimmed);
    if (propMatch && activeUnit) {
      const lead = raw.indexOf(trimmed);
      activeUnit.props.push({
        key: propMatch[1]!,
        value: propMatch[2]!.trim(),
        range: {
          start: { line: lineIdx, character: lead },
          end: { line: lineIdx, character: lead + trimmed.length },
        },
      });
    }
  }

  return matrices;
}

function tokenAtPosition(text: string, position: HarrisMatrixLspPosition): string {
  const lines = text.split(/\r?\n/);
  const line = lines[position.line] ?? "";
  const idx = Math.max(0, Math.min(position.character, line.length));
  const isChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_.-]/.test(ch);
  let s = idx;
  while (s > 0 && isChar(line[s - 1])) s--;
  let e = idx;
  while (e < line.length && isChar(line[e])) e++;
  return line.slice(s, e);
}

/**
 * Extracts hierarchical LSP DocumentSymbols for Harris Matrix blocks, stratigraphic units,
 * and unit properties enriched with computed topological strata layers.
 */
export function getHarrisMatrixDocumentSymbols(text: string): HarrisMatrixLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const scanned = scanHarrisMatrices(text);
  const analysis = computeHarrisMatrix(text);
  const unitRecordById = new Map<string, HarrisUnitRecord>(analysis.units.map((u) => [u.id, u]));

  return scanned.map((m) => {
    const unitSymbols: HarrisMatrixLspDocumentSymbol[] = m.units.map((u) => {
      const rec = unitRecordById.get(u.id);
      const detailParts: string[] = [];
      if (rec?.type) detailParts.push(rec.type);
      if (rec?.layer !== null && rec?.layer !== undefined) detailParts.push(`layer ${rec.layer}`);
      if (rec?.period) detailParts.push(rec.period);

      const propChildren: HarrisMatrixLspDocumentSymbol[] = u.props.map((p) => ({
        name: p.key,
        detail: p.value,
        kind: HarrisMatrixLspSymbolKind.Property,
        range: p.range,
        selectionRange: p.range,
      }));

      return {
        name: `unit ${u.id}`,
        ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
        kind: HarrisMatrixLspSymbolKind.Variable,
        range: u.range,
        selectionRange: u.idRange,
        ...(propChildren.length > 0 ? { children: propChildren } : {}),
      };
    });

    return {
      name: m.name,
      detail: `Harris Matrix (${m.units.length} units)`,
      kind: HarrisMatrixLspSymbolKind.Class,
      range: m.range,
      selectionRange: m.nameRange,
      ...(unitSymbols.length > 0 ? { children: unitSymbols } : {}),
    };
  });
}

function formatUnitHover(u: HarrisUnitRecord): string {
  const lines: string[] = [`### Stratigraphic Unit \`${u.id}\``];
  if (u.type) lines.push(`- **Type:** \`${u.type}\``);
  if (u.period) lines.push(`- **Period:** ${u.period}`);
  if (u.edtf) {
    const rangeStr = u.edtfRange ? ` (${u.edtfRange.minYear} .. ${u.edtfRange.maxYear})` : "";
    lines.push(`- **EDTF:** \`${u.edtf}\`${rangeStr}`);
  }
  if (u.layer !== null) lines.push(`- **Topological Stratum Layer:** \`${u.layer}\``);
  if (u.equivalenceClass !== u.id) lines.push(`- **Equivalence Class:** \`${u.equivalenceClass}\``);
  if (u.above.length > 0) lines.push(`- **Above:** ${u.above.map((x) => `\`${x}\``).join(", ")}`);
  if (u.below.length > 0) lines.push(`- **Below:** ${u.below.map((x) => `\`${x}\``).join(", ")}`);
  if (u.cuts.length > 0) lines.push(`- **Cuts:** ${u.cuts.map((x) => `\`${x}\``).join(", ")}`);
  if (u.equal.length > 0) lines.push(`- **Equal:** ${u.equal.map((x) => `\`${x}\``).join(", ")}`);
  return lines.join("\n");
}

/**
 * Provides Harris Matrix hover documentation for unit IDs, stratigraphic layers, EDTF bounds, and keywords.
 */
export function getHarrisMatrixHover(text: string, position: HarrisMatrixLspPosition): HarrisMatrixLspHover | null {
  if (!text.trim()) return null;
  const analysis = computeHarrisMatrix(text);
  const unitRecordById = new Map<string, HarrisUnitRecord>(analysis.units.map((u) => [u.id, u]));

  const lines = text.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const token = tokenAtPosition(text, position);

  if (token) {
    const unitRec = unitRecordById.get(token);
    if (unitRec) {
      return {
        contents: { kind: "markdown", value: formatUnitHover(unitRec) },
      };
    }

    const kwDoc = KEYWORD_DOCS[token];
    if (kwDoc) {
      return {
        contents: { kind: "markdown", value: `### Harris Matrix \`${token}\`\n\n${kwDoc}` },
      };
    }
  }

  const edtfLine = /^\s*edtf\s*:\s*["']([^"']+)["']/.exec(lineText);
  if (edtfLine) {
    const parsed = parseEdtfRange(edtfLine[1]!);
    if (parsed) {
      return {
        contents: {
          kind: "markdown",
          value: `### EDTF Date \`${parsed.raw}\`\n\n- **Year Interval:** \`${parsed.minYear} .. ${parsed.maxYear}\``,
        },
      };
    }
  }

  return null;
}

/**
 * Provides context-aware completions for Harris Matrix keywords, unit types, properties, and declared unit IDs.
 */
export function getHarrisMatrixCompletions(
  text: string,
  position: HarrisMatrixLspPosition,
): HarrisMatrixLspCompletionItem[] {
  const lines = text.split(/\r?\n/);
  const lineText = (lines[position.line] ?? "").slice(0, position.character);
  const analysis = text.trim() ? computeHarrisMatrix(text) : null;

  if (/\btype\s*:\s*[A-Za-z]*$/.test(lineText)) {
    return (["deposit", "cut", "fill", "structure", "interface"] as const).map((t) => ({
      label: t,
      kind: 22,
      detail: KEYWORD_DOCS[t],
      insertText: t,
    }));
  }

  if (/\b(?:above|below|cuts|equal)\s*:\s*[^;]*$/.test(lineText) && analysis) {
    return analysis.units.map((u) => ({
      label: u.id,
      kind: 13,
      detail: `${u.type ?? "unit"}${u.period ? ` (${u.period})` : ""}`,
      insertText: u.id,
    }));
  }

  const items: HarrisMatrixLspCompletionItem[] = [
    {
      label: "matrix",
      kind: 14,
      detail: "Declare a Harris Matrix site block",
      insertText: "matrix SiteName {\n  \n}",
    },
    {
      label: "unit",
      kind: 14,
      detail: "Declare a stratigraphic context unit",
      insertText: "unit 101 {\n  type: deposit;\n}",
    },
    { label: "type", kind: 10, detail: "Stratigraphic unit type", insertText: "type: deposit;" },
    { label: "period", kind: 10, detail: "Archaeological period label", insertText: 'period: "";' },
    { label: "edtf", kind: 10, detail: "EDTF date or interval", insertText: 'edtf: "";' },
    { label: "above", kind: 10, detail: "Units stratigraphically below this unit", insertText: "above: ;" },
    { label: "below", kind: 10, detail: "Units stratigraphically above this unit", insertText: "below: ;" },
    { label: "cuts", kind: 10, detail: "Units truncated by this cut", insertText: "cuts: ;" },
    { label: "equal", kind: 10, detail: "Stratigraphically equivalent units", insertText: "equal: ;" },
  ];

  for (const t of ["deposit", "cut", "fill", "structure", "interface"] as const) {
    items.push({ label: t, kind: 22, detail: KEYWORD_DOCS[t], insertText: t });
  }

  if (analysis) {
    for (const u of analysis.units) {
      items.push({
        label: u.id,
        kind: 13,
        detail: `${u.type ?? "unit"}${u.period ? ` (${u.period})` : ""}`,
        insertText: u.id,
      });
    }
  }

  return items;
}

/**
 * Resolves Go-to-Definition for Harris Matrix unit IDs referenced in `above`, `below`, `cuts`, or `equal`.
 */
export function getHarrisMatrixDefinition(
  text: string,
  position: HarrisMatrixLspPosition,
  uri = "file:///matrix.hm",
): HarrisMatrixLspLocation | null {
  if (!text.trim()) return null;
  const token = tokenAtPosition(text, position);
  if (!token) return null;

  const scanned = scanHarrisMatrices(text);
  for (const m of scanned) {
    for (const u of m.units) {
      if (u.id === token) {
        return { uri, range: u.idRange };
      }
    }
  }
  return null;
}
