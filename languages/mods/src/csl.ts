// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  childElements,
  collectElementText,
  cstToModsDocument,
  getAttr,
  parseModsXml,
  type GenericSyntaxNode,
  type ModsDocumentModel,
  type ModsElementNode,
} from "./ast.js";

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
  readonly translator?: readonly CslNameVariable[] | undefined;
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

function collectModsRecords(doc: ModsDocumentModel): ModsElementNode[] {
  const records: ModsElementNode[] = [];
  for (const root of doc.roots) {
    if (root.localName === "mods") {
      records.push(root);
    } else if (root.localName === "modsCollection") {
      for (const child of childElements(root)) {
        if (child.localName === "mods") {
          records.push(child);
        }
      }
    }
  }
  return records;
}

function parseModsDate(raw: string): CslDateVariable | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const iso = /^(-?\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(trimmed);
  if (iso) {
    const parts: number[] = [Number.parseInt(iso[1]!, 10)];
    if (iso[2]) parts.push(Number.parseInt(iso[2], 10));
    if (iso[3]) parts.push(Number.parseInt(iso[3], 10));
    return { "date-parts": [parts] };
  }
  return { raw: trimmed };
}

function parseModsName(nameEl: ModsElementNode): CslNameVariable | null {
  const nameType = getAttr(nameEl, "type")?.value.trim();
  const kids = childElements(nameEl);
  const nameParts = kids.filter((k) => k.localName === "namePart");

  if (nameType === "corporate" || nameType === "conference") {
    const text =
      nameParts.length > 0
        ? nameParts
            .map((p) => collectElementText(p))
            .filter(Boolean)
            .join(" ")
        : collectElementText(nameEl);
    return text ? { literal: text } : null;
  }

  const familyParts: string[] = [];
  const givenParts: string[] = [];
  const untypedParts: string[] = [];

  for (const np of nameParts) {
    const pt = getAttr(np, "type")?.value.trim();
    const val = collectElementText(np);
    if (!val) continue;
    if (pt === "family") familyParts.push(val);
    else if (pt === "given") givenParts.push(val);
    else if (pt !== "date" && pt !== "termsOfAddress") untypedParts.push(val);
  }

  if (familyParts.length > 0 || givenParts.length > 0) {
    const family = familyParts.join(" ").trim();
    const given = givenParts.join(" ").trim();
    return {
      ...(family ? { family } : {}),
      ...(given ? { given } : {}),
    };
  }

  const raw = (untypedParts.join(" ") || collectElementText(nameEl)).trim();
  if (!raw) return null;
  const comma = raw.indexOf(",");
  if (comma !== -1) {
    const family = raw.slice(0, comma).trim();
    const given = raw.slice(comma + 1).trim();
    return given ? { family, given } : { family };
  }
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) return { family: tokens[0]! };
  return {
    family: tokens[tokens.length - 1]!,
    given: tokens.slice(0, -1).join(" "),
  };
}

function inferCslType(modsEl: ModsElementNode): string {
  const kids = childElements(modsEl);
  const genreText = kids
    .filter((k) => k.localName === "genre")
    .map((g) => collectElementText(g).toLowerCase())
    .join(" ");
  const hasHost = kids.some((k) => k.localName === "relatedItem" && getAttr(k, "type")?.value === "host");

  if (genreText.includes("journal") || genreText.includes("article")) {
    return hasHost ? "article-journal" : "article";
  }
  if (genreText.includes("conference") || genreText.includes("proceedings")) return "paper-conference";
  if (genreText.includes("chapter")) return "chapter";
  if (genreText.includes("thesis") || genreText.includes("dissertation")) return "thesis";
  if (genreText.includes("report")) return "report";
  if (genreText.includes("manuscript")) return "manuscript";
  if (genreText.includes("book") || genreText.includes("monograph")) return "book";
  if (hasHost) return "article-journal";

  if (kids.some((k) => k.localName === "originInfo")) return "book";
  return "document";
}

function extractTitle(titleInfoEl: ModsElementNode): string | undefined {
  const kids = childElements(titleInfoEl);
  const nonSort = kids.find((k) => k.localName === "nonSort");
  const title = kids.find((k) => k.localName === "title");
  const subTitle = kids.find((k) => k.localName === "subTitle");
  const mainTitle = title ? collectElementText(title) : "";
  if (!mainTitle) return undefined;
  const prefix = nonSort ? collectElementText(nonSort) : "";
  const fullMain = prefix ? `${prefix} ${mainTitle}`.trim() : mainTitle;
  const sub = subTitle ? collectElementText(subTitle) : "";
  return sub ? `${fullMain}: ${sub}` : fullMain;
}

/**
 * Projects a `ModsDocumentModel` AST into standard CSL-JSON item objects.
 */
export function modsDocumentToCslJson(doc: ModsDocumentModel): CslJsonItem[] {
  const records = collectModsRecords(doc);
  const items: CslJsonItem[] = [];

  for (let idx = 0; idx < records.length; idx++) {
    const mods = records[idx]!;
    const kids = childElements(mods);

    // ID resolution
    const recordInfo = kids.find((k) => k.localName === "recordInfo");
    const recordIdEl = recordInfo
      ? childElements(recordInfo).find((k) => k.localName === "recordIdentifier")
      : undefined;
    const localIdEl = kids.find((k) => k.localName === "identifier" && getAttr(k, "type")?.value === "local");
    const attrId = getAttr(mods, "ID")?.value;
    const id =
      (recordIdEl ? collectElementText(recordIdEl) : "") ||
      (localIdEl ? collectElementText(localIdEl) : "") ||
      attrId ||
      `mods-${idx + 1}`;

    // Title
    const titleInfo = kids.find((k) => k.localName === "titleInfo");
    const title = titleInfo ? extractTitle(titleInfo) : undefined;

    // Names grouped by role
    const authors: CslNameVariable[] = [];
    const editors: CslNameVariable[] = [];
    const translators: CslNameVariable[] = [];

    for (const nameEl of kids.filter((k) => k.localName === "name")) {
      const parsed = parseModsName(nameEl);
      if (!parsed) continue;
      const roleTerms = childElements(nameEl)
        .filter((k) => k.localName === "role")
        .flatMap((r) => childElements(r).filter((rt) => rt.localName === "roleTerm"))
        .map((rt) => collectElementText(rt).toLowerCase());

      if (roleTerms.some((r) => r === "edt" || r === "editor")) {
        editors.push(parsed);
      } else if (roleTerms.some((r) => r === "trl" || r === "translator")) {
        translators.push(parsed);
      } else {
        authors.push(parsed);
      }
    }

    // OriginInfo
    const originInfo = kids.find((k) => k.localName === "originInfo");
    const originKids = originInfo ? childElements(originInfo) : [];
    const dateIssuedEl = originKids.find((k) => k.localName === "dateIssued");
    const issued = dateIssuedEl ? parseModsDate(collectElementText(dateIssuedEl)) : undefined;
    const publisherEl = originKids.find((k) => k.localName === "publisher");
    const publisher = publisherEl ? collectElementText(publisherEl) : undefined;
    const editionEl = originKids.find((k) => k.localName === "edition");
    const edition = editionEl ? collectElementText(editionEl) : undefined;
    const placeEl = originKids.find((k) => k.localName === "place");
    const placeTermEl = placeEl ? childElements(placeEl).find((k) => k.localName === "placeTerm") : undefined;
    const publisherPlace = placeTermEl ? collectElementText(placeTermEl) : undefined;

    // Host relatedItem (container-title, volume, issue, pages, ISSN)
    const hostEl = kids.find((k) => k.localName === "relatedItem" && getAttr(k, "type")?.value === "host");
    const hostKids = hostEl ? childElements(hostEl) : [];
    const hostTitleInfo = hostKids.find((k) => k.localName === "titleInfo");
    const containerTitle = hostTitleInfo ? extractTitle(hostTitleInfo) : undefined;

    const partEl = hostKids.find((k) => k.localName === "part") ?? kids.find((k) => k.localName === "part");
    const partKids = partEl ? childElements(partEl) : [];
    let volume: string | undefined;
    let issue: string | undefined;
    let page: string | undefined;

    for (const pk of partKids) {
      if (pk.localName === "detail") {
        const dt = getAttr(pk, "type")?.value;
        const num = childElements(pk).find((c) => c.localName === "number");
        const val = num ? collectElementText(num) : collectElementText(pk);
        if (dt === "volume" && val) volume = val;
        else if (dt === "issue" && val) issue = val;
      } else if (pk.localName === "extent") {
        const ek = childElements(pk);
        const list = ek.find((c) => c.localName === "list");
        const start = ek.find((c) => c.localName === "start");
        const end = ek.find((c) => c.localName === "end");
        if (list) page = collectElementText(list);
        else if (start && end) page = `${collectElementText(start)}-${collectElementText(end)}`;
        else if (start) page = collectElementText(start);
      }
    }

    // Identifiers & location URL
    let doi: string | undefined;
    let isbn: string | undefined;
    let issn: string | undefined;
    let url: string | undefined;

    const allIds = [
      ...kids.filter((k) => k.localName === "identifier"),
      ...hostKids.filter((k) => k.localName === "identifier"),
    ];
    for (const idEl of allIds) {
      const idType = getAttr(idEl, "type")?.value.toLowerCase();
      const val = collectElementText(idEl);
      if (!val) continue;
      if (idType === "doi") doi = val;
      else if (idType === "isbn") isbn = val;
      else if (idType === "issn") issn = val;
      else if (idType === "uri" || idType === "url") url = val;
    }

    const locationEl = kids.find((k) => k.localName === "location");
    const urlEl = locationEl ? childElements(locationEl).find((k) => k.localName === "url") : undefined;
    if (!url && urlEl) {
      url = collectElementText(urlEl) || undefined;
    }

    const abstractEl = kids.find((k) => k.localName === "abstract");
    const abstract = abstractEl ? collectElementText(abstractEl) : undefined;
    const noteEl = kids.find((k) => k.localName === "note");
    const note = noteEl ? collectElementText(noteEl) : undefined;

    items.push({
      id,
      type: inferCslType(mods),
      ...(title ? { title } : {}),
      ...(authors.length > 0 ? { author: authors } : {}),
      ...(editors.length > 0 ? { editor: editors } : {}),
      ...(translators.length > 0 ? { translator: translators } : {}),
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
      ...(abstract ? { abstract } : {}),
    });
  }

  return items;
}

/**
 * Projects raw `.mods` / `.mods.xml` source text into CSL-JSON item objects.
 */
export function modsToCslJson(source: string): CslJsonItem[] {
  return modsDocumentToCslJson(parseModsXml(source));
}

/**
 * Projects a parsed `@modelscript/mods` WASM GLR CST into CSL-JSON item objects.
 */
export function modsCstToCslJson(rootNode: GenericSyntaxNode, sourceText?: string): CslJsonItem[] {
  return modsDocumentToCslJson(cstToModsDocument(rootNode, sourceText));
}
