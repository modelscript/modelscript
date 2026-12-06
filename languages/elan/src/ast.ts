// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers and ELAN Annotation Format (EAF) XML AST representation.
 */

export interface GenericSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: GenericSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => GenericSyntaxNode | null) | undefined;
}

export interface ElanAttribute {
  readonly name: string;
  readonly value: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export interface ElanTextNode {
  readonly kind: "text";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ElanElementNode {
  readonly kind: "element";
  readonly tagName: string;
  readonly localName: string;
  readonly closeTagName?: string | undefined;
  readonly selfClosing: boolean;
  readonly attributes: ElanAttribute[];
  readonly children: Array<ElanElementNode | ElanTextNode>;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly openTagEndOffset: number;
  readonly sourceNode?: GenericSyntaxNode | undefined;
}

export interface ElanDocumentModel {
  readonly roots: ElanElementNode[];
  readonly parseErrors: Array<{ message: string; startOffset: number; endOffset: number }>;
}

export interface ElanTimeSlotInfo {
  readonly id: string;
  readonly timeValue?: number | undefined;
  readonly element: ElanElementNode;
}

export interface ElanAnnotationInfo {
  readonly id: string;
  readonly kind: "alignable" | "ref";
  readonly tierId: string;
  readonly timeSlotRef1?: string | undefined;
  readonly timeSlotRef2?: string | undefined;
  readonly annotationRef?: string | undefined;
  readonly value: string;
  readonly element: ElanElementNode;
}

export interface ElanTierInfo {
  readonly id: string;
  readonly linguisticTypeRef?: string | undefined;
  readonly participant?: string | undefined;
  readonly parentRef?: string | undefined;
  readonly annotations: ElanAnnotationInfo[];
  readonly element: ElanElementNode;
}

export function getChildren(node: GenericSyntaxNode): GenericSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: GenericSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

export function spanOf(node: GenericSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

export function getText(node: GenericSyntaxNode, sourceText?: string): string {
  if (node.text !== undefined) return node.text;
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  return getChildren(node)
    .map((c) => getText(c, sourceText))
    .join("");
}

export function decodeXmlEntities(value: string): string {
  return value.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_m, ent: string) => {
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "amp") return "&";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent.startsWith("#x")) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _m;
    }
    if (ent.startsWith("#")) {
      const cp = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _m;
    }
    return _m;
  });
}

function localNameOf(tagName: string): string {
  const colon = tagName.indexOf(":");
  return colon === -1 ? tagName : tagName.slice(colon + 1);
}

function unquoteAttrValue(raw: string): string {
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    return decodeXmlEntities(raw.slice(1, -1));
  }
  return decodeXmlEntities(raw);
}

function findFirstDescendantOfType(node: GenericSyntaxNode, typeName: string): GenericSyntaxNode | null {
  if (node.type === typeName) return node;
  for (const ch of getChildren(node)) {
    const found = findFirstDescendantOfType(ch, typeName);
    if (found) return found;
  }
  return null;
}

function collectAttributesInTagHead(tagHead: GenericSyntaxNode, sourceText?: string): ElanAttribute[] {
  const attrs: ElanAttribute[] = [];
  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "Attribute") {
      const nameNode = getChildren(n).find((c) => c.type === "XmlName");
      const valNode = getChildren(n).find((c) => c.type === "AttrValue");
      if (nameNode && valNode) {
        const attrSpan = spanOf(n);
        const valSpan = spanOf(valNode);
        attrs.push({
          name: getText(nameNode, sourceText).trim(),
          value: unquoteAttrValue(getText(valNode, sourceText).trim()),
          startOffset: attrSpan.startOffset,
          endOffset: attrSpan.endOffset,
          valueStartOffset: valSpan.startOffset,
          valueEndOffset: valSpan.endOffset,
        });
      }
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(tagHead);
  return attrs;
}

function collectDirectChildContent(
  elementNode: GenericSyntaxNode,
  sourceText?: string,
): Array<ElanElementNode | ElanTextNode> {
  const out: Array<ElanElementNode | ElanTextNode> = [];
  const walk = (n: GenericSyntaxNode, isRoot: boolean): void => {
    if (!isRoot && (n.type === "EmptyTag" || n.type === "StartTag" || n.type === "CloseTag")) {
      return;
    }
    if (!isRoot && n.type === "Element") {
      const el = cstElementToElan(n, sourceText);
      if (el) out.push(el);
      return;
    }
    if (!isRoot && n.type === "CData") {
      const sp = spanOf(n);
      const raw = getText(n, sourceText);
      const content = raw.startsWith("<![CDATA[") && raw.endsWith("]]>") ? raw.slice(9, -3) : raw;
      out.push({
        kind: "text",
        text: content,
        startOffset: sp.startOffset,
        endOffset: sp.endOffset,
      });
      return;
    }
    if (!isRoot && n.type === "Text") {
      const sp = spanOf(n);
      out.push({
        kind: "text",
        text: decodeXmlEntities(getText(n, sourceText)),
        startOffset: sp.startOffset,
        endOffset: sp.endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c, false);
  };
  walk(elementNode, true);
  return out;
}

export function cstElementToElan(node: GenericSyntaxNode, sourceText?: string): ElanElementNode | null {
  if (node.type !== "Element") return null;
  const children = getChildren(node);
  const emptyTag = children.find((c) => c.type === "EmptyTag");
  const startTag = children.find((c) => c.type === "StartTag");
  const closeTag = children.find((c) => c.type === "CloseTag");
  const openWrapper = emptyTag ?? startTag;
  const tagHead = openWrapper ? findFirstDescendantOfType(openWrapper, "TagHead") : null;
  if (!openWrapper || !tagHead) return null;

  const tagNameNode = getChildren(tagHead).find((c) => c.type === "XmlName");
  const tagName = tagNameNode ? getText(tagNameNode, sourceText).trim() : "";
  if (!tagName) return null;

  const closeNameNode = closeTag ? getChildren(closeTag).find((c) => c.type === "XmlName") : undefined;
  const closeTagName = closeNameNode ? getText(closeNameNode, sourceText).trim() : undefined;
  const attributes = collectAttributesInTagHead(tagHead, sourceText);
  const elSpan = spanOf(node);
  const openSpan = spanOf(openWrapper);
  const rawContent = emptyTag ? [] : collectDirectChildContent(node, sourceText);

  const mergedChildren: Array<ElanElementNode | ElanTextNode> = [];
  if (sourceText !== undefined && !emptyTag) {
    let cursor = openSpan.endOffset;
    const contentEndLimit = closeTag ? spanOf(closeTag).startOffset : elSpan.endOffset;
    for (const item of rawContent) {
      if (item.startOffset > cursor) {
        const gapText = sourceText.slice(cursor, item.startOffset);
        if (gapText.length > 0 && !gapText.startsWith("<!--") && !gapText.startsWith("<?")) {
          const prev = mergedChildren[mergedChildren.length - 1];
          if (prev && prev.kind === "text") {
            mergedChildren[mergedChildren.length - 1] = {
              kind: "text",
              text: prev.text + decodeXmlEntities(gapText),
              startOffset: prev.startOffset,
              endOffset: item.startOffset,
            };
          } else {
            mergedChildren.push({
              kind: "text",
              text: decodeXmlEntities(gapText),
              startOffset: cursor,
              endOffset: item.startOffset,
            });
          }
        }
      }
      if (item.kind === "text") {
        const prev = mergedChildren[mergedChildren.length - 1];
        if (prev && prev.kind === "text") {
          mergedChildren[mergedChildren.length - 1] = {
            kind: "text",
            text: prev.text + item.text,
            startOffset: prev.startOffset,
            endOffset: item.endOffset,
          };
        } else {
          mergedChildren.push(item);
        }
      } else {
        mergedChildren.push(item);
      }
      cursor = Math.max(cursor, item.endOffset);
    }
    if (contentEndLimit > cursor) {
      const tailText = sourceText.slice(cursor, contentEndLimit);
      if (tailText.length > 0 && !tailText.startsWith("<!--") && !tailText.startsWith("<?")) {
        const prev = mergedChildren[mergedChildren.length - 1];
        if (prev && prev.kind === "text") {
          mergedChildren[mergedChildren.length - 1] = {
            kind: "text",
            text: prev.text + decodeXmlEntities(tailText),
            startOffset: prev.startOffset,
            endOffset: contentEndLimit,
          };
        } else {
          mergedChildren.push({
            kind: "text",
            text: decodeXmlEntities(tailText),
            startOffset: cursor,
            endOffset: contentEndLimit,
          });
        }
      }
    }
  } else {
    mergedChildren.push(...rawContent);
  }

  return {
    kind: "element",
    tagName,
    localName: localNameOf(tagName),
    closeTagName,
    selfClosing: Boolean(emptyTag),
    attributes,
    children: mergedChildren,
    startOffset: elSpan.startOffset,
    endOffset: elSpan.endOffset,
    openTagEndOffset: openSpan.endOffset,
    sourceNode: node,
  };
}

/**
 * Converts a parsed `@modelscript/elan` WASM GLR CST into a structured `ElanDocumentModel`.
 */
export function cstToElanDocument(rootNode: GenericSyntaxNode, sourceText?: string): ElanDocumentModel {
  const roots: ElanElementNode[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const sp = spanOf(n);
      parseErrors.push({
        message: `ELAN EAF XML syntax error near '${getText(n, sourceText).slice(0, 32)}'.`,
        ...sp,
      });
    }
    if (n.type === "Element") {
      const el = cstElementToElan(n, sourceText);
      if (el) roots.push(el);
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  return { roots, parseErrors };
}

/**
 * Pure-TS lossless EAF XML parser producing `ElanDocumentModel` with exact character offsets.
 */
export function parseElanXml(source: string): ElanDocumentModel {
  const roots: ElanElementNode[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  interface OpenFrame {
    tagName: string;
    attributes: ElanAttribute[];
    children: Array<ElanElementNode | ElanTextNode>;
    startOffset: number;
    openTagEndOffset: number;
  }

  const stack: OpenFrame[] = [];
  const len = source.length;
  let i = 0;

  const pushChild = (node: ElanElementNode | ElanTextNode): void => {
    const top = stack[stack.length - 1];
    if (top) {
      top.children.push(node);
    } else if (node.kind === "element") {
      roots.push(node);
    }
  };

  while (i < len) {
    const lt = source.indexOf("<", i);
    if (lt === -1) {
      if (i < len) {
        pushChild({
          kind: "text",
          text: decodeXmlEntities(source.slice(i)),
          startOffset: i,
          endOffset: len,
        });
      }
      break;
    }
    if (lt > i) {
      pushChild({
        kind: "text",
        text: decodeXmlEntities(source.slice(i, lt)),
        startOffset: i,
        endOffset: lt,
      });
    }

    if (source.startsWith("<!--", lt)) {
      const endComment = source.indexOf("-->", lt + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const endCdata = source.indexOf("]]>", lt + 9);
      const closePos = endCdata === -1 ? len : endCdata + 3;
      pushChild({
        kind: "text",
        text: source.slice(lt + 9, endCdata === -1 ? len : endCdata),
        startOffset: lt,
        endOffset: closePos,
      });
      i = closePos;
      continue;
    }
    if (source.startsWith("<?", lt) || source.startsWith("<!", lt)) {
      const gt = source.indexOf(">", lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    if (source.startsWith("</", lt)) {
      const gt = source.indexOf(">", lt + 2);
      if (gt === -1) {
        parseErrors.push({ message: "Unclosed closing tag.", startOffset: lt, endOffset: len });
        break;
      }
      const closeName = source.slice(lt + 2, gt).trim();
      const frame = stack.pop();
      if (!frame) {
        parseErrors.push({
          message: `Unexpected closing tag '</${closeName}>'.`,
          startOffset: lt,
          endOffset: gt + 1,
        });
      } else {
        pushChild({
          kind: "element",
          tagName: frame.tagName,
          localName: localNameOf(frame.tagName),
          closeTagName: closeName,
          selfClosing: false,
          attributes: frame.attributes,
          children: frame.children,
          startOffset: frame.startOffset,
          endOffset: gt + 1,
          openTagEndOffset: frame.openTagEndOffset,
        });
      }
      i = gt + 1;
      continue;
    }

    let cursor = lt + 1;
    while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
    const nameStart = cursor;
    while (cursor < len && /[A-Za-z0-9_.:-]/.test(source[cursor] ?? "")) cursor++;
    const tagName = source.slice(nameStart, cursor);
    if (!tagName) {
      parseErrors.push({
        message: "Expected tag name after '<'.",
        startOffset: lt,
        endOffset: Math.min(len, lt + 2),
      });
      i = lt + 1;
      continue;
    }

    const attributes: ElanAttribute[] = [];
    let selfClosing = false;
    let tagClosed = false;

    while (cursor < len) {
      while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
      if (source.startsWith("/>", cursor)) {
        selfClosing = true;
        cursor += 2;
        tagClosed = true;
        break;
      }
      if (source[cursor] === ">") {
        cursor += 1;
        tagClosed = true;
        break;
      }
      const attrStart = cursor;
      while (cursor < len && /[A-Za-z0-9_.:-]/.test(source[cursor] ?? "")) cursor++;
      const attrName = source.slice(attrStart, cursor);
      if (!attrName) {
        cursor++;
        continue;
      }
      while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
      if (source[cursor] !== "=") {
        continue;
      }
      cursor++;
      while (cursor < len && /\s/.test(source[cursor] ?? "")) cursor++;
      const quote = source[cursor];
      if (quote === '"' || quote === "'") {
        const valStart = cursor;
        cursor++;
        const closeQuote = source.indexOf(quote, cursor);
        if (closeQuote === -1) {
          parseErrors.push({
            message: `Unterminated attribute value for '${attrName}'.`,
            startOffset: valStart,
            endOffset: len,
          });
          cursor = len;
          break;
        }
        const rawVal = source.slice(cursor, closeQuote);
        cursor = closeQuote + 1;
        attributes.push({
          name: attrName,
          value: decodeXmlEntities(rawVal),
          startOffset: attrStart,
          endOffset: cursor,
          valueStartOffset: valStart,
          valueEndOffset: cursor,
        });
      } else {
        parseErrors.push({
          message: `Expected quoted value for attribute '${attrName}'.`,
          startOffset: cursor,
          endOffset: Math.min(len, cursor + 1),
        });
        break;
      }
    }

    if (!tagClosed) {
      parseErrors.push({
        message: `Unclosed opening tag '<${tagName}>'.`,
        startOffset: lt,
        endOffset: len,
      });
      break;
    }

    if (selfClosing) {
      pushChild({
        kind: "element",
        tagName,
        localName: localNameOf(tagName),
        selfClosing: true,
        attributes,
        children: [],
        startOffset: lt,
        endOffset: cursor,
        openTagEndOffset: cursor,
      });
    } else {
      stack.push({
        tagName,
        attributes,
        children: [],
        startOffset: lt,
        openTagEndOffset: cursor,
      });
    }
    i = cursor;
  }

  while (stack.length > 0) {
    const unclosed = stack.pop()!;
    parseErrors.push({
      message: `Unclosed element '<${unclosed.tagName}>'.`,
      startOffset: unclosed.startOffset,
      endOffset: unclosed.openTagEndOffset,
    });
    pushChild({
      kind: "element",
      tagName: unclosed.tagName,
      localName: localNameOf(unclosed.tagName),
      selfClosing: false,
      attributes: unclosed.attributes,
      children: unclosed.children,
      startOffset: unclosed.startOffset,
      endOffset: len,
      openTagEndOffset: unclosed.openTagEndOffset,
    });
  }

  return { roots, parseErrors };
}

export function getAttr(el: ElanElementNode, name: string): ElanAttribute | undefined {
  return el.attributes.find((a) => a.name === name);
}

export function getElementText(el: ElanElementNode): string {
  let out = "";
  for (const ch of el.children) {
    if (ch.kind === "text") out += ch.text;
    else out += getElementText(ch);
  }
  return out;
}

export function collectElementsByLocalName(roots: readonly ElanElementNode[], localName: string): ElanElementNode[] {
  const out: ElanElementNode[] = [];
  const walk = (el: ElanElementNode): void => {
    if (el.localName === localName) out.push(el);
    for (const ch of el.children) {
      if (ch.kind === "element") walk(ch);
    }
  };
  for (const r of roots) walk(r);
  return out;
}

/** Extracts structured time slots and tiers from an `ElanDocumentModel`. */
export function extractElanStructure(doc: ElanDocumentModel): {
  timeSlots: Map<string, ElanTimeSlotInfo>;
  tiers: ElanTierInfo[];
} {
  const timeSlots = new Map<string, ElanTimeSlotInfo>();
  for (const slotEl of collectElementsByLocalName(doc.roots, "TIME_SLOT")) {
    const idAttr = getAttr(slotEl, "TIME_SLOT_ID");
    if (!idAttr || idAttr.value.trim().length === 0) continue;
    const id = idAttr.value.trim();
    const valAttr = getAttr(slotEl, "TIME_VALUE");
    const parsedVal = valAttr !== undefined && valAttr.value.trim() !== "" ? Number(valAttr.value.trim()) : undefined;
    if (!timeSlots.has(id)) {
      timeSlots.set(id, {
        id,
        timeValue: parsedVal !== undefined && Number.isFinite(parsedVal) ? parsedVal : undefined,
        element: slotEl,
      });
    }
  }

  const tiers: ElanTierInfo[] = [];
  for (const tierEl of collectElementsByLocalName(doc.roots, "TIER")) {
    const idAttr = getAttr(tierEl, "TIER_ID");
    const tierId = idAttr?.value.trim() || "";
    const annotations: ElanAnnotationInfo[] = [];

    for (const annWrapper of tierEl.children) {
      if (annWrapper.kind !== "element" || annWrapper.localName !== "ANNOTATION") continue;
      for (const annEl of annWrapper.children) {
        if (annEl.kind !== "element") continue;
        if (annEl.localName === "ALIGNABLE_ANNOTATION") {
          const annId = getAttr(annEl, "ANNOTATION_ID")?.value.trim() ?? "";
          const valEl = annEl.children.find(
            (c): c is ElanElementNode => c.kind === "element" && c.localName === "ANNOTATION_VALUE",
          );
          annotations.push({
            id: annId,
            kind: "alignable",
            tierId,
            timeSlotRef1: getAttr(annEl, "TIME_SLOT_REF1")?.value.trim(),
            timeSlotRef2: getAttr(annEl, "TIME_SLOT_REF2")?.value.trim(),
            value: valEl ? getElementText(valEl).trim() : "",
            element: annEl,
          });
        } else if (annEl.localName === "REF_ANNOTATION") {
          const annId = getAttr(annEl, "ANNOTATION_ID")?.value.trim() ?? "";
          const valEl = annEl.children.find(
            (c): c is ElanElementNode => c.kind === "element" && c.localName === "ANNOTATION_VALUE",
          );
          annotations.push({
            id: annId,
            kind: "ref",
            tierId,
            annotationRef: getAttr(annEl, "ANNOTATION_REF")?.value.trim(),
            value: valEl ? getElementText(valEl).trim() : "",
            element: annEl,
          });
        }
      }
    }

    tiers.push({
      id: tierId,
      linguisticTypeRef: getAttr(tierEl, "LINGUISTIC_TYPE_REF")?.value.trim(),
      participant: getAttr(tierEl, "PARTICIPANT")?.value.trim(),
      parentRef: getAttr(tierEl, "PARENT_REF")?.value.trim(),
      annotations,
      element: tierEl,
    });
  }

  return { timeSlots, tiers };
}
