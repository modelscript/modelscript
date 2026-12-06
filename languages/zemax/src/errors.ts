// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/zemax` (`ZMX1001`–`ZMX4002`).
 */

export const ZemaxErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "ZMX1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in Zemax/CODE V lens prescription: ${detail}.`,
  },
  INVALID_NUMERIC_DATA: {
    code: 1002,
    id: "ZMX1002",
    rule: "invalid-numeric-data",
    severity: "error" as const,
    message: (directive: string, detail: string) => `Invalid numeric argument for '${directive}': ${detail}.`,
  },
  DUPLICATE_SURFACE: {
    code: 2001,
    id: "ZMX2001",
    rule: "duplicate-surface",
    severity: "error" as const,
    message: (index: number) => `Duplicate optical surface index 'SURF ${index}'.`,
  },
  SURFACE_OUT_OF_CONTEXT: {
    code: 2002,
    id: "ZMX2002",
    rule: "surface-out-of-context",
    severity: "error" as const,
    message: (directive: string) => `Surface attribute '${directive}' appears before any SURF/S surface declaration.`,
  },
  INVALID_APERTURE: {
    code: 3001,
    id: "ZMX3001",
    rule: "invalid-aperture",
    severity: "error" as const,
    message: (value: number) => `Entrance pupil diameter (ENPD/EPD) must be strictly positive (got ${value}).`,
  },
  INVALID_WAVELENGTH: {
    code: 3002,
    id: "ZMX3002",
    rule: "invalid-wavelength",
    severity: "error" as const,
    message: (value: number) => `Optical wavelength must be strictly positive (got ${value}).`,
  },
  INVALID_SURFACE_GEOMETRY: {
    code: 3003,
    id: "ZMX3003",
    rule: "invalid-surface-geometry",
    severity: "error" as const,
    message: (surfaceIndex: number, detail: string) => `Invalid geometry on surface ${surfaceIndex}: ${detail}.`,
  },
  MISSING_SURFACES: {
    code: 3004,
    id: "ZMX3004",
    rule: "missing-surfaces",
    severity: "error" as const,
    message: () => `Lens prescription defines no optical surfaces (SURF/S).`,
  },
  MISSING_APERTURE: {
    code: 4001,
    id: "ZMX4001",
    rule: "missing-aperture",
    severity: "warning" as const,
    message: () =>
      `Lens prescription omits entrance pupil diameter (ENPD/EPD); paraxial F-number will use fallback aperture.`,
  },
  UNKNOWN_GLASS: {
    code: 4002,
    id: "ZMX4002",
    rule: "unknown-glass",
    severity: "warning" as const,
    message: (glassName: string, surfaceIndex: number) =>
      `Unrecognized glass catalog material '${glassName}' on surface ${surfaceIndex}; defaulting refractive index to 1.50.`,
  },
} as const;

export type ZemaxErrorCodeKey = keyof typeof ZemaxErrorCode;
