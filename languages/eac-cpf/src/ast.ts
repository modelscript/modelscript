// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers and EAC-CPF XML document AST representation.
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

export const EAC_CPF_ENTITY_TYPES = ["person", "corporateBody", "family"] as const;

export type EacCpfEntityType = (typeof EAC_CPF_ENTITY_TYPES)[number];

export interface EacCpfAttribute {
  readonly name: string;
  readonly value: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export interface EacCpfTextNode {
  readonly kind: "text";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface EacCpfElementNode {
  readonly kind: "element";
  readonly tagName: string;
  readonly localName: string;
  readonly closeTagName?: string | undefined;
  readonly selfClosing: boolean;
  readonly attributes: EacCpfAttribute[];
  readonly children: Array<EacCpfElementNode | EacCpfTextNode>;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly openTagEndOffset: number;
}

export interface EacCpfMismatchedTag {
  readonly openName: string;
  readonly closeName: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface EacCpfDocumentModel {
  readonly roots: EacCpfElementNode[];
  readonly parseErrors: Array<{ message: string; startOffset: number; endOffset: number }>;
  readonly mismatchedTags: readonly EacCpfMismatchedTag[];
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

function collectAttributesInTagHead(tagHead: GenericSyntaxNode, sourceText?: string): EacCpfAttribute[] {
  const attrs: EacCpfAttribute[] = [];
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
): Array<EacCpfElementNode | EacCpfTextNode> {
  const out: Array<EacCpfElementNode | EacCpfTextNode> = [];
  const walk = (n: GenericSyntaxNode, isRoot: boolean): void => {
    if (!isRoot && (n.type === "EmptyTag" || n.type === "StartTag" || n.type === "CloseTag")) {
      return;
    }
    if (!isRoot && n.type === "Element") {
      const el = cstElementToEacCpf(n, sourceText);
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
      const txt = decodeXmlEntities(getText(n, sourceText));
      const prev = out[out.length - 1];
      if (prev && prev.kind === "text") {
        const gap =
          prev.endOffset < sp.startOffset
            ? sourceText !== undefined
              ? sourceText.slice(prev.endOffset, sp.startOffset)
              : " "
            : "";
        out[out.length - 1] = {
          kind: "text",
          text: prev.text + gap + txt,
          startOffset: prev.startOffset,
          endOffset: sp.endOffset,
        };
      } else {
        out.push({
          kind: "text",
          text: txt,
          startOffset: sp.startOffset,
          endOffset: sp.endOffset,
        });
      }
      return;
    }
    for (const c of getChildren(n)) walk(c, false);
  };
  walk(elementNode, true);
  return out;
}

export function cstElementToEacCpf(node: GenericSyntaxNode, sourceText?: string): EacCpfElementNode | null {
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
  const contentChildren = emptyTag ? [] : collectDirectChildContent(node, sourceText);

  return {
    kind: "element",
    tagName,
    localName: localNameOf(tagName),
    closeTagName,
    selfClosing: Boolean(emptyTag),
    attributes,
    children: contentChildren,
    startOffset: elSpan.startOffset,
    endOffset: elSpan.endOffset,
    openTagEndOffset: openSpan.endOffset,
  };
}

/**
 * Converts a parsed `@modelscript/eac-cpf` WASM GLR CST into a structured `EacCpfDocumentModel`.
 */
export function cstToEacCpfDocument(rootNode: GenericSyntaxNode, sourceText?: string): EacCpfDocumentModel {
  const roots: EacCpfElementNode[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const sp = spanOf(n);
      parseErrors.push({
        message: `EAC-CPF XML syntax error near '${getText(n, sourceText).slice(0, 32)}'.`,
        ...sp,
      });
    }
    if (n.type === "Element") {
      const el = cstElementToEacCpf(n, sourceText);
      if (el) roots.push(el);
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  return { roots, parseErrors, mismatchedTags: [] };
}

function parseXmlAttributesInSlice(source: string, start: number, end: number): EacCpfAttribute[] {
  const attrs: EacCpfAttribute[] = [];
  let i = start;
  while (i < end) {
    while (i < end && /\s/.test(source[i]!)) i++;
    if (i >= end) break;
    const attrStart = i;
    const nameMatch = /^[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(source.slice(i, end));
    if (!nameMatch) break;
    const name = nameMatch[0];
    i += name.length;
    while (i < end && /\s/.test(source[i]!)) i++;
    if (i >= end || source[i] !== "=") continue;
    i++;
    while (i < end && /\s/.test(source[i]!)) i++;
    if (i >= end) break;
    const quote = source[i]!;
    const valStart = i;
    let value = "";
    if (quote === '"' || quote === "'") {
      i++;
      const closeQ = source.indexOf(quote, i);
      if (closeQ === -1 || closeQ > end) {
        value = decodeXmlEntities(source.slice(i, end));
        i = end;
      } else {
        value = decodeXmlEntities(source.slice(i, closeQ));
        i = closeQ + 1;
      }
    } else {
      const valEndMatch = /^[^\s/>]+/.exec(source.slice(i, end));
      if (valEndMatch) {
        value = decodeXmlEntities(valEndMatch[0]);
        i += valEndMatch[0].length;
      }
    }
    attrs.push({
      name,
      value,
      startOffset: attrStart,
      endOffset: i,
      valueStartOffset: valStart,
      valueEndOffset: i,
    });
  }
  return attrs;
}

function findTagEndOutsideQuotes(source: string, start: number): number {
  let inQuote: string | null = null;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === ">") return i;
  }
  return -1;
}

/**
 * Lossless pure-TS EAC-CPF XML parser with exact character offsets and mismatch recovery.
 */
export function parseEacCpfXml(source: string): EacCpfDocumentModel {
  const roots: EacCpfElementNode[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];
  const mismatchedTags: EacCpfMismatchedTag[] = [];

  interface OpenFrame {
    tagName: string;
    attributes: EacCpfAttribute[];
    children: Array<EacCpfElementNode | EacCpfTextNode>;
    startOffset: number;
    openTagEndOffset: number;
  }

  const stack: OpenFrame[] = [];
  const len = source.length;
  let i = 0;

  const pushNode = (node: EacCpfElementNode | EacCpfTextNode): void => {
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
        pushNode({
          kind: "text",
          text: decodeXmlEntities(source.slice(i)),
          startOffset: i,
          endOffset: len,
        });
      }
      break;
    }
    if (lt > i) {
      pushNode({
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
    if (source.startsWith("<?", lt)) {
      const endPi = source.indexOf("?>", lt + 2);
      i = endPi === -1 ? len : endPi + 2;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const endCdata = source.indexOf("]]>", lt + 9);
      const closePos = endCdata === -1 ? len : endCdata + 3;
      pushNode({
        kind: "text",
        text: source.slice(lt + 9, endCdata === -1 ? len : endCdata),
        startOffset: lt,
        endOffset: closePos,
      });
      i = closePos;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      const endDecl = source.indexOf(">", lt + 2);
      i = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    const gt = findTagEndOutsideQuotes(source, lt + 1);
    if (gt === -1) {
      parseErrors.push({
        message: `EAC-CPF XML syntax error near '${source.slice(lt, Math.min(len, lt + 32))}'.`,
        startOffset: lt,
        endOffset: len,
      });
      break;
    }

    const tagContent = source.slice(lt + 1, gt);
    const trimmed = tagContent.trim();

    if (trimmed.startsWith("/")) {
      const closeName = trimmed.slice(1).trim();
      const top = stack[stack.length - 1];
      if (!top) {
        mismatchedTags.push({
          openName: "",
          closeName,
          startOffset: lt,
          endOffset: gt + 1,
        });
      } else if (top.tagName === closeName) {
        stack.pop();
        pushNode({
          kind: "element",
          tagName: top.tagName,
          localName: localNameOf(top.tagName),
          closeTagName: closeName,
          selfClosing: false,
          attributes: top.attributes,
          children: top.children,
          startOffset: top.startOffset,
          endOffset: gt + 1,
          openTagEndOffset: top.openTagEndOffset,
        });
      } else {
        mismatchedTags.push({
          openName: top.tagName,
          closeName,
          startOffset: lt,
          endOffset: gt + 1,
        });
        let matchIdx = -1;
        for (let k = stack.length - 1; k >= 0; k--) {
          if (stack[k]!.tagName === closeName) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx !== -1) {
          while (stack.length - 1 >= matchIdx) {
            const popped = stack.pop()!;
            const isTarget = popped.tagName === closeName;
            pushNode({
              kind: "element",
              tagName: popped.tagName,
              localName: localNameOf(popped.tagName),
              closeTagName: isTarget ? closeName : undefined,
              selfClosing: false,
              attributes: popped.attributes,
              children: popped.children,
              startOffset: popped.startOffset,
              endOffset: gt + 1,
              openTagEndOffset: popped.openTagEndOffset,
            });
          }
        }
      }
      i = gt + 1;
      continue;
    }

    const selfClosing = trimmed.endsWith("/");
    const headRaw = selfClosing ? trimmed.slice(0, -1).trim() : trimmed;
    const nameMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(headRaw);
    if (!nameMatch) {
      parseErrors.push({
        message: `EAC-CPF XML syntax error near '${source.slice(lt, gt + 1)}'.`,
        startOffset: lt,
        endOffset: gt + 1,
      });
      i = gt + 1;
      continue;
    }
    const tagName = nameMatch[1]!;
    const attrSliceStart = lt + 1 + tagContent.indexOf(tagName) + tagName.length;
    const attrSliceEnd = selfClosing ? source.lastIndexOf("/", gt) : gt;
    const attributes = parseXmlAttributesInSlice(source, attrSliceStart, attrSliceEnd);

    if (selfClosing) {
      pushNode({
        kind: "element",
        tagName,
        localName: localNameOf(tagName),
        closeTagName: tagName,
        selfClosing: true,
        attributes,
        children: [],
        startOffset: lt,
        endOffset: gt + 1,
        openTagEndOffset: gt + 1,
      });
    } else {
      stack.push({
        tagName,
        attributes,
        children: [],
        startOffset: lt,
        openTagEndOffset: gt + 1,
      });
    }
    i = gt + 1;
  }

  while (stack.length > 0) {
    const unclosed = stack.pop()!;
    parseErrors.push({
      message: `Unclosed XML element '<${unclosed.tagName}>'.`,
      startOffset: unclosed.startOffset,
      endOffset: unclosed.openTagEndOffset,
    });
    pushNode({
      kind: "element",
      tagName: unclosed.tagName,
      localName: localNameOf(unclosed.tagName),
      closeTagName: undefined,
      selfClosing: false,
      attributes: unclosed.attributes,
      children: unclosed.children,
      startOffset: unclosed.startOffset,
      endOffset: len,
      openTagEndOffset: unclosed.openTagEndOffset,
    });
  }

  return { roots, parseErrors, mismatchedTags };
}

export function getAttr(el: EacCpfElementNode, name: string): EacCpfAttribute | undefined {
  return el.attributes.find((a) => a.name === name);
}

export function collectElementText(el: EacCpfElementNode): string {
  const parts: string[] = [];
  for (const ch of el.children) {
    if (ch.kind === "text") {
      parts.push(ch.text);
    } else {
      parts.push(collectElementText(ch));
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}
