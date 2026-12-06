// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectElementsByLocalName,
  extractElanStructure,
  getAttr,
  parseElanXml,
  type ElanElementNode,
} from "./ast.js";
import { lintElanModel } from "./lints.js";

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
  code: string | number;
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
  kind: number;
  detail: string;
  insertText?: string | undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): LspPosition {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lineStarts[mid] ?? 0) <= clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const line = Math.max(0, hi);
  const lineStart = lineStarts[line] ?? 0;
  return { line, character: Math.max(0, clamped - lineStart) };
}

function positionToOffset(lineStarts: number[], pos: LspPosition, textLength: number): number {
  const lineIdx = Math.max(0, Math.min(pos.line, lineStarts.length - 1));
  const lineStart = lineStarts[lineIdx] ?? 0;
  return Math.max(0, Math.min(textLength, lineStart + Math.max(0, pos.character)));
}

function spanToRange(lineStarts: number[], startOffset: number, endOffset: number): LspRange {
  return {
    start: offsetToPosition(lineStarts, startOffset),
    end: offsetToPosition(lineStarts, Math.max(startOffset, endOffset)),
  };
}

/**
 * Validates ELAN `.eaf` document source and returns LSP diagnostics.
 */
export function validateElan(text: string): LspDiagnostic[] {
  const lineStarts = buildLineStarts(text);
  const doc = parseElanXml(text);
  return lintElanModel(doc).map((d) => ({
    range: spanToRange(lineStarts, d.startOffset, d.endOffset),
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    rule: d.rule,
    source: "modelscript-elan",
    message: d.message,
  }));
}

/**
 * Returns hierarchical LSP document symbols for `<TIME_ORDER>` time slots and `<TIER>` annotations.
 */
export function getElanDocumentSymbols(text: string): LspDocumentSymbol[] {
  const lineStarts = buildLineStarts(text);
  const doc = parseElanXml(text);
  const { timeSlots, tiers } = extractElanStructure(doc);
  const symbols: LspDocumentSymbol[] = [];

  const timeOrderEls = collectElementsByLocalName(doc.roots, "TIME_ORDER");
  if (timeOrderEls.length > 0) {
    const toEl = timeOrderEls[0]!;
    const slotChildren: LspDocumentSymbol[] = [];
    for (const slot of timeSlots.values()) {
      const r = spanToRange(lineStarts, slot.element.startOffset, slot.element.endOffset);
      slotChildren.push({
        name: slot.id,
        detail: slot.timeValue !== undefined ? `${slot.timeValue} ms` : "unaligned",
        kind: LspSymbolKind.Number,
        range: r,
        selectionRange: spanToRange(lineStarts, slot.element.startOffset, slot.element.openTagEndOffset),
      });
    }
    symbols.push({
      name: "TIME_ORDER",
      detail: `${slotChildren.length} time slots`,
      kind: LspSymbolKind.Namespace,
      range: spanToRange(lineStarts, toEl.startOffset, toEl.endOffset),
      selectionRange: spanToRange(lineStarts, toEl.startOffset, toEl.openTagEndOffset),
      children: slotChildren,
    });
  }

  for (const tier of tiers) {
    const annChildren: LspDocumentSymbol[] = tier.annotations.map((ann) => {
      let detail = ann.value.slice(0, 48);
      if (ann.kind === "alignable" && ann.timeSlotRef1 && ann.timeSlotRef2) {
        const t1 = timeSlots.get(ann.timeSlotRef1)?.timeValue;
        const t2 = timeSlots.get(ann.timeSlotRef2)?.timeValue;
        const spanStr =
          t1 !== undefined && t2 !== undefined ? `[${t1}..${t2} ms]` : `[${ann.timeSlotRef1}..${ann.timeSlotRef2}]`;
        detail = detail ? `${spanStr} ${detail}` : spanStr;
      } else if (ann.kind === "ref" && ann.annotationRef) {
        detail = detail ? `-> ${ann.annotationRef}: ${detail}` : `-> ${ann.annotationRef}`;
      }
      return {
        name: ann.id || "(annotation)",
        detail,
        kind: LspSymbolKind.String,
        range: spanToRange(lineStarts, ann.element.startOffset, ann.element.endOffset),
        selectionRange: spanToRange(lineStarts, ann.element.startOffset, ann.element.openTagEndOffset),
      };
    });

    const tierDetails = [
      tier.linguisticTypeRef ? `type=${tier.linguisticTypeRef}` : undefined,
      tier.parentRef ? `parent=${tier.parentRef}` : undefined,
      `${annChildren.length} annotations`,
    ]
      .filter((x): x is string => Boolean(x))
      .join(", ");

    symbols.push({
      name: tier.id || "(tier)",
      detail: tierDetails,
      kind: LspSymbolKind.Class,
      range: spanToRange(lineStarts, tier.element.startOffset, tier.element.endOffset),
      selectionRange: spanToRange(lineStarts, tier.element.startOffset, tier.element.openTagEndOffset),
      children: annChildren,
    });
  }

  return symbols;
}

function findDeepestElementAt(elements: readonly ElanElementNode[], offset: number): ElanElementNode | undefined {
  for (const el of elements) {
    if (offset >= el.startOffset && offset <= el.endOffset) {
      const childElements = el.children.filter((c): c is ElanElementNode => c.kind === "element");
      const deeper = findDeepestElementAt(childElements, offset);
      return deeper ?? el;
    }
  }
  return undefined;
}

/**
 * Provides markdown hover documentation for ELAN elements, time slots, tiers, and annotations.
 */
export function getElanHover(text: string, position: LspPosition): LspHover | undefined {
  const lineStarts = buildLineStarts(text);
  const offset = positionToOffset(lineStarts, position, text.length);
  const doc = parseElanXml(text);
  const { timeSlots, tiers } = extractElanStructure(doc);

  const el = findDeepestElementAt(doc.roots, offset);
  if (!el) return undefined;

  const hoverAttr = el.attributes.find((a) => offset >= a.startOffset && offset <= a.endOffset);
  if (hoverAttr && (hoverAttr.name === "TIME_SLOT_REF1" || hoverAttr.name === "TIME_SLOT_REF2")) {
    const slot = timeSlots.get(hoverAttr.value.trim());
    const valStr =
      slot?.timeValue !== undefined ? `${slot.timeValue} ms (${(slot.timeValue / 1000).toFixed(3)} s)` : "undefined";
    return {
      contents: {
        kind: "markdown",
        value: `**ELAN Time Slot Reference \`${hoverAttr.value}\`**\n- **Attribute:** \`${hoverAttr.name}\`\n- **Time Value:** ${valStr}`,
      },
      range: spanToRange(lineStarts, hoverAttr.startOffset, hoverAttr.endOffset),
    };
  }

  if (el.localName === "TIME_SLOT") {
    const slotId = getAttr(el, "TIME_SLOT_ID")?.value ?? "(unknown)";
    const timeVal = getAttr(el, "TIME_VALUE")?.value;
    return {
      contents: {
        kind: "markdown",
        value: `**ELAN \`TIME_SLOT\` \`${slotId}\`**\n- **TIME_VALUE:** ${timeVal ? `${timeVal} ms` : "unaligned"}`,
      },
      range: spanToRange(lineStarts, el.startOffset, el.endOffset),
    };
  }

  if (el.localName === "TIER") {
    const tierId = getAttr(el, "TIER_ID")?.value ?? "(unnamed)";
    const tierInfo = tiers.find((t) => t.id === tierId);
    const lines = [`**ELAN \`TIER\` \`${tierId}\`**`];
    if (tierInfo?.linguisticTypeRef) lines.push(`- **LINGUISTIC_TYPE_REF:** \`${tierInfo.linguisticTypeRef}\``);
    if (tierInfo?.participant) lines.push(`- **PARTICIPANT:** ${tierInfo.participant}`);
    if (tierInfo?.parentRef) lines.push(`- **PARENT_REF:** \`${tierInfo.parentRef}\``);
    lines.push(`- **Annotations:** ${tierInfo?.annotations.length ?? 0}`);
    return {
      contents: { kind: "markdown", value: lines.join("\n") },
      range: spanToRange(lineStarts, el.startOffset, el.openTagEndOffset),
    };
  }

  if (
    el.localName === "ALIGNABLE_ANNOTATION" ||
    el.localName === "ANNOTATION_VALUE" ||
    el.localName === "REF_ANNOTATION"
  ) {
    const annId = getAttr(el, "ANNOTATION_ID")?.value;
    if (el.localName === "ALIGNABLE_ANNOTATION") {
      const ref1 = getAttr(el, "TIME_SLOT_REF1")?.value ?? "?";
      const ref2 = getAttr(el, "TIME_SLOT_REF2")?.value ?? "?";
      const t1 = timeSlots.get(ref1)?.timeValue;
      const t2 = timeSlots.get(ref2)?.timeValue;
      const interval =
        t1 !== undefined && t2 !== undefined ? `${t1} ms -> ${t2} ms (${t2 - t1} ms)` : `${ref1} -> ${ref2}`;
      return {
        contents: {
          kind: "markdown",
          value: `**ELAN Alignable Annotation \`${annId ?? ""}\`**\n- **Time Interval:** ${interval}`,
        },
        range: spanToRange(lineStarts, el.startOffset, el.endOffset),
      };
    }
    if (el.localName === "REF_ANNOTATION") {
      const ref = getAttr(el, "ANNOTATION_REF")?.value ?? "?";
      return {
        contents: {
          kind: "markdown",
          value: `**ELAN Reference Annotation \`${annId ?? ""}\`**\n- **ANNOTATION_REF:** \`${ref}\``,
        },
        range: spanToRange(lineStarts, el.startOffset, el.endOffset),
      };
    }
    return {
      contents: {
        kind: "markdown",
        value: "**ELAN `<ANNOTATION_VALUE>`**\nTextual content of an alignable or reference annotation.",
      },
      range: spanToRange(lineStarts, el.startOffset, el.endOffset),
    };
  }

  return {
    contents: {
      kind: "markdown",
      value: `**ELAN EAF Element \`<${el.tagName}>\`**`,
    },
    range: spanToRange(lineStarts, el.startOffset, el.openTagEndOffset),
  };
}

/**
 * Provides EAF XML element and context-aware ID completions for ELAN documents.
 */
export function getElanCompletions(text = "", _position?: LspPosition): LspCompletionItem[] {
  const items: LspCompletionItem[] = [
    {
      label: "TIME_SLOT",
      kind: 7,
      detail: "Time-order synchronization point",
      insertText: '<TIME_SLOT TIME_SLOT_ID="ts1" TIME_VALUE="0"/>',
    },
    {
      label: "TIER",
      kind: 5,
      detail: "ELAN annotation tier container",
      insertText: '<TIER LINGUISTIC_TYPE_REF="default-lt" TIER_ID="Tier1">\n</TIER>',
    },
    {
      label: "ALIGNABLE_ANNOTATION",
      kind: 12,
      detail: "Time-aligned annotation spanning two TIME_SLOTs",
      insertText:
        '<ANNOTATION>\n  <ALIGNABLE_ANNOTATION ANNOTATION_ID="a1" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts2">\n    <ANNOTATION_VALUE></ANNOTATION_VALUE>\n  </ALIGNABLE_ANNOTATION>\n</ANNOTATION>',
    },
    {
      label: "REF_ANNOTATION",
      kind: 12,
      detail: "Dependent annotation referencing a parent ANNOTATION_ID",
      insertText:
        '<ANNOTATION>\n  <REF_ANNOTATION ANNOTATION_ID="a2" ANNOTATION_REF="a1">\n    <ANNOTATION_VALUE></ANNOTATION_VALUE>\n  </REF_ANNOTATION>\n</ANNOTATION>',
    },
    {
      label: "ANNOTATION_VALUE",
      kind: 10,
      detail: "Annotation textual content element",
      insertText: "<ANNOTATION_VALUE></ANNOTATION_VALUE>",
    },
    {
      label: "LINGUISTIC_TYPE",
      kind: 14,
      detail: "Linguistic type declaration",
      insertText: '<LINGUISTIC_TYPE GRAPHIC_REFERENCES="false" LINGUISTIC_TYPE_ID="default-lt" TIME_ALIGNABLE="true"/>',
    },
  ];

  if (text.trim().length > 0) {
    const doc = parseElanXml(text);
    const { timeSlots, tiers } = extractElanStructure(doc);
    for (const slot of timeSlots.values()) {
      items.push({
        label: slot.id,
        kind: 13,
        detail: slot.timeValue !== undefined ? `TIME_SLOT (${slot.timeValue} ms)` : "TIME_SLOT",
      });
    }
    for (const tier of tiers) {
      if (tier.id) {
        items.push({
          label: tier.id,
          kind: 5,
          detail: "Declared ELAN TIER_ID",
        });
      }
    }
  }

  return items;
}
