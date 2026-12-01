// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for IEC 60870-5-104 profiles (`@modelscript/iec104`). */
export const Iec104ErrorCode = {
  INVALID_COMMON_ADDRESS: {
    code: "IEC104_1001",
    rule: "invalid-common-address",
    severity: "error" as const,
    message: (commonAddress: string) => `Invalid ASDU Common Address ${commonAddress}; must be in [1, 65534].`,
  },
  INVALID_APCI_WINDOW: {
    code: "IEC104_1002",
    rule: "invalid-apci-window",
    severity: "error" as const,
    message: (k: string, w: string) => `Invalid APCI window parameters (k=${k}, w=${w}); require 0 < w <= k.`,
  },
  INVALID_APCI_TIMEOUT: {
    code: "IEC104_1003",
    rule: "invalid-apci-timeout",
    severity: "warning" as const,
    message: (t1: string, t2: string) => `APCI timeout t1 (${t1}s) should exceed t2 (${t2}s).`,
  },
  IOA_OUT_OF_RANGE: {
    code: "IEC104_2001",
    rule: "ioa-out-of-range",
    severity: "error" as const,
    message: (ioa: string, pointName: string) =>
      `Information Object Address (IOA) ${ioa} for '${pointName}' is outside [1, 16777215].`,
  },
  DUPLICATE_IOA: {
    code: "IEC104_2002",
    rule: "duplicate-ioa",
    severity: "error" as const,
    message: (ioa: string, pointName: string) => `Duplicate IOA ${ioa} on point '${pointName}'.`,
  },
  ZERO_SCALE_FACTOR: {
    code: "IEC104_3001",
    rule: "zero-scale-factor",
    severity: "warning" as const,
    message: (pointName: string, ioa: string) => `Point '${pointName}' (IOA ${ioa}) has zero scale factor.`,
  },
  NEGATIVE_DEADBAND: {
    code: "IEC104_3002",
    rule: "negative-deadband",
    severity: "error" as const,
    message: (pointName: string, ioa: string, deadband: string) =>
      `Point '${pointName}' (IOA ${ioa}) has negative deadband (${deadband}).`,
  },
};
