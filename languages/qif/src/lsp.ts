// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/qif — Language Server Protocol (LSP) Service Integration.
 *
 * Provides validation, document symbols, Unicode GD&T Feature Control Frame hover cards,
 * completions, go-to-definition, and custom metrology action execution.
 */

import type { SymbolEntry, UnifiedWorkspace } from "@modelscript/runtime";
import { evaluateActualCompliance, lintQifDocument } from "./lints/rules.js";
import { parseQif } from "./parser/index.js";
import { qifToModelica, qifToSysML2 } from "./projections/index.js";
import { evaluateQifSpc, lowerQifToDae, type QifSpcSummary } from "./spc/index.js";
import { reconcileStepWithQif, type StepReconciliationResult, synthesizeQifFromStep } from "./step-bridge/index.js";
import type {
  QifCharacteristic,
  QifDiagnostic,
  QifDocument,
  QifGdtType,
  QifMaterialCondition,
  QifSourceRange,
} from "./types.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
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
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Info, 4 = Hint
  code: string | number;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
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
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const GDT_UNICODE_SYMBOLS: Record<QifGdtType, string> = {
  Flatness: "⏥",
  Straightness: "⏤",
  Circularity: "○",
  Cylindricity: "⌭",
  ProfileOfLine: "⌒",
  ProfileOfSurface: "⌓",
  Perpendicularity: "⟂",
  Parallelism: "∥",
  Angularity: "∠",
  Position: "⌖",
  CircularRunout: "↗",
  TotalRunout: "⌺",
  DimensionalSize: "⌀",
  DimensionalDistance: "↔",
};

function formatMaterialSymbol(mc?: QifMaterialCondition): string {
  if (mc === "MMC") return " Ⓜ";
  if (mc === "LMC") return " Ⓛ";
  return "";
}

/**
 * Formats an ASME Y14.5 Unicode GD&T Feature Control Frame (e.g. `| ⌖ | ⌀0.05 Ⓜ | A | B | C |`).
 */
export function formatFeatureControlFrame(char: QifCharacteristic): string {
  const sym = GDT_UNICODE_SYMBOLS[char.gdtType] ?? "⌖";
  const diamPrefix = char.isDiametrical ? "⌀" : "";
  const matSuffix = formatMaterialSymbol(char.materialCondition);
  const tolCell = `${diamPrefix}${char.toleranceZone}${matSuffix}`;

  const datumCells = char.datumReferences.map((d) => `${d.datumLabel}${formatMaterialSymbol(d.materialCondition)}`);

  const upperRow =
    datumCells.length > 0 ? `| ${sym} | ${tolCell} | ${datumCells.join(" | ")} |` : `| ${sym} | ${tolCell} |`;

  if (char.compositeLowerTier) {
    const lower = char.compositeLowerTier;
    const lowerMat = formatMaterialSymbol(lower.materialCondition ?? char.materialCondition);
    const lowerTolCell = `${diamPrefix}${lower.toleranceZone}${lowerMat}`;
    const lowerRow =
      lower.datumReferences.length > 0
        ? `| ${sym} | ${lowerTolCell} | ${lower.datumReferences.join(" | ")} |`
        : `| ${sym} | ${lowerTolCell} |`;
    return `${upperRow}\n${lowerRow}`;
  }

  return upperRow;
}

function toLspRange(r: QifSourceRange): LspRange {
  const startLine = Math.max(0, r.startLine - 1);
  const startCol = Math.max(0, r.startColumn - 1);
  const endLine = Math.max(startLine, r.endLine - 1);
  const rawEndCol = Math.max(0, r.endColumn - 1);
  const endCol = endLine === startLine ? Math.max(startCol + 1, rawEndCol) : rawEndCol;
  return {
    start: { line: startLine, character: startCol },
    end: { line: endLine, character: endCol },
  };
}

function firstNonEmptyLineRange(content: string): LspRange {
  const lines = content.split(/\r?\n/);
  const lineIdx = Math.max(
    0,
    lines.findIndex((l) => l.trim().length > 0),
  );
  const lt = lines[lineIdx] ?? "";
  const startChar = Math.max(0, lt.search(/\S/));
  const endChar = Math.max(startChar + 1, lt.trimEnd().length);
  return {
    start: { line: lineIdx, character: startChar },
    end: { line: lineIdx, character: endChar },
  };
}

export function validateQif(content: string): LspDiagnostic[] {
  let doc: QifDocument;
  try {
    doc = parseQif(content);
  } catch (err: unknown) {
    return [
      {
        range: firstNonEmptyLineRange(content),
        severity: 1,
        code: "M8100",
        rule: "parse-error",
        source: "qif-parser",
        message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  const rawDiags = lintQifDocument(doc);
  return rawDiags.map((d) => {
    let sev: 1 | 2 | 3 | 4 = 1;
    if (d.severity === "warning") sev = 2;
    else if (d.severity === "info") sev = 3;

    return {
      range: toLspRange(d.range),
      severity: sev,
      code: d.code,
      ...(d.rule ? { rule: d.rule } : {}),
      source: "qif-linter",
      message: d.message,
      ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
      ...(d.relatedInformation && d.relatedInformation.length > 0 ? { relatedInformation: d.relatedInformation } : {}),
    };
  });
}

export function getQifDocumentSymbols(content: string): LspDocumentSymbol[] {
  let doc: QifDocument;
  try {
    doc = parseQif(content);
  } catch {
    return [];
  }

  const symbols: LspDocumentSymbol[] = [];

  for (const d of doc.datumDefinitions) {
    const r = toLspRange(d.range);
    symbols.push({
      name: `Datum ${d.label}`,
      detail: d.featureId ? `Feature: ${d.featureId}` : d.id,
      kind: LspSymbolKind.Constant,
      range: r,
      selectionRange: r,
    });
  }

  for (const f of doc.features) {
    const r = toLspRange(f.range);
    symbols.push({
      name: f.name,
      detail: `${f.featureType}${f.nominalSize !== undefined ? ` (⌀${f.nominalSize})` : ""}`,
      kind: LspSymbolKind.Struct,
      range: r,
      selectionRange: r,
    });
  }

  for (const c of doc.characteristics) {
    const r = toLspRange(c.range);
    const matchingActuals = doc.actuals.filter(
      (a) => a.characteristicId === c.id || (c.qpId && a.characteristicId === c.qpId),
    );
    const children: LspDocumentSymbol[] = matchingActuals.map((act) => {
      const ar = toLspRange(act.range);
      return {
        name: act.id,
        detail: `${act.partSerialNumber}: ${act.measuredValue} (${act.status})`,
        kind: LspSymbolKind.Variable,
        range: ar,
        selectionRange: ar,
      };
    });

    symbols.push({
      name: c.name,
      detail: formatFeatureControlFrame(c),
      kind: LspSymbolKind.Property,
      range: r,
      selectionRange: r,
      children,
    });
  }

  for (const dev of doc.devices) {
    const r = toLspRange(dev.range);
    symbols.push({
      name: dev.name,
      detail: `${dev.deviceType} (±${dev.calibrationUncertainty})`,
      kind: LspSymbolKind.Class,
      range: r,
      selectionRange: r,
    });
  }

  for (const s of doc.planSteps) {
    const r = toLspRange(s.range);
    symbols.push({
      name: s.id,
      detail: `Step #${s.stepNumber}: ${s.featureId} (${s.probingPointCount} pts)`,
      kind: LspSymbolKind.Event,
      range: r,
      selectionRange: r,
    });
  }

  return symbols;
}

export function getQifHover(content: string, offset: number): LspHover | null {
  let doc: QifDocument;
  try {
    doc = parseQif(content);
  } catch {
    return null;
  }

  for (const c of doc.characteristics) {
    if (offset >= c.range.startOffset && offset <= c.range.endOffset) {
      const fcf = formatFeatureControlFrame(c);
      const lines = [
        `### GD&T Characteristic: **${c.name}** (\`${c.id}\`)`,
        "",
        `\`${fcf}\``,
        "",
        `* **GD&T Type:** \`${c.gdtType}\``,
        `* **Tolerance Zone:** \`${c.isDiametrical ? "⌀" : ""}${c.toleranceZone}\` (${c.materialCondition})`,
        c.nominalValue !== undefined ? `* **Nominal Value:** \`${c.nominalValue}\`` : "",
        c.featureIds.length > 0 ? `* **Features:** \`${c.featureIds.join(", ")}\`` : "",
        c.balloonNumber !== undefined ? `* **Balloon #:** \`${c.balloonNumber}\`` : "",
      ].filter(Boolean);

      return {
        contents: {
          kind: "markdown",
          value: lines.join("\n"),
        },
        range: toLspRange(c.range),
      };
    }
  }

  for (const f of doc.features) {
    if (offset >= f.range.startOffset && offset <= f.range.endOffset) {
      const lines = [
        `### QIF Feature: **${f.name}** (\`${f.id}\`)`,
        `* **Geometry:** \`${f.featureType}\` (${f.isFeatureOfSize ? "Feature of Size" : "Non-Feature of Size"})`,
        f.nominalSize !== undefined ? `* **Nominal Size:** \`${f.nominalSize}\`` : "",
        f.stepEntityId ? `* **STEP AP242 Entity:** \`${f.stepEntityId}\`` : "",
        f.probingPoints !== undefined ? `* **Probing Points:** \`${f.probingPoints}\`` : "",
      ].filter(Boolean);

      return {
        contents: {
          kind: "markdown",
          value: lines.join("\n"),
        },
        range: toLspRange(f.range),
      };
    }
  }

  for (const d of doc.datumDefinitions) {
    if (offset >= d.range.startOffset && offset <= d.range.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### QIF Datum: **${d.label}** (\`${d.id}\`)`,
            d.featureId ? `* **Feature Reference:** \`${d.featureId}\`` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
        range: toLspRange(d.range),
      };
    }
  }

  for (const dev of doc.devices) {
    if (offset >= dev.range.startOffset && offset <= dev.range.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Measurement Device: **${dev.name}** (\`${dev.id}\`)`,
            `* **Type:** \`${dev.deviceType}\``,
            `* **Calibration Uncertainty:** \`±${dev.calibrationUncertainty}\``,
          ].join("\n"),
        },
        range: toLspRange(dev.range),
      };
    }
  }

  for (const act of doc.actuals) {
    if (offset >= act.range.startOffset && offset <= act.range.endOffset) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `### Characteristic Actual: **${act.id}**`,
            `* **Characteristic:** \`${act.characteristicId}\``,
            `* **Part Serial #:** \`${act.partSerialNumber}\``,
            `* **Measured Value:** \`${act.measuredValue}\``,
            act.actualFeatureSize !== undefined ? `* **Actual Feature Size:** \`${act.actualFeatureSize}\`` : "",
            `* **Status:** \`${act.status}\``,
          ]
            .filter(Boolean)
            .join("\n"),
        },
        range: toLspRange(act.range),
      };
    }
  }

  return null;
}

export function getQifCompletions(content: string, _offset?: number): LspCompletionItem[] {
  const items: LspCompletionItem[] = [
    {
      label: "FEATURE",
      kind: 14,
      detail: "QIF Feature Declaration",
      insertText: 'FEATURE F1 Cylinder "Bore" size=25.0 points=6',
    },
    {
      label: "CHARACTERISTIC",
      kind: 14,
      detail: "QIF GD&T Characteristic",
      insertText: 'CHARACTERISTIC C1 Position "Bore_Pos" zone=0.05 material=MMC datums=[A,B,C] features=[F1]',
    },
    { label: "DATUM", kind: 14, detail: "QIF Datum Definition", insertText: "DATUM A id=D1 feature=F1" },
    {
      label: "DEVICE",
      kind: 14,
      detail: "QIF Measurement Device",
      insertText: 'DEVICE CMM1 CMM "Zeiss_CMM" uncertainty=0.0015',
    },
    {
      label: "STEP",
      kind: 14,
      detail: "QIF Inspection Plan Step",
      insertText: "STEP S1 step=1 feature=F1 characteristic=C1 device=CMM1 points=6",
    },
    {
      label: "ACTUAL",
      kind: 14,
      detail: "QIF Characteristic Actual Result",
      insertText: 'ACTUAL A1 characteristic=C1 serial="SN-001" value=0.02 status=PASS',
    },
    { label: "Position", kind: 13, detail: "GD&T Position (⌖)" },
    { label: "Flatness", kind: 13, detail: "GD&T Flatness (⏥)" },
    { label: "Perpendicularity", kind: 13, detail: "GD&T Perpendicularity (⟂)" },
    { label: "Cylindricity", kind: 13, detail: "GD&T Cylindricity (⌭)" },
    { label: "ProfileOfSurface", kind: 13, detail: "GD&T Profile of a Surface (⌓)" },
    { label: "MMC", kind: 12, detail: "Maximum Material Condition (Ⓜ)" },
    { label: "LMC", kind: 12, detail: "Least Material Condition (Ⓛ)" },
    { label: "RFS", kind: 12, detail: "Regardless of Feature Size" },
  ];

  try {
    const doc = parseQif(content);
    for (const f of doc.features) {
      items.push({
        label: f.id,
        kind: 6,
        detail: `Feature ${f.name} (${f.featureType})`,
      });
    }
    for (const d of doc.datumDefinitions) {
      items.push({
        label: d.label,
        kind: 21,
        detail: `Datum ${d.label} (${d.id})`,
      });
    }
    for (const c of doc.characteristics) {
      items.push({
        label: c.id,
        kind: 10,
        detail: `Characteristic ${c.name} (${c.gdtType})`,
      });
    }
    for (const dev of doc.devices) {
      items.push({
        label: dev.id,
        kind: 7,
        detail: `Device ${dev.name} (${dev.deviceType})`,
      });
    }
  } catch {
    // ignore parse errors during completion
  }

  return items;
}

function qifOffsetToPosition(text: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function qifSymbolUri(sym: SymbolEntry): string {
  return sym.resourceId || sym.documentUri || "";
}

function qifSymbolToLocation(sym: SymbolEntry, workspace: UnifiedWorkspace): LspLocation {
  const symUri = qifSymbolUri(sym);
  const docText = workspace.getDocument(symUri)?.text ?? "";
  const nameRange = sym.fieldRanges?.["name"];
  const startOff = nameRange?.startOffset ?? sym.startOffset ?? 0;
  const endOff = nameRange?.endOffset ?? sym.endOffset ?? startOff;
  return {
    uri: symUri,
    range: {
      start: qifOffsetToPosition(docText, startOff),
      end: qifOffsetToPosition(docText, Math.max(startOff, endOff)),
    },
  };
}

function findQifWorkspaceCounterparts(
  workspace: UnifiedWorkspace,
  uri: string,
  names: readonly string[],
  stepEntityId?: string,
): LspLocation[] {
  const uIdx = workspace.getIndex();
  workspace.syncTggCorrespondences(uIdx);
  const locations: LspLocation[] = [];
  const seen = new Set<string>();
  const pushSym = (sym: SymbolEntry) => {
    const loc = qifSymbolToLocation(sym, workspace);
    if (!loc.uri) return;
    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      locations.push(loc);
    }
  };

  if (stepEntityId) {
    const normStep = stepEntityId.startsWith("#") ? stepEntityId : `#${stepEntityId}`;
    for (const sym of uIdx.symbols.values()) {
      if (sym.language !== "step") continue;
      if (sym.metadata?.["stepId"] === normStep || sym.name === normStep) {
        pushSym(sym);
      }
    }
  }

  const indexer = workspace.tggCorrespondenceIndexer;
  for (const name of names) {
    if (!name) continue;
    for (const qifSymId of uIdx.byName.get(name) ?? []) {
      const qifSym = uIdx.symbols.get(qifSymId);
      if (!qifSym || qifSymbolUri(qifSym) !== uri) continue;
      for (const slot of indexer.getSlotsForSymbol(qifSymId)) {
        const rec = indexer.hypergraph.getRecord(slot);
        if (!rec || rec.isRemoved) continue;
        for (const memberId of Object.values(rec.domainNodes)) {
          if (typeof memberId === "number" && memberId !== qifSymId) {
            const peer = uIdx.symbols.get(memberId);
            if (peer) pushSym(peer);
          }
        }
      }
    }
  }

  return locations;
}

export function getQifDefinition(
  content: string,
  offset: number,
  uri = "file:///document.qif",
  workspace?: UnifiedWorkspace,
): LspLocation | null {
  let doc: QifDocument;
  try {
    doc = parseQif(content, uri);
  } catch {
    return null;
  }

  if (workspace && !workspace.getNativeFileIndex(uri)) {
    workspace.indexDocumentText(uri, content, "qif");
  }

  const word = extractWordAtOffset(content, offset);
  // Direct STEP `#123` foreign-key jump when cursor is on `#123`
  if (workspace && word.startsWith("#") && /^#\d+$/.test(word)) {
    const stepPeers = findQifWorkspaceCounterparts(workspace, uri, [], word);
    if (stepPeers.length > 0) return stepPeers[0]!;
  }

  if (word) {
    const feat = doc.features.find((f) => f.id === word || f.name === word || f.qpId === word);
    if (feat) {
      if (workspace && offset >= feat.range.startOffset && offset <= feat.range.endOffset) {
        const peers = findQifWorkspaceCounterparts(
          workspace,
          uri,
          [feat.name, feat.id, feat.qpId ?? ""],
          feat.stepEntityId,
        );
        if (peers.length > 0) return peers[0]!;
      }
      return { uri, range: toLspRange(feat.range) };
    }
    const datum = doc.datumDefinitions.find((d) => d.label === word || d.id === word || d.qpId === word);
    if (datum) {
      if (workspace && offset >= datum.range.startOffset && offset <= datum.range.endOffset) {
        const peers = findQifWorkspaceCounterparts(workspace, uri, [datum.label, datum.id, datum.qpId ?? ""]);
        if (peers.length > 0) return peers[0]!;
      }
      return { uri, range: toLspRange(datum.range) };
    }
    const char = doc.characteristics.find((c) => c.id === word || c.name === word || c.qpId === word);
    if (char) {
      if (workspace && offset >= char.range.startOffset && offset <= char.range.endOffset) {
        const peers = findQifWorkspaceCounterparts(workspace, uri, [char.name, char.id, char.qpId ?? ""]);
        if (peers.length > 0) return peers[0]!;
      }
      return { uri, range: toLspRange(char.range) };
    }
    const dev = doc.devices.find((d) => d.id === word || d.name === word || d.qpId === word);
    if (dev) {
      return { uri, range: toLspRange(dev.range) };
    }
  }

  // Fallback contextual definition lookup (e.g. from Actual -> Characteristic, or PlanStep -> Feature)
  for (const act of doc.actuals) {
    if (offset >= act.range.startOffset && offset <= act.range.endOffset) {
      const char = doc.characteristics.find((c) => c.id === act.characteristicId || c.qpId === act.characteristicId);
      if (char) return { uri, range: toLspRange(char.range) };
    }
  }
  for (const step of doc.planSteps) {
    if (offset >= step.range.startOffset && offset <= step.range.endOffset) {
      const feat = doc.features.find((f) => f.id === step.featureId || f.qpId === step.featureId);
      if (feat) return { uri, range: toLspRange(feat.range) };
    }
  }

  return null;
}

/**
 * Finds all intra-file QIF references (`actuals`, `planSteps`, `datumDefinitions`, `characteristics`)
 * and cross-language TGG counterparts (STEP AP242 entities, SysML v2 requirements) for the QIF element at `offset`.
 */
export function getQifReferences(
  content: string,
  offset: number,
  uri = "file:///document.qif",
  workspace?: UnifiedWorkspace,
): LspLocation[] {
  let doc: QifDocument;
  try {
    doc = parseQif(content, uri);
  } catch {
    return [];
  }

  if (workspace && !workspace.getNativeFileIndex(uri)) {
    workspace.indexDocumentText(uri, content, "qif");
  }

  const results: LspLocation[] = [];
  const seen = new Set<string>();
  const pushLoc = (loc: LspLocation) => {
    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}:${loc.range.end.line}:${loc.range.end.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(loc);
    }
  };

  const word = extractWordAtOffset(content, offset);
  const feat =
    (word ? doc.features.find((f) => f.id === word || f.name === word || f.qpId === word) : undefined) ??
    doc.features.find((f) => offset >= f.range.startOffset && offset <= f.range.endOffset);
  if (feat) {
    pushLoc({ uri, range: toLspRange(feat.range) });
    for (const d of doc.datumDefinitions) {
      if (d.featureId === feat.id || (feat.qpId && d.featureId === feat.qpId)) {
        pushLoc({ uri, range: toLspRange(d.range) });
      }
    }
    for (const c of doc.characteristics) {
      if (c.featureIds.includes(feat.id) || (feat.qpId && c.featureIds.includes(feat.qpId))) {
        pushLoc({ uri, range: toLspRange(c.range) });
      }
    }
    for (const s of doc.planSteps) {
      if (s.featureId === feat.id || (feat.qpId && s.featureId === feat.qpId)) {
        pushLoc({ uri, range: toLspRange(s.range) });
      }
    }
    if (workspace) {
      for (const peer of findQifWorkspaceCounterparts(
        workspace,
        uri,
        [feat.name, feat.id, feat.qpId ?? ""],
        feat.stepEntityId,
      )) {
        pushLoc(peer);
      }
    }
    return results;
  }

  const char =
    (word ? doc.characteristics.find((c) => c.id === word || c.name === word || c.qpId === word) : undefined) ??
    doc.characteristics.find((c) => offset >= c.range.startOffset && offset <= c.range.endOffset);
  if (char) {
    pushLoc({ uri, range: toLspRange(char.range) });
    for (const act of doc.actuals) {
      if (act.characteristicId === char.id || (char.qpId && act.characteristicId === char.qpId)) {
        pushLoc({ uri, range: toLspRange(act.range) });
      }
    }
    for (const s of doc.planSteps) {
      if (s.characteristicId === char.id || (char.qpId && s.characteristicId === char.qpId)) {
        pushLoc({ uri, range: toLspRange(s.range) });
      }
    }
    if (workspace) {
      for (const peer of findQifWorkspaceCounterparts(workspace, uri, [char.name, char.id, char.qpId ?? ""])) {
        pushLoc(peer);
      }
    }
    return results;
  }

  const datum =
    (word ? doc.datumDefinitions.find((d) => d.label === word || d.id === word || d.qpId === word) : undefined) ??
    doc.datumDefinitions.find((d) => offset >= d.range.startOffset && offset <= d.range.endOffset);
  if (datum) {
    pushLoc({ uri, range: toLspRange(datum.range) });
    for (const c of doc.characteristics) {
      if (c.datumReferences.some((dr) => dr.datumLabel === datum.label || dr.datumLabel === datum.id)) {
        pushLoc({ uri, range: toLspRange(c.range) });
      }
    }
    if (workspace) {
      for (const peer of findQifWorkspaceCounterparts(workspace, uri, [datum.label, datum.id, datum.qpId ?? ""])) {
        pushLoc(peer);
      }
    }
    return results;
  }

  const dev =
    (word ? doc.devices.find((d) => d.id === word || d.name === word || d.qpId === word) : undefined) ??
    doc.devices.find((d) => offset >= d.range.startOffset && offset <= d.range.endOffset);
  if (dev) {
    pushLoc({ uri, range: toLspRange(dev.range) });
    for (const s of doc.planSteps) {
      if (s.deviceId === dev.id || (dev.qpId && s.deviceId === dev.qpId)) {
        pushLoc({ uri, range: toLspRange(s.range) });
      }
    }
    return results;
  }

  return results;
}

function extractWordAtOffset(text: string, offset: number): string {
  if (offset < 0 || offset > text.length) return "";
  const isWordChar = (ch: string | undefined) => Boolean(ch && /[A-Za-z0-9_#-]/.test(ch));
  let start = offset;
  while (start > 0 && isWordChar(text[start - 1])) {
    start--;
  }
  let end = offset;
  while (end < text.length && isWordChar(text[end])) {
    end++;
  }
  return text.slice(start, end);
}

export async function executeQifAction(
  actionId: "qif_lint",
  content: string,
  params?: Record<string, unknown>,
): Promise<QifDiagnostic[]>;
export async function executeQifAction(
  actionId: "qif_spc",
  content: string,
  params?: Record<string, unknown>,
): Promise<QifSpcSummary>;
export async function executeQifAction(
  actionId: "qif_to_dae",
  content: string,
  params?: Record<string, unknown>,
): Promise<{ variableCount: number; equationCount: number }>;
export async function executeQifAction(
  actionId: "qif_to_sysml2" | "qif_to_modelica",
  content: string,
  params?: Record<string, unknown>,
): Promise<string>;
export async function executeQifAction(
  actionId: "qif_reconcile_step",
  content: string,
  params?: { stepText?: string },
): Promise<StepReconciliationResult>;
export async function executeQifAction(
  actionId: "qif_synthesize_from_step",
  content: string,
  params?: { stepText?: string },
): Promise<QifDocument>;
export async function executeQifAction(
  actionId: string,
  content: string,
  params?: Record<string, unknown>,
): Promise<unknown>;
export async function executeQifAction(
  actionId: string,
  content: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  if (actionId === "qif_synthesize_from_step") {
    const stepText = typeof params?.["stepText"] === "string" ? params["stepText"] : content;
    return synthesizeQifFromStep(stepText);
  }

  const doc = parseQif(content);

  switch (actionId) {
    case "qif_lint":
      return lintQifDocument(doc);

    case "qif_spc":
      return evaluateQifSpc(doc);

    case "qif_to_dae": {
      const arena = lowerQifToDae(doc);
      return {
        variableCount: arena.getVarCount(),
        equationCount: arena.getEqCount(),
      };
    }

    case "qif_to_sysml2":
      return qifToSysML2(doc);

    case "qif_to_modelica":
      return qifToModelica(doc);

    case "qif_reconcile_step": {
      const stepText = typeof params?.["stepText"] === "string" ? params["stepText"] : "";
      return reconcileStepWithQif(stepText, doc);
    }

    default:
      throw new Error(`Unknown QIF action: ${actionId}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatting, Code Actions, Semantic Tokens & Inlay Hints
// ─────────────────────────────────────────────────────────────────────────────

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspCodeAction {
  title: string;
  kind: "quickfix";
  diagnostics?: unknown[] | undefined;
  isPreferred?: boolean | undefined;
  edit: {
    changes: Record<string, LspTextEdit[]>;
  };
}

export interface LspInlayHint {
  position: LspPosition;
  label: string;
  kind?: 1 | 2 | undefined;
  paddingLeft?: boolean | undefined;
  paddingRight?: boolean | undefined;
}

function normalizeXmlTagWhitespace(tag: string): string {
  const isClose = tag.startsWith("</");
  const isPi = tag.startsWith("<?");
  const isSelfClose = !isClose && !isPi && tag.endsWith("/>");
  if (isClose) {
    return `</${tag.slice(2, -1).trim()}>`;
  }
  const prefixLen = isPi ? 2 : 1;
  const suffixLen = isPi || isSelfClose ? 2 : 1;
  const inner = tag.slice(prefixLen, tag.length - suffixLen).trim();
  // Collapse whitespace outside single/double quotes
  let out = "";
  let quote: string | null = null;
  let pendingSpace = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && out.length > 0 && out[out.length - 1] !== "=") {
        out += " ";
      }
      pendingSpace = false;
      quote = ch;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (ch === "=") {
      pendingSpace = false;
      out += ch;
      continue;
    }
    if (pendingSpace && out.length > 0 && out[out.length - 1] !== "=") {
      out += " ";
    }
    pendingSpace = false;
    out += ch;
  }
  if (isPi) return `<?${out}?>`;
  if (isSelfClose) return `<${out}/>`;
  return `<${out}>`;
}

function tokenizeXmlForFormat(xml: string): Array<{ kind: "tag" | "text" | "pi" | "comment" | "cdata"; raw: string }> {
  const tokens: Array<{ kind: "tag" | "text" | "pi" | "comment" | "cdata"; raw: string }> = [];
  let i = 0;
  const len = xml.length;
  while (i < len) {
    if (xml[i] === "<") {
      if (xml.startsWith("<!--", i)) {
        const end = xml.indexOf("-->", i + 4);
        const closeIdx = end === -1 ? len : end + 3;
        tokens.push({ kind: "comment", raw: xml.slice(i, closeIdx) });
        i = closeIdx;
        continue;
      }
      if (xml.startsWith("<![CDATA[", i)) {
        const end = xml.indexOf("]]>", i + 9);
        const closeIdx = end === -1 ? len : end + 3;
        tokens.push({ kind: "cdata", raw: xml.slice(i, closeIdx) });
        i = closeIdx;
        continue;
      }
      if (xml.startsWith("<?", i)) {
        const end = xml.indexOf("?>", i + 2);
        const closeIdx = end === -1 ? len : end + 2;
        tokens.push({ kind: "pi", raw: normalizeXmlTagWhitespace(xml.slice(i, closeIdx)) });
        i = closeIdx;
        continue;
      }
      // Scan tag respecting quotes
      let j = i + 1;
      let q: string | null = null;
      while (j < len) {
        const ch = xml[j]!;
        if (q) {
          if (ch === q) q = null;
        } else if (ch === '"' || ch === "'") {
          q = ch;
        } else if (ch === ">") {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: "tag", raw: normalizeXmlTagWhitespace(xml.slice(i, j)) });
      i = j;
    } else {
      const nextTag = xml.indexOf("<", i);
      const end = nextTag === -1 ? len : nextTag;
      tokens.push({ kind: "text", raw: xml.slice(i, end) });
      i = end;
    }
  }
  return tokens;
}

function xmlTagName(tag: string): string {
  const m = /^<\/?\s*([^\s/>]+)/.exec(tag);
  return m?.[1] ?? "";
}

function formatQifXml(content: string): string {
  const tokens = tokenizeXmlForFormat(content.trim());
  const lines: string[] = [];
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "text") {
      const t = tok.raw.trim();
      if (t.length > 0) {
        lines.push(`${"  ".repeat(depth)}${t}`);
      }
      continue;
    }
    if (tok.kind === "pi" || tok.kind === "comment" || tok.kind === "cdata") {
      lines.push(`${"  ".repeat(depth)}${tok.raw.trim()}`);
      continue;
    }

    const raw = tok.raw;
    if (raw.startsWith("</")) {
      depth = Math.max(0, depth - 1);
      lines.push(`${"  ".repeat(depth)}${raw}`);
      continue;
    }
    if (raw.endsWith("/>") || raw.startsWith("<!")) {
      lines.push(`${"  ".repeat(depth)}${raw}`);
      continue;
    }

    // Check for inline leaf <Tag ...>text</Tag> or <Tag ...></Tag>
    const openName = xmlTagName(raw);
    const next1 = tokens[i + 1];
    const next2 = tokens[i + 2];
    if (
      next1?.kind === "text" &&
      next2?.kind === "tag" &&
      next2.raw.startsWith("</") &&
      xmlTagName(next2.raw) === openName
    ) {
      lines.push(`${"  ".repeat(depth)}${raw}${next1.raw.trim()}${next2.raw}`);
      i += 2;
      continue;
    }
    if (next1?.kind === "tag" && next1.raw.startsWith("</") && xmlTagName(next1.raw) === openName) {
      lines.push(`${"  ".repeat(depth)}${raw}${next1.raw}`);
      i += 1;
      continue;
    }

    lines.push(`${"  ".repeat(depth)}${raw}`);
    depth++;
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function splitQifDslComment(line: string): { code: string; comment: string } {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      return { code: line.slice(0, i), comment: line.slice(i).trim() };
    }
  }
  return { code: line, comment: "" };
}

function formatQifDslLine(code: string): string {
  // Collapse whitespace outside quotes/brackets/parens and tighten key=value around '='
  const tokens: string[] = [];
  let i = 0;
  const len = code.length;
  while (i < len) {
    while (i < len && /\s/.test(code[i]!)) i++;
    if (i >= len) break;
    let tok = "";
    let quote: string | null = null;
    let bracketDepth = 0;
    while (i < len) {
      const ch = code[i]!;
      if (quote) {
        tok += ch;
        if (ch === quote && code[i - 1] !== "\\") quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        tok += ch;
        i++;
        continue;
      }
      if (ch === "[" || ch === "(") {
        bracketDepth++;
        tok += ch;
        i++;
        continue;
      }
      if ((ch === "]" || ch === ")") && bracketDepth > 0) {
        bracketDepth--;
        tok += ch;
        i++;
        continue;
      }
      if (bracketDepth === 0 && /\s/.test(ch)) {
        // Peek past whitespace for '=' (allow 'key = value' -> 'key=value')
        let look = i;
        while (look < len && /\s/.test(code[look]!)) look++;
        if (code[look] === "=" && !tok.includes("=")) {
          tok += "=";
          i = look + 1;
          while (i < len && /\s/.test(code[i]!)) i++;
          continue;
        }
        break;
      }
      if (ch === "=" && bracketDepth === 0) {
        tok += "=";
        i++;
        while (i < len && /\s/.test(code[i]!)) i++;
        continue;
      }
      tok += ch;
      i++;
    }
    if (tok.length > 0) tokens.push(tok);
  }
  return tokens.join(" ");
}

function formatQifDsl(content: string): string {
  const normalized = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const rawLines = normalized.split("\n");
  const out: string[] = [];
  let braceDepth = 0;
  let prevBlank = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (!prevBlank && out.length > 0) {
        out.push("");
        prevBlank = true;
      }
      continue;
    }
    prevBlank = false;

    if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
      out.push(`${"  ".repeat(braceDepth)}${trimmed}`);
      continue;
    }

    let leadingClose = 0;
    for (let k = 0; k < trimmed.length && trimmed[k] === "}"; k++) leadingClose++;
    const effectiveDepth = Math.max(0, braceDepth - leadingClose);

    const { code, comment } = splitQifDslComment(trimmed);
    const formattedCode = formatQifDslLine(code);
    const combined = comment ? (formattedCode ? `${formattedCode} ${comment}` : comment) : formattedCode;
    out.push(`${"  ".repeat(effectiveDepth)}${combined}`);

    let inStr: string | null = null;
    for (let k = 0; k < code.length; k++) {
      const ch = code[k]!;
      if (inStr) {
        if (ch === inStr && code[k - 1] !== "\\") inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

/**
 * Formats QIF 3.0 XML (2-space indentation), JSON (`JSON.stringify(..., null, 2)`),
 * or declarative QIF DSL (normalized indentation & token spacing).
 */
export function formatQifDocument(content: string, uri?: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";

  const lowerUri = uri?.toLowerCase() ?? "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || lowerUri.endsWith(".json")) {
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(parsed, null, 2);
    } catch {
      return content;
    }
  }

  if (trimmed.startsWith("<") || lowerUri.endsWith(".xml")) {
    return formatQifXml(content);
  }

  return formatQifDsl(content);
}

function extractDiagLine(diag: unknown, lines: string[]): number {
  const d = diag as {
    range?: { start?: { line?: number } };
    line?: number;
  };
  const rawLine =
    typeof d?.range?.start?.line === "number"
      ? d.range.start.line
      : typeof d?.line === "number"
        ? Math.max(0, d.line - 1)
        : 0;
  return Math.max(0, Math.min(lines.length - 1, rawLine));
}

function buildLineInsertEdit(lineIdx: number, lineText: string, insertion: string, isXml: boolean): LspTextEdit | null {
  if (isXml) {
    const selfCloseIdx = lineText.indexOf("/>");
    const closeIdx = selfCloseIdx !== -1 ? selfCloseIdx : lineText.indexOf(">");
    if (closeIdx !== -1) {
      return {
        range: {
          start: { line: lineIdx, character: closeIdx },
          end: { line: lineIdx, character: closeIdx },
        },
        newText: insertion,
      };
    }
  }
  const { code } = splitQifDslComment(lineText);
  const insertCol = code.trimEnd().length;
  return {
    range: {
      start: { line: lineIdx, character: insertCol },
      end: { line: lineIdx, character: insertCol },
    },
    newText: insertion,
  };
}

/**
 * Provides QuickFix code actions for QIF diagnostics:
 * - `M8101`: insert missing `qpId="..."` or declare unresolved feature/datum/device/characteristic
 * - `M8105` / `M8106`: bump probing points to at least `points=6` (or fix composite lower-tier tolerance)
 * - `M8103` / `M8104` / `M8110` / missing datum or material modifier quickfixes
 */
export function getQifCodeActions(
  content: string,
  diagnostics: Array<{
    code?: string | number | undefined;
    message?: string | undefined;
    range?: { start?: { line?: number } } | undefined;
    line?: number | undefined;
  }>,
  uriOrRange: string | LspRange = "file:///document.qif",
  maybeUri?: string,
): LspCodeAction[] {
  const uri = typeof uriOrRange === "string" ? uriOrRange : (maybeUri ?? "file:///document.qif");
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const isXml = content.trimStart().startsWith("<");
  const actions: LspCodeAction[] = [];
  const seenTitles = new Set<string>();

  const pushAction = (action: LspCodeAction) => {
    if (seenTitles.has(action.title)) return;
    seenTitles.add(action.title);
    actions.push(action);
  };

  let qpIdSeq = 1;
  for (const diag of diagnostics ?? []) {
    const code = String(diag?.code ?? "");
    const message = String(diag?.message ?? "");
    const lineIdx = extractDiagLine(diag, lines);
    const lineText = lines[lineIdx] ?? "";

    // M8101: Missing QPId / unresolved QIF reference
    if (code === "M8101") {
      if (!/\bqpId\s*=/.test(lineText)) {
        const suffix = String(qpIdSeq++).padStart(12, "0");
        const generatedQpId = `00000000-0000-4000-8000-${suffix}`;
        const edit = buildLineInsertEdit(lineIdx, lineText, ` qpId="${generatedQpId}"`, isXml);
        if (edit) {
          pushAction({
            title: `Insert missing qpId="${generatedQpId}"`,
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: { changes: { [uri]: [edit] } },
          });
        }
      }

      const refMatch = /Unresolved\s+(featureId|datum|deviceId|characteristicId)\s+reference\s+'([^']+)'/i.exec(
        message,
      );
      if (refMatch) {
        const refKind = refMatch[1]!.toLowerCase();
        const refId = refMatch[2]!;
        const lastLineIdx = Math.max(0, lines.length - 1);
        const lastLineLen = (lines[lastLineIdx] ?? "").length;
        const prefix = content.endsWith("\n") || content.length === 0 ? "" : "\n";
        let stubLine = "";
        if (refKind === "featureid") {
          stubLine = isXml
            ? `<CylinderFeatureNominal id="${refId}" qpId="qpid-${refId}" name="${refId}" probingPoints="6"/>\n`
            : `FEATURE ${refId} Cylinder "${refId}" points=6\n`;
        } else if (refKind === "datum") {
          stubLine = isXml ? `<DatumDefinition id="D_${refId}" label="${refId}"/>\n` : `DATUM ${refId} id=D_${refId}\n`;
        } else if (refKind === "deviceid") {
          stubLine = isXml
            ? `<MeasurementDevice id="${refId}" name="${refId}" deviceType="CMM" calibrationUncertainty="0.001"/>\n`
            : `DEVICE ${refId} CMM "${refId}" uncertainty=0.001\n`;
        } else if (refKind === "characteristicid") {
          stubLine = isXml
            ? `<PositionCharacteristicNominal id="${refId}" qpId="qpid-${refId}" name="${refId}" toleranceZone="0.05"/>\n`
            : `CHARACTERISTIC ${refId} Position "${refId}" zone=0.05\n`;
        }
        if (stubLine && !isXml) {
          pushAction({
            title: `Declare missing ${refKind} '${refId}'`,
            kind: "quickfix",
            diagnostics: [diag],
            edit: {
              changes: {
                [uri]: [
                  {
                    range: {
                      start: { line: lastLineIdx, character: lastLineLen },
                      end: { line: lastLineIdx, character: lastLineLen },
                    },
                    newText: `${prefix}${stubLine.trimEnd()}`,
                  },
                ],
              },
            },
          });
        }
      }
    }

    // M8105 / M8106: Insufficient probing points -> bump points=6
    const isProbingPointsDiag =
      code === "M8106" || (code === "M8105" && (/point|probing/i.test(message) || !/composite/i.test(message)));
    if (isProbingPointsDiag) {
      const reqMatch = /minimum required '(\d+)'/i.exec(message);
      const requiredMin = reqMatch ? Number(reqMatch[1]) : 6;
      const targetPoints = Math.max(6, Number.isFinite(requiredMin) ? requiredMin : 6);

      const dslPtsMatch = /\b(points|probingPoints)\s*=\s*(\d+)/i.exec(lineText);
      const xmlAttrMatch = /\b(points|probingPoints|probingPointCount)\s*=\s*"(\d+)"/i.exec(lineText);
      const xmlElemMatch = /<(ProbingPoints|MinPoints|NumberOfPoints|PointCount)>(\s*\d+\s*)<\/\1>/i.exec(lineText);

      let edit: LspTextEdit | null = null;
      if (isXml && xmlAttrMatch) {
        const valStart = xmlAttrMatch.index + xmlAttrMatch[0].indexOf(`"${xmlAttrMatch[2]}`) + 1;
        const valEnd = valStart + xmlAttrMatch[2]!.length;
        edit = {
          range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
          newText: String(targetPoints),
        };
      } else if (isXml && xmlElemMatch) {
        const innerStart = xmlElemMatch.index + xmlElemMatch[0].indexOf(">") + 1;
        const innerEnd = innerStart + xmlElemMatch[2]!.length;
        edit = {
          range: { start: { line: lineIdx, character: innerStart }, end: { line: lineIdx, character: innerEnd } },
          newText: String(targetPoints),
        };
      } else if (dslPtsMatch) {
        const valStart = dslPtsMatch.index + dslPtsMatch[0].indexOf("=") + 1;
        const valEnd = dslPtsMatch.index + dslPtsMatch[0].length;
        edit = {
          range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
          newText: String(targetPoints),
        };
      } else {
        edit = buildLineInsertEdit(
          lineIdx,
          lineText,
          isXml ? ` probingPoints="${targetPoints}"` : ` points=${targetPoints}`,
          isXml,
        );
      }

      if (edit) {
        pushAction({
          title: `Set probing points to points=${targetPoints}`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: { changes: { [uri]: [edit] } },
        });
      }
    }

    // M8105 composite lower-tier tolerance mismatch
    if (code === "M8105" && /composite/i.test(message)) {
      const upperMatch = /upper-tier tolerance '([\d.]+)'/i.exec(message);
      const upperVal = upperMatch ? Number(upperMatch[1]) : 0.05;
      const fixedLower = Number((upperVal * 0.5).toFixed(4));
      const compMatch = /\b(compositeZone|lowerZone)\s*=\s*([\d.]+)/i.exec(lineText);
      if (compMatch) {
        const valStart = compMatch.index + compMatch[0].indexOf("=") + 1;
        const valEnd = compMatch.index + compMatch[0].length;
        pushAction({
          title: `Reduce composite lower-tier tolerance to ${fixedLower}`,
          kind: "quickfix",
          diagnostics: [diag],
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
                  newText: String(fixedLower),
                },
              ],
            },
          },
        });
      }
    }

    // M8104: Invalid material condition modifier -> switch to RFS
    if (code === "M8104") {
      const dslMat = /\b(material|materialCondition)\s*=\s*(MMC|LMC)\b/i.exec(lineText);
      const xmlMat = /\b(materialCondition|materialModifier)\s*=\s*"(MMC|LMC)"/i.exec(lineText);
      if (xmlMat) {
        const valStart = xmlMat.index + xmlMat[0].indexOf(`"${xmlMat[2]}`) + 1;
        const valEnd = valStart + xmlMat[2]!.length;
        pushAction({
          title: "Change material modifier to RFS",
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
                  newText: "RFS",
                },
              ],
            },
          },
        });
      } else if (dslMat) {
        const valStart = dslMat.index + dslMat[0].indexOf("=") + 1;
        const valEnd = dslMat.index + dslMat[0].length;
        pushAction({
          title: "Change material modifier to RFS",
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
                  newText: "RFS",
                },
              ],
            },
          },
        });
      }
    }

    // M8110 or missing material modifier -> add/set material=MMC
    if (
      code === "M8110" ||
      (/material/i.test(message) && /missing|without|modifier/i.test(message) && code !== "M8104")
    ) {
      const dslMat = /\b(material|materialCondition)\s*=\s*(\S+)/i.exec(lineText);
      const xmlMat = /\b(materialCondition|materialModifier)\s*=\s*"([^"]*)"/i.exec(lineText);
      let edit: LspTextEdit | null = null;
      if (isXml && xmlMat) {
        const valStart = xmlMat.index + xmlMat[0].indexOf(`"${xmlMat[2]}`) + 1;
        const valEnd = valStart + xmlMat[2]!.length;
        edit = {
          range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
          newText: "MMC",
        };
      } else if (dslMat) {
        const valStart = dslMat.index + dslMat[0].indexOf("=") + 1;
        const valEnd = dslMat.index + dslMat[0].length;
        edit = {
          range: { start: { line: lineIdx, character: valStart }, end: { line: lineIdx, character: valEnd } },
          newText: "MMC",
        };
      } else {
        edit = buildLineInsertEdit(lineIdx, lineText, isXml ? ' materialCondition="MMC"' : " material=MMC", isXml);
      }
      if (edit) {
        pushAction({
          title: "Add Maximum Material Condition modifier (material=MMC)",
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: { changes: { [uri]: [edit] } },
        });
      }
    }

    // M8103: Duplicate datum precedence -> deduplicate datums=[...]
    if (code === "M8103") {
      const dslDatums = /\b(datums|datumReferences)\s*=\s*\[([^\]]*)\]/i.exec(lineText);
      if (dslDatums) {
        const items = dslDatums[2]!
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const deduped = Array.from(new Set(items)).join(",");
        const bracketStart = dslDatums.index + dslDatums[0].indexOf("[") + 1;
        const bracketEnd = bracketStart + dslDatums[2]!.length;
        pushAction({
          title: `Deduplicate datum references [${deduped}]`,
          kind: "quickfix",
          diagnostics: [diag],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: { line: lineIdx, character: bracketStart },
                    end: { line: lineIdx, character: bracketEnd },
                  },
                  newText: deduped,
                },
              ],
            },
          },
        });
      }
    }

    // Missing datum modifier / missing datum reference frame
    if (/missing.*datum|without.*datum|datum reference/i.test(message) && code !== "M8103") {
      if (!/\b(datums|datumReferences)\s*=/.test(lineText)) {
        const edit = buildLineInsertEdit(lineIdx, lineText, isXml ? ' datumReferences="A"' : " datums=[A]", isXml);
        if (edit) {
          pushAction({
            title: "Insert datum reference frame datums=[A]",
            kind: "quickfix",
            diagnostics: [diag],
            edit: { changes: { [uri]: [edit] } },
          });
        }
      }
    }
  }

  return actions;
}

const QIF_TOKEN_TYPES = new Map<string, number>([
  ["keyword", 0],
  ["type", 1],
  ["class", 2],
  ["variable", 3],
  ["parameter", 4],
  ["function", 5],
  ["string", 6],
  ["number", 7],
  ["operator", 8],
  ["comment", 9],
  ["namespace", 10],
  ["enumMember", 11],
]);

const QIF_DSL_KEYWORDS = new Set([
  "QIF",
  "DOCUMENT",
  "HEADER",
  "DATUM",
  "FEATURE",
  "CHARACTERISTIC",
  "CHAR",
  "DEVICE",
  "RULE",
  "RULES",
  "STEP",
  "PLANSTEP",
  "ACTUAL",
]);

const QIF_TYPE_NAMES = new Set([
  "Plane",
  "Cylinder",
  "Sphere",
  "Cone",
  "Circle",
  "Slot",
  "Point",
  "Flatness",
  "Straightness",
  "Circularity",
  "Cylindricity",
  "ProfileOfSurface",
  "ProfileOfLine",
  "Perpendicularity",
  "Parallelism",
  "Angularity",
  "Position",
  "CircularRunout",
  "TotalRunout",
  "DimensionalSize",
  "DimensionalDistance",
  "CMM",
  "LaserScanner",
  "OpticalGauge",
  "Caliper",
]);

const QIF_ENUM_MEMBERS = new Set(["MMC", "LMC", "RFS", "PASS", "FAIL", "REWORK", "true", "false"]);

/**
 * Computes LSP delta-encoded semantic tokens (`[deltaLine, deltaChar, length, tokenType, tokenModifiers]`)
 * for QIF DSL, QIF 3.0 XML, and QIF JSON documents.
 */
export function computeQifSemanticTokensData(content: string): number[] {
  const rawTokens: Array<{ line: number; char: number; length: number; typeIndex: number; modifier: number }> = [];
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const seen = new Set<string>();

  const pushToken = (line: number, char: number, length: number, typeName: string, modifier = 0) => {
    if (length <= 0 || line < 0 || char < 0) return;
    const typeIndex = QIF_TOKEN_TYPES.get(typeName);
    if (typeIndex === undefined) return;
    const key = `${line}:${char}`;
    if (seen.has(key)) return;
    seen.add(key);
    rawTokens.push({ line, char, length, typeIndex, modifier });
  };

  const trimmed = content.trimStart();
  const isXml = trimmed.startsWith("<");
  const isJson = trimmed.startsWith("{") || trimmed.startsWith("[");

  if (isXml) {
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx]!;
      // Comments <!-- ... -->
      let pos = 0;
      const commentRe = /<!--[\s\S]*?-->/g;
      let cm: RegExpExecArray | null;
      while ((cm = commentRe.exec(line)) !== null) {
        pushToken(lineIdx, cm.index, cm[0].length, "comment");
      }
      // Tags & attributes
      const tagRe = /<\/?([A-Za-z_][A-Za-z0-9_:-]*)|([A-Za-z_][A-Za-z0-9_:-]*)\s*=\s*("[^"]*"|'[^']*')/g;
      let tm: RegExpExecArray | null;
      while ((tm = tagRe.exec(line)) !== null) {
        if (tm[1]) {
          const offset = tm.index + (line[tm.index + 1] === "/" ? 2 : 1);
          pushToken(lineIdx, offset, tm[1].length, "keyword");
        } else if (tm[2] && tm[3]) {
          pushToken(lineIdx, tm.index, tm[2].length, "parameter");
          const valStart = tm.index + tm[0].indexOf(tm[3]);
          const inner = tm[3].slice(1, -1);
          if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(inner)) {
            pushToken(lineIdx, valStart, tm[3].length, "number");
          } else if (QIF_ENUM_MEMBERS.has(inner)) {
            pushToken(lineIdx, valStart, tm[3].length, "enumMember");
          } else {
            pushToken(lineIdx, valStart, tm[3].length, "string");
          }
        }
        pos = tm.index + tm[0].length;
      }
      void pos;
    }
  } else if (isJson) {
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx]!;
      const jsonRe =
        /("(?:[^"\\]|\\.)*")\s*(:)|("(?:[^"\\]|\\.)*")|\b(true|false|null)\b|([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
      let jm: RegExpExecArray | null;
      while ((jm = jsonRe.exec(line)) !== null) {
        if (jm[1]) {
          pushToken(lineIdx, jm.index, jm[1].length, "parameter");
        } else if (jm[3]) {
          const inner = jm[3].slice(1, -1);
          const tokType = QIF_TYPE_NAMES.has(inner) ? "type" : QIF_ENUM_MEMBERS.has(inner) ? "enumMember" : "string";
          pushToken(lineIdx, jm.index, jm[3].length, tokType);
        } else if (jm[4]) {
          pushToken(lineIdx, jm.index, jm[4].length, "enumMember");
        } else if (jm[5]) {
          pushToken(lineIdx, jm.index, jm[5].length, "number");
        }
      }
    }
  } else {
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx]!;
      const trimmedLine = line.trimStart();
      if (trimmedLine.startsWith("#") || trimmedLine.startsWith("//")) {
        pushToken(lineIdx, line.length - trimmedLine.length, trimmedLine.length, "comment");
        continue;
      }
      const { code, comment } = splitQifDslComment(line);
      if (comment) {
        const cIdx = line.indexOf(comment);
        if (cIdx >= 0) pushToken(lineIdx, cIdx, comment.length, "comment");
      }

      const dslRe =
        /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b([a-zA-Z_][a-zA-Z0-9_]*)(=)|([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_-]*)\b/g;
      let m: RegExpExecArray | null;
      while ((m = dslRe.exec(code)) !== null) {
        if (m[1]) {
          pushToken(lineIdx, m.index, m[1].length, "string");
        } else if (m[2] && m[3]) {
          pushToken(lineIdx, m.index, m[2].length, "parameter");
          pushToken(lineIdx, m.index + m[2].length, 1, "operator");
        } else if (m[4]) {
          pushToken(lineIdx, m.index, m[4].length, "number");
        } else if (m[5]) {
          const word = m[5];
          const upper = word.toUpperCase();
          if (QIF_DSL_KEYWORDS.has(upper)) {
            pushToken(lineIdx, m.index, word.length, "keyword", 1);
          } else if (QIF_TYPE_NAMES.has(word)) {
            pushToken(lineIdx, m.index, word.length, "type");
          } else if (QIF_ENUM_MEMBERS.has(word)) {
            pushToken(lineIdx, m.index, word.length, "enumMember");
          } else {
            pushToken(lineIdx, m.index, word.length, "variable");
          }
        }
      }
    }
  }

  rawTokens.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.char - b.char));
  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;
  let lastLine = -1;
  let lastEndChar = -1;

  for (const tok of rawTokens) {
    if (tok.line > lastLine || tok.char >= lastEndChar) {
      lastLine = tok.line;
      lastEndChar = tok.char + tok.length;
      const deltaLine = tok.line - prevLine;
      const deltaChar = deltaLine === 0 ? tok.char - prevChar : tok.char;
      data.push(deltaLine, deltaChar, tok.length, tok.typeIndex, tok.modifier);
      prevLine = tok.line;
      prevChar = tok.char;
    }
  }

  return data;
}

function posInRange(pos: LspPosition, range?: LspRange): boolean {
  if (!range) return true;
  if (pos.line < range.start.line || pos.line > range.end.line) return false;
  if (pos.line === range.start.line && pos.character < range.start.character) return false;
  if (pos.line === range.end.line && pos.character > range.end.character) return false;
  return true;
}

/**
 * Generates inline inlay hints for QIF characteristics (GD&T tolerance zone & FCF)
 * and measurement actuals (evaluated `PASS`/`FAIL` compliance and effective tolerance zone).
 */
export function getQifInlayHints(content: string, range?: LspRange, _uri?: string): LspInlayHint[] {
  let doc: QifDocument;
  try {
    doc = parseQif(content);
  } catch {
    return [];
  }

  const featureById = new Map<string, (typeof doc.features)[number]>();
  for (const f of doc.features) {
    featureById.set(f.id, f);
    if (f.qpId) featureById.set(f.qpId, f);
  }

  const charById = new Map<string, QifCharacteristic>();
  for (const c of doc.characteristics) {
    charById.set(c.id, c);
    if (c.qpId) charById.set(c.qpId, c);
  }

  const hints: LspInlayHint[] = [];

  for (const c of doc.characteristics) {
    const pos = toLspRange(c.range).end;
    if (!posInRange(pos, range)) continue;
    const fcf = formatFeatureControlFrame(c);
    const diam = c.isDiametrical ? "⌀" : "";
    hints.push({
      position: pos,
      label: `  /* zone=${diam}${c.toleranceZone} ${fcf} */`,
      kind: 1,
      paddingLeft: true,
    });
  }

  for (const act of doc.actuals) {
    const pos = toLspRange(act.range).end;
    if (!posInRange(pos, range)) continue;
    const char = charById.get(act.characteristicId);
    if (char) {
      const firstFid = char.featureIds[0];
      const primaryFeature = firstFid !== undefined ? featureById.get(firstFid) : undefined;
      const evalRes = evaluateActualCompliance(char, primaryFeature, act);
      const verdict = evalRes.isWithinSpec ? "PASS" : "FAIL";
      const bonusPart = evalRes.bonusTolerance > 0 ? ` (+${evalRes.bonusTolerance} bonus)` : "";
      const zoneRange =
        char.nominalValue !== undefined
          ? `[${evalRes.lowerLimit}..${evalRes.upperLimit}]`
          : `zone=${evalRes.effectiveTolerance}`;
      hints.push({
        position: pos,
        label: `  /* ${verdict}: val=${act.measuredValue} ${zoneRange}${bonusPart} */`,
        kind: 1,
        paddingLeft: true,
      });
    } else {
      hints.push({
        position: pos,
        label: `  /* ${act.status}: val=${act.measuredValue} */`,
        kind: 1,
        paddingLeft: true,
      });
    }
  }

  return hints;
}
