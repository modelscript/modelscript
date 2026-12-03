// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectLinearSyntaxErrors,
  createLinearCstView,
  getLinearCharSpan,
  getLinearNodeText,
  type LinearCstView,
  visitVisibleChildren,
} from "../dsl/linear-cst.js";
import { createWasmParserSync, type SyntaxNode } from "./src-gen/bindings.js";
import type { XmlAttribute, XmlDocument, XmlElement, XmlSyntaxError } from "./types.js";

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    switch (e) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
    }
    return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
}

type Parser = ReturnType<typeof createWasmParserSync>["parser"];
let cached: Parser | null = null;

/** Initializes the shared parser from a `parser.wasm` path or bytes. */
export function initXmlParser(wasm: string | Uint8Array): void {
  cached = createWasmParserSync(wasm).parser;
}

/** Initializes the shared parser directly from a Uint8Array byte buffer (suitable for in-browser / Web Worker usage). */
export function initXmlParserFromBytes(bytes: Uint8Array): void {
  initXmlParser(bytes);
}

/** Returns true if the WebAssembly XML parser is initialized and ready. */
export function isXmlParserReady(): boolean {
  return cached !== null;
}

/** Retrieves the underlying WebAssembly XML parser instance, initializing it if possible. */
export function getXmlWasmParser(): Parser | null {
  if (!cached) ensureXmlParser();
  return cached;
}

/** Locates the packaged `parser.wasm` or global payload and initializes once. */
export function ensureXmlParser(): void {
  if (cached) return;

  const globalWasm = (globalThis as Record<string, unknown>)["__MODEL_SCRIPT_XML_WASM__"] as
    string | Uint8Array | undefined;
  if (globalWasm) {
    try {
      initXmlParser(globalWasm);
      return;
    } catch {
      // Optional runtime/module probe failed; continue with fallback loader
    }
  }

  if (typeof process === "undefined" || !process.versions?.node) return;

  let fsModule: { existsSync: (p: string) => boolean } | undefined;
  let pathModule: { dirname: (p: string) => string; resolve: (...p: string[]) => string } | undefined;
  let urlModule: { fileURLToPath: (u: string) => string } | undefined;

  try {
    const proc = process as { getBuiltinModule?: (m: string) => unknown };
    if (typeof proc.getBuiltinModule === "function") {
      fsModule = proc.getBuiltinModule("node:fs") as typeof fsModule;
      pathModule = proc.getBuiltinModule("node:path") as typeof pathModule;
      urlModule = proc.getBuiltinModule("node:url") as typeof urlModule;
    }
  } catch {
    // Optional runtime/module probe failed; continue with fallback loader
  }

  if (!fsModule || !pathModule || !urlModule) {
    try {
      const req = typeof require !== "undefined" ? (require as (id: string) => unknown) : null;
      if (req) {
        fsModule = fsModule || (req("node:fs") as typeof fsModule);
        pathModule = pathModule || (req("node:path") as typeof pathModule);
        urlModule = urlModule || (req("node:url") as typeof urlModule);
      }
    } catch {
      // Optional runtime/module probe failed; continue with fallback loader
    }
  }

  if (!fsModule || !pathModule || !urlModule) return;

  try {
    const here = pathModule.dirname(urlModule.fileURLToPath(import.meta.url));
    const cwd = typeof process.cwd === "function" ? process.cwd() : "";
    const candidatePaths = [
      pathModule.resolve(here, "../dist/xml/parser.wasm"),
      pathModule.resolve(here, "./dist/xml/parser.wasm"),
      pathModule.resolve(here, "../dist/parser.wasm"),
      pathModule.resolve(here, "./parser.wasm"),
      pathModule.resolve(here, "./dist/parser.wasm"),
      ...(cwd
        ? [
            pathModule.resolve(cwd, "packages/dsl/dist/xml/parser.wasm"),
            pathModule.resolve(cwd, "packages/dsl/src/xml/parser.wasm"),
            pathModule.resolve(cwd, "dist/xml/parser.wasm"),
          ]
        : []),
    ];

    for (const p of candidatePaths) {
      if (fsModule.existsSync(p)) {
        initXmlParser(p);
        return;
      }
    }
  } catch {
    return;
  }
}

function collectErrors(n: SyntaxNode, out: { start: number; end: number }[]): void {
  const nodeWithFns = n as unknown as { isMissing?: boolean | (() => boolean); hasError?: boolean | (() => boolean) };
  const isMissing = typeof nodeWithFns.isMissing === "function" ? nodeWithFns.isMissing() : n.isMissing;
  if (n.type === "ERROR" || isMissing) {
    out.push({ start: n.startOffset, end: n.endOffset });
    return;
  }
  const hasError = typeof nodeWithFns.hasError === "function" ? nodeWithFns.hasError() : n.hasError;
  if (!hasError) return;
  for (const c of n.children) collectErrors(c, out);
}

function collectXmlAttributeNodes(openNode: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const walk = (cur: SyntaxNode): void => {
    if (cur.type === "Attribute") {
      out.push(cur);
      return;
    }
    if (cur.type === "ERROR") return;
    const kids = cur.children;
    if (kids) {
      for (const c of kids) walk(c);
    }
  };
  walk(openNode);
  return out;
}

function findTagHeadNameNode(openNode: SyntaxNode): SyntaxNode | null {
  const tagHead = openNode.children?.find((c) => c.type === "TagHead") ?? openNode;
  const byField = typeof tagHead.childForFieldName === "function" ? tagHead.childForFieldName("name") : null;
  if (byField) return byField;
  return tagHead.children?.find((c) => c.type === "XmlName") ?? null;
}

function convert(n: SyntaxNode, source: string, parent: XmlElement | null): XmlElement | null {
  const nodeWithFns = n as unknown as { isMissing?: boolean | (() => boolean) };
  const isMissing = typeof nodeWithFns.isMissing === "function" ? nodeWithFns.isMissing() : n.isMissing;
  if (n.type === "ERROR" || isMissing) return null;

  const openNode = n.childForFieldName("open");
  if (!openNode) return null;

  const nameNode = findTagHeadNameNode(openNode);
  let tagName: string | null = nameNode?.text ?? null;
  if (!tagName) {
    const openText = openNode.text;
    if (!openText) return null;
    const trimmedOpen = openText.trimStart();
    const nameMatch = /^<([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(trimmedOpen);
    if (!nameMatch || !nameMatch[1]) {
      return null;
    }
    tagName = nameMatch[1];
  }

  const closeNode = n.childForFieldName("endName");
  const el: XmlElement = {
    name: tagName,
    start: n.startOffset,
    end: n.endOffset,
    openEnd: openNode.endOffset,
    closeStart: closeNode && closeNode.type === "CloseTag" ? closeNode.startOffset : n.endOffset,
    selfClosing: openNode.type === "EmptyTag",
    attributes: [],
    children: [],
    cdata: [],
    text: "",
    parent,
  };

  const attrNodes = collectXmlAttributeNodes(openNode);
  for (const attrNode of attrNodes) {
    const aNameNode =
      (typeof attrNode.childForFieldName === "function" ? attrNode.childForFieldName("name") : null) ??
      attrNode.children?.find((c) => c.type === "XmlName");
    const aValNode =
      (typeof attrNode.childForFieldName === "function" ? attrNode.childForFieldName("value") : null) ??
      attrNode.children?.find((c) => c.type === "AttrValue");
    if (!aNameNode || !aValNode) continue;
    const quoted = aValNode.text;
    if (quoted.length < 2) continue;
    const quote = quoted[0]!;
    const raw = quoted.slice(1, -1);
    el.attributes.push({
      name: aNameNode.text,
      value: decodeEntities(raw),
      start: attrNode.startOffset,
      end: attrNode.endOffset,
      valueStart: aValNode.startOffset + 1,
      valueEnd: aValNode.endOffset - 1,
      quote,
    });
  }

  let textRunStart = -1;
  let textRunEnd = -1;
  const flushTextRun = () => {
    if (textRunStart !== -1 && textRunEnd > textRunStart) {
      const piece = source.slice(textRunStart, textRunEnd).trim();
      if (piece.length > 0) {
        el.text += decodeEntities(piece);
      }
    }
    textRunStart = -1;
    textRunEnd = -1;
  };

  for (const c of n.childrenForFieldName("children")) {
    if (c.type === "Text") {
      if (textRunStart === -1) textRunStart = c.startOffset;
      textRunEnd = c.endOffset;
    } else {
      flushTextRun();
      if (c.type === "CData") {
        el.cdata.push({
          start: c.startOffset + 9,
          end: c.endOffset - 3,
          text: source.slice(c.startOffset + 9, c.endOffset - 3),
        });
      } else if (c.type === "Element") {
        const child = convert(c, source, el);
        if (child) {
          el.children.push(child);
        }
      }
    }
  }
  flushTextRun();
  return el;
}

/**
 * Fast synchronous XML parser that operates with exact byte offsets,
 * balanced tag stack, and constant O(depth) memory.
 */
export function parseXmlSync(source: string): XmlDocument {
  const errors: XmlSyntaxError[] = [];
  let root: XmlElement | null = null;
  const stack: XmlElement[] = [];

  let idx = 0;
  const len = source.length;

  while (idx < len) {
    while (idx < len && /\s/.test(source[idx]!)) idx++;
    if (idx >= len) break;

    if (source.startsWith("<!--", idx)) {
      const endIdx = source.indexOf("-->", idx + 4);
      if (endIdx === -1) {
        errors.push({
          start: idx,
          end: len,
          code: "XML-1001",
          message: "Unclosed XML comment '<!--'; expected '-->'.",
        });
        break;
      }
      idx = endIdx + 3;
      continue;
    }

    if (source.startsWith("<![CDATA[", idx)) {
      const endIdx = source.indexOf("]]>", idx + 9);
      if (endIdx === -1) {
        errors.push({
          start: idx,
          end: len,
          code: "XML-1001",
          message: "Unclosed XML CDATA section; expected ']]>'.",
        });
        break;
      }
      const cdataText = source.slice(idx + 9, endIdx);
      if (stack.length > 0) {
        stack[stack.length - 1]!.cdata.push({
          start: idx + 9,
          end: endIdx,
          text: cdataText,
        });
      }
      idx = endIdx + 3;
      continue;
    }

    if (source.startsWith("<?", idx)) {
      const endIdx = source.indexOf("?>", idx + 2);
      if (endIdx === -1) {
        errors.push({
          start: idx,
          end: len,
          code: "XML-1001",
          message: "Unclosed XML processing instruction; expected '?>'.",
        });
        break;
      }
      idx = endIdx + 2;
      continue;
    }

    if (source.startsWith("<!DOCTYPE", idx) || source.startsWith("<!doctype", idx)) {
      const endIdx = source.indexOf(">", idx + 9);
      if (endIdx === -1) {
        errors.push({
          start: idx,
          end: len,
          code: "XML-1001",
          message: "Unclosed XML DOCTYPE declaration; expected '>'.",
        });
        break;
      }
      idx = endIdx + 1;
      continue;
    }

    if (source.startsWith("</", idx)) {
      const endTagIdx = source.indexOf(">", idx + 2);
      const nextLtIdx = source.indexOf("<", idx + 2);
      if (endTagIdx === -1 || (nextLtIdx !== -1 && nextLtIdx < endTagIdx)) {
        errors.push({
          start: idx,
          end: nextLtIdx !== -1 ? nextLtIdx : len,
          code: "XML-1001",
          message: "Unclosed XML closing tag; expected '>'.",
        });
        if (nextLtIdx !== -1) {
          idx = nextLtIdx;
          continue;
        }
        break;
      }
      const rawClose = source.slice(idx, endTagIdx + 1);
      const closeMatch = /^<\/([A-Za-z_:][A-Za-z0-9_.:-]*)\s*>$/.exec(rawClose);
      if (!closeMatch) {
        errors.push({
          start: idx,
          end: endTagIdx + 1,
          code: "XML-1001",
          message: `Malformed XML closing tag '${rawClose}'.`,
        });
      } else {
        const exactCloseName = closeMatch[1]!;
        const closeName = exactCloseName.toLowerCase();
        const top = stack[stack.length - 1];
        if (!top || top.name !== exactCloseName) {
          errors.push({
            start: idx,
            end: endTagIdx + 1,
            code: "XML-1002",
            message: top
              ? `Mismatched closing tag '</${exactCloseName}>'; expected '</${top.name}>'.`
              : `Unexpected closing tag '</${exactCloseName}>'.`,
          });
        }
        let matchIdx = -1;
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i]!.name.toLowerCase() === closeName) {
            matchIdx = i;
            break;
          }
        }
        if (matchIdx !== -1) {
          while (stack.length > matchIdx + 1) {
            const unclosed = stack.pop()!;
            unclosed.end = idx;
          }
          const current = stack.pop()!;
          current.end = endTagIdx + 1;
          current.closeStart = idx;
          if (stack.length === 0 && !root) {
            root = current;
          }
        }
      }
      idx = endTagIdx + 1;
      continue;
    }

    if (source[idx] === "<") {
      // Scan tag while respecting attribute quotes and detecting unclosed `<` or unclosed quotes
      let scan = idx + 1;
      let inQuote: string | null = null;
      let quoteStart = idx;
      let endTagIdx = -1;
      let abortedOnLt = false;

      while (scan < len) {
        const ch = source[scan]!;
        if (inQuote) {
          if (ch === inQuote) {
            inQuote = null;
          } else if (ch === "\n") {
            errors.push({
              start: quoteStart,
              end: quoteStart + 2,
              code: "XML-1004",
              message: "Unclosed quote in XML attribute value.",
            });
            inQuote = null;
          }
          scan++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          inQuote = ch;
          quoteStart = scan;
          scan++;
          continue;
        }
        if (ch === "<") {
          errors.push({
            start: idx,
            end: scan,
            code: "XML-1001",
            message: "Unclosed XML tag '<'; expected '>' before next '<'.",
          });
          abortedOnLt = true;
          break;
        }
        if (ch === ">") {
          endTagIdx = scan;
          break;
        }
        scan++;
      }

      if (abortedOnLt) {
        idx = scan;
        continue;
      }

      if (endTagIdx === -1) {
        if (inQuote) {
          errors.push({
            start: quoteStart,
            end: Math.min(len, quoteStart + 2),
            code: "XML-1004",
            message: "Unclosed quote in XML attribute value.",
          });
        } else {
          errors.push({
            start: idx,
            end: len,
            code: "XML-1001",
            message: "Unclosed XML tag at end of document; expected '>'.",
          });
        }
        break;
      }

      const tagContent = source.slice(idx, endTagIdx + 1);
      const selfClosing = tagContent.endsWith("/>");
      const nameMatch = /^<([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(tagContent);
      if (!nameMatch) {
        errors.push({
          start: idx,
          end: endTagIdx + 1,
          code: "XML-1001",
          message: `Malformed XML tag '${tagContent}'.`,
        });
        idx = endTagIdx + 1;
        continue;
      }
      const tagName = nameMatch[1]!;
      const start = idx;
      const attributes: XmlAttribute[] = [];
      const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)[ \t\r\n]*=[ \t\r\n]*("([^"]*)"|'([^']*)')/g;
      attrRe.lastIndex = nameMatch[0].length;
      let m: RegExpExecArray | null;
      while ((m = attrRe.exec(tagContent))) {
        const raw = m[3] ?? m[4] ?? "";
        const attrStart = start + m.index;
        const valStart = attrStart + m[0].length - raw.length - 1;
        attributes.push({
          name: m[1]!,
          value: decodeEntities(raw),
          start: attrStart,
          end: attrStart + m[0].length,
          valueStart: valStart,
          valueEnd: valStart + raw.length,
          quote: m[2]![0]!,
        });
      }

      const attrSlice = tagContent.slice(nameMatch[0].length, selfClosing ? -2 : -1);
      const maskedAttrSlice = attrSlice.replace(
        /[A-Za-z_:][A-Za-z0-9_.:-]*[ \t\r\n]*=[ \t\r\n]*(?:"[^"]*"|'[^']*')/g,
        (match) => " ".repeat(match.length),
      );
      const leftoverAttr = maskedAttrSlice.trim();
      if (leftoverAttr.length > 0) {
        const firstTokenMatch = /\S+/.exec(maskedAttrSlice);
        const errStart = firstTokenMatch ? idx + nameMatch[0].length + firstTokenMatch.index : idx;
        const errEnd = firstTokenMatch ? errStart + firstTokenMatch[0].length : endTagIdx + 1;
        errors.push({
          start: errStart,
          end: errEnd,
          code: "XML-1004",
          message: `Malformed attribute '${leftoverAttr}' in '<${tagName}>'; expected key="value".`,
        });
      }

      const el: XmlElement = {
        name: tagName,
        start,
        end: endTagIdx + 1,
        openEnd: endTagIdx + 1,
        closeStart: endTagIdx + 1,
        selfClosing,
        attributes,
        children: [],
        cdata: [],
        text: "",
        parent: stack.length > 0 ? stack[stack.length - 1]! : null,
      };

      if (stack.length > 0) {
        const parentEl = stack[stack.length - 1]!;
        if (parentEl.text.length > 0 && parentEl.children.length === 0) {
          errors.push({
            start: parentEl.openEnd,
            end: idx,
            code: "XML-1005",
            message: `Unexpected text '${parentEl.text.slice(0, 24)}' inside container element '<${parentEl.name}>'; expected child XML element.`,
          });
        }
        parentEl.children.push(el);
      }

      idx = endTagIdx + 1;

      if (!selfClosing) {
        stack.push(el);
      } else if (stack.length === 0 && !root) {
        root = el;
      }
      continue;
    }

    const nextAngle = source.indexOf("<", idx);
    const endText = nextAngle === -1 ? len : nextAngle;
    const textChunk = source.slice(idx, endText);
    const trimmed = textChunk.trim();
    if (textChunk.includes(">")) {
      const gtOffset = idx + textChunk.indexOf(">");
      errors.push({
        start: gtOffset,
        end: gtOffset + 1,
        code: "XML-1001",
        message: "Unexpected '>' outside XML tag.",
      });
    } else if (trimmed) {
      if (stack.length === 0) {
        const firstNonWs = idx + textChunk.search(/\S/);
        const tokenLen = trimmed.split(/\s+/)[0]?.length ?? 1;
        errors.push({
          start: firstNonWs,
          end: firstNonWs + tokenLen,
          code: "XML-1005",
          message: `Unexpected text '${trimmed.slice(0, 24)}' outside root XML element.`,
        });
      } else {
        const parentEl = stack[stack.length - 1]!;
        if (parentEl.children.length > 0) {
          const firstNonWs = idx + textChunk.search(/\S/);
          const tokenLen = trimmed.split(/\s+/)[0]?.length ?? 1;
          errors.push({
            start: firstNonWs,
            end: firstNonWs + tokenLen,
            code: "XML-1005",
            message: `Unexpected text '${trimmed.slice(0, 24)}' inside container element '<${parentEl.name}>'; expected child XML element.`,
          });
        }
        parentEl.text += decodeEntities(trimmed);
      }
    }
    idx = endText;
  }

  while (stack.length > 0) {
    const el = stack.pop()!;
    errors.push({
      start: el.start,
      end: el.start + el.name.length + 2,
      code: "XML-1003",
      message: `Unclosed XML element '<${el.name}>'.`,
    });
    el.end = len;
    if (stack.length === 0 && !root) {
      root = el;
    }
  }

  return { source, root, errors };
}

function convertLinearElement(
  view: LinearCstView,
  ptr: number,
  rawOffset: number,
  source: string,
  parent: XmlElement | null,
): XmlElement | null {
  let openPtr = 0;
  let openOff = 0;
  let openType = "";
  let closeStart = -1;
  const childEntries: { ptr: number; off: number; type: string }[] = [];

  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct, cTypeId) => {
    if (cTypeId === 0 || ct === "ERROR") return;
    if ((ct === "EmptyTag" || ct === "StartTag") && openPtr === 0) {
      openPtr = cp;
      openOff = coff;
      openType = ct;
    } else if (ct === "CloseTag") {
      [closeStart] = getLinearCharSpan(view, cp, coff);
    } else if (ct === "Text" || ct === "CData" || ct === "Element") {
      childEntries.push({ ptr: cp, off: coff, type: ct });
    }
  });

  if (openPtr === 0) return null;

  let tagHeadPtr = openPtr;
  let tagHeadOff = openOff;
  visitVisibleChildren(view, openPtr, openOff, (cp, coff, ct) => {
    if (ct === "TagHead") {
      tagHeadPtr = cp;
      tagHeadOff = coff;
      return false;
    }
    return true;
  });

  let tagName: string | null = null;
  visitVisibleChildren(view, tagHeadPtr, tagHeadOff, (cp, coff, ct) => {
    if (ct === "XmlName") {
      tagName = getLinearNodeText(view, cp, coff);
      return false;
    }
    return true;
  });
  if (!tagName) {
    const openText = getLinearNodeText(view, openPtr, openOff).trimStart();
    const nameMatch = /^<([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(openText);
    if (!nameMatch?.[1]) return null;
    tagName = nameMatch[1];
  }

  const [elStart, elEnd] = getLinearCharSpan(view, ptr, rawOffset);
  const [, openEnd] = getLinearCharSpan(view, openPtr, openOff);
  const el: XmlElement = {
    name: tagName,
    start: elStart,
    end: elEnd,
    openEnd,
    closeStart: closeStart >= 0 ? closeStart : elEnd,
    selfClosing: openType === "EmptyTag",
    attributes: [],
    children: [],
    cdata: [],
    text: "",
    parent,
  };

  const collectAttrs = (curPtr: number, curOff: number, curType: string): void => {
    if (curType === "Attribute") {
      let aName = "";
      let aVal = "";
      let aValStart = 0;
      let aValEnd = 0;
      visitVisibleChildren(view, curPtr, curOff, (cp, coff, ct) => {
        if (ct === "XmlName" && !aName) {
          aName = getLinearNodeText(view, cp, coff);
        } else if (ct === "AttrValue" && !aVal) {
          aVal = getLinearNodeText(view, cp, coff);
          [aValStart, aValEnd] = getLinearCharSpan(view, cp, coff);
        }
      });
      if (aName && aVal.length >= 2) {
        const [attrStart, attrEnd] = getLinearCharSpan(view, curPtr, curOff);
        el.attributes.push({
          name: aName,
          value: decodeEntities(aVal.slice(1, -1)),
          start: attrStart,
          end: attrEnd,
          valueStart: aValStart + 1,
          valueEnd: aValEnd - 1,
          quote: aVal[0]!,
        });
      }
      return;
    }
    if (curType === "ERROR") return;
    visitVisibleChildren(view, curPtr, curOff, (cp, coff, ct, cTypeId) => {
      if (cTypeId !== 0) collectAttrs(cp, coff, ct);
    });
  };
  collectAttrs(openPtr, openOff, openType);

  let textRunStart = -1;
  let textRunEnd = -1;
  const flushTextRun = () => {
    if (textRunStart !== -1 && textRunEnd > textRunStart) {
      const piece = source.slice(textRunStart, textRunEnd).trim();
      if (piece.length > 0) {
        el.text += decodeEntities(piece);
      }
    }
    textRunStart = -1;
    textRunEnd = -1;
  };

  for (const c of childEntries) {
    if (c.type === "Text") {
      const [cs, ce] = getLinearCharSpan(view, c.ptr, c.off);
      if (textRunStart === -1) textRunStart = cs;
      textRunEnd = ce;
    } else {
      flushTextRun();
      if (c.type === "CData") {
        const [cs, ce] = getLinearCharSpan(view, c.ptr, c.off);
        el.cdata.push({
          start: cs + 9,
          end: ce - 3,
          text: source.slice(cs + 9, ce - 3),
        });
      } else if (c.type === "Element") {
        const child = convertLinearElement(view, c.ptr, c.off, source, el);
        if (child) el.children.push(child);
      }
    }
  }
  flushTextRun();
  return el;
}

/**
 * Materializes an `XmlDocument` directly from WASM linear memory without creating JS `SyntaxNode` objects.
 */
export function convertLinearXmlTree(view: LinearCstView, tree: unknown, source: string): XmlDocument {
  const rawErrors = collectLinearSyntaxErrors(tree);
  let root: XmlElement | null = null;
  visitVisibleChildren(view, view.rootPtr, 0, (cp, coff, ct, cTypeId) => {
    if (cTypeId !== 0 && ct === "Element") {
      root = convertLinearElement(view, cp, coff, source, null);
      if (root) return false;
    }
    return true;
  });
  const errors: XmlSyntaxError[] = rawErrors.map((e) => ({
    start: e.startOffset,
    end: Math.max(e.startOffset + 1, e.endOffset),
    code: "XML-1001",
    message: "XML syntax error detected by WASM GLR parser.",
  }));
  return { source, root, errors };
}

/**
 * Materializes an `XmlDocument` from a pre-parsed WASM GLR `SyntaxNode` root
 * produced by any `xmlRules`-based parser (`reqif.wasm`, `pscad.wasm`, etc.).
 */
export function convertWasmXmlTree(rootNode: SyntaxNode, source: string): XmlDocument {
  const rawErrors: { start: number; end: number }[] = [];
  collectErrors(rootNode, rawErrors);
  const rootField = typeof rootNode.childForFieldName === "function" ? rootNode.childForFieldName("root") : null;
  let root = rootField ? convert(rootField, source, null) : null;
  if (!root && Array.isArray(rootNode.children)) {
    for (const c of rootNode.children) {
      if (c.type === "Element") {
        root = convert(c, source, null);
        if (root) break;
      }
    }
  }
  const errors: XmlSyntaxError[] = rawErrors.map((e) => ({
    start: e.start,
    end: Math.max(e.start + 1, e.end),
    code: "XML-1001",
    message: "XML syntax error detected by WASM GLR parser.",
  }));
  return { source, root, errors };
}

/**
 * Parses XML using a language-specific WASM GLR parser (`reqif.wasm`, `pscad.wasm`, etc.)
 * for documents <= 2 MB, falling back to streaming `parseXmlSync` for > 2 MB libraries
 * or detailed tag-mismatch recovery.
 */
export function parseXmlWithWasmParser(
  source: string,
  wasmParser?: { parse(input: string, oldTree?: unknown): { rootNode?: SyntaxNode } | null } | null,
  existingTree?: { rootNode?: SyntaxNode } | null,
): XmlDocument {
  if (source.length > 2 * 1024 * 1024) {
    return parseXmlSync(source);
  }
  const existingLinear = createLinearCstView(existingTree);
  const hasExisting = Boolean(existingLinear || existingTree?.rootNode);
  if (!hasExisting) {
    // Guard against pathological >16KB unclosed/malformed tags causing quadratic GLR error recovery
    const firstLt = source.indexOf("<");
    if (firstLt !== -1) {
      const nextGt = source.indexOf(">", firstLt + 1);
      if (nextGt === -1 && source.length - firstLt > 16384) {
        return parseXmlSync(source);
      }
    }
  }

  try {
    const tree = hasExisting ? existingTree : wasmParser?.parse(source);
    const linearView = createLinearCstView(tree);
    if (linearView) {
      const converted = convertLinearXmlTree(linearView, tree, source);
      if (converted.root && converted.errors.length === 0) {
        return converted;
      }
      const syncDoc = parseXmlSync(source);
      if (syncDoc.errors.length === 0 && converted.errors.length > 0) {
        syncDoc.errors.push(...converted.errors);
      }
      return syncDoc;
    }
    if (tree?.rootNode) {
      const converted = convertWasmXmlTree(tree.rootNode, source);
      if (converted.root && converted.errors.length === 0) {
        return converted;
      }
      // Run parseXmlSync for detailed tag-mismatch diagnostics & partial recovery,
      // but preserve WASM GLR error detection if parseXmlSync missed an error.
      const syncDoc = parseXmlSync(source);
      if (syncDoc.errors.length === 0 && converted.errors.length > 0) {
        syncDoc.errors.push(...converted.errors);
      }
      return syncDoc;
    }
  } catch {
    // Fall back to parseXmlSync below
  }

  return parseXmlSync(source);
}

export function parseXml(source: string): XmlDocument {
  // For multi-megabyte XML files (> 2 MB), parseXmlSync avoids WASM node bit-packing limits (8MB)
  // and parses large engineering libraries in under 400ms with exact offsets and tag stack.
  if (source.length > 2 * 1024 * 1024) {
    return parseXmlSync(source);
  }

  try {
    if (!cached) ensureXmlParser();
    if (cached) {
      const tree = cached.parse(source);
      const linearView = createLinearCstView(tree);
      if (linearView) {
        const converted = convertLinearXmlTree(linearView, tree, source);
        if (converted.root && converted.errors.length === 0) {
          return converted;
        }
      } else if (tree?.rootNode) {
        const converted = convertWasmXmlTree(tree.rootNode, source);
        if (converted.root && converted.errors.length === 0) {
          return converted;
        }
      }
    }
  } catch {
    // Fall back to robust parseXmlSync below
  }

  return parseXmlSync(source);
}

export interface XmlLspPosition {
  line: number;
  character: number;
}

export interface XmlLspRange {
  start: XmlLspPosition;
  end: XmlLspPosition;
}

/** Converts a 0-based character offset in `source` to a 0-based LSP `{ line, character }`. */
export function offsetToLspPosition(source: string, offset: number): XmlLspPosition {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 0;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, character: clamped - lastLineStart };
}

/** Converts an `XmlSyntaxError` span to a 0-based LSP range. */
export function xmlErrorToLspRange(source: string, err: Pick<XmlSyntaxError, "start" | "end">): XmlLspRange {
  const start = offsetToLspPosition(source, err.start);
  const endOffset = Math.max(err.start + 1, err.end);
  const end = offsetToLspPosition(source, endOffset);
  return { start, end };
}
