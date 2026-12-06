// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lpf — Bidirectional Triple Graph Grammar (TGG) Rules.
 *
 * Establishes declarative bidirectional transformation rules synchronizing:
 *   - Linked Places Format (GeoJSON-T) (`Feature`, `when.timespans`, `names`) <->
 *     CIDOC-CRM (ISO 21127) (`E53_Place`, `E52_Time-Span`, `E41_Appellation`)
 */

import { tggComplement, tggEq, tggFormatUri, tggReconcile, tggRule, type PolyglotConfig } from "@modelscript/dsl";

/**
 * 1. LPF `Feature` <-> CIDOC-CRM `E53_Place`.
 */
export const LpfFeatureToCrmPlace = tggRule({
  name: "LpfFeatureToCrmPlace",
  sourceLang: "lpf",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["LpfFeature"]?.({
      id: v("featureId"),
      title: v("placeTitle"),
      geometry: v("placeGeometry"),
    }),
  target: ($, v) =>
    $["CrmE53Place"]?.({
      id: v("crmUri"),
      className: "E53_Place",
      label: v("placeTitle"),
      geometry: v("placeGeometry"),
    }),
  where: (v) => [
    tggEq(v("placeTitle"), v("placeTitle")),
    tggEq(v("placeGeometry"), v("placeGeometry")),
    tggFormatUri(v("featureId"), "urn:lpf:place/", v("crmUri")),
    tggReconcile(v("placeTitle"), v("placeTitle"), "target-wins"),
    tggComplement(["ccodes", "types", "descriptions", "links", "relations", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:lpf:place/" }],
  relation: "aligned",
});

/**
 * 2. LPF `when.timespans[]` <-> CIDOC-CRM `E52_Time-Span`.
 */
export const LpfTimespanToCrmTimeSpan = tggRule({
  name: "LpfTimespanToCrmTimeSpan",
  sourceLang: "lpf",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["LpfTimespan"]?.({
      id: v("timespanId"),
      start: v("startBound"),
      end: v("endBound"),
      label: v("timespanLabel"),
    }),
  target: ($, v) =>
    $["CrmE52TimeSpan"]?.({
      id: v("crmUri"),
      className: "E52_Time-Span",
      beginOfTheBegin: v("startBound"),
      endOfTheEnd: v("endBound"),
      label: v("timespanLabel"),
    }),
  where: (v) => [
    tggEq(v("startBound"), v("startBound")),
    tggEq(v("endBound"), v("endBound")),
    tggEq(v("timespanLabel"), v("timespanLabel")),
    tggFormatUri(v("timespanId"), "urn:lpf:timespan/", v("crmUri")),
    tggReconcile(v("startBound"), v("startBound"), "prefer-narrower-range"),
    tggComplement(["earliest", "latest", "duration", "certainty", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:lpf:timespan/" }],
  relation: "aligned",
});

/**
 * 3. LPF `names[]` <-> CIDOC-CRM `E41_Appellation`.
 */
export const LpfNameToCrmAppellation = tggRule({
  name: "LpfNameToCrmAppellation",
  sourceLang: "lpf",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["LpfName"]?.({
      id: v("nameId"),
      toponym: v("toponym"),
      lang: v("nameLang"),
    }),
  target: ($, v) =>
    $["CrmE41Appellation"]?.({
      id: v("crmUri"),
      className: "E41_Appellation",
      label: v("toponym"),
      language: v("nameLang"),
    }),
  where: (v) => [
    tggEq(v("toponym"), v("toponym")),
    tggEq(v("nameLang"), v("nameLang")),
    tggFormatUri(v("nameId"), "urn:lpf:appellation/", v("crmUri")),
    tggReconcile(v("toponym"), v("toponym"), "target-wins"),
    tggComplement(["citations", "when", "transliteration", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:lpf:appellation/" }],
  relation: "aligned",
});

export const lpfTggRules = [LpfFeatureToCrmPlace, LpfTimespanToCrmTimeSpan, LpfNameToCrmAppellation];

export const lpfPolyglotConfig: PolyglotConfig = {
  languages: ["cidoc-crm"],
  rules: lpfTggRules,
  typeMaps: {
    "cidoc-crm": {
      Feature: "E53_Place",
      timespan: "E52_Time-Span",
      name: "E41_Appellation",
    },
  },
};
