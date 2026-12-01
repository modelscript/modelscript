// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for SPARQL queries (`@modelscript/sparql`). */
export const SparqlErrorCode = {
  PARSE_ERROR: {
    code: "S1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `SPARQL syntax error near '${snippet}'.`,
  },
  UNDECLARED_PREFIX: {
    code: "S2001",
    rule: "undeclared-prefix",
    severity: "error" as const,
    message: (prefix: string, qname: string) => `Undeclared prefix '${prefix}' in '${qname}'.`,
  },
  DUPLICATE_PREFIX: {
    code: "S2002",
    rule: "duplicate-prefix",
    severity: "warning" as const,
    message: (prefix: string) => `Prefix '${prefix}' is declared more than once.`,
  },
  UNBOUND_SELECT_VARIABLE: {
    code: "S3001",
    rule: "unbound-select-variable",
    severity: "warning" as const,
    message: (varName: string) => `Projected variable '?${varName}' is never bound in the WHERE clause.`,
  },
  DISALLOWED_SERVICE: {
    code: "S4001",
    rule: "disallowed-service",
    severity: "error" as const,
    message: () => "Federated SPARQL SERVICE clauses are not permitted.",
  },
};
