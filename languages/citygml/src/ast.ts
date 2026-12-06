// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers, CityGML 2.0/3.0 XML document AST representation,
 * and CAD geometry summary projection.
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

export const CITYGML_VALID_LOD_SOLIDS = ["lod1Solid", "lod2Solid", "lod3Solid", "lod4Solid"] as const;

export type CityGmlValidLodSolid = (typeof CITYGML_VALID_LOD_SOLIDS)[number];

export const CITYGML_CORE_ELEMENTS = [
  "CityModel",
  "cityObjectMember",
  "Building",
  "measuredHeight",
  "lod1Solid",
  "lod2Solid",
  "lod3Solid",
  "lod4Solid",
  "Solid",
  "CompositeSurface",
  "surfaceMember",
  "Polygon",
  "exterior",
  "interior",
  "LinearRing",
  "posList",
  "pos",
  "name",
  "yearOfConstruction",
  "roofType",
  "RoofSurface",
  "WallSurface",
  "GroundSurface",
  "boundedBy",
] as const;

export interface CityGmlAttribute {
  readonly name: string;
  readonly value: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export interface CityGmlTextNode {
  readonly kind: "text";
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CityGmlElementNode {
  readonly kind: "element";
  readonly tagName: string;
  readonly localName: string;
  readonly closeTagName?: string | undefined;
  readonly selfClosing: boolean;
  readonly attributes: CityGmlAttribute[];
  readonly children: Array<CityGmlElementNode | CityGmlTextNode>;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly openTagEndOffset: number;
}

export interface CityGmlMismatchedTag {
  readonly openName: string;
  readonly closeName: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CityGmlDocumentModel {
  readonly roots: CityGmlElementNode[];
  readonly parseErrors: Array<{ message: string; startOffset: number; endOffset: number }>;
  readonly mismatchedTags: readonly CityGmlMismatchedTag[];
}

export interface CityGmlBoundingBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

export interface CityGmlBuildingCadSummary {
  readonly id: string;
  readonly name?: string | undefined;
  readonly measuredHeight?: number | undefined;
  readonly lodLevels: readonly number[];
  readonly polygonCount: number;
  readonly boundingBox: CityGmlBoundingBox | null;
  readonly footprintArea: number;
  readonly estimatedVolume: number;
}

export interface CityGmlCadSummary {
  readonly buildings: readonly CityGmlBuildingCadSummary[];
  readonly totalBuildingCount: number;
  readonly totalPolygonCount: number;
  readonly globalBoundingBox: CityGmlBoundingBox | null;
  readonly totalEstimatedVolume: number;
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

function collectAttributesInTagHead(tagHead: GenericSyntaxNode, sourceText?: string): CityGmlAttribute[] {
  const attrs: CityGmlAttribute[] = [];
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
): Array<CityGmlElementNode | CityGmlTextNode> {
  const out: Array<CityGmlElementNode | CityGmlTextNode> = [];
  const walk = (n: GenericSyntaxNode, isRoot: boolean): void => {
    if (!isRoot && (n.type === "EmptyTag" || n.type === "StartTag" || n.type === "CloseTag")) {
      return;
    }
    if (!isRoot && n.type === "Element") {
      const el = cstElementToCityGml(n, sourceText);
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
      const textVal = decodeXmlEntities(getText(n, sourceText));
      const prev = out[out.length - 1];
      if (prev && prev.kind === "text") {
        const gap =
          sourceText !== undefined && sp.startOffset > prev.endOffset
            ? sourceText.slice(prev.endOffset, sp.startOffset)
            : " ";
        out[out.length - 1] = {
          kind: "text",
          text: prev.text + gap + textVal,
          startOffset: prev.startOffset,
          endOffset: sp.endOffset,
        };
      } else {
        out.push({
          kind: "text",
          text: textVal,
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

export function cstElementToCityGml(node: GenericSyntaxNode, sourceText?: string): CityGmlElementNode | null {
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
 * Converts a parsed `@modelscript/citygml` WASM GLR CST into a structured `CityGmlDocumentModel`.
 */
export function cstToCityGmlDocument(rootNode: GenericSyntaxNode, sourceText?: string): CityGmlDocumentModel {
  const roots: CityGmlElementNode[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const sp = spanOf(n);
      parseErrors.push({
        message: `CityGML XML syntax error near '${getText(n, sourceText).slice(0, 32)}'.`,
        ...sp,
      });
    }
    if (n.type === "Element") {
      const el = cstElementToCityGml(n, sourceText);
      if (el) roots.push(el);
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  return { roots, parseErrors, mismatchedTags: [] };
}

function parseXmlAttributesInSlice(source: string, start: number, end: number): CityGmlAttribute[] {
  const attrs: CityGmlAttribute[] = [];
  let i = start;
  while (i < end) {
    while (i < end && /\s/.test(source.charAt(i))) i++;
    if (i >= end) break;
    const attrStart = i;
    const nameMatch = /^[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(source.slice(i, end));
    if (!nameMatch) break;
    const name = nameMatch[0];
    i += name.length;
    while (i < end && /\s/.test(source.charAt(i))) i++;
    if (i >= end || source.charAt(i) !== "=") continue;
    i++;
    while (i < end && /\s/.test(source.charAt(i))) i++;
    if (i >= end) break;
    const quote = source.charAt(i);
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
    const ch = source.charAt(i);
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
 * Lossless pure-TS CityGML XML parser with exact character offsets and mismatch recovery.
 */
export function parseCityGmlXml(source: string): CityGmlDocumentModel {
  const roots: CityGmlElementNode[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];
  const mismatchedTags: CityGmlMismatchedTag[] = [];

  interface OpenFrame {
    tagName: string;
    attributes: CityGmlAttribute[];
    children: Array<CityGmlElementNode | CityGmlTextNode>;
    startOffset: number;
    openTagEndOffset: number;
  }

  const stack: OpenFrame[] = [];
  const len = source.length;
  let i = 0;

  const pushNode = (node: CityGmlElementNode | CityGmlTextNode): void => {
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
        message: `CityGML XML syntax error near '${source.slice(lt, Math.min(len, lt + 32))}'.`,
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
          if (stack[k]?.tagName === closeName) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx !== -1) {
          while (stack.length - 1 >= matchIdx) {
            const popped = stack.pop();
            if (!popped) break;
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
    const tagName = nameMatch?.[1];
    if (!tagName) {
      parseErrors.push({
        message: `CityGML XML syntax error near '${source.slice(lt, gt + 1)}'.`,
        startOffset: lt,
        endOffset: gt + 1,
      });
      i = gt + 1;
      continue;
    }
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
    const unclosed = stack.pop();
    if (!unclosed) break;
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

export function getAttr(el: CityGmlElementNode, name: string): CityGmlAttribute | undefined {
  return el.attributes.find((a) => a.name === name);
}

export function collectElementText(el: CityGmlElementNode): string {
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

export interface ParsedPosListResult {
  readonly values: readonly number[];
  readonly invalidTokens: readonly string[];
}

/**
 * Parses whitespace-delimited coordinate tokens from `<posList>` or `<pos>`.
 */
export function parsePosListCoordinates(rawText: string): ParsedPosListResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { values: [], invalidTokens: [] };
  }
  const tokens = trimmed.split(/\s+/);
  const values: number[] = [];
  const invalidTokens: string[] = [];
  for (const tok of tokens) {
    const num = Number(tok);
    if (Number.isFinite(num)) {
      values.push(num);
    } else {
      invalidTokens.push(tok);
    }
  }
  return { values, invalidTokens };
}

function walkElements(root: CityGmlElementNode, visitor: (el: CityGmlElementNode) => void): void {
  visitor(root);
  for (const ch of root.children) {
    if (ch.kind === "element") {
      walkElements(ch, visitor);
    }
  }
}

function computePolygon2dArea(coords: readonly number[]): number {
  if (coords.length < 9 || coords.length % 3 !== 0) return 0;
  const vertexCount = coords.length / 3;
  let sum = 0;
  for (let i = 0; i < vertexCount - 1; i++) {
    const x1 = coords[i * 3] ?? 0;
    const y1 = coords[i * 3 + 1] ?? 0;
    const x2 = coords[(i + 1) * 3] ?? 0;
    const y2 = coords[(i + 1) * 3 + 1] ?? 0;
    sum += x1 * y2 - x2 * y1;
  }
  const lastX = coords[(vertexCount - 1) * 3] ?? 0;
  const lastY = coords[(vertexCount - 1) * 3 + 1] ?? 0;
  const firstX = coords[0] ?? 0;
  const firstY = coords[1] ?? 0;
  sum += lastX * firstY - firstX * lastY;
  return Math.abs(sum) * 0.5;
}

function makeBoundingBox(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): CityGmlBoundingBox {
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

/**
 * CAD Bridge helper projecting CityGML `<Building>` elements into bounding boxes,
 * LoD levels, polygon counts, footprint areas, and volume estimates.
 */
export function projectCityGmlToCadSummary(source: string): CityGmlCadSummary {
  const doc = parseCityGmlXml(source);
  const buildingNodes: CityGmlElementNode[] = [];
  for (const root of doc.roots) {
    walkElements(root, (el) => {
      if (el.localName === "Building") {
        buildingNodes.push(el);
      }
    });
  }

  let globalMinX = Number.POSITIVE_INFINITY;
  let globalMinY = Number.POSITIVE_INFINITY;
  let globalMinZ = Number.POSITIVE_INFINITY;
  let globalMaxX = Number.NEGATIVE_INFINITY;
  let globalMaxY = Number.NEGATIVE_INFINITY;
  let globalMaxZ = Number.NEGATIVE_INFINITY;
  let hasGlobalPoints = false;

  const buildings: CityGmlBuildingCadSummary[] = buildingNodes.map((bldg, index) => {
    const id = getAttr(bldg, "gml:id")?.value ?? getAttr(bldg, "id")?.value ?? `building_${index + 1}`;
    let name: string | undefined;
    let measuredHeight: number | undefined;
    const lodSet = new Set<number>();
    let polygonCount = 0;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    let hasPoints = false;

    let bestBaseZ = Number.POSITIVE_INFINITY;
    let bestBaseArea = 0;

    walkElements(bldg, (el) => {
      if (!name && el.localName === "name") {
        const text = collectElementText(el);
        if (text) name = text;
      } else if (el.localName === "measuredHeight") {
        const parsed = Number(collectElementText(el));
        if (Number.isFinite(parsed)) {
          measuredHeight = parsed;
        }
      } else if (el.localName === "Polygon") {
        polygonCount++;
      }

      const lodMatch = /^lod([0-4])(?:Solid|MultiSurface|Geometry|FootPrint|RoofEdge)$/i.exec(el.localName);
      if (lodMatch?.[1]) {
        lodSet.add(Number.parseInt(lodMatch[1], 10));
      }

      if (el.localName === "posList" || el.localName === "pos") {
        const parsed = parsePosListCoordinates(collectElementText(el));
        if (parsed.invalidTokens.length === 0 && parsed.values.length >= 3 && parsed.values.length % 3 === 0) {
          let polyMinZ = Number.POSITIVE_INFINITY;
          for (let k = 0; k < parsed.values.length; k += 3) {
            const x = parsed.values[k] ?? 0;
            const y = parsed.values[k + 1] ?? 0;
            const z = parsed.values[k + 2] ?? 0;
            hasPoints = true;
            hasGlobalPoints = true;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (z < minZ) minZ = z;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            if (z > maxZ) maxZ = z;
            if (x < globalMinX) globalMinX = x;
            if (y < globalMinY) globalMinY = y;
            if (z < globalMinZ) globalMinZ = z;
            if (x > globalMaxX) globalMaxX = x;
            if (y > globalMaxY) globalMaxY = y;
            if (z > globalMaxZ) globalMaxZ = z;
            if (z < polyMinZ) polyMinZ = z;
          }
          if (el.localName === "posList") {
            const area = computePolygon2dArea(parsed.values);
            if (area > 0 && (polyMinZ < bestBaseZ || (Math.abs(polyMinZ - bestBaseZ) < 1e-6 && area > bestBaseArea))) {
              bestBaseZ = polyMinZ;
              bestBaseArea = area;
            }
          }
        }
      }
    });

    const boundingBox = hasPoints ? makeBoundingBox(minX, minY, minZ, maxX, maxY, maxZ) : null;
    const bboxFootprint = boundingBox ? boundingBox.size[0] * boundingBox.size[1] : 0;
    const footprintArea = bestBaseArea > 0 ? bestBaseArea : bboxFootprint;
    const effectiveHeight =
      measuredHeight !== undefined && measuredHeight > 0 ? measuredHeight : boundingBox ? boundingBox.size[2] : 0;
    const estimatedVolume = footprintArea * Math.max(0, effectiveHeight);

    return {
      id,
      name,
      measuredHeight,
      lodLevels: [...lodSet].sort((a, b) => a - b),
      polygonCount,
      boundingBox,
      footprintArea,
      estimatedVolume,
    };
  });

  const totalPolygonCount = buildings.reduce((acc, b) => acc + b.polygonCount, 0);
  const totalEstimatedVolume = buildings.reduce((acc, b) => acc + b.estimatedVolume, 0);
  const globalBoundingBox = hasGlobalPoints
    ? makeBoundingBox(globalMinX, globalMinY, globalMinZ, globalMaxX, globalMaxY, globalMaxZ)
    : null;

  return {
    buildings,
    totalBuildingCount: buildings.length,
    totalPolygonCount,
    globalBoundingBox,
    totalEstimatedVolume,
  };
}
