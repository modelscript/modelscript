// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — Pre-flight Molecular Dynamics Diagnostic Definitions.
 */

import type { LammpsRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: LammpsRange | undefined;
}

export const LammpsErrorCode = {
  MISSING_PAIR_COEFF: {
    code: 9501,
    rule: "missing-pair-coeff",
    severity: "error" as DiagnosticSeverity,
    message: (pairStyle: string) =>
      `Pair style '${pairStyle}' is configured without any 'pair_coeff' interaction coefficients.`,
  },
  MISSING_TIME_INTEGRATOR: {
    code: 9502,
    rule: "missing-time-integrator",
    severity: "error" as DiagnosticSeverity,
    message: (steps: number) =>
      `Simulation executes 'run ${steps}' without an active time-integration fix (e.g., fix nve, nvt, or npt).`,
  },
  EXCESSIVE_TIMESTEP: {
    code: 9503,
    rule: "excessive-timestep",
    severity: "warning" as DiagnosticSeverity,
    message: (dt: number, units: string, maxRecommended: number) =>
      `Timestep '${dt}' exceeds recommended stability bound (${maxRecommended}) for '${units}' units.`,
  },
  NON_POSITIVE_TIMESTEP: {
    code: 9504,
    rule: "non-positive-timestep",
    severity: "error" as DiagnosticSeverity,
    message: (dt: number) => `Timestep must be strictly positive (found ${dt}).`,
  },
  INVALID_UNITS_STYLE: {
    code: 9505,
    rule: "invalid-units-style",
    severity: "error" as DiagnosticSeverity,
    message: (style: string) =>
      `Unrecognized LAMMPS units style '${style}'; expected lj, real, metal, si, cgs, electron, micro, or nano.`,
  },
  NEGATIVE_PAIR_COEFF: {
    code: 9506,
    rule: "negative-pair-coeff",
    severity: "error" as DiagnosticSeverity,
    message: (typeI: string, typeJ: string, detail: string) => `Invalid pair_coeff (${typeI} ${typeJ}): ${detail}.`,
  },
  MISSING_ATOM_STYLE: {
    code: 9507,
    rule: "missing-atom-style",
    severity: "warning" as DiagnosticSeverity,
    message: () => `Script does not explicitly declare 'atom_style' (defaults to 'atomic').`,
  },
} as const;
