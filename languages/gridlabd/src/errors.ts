// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for GridLAB-D `.glm` models (`@modelscript/gridlabd`). */
export const GridlabdErrorCode = {
  MISSING_CLOCK: {
    code: "GLM1001",
    rule: "missing-clock",
    severity: "warning" as const,
    message: () => "Missing 'clock' block; simulation time horizon is unspecified.",
  },
  CLOCK_MISSING_STARTTIME: {
    code: "GLM1002",
    rule: "clock-missing-starttime",
    severity: "warning" as const,
    message: () => "Clock block is missing 'starttime' (or 'timestamp').",
  },
  DUPLICATE_OBJECT_NAME: {
    code: "GLM2001",
    rule: "duplicate-object-name",
    severity: "error" as const,
    message: (objectName: string, prevLine: string) =>
      `Duplicate object name '${objectName}' (previously declared at line ${prevLine}).`,
  },
  UNRESOLVED_REFERENCE: {
    code: "GLM2002",
    rule: "unresolved-reference",
    severity: "error" as const,
    message: (refKind: string, refName: string, objName: string) =>
      `Unresolved ${refKind} '${refName}' on '${objName}'.`,
  },
  MISSING_POWERFLOW_MODULE: {
    code: "GLM3001",
    rule: "missing-powerflow-module",
    severity: "error" as const,
    message: () => "Powerflow objects are present, but 'module powerflow;' is not declared.",
  },
  MISSING_TOPOLOGY_ENDPOINT: {
    code: "GLM3002",
    rule: "missing-topology-endpoint",
    severity: "error" as const,
    message: (objName: string, className: string) =>
      `Link or DER object '${objName}' (${className}) is missing required 'from'/'to' buses or 'parent' reference.`,
  },
  INVALID_NOMINAL_VOLTAGE: {
    code: "GLM3003",
    rule: "invalid-nominal-voltage",
    severity: "warning" as const,
    message: (objName: string) => `Powerflow node '${objName}' has missing or non-positive 'nominal_voltage'.`,
  },
  PHASE_MISMATCH: {
    code: "GLM3004",
    rule: "phase-mismatch",
    severity: "warning" as const,
    message: (phase: string, objName: string, busName: string) =>
      `Phase '${phase}' on '${objName}' is not present on connected bus '${busName}'.`,
  },
  NO_SWING_BUS: {
    code: "GLM4001",
    rule: "no-swing-bus",
    severity: "warning" as const,
    message: () => "No 'bustype SWING' node found in powerflow network.",
  },
  MULTIPLE_SWING_BUSES: {
    code: "GLM4002",
    rule: "multiple-swing-buses",
    severity: "warning" as const,
    message: (buses: string) => `Multiple SWING buses declared (${buses}).`,
  },
};
