// SPDX-License-Identifier: AGPL-3.0-or-later

import { CompletionItem, CompletionItemKind, InsertTextFormat, Position, Range } from "vscode-languageserver";
import type { LanguagePlugin } from "../registry/LanguageRegistry.js";

const XML_EXTENSION_RE =
  /\.(xml|reqif|reqifz|pscx|pslx|pswx|psmx|ssd|ssv|ssm|ssp|arxml|urdf|sdf|xacro|sbml|cellml|sedml|oscal\.xml|plcopen|xodr|xosc|qif|sbol|3mf|feb|mdxml|xmi|owx|rdf|aml|lps|lpsx|slx|osim|net)($|\?|#)/i;

const REQIF_CHILDREN_BY_PARENT: Record<string, readonly string[]> = {
  "REQ-IF": ["THE-HEADER", "CORE-CONTENT", "TOOL-EXTENSIONS"],
  "THE-HEADER": ["REQ-IF-HEADER"],
  "REQ-IF-HEADER": [
    "COMMENT",
    "CREATION-TIME",
    "REPOSITORY-ID",
    "REQ-IF-TOOL-ID",
    "REQ-IF-VERSION",
    "SOURCE-TOOL-ID",
    "TITLE",
  ],
  "CORE-CONTENT": ["REQ-IF-CONTENT"],
  "REQ-IF-CONTENT": [
    "DATATYPES",
    "SPEC-TYPES",
    "SPEC-OBJECTS",
    "SPEC-RELATIONS",
    "SPECIFICATIONS",
    "SPEC-RELATION-GROUPS",
  ],
  DATATYPES: [
    "DATATYPE-DEFINITION-STRING",
    "DATATYPE-DEFINITION-INTEGER",
    "DATATYPE-DEFINITION-REAL",
    "DATATYPE-DEFINITION-BOOLEAN",
    "DATATYPE-DEFINITION-ENUMERATION",
    "DATATYPE-DEFINITION-XHTML",
    "DATATYPE-DEFINITION-DATE",
  ],
  "DATATYPE-DEFINITION-ENUMERATION": ["SPECIFIED-VALUES"],
  "SPECIFIED-VALUES": ["ENUM-VALUE"],
  "ENUM-VALUE": ["PROPERTIES"],
  PROPERTIES: ["EMBEDDED-VALUE"],
  "SPEC-TYPES": ["SPEC-OBJECT-TYPE", "SPEC-RELATION-TYPE", "SPECIFICATION-TYPE", "RELATION-GROUP-TYPE"],
  "SPEC-OBJECT-TYPE": ["SPEC-ATTRIBUTES"],
  "SPEC-RELATION-TYPE": ["SPEC-ATTRIBUTES"],
  "SPECIFICATION-TYPE": ["SPEC-ATTRIBUTES"],
  "SPEC-ATTRIBUTES": [
    "ATTRIBUTE-DEFINITION-STRING",
    "ATTRIBUTE-DEFINITION-INTEGER",
    "ATTRIBUTE-DEFINITION-REAL",
    "ATTRIBUTE-DEFINITION-BOOLEAN",
    "ATTRIBUTE-DEFINITION-ENUMERATION",
    "ATTRIBUTE-DEFINITION-XHTML",
  ],
  "SPEC-OBJECTS": ["SPEC-OBJECT"],
  "SPEC-OBJECT": ["TYPE", "VALUES"],
  TYPE: [
    "SPEC-OBJECT-TYPE-REF",
    "SPEC-RELATION-TYPE-REF",
    "SPECIFICATION-TYPE-REF",
    "DATATYPE-DEFINITION-STRING-REF",
    "DATATYPE-DEFINITION-INTEGER-REF",
    "DATATYPE-DEFINITION-REAL-REF",
    "DATATYPE-DEFINITION-BOOLEAN-REF",
    "DATATYPE-DEFINITION-ENUMERATION-REF",
  ],
  VALUES: [
    "ATTRIBUTE-VALUE-STRING",
    "ATTRIBUTE-VALUE-INTEGER",
    "ATTRIBUTE-VALUE-REAL",
    "ATTRIBUTE-VALUE-BOOLEAN",
    "ATTRIBUTE-VALUE-ENUMERATION",
    "ATTRIBUTE-VALUE-XHTML",
  ],
  "ATTRIBUTE-VALUE-STRING": ["DEFINITION"],
  "ATTRIBUTE-VALUE-INTEGER": ["DEFINITION"],
  "ATTRIBUTE-VALUE-REAL": ["DEFINITION"],
  "ATTRIBUTE-VALUE-BOOLEAN": ["DEFINITION"],
  "ATTRIBUTE-VALUE-ENUMERATION": ["DEFINITION", "VALUES"],
  "ATTRIBUTE-VALUE-XHTML": ["DEFINITION", "THE-VALUE"],
  DEFINITION: [
    "ATTRIBUTE-DEFINITION-STRING-REF",
    "ATTRIBUTE-DEFINITION-INTEGER-REF",
    "ATTRIBUTE-DEFINITION-REAL-REF",
    "ATTRIBUTE-DEFINITION-BOOLEAN-REF",
    "ATTRIBUTE-DEFINITION-ENUMERATION-REF",
    "ATTRIBUTE-DEFINITION-XHTML-REF",
  ],
  "SPEC-RELATIONS": ["SPEC-RELATION"],
  "SPEC-RELATION": ["SOURCE", "TARGET", "TYPE", "VALUES"],
  SOURCE: ["SPEC-OBJECT-REF"],
  TARGET: ["SPEC-OBJECT-REF"],
  OBJECT: ["SPEC-OBJECT-REF"],
  SPECIFICATIONS: ["SPECIFICATION"],
  SPECIFICATION: ["TYPE", "VALUES", "CHILDREN"],
  CHILDREN: ["SPEC-HIERARCHY"],
  "SPEC-HIERARCHY": ["OBJECT", "CHILDREN"],
};

const REQIF_ATTRS_BY_TAG: Record<string, readonly string[]> = {
  "REQ-IF": ["xmlns", "xmlns:xsi", "xml:lang"],
  "REQ-IF-HEADER": ["IDENTIFIER"],
  "DATATYPE-DEFINITION-STRING": ["IDENTIFIER", "LONG-NAME", "MAX-LENGTH", "DESC", "LAST-CHANGE"],
  "DATATYPE-DEFINITION-INTEGER": ["IDENTIFIER", "LONG-NAME", "MIN", "MAX", "DESC", "LAST-CHANGE"],
  "DATATYPE-DEFINITION-REAL": ["IDENTIFIER", "LONG-NAME", "MIN", "MAX", "ACCURACY", "DESC", "LAST-CHANGE"],
  "DATATYPE-DEFINITION-BOOLEAN": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "DATATYPE-DEFINITION-ENUMERATION": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "ENUM-VALUE": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "EMBEDDED-VALUE": ["KEY", "OTHER-CONTENT"],
  "SPEC-OBJECT-TYPE": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "SPEC-RELATION-TYPE": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "SPECIFICATION-TYPE": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "ATTRIBUTE-DEFINITION-STRING": ["IDENTIFIER", "LONG-NAME", "IS-EDITABLE", "DESC", "LAST-CHANGE"],
  "ATTRIBUTE-DEFINITION-INTEGER": ["IDENTIFIER", "LONG-NAME", "IS-EDITABLE", "DESC", "LAST-CHANGE"],
  "ATTRIBUTE-DEFINITION-REAL": ["IDENTIFIER", "LONG-NAME", "IS-EDITABLE", "DESC", "LAST-CHANGE"],
  "ATTRIBUTE-DEFINITION-BOOLEAN": ["IDENTIFIER", "LONG-NAME", "IS-EDITABLE", "DESC", "LAST-CHANGE"],
  "ATTRIBUTE-DEFINITION-ENUMERATION": ["IDENTIFIER", "LONG-NAME", "MULTI-VALUED", "IS-EDITABLE", "DESC", "LAST-CHANGE"],
  "SPEC-OBJECT": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "SPEC-RELATION": ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  SPECIFICATION: ["IDENTIFIER", "LONG-NAME", "DESC", "LAST-CHANGE"],
  "SPEC-HIERARCHY": ["IDENTIFIER", "LONG-NAME", "IS-TABLE-INTERNAL", "IS-EDITABLE", "LAST-CHANGE"],
  "ATTRIBUTE-VALUE-STRING": ["THE-VALUE"],
  "ATTRIBUTE-VALUE-INTEGER": ["THE-VALUE"],
  "ATTRIBUTE-VALUE-REAL": ["THE-VALUE"],
  "ATTRIBUTE-VALUE-BOOLEAN": ["THE-VALUE"],
};

const REQIF_SELF_CLOSING_TAGS = new Set<string>([
  "ATTRIBUTE-VALUE-STRING",
  "ATTRIBUTE-VALUE-INTEGER",
  "ATTRIBUTE-VALUE-REAL",
  "ATTRIBUTE-VALUE-BOOLEAN",
  "DATATYPE-DEFINITION-STRING",
  "DATATYPE-DEFINITION-INTEGER",
  "DATATYPE-DEFINITION-REAL",
  "DATATYPE-DEFINITION-BOOLEAN",
  "DATATYPE-DEFINITION-XHTML",
  "DATATYPE-DEFINITION-DATE",
  "ENUM-VALUE",
  "EMBEDDED-VALUE",
]);

const MAX_SCAN_CHARS = 512_000;
const MAX_ATTR_VALUES_PER_NAME = 32;

function isXmlNameStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 58;
}

function isXmlNameChar(ch: number): boolean {
  return isXmlNameStart(ch) || (ch >= 48 && ch <= 57) || ch === 45 || ch === 46;
}

function offsetToPosition(source: string, offset: number): Position {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function makeRange(source: string, startOffset: number, endOffset: number): Range {
  return {
    start: offsetToPosition(source, startOffset),
    end: offsetToPosition(source, endOffset),
  };
}

interface XmlScanStats {
  childrenByParent: Map<string, Set<string>>;
  allTags: Set<string>;
  selfClosingTags: Set<string>;
  attrsByTag: Map<string, Set<string>>;
  attrValues: Map<string, Set<string>>;
}

function addSetEntry(map: Map<string, Set<string>>, key: string, value: string, limit?: number): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  if (limit !== undefined && set.size >= limit) return;
  set.add(value);
}

/**
 * Tolerantly scans XML structure to learn tag hierarchy, self-closing tags, attributes, and values.
 */
function scanXmlVocabulary(text: string): XmlScanStats {
  const childrenByParent = new Map<string, Set<string>>();
  const allTags = new Set<string>();
  const selfClosingTags = new Set<string>();
  const attrsByTag = new Map<string, Set<string>>();
  const attrValues = new Map<string, Set<string>>();

  const len = Math.min(text.length, MAX_SCAN_CHARS);
  const stack: string[] = [];
  let i = 0;

  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt < 0 || lt >= len) break;

    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      i = end >= 0 ? end + 3 : len;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      i = end >= 0 ? end + 2 : len;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      i = end >= 0 ? end + 3 : len;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      const end = text.indexOf(">", lt + 2);
      i = end >= 0 ? end + 1 : len;
      continue;
    }

    if (lt + 1 < len && text.charCodeAt(lt + 1) === 47) {
      // Closing tag </NAME>
      let p = lt + 2;
      while (p < len && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
      const nameStart = p;
      if (p < len && isXmlNameStart(text.charCodeAt(p))) {
        p++;
        while (p < len && isXmlNameChar(text.charCodeAt(p))) p++;
        const closeName = text.slice(nameStart, p);
        allTags.add(closeName);
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s] === closeName) {
            stack.length = s;
            break;
          }
        }
      }
      const gt = text.indexOf(">", p);
      i = gt >= 0 ? gt + 1 : len;
      continue;
    }

    // Opening tag <NAME ...>
    let p = lt + 1;
    if (p >= len || !isXmlNameStart(text.charCodeAt(p))) {
      i = lt + 1;
      continue;
    }
    const nameStart = p;
    p++;
    while (p < len && isXmlNameChar(text.charCodeAt(p))) p++;
    const tagName = text.slice(nameStart, p);
    allTags.add(tagName);
    if (stack.length > 0) {
      addSetEntry(childrenByParent, stack[stack.length - 1]!, tagName);
    }

    let selfClosing = false;
    while (p < len) {
      const ch = text.charCodeAt(p);
      if (ch === 60) {
        // Broken unclosed start tag before next '<'
        break;
      }
      if (ch === 47 && p + 1 < len && text.charCodeAt(p + 1) === 62) {
        selfClosing = true;
        p += 2;
        break;
      }
      if (ch === 62) {
        p++;
        break;
      }
      if (ch === 34 || ch === 39) {
        const quote = ch;
        p++;
        while (p < len && text.charCodeAt(p) !== quote) p++;
        if (p < len) p++;
        continue;
      }
      if (isXmlNameStart(ch)) {
        const aStart = p;
        p++;
        while (p < len && isXmlNameChar(text.charCodeAt(p))) p++;
        const attrName = text.slice(aStart, p);
        addSetEntry(attrsByTag, tagName, attrName);
        while (
          p < len &&
          (text.charCodeAt(p) === 32 ||
            text.charCodeAt(p) === 9 ||
            text.charCodeAt(p) === 10 ||
            text.charCodeAt(p) === 13)
        ) {
          p++;
        }
        if (p < len && text.charCodeAt(p) === 61) {
          p++;
          while (
            p < len &&
            (text.charCodeAt(p) === 32 ||
              text.charCodeAt(p) === 9 ||
              text.charCodeAt(p) === 10 ||
              text.charCodeAt(p) === 13)
          ) {
            p++;
          }
          if (p < len && (text.charCodeAt(p) === 34 || text.charCodeAt(p) === 39)) {
            const quote = text.charCodeAt(p);
            p++;
            const vStart = p;
            while (p < len && text.charCodeAt(p) !== quote && text.charCodeAt(p) !== 60) p++;
            if (p < len && text.charCodeAt(p) === quote) {
              const attrVal = text.slice(vStart, p);
              if (attrVal.length > 0 && attrVal.length <= 80) {
                addSetEntry(attrValues, attrName, attrVal, MAX_ATTR_VALUES_PER_NAME);
              }
              p++;
            }
          }
        }
        continue;
      }
      p++;
    }

    if (selfClosing) {
      selfClosingTags.add(tagName);
    } else if (p <= len && text.charCodeAt(p - 1) === 62) {
      stack.push(tagName);
    }
    i = Math.max(lt + 1, p);
  }

  return { childrenByParent, allTags, selfClosingTags, attrsByTag, attrValues };
}

type CursorXmlContext =
  | { kind: "closeTag"; prefix: string; prefixStart: number; openStack: string[] }
  | { kind: "openTag"; prefix: string; prefixStart: number; openStack: string[] }
  | { kind: "attrName"; tagName: string; prefix: string; prefixStart: number; existingAttrs: Set<string> }
  | { kind: "attrValue"; tagName: string; attrName: string; prefix: string; prefixStart: number }
  | { kind: "none" };

/**
 * Walks `text.slice(0, offset)` to compute the open tag stack and cursor completion context.
 */
function analyzeXmlCursorContext(text: string, offset: number): CursorXmlContext {
  const limit = Math.max(0, Math.min(offset, text.length));
  const openStack: string[] = [];
  let i = 0;

  while (i < limit) {
    const lt = text.indexOf("<", i);
    if (lt < 0 || lt >= limit) {
      return { kind: "none" };
    }

    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end < 0 || end + 3 > limit) return { kind: "none" };
      i = end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end < 0 || end + 2 > limit) return { kind: "none" };
      i = end + 2;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end < 0 || end + 3 > limit) return { kind: "none" };
      i = end + 3;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      const end = text.indexOf(">", lt + 2);
      if (end < 0 || end + 1 > limit) return { kind: "none" };
      i = end + 1;
      continue;
    }

    // Closing tag starting at lt
    if (lt + 1 < limit && text.charCodeAt(lt + 1) === 47) {
      let p = lt + 2;
      while (p < limit && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
      const nameStart = p;
      while (p < limit && isXmlNameChar(text.charCodeAt(p))) p++;
      if (p === limit) {
        return {
          kind: "closeTag",
          prefix: text.slice(nameStart, limit),
          prefixStart: nameStart,
          openStack,
        };
      }
      const closeName = text.slice(nameStart, p);
      while (p < limit && text.charCodeAt(p) !== 62 && text.charCodeAt(p) !== 60) p++;
      if (p < limit && text.charCodeAt(p) === 62) {
        for (let s = openStack.length - 1; s >= 0; s--) {
          if (openStack[s] === closeName) {
            openStack.length = s;
            break;
          }
        }
        i = p + 1;
        continue;
      }
      if (p < limit && text.charCodeAt(p) === 60) {
        i = p;
        continue;
      }
      return { kind: "none" };
    }

    // Opening tag starting at lt
    let p = lt + 1;
    const tagStart = p;
    while (p < limit && isXmlNameChar(text.charCodeAt(p))) p++;
    if (p === limit) {
      return {
        kind: "openTag",
        prefix: text.slice(tagStart, limit),
        prefixStart: tagStart,
        openStack,
      };
    }

    if (p === tagStart) {
      // e.g. `< ` before next tag or invalid char
      i = lt + 1;
      continue;
    }

    const tagName = text.slice(tagStart, p);
    const existingAttrs = new Set<string>();
    let closedStartTag = false;
    let selfClosing = false;

    while (p < limit) {
      const ch = text.charCodeAt(p);
      if (ch === 60) {
        // Unclosed start tag interrupted by a subsequent '<' (very common while editing)
        break;
      }
      if (ch === 47 && p + 1 < limit && text.charCodeAt(p + 1) === 62) {
        selfClosing = true;
        closedStartTag = true;
        p += 2;
        break;
      }
      if (ch === 62) {
        closedStartTag = true;
        p++;
        break;
      }
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        p++;
        continue;
      }
      if (isXmlNameStart(ch)) {
        const attrStart = p;
        p++;
        while (p < limit && isXmlNameChar(text.charCodeAt(p))) p++;
        if (p === limit) {
          return {
            kind: "attrName",
            tagName,
            prefix: text.slice(attrStart, limit),
            prefixStart: attrStart,
            existingAttrs,
          };
        }
        const attrName = text.slice(attrStart, p);
        while (
          p < limit &&
          (text.charCodeAt(p) === 32 ||
            text.charCodeAt(p) === 9 ||
            text.charCodeAt(p) === 10 ||
            text.charCodeAt(p) === 13)
        ) {
          p++;
        }
        if (p < limit && text.charCodeAt(p) === 61) {
          existingAttrs.add(attrName);
          p++;
          while (
            p < limit &&
            (text.charCodeAt(p) === 32 ||
              text.charCodeAt(p) === 9 ||
              text.charCodeAt(p) === 10 ||
              text.charCodeAt(p) === 13)
          ) {
            p++;
          }
          if (p < limit && (text.charCodeAt(p) === 34 || text.charCodeAt(p) === 39)) {
            const quote = text.charCodeAt(p);
            p++;
            const valStart = p;
            while (p < limit && text.charCodeAt(p) !== quote && text.charCodeAt(p) !== 60) p++;
            if (p === limit) {
              return {
                kind: "attrValue",
                tagName,
                attrName,
                prefix: text.slice(valStart, limit),
                prefixStart: valStart,
              };
            }
            if (text.charCodeAt(p) === quote) {
              p++;
            }
          }
        } else {
          existingAttrs.add(attrName);
        }
        continue;
      }
      p++;
    }

    if (closedStartTag) {
      if (!selfClosing) {
        openStack.push(tagName);
      }
      i = p;
      continue;
    }

    if (p < limit && text.charCodeAt(p) === 60) {
      openStack.push(tagName);
      i = p;
      continue;
    }

    // Reached limit inside `<tagName ...`
    return {
      kind: "attrName",
      tagName,
      prefix: "",
      prefixStart: limit,
      existingAttrs,
    };
  }

  return { kind: "none" };
}

function collectDiagramTagsFromPlugin(plugin?: LanguagePlugin | null): string[] {
  const diag = plugin?.languageDef?.diagram as
    | {
        entities?: Record<string, unknown>;
        connections?: Record<string, unknown>;
        mutations?: { sections?: Record<string, string> };
      }
    | undefined;
  if (!diag) return [];
  const tags: string[] = [];
  if (diag.entities) tags.push(...Object.keys(diag.entities));
  if (diag.connections) tags.push(...Object.keys(diag.connections));
  if (diag.mutations?.sections) tags.push(...Object.values(diag.mutations.sections));
  return tags;
}

/**
 * Returns `true` when the URI, buffer text, or registered language plugin represents an XML document.
 */
export function isXmlCompletionTarget(uri: string, text: string, plugin?: LanguagePlugin | null): boolean {
  if (XML_EXTENSION_RE.test(uri)) return true;
  const trimmed = text.trimStart();
  if (trimmed.startsWith("<?xml") || trimmed.startsWith("<")) return true;
  const grammarRules = (plugin?.languageDef as { rules?: unknown } | undefined)?.rules as
    Record<string, unknown> | undefined;
  return Boolean(grammarRules && "TagHead" in grammarRules && "EmptyTag" in grammarRules);
}

/**
 * Generic error-tolerant XML autocomplete for opening tags, closing tags, attributes, and attribute values.
 */
export function getGenericXmlCompletions(
  text: string,
  offset: number,
  plugin?: LanguagePlugin | null,
): CompletionItem[] {
  const ctx = analyzeXmlCursorContext(text, offset);
  if (ctx.kind === "none") return [];

  const stats = scanXmlVocabulary(text);
  const isReqIf = plugin?.id === "reqif" || text.includes("<REQ-IF") || text.includes("<SPEC-OBJECT");

  if (ctx.kind === "closeTag") {
    const prefixLower = ctx.prefix.toLowerCase();
    const after = text.slice(offset);
    const hasFollowingGt = /^\s*>/.test(after);
    const replaceRange = makeRange(text, ctx.prefixStart, offset);
    const seen = new Set<string>();
    const items: CompletionItem[] = [];

    for (let idx = ctx.openStack.length - 1; idx >= 0; idx--) {
      const tag = ctx.openStack[idx]!;
      if (seen.has(tag)) continue;
      if (prefixLower && !tag.toLowerCase().startsWith(prefixLower)) continue;
      seen.add(tag);
      const depthIdx = ctx.openStack.length - 1 - idx;
      const newText = hasFollowingGt ? tag : `${tag}>`;
      items.push({
        label: `</${tag}>`,
        filterText: tag,
        kind: CompletionItemKind.Class,
        detail: depthIdx === 0 ? "Close current XML element" : "Close outer XML element",
        sortText: String(depthIdx).padStart(4, "0"),
        insertText: newText,
        textEdit: { range: replaceRange, newText },
      });
    }
    return items;
  }

  if (ctx.kind === "openTag") {
    const prefixLower = ctx.prefix.toLowerCase();
    const after = text.slice(offset);
    const hasTagTail = /^\s*(?:>|\/|[A-Za-z_:][A-Za-z0-9_.:-]*\s*=)/.test(after);
    const replaceRange = makeRange(text, ctx.prefixStart, offset);
    const parentTag = ctx.openStack.length > 0 ? ctx.openStack[ctx.openStack.length - 1]! : undefined;

    const orderedCandidates: Array<{ tag: string; detail: string; rank: number }> = [];
    const added = new Set<string>();
    const pushCandidate = (tag: string, detail: string, rank: number) => {
      if (!tag || added.has(tag)) return;
      if (prefixLower && !tag.toLowerCase().includes(prefixLower)) return;
      added.add(tag);
      orderedCandidates.push({ tag, detail, rank });
    };

    if (parentTag) {
      if (isReqIf) {
        for (const t of REQIF_CHILDREN_BY_PARENT[parentTag.toUpperCase()] ?? []) {
          pushCandidate(t, `ReqIF child of <${parentTag}>`, 0);
        }
      }
      for (const t of stats.childrenByParent.get(parentTag) ?? []) {
        pushCandidate(t, `Child element of <${parentTag}>`, 1);
      }
    } else if (isReqIf) {
      pushCandidate("REQ-IF", "ReqIF root element", 0);
    }

    for (const t of collectDiagramTagsFromPlugin(plugin)) {
      pushCandidate(t, `${plugin?.name ?? "DSL"} diagram element`, 2);
    }
    for (const t of stats.allTags) {
      pushCandidate(t, "Document XML element", 3);
    }
    if (isReqIf) {
      for (const children of Object.values(REQIF_CHILDREN_BY_PARENT)) {
        for (const t of children) {
          pushCandidate(t, "ReqIF schema element", 4);
        }
      }
    }

    orderedCandidates.sort((a, b) => {
      const aStarts = prefixLower && a.tag.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      const bStarts = prefixLower && b.tag.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.tag.localeCompare(b.tag);
    });

    return orderedCandidates.map((cand, idx) => {
      const isSelfClosing =
        stats.selfClosingTags.has(cand.tag) || (isReqIf && REQIF_SELF_CLOSING_TAGS.has(cand.tag.toUpperCase()));
      let newText: string;
      let insertTextFormat: InsertTextFormat = InsertTextFormat.PlainText;
      if (hasTagTail) {
        newText = cand.tag;
      } else if (isSelfClosing) {
        newText = `${cand.tag} $1/>$0`;
        insertTextFormat = InsertTextFormat.Snippet;
      } else {
        newText = `${cand.tag}$1>$0</${cand.tag}>`;
        insertTextFormat = InsertTextFormat.Snippet;
      }
      return {
        label: cand.tag,
        filterText: cand.tag,
        kind: CompletionItemKind.Struct,
        detail: cand.detail,
        sortText: String(idx).padStart(4, "0"),
        insertText: newText,
        insertTextFormat,
        textEdit: { range: replaceRange, newText },
      };
    });
  }

  if (ctx.kind === "attrName") {
    const prefixLower = ctx.prefix.toLowerCase();
    const replaceRange = makeRange(text, ctx.prefixStart, offset);
    const candidates: Array<{ attr: string; detail: string; rank: number }> = [];
    const seen = new Set<string>();

    const pushAttr = (attr: string, detail: string, rank: number) => {
      if (!attr || seen.has(attr) || ctx.existingAttrs.has(attr)) return;
      if (prefixLower && !attr.toLowerCase().startsWith(prefixLower)) return;
      seen.add(attr);
      candidates.push({ attr, detail, rank });
    };

    for (const a of stats.attrsByTag.get(ctx.tagName) ?? []) {
      pushAttr(a, `Attribute on <${ctx.tagName}>`, 0);
    }
    if (isReqIf) {
      for (const a of REQIF_ATTRS_BY_TAG[ctx.tagName.toUpperCase()] ?? []) {
        pushAttr(a, `ReqIF attribute on <${ctx.tagName}>`, 1);
      }
      for (const a of ["IDENTIFIER", "LONG-NAME", "THE-VALUE", "DESC", "LAST-CHANGE", "IS-MANDATORY", "KEY"]) {
        pushAttr(a, "ReqIF common attribute", 2);
      }
    }

    candidates.sort((a, b) => a.rank - b.rank || a.attr.localeCompare(b.attr));

    const after = text.slice(offset);
    const hasEqualsAfter = /^\s*=/.test(after);

    return candidates.map((c, idx) => {
      const newText = hasEqualsAfter ? c.attr : `${c.attr}="$1"$0`;
      return {
        label: c.attr,
        filterText: c.attr,
        kind: CompletionItemKind.Property,
        detail: c.detail,
        sortText: String(idx).padStart(4, "0"),
        insertText: newText,
        insertTextFormat: hasEqualsAfter ? InsertTextFormat.PlainText : InsertTextFormat.Snippet,
        textEdit: { range: replaceRange, newText },
      };
    });
  }

  // Attribute value completion
  const prefixLower = ctx.prefix.toLowerCase();
  const replaceRange = makeRange(text, ctx.prefixStart, offset);
  const values = new Set<string>(stats.attrValues.get(ctx.attrName) ?? []);
  if (/^IS-/i.test(ctx.attrName) || values.has("true") || values.has("false")) {
    values.add("true");
    values.add("false");
  }

  return Array.from(values)
    .filter((v) => !prefixLower || v.toLowerCase().includes(prefixLower))
    .sort((a, b) => a.localeCompare(b))
    .map((val, idx) => ({
      label: val,
      filterText: val,
      kind: CompletionItemKind.Value,
      detail: `Value for ${ctx.attrName}`,
      sortText: String(idx).padStart(4, "0"),
      insertText: val,
      textEdit: { range: replaceRange, newText: val },
    }));
}
