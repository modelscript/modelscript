// SPDX-License-Identifier: AGPL-3.0-or-later

import { OneLinerErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for ASPEN OneLiner / CAPE cases (`@modelscript/oneliner`). */
export const OneLinerLintRules = {
  DUPLICATE_ID: {
    code: OneLinerErrorCode.DUPLICATE_ID,
    rule: "duplicate-id",
    severity: "error" as const,
    message: (elementId: string) => `Duplicate bus or branch ID detected: '${elementId}'.`,
  },
  UNKNOWN_BUS: {
    code: OneLinerErrorCode.UNKNOWN_BUS,
    rule: "unknown-bus",
    severity: "error" as const,
    message: (branchId: string, busId: string) => `Branch '${branchId}' references undefined terminal bus '${busId}'.`,
  },
  INVALID_IMPEDANCE: {
    code: OneLinerErrorCode.INVALID_IMPEDANCE,
    rule: "invalid-impedance",
    severity: "error" as const,
    message: (branchId: string, x1: string) =>
      `Branch '${branchId}' has non-positive positive-sequence reactance X1=${x1}.`,
  },
  INVALID_RELAY_SETTING: {
    code: OneLinerErrorCode.INVALID_RELAY_SETTING,
    rule: "invalid-relay-setting",
    severity: "error" as const,
    message: (relayId: string, setting: string) =>
      `Relay '${relayId}' has invalid pickup, time dial, or inverted distance zone reach (${setting}).`,
  },
};
