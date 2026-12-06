// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for GNU LilyPond (`@modelscript/lilypond`). */
export const LilypondErrorCode = {
  PARSE_ERROR: {
    code: "LY1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `LilyPond syntax error near '${snippet}'.`,
  },
  UNCLOSED_BLOCK: {
    code: "LY1002",
    rule: "unclosed-block",
    severity: "error" as const,
    message: (delimiter: string) => `Unclosed or unmatched LilyPond '${delimiter}' block.`,
  },
  MISSING_VERSION: {
    code: "LY2001",
    rule: "missing-version",
    severity: "warning" as const,
    message: () => `Missing '\\version "..."' statement; add a LilyPond version header (e.g. '\\version "2.24.0"').`,
  },
  INVALID_PITCH_DURATION: {
    code: "LY3001",
    rule: "invalid-pitch-duration",
    severity: "error" as const,
    message: (token: string, reason: string) => `Invalid LilyPond pitch/duration token '${token}': ${reason}.`,
  },
  BAR_DURATION_MISMATCH: {
    code: "LY3002",
    rule: "bar-duration-mismatch",
    severity: "error" as const,
    message: (barNumber: number, actual: string, expected: string) =>
      `Bar check failed at bar ${barNumber}: got ${actual} whole note(s), expected ${expected}.`,
  },
} as const;

export type LilypondErrorCodeKey = keyof typeof LilypondErrorCode;
