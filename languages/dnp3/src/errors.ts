// SPDX-License-Identifier: AGPL-3.0-or-later

import { Dnp3ErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for IEEE 1815 / DNP3 device profiles (`@modelscript/dnp3`). */
export const Dnp3LintRules = {
  DUPLICATE_POINT_INDEX: {
    code: Dnp3ErrorCode.DUPLICATE_POINT_INDEX,
    rule: "duplicate-point-index",
    severity: "error" as const,
    message: (index: string, group: string, pointName: string) =>
      `Duplicate point index ${index} detected in ${group} ('${pointName}').`,
  },
  INVALID_ADDRESS: {
    code: Dnp3ErrorCode.INVALID_ADDRESS,
    rule: "invalid-address",
    severity: "error" as const,
    message: (address: string) =>
      `Invalid DNP3 station address (${address}). DNP3 addresses must be between 0 and 65519.`,
  },
  INVALID_SCALING_DEADBAND: {
    code: Dnp3ErrorCode.INVALID_SCALING_DEADBAND,
    rule: "invalid-scaling-deadband",
    severity: "error" as const,
    message: (pointName: string, index: string, deadband: string) =>
      `Analog input '${pointName}' [index ${index}] has invalid deadband (${deadband}) or zero scaling multiplier.`,
  },
  INVERTED_LIMITS: {
    code: Dnp3ErrorCode.INVERTED_LIMITS,
    rule: "inverted-limits",
    severity: "error" as const,
    message: (pointName: string, index: string, minVal: string, maxVal: string) =>
      `Analog input '${pointName}' [index ${index}] has minVal (${minVal}) greater than maxVal (${maxVal}).`,
  },
};
