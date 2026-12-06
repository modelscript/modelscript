// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gedcom — Bidirectional Triple Graph Grammar (TGG) Rules.
 *
 * Establishes declarative bidirectional transformation rules synchronizing:
 *   - GEDCOM 5.5.1 / 7.0 (`INDI`, `BIRT`, `DEAT`, `FAM`) <->
 *     CIDOC-CRM (ISO 21127) (`E21_Person`, `E67_Birth`, `E69_Death`, `E74_Group`)
 */

import {
  tggComplement,
  tggEq,
  tggFormatUri,
  tggMapList,
  tggReconcile,
  tggRule,
  type PolyglotConfig,
} from "@modelscript/dsl";

/**
 * 1. GEDCOM `INDI` <-> CIDOC-CRM `E21_Person`.
 */
export const GedcomIndiToCrmPerson = tggRule({
  name: "GedcomIndiToCrmPerson",
  sourceLang: "gedcom",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["GedcomIndi"]?.({
      xref: v("indiXref"),
      fullName: v("personName"),
      sex: v("personSex"),
    }),
  target: ($, v) =>
    $["CrmE21Person"]?.({
      id: v("crmUri"),
      className: "E21_Person",
      label: v("personName"),
      gender: v("personSex"),
    }),
  where: (v) => [
    tggEq(v("personName"), v("personName")),
    tggEq(v("personSex"), v("personSex")),
    tggFormatUri(v("indiXref"), "urn:gedcom:person/", v("crmUri")),
    tggReconcile(v("personName"), v("personName"), "target-wins"),
    tggComplement(["givn", "surn", "fams", "famc", "note", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "xref", target: "id", transform: "stripPrefix", prefix: "urn:gedcom:person/" }],
  relation: "aligned",
});

/**
 * 2. GEDCOM `BIRT` <-> CIDOC-CRM `E67_Birth`.
 */
export const GedcomBirthToCrmBirth = tggRule({
  name: "GedcomBirthToCrmBirth",
  sourceLang: "gedcom",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["GedcomBirth"]?.({
      id: v("birthId"),
      indiXref: v("indiXref"),
      date: v("birthDate"),
      place: v("birthPlace"),
    }),
  target: ($, v) =>
    $["CrmE67Birth"]?.({
      id: v("crmUri"),
      className: "E67_Birth",
      broughtIntoLife: v("indiXref"),
      timeSpan: v("birthDate"),
      place: v("birthPlace"),
    }),
  where: (v) => [
    tggEq(v("indiXref"), v("indiXref")),
    tggEq(v("birthDate"), v("birthDate")),
    tggEq(v("birthPlace"), v("birthPlace")),
    tggFormatUri(v("birthId"), "urn:gedcom:birth/", v("crmUri")),
    tggReconcile(v("birthDate"), v("birthDate"), "prefer-narrower-range"),
    tggComplement(["type", "caus", "sour", "note", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:gedcom:birth/" }],
  relation: "aligned",
});

/**
 * 3. GEDCOM `DEAT` <-> CIDOC-CRM `E69_Death`.
 */
export const GedcomDeathToCrmDeath = tggRule({
  name: "GedcomDeathToCrmDeath",
  sourceLang: "gedcom",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["GedcomDeath"]?.({
      id: v("deathId"),
      indiXref: v("indiXref"),
      date: v("deathDate"),
      place: v("deathPlace"),
    }),
  target: ($, v) =>
    $["CrmE69Death"]?.({
      id: v("crmUri"),
      className: "E69_Death",
      wasDeathOf: v("indiXref"),
      timeSpan: v("deathDate"),
      place: v("deathPlace"),
    }),
  where: (v) => [
    tggEq(v("indiXref"), v("indiXref")),
    tggEq(v("deathDate"), v("deathDate")),
    tggEq(v("deathPlace"), v("deathPlace")),
    tggFormatUri(v("deathId"), "urn:gedcom:death/", v("crmUri")),
    tggReconcile(v("deathDate"), v("deathDate"), "prefer-narrower-range"),
    tggComplement(["age", "caus", "sour", "note", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "id", target: "id", transform: "stripPrefix", prefix: "urn:gedcom:death/" }],
  relation: "aligned",
});

/**
 * 4. GEDCOM `FAM` <-> CIDOC-CRM `E74_Group`.
 */
export const GedcomFamilyToCrmGroup = tggRule({
  name: "GedcomFamilyToCrmGroup",
  sourceLang: "gedcom",
  targetLang: "cidoc-crm",
  priority: 10,
  source: ($, v) =>
    $["GedcomFamily"]?.({
      xref: v("famXref"),
      husb: v("husbXref"),
      wife: v("wifeXref"),
      children: v("childXrefs"),
    }),
  target: ($, v) =>
    $["CrmE74Group"]?.({
      id: v("crmUri"),
      className: "E74_Group",
      husband: v("husbXref"),
      wife: v("wifeXref"),
      members: v("childXrefs"),
    }),
  where: (v) => [
    tggEq(v("husbXref"), v("husbXref")),
    tggEq(v("wifeXref"), v("wifeXref")),
    tggMapList(v("childXrefs"), v("childXrefs"), (x) => x),
    tggFormatUri(v("famXref"), "urn:gedcom:family/", v("crmUri")),
    tggReconcile(v("husbXref"), v("husbXref"), "source-wins"),
    tggComplement(["marrDate", "marrPlace", "div", "note", "sourceOffset", "endOffset"]),
  ],
  identityKeys: [{ source: "xref", target: "id", transform: "stripPrefix", prefix: "urn:gedcom:family/" }],
  relation: "aligned",
});

export const gedcomTggRules = [
  GedcomIndiToCrmPerson,
  GedcomBirthToCrmBirth,
  GedcomDeathToCrmDeath,
  GedcomFamilyToCrmGroup,
];

export const gedcomPolyglotConfig: PolyglotConfig = {
  languages: ["cidoc-crm"],
  rules: gedcomTggRules,
  typeMaps: {
    "cidoc-crm": {
      INDI: "E21_Person",
      BIRT: "E67_Birth",
      DEAT: "E69_Death",
      FAM: "E74_Group",
    },
  },
};
