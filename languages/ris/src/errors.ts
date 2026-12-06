// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for RIS (`@modelscript/ris`). */
export const RisErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "RIS1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `RIS syntax error near '${snippet}'.`,
  },
  MALFORMED_TAG_LINE: {
    code: 2001,
    id: "RIS2001",
    rule: "malformed-tag-line",
    severity: "error" as const,
    message: (line: string) => `Malformed RIS tag line '${line}'; expected 'XX  - value' (matching ^[A-Z0-9]{2}  - ).`,
  },
  MISSING_TY: {
    code: 3001,
    id: "RIS3001",
    rule: "missing-ty",
    severity: "error" as const,
    message: () => "RIS record is missing opening 'TY  - ' (type of reference) tag.",
  },
  MISSING_ER: {
    code: 3002,
    id: "RIS3002",
    rule: "missing-er",
    severity: "error" as const,
    message: (refType?: string) =>
      refType
        ? `RIS record of type '${refType}' is missing closing 'ER  - ' terminator.`
        : "RIS record is missing closing 'ER  - ' terminator.",
  },
  INVALID_YEAR: {
    code: 3003,
    id: "RIS3003",
    rule: "invalid-year",
    severity: "error" as const,
    message: (tag: string, value: string) =>
      `Invalid publication year '${value}' in '${tag}' tag; expected YYYY or YYYY/MM/DD/.`,
  },
} as const;

export type RisErrorKey = keyof typeof RisErrorCode;
