// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AttributeSpan, ElementSpan, Splice } from "./types.js";

export function encodeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

export function applySplices(source: string, splices: Splice[]): string {
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let out = source;
  for (const s of sorted) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}

/** Span-based attribute setter: updates existing attribute value or inserts new attribute without allocating AST nodes. */
export function setAttributeSpanSplice(
  source: string,
  element: ElementSpan,
  name: string,
  value: string,
  existingAttrSpan?: AttributeSpan | null,
): Splice {
  if (existingAttrSpan) {
    return { start: existingAttrSpan.valueStart, end: existingAttrSpan.valueEnd, text: encodeAttr(value) };
  }
  if (element.attributes && element.attributes.length > 0) {
    const attr = element.attributes.find((a) => a.name === name);
    if (attr) return { start: attr.valueStart, end: attr.valueEnd, text: encodeAttr(value) };
    const last = element.attributes[element.attributes.length - 1]!;
    const at = last.end;
    const sep = source.slice(last.start - 1, last.start).match(/\s/) ? source.slice(last.start - 1, last.start) : " ";
    return { start: at, end: at, text: `${sep}${name}="${encodeAttr(value)}"` };
  }

  const openEnd = element.openEnd ?? element.end;
  const openTagSlice = source.slice(element.start, openEnd);
  const nameMatch = /^<([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(openTagSlice);
  const tagLen = nameMatch ? nameMatch[0].length : 1;
  const at = element.start + tagLen;
  return { start: at, end: at, text: ` ${name}="${encodeAttr(value)}"` };
}

/** Removes an element span together with its leading indentation and trailing line break. */
export function removeElementSpanSplice(source: string, span: { start: number; end: number }): Splice {
  let start = span.start;
  while (start > 0 && (source[start - 1] === " " || source[start - 1] === "\t")) start--;
  let end = span.end;
  if (source[end] === "\r") end++;
  if (source[end] === "\r") end++;
  if (source[end] === "\n") end++;
  return { start, end, text: "" };
}
