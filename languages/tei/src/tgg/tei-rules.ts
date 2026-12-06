// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tei — Bidirectional Triple Graph Grammar (TGG) Rules.
 *
 * Establishes declarative bidirectional transformation rules synchronizing:
 *   - TEI P5 / EpiDoc XML <-> CIDOC-CRM (ISO 21127) entities & time-spans
 *   - TEI P5 / EpiDoc XML <-> IIIF Presentation API 3.0 canvases & annotations
 */

import {
  tggComplement,
  tggDefaultVal,
  tggEq,
  tggFormatUri,
  tggReconcile,
  tggRule,
  type PolyglotConfig,
} from "@modelscript/dsl";

export const teiTggRules = [
  // ---------------------------------------------------------------------------
  // TEI P5 / EpiDoc <-> CIDOC-CRM (ISO 21127)
  // ---------------------------------------------------------------------------

  // 1. TEI <persName> <-> CIDOC-CRM E21_Person
  tggRule({
    name: "TeiPersonToCrmPerson",
    sourceLang: "tei",
    targetLang: "cidoc-crm",
    priority: 10,
    source: ($, v) =>
      $["TeiPersName"]?.({
        id: v("personId"),
        label: v("personLabel"),
        ref: v("personRef"),
      }),
    target: ($, v) =>
      $["CrmE21Person"]?.({
        id: v("crmUri"),
        className: "E21_Person",
        label: v("personLabel"),
      }),
    where: (v) => [
      tggEq(v("personLabel"), v("personLabel")),
      tggFormatUri(v("personId"), "urn:tei:person/", v("crmUri")),
      tggReconcile(v("personLabel"), v("personLabel"), "target-wins"),
      tggComplement(["ref", "personRef", "role", "cert", "sourceOffset", "endOffset"]),
    ],
    identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:tei:person/" }],
    relation: "aligned",
  }),

  // 2. TEI <placeName> <-> CIDOC-CRM E53_Place
  tggRule({
    name: "TeiPlaceToCrmPlace",
    sourceLang: "tei",
    targetLang: "cidoc-crm",
    priority: 10,
    source: ($, v) =>
      $["TeiPlaceName"]?.({
        id: v("placeId"),
        label: v("placeLabel"),
        ref: v("placeRef"),
      }),
    target: ($, v) =>
      $["CrmE53Place"]?.({
        id: v("crmUri"),
        className: "E53_Place",
        label: v("placeLabel"),
      }),
    where: (v) => [
      tggEq(v("placeLabel"), v("placeLabel")),
      tggFormatUri(v("placeId"), "urn:tei:place/", v("crmUri")),
      tggReconcile(v("placeLabel"), v("placeLabel"), "target-wins"),
      tggComplement(["ref", "placeRef", "type", "sourceOffset", "endOffset"]),
    ],
    identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:tei:place/" }],
    relation: "aligned",
  }),

  // 3. TEI <date> <-> CIDOC-CRM E52_Time-Span
  tggRule({
    name: "TeiDateToCrmTimeSpan",
    sourceLang: "tei",
    targetLang: "cidoc-crm",
    priority: 10,
    source: ($, v) =>
      $["TeiDate"]?.({
        id: v("dateId"),
        when: v("edtfExpr"),
        label: v("dateLabel"),
      }),
    target: ($, v) =>
      $["CrmE52TimeSpan"]?.({
        id: v("crmUri"),
        className: "E52_Time-Span",
        edtf: v("edtfExpr"),
        label: v("dateLabel"),
      }),
    where: (v) => [
      tggEq(v("edtfExpr"), v("edtfExpr")),
      tggEq(v("dateLabel"), v("dateLabel")),
      tggFormatUri(v("dateId"), "urn:tei:timespan/", v("crmUri")),
      tggReconcile(v("edtfExpr"), v("edtfExpr"), "prefer-narrower-range"),
      tggComplement(["notBefore", "notAfter", "from", "to", "calendar", "cert"]),
    ],
    identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:tei:timespan/" }],
    relation: "aligned",
  }),

  // 4. TEI <witness> <-> CIDOC-CRM E22_Human-Made_Object
  tggRule({
    name: "TeiWitnessToCrmObject",
    sourceLang: "tei",
    targetLang: "cidoc-crm",
    priority: 10,
    source: ($, v) =>
      $["TeiWitness"]?.({
        xmlId: v("siglum"),
        label: v("witnessLabel"),
      }),
    target: ($, v) =>
      $["CrmE22Object"]?.({
        id: v("crmUri"),
        className: "E22_Human-Made_Object",
        identifier: v("siglum"),
        label: v("witnessLabel"),
      }),
    where: (v) => [
      tggEq(v("siglum"), v("siglum")),
      tggEq(v("witnessLabel"), v("witnessLabel")),
      tggFormatUri(v("siglum"), "urn:tei:witness/", v("crmUri")),
      tggReconcile(v("witnessLabel"), v("witnessLabel"), "target-wins"),
      tggComplement(["corresp", "facs", "sourceOffset", "endOffset"]),
    ],
    identityKeys: [{ source: "xmlId", target: "identifier", transform: "exact" }],
    relation: "aligned",
  }),

  // ---------------------------------------------------------------------------
  // TEI P5 / EpiDoc <-> IIIF Presentation API 3.0
  // ---------------------------------------------------------------------------

  // 5. TEI <pb> <-> IIIF Canvas
  tggRule({
    name: "TeiPageBreakToIiifCanvas",
    sourceLang: "tei",
    targetLang: "iiif",
    priority: 10,
    source: ($, v) =>
      $["TeiPb"]?.({
        n: v("pageNumber"),
        facs: v("canvasUri"),
        xmlId: v("pbId"),
      }),
    target: ($, v) =>
      $["IiifCanvas"]?.({
        id: v("canvasUri"),
        label: v("pageNumber"),
      }),
    where: (v) => [
      tggEq(v("pageNumber"), v("pageNumber")),
      tggEq(v("canvasUri"), v("canvasUri")),
      tggReconcile(v("pageNumber"), v("pageNumber"), "source-wins"),
      tggComplement(["xmlId", "pbId", "edRef", "break", "width", "height"]),
    ],
    identityKeys: [{ source: "facs", target: "id", transform: "exact" }],
    relation: "aligned",
  }),

  // 6. TEI <zone> <-> IIIF Annotation
  tggRule({
    name: "TeiZoneToIiifAnnotation",
    sourceLang: "tei",
    targetLang: "iiif",
    priority: 10,
    source: ($, v) =>
      $["TeiZone"]?.({
        xmlId: v("zoneId"),
        facs: v("targetUri"),
        xywh: v("xywhRegion"),
        text: v("zoneText"),
      }),
    target: ($, v) =>
      $["IiifAnnotation"]?.({
        id: v("annotationUri"),
        target: v("targetUri"),
        xywh: v("xywhRegion"),
        bodyText: v("zoneText"),
        motivation: v("motivation"),
      }),
    where: (v) => [
      tggEq(v("targetUri"), v("targetUri")),
      tggEq(v("xywhRegion"), v("xywhRegion")),
      tggEq(v("zoneText"), v("zoneText")),
      tggFormatUri(v("zoneId"), "urn:iiif:annotation/", v("annotationUri")),
      tggDefaultVal(v("motivation"), "commenting"),
      tggReconcile(v("xywhRegion"), v("xywhRegion"), "target-wins"),
      tggComplement(["ulx", "uly", "lrx", "lry", "points", "rendition", "corresp"]),
    ],
    identityKeys: [{ source: "xmlId", target: "id", transform: "stripPrefix", prefix: "urn:iiif:annotation/" }],
    relation: "aligned",
  }),
];

export const teiPolyglotConfig: PolyglotConfig = {
  languages: ["cidoc-crm", "iiif"],
  rules: teiTggRules,
  typeMaps: {
    "cidoc-crm": {
      persName: "E21_Person",
      placeName: "E53_Place",
      date: "E52_Time-Span",
      witness: "E22_Human-Made_Object",
    },
    iiif: {
      pb: "Canvas",
      zone: "Annotation",
    },
  },
};
