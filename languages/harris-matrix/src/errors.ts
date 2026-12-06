// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Harris Matrix DSL (`@modelscript/harris-matrix`). */
export const HmErrorCode = {
  PARSE_ERROR: {
    code: "HM1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `Harris Matrix syntax error near '${snippet}'.`,
  },
  DUPLICATE_UNIT: {
    code: "HM2001",
    rule: "duplicate-unit",
    severity: "error" as const,
    message: (unitId: string) => `Duplicate stratigraphic unit '${unitId}'.`,
  },
  UNDEFINED_CONTEXT: {
    code: "HM2002",
    rule: "undefined-context",
    severity: "error" as const,
    message: (targetId: string, relation: string, unitId: string) =>
      `Undefined context ID '${targetId}' referenced in '${relation}' of unit '${unitId}'.`,
  },
  SELF_REFERENCE: {
    code: "HM2003",
    rule: "self-reference",
    severity: "error" as const,
    message: (unitId: string, relation: string) =>
      `Stratigraphic unit '${unitId}' cannot reference itself in '${relation}'.`,
  },
  STRATIGRAPHIC_CYCLE: {
    code: "HM3001",
    rule: "stratigraphic-cycle",
    severity: "error" as const,
    message: (cyclePath: string) => `Stratigraphic cycle detected (including cuts/equal relations): ${cyclePath}.`,
  },
  CHRONOLOGICAL_INVERSION: {
    code: "HM4001",
    rule: "chronological-inversion",
    severity: "error" as const,
    message: (laterId: string, laterEdtf: string, earlierId: string, earlierEdtf: string, relation: string) =>
      `Chronological inversion: unit '${laterId}' (${laterEdtf}) is stratigraphically later than '${earlierId}' (${earlierEdtf}) via '${relation}', but dates strictly earlier.`,
  },
} as const;

export type HmErrorCodeKey = keyof typeof HmErrorCode;
