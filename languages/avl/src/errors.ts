// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/avl` (`AVL1001`–`AVL4003`).
 */

export const AvlErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "AVL1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in AVL/XFOIL input: ${detail}.`,
  },
  INVALID_NUMERIC_DATA: {
    code: 1002,
    id: "AVL1002",
    rule: "invalid-numeric-data",
    severity: "error" as const,
    message: (context: string, detail: string) => `Invalid numeric data in ${context}: ${detail}.`,
  },
  DUPLICATE_SURFACE: {
    code: 2001,
    id: "AVL2001",
    rule: "duplicate-surface",
    severity: "error" as const,
    message: (name: string) => `Duplicate SURFACE declaration '${name}'.`,
  },
  DUPLICATE_CONTROL: {
    code: 2002,
    id: "AVL2002",
    rule: "duplicate-control",
    severity: "error" as const,
    message: (controlName: string, surfaceName: string) =>
      `Duplicate CONTROL surface '${controlName}' in section of '${surfaceName}'.`,
  },
  UNDEFINED_AIRFOIL_REF: {
    code: 2003,
    id: "AVL2003",
    rule: "undefined-airfoil-ref",
    severity: "error" as const,
    message: (kind: string) => `Airfoil directive '${kind}' is missing a file path or designation.`,
  },
  INVALID_REFERENCE_GEOMETRY: {
    code: 3001,
    id: "AVL3001",
    rule: "invalid-reference-geometry",
    severity: "error" as const,
    message: (name: string, value: number) =>
      `Reference geometry parameter '${name}' must be strictly positive (got ${value}).`,
  },
  INVALID_SECTION_GEOMETRY: {
    code: 3002,
    id: "AVL3002",
    rule: "invalid-section-geometry",
    severity: "error" as const,
    message: (detail: string) => `Invalid section or airfoil geometry: ${detail}.`,
  },
  INVALID_MACH_NUMBER: {
    code: 3003,
    id: "AVL3003",
    rule: "invalid-mach-number",
    severity: "error" as const,
    message: (mach: number) => `Freestream Mach number ${mach} is outside valid subsonic vortex-lattice range [0, 1).`,
  },
  INSUFFICIENT_SECTIONS: {
    code: 3004,
    id: "AVL3004",
    rule: "insufficient-sections",
    severity: "error" as const,
    message: (surfaceName: string, count: number) =>
      `SURFACE '${surfaceName}' requires at least 2 SECTION definitions (found ${count}).`,
  },
  NON_MONOTONIC_COORDINATES: {
    code: 4001,
    id: "AVL4001",
    rule: "non-monotonic-coordinates",
    severity: "warning" as const,
    message: (detail: string) => `Suspicious airfoil coordinate distribution: ${detail}.`,
  },
  HIGH_SUBSONIC_MACH: {
    code: 4002,
    id: "AVL4002",
    rule: "high-subsonic-mach",
    severity: "warning" as const,
    message: (mach: number) =>
      `High subsonic Mach number (${mach}) approaches transonic regime where Prandtl-Glauert correction loses accuracy.`,
  },
  MISSING_AIRFOIL_SPEC: {
    code: 4003,
    id: "AVL4003",
    rule: "missing-airfoil-spec",
    severity: "warning" as const,
    message: (surfaceName: string, sectionIndex: number) =>
      `Section #${sectionIndex} of SURFACE '${surfaceName}' has no explicit NACA/AFILE/AIRFOIL specification; flat-plate camber assumed.`,
  },
} as const;
