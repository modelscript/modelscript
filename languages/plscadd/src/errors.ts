// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for PLS-CADD line & clearance models (`@modelscript/plscadd`). */
export const PlsCaddErrorCode = {
  EMPTY_MODEL: {
    code: "PLSCADD1001",
    rule: "empty-model",
    severity: "warning" as const,
    message: () => "PLS-CADD model contains no structures, spans, or terrain points.",
  },
  DUPLICATE_STRUCTURE_ID: {
    code: "PLSCADD2001",
    rule: "duplicate-structure-id",
    severity: "error" as const,
    message: (structureId: string) => `Duplicate structure ID '${structureId}'.`,
  },
  UNRESOLVED_REFERENCE: {
    code: "PLSCADD2002",
    rule: "unresolved-reference",
    severity: "error" as const,
    message: (spanId: string, target: string) =>
      `Span '${spanId}' references unresolved structure or conductor '${target}'.`,
  },
  NON_POSITIVE_TENSION: {
    code: "PLSCADD3001",
    rule: "non-positive-tension",
    severity: "error" as const,
    message: (spanId: string, tensionN: string) =>
      `Span '${spanId}' has non-positive horizontal tension (${tensionN} N).`,
  },
  CLEARANCE_VIOLATION: {
    code: "PLSCADD4001",
    rule: "clearance-violation",
    severity: "error" as const,
    message: (spanId: string, clearanceM: string, minClearanceM: string) =>
      `Span '${spanId}' ground clearance (${clearanceM} m) is below minimum required (${minClearanceM} m).`,
  },
  RATED_TENSION_EXCEEDED: {
    code: "PLSCADD4002",
    rule: "rated-tension-exceeded",
    severity: "error" as const,
    message: (spanId: string, tensionN: string, conductorName: string, ratedN: string) =>
      `Span '${spanId}' tension (${tensionN} N) exceeds conductor '${conductorName}' rated strength (${ratedN} N).`,
  },
};
