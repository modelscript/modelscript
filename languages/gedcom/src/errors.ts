// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for GEDCOM 5.5.1/7.0 (`@modelscript/gedcom`). */
export const GedcomErrorCode = {
  PARSE_ERROR: {
    code: "G1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `GEDCOM syntax error near '${snippet}'.`,
  },
  MISSING_HEADER_OR_TRAILER: {
    code: "G2001",
    rule: "missing-header-or-trailer",
    severity: "error" as const,
    message: (missing: "HEAD" | "TRLR") => `Missing required top-level '0 ${missing}' record.`,
  },
  BROKEN_XREF: {
    code: "G3001",
    rule: "broken-xref",
    severity: "error" as const,
    message: (xref: string, tag: string) =>
      `Broken pointer reference '${xref}' on tag '${tag}' (no matching level-0 record).`,
  },
  ANCESTOR_CYCLE: {
    code: "G4001",
    rule: "ancestor-cycle",
    severity: "error" as const,
    message: (cyclePath: string) => `Parent-child ancestor cycle detected: ${cyclePath}.`,
  },
  CHRONOLOGICAL_ANACHRONISM: {
    code: "G4002",
    rule: "chronological-anachronism",
    severity: "error" as const,
    message: (childId: string, childDate: string, parentId: string, parentDate: string) =>
      `Chronological anachronism: child '${childId}' (born ${childDate}) is recorded before parent '${parentId}' (born ${parentDate}).`,
  },
} as const;

export type GedcomErrorCodeKey = keyof typeof GedcomErrorCode;
