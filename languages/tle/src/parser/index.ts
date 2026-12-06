// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom fixed-width 69-column NORAD TLE (Two-Line Element Set) parser.
 *
 * Parses optional Line 0 satellite titles, Line 1 orbital/drag metadata,
 * Line 2 Keplerian elements, modulo-10 checksums, and derived two-body
 * orbital state quantities (`a`, `T`, `h`, `E`, `nu`, `r0`, `vr0`, `omega0`).
 */

import path from "node:path";
import { TleErrorCode } from "../errors.js";
import type {
  TleClassification,
  TleComment,
  TleLine1,
  TleLine2,
  TleOrbitalDerived,
  TleParseDiagnostic,
  TleProgram,
  TleRecord,
  TleSpan,
} from "../types.js";

/** Standard Earth gravitational parameter (km^3 / s^2). */
export const MU_EARTH_KM3_S2 = 398600.4418;
/** WGS-84 Earth equatorial radius (km). */
export const R_EARTH_KM = 6378.137;
/** Seconds per solar day. */
export const SECONDS_PER_DAY = 86400.0;

interface RawLine {
  raw: string;
  trimmed: string;
  line: number;
  startOffset: number;
  endOffset: number;
}

/**
 * Computes the standard NORAD TLE modulo-10 checksum over columns 1..68.
 * Digits contribute their numeric value; `'-'` contributes `1`; all other characters contribute `0`.
 */
export function computeTleChecksum(line: string): number {
  const limit = Math.min(68, line.length);
  let sum = 0;
  for (let i = 0; i < limit; i++) {
    const ch = line.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      sum += ch - 48;
    } else if (ch === 45) {
      sum += 1;
    }
  }
  return sum % 10;
}

/**
 * Parses NORAD implied-decimal scientific notation (`±DDDDD±D` -> `±0.DDDDD * 10^(±D)`).
 */
export function parseImpliedDecimalExponent(field: string): number | null {
  const s = field.trim();
  if (!s) return null;
  const match = /^([+-]?)(\d{5})([+-]\d)$/.exec(s);
  if (match) {
    const sign = match[1] === "-" ? -1 : 1;
    const mantissa = Number.parseInt(match[2]!, 10) / 100000;
    const exp = Number.parseInt(match[3]!, 10);
    return sign * mantissa * Math.pow(10, exp);
  }
  const fallback = Number.parseFloat(s);
  return Number.isFinite(fallback) ? fallback : null;
}

function makeSpan(rawLine: RawLine): TleSpan {
  return {
    startOffset: rawLine.startOffset,
    endOffset: rawLine.endOffset,
    line: rawLine.line,
    col: 1,
    endLine: rawLine.line,
    endCol: Math.max(1, rawLine.raw.length + 1),
  };
}

function splitSourceLines(text: string): RawLine[] {
  const lines: RawLine[] = [];
  let offset = 0;
  let lineNum = 1;
  while (offset <= text.length) {
    const nlIdx = text.indexOf("\n", offset);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const slice = text.slice(offset, lineEnd);
    const raw = slice.endsWith("\r") ? slice.slice(0, -1) : slice;
    lines.push({
      raw,
      trimmed: raw.trim(),
      line: lineNum,
      startOffset: offset,
      endOffset: offset + raw.length,
    });
    if (nlIdx === -1) break;
    offset = nlIdx + 1;
    lineNum++;
  }
  return lines;
}

function parseStrictNumber(slice: string): number {
  const trimmed = slice.trim();
  if (!trimmed) return Number.NaN;
  const val = Number(trimmed);
  return Number.isFinite(val) ? val : Number.NaN;
}

function parseStrictInt(slice: string): number {
  const trimmed = slice.trim();
  if (!trimmed || !/^[+-]?\d+$/.test(trimmed)) return Number.NaN;
  return Number.parseInt(trimmed, 10);
}

function isLine1Candidate(raw: string): boolean {
  return /^1[ \t]+\d{5}/.test(raw);
}

function isLine2Candidate(raw: string): boolean {
  return /^2[ \t]+\d{5}/.test(raw);
}

function parseLine1(rawLine: RawLine, diagnostics: TleParseDiagnostic[]): TleLine1 {
  const raw = rawLine.raw;
  const span = makeSpan(rawLine);

  if (raw.length !== 69) {
    diagnostics.push({
      code: "TLE1002",
      message: TleErrorCode.INVALID_LINE_LENGTH.message(1, raw.length),
      span,
    });
  }

  const padded = raw.padEnd(69, " ");
  const catalogNumberStr = padded.slice(2, 7).trim();
  const catalogNumber = parseStrictInt(catalogNumberStr);
  const classChar = padded.slice(7, 8).toUpperCase();
  const classification: TleClassification = classChar === "C" ? "C" : classChar === "S" ? "S" : "U";
  if (classChar !== "U" && classChar !== "C" && classChar !== "S" && classChar !== " ") {
    diagnostics.push({
      code: "TLE1001",
      message: TleErrorCode.SYNTAX_ERROR.message(
        `Invalid classification '${classChar}' on Line 1 (expected U, C, or S)`,
      ),
      span,
    });
  }

  const intlDesignator = padded.slice(9, 17).trim();
  const launchYearRaw = parseStrictInt(padded.slice(9, 11));
  const launchNumberRaw = parseStrictInt(padded.slice(11, 14));
  const launchPiece = padded.slice(14, 17).trim();

  const epochYearRaw = parseStrictInt(padded.slice(18, 20));
  const epochYear = Number.isFinite(epochYearRaw) ? epochYearRaw : 0;
  const epochFullYear = epochYear >= 57 ? 1900 + epochYear : 2000 + epochYear;
  const epochDay = parseStrictNumber(padded.slice(20, 32));
  const ndot = parseStrictNumber(padded.slice(33, 43));
  const nddot = parseImpliedDecimalExponent(padded.slice(44, 52));
  const bstar = parseImpliedDecimalExponent(padded.slice(53, 61));
  const ephemerisTypeRaw = parseStrictInt(padded.slice(62, 63));
  const elementSetRaw = parseStrictInt(padded.slice(64, 68));
  const checksumRaw = parseStrictInt(padded.slice(68, 69));
  const computedChecksum = computeTleChecksum(padded);

  if (
    !Number.isFinite(catalogNumber) ||
    !Number.isFinite(epochDay) ||
    !Number.isFinite(ndot) ||
    nddot === null ||
    bstar === null ||
    !Number.isFinite(checksumRaw)
  ) {
    diagnostics.push({
      code: "TLE1001",
      message: TleErrorCode.SYNTAX_ERROR.message("Unparseable numeric field in TLE Line 1"),
      span,
    });
  }

  const checksum = Number.isFinite(checksumRaw) ? checksumRaw : -1;

  return {
    raw,
    lineNumber: 1,
    catalogNumber: Number.isFinite(catalogNumber) ? catalogNumber : 0,
    catalogNumberStr,
    classification,
    intlDesignator,
    launchYear: Number.isFinite(launchYearRaw) ? launchYearRaw : 0,
    launchNumber: Number.isFinite(launchNumberRaw) ? launchNumberRaw : 0,
    launchPiece,
    epochYear,
    epochFullYear,
    epochDay: Number.isFinite(epochDay) ? epochDay : 0,
    ndot: Number.isFinite(ndot) ? ndot : 0,
    nddot: nddot ?? 0,
    bstar: bstar ?? 0,
    ephemerisType: Number.isFinite(ephemerisTypeRaw) ? ephemerisTypeRaw : 0,
    elementSetNumber: Number.isFinite(elementSetRaw) ? elementSetRaw : 0,
    checksum,
    computedChecksum,
    checksumValid: checksum === computedChecksum && raw.length === 69,
    span,
  };
}

function parseLine2(rawLine: RawLine, diagnostics: TleParseDiagnostic[]): TleLine2 {
  const raw = rawLine.raw;
  const span = makeSpan(rawLine);

  if (raw.length !== 69) {
    diagnostics.push({
      code: "TLE1002",
      message: TleErrorCode.INVALID_LINE_LENGTH.message(2, raw.length),
      span,
    });
  }

  const padded = raw.padEnd(69, " ");
  const catalogNumberStr = padded.slice(2, 7).trim();
  const catalogNumber = parseStrictInt(catalogNumberStr);
  const inclination = parseStrictNumber(padded.slice(8, 16));
  const raan = parseStrictNumber(padded.slice(17, 25));
  const eccDigits = padded.slice(26, 33).trim();
  const eccentricity = /^\d{1,7}$/.test(eccDigits) ? Number.parseFloat(`0.${eccDigits.padStart(7, "0")}`) : Number.NaN;
  const argPerigee = parseStrictNumber(padded.slice(34, 42));
  const meanAnomaly = parseStrictNumber(padded.slice(43, 51));
  const meanMotion = parseStrictNumber(padded.slice(52, 63));
  const revolutionRaw = parseStrictInt(padded.slice(63, 68));
  const checksumRaw = parseStrictInt(padded.slice(68, 69));
  const computedChecksum = computeTleChecksum(padded);

  if (
    !Number.isFinite(catalogNumber) ||
    !Number.isFinite(inclination) ||
    !Number.isFinite(raan) ||
    !Number.isFinite(eccentricity) ||
    !Number.isFinite(argPerigee) ||
    !Number.isFinite(meanAnomaly) ||
    !Number.isFinite(meanMotion) ||
    !Number.isFinite(checksumRaw)
  ) {
    diagnostics.push({
      code: "TLE1001",
      message: TleErrorCode.SYNTAX_ERROR.message("Unparseable Keplerian field in TLE Line 2"),
      span,
    });
  }

  const checksum = Number.isFinite(checksumRaw) ? checksumRaw : -1;

  return {
    raw,
    lineNumber: 2,
    catalogNumber: Number.isFinite(catalogNumber) ? catalogNumber : 0,
    catalogNumberStr,
    inclination: Number.isFinite(inclination) ? inclination : 0,
    raan: Number.isFinite(raan) ? raan : 0,
    eccentricity: Number.isFinite(eccentricity) ? eccentricity : 0,
    argPerigee: Number.isFinite(argPerigee) ? argPerigee : 0,
    meanAnomaly: Number.isFinite(meanAnomaly) ? meanAnomaly : 0,
    meanMotion: Number.isFinite(meanMotion) ? meanMotion : 0,
    revolutionNumber: Number.isFinite(revolutionRaw) ? revolutionRaw : 0,
    checksum,
    computedChecksum,
    checksumValid: checksum === computedChecksum && raw.length === 69,
    span,
  };
}

/**
 * Computes derived two-body orbital parameters and initial polar state `(r, vr, theta, omega)`
 * from a parsed Line 2 Keplerian element set.
 */
export function computeDerivedOrbit(line2: TleLine2): TleOrbitalDerived {
  const nRevPerDay = line2.meanMotion > 0 ? line2.meanMotion : 15.0;
  const e = line2.eccentricity >= 0 && line2.eccentricity < 1 ? line2.eccentricity : 0.0;

  const nRadPerSec = (nRevPerDay * 2 * Math.PI) / SECONDS_PER_DAY;
  const semiMajorAxisKm = Math.cbrt(MU_EARTH_KM3_S2 / (nRadPerSec * nRadPerSec));
  const orbitalPeriodSec = SECONDS_PER_DAY / nRevPerDay;
  const angularMomentumKm2PerSec = Math.sqrt(MU_EARTH_KM3_S2 * semiMajorAxisKm * (1 - e * e));

  const meanAnomalyRad = ((line2.meanAnomaly * Math.PI) / 180) % (2 * Math.PI);
  let eccentricAnomalyRad = meanAnomalyRad;
  for (let iter = 0; iter < 12; iter++) {
    const f = eccentricAnomalyRad - e * Math.sin(eccentricAnomalyRad) - meanAnomalyRad;
    const fp = 1 - e * Math.cos(eccentricAnomalyRad);
    if (Math.abs(fp) > 1e-12) {
      eccentricAnomalyRad -= f / fp;
    }
  }

  const sinHalfE = Math.sin(eccentricAnomalyRad / 2);
  const cosHalfE = Math.cos(eccentricAnomalyRad / 2);
  let trueAnomalyRad = 2 * Math.atan2(Math.sqrt(1 + e) * sinHalfE, Math.sqrt(1 - e) * cosHalfE);
  if (trueAnomalyRad < 0) {
    trueAnomalyRad += 2 * Math.PI;
  }

  const initialRadiusKm = semiMajorAxisKm * (1 - e * Math.cos(eccentricAnomalyRad));
  const initialRadialVelocityKmPerSec =
    angularMomentumKm2PerSec > 0 ? (MU_EARTH_KM3_S2 / angularMomentumKm2PerSec) * e * Math.sin(trueAnomalyRad) : 0;
  const initialAngularRateRadPerSec =
    initialRadiusKm > 0 ? angularMomentumKm2PerSec / (initialRadiusKm * initialRadiusKm) : 0;

  const perigeeAltitudeKm = semiMajorAxisKm * (1 - e) - R_EARTH_KM;
  const apogeeAltitudeKm = semiMajorAxisKm * (1 + e) - R_EARTH_KM;

  return {
    semiMajorAxisKm,
    orbitalPeriodSec,
    angularMomentumKm2PerSec,
    eccentricAnomalyRad,
    trueAnomalyRad,
    initialRadiusKm,
    initialRadialVelocityKmPerSec,
    initialAngularRateRadPerSec,
    perigeeAltitudeKm,
    apogeeAltitudeKm,
  };
}

function cleanSatelliteTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (/^0[ \t]+/.test(trimmed)) {
    return trimmed.slice(2).trim();
  }
  return trimmed;
}

/**
 * Parses a NORAD TLE / 3LE catalog string into a structured `TleProgram`.
 */
export function parseTle(text: string, uri: string = "sample.tle"): TleProgram {
  const rawLines = splitSourceLines(text);
  const records: TleRecord[] = [];
  const comments: TleComment[] = [];
  const parseDiagnostics: TleParseDiagnostic[] = [];

  let pendingTitle: RawLine | null = null;
  let pendingLine1: { parsed: TleLine1; titleLine: RawLine | null } | null = null;

  for (const rawLine of rawLines) {
    if (!rawLine.trimmed) {
      continue;
    }

    if (rawLine.trimmed.startsWith("#")) {
      comments.push({
        text: rawLine.trimmed.slice(1).trim(),
        span: makeSpan(rawLine),
      });
      continue;
    }

    if (isLine1Candidate(rawLine.raw)) {
      if (pendingLine1 !== null) {
        parseDiagnostics.push({
          code: "TLE1001",
          message: TleErrorCode.SYNTAX_ERROR.message(
            `Line 1 for catalog '${pendingLine1.parsed.catalogNumberStr}' is missing a following Line 2`,
          ),
          span: pendingLine1.parsed.span,
        });
      }
      const parsedL1 = parseLine1(rawLine, parseDiagnostics);
      pendingLine1 = { parsed: parsedL1, titleLine: pendingTitle };
      pendingTitle = null;
      continue;
    }

    if (isLine2Candidate(rawLine.raw)) {
      const parsedL2 = parseLine2(rawLine, parseDiagnostics);
      if (pendingLine1 === null) {
        parseDiagnostics.push({
          code: "TLE1001",
          message: TleErrorCode.SYNTAX_ERROR.message(
            `Unexpected TLE Line 2 for catalog '${parsedL2.catalogNumberStr}' without a preceding Line 1`,
          ),
          span: parsedL2.span,
        });
        pendingTitle = null;
        continue;
      }

      const titleLine = pendingLine1.titleLine;
      const line1 = pendingLine1.parsed;
      pendingLine1 = null;

      const hasNameLine = titleLine !== null;
      const satName = hasNameLine
        ? cleanSatelliteTitle(titleLine.raw)
        : `NORAD ${line1.catalogNumberStr || String(line1.catalogNumber)}`;
      const nameSpan = hasNameLine ? makeSpan(titleLine) : undefined;
      const startSpan = nameSpan ?? line1.span;
      const recordSpan: TleSpan = {
        startOffset: startSpan.startOffset,
        endOffset: parsedL2.span.endOffset,
        line: startSpan.line,
        col: startSpan.col,
        endLine: parsedL2.span.endLine,
        endCol: parsedL2.span.endCol,
      };

      records.push({
        name: satName,
        hasNameLine,
        nameSpan,
        catalogNumber: line1.catalogNumber,
        line1,
        line2: parsedL2,
        derived: computeDerivedOrbit(parsedL2),
        span: recordSpan,
      });
      continue;
    }

    // Any other non-empty, non-comment line is treated as a Line 0 satellite title
    if (pendingLine1 !== null) {
      parseDiagnostics.push({
        code: "TLE1001",
        message: TleErrorCode.SYNTAX_ERROR.message(
          `Line 1 for catalog '${pendingLine1.parsed.catalogNumberStr}' is missing a following Line 2`,
        ),
        span: pendingLine1.parsed.span,
      });
      pendingLine1 = null;
    }
    if (pendingTitle !== null) {
      parseDiagnostics.push({
        code: "TLE1001",
        message: TleErrorCode.SYNTAX_ERROR.message(
          `Orphan satellite title line '${pendingTitle.trimmed}' without following TLE Line 1 and Line 2`,
        ),
        span: makeSpan(pendingTitle),
      });
    }
    pendingTitle = rawLine;
  }

  if (pendingLine1 !== null) {
    parseDiagnostics.push({
      code: "TLE1001",
      message: TleErrorCode.SYNTAX_ERROR.message(
        `Line 1 for catalog '${pendingLine1.parsed.catalogNumberStr}' reached end of file without Line 2`,
      ),
      span: pendingLine1.parsed.span,
    });
  } else if (pendingTitle !== null) {
    parseDiagnostics.push({
      code: "TLE1001",
      message: TleErrorCode.SYNTAX_ERROR.message(
        `Orphan satellite title line '${pendingTitle.trimmed}' at end of file`,
      ),
      span: makeSpan(pendingTitle),
    });
  }

  const baseName = path.basename(uri, path.extname(uri)) || "tle_catalog";
  const programName = records.length === 1 && records[0] ? records[0].name : baseName;

  return {
    uri,
    name: programName,
    records,
    comments,
    parseDiagnostics,
  };
}
