// SPDX-License-Identifier: AGPL-3.0-or-later

import { cstToRisDatabase, parseRisSource, type GenericSyntaxNode, type RisDatabase } from "./ast.js";

export interface CslNameVariable {
  readonly family?: string | undefined;
  readonly given?: string | undefined;
  readonly literal?: string | undefined;
}

export interface CslDateVariable {
  readonly "date-parts"?: ReadonlyArray<readonly number[]> | undefined;
  readonly raw?: string | undefined;
}

export interface CslJsonItem {
  readonly id: string;
  readonly type: string;
  readonly title?: string | undefined;
  readonly author?: readonly CslNameVariable[] | undefined;
  readonly editor?: readonly CslNameVariable[] | undefined;
  readonly "container-title"?: string | undefined;
  readonly publisher?: string | undefined;
  readonly "publisher-place"?: string | undefined;
  readonly volume?: string | undefined;
  readonly issue?: string | undefined;
  readonly page?: string | undefined;
  readonly edition?: string | undefined;
  readonly issued?: CslDateVariable | undefined;
  readonly DOI?: string | undefined;
  readonly URL?: string | undefined;
  readonly ISBN?: string | undefined;
  readonly ISSN?: string | undefined;
  readonly note?: string | undefined;
  readonly abstract?: string | undefined;
}

const RIS_TO_CSL_TYPE: Readonly<Record<string, string>> = {
  ABST: "article-journal",
  ART: "graphic",
  BILL: "bill",
  BLOG: "post-weblog",
  BOOK: "book",
  CASE: "legal_case",
  CHAP: "chapter",
  COMP: "software",
  CONF: "paper-conference",
  CPAPER: "paper-conference",
  DATA: "dataset",
  EBOOK: "book",
  ECHAP: "chapter",
  EDBOOK: "book",
  EJOUR: "article-journal",
  ELEC: "webpage",
  ENCYC: "entry-encyclopedia",
  GEN: "document",
  GOVDOC: "report",
  INPR: "article-journal",
  JFULL: "periodical",
  JOUR: "article-journal",
  LEGAL: "legislation",
  MANSCPT: "manuscript",
  MAP: "map",
  MGZN: "article-magazine",
  MPCT: "motion_picture",
  MUSIC: "musical_score",
  NEWS: "article-newspaper",
  PAMP: "pamphlet",
  PAT: "patent",
  PCOMM: "personal_communication",
  RPRT: "report",
  SOUND: "song",
  STAND: "standard",
  STAT: "legislation",
  THES: "thesis",
  UNPB: "manuscript",
  VIDEO: "motion_picture",
};

function parseRisPersonName(raw: string): CslNameVariable {
  const trimmed = raw.trim();
  const comma = trimmed.indexOf(",");
  if (comma !== -1) {
    const family = trimmed.slice(0, comma).trim();
    const rest = trimmed.slice(comma + 1).trim();
    // RIS names may have optional suffix after a second comma: Last, First, Suffix
    const secondComma = rest.indexOf(",");
    const given = secondComma !== -1 ? rest.slice(0, secondComma).trim() : rest;
    return given ? { family, given } : { family };
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return { literal: trimmed };
  return {
    family: tokens[tokens.length - 1]!,
    given: tokens.slice(0, -1).join(" "),
  };
}

function parseRisDate(raw: string): CslDateVariable | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split("/");
  const yearStr = parts[0]?.trim() ?? "";
  if (/^\d{4}$/.test(yearStr)) {
    const dateParts: number[] = [Number.parseInt(yearStr, 10)];
    const monthStr = parts[1]?.trim() ?? "";
    const dayStr = parts[2]?.trim() ?? "";
    if (/^\d{1,2}$/.test(monthStr)) {
      const m = Number.parseInt(monthStr, 10);
      if (m >= 1 && m <= 12) {
        dateParts.push(m);
        if (/^\d{1,2}$/.test(dayStr)) {
          const d = Number.parseInt(dayStr, 10);
          if (d >= 1 && d <= 31) dateParts.push(d);
        }
      }
    }
    return { "date-parts": [dateParts] };
  }
  return { raw: trimmed };
}

/**
 * Projects a `RisDatabase` AST into standard CSL-JSON item objects.
 */
export function risDatabaseToCslJson(db: RisDatabase): CslJsonItem[] {
  const items: CslJsonItem[] = [];

  for (let idx = 0; idx < db.records.length; idx++) {
    const rec = db.records[idx]!;
    if (rec.fields.length === 0) continue;

    const getFirst = (...tags: string[]): string | undefined => {
      for (const t of tags) {
        const f = rec.fields.find((x) => x.tag === t && x.value.length > 0);
        if (f) return f.value;
      }
      return undefined;
    };

    const getAll = (...tags: string[]): string[] => {
      const tagSet = new Set(tags);
      return rec.fields.filter((x) => tagSet.has(x.tag) && x.value.length > 0).map((x) => x.value);
    };

    const refType = (rec.refType ?? "").toUpperCase();
    const cslType = RIS_TO_CSL_TYPE[refType] ?? "document";
    const id = getFirst("ID", "AN") ?? `ris-${idx + 1}`;
    const title = getFirst("TI", "T1", "CT");
    const authorRaws = getAll("AU", "A1");
    const editorRaws = getAll("ED", "A2");
    const containerTitle = getFirst("JO", "JF", "J1", "T2", "BT");
    const publisher = getFirst("PB");
    const publisherPlace = getFirst("CY", "PP");
    const volume = getFirst("VL");
    const issue = getFirst("IS");
    const sp = getFirst("SP");
    const ep = getFirst("EP");
    const page = sp && ep ? `${sp}-${ep}` : sp;
    const edition = getFirst("ET");
    const dateRaw = getFirst("PY", "Y1", "DA");
    const issued = dateRaw ? parseRisDate(dateRaw) : undefined;
    const doi = getFirst("DO");
    const url = getFirst("UR", "L1", "LK");
    const sn = getFirst("SN");
    const abstractText = getFirst("AB", "N2");
    const note = getFirst("N1");

    const isBookLike =
      refType === "BOOK" || refType === "CHAP" || refType === "EDBOOK" || refType === "EBOOK" || refType === "ECHAP";
    const looksLikeIssn = sn !== undefined && /^\d{4}-\d{3}[\dXx]$/.test(sn.trim());
    const isbn = sn && !looksLikeIssn && (isBookLike || sn.replace(/[^0-9Xx]/g, "").length >= 10) ? sn : undefined;
    const issn = sn && !isbn ? sn : undefined;

    items.push({
      id,
      type: cslType,
      ...(title ? { title } : {}),
      ...(authorRaws.length > 0 ? { author: authorRaws.map(parseRisPersonName) } : {}),
      ...(editorRaws.length > 0 ? { editor: editorRaws.map(parseRisPersonName) } : {}),
      ...(containerTitle ? { "container-title": containerTitle } : {}),
      ...(publisher ? { publisher } : {}),
      ...(publisherPlace ? { "publisher-place": publisherPlace } : {}),
      ...(volume ? { volume } : {}),
      ...(issue ? { issue } : {}),
      ...(page ? { page } : {}),
      ...(edition ? { edition } : {}),
      ...(issued ? { issued } : {}),
      ...(doi ? { DOI: doi } : {}),
      ...(url ? { URL: url } : {}),
      ...(isbn ? { ISBN: isbn } : {}),
      ...(issn ? { ISSN: issn } : {}),
      ...(note ? { note } : {}),
      ...(abstractText ? { abstract: abstractText } : {}),
    });
  }

  return items;
}

/**
 * Projects raw `.ris` source text into CSL-JSON item objects.
 */
export function risToCslJson(source: string): CslJsonItem[] {
  return risDatabaseToCslJson(parseRisSource(source));
}

/**
 * Projects a parsed `@modelscript/ris` WASM GLR CST into CSL-JSON item objects.
 */
export function risCstToCslJson(rootNode: GenericSyntaxNode, sourceText?: string): CslJsonItem[] {
  return risDatabaseToCslJson(cstToRisDatabase(rootNode, sourceText));
}
