// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for PowerWorld `.aux` models (`@modelscript/powerworld`). */
export const PowerWorldErrorCode = {
  EMPTY_AUX_FILE: {
    code: "PW1001",
    rule: "empty-aux-file",
    severity: "warning" as const,
    message: () => "Empty PowerWorld .aux file: no DATA or SCRIPT blocks found.",
  },
  DUPLICATE_BUS_NUM: {
    code: "PW2001",
    rule: "duplicate-bus-num",
    severity: "error" as const,
    message: (busNum: string, prevLine: string) =>
      `Duplicate BusNum ${busNum} (previously declared at line ${prevLine}).`,
  },
  UNRESOLVED_BUS_NUM: {
    code: "PW2002",
    rule: "unresolved-bus-num",
    severity: "error" as const,
    message: (elementId: string, busNum: string) => `Element '${elementId}' references unresolved BusNum ${busNum}.`,
  },
  INVALID_ELECTRICAL_PARAMETER: {
    code: "PW3001",
    rule: "invalid-electrical-parameter",
    severity: "error" as const,
    message: (busNum: string, nomVoltKv: string) =>
      `Bus ${busNum} has non-positive nominal voltage (${nomVoltKv} kV) or branch has zero impedance (R=0, X=0).`,
  },
  INVALID_GENERATOR_LIMITS: {
    code: "PW3002",
    rule: "invalid-generator-limits",
    severity: "error" as const,
    message: (genId: string, busNum: string, mwMax: string, mwMin: string) =>
      `Generator '${genId}' at Bus ${busNum} has GenMWMax (${mwMax}) < GenMWMin (${mwMin}) or out-of-range dispatch.`,
  },
  NO_SLACK_BUS: {
    code: "PW4001",
    rule: "no-slack-bus",
    severity: "warning" as const,
    message: () => "No slack bus (BusSlack = YES) declared in Bus data.",
  },
  NON_POSITIVE_THERMAL_RATING: {
    code: "PW4002",
    rule: "non-positive-thermal-rating",
    severity: "warning" as const,
    message: (fromBus: string, toBus: string, circuit: string, rateAMva: string) =>
      `Branch ${fromBus}-${toBus} (${circuit}) has non-positive thermal rating LineAMVA (${rateAMva}).`,
  },
};
