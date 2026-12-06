// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — Pre-flight GROMACS Diagnostic Definitions.
 */

import type { GromacsRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: GromacsRange | undefined;
}

export const GromacsErrorCode = {
  EXCESSIVE_TIMESTEP: {
    code: 9601,
    rule: "excessive-timestep",
    severity: "warning" as DiagnosticSeverity,
    message: (dt: number, maxRecommended: number) =>
      `Timestep 'dt = ${dt}' ps exceeds recommended GROMACS MD stability bound (${maxRecommended} ps).`,
  },
  NON_POSITIVE_TIMESTEP: {
    code: 9602,
    rule: "non-positive-timestep",
    severity: "error" as DiagnosticSeverity,
    message: (dt: number) => `Timestep 'dt' must be strictly positive (found ${dt}).`,
  },
  MISSING_THERMOSTAT_PARAMS: {
    code: 9603,
    rule: "missing-thermostat-params",
    severity: "error" as DiagnosticSeverity,
    message: (tcoupl: string, missing: string[]) =>
      `Thermostat 'tcoupl = ${tcoupl}' requires missing parameter(s): ${missing.join(", ")}.`,
  },
  MISSING_BAROSTAT_PARAMS: {
    code: 9604,
    rule: "missing-barostat-params",
    severity: "error" as DiagnosticSeverity,
    message: (pcoupl: string, missing: string[]) =>
      `Barostat 'pcoupl = ${pcoupl}' requires missing parameter(s): ${missing.join(", ")}.`,
  },
  NON_POSITIVE_NSTEPS: {
    code: 9605,
    rule: "non-positive-nsteps",
    severity: "error" as DiagnosticSeverity,
    message: (nsteps: number) => `Parameter 'nsteps' must be strictly positive (found ${nsteps}).`,
  },
  THERMOSTAT_GROUP_MISMATCH: {
    code: 9606,
    rule: "thermostat-group-mismatch",
    severity: "error" as DiagnosticSeverity,
    message: (tcCount: number, paramName: string, paramCount: number) =>
      `Coupling group count mismatch: 'tc-grps' defines ${tcCount} group(s) while '${paramName}' defines ${paramCount} value(s).`,
  },
  INVALID_COULOMBTYPE: {
    code: 9607,
    rule: "invalid-coulombtype",
    severity: "warning" as DiagnosticSeverity,
    message: (coulombtype: string) =>
      `Unrecognized electrostatic method 'coulombtype = ${coulombtype}'; expected PME, Cut-off, Reaction-Field, or Ewald.`,
  },
  MISSING_SYSTEM_SECTION: {
    code: 9608,
    rule: "missing-system-section",
    severity: "warning" as DiagnosticSeverity,
    message: () => `Topology declares '[ moleculetype ]' or '[ atoms ]' without a '[ system ]' section.`,
  },
} as const;
