// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for ISO 8601-2 EDTF (`@modelscript/edtf`). */
export const EdtfErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `EDTF syntax error near '${snippet}'.`,
  },
  INVERTED_INTERVAL: {
    code: 2001,
    rule: "inverted-interval",
    severity: "error" as const,
    message: (start: string, end: string) => `Inverted EDTF interval: start '${start}' is later than end '${end}'.`,
  },
  INVALID_MONTH: {
    code: 3001,
    rule: "invalid-month",
    severity: "error" as const,
    message: (month: string) => `Invalid EDTF month '${month}'; expected 01-12 or season 21-24.`,
  },
  INVALID_DAY: {
    code: 3002,
    rule: "invalid-day",
    severity: "error" as const,
    message: (day: string, context: string) => `Invalid EDTF day '${day}' in '${context}'.`,
  },
  MALFORMED_QUALIFIER: {
    code: 3003,
    rule: "malformed-qualifier",
    severity: "error" as const,
    message: (qualifier: string) => `Malformed EDTF qualifier '${qualifier}'.`,
  },
};
