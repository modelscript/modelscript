// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for ABC Music Notation (`@modelscript/abc`). */
export const AbcErrorCode = {
  PARSE_ERROR: {
    code: "ABC1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `ABC syntax error near '${snippet}'.`,
  },
  MISSING_REQUIRED_HEADER: {
    code: "ABC2001",
    rule: "missing-required-header",
    severity: "error" as const,
    message: (field: string) => `Missing required ABC tune header '${field}:'.`,
  },
  INVALID_METER: {
    code: "ABC2002",
    rule: "invalid-meter",
    severity: "error" as const,
    message: (value: string) => `Invalid ABC 'M:' meter '${value}'; expected 'C', 'C|', 'none', or '<num>/<den>'.`,
  },
  INVALID_UNIT_LENGTH: {
    code: "ABC2003",
    rule: "invalid-unit-length",
    severity: "error" as const,
    message: (value: string) =>
      `Invalid ABC 'L:' unit note length '${value}'; expected '1/<power-of-2>' (e.g. '1/8', '1/16').`,
  },
  BAR_DURATION_MISMATCH: {
    code: "ABC3001",
    rule: "bar-duration-mismatch",
    severity: "error" as const,
    message: (barNumber: number, actual: string, expected: string) =>
      `Bar ${barNumber} duration mismatch: got ${actual} whole note(s), expected ${expected}.`,
  },
} as const;

export type AbcErrorCodeKey = keyof typeof AbcErrorCode;
