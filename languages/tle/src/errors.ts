// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/tle` (TLE1001–TLE4002).
 */

export type TleDiagnosticSeverity = "error" | "warning" | "info";

export const TleErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "TLE1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in NORAD TLE deck: ${detail}.`,
  },
  INVALID_LINE_LENGTH: {
    code: 1002,
    id: "TLE1002",
    rule: "invalid-line-length",
    severity: "error" as const,
    message: (lineNumber: number, actualLength: number) =>
      `TLE Line ${lineNumber} must be exactly 69 columns wide, found ${actualLength}.`,
  },
  DUPLICATE_CATALOG_ENTRY: {
    code: 2001,
    id: "TLE2001",
    rule: "duplicate-catalog-entry",
    severity: "error" as const,
    message: (catalogNumber: number) =>
      `Duplicate NORAD catalog number '${String(catalogNumber).padStart(5, "0")}' in TLE catalog.`,
  },
  CATALOG_NUMBER_MISMATCH: {
    code: 2002,
    id: "TLE2002",
    rule: "catalog-number-mismatch",
    severity: "error" as const,
    message: (line1Cat: number, line2Cat: number) =>
      `Catalog number mismatch between Line 1 (${String(line1Cat).padStart(5, "0")}) and Line 2 (${String(line2Cat).padStart(5, "0")}).`,
  },
  CHECKSUM_MISMATCH: {
    code: 3001,
    id: "TLE3001",
    rule: "checksum-mismatch",
    severity: "error" as const,
    message: (lineNumber: number, expected: number, actual: number) =>
      `Modulo-10 checksum mismatch on TLE Line ${lineNumber}: expected ${expected}, found ${actual}.`,
  },
  ELEMENT_OUT_OF_RANGE: {
    code: 3002,
    id: "TLE3002",
    rule: "element-out-of-range",
    severity: "error" as const,
    message: (field: string, value: number, range: string) =>
      `Orbital element '${field}' value ${value} is outside valid domain ${range}.`,
  },
  HIGH_ECCENTRICITY_OR_DECAY: {
    code: 4001,
    id: "TLE4001",
    rule: "high-eccentricity-or-decay",
    severity: "warning" as const,
    message: (detail: string) => `Orbital regime warning: ${detail}.`,
  },
  LEGACY_EPHEMERIS_TYPE: {
    code: 4002,
    id: "TLE4002",
    rule: "legacy-ephemeris-type",
    severity: "warning" as const,
    message: (ephemerisType: number) => `Non-standard ephemeris type '${ephemerisType}' (0 is standard SGP4/SDP4).`,
  },
} as const;

export type TleErrorCodeKey = keyof typeof TleErrorCode;
