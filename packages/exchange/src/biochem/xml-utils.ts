// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ParsedXmlElement {
  tagName: string;
  attrs: Record<string, string>;
  body: string;
  selfClosing: boolean;
  start: number;
  end: number;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

export function stripXmlComments(xml: string): string {
  let out = xml;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, "");
  } while (out !== prev);
  return out;
}

export function parseXmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrText)) !== null) {
    const key = match[1];
    const val = match[2] ?? match[3] ?? "";
    if (key) {
      attrs[key] = unescapeXml(val);
    }
  }
  return attrs;
}

function findTagCloseIndex(xml: string, startIdx: number): number {
  let quote: string | null = null;
  for (let i = startIdx; i < xml.length; i++) {
    const ch = xml[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Extract top-level elements matching `localTagName` (with optional namespace prefix)
 * using a quote-aware, depth-tracking scanner.
 */
export function extractXmlElements(xml: string, localTagName: string): ParsedXmlElement[] {
  const cleaned = stripXmlComments(xml);
  const results: ParsedXmlElement[] = [];
  const escapedTag = localTagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tagTokenRegex = new RegExp(`<(/?)(?:[A-Za-z_][\\w.-]*:)?(${escapedTag})(?=[\\s/>])`, "g");

  let searchFrom = 0;
  while (searchFrom < cleaned.length) {
    tagTokenRegex.lastIndex = searchFrom;
    const openMatch = tagTokenRegex.exec(cleaned);
    if (!openMatch) break;

    if (openMatch[1] === "/") {
      searchFrom = openMatch.index + openMatch[0].length;
      continue;
    }

    const openStart = openMatch.index;
    const matchedTag = openMatch[2] ?? localTagName;
    const openCloseIdx = findTagCloseIndex(cleaned, openStart + openMatch[0].length);
    if (openCloseIdx === -1) break;

    const rawTagHeader = cleaned.slice(openStart + openMatch[0].length, openCloseIdx);
    const selfClosing = rawTagHeader.trimEnd().endsWith("/");
    const attrSlice = selfClosing ? rawTagHeader.replace(/\/\s*$/, "") : rawTagHeader;
    const attrs = parseXmlAttrs(attrSlice);

    if (selfClosing) {
      results.push({
        tagName: matchedTag,
        attrs,
        body: "",
        selfClosing: true,
        start: openStart,
        end: openCloseIdx + 1,
      });
      searchFrom = openCloseIdx + 1;
      continue;
    }

    let depth = 1;
    let bodyEnd = -1;
    let nextSearchFrom = openCloseIdx + 1;
    tagTokenRegex.lastIndex = openCloseIdx + 1;

    while (depth > 0) {
      const innerMatch = tagTokenRegex.exec(cleaned);
      if (!innerMatch) break;

      const innerCloseIdx = findTagCloseIndex(cleaned, innerMatch.index + innerMatch[0].length);
      if (innerCloseIdx === -1) break;

      if (innerMatch[1] === "/") {
        depth--;
        if (depth === 0) {
          bodyEnd = innerMatch.index;
          nextSearchFrom = innerCloseIdx + 1;
        }
      } else {
        const innerHeader = cleaned.slice(innerMatch.index + innerMatch[0].length, innerCloseIdx);
        if (!innerHeader.trimEnd().endsWith("/")) {
          depth++;
        }
      }
      tagTokenRegex.lastIndex = innerCloseIdx + 1;
    }

    if (bodyEnd === -1) {
      // Unclosed tag fallback
      break;
    }

    const body = cleaned.slice(openCloseIdx + 1, bodyEnd);
    results.push({
      tagName: matchedTag,
      attrs,
      body,
      selfClosing: false,
      start: openStart,
      end: nextSearchFrom,
    });
    searchFrom = nextSearchFrom;
  }

  return results;
}

export function stripXmlElements(xml: string, localTagNames: readonly string[]): string {
  let result = stripXmlComments(xml);
  for (const tagName of localTagNames) {
    const els = extractXmlElements(result, tagName);
    if (els.length === 0) continue;
    let out = "";
    let cursor = 0;
    for (const el of els) {
      out += result.slice(cursor, el.start);
      cursor = el.end;
    }
    out += result.slice(cursor);
    result = out;
  }
  return result;
}

export function extractFirstElementText(xml: string, localTagName: string): string | undefined {
  const els = extractXmlElements(xml, localTagName);
  const first = els[0];
  if (!first) return undefined;
  return unescapeXml(first.body.trim());
}
