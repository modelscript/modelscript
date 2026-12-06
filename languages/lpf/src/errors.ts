// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Linked Places Format / GeoJSON-T (`@modelscript/lpf`). */
export const LpfErrorCode = {
  PARSE_ERROR: {
    code: "L1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `LPF JSON syntax error near '${snippet}'.`,
  },
  MISSING_FEATURE_COLLECTION: {
    code: "L2001",
    rule: "missing-feature-collection",
    severity: "error" as const,
    message: (detail: string) =>
      `LPF document root must be a GeoJSON-T FeatureCollection with a 'features' array (${detail}).`,
  },
  MISSING_FEATURE_IDENTITY: {
    code: "L2002",
    rule: "missing-feature-identity",
    severity: "error" as const,
    message: (index: number, missingField: string) => `Feature[${index}] is missing required '${missingField}'.`,
  },
  INVERTED_TIMESPAN: {
    code: "L3001",
    rule: "inverted-timespan",
    severity: "error" as const,
    message: (startStr: string, endStr: string) =>
      `Inverted when.timespans interval: start ('${startStr}') is later than end ('${endStr}').`,
  },
  COORDINATE_OUT_OF_RANGE: {
    code: "L3002",
    rule: "coordinate-out-of-range",
    severity: "error" as const,
    message: (lon: number, lat: number) =>
      `Out-of-range WGS-84 coordinate [${lon}, ${lat}] (expected lon in [-180, 180] and lat in [-90, 90]).`,
  },
} as const;

export type LpfErrorCodeKey = keyof typeof LpfErrorCode;
