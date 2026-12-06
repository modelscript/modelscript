// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Praat TextGrid (`@modelscript/textgrid`). */
export const TextGridErrorCode = {
  PARSE_ERROR: {
    code: "TG1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `TextGrid syntax error near '${snippet}'.`,
  },
  INVALID_BOUNDS: {
    code: "TG2001",
    rule: "invalid-bounds",
    severity: "error" as const,
    message: (scope: string, xmin: number, xmax: number) =>
      `Invalid time bounds in ${scope}: xmin (${xmin}) exceeds xmax (${xmax}).`,
  },
  TIER_OUT_OF_BOUNDS: {
    code: "TG2002",
    rule: "tier-out-of-bounds",
    severity: "error" as const,
    message: (tierName: string, tierMin: number, tierMax: number, docMin: number, docMax: number) =>
      `Tier '${tierName}' bounds [${tierMin}, ${tierMax}] exceed global TextGrid range [${docMin}, ${docMax}].`,
  },
  INTERVAL_OVERLAP_OR_ORDER: {
    code: "TG2003",
    rule: "interval-overlap-or-order",
    severity: "error" as const,
    message: (tierName: string, detail: string) =>
      `Interval or point ordering/overlap error in tier '${tierName}': ${detail}`,
  },
  SIZE_MISMATCH: {
    code: "TG2004",
    rule: "size-mismatch",
    severity: "error" as const,
    message: (scope: string, declared: number, actual: number) =>
      `Size mismatch in ${scope}: declared size ${declared}, found ${actual}.`,
  },
} as const;
