// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectElementText,
  cstToTeiDocument,
  getAttrValue,
  parseTeiXml,
  type GenericSyntaxNode,
  type TeiDocumentModel,
  type TeiElementNode,
} from "./ast.js";

export type TeiStandoffLayer = "structure" | "layout" | "editorial" | "named-entities" | "other";

export interface TeiStandoffSpan {
  readonly id: string;
  readonly layer: TeiStandoffLayer;
  readonly tag: string;
  readonly start: number;
  readonly end: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly text: string;
  readonly attributes: Readonly<Record<string, string>>;
}

export interface StandoffArenaTarget {
  setText?(text: string): unknown;
  addLayer?(name: string): unknown;
  addSpan?(span: {
    id?: string;
    layer: string;
    tag: string;
    start: number;
    end: number;
    attributes?: Record<string, string>;
  }): unknown;
}

export interface TeiStandoffLoweringResult {
  readonly text: string;
  readonly layers: Readonly<Record<TeiStandoffLayer, TeiStandoffSpan[]>>;
  readonly spans: readonly TeiStandoffSpan[];
  readonly triples: readonly CidocTriple[];
  populateArena(arena: StandoffArenaTarget): void;
}

export interface TeiStandoffOptions {
  /** Normalize runs of whitespace inside plain text output (default: true). */
  normalizeWhitespace?: boolean | undefined;
  /** Optional base URI for generated CIDOC-CRM triples (default: `"urn:tei:"`). */
  baseUri?: string | undefined;
}

export interface CidocTriple {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly objectType: "iri" | "literal";
  readonly datatype?: string | undefined;
  readonly language?: string | undefined;
}

export interface TeiCidocOptions {
  /** Base URI prefix for generated entity IRIs (default: `"urn:tei:"`). */
  baseUri?: string | undefined;
}

const STRUCTURE_TAGS = new Set(["TEI", "text", "front", "body", "back", "div", "ab", "p", "lg", "l", "head", "note"]);
const LAYOUT_TAGS = new Set(["lb", "pb", "cb", "fw", "milestone"]);
const EDITORIAL_TAGS = new Set([
  "app",
  "lem",
  "rdg",
  "supplied",
  "gap",
  "del",
  "add",
  "corr",
  "sic",
  "orig",
  "reg",
  "unclear",
  "ex",
  "expan",
  "abbr",
]);
const NAMED_ENTITY_TAGS = new Set(["persName", "placeName", "orgName", "date", "rs", "name"]);

function classifyLayer(localName: string): TeiStandoffLayer {
  if (STRUCTURE_TAGS.has(localName)) return "structure";
  if (LAYOUT_TAGS.has(localName)) return "layout";
  if (EDITORIAL_TAGS.has(localName)) return "editorial";
  if (NAMED_ENTITY_TAGS.has(localName)) return "named-entities";
  return "other";
}

function attrsToRecord(el: TeiElementNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attr of el.attributes) {
    out[attr.name] = attr.value;
  }
  return out;
}

function findElementsByLocalName(roots: TeiElementNode[], localName: string): TeiElementNode[] {
  const out: TeiElementNode[] = [];
  const walk = (el: TeiElementNode): void => {
    if (el.localName === localName) {
      out.push(el);
    }
    for (const ch of el.children) {
      if (ch.kind === "element") walk(ch);
    }
  };
  for (const r of roots) walk(r);
  return out;
}

function normalizeInlineText(raw: string): string {
  return raw.replace(/[ \t\r\n]+/g, " ");
}

/**
 * Lowers a `TeiDocumentModel` into normalized plain text, overlapping standoff annotation
 * spans (`structure`, `layout`, `editorial`, `named-entities`), and CIDOC-CRM triples.
 */
export function lowerTeiModelToStandoffSpans(
  doc: TeiDocumentModel,
  options: TeiStandoffOptions = {},
): TeiStandoffLoweringResult {
  const normalizeWs = options.normalizeWhitespace ?? true;
  const textRoots = findElementsByLocalName(doc.roots, "text");
  const extractionRoots = textRoots.length > 0 ? textRoots : doc.roots;

  let textBuf = "";
  const spans: TeiStandoffSpan[] = [];
  let spanCounter = 0;

  const appendText = (chunk: string): void => {
    if (!chunk) return;
    if (!normalizeWs) {
      textBuf += chunk;
      return;
    }
    const normalized = normalizeInlineText(chunk);
    if (textBuf.length === 0) {
      textBuf += normalized.replace(/^ +/, "");
    } else if (textBuf.endsWith(" ") || textBuf.endsWith("\n")) {
      textBuf += normalized.replace(/^ +/, "");
    } else {
      textBuf += normalized;
    }
  };

  const emitBlockBreakIfNeeded = (): void => {
    if (textBuf.length > 0 && !textBuf.endsWith("\n")) {
      textBuf = textBuf.replace(/ +$/, "") + "\n";
    }
  };

  const visitElement = (el: TeiElementNode): void => {
    const name = el.localName;
    if (name === "teiHeader") return;

    // Special critical apparatus handling: emit <lem> (or first <rdg>) into base text,
    // and anchor variant <rdg> spans to the lemma span range.
    if (name === "app") {
      const appStart = textBuf.length;
      const lem = el.children.find((c): c is TeiElementNode => c.kind === "element" && c.localName === "lem");
      const rdgs = el.children.filter((c): c is TeiElementNode => c.kind === "element" && c.localName === "rdg");
      const primary = lem ?? rdgs[0];

      if (primary) {
        const primStart = textBuf.length;
        for (const ch of primary.children) {
          if (ch.kind === "text") appendText(ch.text);
          else visitElement(ch);
        }
        const primEnd = textBuf.length;
        spans.push({
          id: getAttrValue(primary, "xml:id") ?? `span-${++spanCounter}`,
          layer: "editorial",
          tag: primary.localName,
          start: primStart,
          end: primEnd,
          sourceStart: primary.startOffset,
          sourceEnd: primary.endOffset,
          text: textBuf.slice(primStart, primEnd),
          attributes: attrsToRecord(primary),
        });
      }

      const appEnd = textBuf.length;
      for (const rdg of rdgs) {
        if (rdg === primary) continue;
        const rdgText = normalizeInlineText(collectElementText(rdg)).trim();
        spans.push({
          id: getAttrValue(rdg, "xml:id") ?? `span-${++spanCounter}`,
          layer: "editorial",
          tag: "rdg",
          start: appStart,
          end: appEnd,
          sourceStart: rdg.startOffset,
          sourceEnd: rdg.endOffset,
          text: rdgText,
          attributes: attrsToRecord(rdg),
        });
      }

      spans.push({
        id: getAttrValue(el, "xml:id") ?? `span-${++spanCounter}`,
        layer: "editorial",
        tag: "app",
        start: appStart,
        end: appEnd,
        sourceStart: el.startOffset,
        sourceEnd: el.endOffset,
        text: textBuf.slice(appStart, appEnd),
        attributes: attrsToRecord(el),
      });
      return;
    }

    const isBlock = name === "p" || name === "ab" || name === "l" || name === "head";
    if (isBlock && textBuf.length > 0 && !textBuf.endsWith("\n")) {
      emitBlockBreakIfNeeded();
    }

    if (name === "lb") {
      const breakAttr = getAttrValue(el, "break");
      if (breakAttr !== "no" && textBuf.length > 0 && !textBuf.endsWith(" ") && !textBuf.endsWith("\n")) {
        textBuf += " ";
      }
      const pos = textBuf.length;
      spans.push({
        id: getAttrValue(el, "xml:id") ?? `span-${++spanCounter}`,
        layer: "layout",
        tag: "lb",
        start: pos,
        end: pos,
        sourceStart: el.startOffset,
        sourceEnd: el.endOffset,
        text: "",
        attributes: attrsToRecord(el),
      });
      return;
    }

    const spanStart = textBuf.length;
    for (const ch of el.children) {
      if (ch.kind === "text") {
        appendText(ch.text);
      } else {
        visitElement(ch);
      }
    }
    if (isBlock) {
      textBuf = textBuf.replace(/ +$/, "");
    }
    const spanEnd = textBuf.length;

    const layer = classifyLayer(name);
    spans.push({
      id: getAttrValue(el, "xml:id") ?? `span-${++spanCounter}`,
      layer,
      tag: name,
      start: spanStart,
      end: spanEnd,
      sourceStart: el.startOffset,
      sourceEnd: el.endOffset,
      text: textBuf.slice(spanStart, spanEnd),
      attributes: attrsToRecord(el),
    });

    if (isBlock && spanEnd > spanStart) {
      emitBlockBreakIfNeeded();
    }
  };

  for (const root of extractionRoots) {
    visitElement(root);
  }

  const finalText = normalizeWs ? textBuf.trimEnd() : textBuf;
  // Clamp any trailing span end offsets if trailing whitespace/newlines were trimmed
  const clampedSpans: TeiStandoffSpan[] = spans.map((sp) => {
    const start = Math.min(sp.start, finalText.length);
    const end = Math.min(sp.end, finalText.length);
    return {
      ...sp,
      start,
      end,
      text: sp.tag === "rdg" && sp.text !== finalText.slice(start, end) ? sp.text : finalText.slice(start, end),
    };
  });

  const layers: Record<TeiStandoffLayer, TeiStandoffSpan[]> = {
    structure: [],
    layout: [],
    editorial: [],
    "named-entities": [],
    other: [],
  };
  for (const sp of clampedSpans) {
    layers[sp.layer].push(sp);
  }

  const triples = extractTeiModelCidocTriples(doc, { baseUri: options.baseUri });

  return {
    text: finalText,
    layers,
    spans: clampedSpans,
    triples,
    populateArena(arena: StandoffArenaTarget): void {
      arena.setText?.(finalText);
      const layerKeys: TeiStandoffLayer[] = ["structure", "layout", "editorial", "named-entities", "other"];
      for (const layerName of layerKeys) {
        arena.addLayer?.(layerName);
      }
      for (const sp of clampedSpans) {
        arena.addSpan?.({
          id: sp.id,
          layer: sp.layer,
          tag: sp.tag,
          start: sp.start,
          end: sp.end,
          attributes: { ...sp.attributes },
        });
      }
    },
  };
}

/**
 * Lowers raw TEI P5 / EpiDoc XML source into plain text and overlapping standoff annotation layers.
 */
export function lowerTeiToStandoffSpans(source: string, options: TeiStandoffOptions = {}): TeiStandoffLoweringResult {
  return lowerTeiModelToStandoffSpans(parseTeiXml(source), options);
}

/**
 * Lowers a parsed `@modelscript/tei` WASM GLR CST into plain text and overlapping standoff annotation layers.
 */
export function lowerTeiCstToStandoffSpans(
  rootNode: GenericSyntaxNode,
  sourceText?: string,
  options: TeiStandoffOptions = {},
): TeiStandoffLoweringResult {
  return lowerTeiModelToStandoffSpans(cstToTeiDocument(rootNode, sourceText), options);
}

/**
 * Lowers TEI P5 / EpiDoc XML source and optionally populates a `StandoffGraphArena`-compatible target.
 */
export function lowerTeiToStandoffArena(
  source: string,
  targetArena?: StandoffArenaTarget,
  options: TeiStandoffOptions = {},
): TeiStandoffLoweringResult {
  const result = lowerTeiToStandoffSpans(source, options);
  if (targetArena) {
    result.populateArena(targetArena);
  }
  return result;
}

const CRM_NS = "http://www.cidoc-crm.org/cidoc-crm/";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";

function slugifyId(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "item"
  );
}

function resolveEntityUri(el: TeiElementNode, prefix: string, baseUri: string, fallbackIndex: number): string {
  const ref = getAttrValue(el, "ref");
  if (ref) {
    const first = ref.trim().split(/\s+/)[0] ?? "";
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(first)) {
      return first;
    }
    if (first.startsWith("#") && first.length > 1) {
      return `${baseUri}id/${first.slice(1)}`;
    }
  }
  const xmlId = getAttrValue(el, "xml:id") ?? getAttrValue(el, "id");
  if (xmlId && xmlId.trim().length > 0) {
    return `${baseUri}id/${xmlId.trim()}`;
  }
  const text = normalizeInlineText(collectElementText(el)).trim();
  if (text.length > 0) {
    return `${baseUri}${prefix}/${slugifyId(text)}`;
  }
  return `${baseUri}${prefix}/${fallbackIndex}`;
}

/**
 * Extracts CIDOC-CRM-aligned RDF triples from a `TeiDocumentModel` for persons (`E21_Person`),
 * places (`E53_Place`), dates (`E52_Time-Span`), and manuscript witnesses (`E22_Human-Made_Object`).
 */
export function extractTeiModelCidocTriples(doc: TeiDocumentModel, options: TeiCidocOptions = {}): CidocTriple[] {
  const baseUri = options.baseUri ?? "urn:tei:";
  const triples: CidocTriple[] = [];
  const docSubject = `${baseUri}document`;

  triples.push({
    subject: docSubject,
    predicate: RDF_TYPE,
    object: `${CRM_NS}E33_Linguistic_Object`,
    objectType: "iri",
  });

  const titles = findElementsByLocalName(doc.roots, "title");
  if (titles.length > 0) {
    const titleText = normalizeInlineText(collectElementText(titles[0]!)).trim();
    if (titleText.length > 0) {
      triples.push({
        subject: docSubject,
        predicate: RDFS_LABEL,
        object: titleText,
        objectType: "literal",
        datatype: XSD_STRING,
      });
    }
  }

  let entityCounter = 0;
  const emittedTypes = new Set<string>();
  const addType = (subj: string, crmClass: string): void => {
    const key = `${subj}|${crmClass}`;
    if (emittedTypes.has(key)) return;
    emittedTypes.add(key);
    triples.push({
      subject: subj,
      predicate: RDF_TYPE,
      object: `${CRM_NS}${crmClass}`,
      objectType: "iri",
    });
  };

  const walk = (el: TeiElementNode): void => {
    const name = el.localName;
    if (name === "persName") {
      const subj = resolveEntityUri(el, "person", baseUri, ++entityCounter);
      const label = normalizeInlineText(collectElementText(el)).trim();
      addType(subj, "E21_Person");
      if (label) {
        triples.push({
          subject: subj,
          predicate: RDFS_LABEL,
          object: label,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      triples.push({
        subject: docSubject,
        predicate: `${CRM_NS}P67_refers_to`,
        object: subj,
        objectType: "iri",
      });
    } else if (name === "placeName") {
      const subj = resolveEntityUri(el, "place", baseUri, ++entityCounter);
      const label = normalizeInlineText(collectElementText(el)).trim();
      addType(subj, "E53_Place");
      if (label) {
        triples.push({
          subject: subj,
          predicate: RDFS_LABEL,
          object: label,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      triples.push({
        subject: docSubject,
        predicate: `${CRM_NS}P67_refers_to`,
        object: subj,
        objectType: "iri",
      });
    } else if (name === "date") {
      const when = getAttrValue(el, "when");
      const notBefore = getAttrValue(el, "notBefore") ?? getAttrValue(el, "from");
      const notAfter = getAttrValue(el, "notAfter") ?? getAttrValue(el, "to");
      const label = normalizeInlineText(collectElementText(el)).trim();
      const idSlug = when ?? (notBefore || notAfter ? `${notBefore ?? ""}..${notAfter ?? ""}` : slugifyId(label));
      const subj = `${baseUri}timespan/${idSlug || String(++entityCounter)}`;
      addType(subj, "E52_Time-Span");
      if (label) {
        triples.push({
          subject: subj,
          predicate: RDFS_LABEL,
          object: label,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      if (when) {
        triples.push({
          subject: subj,
          predicate: `${CRM_NS}P82_at_some_time_within`,
          object: when,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      if (notBefore) {
        triples.push({
          subject: subj,
          predicate: `${CRM_NS}P82a_begin_of_the_begin`,
          object: notBefore,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      if (notAfter) {
        triples.push({
          subject: subj,
          predicate: `${CRM_NS}P82b_end_of_the_end`,
          object: notAfter,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      triples.push({
        subject: docSubject,
        predicate: `${CRM_NS}P67_refers_to`,
        object: subj,
        objectType: "iri",
      });
    } else if (name === "witness") {
      const siglum = getAttrValue(el, "xml:id") ?? getAttrValue(el, "id") ?? `wit-${++entityCounter}`;
      const subj = `${baseUri}witness/${siglum}`;
      const label = normalizeInlineText(collectElementText(el)).trim();
      addType(subj, "E22_Human-Made_Object");
      triples.push({
        subject: subj,
        predicate: `${CRM_NS}P1_is_identified_by`,
        object: siglum,
        objectType: "literal",
        datatype: XSD_STRING,
      });
      if (label) {
        triples.push({
          subject: subj,
          predicate: RDFS_LABEL,
          object: label,
          objectType: "literal",
          datatype: XSD_STRING,
        });
      }
      triples.push({
        subject: subj,
        predicate: `${CRM_NS}P128_carries`,
        object: docSubject,
        objectType: "iri",
      });
    }

    for (const ch of el.children) {
      if (ch.kind === "element") walk(ch);
    }
  };

  for (const r of doc.roots) walk(r);
  return triples;
}

/**
 * Extracts CIDOC-CRM-aligned RDF triples directly from TEI P5 / EpiDoc XML source.
 */
export function extractTeiCidocTriples(source: string, options: TeiCidocOptions = {}): CidocTriple[] {
  return extractTeiModelCidocTriples(parseTeiXml(source), options);
}

/**
 * Extracts CIDOC-CRM-aligned RDF triples from a parsed `@modelscript/tei` WASM GLR CST.
 */
export function extractTeiCstCidocTriples(
  rootNode: GenericSyntaxNode,
  sourceText?: string,
  options: TeiCidocOptions = {},
): CidocTriple[] {
  return extractTeiModelCidocTriples(cstToTeiDocument(rootNode, sourceText), options);
}
