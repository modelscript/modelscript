// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseCidocCrmSource,
  parseEdtfInterval,
  type CidocCrmDocument,
  type CidocEntityDecl,
  type CidocTimespanDecl,
  type SourceSpan,
} from "./ast.js";
import {
  CRM_CLASSES,
  CRM_PROPERTIES,
  lookupCrmClass,
  lookupCrmProperty,
  type CrmClassSpec,
  type CrmPropertySpec,
} from "./registry.js";

export interface CidocCrmLspPosition {
  line: number;
  character: number;
}

export interface CidocCrmLspRange {
  start: CidocCrmLspPosition;
  end: CidocCrmLspPosition;
}

export interface CidocCrmLspLocation {
  uri: string;
  range: CidocCrmLspRange;
}

export enum CidocCrmLspSymbolKind {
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

export interface CidocCrmLspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: CidocCrmLspSymbolKind;
  range: CidocCrmLspRange;
  selectionRange: CidocCrmLspRange;
  children?: CidocCrmLspDocumentSymbol[] | undefined;
}

export interface CidocCrmLspHover {
  contents: {
    kind: "markdown";
    value: string;
  };
  range?: CidocCrmLspRange | undefined;
}

export interface CidocCrmLspCompletionItem {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToPosition(lineStarts: readonly number[], textLength: number, offset: number): CidocCrmLspPosition {
  const clamped = Math.max(0, Math.min(offset, textLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return { line, character: clamped - (lineStarts[line] ?? 0) };
}

function positionToOffset(lineStarts: readonly number[], text: string, position: CidocCrmLspPosition): number {
  if (lineStarts.length === 0) return 0;
  const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));
  const lineStart = lineStarts[line] ?? 0;
  const nextLineStart = line + 1 < lineStarts.length ? (lineStarts[line + 1] ?? text.length) : text.length;
  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  return Math.max(lineStart, Math.min(lineStart + Math.max(0, position.character), lineEnd));
}

function spanToRange(lineStarts: readonly number[], textLength: number, span: SourceSpan): CidocCrmLspRange {
  return {
    start: offsetToPosition(lineStarts, textLength, span.startOffset),
    end: offsetToPosition(lineStarts, textLength, Math.max(span.startOffset, span.endOffset)),
  };
}

function extractTokenAtOffset(text: string, offset: number): string {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const isWord = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_.:-]/.test(ch);
  let s = clamped;
  while (s > 0 && isWord(text[s - 1])) s--;
  let e = clamped;
  while (e < text.length && isWord(text[e])) e++;
  return text.slice(s, e);
}

/**
 * Extracts LSP DocumentSymbols for CIDOC-CRM prefixes, timespans, entities, and triples.
 */
export function getCidocCrmDocumentSymbols(text: string): CidocCrmLspDocumentSymbol[] {
  if (!text.trim()) return [];
  const doc = parseCidocCrmSource(text);
  const lineStarts = buildLineStarts(text);
  const symbols: CidocCrmLspDocumentSymbol[] = [];

  for (const p of doc.prefixes) {
    const r = spanToRange(lineStarts, text.length, p.span);
    symbols.push({
      name: `prefix ${p.prefix}`,
      detail: p.iri,
      kind: CidocCrmLspSymbolKind.Namespace,
      range: r,
      selectionRange: r,
    });
  }

  for (const ts of doc.timespans) {
    const range = spanToRange(lineStarts, text.length, ts.span);
    const sel = spanToRange(lineStarts, text.length, ts.idSpan);
    symbols.push({
      name: ts.id,
      detail: `timespan "${ts.edtf}"`,
      kind: CidocCrmLspSymbolKind.Constant,
      range,
      selectionRange: sel,
    });
  }

  for (const ent of doc.entities) {
    const range = spanToRange(lineStarts, text.length, ent.span);
    const sel = spanToRange(lineStarts, text.length, ent.idSpan);
    const children: CidocCrmLspDocumentSymbol[] = ent.properties.map((prop) => {
      const pr = spanToRange(lineStarts, text.length, {
        startOffset: prop.keySpan.startOffset,
        endOffset: prop.valueSpan.endOffset,
      });
      return {
        name: prop.key,
        detail: prop.value,
        kind: CidocCrmLspSymbolKind.Property,
        range: pr,
        selectionRange: spanToRange(lineStarts, text.length, prop.keySpan),
      };
    });

    symbols.push({
      name: ent.id,
      detail: `:${ent.className}${ent.label ? ` — "${ent.label}"` : ""}`,
      kind: CidocCrmLspSymbolKind.Class,
      range,
      selectionRange: sel,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  for (const tr of doc.triples) {
    const r = spanToRange(lineStarts, text.length, tr.span);
    symbols.push({
      name: `${tr.subject} ${tr.predicate} ${tr.object}`,
      detail: "CIDOC-CRM triple",
      kind: CidocCrmLspSymbolKind.Event,
      range: r,
      selectionRange: r,
    });
  }

  return symbols;
}

function formatClassHover(spec: CrmClassSpec): string {
  const nsLabel = spec.namespace === "lrmoo" ? "LRMoo" : "CIDOC-CRM (ISO 21127)";
  const lines = [
    `### ${nsLabel} Class \`${spec.id}\` — ${spec.label}`,
    spec.superclasses.length > 0
      ? `- **Superclasses:** ${spec.superclasses.map((s) => `\`${s}\``).join(", ")}`
      : "- **Root Class**",
  ];
  return lines.join("\n");
}

function formatPropertyHover(spec: CrmPropertySpec): string {
  const nsLabel = spec.namespace === "lrmoo" ? "LRMoo" : "CIDOC-CRM (ISO 21127)";
  const lines = [
    `### ${nsLabel} Property \`${spec.id}\` — *${spec.label}*`,
    `- **Domain:** \`${spec.domain}\``,
    `- **Range:** \`${spec.range}\``,
  ];
  if (spec.inverseId) lines.push(`- **Inverse:** \`${spec.inverseId}\``);
  if (spec.superproperties && spec.superproperties.length > 0) {
    lines.push(`- **Superproperties:** ${spec.superproperties.map((s) => `\`${s}\``).join(", ")}`);
  }
  return lines.join("\n");
}

function formatEntityHover(ent: CidocEntityDecl, doc: CidocCrmDocument): string {
  const lines: string[] = [`### Entity \`${ent.id}\` : \`${ent.className}\``];
  const clsSpec = lookupCrmClass(ent.className);
  if (clsSpec) lines.push(`- **Class Label:** ${clsSpec.label}`);
  if (ent.label) lines.push(`- **Label:** ${ent.label}`);
  if (ent.note) lines.push(`- **Note:** ${ent.note}`);
  if (ent.timespan) {
    const tsDecl = !ent.timespanIsLiteral ? doc.timespans.find((t) => t.id === ent.timespan) : undefined;
    const rawEdtf = tsDecl?.edtf ?? ent.timespan;
    const interval = parseEdtfInterval(rawEdtf);
    lines.push(
      `- **Time-Span:** \`${ent.timespan}\`${tsDecl ? ` (EDTF \`${tsDecl.edtf}\`)` : ""}${interval ? ` [${interval.startKey} .. ${interval.endKey}]` : ""}`,
    );
  }
  const outgoing = doc.triples.filter((t) => t.subject === ent.id);
  const incoming = doc.triples.filter((t) => t.objectKind === "ref" && t.object === ent.id);
  if (outgoing.length > 0 || incoming.length > 0) {
    lines.push("", "**Triples:**");
    for (const t of outgoing) lines.push(`- \`${t.predicate}\` -> \`${t.object}\``);
    for (const t of incoming) lines.push(`- \`${t.subject}\` \`${t.predicate}\` -> \`${ent.id}\``);
  }
  return lines.join("\n");
}

function formatTimespanHover(ts: CidocTimespanDecl): string {
  const interval = parseEdtfInterval(ts.edtf);
  const lines = [
    `### CIDOC-CRM Time-Span \`${ts.id}\``,
    `- **EDTF:** \`${ts.edtf}\``,
    interval
      ? `- **Normalized Key Range:** \`${interval.startKey} .. ${interval.endKey}\``
      : "- **Status:** Invalid EDTF expression",
  ];
  return lines.join("\n");
}

/**
 * Provides CIDOC-CRM / LRMoo hover documentation for classes, properties, entities, and timespans.
 */
export function getCidocCrmHover(text: string, position: CidocCrmLspPosition): CidocCrmLspHover | null {
  if (!text.trim()) return null;
  const doc = parseCidocCrmSource(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const token = extractTokenAtOffset(text, offset);

  if (token) {
    const cls = lookupCrmClass(token);
    if (cls) {
      return { contents: { kind: "markdown", value: formatClassHover(cls) } };
    }
    const prop = lookupCrmProperty(token);
    if (prop) {
      return { contents: { kind: "markdown", value: formatPropertyHover(prop) } };
    }
    const ent = doc.entities.find((e) => e.id === token);
    if (ent) {
      return {
        contents: { kind: "markdown", value: formatEntityHover(ent, doc) },
        range: spanToRange(lineStarts, text.length, ent.idSpan),
      };
    }
    const ts = doc.timespans.find((t) => t.id === token);
    if (ts) {
      return {
        contents: { kind: "markdown", value: formatTimespanHover(ts) },
        range: spanToRange(lineStarts, text.length, ts.idSpan),
      };
    }
    const pfx = doc.prefixes.find((p) => p.prefix === token);
    if (pfx) {
      return {
        contents: {
          kind: "markdown",
          value: `### Namespace Prefix \`${pfx.prefix}:\`\n\n**IRI:** \`${pfx.iri}\``,
        },
        range: spanToRange(lineStarts, text.length, pfx.span),
      };
    }
  }

  for (const ent of doc.entities) {
    if (offset >= ent.span.startOffset && offset <= ent.span.endOffset) {
      return {
        contents: { kind: "markdown", value: formatEntityHover(ent, doc) },
        range: spanToRange(lineStarts, text.length, ent.span),
      };
    }
  }

  return null;
}

/**
 * Provides completions for CIDOC-CRM / LRMoo classes, properties, DSL keywords,
 * and locally declared entities and timespans.
 */
export function getCidocCrmCompletions(text: string, _position: CidocCrmLspPosition): CidocCrmLspCompletionItem[] {
  const doc = text.trim() ? parseCidocCrmSource(text) : { prefixes: [], entities: [], timespans: [], triples: [] };
  const items: CidocCrmLspCompletionItem[] = [
    {
      label: "prefix",
      kind: 14,
      detail: "Declare ontology IRI prefix",
      insertText: "prefix crm: <http://www.cidoc-crm.org/cidoc-crm/>;",
    },
    {
      label: "entity",
      kind: 14,
      detail: "Declare typed CRM/LRMoo entity",
      insertText: 'entity id : E21_Person {\n  label: "";\n}',
    },
    {
      label: "timespan",
      kind: 14,
      detail: "Declare named EDTF time-span",
      insertText: 'timespan ts_1 edtf "1500/1520";',
    },
    {
      label: "triple",
      kind: 14,
      detail: "Declare CIDOC-CRM property assertion",
      insertText: "triple subject P14_carried_out_by object;",
    },
  ];

  for (const cls of CRM_CLASSES.values()) {
    items.push({
      label: cls.id,
      kind: 7,
      detail: `${cls.namespace.toUpperCase()} Class — ${cls.label}`,
      ...(cls.superclasses.length > 0 ? { documentation: `Superclasses: ${cls.superclasses.join(", ")}` } : {}),
      insertText: cls.id,
    });
  }

  for (const prop of CRM_PROPERTIES.values()) {
    items.push({
      label: prop.id,
      kind: 10,
      detail: `${prop.label} (${prop.domain} -> ${prop.range})`,
      insertText: prop.id,
    });
  }

  for (const ent of doc.entities) {
    items.push({
      label: ent.id,
      kind: 13,
      detail: `Entity : ${ent.className}${ent.label ? ` (${ent.label})` : ""}`,
      insertText: ent.id,
    });
  }

  for (const ts of doc.timespans) {
    items.push({
      label: ts.id,
      kind: 21,
      detail: `Time-Span ("${ts.edtf}")`,
      insertText: ts.id,
    });
  }

  return items;
}

/**
 * Resolves Go-to-Definition for CIDOC-CRM entity, timespan, and prefix identifiers.
 */
export function getCidocCrmDefinition(
  text: string,
  position: CidocCrmLspPosition,
  uri = "file:///provenance.crm",
): CidocCrmLspLocation | null {
  if (!text.trim()) return null;
  const doc = parseCidocCrmSource(text);
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, text, position);
  const token = extractTokenAtOffset(text, offset);
  if (!token) return null;

  const ent = doc.entities.find((e) => e.id === token);
  if (ent) {
    return { uri, range: spanToRange(lineStarts, text.length, ent.idSpan) };
  }

  const ts = doc.timespans.find((t) => t.id === token);
  if (ts) {
    return { uri, range: spanToRange(lineStarts, text.length, ts.idSpan) };
  }

  const pfx = doc.prefixes.find((p) => p.prefix === token);
  if (pfx) {
    return { uri, range: spanToRange(lineStarts, text.length, pfx.span) };
  }

  return null;
}
