// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/vtk` (VTK1001–VTK4002).
 */

export const VtkErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "VTK1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Legacy VTK file: ${detail}.`,
  },
  MISSING_HEADER: {
    code: 1002,
    id: "VTK1002",
    rule: "missing-header",
    severity: "error" as const,
    message: () => "Missing or invalid Legacy VTK header '# vtk DataFile Version x.y' on line 1.",
  },
  DUPLICATE_FIELD: {
    code: 2001,
    id: "VTK2001",
    rule: "duplicate-field",
    severity: "error" as const,
    message: (name: string, section: string) => `Duplicate field '${name}' declared in ${section} section.`,
  },
  MISSING_DATASET: {
    code: 2002,
    id: "VTK2002",
    rule: "missing-dataset",
    severity: "error" as const,
    message: (detail: string) => `Missing or invalid VTK structural directive: ${detail}.`,
  },
  COUNT_MISMATCH: {
    code: 3001,
    id: "VTK3001",
    rule: "count-mismatch",
    severity: "error" as const,
    message: (section: string, expected: number, actual: number) =>
      `Count mismatch in ${section}: expected ${expected}, found ${actual}.`,
  },
  INVALID_CELL_INDEX: {
    code: 3002,
    id: "VTK3002",
    rule: "invalid-cell-index",
    severity: "error" as const,
    message: (index: number, pointCount: number) =>
      `Cell vertex index ${index} is out of bounds for mesh with ${pointCount} points.`,
  },
  MISSING_LOOKUP_TABLE: {
    code: 4001,
    id: "VTK4001",
    rule: "missing-lookup-table",
    severity: "warning" as const,
    message: (name: string) => `SCALARS field '${name}' has no explicit LOOKUP_TABLE declaration; assuming 'default'.`,
  },
  NON_ASCII_FORMAT: {
    code: 4002,
    id: "VTK4002",
    rule: "non-ascii-format",
    severity: "warning" as const,
    message: (format: string) => `VTK format '${format}' is not ASCII; binary payloads are only partially inspected.`,
  },
} as const;

export type VtkErrorCodeKey = keyof typeof VtkErrorCode;
