// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for ANNIS Query Language (`@modelscript/annisql`). */
export const AnnisqlErrorCode = {
  PARSE_ERROR: {
    code: "AQL1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `ANNISQL syntax error near '${snippet}'.`,
  },
  UNDEFINED_NODE_REF: {
    code: "AQL2001",
    rule: "undefined-node-ref",
    severity: "error" as const,
    message: (ref: string, nodeCount: number) =>
      `Undefined node reference '${ref}': query defines only ${nodeCount} node(s).`,
  },
  EMPTY_QUERY: {
    code: "AQL2002",
    rule: "empty-query",
    severity: "error" as const,
    message: () => "Empty ANNISQL query; expected at least one node expression or constraint.",
  },
  INVALID_REGEX: {
    code: "AQL3001",
    rule: "invalid-regex",
    severity: "error" as const,
    message: (pattern: string, detail: string) => `Invalid regular expression '/${pattern}/': ${detail}`,
  },
} as const;
