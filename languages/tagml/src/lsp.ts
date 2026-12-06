// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for TAGML (`@modelscript/tagml`):
 * diagnostics, document symbols, hover documentation, and completions.
 */

import { lintTagmlModel } from "./lints.js";
import { parseTagml } from "./parser.js";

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
  rule: string;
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
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const TAGML_STANDARD_ELEMENTS: Array<{ tag: string; detail: string; doc: string; milestone?: boolean }> = [
  { tag: "text", detail: "Root text container", doc: "Primary TAGML document container (`[text+layer>...<text]`)." },
  { tag: "p", detail: "Paragraph", doc: "Prose paragraph block (`[p+base>...<p]`)." },
  { tag: "lg", detail: "Line group / stanza", doc: "Group of verse lines (`[lg+verse>...<lg]`)." },
  { tag: "l", detail: "Verse line", doc: "Individual metrical line (`[l+verse>...<l]`)." },
  { tag: "s", detail: "Sentence", doc: "Syntactic sentence span (`[s+syntax>...<s]`), may overlap verse lines." },
  { tag: "q", detail: "Quotation / speech", doc: "Quoted speech span (`[q+speech>...<q]`)." },
  { tag: "del", detail: "Deletion", doc: "Editorial deletion span (`[del+revision>...<del]`)." },
  { tag: "add", detail: "Addition", doc: "Editorial insertion span (`[add+revision>...<add]`)." },
  { tag: "note", detail: "Editorial note", doc: "Commentary or marginal note (`[note+commentary>...<note]`)." },
  {
    tag: "lb",
    detail: "Line break milestone",
    doc: "Empty line-break milestone (`[lb|]` or `[lb+layout|]`).",
    milestone: true,
  },
  { tag: "pb", detail: "Page break milestone", doc: 'Empty page-break milestone (`[pb n="1"|]`).', milestone: true },
];

const TAGML_STANDARD_LAYERS: Array<{ layer: string; detail: string; doc: string }> = [
  { layer: "base", detail: "Base transcription layer", doc: "Primary textual layer." },
  { layer: "doc", detail: "Document structure layer", doc: "Top-level document organization layer." },
  { layer: "verse", detail: "Metrical / verse layer", doc: "Poetic line and stanza hierarchy." },
  { layer: "syntax", detail: "Syntactic / grammatical layer", doc: "Clause and sentence hierarchy." },
  { layer: "speech", detail: "Direct speech layer", doc: "Dialog and quotation hierarchy." },
  {
    layer: "layout",
    detail: "Physical layout layer",
    doc: "Line breaks, page breaks, and physical layout milestones.",
  },
  { layer: "revision", detail: "Editorial revision layer", doc: "Scribal deletions, additions, and corrections." },
];

function offsetToPosition(content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function positionToOffset(content: string, position: LspPosition): number {
  const lines = content.split(/\r?\n/);
  let offset = 0;
  for (let i = 0; i < position.line && i < lines.length; i++) {
    offset += lines[i]!.length + 1;
  }
  const lineStr = lines[position.line] ?? "";
  return offset + Math.min(position.character, lineStr.length);
}

function rangeFromOffsets(content: string, startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(content, startOffset),
    end: offsetToPosition(content, Math.max(startOffset, endOffset)),
  };
}

function wordAtPosition(
  content: string,
  position: LspPosition,
): { word: string; prefixChar: string; range: LspRange } | null {
  const lines = content.split(/\r?\n/);
  const line = lines[position.line];
  if (line === undefined) return null;

  const isIdent = (ch: string): boolean => /[A-Za-z0-9_.:-]/.test(ch);
  let start = Math.min(position.character, line.length);
  while (start > 0 && isIdent(line[start - 1] ?? "")) start--;
  let end = Math.min(position.character, line.length);
  while (end < line.length && isIdent(line[end] ?? "")) end++;

  if (end <= start) return null;
  const prefixChar = start > 0 ? (line[start - 1] ?? "") : "";
  return {
    word: line.slice(start, end),
    prefixChar,
    range: {
      start: { line: position.line, character: start },
      end: { line: position.line, character: end },
    },
  };
}

/**
 * Validates a TAGML document and returns LSP diagnostics.
 */
export function validateTagml(content: string, _uri: string = "document.tagml"): LspDiagnostic[] {
  const doc = parseTagml(content);
  const diags = lintTagmlModel(doc);
  return diags.map((d) => ({
    range: rangeFromOffsets(content, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.id,
    rule: d.rule,
    source: "modelscript-tagml",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols grouped by TAGML layer and open/milestone tags.
 */
export function getTagmlDocumentSymbols(content: string, _uri: string = "document.tagml"): LspDocumentSymbol[] {
  const doc = parseTagml(content);
  const layerBuckets = new Map<string, LspDocumentSymbol[]>();

  for (const node of doc.nodes) {
    if (node.kind !== "open" && node.kind !== "milestone") continue;
    const layers = node.layers.length > 0 ? node.layers : ["default"];
    const rng = rangeFromOffsets(content, node.startOffset, node.endOffset);
    const idAttr = node.attributes.find((a) => a.rawName === "@id");
    const detailParts: string[] = [];
    if (node.kind === "milestone") detailParts.push("milestone");
    if (idAttr) detailParts.push(`@id="${idAttr.value}"`);
    const sym: LspDocumentSymbol = {
      name: node.kind === "milestone" ? `[${node.name}|]` : `[${node.name}>`,
      detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
      kind: node.kind === "milestone" ? LspSymbolKind.Event : LspSymbolKind.Struct,
      range: rng,
      selectionRange: rng,
    };

    for (const layer of layers) {
      let arr = layerBuckets.get(layer);
      if (!arr) {
        arr = [];
        layerBuckets.set(layer, arr);
      }
      arr.push(sym);
    }
  }

  const symbols: LspDocumentSymbol[] = [];
  for (const [layer, children] of layerBuckets.entries()) {
    const first = children[0]!;
    const last = children[children.length - 1]!;
    symbols.push({
      name: `+${layer}`,
      detail: `${children.length} markup tag(s)`,
      kind: LspSymbolKind.Namespace,
      range: { start: first.range.start, end: last.range.end },
      selectionRange: first.selectionRange,
      children,
    });
  }
  return symbols;
}

/**
 * Provides markdown hover documentation for TAGML tags, layer annotations, and `@id` identifiers.
 */
export function getTagmlHover(
  content: string,
  position: LspPosition,
  _uri: string = "document.tagml",
): LspHover | undefined {
  const hit = wordAtPosition(content, position);
  if (!hit) return undefined;

  const offset = positionToOffset(content, position);
  const doc = parseTagml(content);

  // Check if cursor is inside a parsed tag or milestone
  for (const node of doc.nodes) {
    if (offset >= node.startOffset && offset <= node.endOffset) {
      if (node.kind === "open" || node.kind === "milestone") {
        if (hit.prefixChar === "+" || hit.prefixChar === ",") {
          const layerInfo = TAGML_STANDARD_LAYERS.find((l) => l.layer === hit.word);
          return {
            range: hit.range,
            contents: {
              kind: "markdown",
              value: layerInfo
                ? `### TAGML Layer \`+${layerInfo.layer}\`\n${layerInfo.doc}`
                : `### TAGML Layer \`+${hit.word}\`\nMarkup annotation layer.`,
            },
          };
        }
        const layerText = node.layers.length > 0 ? `+${node.layers.join(",")}` : "+default";
        const attrText =
          node.attributes.length > 0 ? node.attributes.map((a) => `${a.rawName}="${a.value}"`).join(" ") : "none";
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `### TAGML ${node.kind === "milestone" ? "Milestone" : "Tag"} \`${node.name}${layerText}\`\n- **Layers**: \`${layerText}\`\n- **Attributes**: \`${attrText}\``,
          },
        };
      }
      if (node.kind === "close") {
        return {
          range: hit.range,
          contents: {
            kind: "markdown",
            value: `### TAGML Closing Tag \`<${node.name}${node.layers.length > 0 ? `+${node.layers.join(",")}` : ""}]\`\nCloses an open \`[${node.name}>\` span (overlapping hierarchies supported).`,
          },
        };
      }
    }
  }

  const stdEl = TAGML_STANDARD_ELEMENTS.find((e) => e.tag === hit.word);
  if (stdEl) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### TAGML Element \`${stdEl.tag}\`\n- **Role**: ${stdEl.detail}\n- ${stdEl.doc}`,
      },
    };
  }

  const stdLayer = TAGML_STANDARD_LAYERS.find((l) => l.layer === hit.word);
  if (stdLayer) {
    return {
      range: hit.range,
      contents: {
        kind: "markdown",
        value: `### TAGML Layer \`+${stdLayer.layer}\`\n${stdLayer.doc}`,
      },
    };
  }

  return undefined;
}

/**
 * Provides LSP completion items for TAGML tags, milestones, layers, and `@id` attributes.
 */
export function getTagmlCompletions(
  content: string,
  position: LspPosition,
  _uri: string = "document.tagml",
): LspCompletionItem[] {
  const hit = wordAtPosition(content, position);
  const prefix = hit ? hit.word.toLowerCase() : "";
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const beforeCursor = lineText.slice(0, position.character);

  const items: LspCompletionItem[] = [];
  const seen = new Set<string>();

  // If immediately after '+' inside a tag header, prioritize layer names
  if (/\+[A-Za-z0-9_.:-]*$/.test(beforeCursor)) {
    const doc = parseTagml(content);
    for (const node of doc.nodes) {
      if (node.kind === "open" || node.kind === "milestone" || node.kind === "close") {
        for (const layer of node.layers) {
          if (seen.has(layer) || (prefix && !layer.toLowerCase().startsWith(prefix))) continue;
          seen.add(layer);
          items.push({
            label: layer,
            kind: 9,
            detail: "Document layer",
          });
        }
      }
    }
    for (const l of TAGML_STANDARD_LAYERS) {
      if (seen.has(l.layer) || (prefix && !l.layer.toLowerCase().startsWith(prefix))) continue;
      seen.add(l.layer);
      items.push({
        label: l.layer,
        kind: 9,
        detail: l.detail,
        documentation: l.doc,
      });
    }
    return items;
  }

  for (const el of TAGML_STANDARD_ELEMENTS) {
    if (prefix && !el.tag.toLowerCase().startsWith(prefix)) continue;
    seen.add(el.tag);
    items.push({
      label: el.tag,
      kind: el.milestone ? 24 : 14,
      detail: el.detail,
      documentation: el.doc,
      insertText: el.milestone ? `${el.tag}|]` : `${el.tag}>`,
    });
  }

  // Include tags and layers used in the document
  const doc = parseTagml(content);
  for (const node of doc.nodes) {
    if (node.kind === "open" || node.kind === "milestone") {
      if (!seen.has(node.name) && (!prefix || node.name.toLowerCase().startsWith(prefix))) {
        seen.add(node.name);
        items.push({
          label: node.name,
          kind: 7,
          detail: "Document tag",
        });
      }
    }
  }

  if (!prefix || "@id".startsWith(prefix)) {
    items.push({
      label: "@id",
      kind: 5,
      detail: "Unique TAGML identifier attribute",
      insertText: '@id=""',
    });
  }

  return items;
}
