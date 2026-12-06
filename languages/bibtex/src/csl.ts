// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildMacroTable,
  cstToBibtexDatabase,
  parseBibtexSource,
  resolveFieldValue,
  type BibtexDatabase,
  type GenericSyntaxNode,
} from "./ast.js";

export interface CslNameVariable {
  readonly family?: string | undefined;
  readonly given?: string | undefined;
  readonly literal?: string | undefined;
}

export interface CslDateVariable {
  readonly "date-parts"?: ReadonlyArray<readonly number[]> | undefined;
  readonly raw?: string | undefined;
  readonly literal?: string | undefined;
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
  readonly archive_location?: string | undefined;
}

const BIBTEX_TO_CSL_TYPE: Readonly<Record<string, string>> = {
  article: "article-journal",
  book: "book",
  booklet: "pamphlet",
  collection: "book",
  conference: "paper-conference",
  inbook: "chapter",
  incollection: "chapter",
  inproceedings: "paper-conference",
  manual: "book",
  manuscript: "manuscript",
  mastersthesis: "thesis",
  misc: "document",
  online: "webpage",
  phdthesis: "thesis",
  proceedings: "book",
  techreport: "report",
  unpublished: "manuscript",
};

const MONTH_NAME_TO_NUMBER: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function stripProtectiveBraces(raw: string): string {
  return raw.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

function splitTopLevelAnd(raw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" && depth > 0) {
      depth--;
      i++;
      continue;
    }
    if (depth === 0 && /^\s+[aA][nN][dD]\s+/.test(raw.slice(i))) {
      const m = /^\s+[aA][nN][dD]\s+/.exec(raw.slice(i))!;
      parts.push(raw.slice(start, i).trim());
      i += m[0].length;
      start = i;
      continue;
    }
    i++;
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function parsePersonName(raw: string): CslNameVariable {
  const trimmed = raw.trim();
  // Corporate / braced literal name: {World Health Organization}
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return { literal: stripProtectiveBraces(trimmed) };
  }
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx !== -1) {
    const family = stripProtectiveBraces(trimmed.slice(0, commaIdx));
    const given = stripProtectiveBraces(trimmed.slice(commaIdx + 1));
    return given ? { family, given } : { family };
  }
  const tokens = stripProtectiveBraces(trimmed).split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    return { family: tokens[0]! };
  }
  const family = tokens[tokens.length - 1]!;
  const given = tokens.slice(0, -1).join(" ");
  return { family, given };
}

function parseNameList(raw: string): CslNameVariable[] {
  return splitTopLevelAnd(raw).map(parsePersonName);
}

function parseMonthNumber(rawMonth: string | undefined): number | undefined {
  if (!rawMonth) return undefined;
  const firstToken = stripProtectiveBraces(rawMonth).toLowerCase().split(/\s+/)[0] ?? "";
  if (/^\d{1,2}$/.test(firstToken)) {
    const n = Number.parseInt(firstToken, 10);
    return n >= 1 && n <= 12 ? n : undefined;
  }
  return MONTH_NAME_TO_NUMBER[firstToken];
}

function buildIssuedDate(yearRaw?: string, monthRaw?: string, dateRaw?: string): CslDateVariable | undefined {
  if (dateRaw) {
    const cleanDate = stripProtectiveBraces(dateRaw);
    const simple = /^(-?\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(cleanDate);
    if (simple) {
      const parts: number[] = [Number.parseInt(simple[1]!, 10)];
      if (simple[2]) parts.push(Number.parseInt(simple[2], 10));
      if (simple[3]) parts.push(Number.parseInt(simple[3], 10));
      return { "date-parts": [parts] };
    }
    return { raw: cleanDate };
  }
  if (yearRaw) {
    const cleanYear = stripProtectiveBraces(yearRaw);
    if (/^-?\d{1,5}$/.test(cleanYear)) {
      const parts: number[] = [Number.parseInt(cleanYear, 10)];
      const m = parseMonthNumber(monthRaw);
      if (m !== undefined) parts.push(m);
      return { "date-parts": [parts] };
    }
    return { raw: cleanYear };
  }
  return undefined;
}

/**
 * Projects a `BibtexDatabase` AST into standard CSL-JSON item objects.
 */
export function bibtexDatabaseToCslJson(db: BibtexDatabase): CslJsonItem[] {
  const macros = buildMacroTable(db);
  const items: CslJsonItem[] = [];

  for (const entry of db.entries) {
    const fieldMap = new Map<string, string>();
    for (const f of entry.fields) {
      fieldMap.set(f.normalizedName, resolveFieldValue(f.parts, macros));
    }

    const cslType = BIBTEX_TO_CSL_TYPE[entry.normalizedType] ?? "document";
    const titleRaw = fieldMap.get("title");
    const authorRaw = fieldMap.get("author");
    const editorRaw = fieldMap.get("editor");
    const containerRaw = fieldMap.get("journal") ?? fieldMap.get("journaltitle") ?? fieldMap.get("booktitle");
    const publisherRaw = fieldMap.get("publisher") ?? fieldMap.get("institution") ?? fieldMap.get("school");
    const addressRaw = fieldMap.get("address");
    const volumeRaw = fieldMap.get("volume");
    const issueRaw = fieldMap.get("number");
    const pagesRaw = fieldMap.get("pages");
    const editionRaw = fieldMap.get("edition");
    const issued = buildIssuedDate(fieldMap.get("year"), fieldMap.get("month"), fieldMap.get("date"));
    const doiRaw = fieldMap.get("doi");
    const urlRaw = fieldMap.get("url");
    const isbnRaw = fieldMap.get("isbn");
    const issnRaw = fieldMap.get("issn");
    const noteRaw = fieldMap.get("note");
    const abstractRaw = fieldMap.get("abstract");
    const locationRaw = fieldMap.get("location") ?? fieldMap.get("shelfmark");

    const item: CslJsonItem = {
      id: entry.key,
      type: cslType,
      ...(titleRaw !== undefined ? { title: stripProtectiveBraces(titleRaw) } : {}),
      ...(authorRaw !== undefined ? { author: parseNameList(authorRaw) } : {}),
      ...(editorRaw !== undefined ? { editor: parseNameList(editorRaw) } : {}),
      ...(containerRaw !== undefined ? { "container-title": stripProtectiveBraces(containerRaw) } : {}),
      ...(publisherRaw !== undefined ? { publisher: stripProtectiveBraces(publisherRaw) } : {}),
      ...(addressRaw !== undefined ? { "publisher-place": stripProtectiveBraces(addressRaw) } : {}),
      ...(volumeRaw !== undefined ? { volume: stripProtectiveBraces(volumeRaw) } : {}),
      ...(issueRaw !== undefined ? { issue: stripProtectiveBraces(issueRaw) } : {}),
      ...(pagesRaw !== undefined ? { page: stripProtectiveBraces(pagesRaw).replace(/--/g, "-") } : {}),
      ...(editionRaw !== undefined ? { edition: stripProtectiveBraces(editionRaw) } : {}),
      ...(issued !== undefined ? { issued } : {}),
      ...(doiRaw !== undefined ? { DOI: stripProtectiveBraces(doiRaw) } : {}),
      ...(urlRaw !== undefined ? { URL: stripProtectiveBraces(urlRaw) } : {}),
      ...(isbnRaw !== undefined ? { ISBN: stripProtectiveBraces(isbnRaw) } : {}),
      ...(issnRaw !== undefined ? { ISSN: stripProtectiveBraces(issnRaw) } : {}),
      ...(noteRaw !== undefined ? { note: stripProtectiveBraces(noteRaw) } : {}),
      ...(abstractRaw !== undefined ? { abstract: stripProtectiveBraces(abstractRaw) } : {}),
      ...(locationRaw !== undefined ? { archive_location: stripProtectiveBraces(locationRaw) } : {}),
    };

    items.push(item);
  }

  return items;
}

/**
 * Projects raw `.bib` source text into CSL-JSON item objects.
 */
export function bibtexToCslJson(source: string): CslJsonItem[] {
  return bibtexDatabaseToCslJson(parseBibtexSource(source));
}

/**
 * Projects a parsed `@modelscript/bibtex` WASM GLR CST into CSL-JSON item objects.
 */
export function bibtexCstToCslJson(rootNode: GenericSyntaxNode, sourceText?: string): CslJsonItem[] {
  return bibtexDatabaseToCslJson(cstToBibtexDatabase(rootNode, sourceText));
}
