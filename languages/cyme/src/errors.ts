// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for CYME distribution networks (`@modelscript/cyme`). */
export const CymeErrorCode = {
  EMPTY_NETWORK: {
    code: "CYME1001",
    rule: "empty-network",
    severity: "warning" as const,
    message: () => "CYME network contains no nodes.",
  },
  DUPLICATE_NODE: {
    code: "CYME2001",
    rule: "duplicate-node",
    severity: "error" as const,
    message: (nodeId: string) => `Duplicate NodeID '${nodeId}'.`,
  },
  UNRESOLVED_NODE: {
    code: "CYME2002",
    rule: "unresolved-node",
    severity: "error" as const,
    message: (elementId: string, nodeId: string) => `Element '${elementId}' references unresolved NodeID '${nodeId}'.`,
  },
  NON_POSITIVE_NOMINAL_VOLTAGE: {
    code: "CYME3001",
    rule: "non-positive-nominal-voltage",
    severity: "error" as const,
    message: (nodeId: string, nominalKv: string) =>
      `Node '${nodeId}' has non-positive nominal voltage (${nominalKv} kV).`,
  },
  NEGATIVE_SECTION_LENGTH: {
    code: "CYME3002",
    rule: "negative-section-length",
    severity: "error" as const,
    message: (sectionId: string, lengthMeters: string) =>
      `Section '${sectionId}' has negative length (${lengthMeters} m).`,
  },
  NO_SOURCE_NODE: {
    code: "CYME4001",
    rule: "no-source-node",
    severity: "warning" as const,
    message: () => "No substation Source node declared in CYME network.",
  },
};
