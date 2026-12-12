// SPDX-License-Identifier: AGPL-3.0-or-later

const CORPORATE_SUFFIXES = new Set([
  "llc",
  "l.l.c",
  "ltd",
  "limited",
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "plc",
  "gmbh",
  "ag",
  "sa",
  "s.a",
  "sarl",
  "bv",
  "nv",
  "lp",
  "llp",
  "jsc",
  "pjsc",
  "ojsc",
  "ooo",
  "fzco",
  "fze",
]);

/**
 * Lowercase, strip Unicode accents/diacritics, strip punctuation, and collapse whitespace.
 */
export function normalizeText(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{Diacritic}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize an individual or corporate name; for entities (or general name matching),
 * strips trailing/standalone noisy corporate suffixes (LLC, Ltd, Inc, Corp, etc.).
 */
export function normalizeEntityName(input: string, stripCorporateSuffixes = true): string {
  const base = normalizeText(input);
  if (!base || !stripCorporateSuffixes) return base;
  const tokens = base.split(" ").filter(Boolean);
  const kept = tokens.filter((tok, idx) => {
    // Only strip corporate suffixes if we retain at least one meaningful token
    if (tokens.length <= 1) return true;
    if (idx === 0 && !CORPORATE_SUFFIXES.has(tok)) return true;
    return !CORPORATE_SUFFIXES.has(tok);
  });
  return (kept.length > 0 ? kept : tokens).join(" ");
}

/**
 * Normalize hard identifiers (passport, national ID, tax ID, BIC, crypto address, vessel IMO).
 * Strips whitespace/punctuation and optional "IMO" prefix on vessel IMO numbers.
 */
export function normalizeIdentifier(idValue: string, idType?: string): string {
  let clean = idValue
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  if (idType === "vessel_imo" && clean.startsWith("imo")) {
    clean = clean.slice(3);
  }
  return clean;
}

/**
 * Jaro-Winkler similarity in [0, 1].
 */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const len1 = a.length;
  const len2 = b.length;
  if (len1 === 0 || len2 === 0) return 0;

  const matchDistance = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);
  const aMatches = new Array<boolean>(len1).fill(false);
  const bMatches = new Array<boolean>(len2).fill(false);

  let matches = 0;
  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, len2);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = true;
      bMatches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }

  const jaro = (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;
  let prefix = 0;
  const maxPrefix = Math.min(4, len1, len2);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) {
    prefix++;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

/**
 * Token-set similarity (Jaccard + soft token matching via Jaro-Winkler) in [0, 1].
 */
export function tokenSetSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const tokensA = a.split(" ").filter(Boolean);
  const tokensB = b.split(" ").filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  const intersection: string[] = [];
  for (const t of setA) {
    if (setB.has(t)) intersection.push(t);
  }
  const unionSize = new Set([...setA, ...setB]).size;
  if (intersection.length === setA.size && intersection.length === setB.size) return 1;

  // Exact token overlap + soft Jaro-Winkler on sorted token strings
  const jaccard = intersection.length / Math.max(1, unionSize);
  const sortedA = [...setA].sort().join(" ");
  const sortedB = [...setB].sort().join(" ");
  const jwSorted = jaroWinkler(sortedA, sortedB);
  return Math.max(jaccard, jwSorted * 0.98);
}

/**
 * Extract 4-digit birth year from a date/DOB string (e.g., "1975-04-12", "12 Apr 1975", "1975").
 */
export function extractBirthYear(dob?: string | number | null): number | null {
  if (dob === undefined || dob === null) return null;
  if (typeof dob === "number") {
    return dob >= 1850 && dob <= 2100 ? Math.floor(dob) : null;
  }
  const m = /\b(18\d{2}|19\d{2}|20\d{2})\b/.exec(String(dob));
  return m ? Number(m[1]) : null;
}
