// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/sap` (SAP1001–SAP4002).
 */

export type SapDiagnosticSeverity = "error" | "warning" | "info";

export const SapErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "SAP1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in SAP structural model: ${detail}.`,
  },
  UNTERMINATED_STRING: {
    code: 1002,
    id: "SAP1002",
    rule: "unterminated-string",
    severity: "error" as const,
    message: (detail: string) => `Unterminated quoted literal in SAP table record: ${detail}.`,
  },
  DUPLICATE_JOINT: {
    code: 2001,
    id: "SAP2001",
    rule: "duplicate-joint",
    severity: "error" as const,
    message: (jointId: string) => `Duplicate joint definition '${jointId}' in JOINT COORDINATES.`,
  },
  UNDEFINED_JOINT: {
    code: 2002,
    id: "SAP2002",
    rule: "undefined-joint",
    severity: "error" as const,
    message: (jointId: string, context: string) =>
      `Joint '${jointId}' referenced in ${context} is not defined in JOINT COORDINATES.`,
  },
  DUPLICATE_FRAME: {
    code: 2003,
    id: "SAP2003",
    rule: "duplicate-frame",
    severity: "error" as const,
    message: (frameId: string) => `Duplicate frame element definition '${frameId}' in CONNECTIVITY - FRAME.`,
  },
  DUPLICATE_MATERIAL: {
    code: 2004,
    id: "SAP2004",
    rule: "duplicate-material",
    severity: "error" as const,
    message: (materialName: string) => `Duplicate material definition '${materialName}'.`,
  },
  DUPLICATE_LOAD_PATTERN: {
    code: 2005,
    id: "SAP2005",
    rule: "duplicate-load-pattern",
    severity: "error" as const,
    message: (patternName: string) => `Duplicate load pattern '${patternName}' in LOAD PATTERNS.`,
  },
  INVALID_ELASTIC_MODULUS: {
    code: 3001,
    id: "SAP3001",
    rule: "invalid-elastic-modulus",
    severity: "error" as const,
    message: (materialName: string, value: number) =>
      `Material '${materialName}' must have positive elastic modulus E1 > 0 (got ${value}).`,
  },
  INVALID_POISSON_RATIO: {
    code: 3002,
    id: "SAP3002",
    rule: "invalid-poisson-ratio",
    severity: "error" as const,
    message: (materialName: string, value: number) =>
      `Material '${materialName}' has invalid Poisson's ratio U12 = ${value}; expected -1.0 < U12 < 0.5.`,
  },
  DEGENERATE_FRAME_ELEMENT: {
    code: 3003,
    id: "SAP3003",
    rule: "degenerate-frame-element",
    severity: "error" as const,
    message: (frameId: string, jointId: string) => `Frame element '${frameId}' connects joint '${jointId}' to itself.`,
  },
  ZERO_LENGTH_FRAME: {
    code: 3004,
    id: "SAP3004",
    rule: "zero-length-frame",
    severity: "error" as const,
    message: (frameId: string, jointI: string, jointJ: string) =>
      `Frame element '${frameId}' between '${jointI}' and '${jointJ}' has zero geometric length.`,
  },
  MISSING_END_TABLE_DATA: {
    code: 4001,
    id: "SAP4001",
    rule: "missing-end-table-data",
    severity: "warning" as const,
    message: () => "SAP2000 table deck is missing a terminating 'END TABLE DATA' marker.",
  },
  EMPTY_MODEL: {
    code: 4002,
    id: "SAP4002",
    rule: "empty-model",
    severity: "warning" as const,
    message: () => "SAP structural model contains no joints, frame elements, or classic SAP IV cards.",
  },
} as const;
