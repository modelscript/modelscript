// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Corpus Query Processor DSL (`@modelscript/cqp`). */
export const CqpErrorCode = {
  PARSE_ERROR: {
    code: "CQP1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `CQP syntax error near '${snippet}'.`,
  },
  UNKNOWN_WITHIN_TAG: {
    code: "CQP2001",
    rule: "unknown-within-tag",
    severity: "error" as const,
    message: (tagName: string) => `Unknown structural 'within' tag '${tagName}'.`,
  },
  EMPTY_QUERY: {
    code: "CQP2002",
    rule: "empty-query",
    severity: "error" as const,
    message: () => "Empty CQP query; expected at least one token pattern or query expression.",
  },
  INVALID_REGEX: {
    code: "CQP3001",
    rule: "invalid-regex",
    severity: "error" as const,
    message: (pattern: string, detail: string) => `Invalid regular expression '${pattern}': ${detail}`,
  },
  INVALID_QUANTIFIER: {
    code: "CQP3002",
    rule: "invalid-quantifier",
    severity: "error" as const,
    message: (min: number, max: number) => `Invalid quantifier bounds '{${min},${max}}': minimum exceeds maximum.`,
  },
} as const;
