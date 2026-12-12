// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Readable } from "node:stream";
import yauzl from "yauzl";

export type OfacSource = "SDN" | "CONS";
export type OfacEntityType = "individual" | "entity" | "vessel" | "aircraft";
export type OfacIdentifierType =
  "passport" | "national_id" | "tax_id" | "bic" | "crypto_address" | "vessel_imo" | "other";

export interface ParsedOfacAlias {
  name: string;
  isPrimary: boolean;
  aliasType?: string;
  aliasQuality?: string;
}

export interface ParsedOfacIdentifier {
  idType: OfacIdentifierType;
  idValue: string;
  country?: string;
}

export interface ParsedOfacEntity {
  source: OfacSource;
  entityId: string;
  entityType: OfacEntityType;
  primaryName: string;
  aliases: ParsedOfacAlias[];
  programs: string[];
  dobYears: number[];
  nationalities: string[];
  countries: string[];
  addresses: string[];
  identifiers: ParsedOfacIdentifier[];
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function mapEntityType(raw: string): OfacEntityType {
  const t = raw.toLowerCase();
  if (t.includes("individual") || t.includes("person")) return "individual";
  if (t.includes("vessel") || t.includes("ship")) return "vessel";
  if (t.includes("aircraft") || t.includes("plane")) return "aircraft";
  return "entity";
}

function mapIdentifierType(rawType: string): OfacIdentifierType {
  const t = rawType.toLowerCase();
  if (t.includes("passport")) return "passport";
  if (t.includes("national") || t.includes("cedula") || t.includes("dni") || t.includes("curp") || t.includes("id")) {
    if (t.includes("tax") || t.includes("tin") || t.includes("ssn") || t.includes("rfc") || t.includes("inn")) {
      return "tax_id";
    }
    if (t.includes("imo")) return "vessel_imo";
    if (t.includes("bic") || t.includes("swift")) return "bic";
    if (t.includes("digital currency") || t.includes("crypto") || t.includes("wallet") || t.includes("bitcoin")) {
      return "crypto_address";
    }
    return "national_id";
  }
  if (t.includes("tax") || t.includes("tin") || t.includes("ein") || t.includes("ssn") || t.includes("inn")) {
    return "tax_id";
  }
  if (t.includes("bic") || t.includes("swift")) return "bic";
  if (t.includes("digital currency") || t.includes("crypto") || t.includes("wallet") || t.includes("bitcoin")) {
    return "crypto_address";
  }
  if (t.includes("imo")) return "vessel_imo";
  return "other";
}

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]!] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function extractFirstTagText(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1]!.trim()) : undefined;
}

function extractAllBlocks(xml: string, tagName: string): Array<{ attrs: Record<string, string>; body: string }> {
  const results: Array<{ attrs: Record<string, string>; body: string }> = [];
  const re = new RegExp(`<${tagName}(\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    results.push({
      attrs: m[1] ? parseAttributes(m[1]) : {},
      body: m[2]!,
    });
  }
  return results;
}

/**
 * Parse a single `<entity ...>...</entity>` XML block from OFAC SDN_ENHANCED / CONS_ENHANCED.
 */
export function parseOfacEntityXml(entityXml: string, source: OfacSource): ParsedOfacEntity | null {
  const openTagMatch = /^<entity\b([^>]*)>/i.exec(entityXml);
  if (!openTagMatch) return null;
  const rootAttrs = parseAttributes(openTagMatch[1] ?? "");
  const entityId = rootAttrs["id"] || extractFirstTagText(entityXml, "id") || "";
  if (!entityId) return null;

  const generalInfo = extractAllBlocks(entityXml, "generalInfo")[0]?.body ?? entityXml;
  const rawEntityType = extractFirstTagText(generalInfo, "entityType") ?? "Entity";
  const entityType = mapEntityType(rawEntityType);

  // Names & Aliases
  const aliases: ParsedOfacAlias[] = [];
  let primaryName = "";
  const nameBlocks = extractAllBlocks(entityXml, "name");
  for (const nb of nameBlocks) {
    const isPrimaryVal = extractFirstTagText(nb.body, "isPrimary");
    const isPrimary = isPrimaryVal === "true" || isPrimaryVal === "1";
    const aliasType = extractFirstTagText(nb.body, "aliasType");
    const aliasQuality = extractFirstTagText(nb.body, "aliasQuality");

    // Enhanced XML puts full name in <formattedFullName> or <formattedFirstName>/<formattedLastName>
    const translations = extractAllBlocks(nb.body, "translation");
    for (const tr of translations) {
      const full =
        extractFirstTagText(tr.body, "formattedFullName") ||
        [extractFirstTagText(tr.body, "formattedFirstName"), extractFirstTagText(tr.body, "formattedLastName")]
          .filter(Boolean)
          .join(" ")
          .trim();
      if (!full) continue;
      aliases.push({
        name: full,
        isPrimary,
        ...(aliasType ? { aliasType } : {}),
        ...(aliasQuality ? { aliasQuality } : {}),
      });
      if (isPrimary && !primaryName) {
        primaryName = full;
      }
    }
  }
  if (!primaryName && aliases.length > 0) {
    primaryName = aliases[0]!.name;
    aliases[0]!.isPrimary = true;
  }
  if (!primaryName) return null;

  // Sanctions programs
  const programsSet = new Set<string>();
  for (const pb of extractAllBlocks(entityXml, "sanctionsProgram")) {
    const prog = pb.body.replace(/<[^>]+>/g, "").trim();
    if (prog) programsSet.add(decodeXmlEntities(prog));
  }
  for (const pb of extractAllBlocks(entityXml, "sanctionsList")) {
    const prog = pb.body.replace(/<[^>]+>/g, "").trim();
    if (prog) programsSet.add(decodeXmlEntities(prog));
  }

  // Secondary fields: DOB / birth year, nationality / citizenship, country / address
  const dobYearsSet = new Set<number>();
  const nationalitiesSet = new Set<string>();
  const countriesSet = new Set<string>();
  const addressesSet = new Set<string>();

  for (const feat of extractAllBlocks(entityXml, "feature")) {
    const featType = (extractFirstTagText(feat.body, "type") ?? "").toLowerCase();
    const featVal = extractFirstTagText(feat.body, "value") ?? "";
    const isoCode = extractFirstTagText(feat.body, "isoCode");

    if (featType.includes("birth") || featType.includes("dob")) {
      const yearMatch = /\b(18\d{2}|19\d{2}|20\d{2})\b/.exec(featVal);
      if (yearMatch) dobYearsSet.add(Number(yearMatch[1]));
      const fromBegin = extractFirstTagText(feat.body, "fromDateBegin");
      const y2 = fromBegin ? /\b(18\d{2}|19\d{2}|20\d{2})\b/.exec(fromBegin) : null;
      if (y2) dobYearsSet.add(Number(y2[1]));
    } else if (featType.includes("nationality") || featType.includes("citizenship")) {
      if (isoCode) nationalitiesSet.add(isoCode.toUpperCase());
      else if (featVal) nationalitiesSet.add(featVal.trim());
    } else if (featType.includes("country")) {
      if (isoCode) countriesSet.add(isoCode.toUpperCase());
      else if (featVal) countriesSet.add(featVal.trim());
    }
  }

  for (const addr of extractAllBlocks(entityXml, "address")) {
    const country = extractFirstTagText(addr.body, "country");
    const iso = addr.body.match(/<country[^>]*\bisoCode\s*=\s*"([^"]+)"/i)?.[1];
    if (iso) countriesSet.add(iso.toUpperCase());
    if (country) countriesSet.add(country.trim());
    const parts = [
      extractFirstTagText(addr.body, "addressLine1"),
      extractFirstTagText(addr.body, "city"),
      extractFirstTagText(addr.body, "stateOrProvince"),
      country,
    ].filter(Boolean);
    if (parts.length > 0) addressesSet.add(parts.join(", "));
  }

  // Hard identifiers: identityDocuments + digital currency / BIC / IMO features
  const identifiers: ParsedOfacIdentifier[] = [];
  for (const doc of extractAllBlocks(entityXml, "identityDocument")) {
    const docType = extractFirstTagText(doc.body, "type") ?? "";
    const docNum = extractFirstTagText(doc.body, "documentNumber") ?? "";
    const issuingCountry = extractFirstTagText(doc.body, "issuingCountry");
    if (docNum) {
      identifiers.push({
        idType: mapIdentifierType(docType),
        idValue: docNum.trim(),
        ...(issuingCountry ? { country: issuingCountry.trim() } : {}),
      });
    }
  }
  for (const feat of extractAllBlocks(entityXml, "feature")) {
    const featType = extractFirstTagText(feat.body, "type") ?? "";
    const featVal = extractFirstTagText(feat.body, "value") ?? "";
    if (!featVal) continue;
    const mapped = mapIdentifierType(featType);
    if (mapped === "crypto_address" || mapped === "bic" || mapped === "vessel_imo" || mapped === "tax_id") {
      identifiers.push({ idType: mapped, idValue: featVal.trim() });
    }
  }

  return {
    source,
    entityId,
    entityType,
    primaryName,
    aliases,
    programs: [...programsSet],
    dobYears: [...dobYearsSet],
    nationalities: [...nationalitiesSet],
    countries: [...countriesSet],
    addresses: [...addressesSet],
    identifiers,
  };
}

/**
 * Stream-parse an OFAC Enhanced XML stream chunk-by-chunk, invoking `onEntity`
 * for each `<entity>...</entity>` without buffering the entire file in memory.
 * Fails loudly on malformed/corrupt/empty XML.
 */
export async function streamParseOfacXml(
  xmlStream: Readable,
  source: OfacSource,
  onEntity: (entity: ParsedOfacEntity) => void | Promise<void>,
): Promise<{ entityCount: number }> {
  let buffer = "";
  let sawXmlStart = false;
  let sawSanctionsRoot = false;
  let sawSanctionsClose = false;
  let entityCount = 0;

  const processBuffer = async (isFinal: boolean): Promise<void> => {
    if (!sawXmlStart && buffer.trim().length > 0) {
      const trimmed = buffer.trimStart();
      if (!trimmed.startsWith("<")) {
        throw new Error(`Corrupt ${source} XML: expected '<' at start of stream`);
      }
      sawXmlStart = true;
    }
    if (!sawSanctionsRoot && /<(?:sanctionsData|sdnList)\b/i.test(buffer)) {
      sawSanctionsRoot = true;
    }
    if (/<\/(?:sanctionsData|sdnList)\s*>/i.test(buffer)) {
      sawSanctionsClose = true;
    }

    while (true) {
      const startIdx = buffer.search(/<entity\b/i);
      if (startIdx === -1) {
        // Retain only a small tail in case "<entity" spans chunk boundary
        if (!isFinal && buffer.length > 64) {
          buffer = buffer.slice(-64);
        }
        break;
      }
      const endMatch = /<\/entity\s*>/i.exec(buffer.slice(startIdx));
      if (!endMatch) {
        if (isFinal) {
          throw new Error(`Corrupt ${source} XML: unclosed <entity> element at EOF`);
        }
        if (startIdx > 0) {
          buffer = buffer.slice(startIdx);
        }
        break;
      }
      const endIdx = startIdx + endMatch.index + endMatch[0].length;
      const entityXml = buffer.slice(startIdx, endIdx);
      buffer = buffer.slice(endIdx);

      const parsed = parseOfacEntityXml(entityXml, source);
      if (parsed) {
        entityCount++;
        await onEntity(parsed);
      }
    }
  };

  for await (const chunk of xmlStream) {
    buffer += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
    await processBuffer(false);
  }
  await processBuffer(true);

  if (!sawXmlStart || !sawSanctionsRoot || !sawSanctionsClose) {
    throw new Error(
      `Corrupt or incomplete ${source} XML: missing valid <sanctionsData>...</sanctionsData> root envelope`,
    );
  }

  return { entityCount };
}

/**
 * Stream-parse the primary `.xml` entry inside an OFAC `.ZIP` buffer or file via `yauzl`.
 */
export async function streamParseOfacZipBuffer(
  zipBuffer: Buffer,
  source: OfacSource,
  onEntity: (entity: ParsedOfacEntity) => void | Promise<void>,
): Promise<{ entityCount: number }> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zipBuffer, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(new Error(`Failed to open ${source} ZIP archive: ${openErr?.message ?? "unknown error"}`));
        return;
      }

      let foundXml = false;
      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (/\/$/.test(entry.fileName) || !entry.fileName.toLowerCase().endsWith(".xml")) {
          zipfile.readEntry();
          return;
        }
        foundXml = true;
        zipfile.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            zipfile.close();
            reject(new Error(`Failed to read ${entry.fileName} from ${source} ZIP: ${streamErr?.message ?? ""}`));
            return;
          }
          streamParseOfacXml(readStream, source, onEntity)
            .then((res) => {
              zipfile.close();
              resolve(res);
            })
            .catch((parseErr) => {
              zipfile.close();
              reject(parseErr);
            });
        });
      });

      zipfile.on("end", () => {
        if (!foundXml) {
          reject(new Error(`Corrupt ${source} ZIP archive: no .xml entry found`));
        }
      });

      zipfile.on("error", (err) => {
        reject(new Error(`Error reading ${source} ZIP archive: ${err.message}`));
      });
    });
  });
}
