// SPDX-License-Identifier: AGPL-3.0-or-later

import { MatpowerErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for MATPOWER grid cases (`@modelscript/matpower`). */
export const MatpowerLintRules = {
  NO_SLACK_BUS: {
    code: MatpowerErrorCode.NO_SLACK_BUS,
    rule: "no-slack-bus",
    severity: "error" as const,
    message: () => "No reference/slack bus (type 3) defined in mpc.bus.",
  },
  MULTIPLE_SLACK_BUSES: {
    code: MatpowerErrorCode.MULTIPLE_SLACK_BUSES,
    rule: "multiple-slack-buses",
    severity: "warning" as const,
    message: () => "Multiple reference/slack buses (type 3) defined in mpc.bus.",
  },
  DUPLICATE_BUS: {
    code: MatpowerErrorCode.DUPLICATE_BUS,
    rule: "duplicate-bus",
    severity: "error" as const,
    message: (busId: string) => `Duplicate bus number '${busId}' found in mpc.bus.`,
  },
  BRANCH_UNKNOWN_BUS: {
    code: MatpowerErrorCode.BRANCH_UNKNOWN_BUS,
    rule: "branch-unknown-bus",
    severity: "error" as const,
    message: (busId: string) => `Branch connects to nonexistent bus '${busId}'.`,
  },
  GEN_UNKNOWN_BUS: {
    code: MatpowerErrorCode.GEN_UNKNOWN_BUS,
    rule: "gen-unknown-bus",
    severity: "error" as const,
    message: (busId: string) => `Generator is connected to nonexistent bus '${busId}'.`,
  },
  ZERO_IMPEDANCE: {
    code: MatpowerErrorCode.ZERO_IMPEDANCE,
    rule: "zero-impedance",
    severity: "error" as const,
    message: (fromBus: string, toBus: string) =>
      `Branch from bus '${fromBus}' to bus '${toBus}' has zero series impedance (R=0, X=0).`,
  },
  VOLTAGE_LIMITS_INVERTED: {
    code: MatpowerErrorCode.VOLTAGE_LIMITS_INVERTED,
    rule: "voltage-limits-inverted",
    severity: "error" as const,
    message: (busId: string, vmin: string, vmax: string) =>
      `Bus '${busId}' has inverted voltage limits: Vmin (${vmin}) > Vmax (${vmax}).`,
  },
  GEN_PLIMITS_INVERTED: {
    code: MatpowerErrorCode.GEN_PLIMITS_INVERTED,
    rule: "gen-plimits-inverted",
    severity: "error" as const,
    message: (busId: string, pmin: string, pmax: string) =>
      `Generator at bus '${busId}' has inverted active power limits: Pmin (${pmin} MW) > Pmax (${pmax} MW).`,
  },
  GEN_QLIMITS_INVERTED: {
    code: MatpowerErrorCode.GEN_QLIMITS_INVERTED,
    rule: "gen-qlimits-inverted",
    severity: "error" as const,
    message: (busId: string, qmin: string, qmax: string) =>
      `Generator at bus '${busId}' has inverted reactive power limits: Qmin (${qmin} MVAr) > Qmax (${qmax} MVAr).`,
  },
  ISOLATED_BUS: {
    code: MatpowerErrorCode.ISOLATED_BUS,
    rule: "isolated-bus",
    severity: "warning" as const,
    message: (busId: string) => `Bus '${busId}' is electrically isolated with no active incident branches.`,
  },
};
