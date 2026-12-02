// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes and severity catalog for Vector CAN / CAN-FD DBC files.
 */

export const CanDbcErrorCode = {
  DUPLICATE_MESSAGE_ID: {
    code: "M9601",
    rule: "duplicate-message-id",
    severity: "error" as const,
    message: (idHex: string, msgName: string) =>
      `Duplicate CAN message ID '${idHex}' detected for message '${msgName}'.`,
  },
  OVERLAPPING_SIGNAL_BITS: {
    code: "M9602",
    rule: "overlapping-signal-bits",
    severity: "error" as const,
    message: (sigA: string, sigB: string, msgName: string, bitPos: number) =>
      `Overlapping signal bit range in message '${msgName}': signal '${sigB}' collides with '${sigA}' at bit ${bitPos}.`,
  },
  SIGNAL_EXCEEDS_DLC: {
    code: "M9603",
    rule: "signal-exceeds-dlc",
    severity: "error" as const,
    message: (sigName: string, msgName: string, bitPos: number, maxBits: number) =>
      `Signal '${sigName}' in message '${msgName}' accesses bit ${bitPos}, exceeding frame DLC limit (${maxBits} bits).`,
  },
  INVALID_DLC: {
    code: "M9604",
    rule: "invalid-dlc",
    severity: "error" as const,
    message: (msgName: string, dlc: number) =>
      `Invalid DLC ${dlc} in message '${msgName}'. Expected 0..8 bytes for CAN 2.0 or 0..64 bytes for CAN-FD.`,
  },
  UNKNOWN_ECU_NODE: {
    code: "M9605",
    rule: "unknown-ecu-node",
    severity: "error" as const,
    message: (nodeName: string, role: "transmitter" | "receiver", contextName: string) =>
      `Unknown ${role} ECU node '${nodeName}' referenced in '${contextName}' (not declared in BU_:).`,
  },
  INVALID_PHYSICAL_RANGE: {
    code: "M9606",
    rule: "invalid-physical-range",
    severity: "error" as const,
    message: (sigName: string, msgName: string, minVal: number, maxVal: number) =>
      `Invalid physical range [${minVal}|${maxVal}] on signal '${sigName}' in message '${msgName}': min > max.`,
  },
  INVALID_SCALING_OR_BIT_LENGTH: {
    code: "M9607",
    rule: "invalid-scaling-or-bit-length",
    severity: "error" as const,
    message: (sigName: string, msgName: string, detail: string) =>
      `Invalid scaling or bit length on signal '${sigName}' in message '${msgName}': ${detail}.`,
  },
  DUPLICATE_SIGNAL_NAME: {
    code: "M9608",
    rule: "duplicate-signal-name",
    severity: "error" as const,
    message: (sigName: string, msgName: string) => `Duplicate signal name '${sigName}' in message '${msgName}'.`,
  },
  MISSING_MUX_SWITCH: {
    code: "M9609",
    rule: "missing-mux-switch",
    severity: "error" as const,
    message: (sigName: string, msgName: string) =>
      `Multiplexed signal '${sigName}' in message '${msgName}' requires a multiplexer switch signal ('M').`,
  },
  BUS_UTILIZATION_WARNING: {
    code: "M9610",
    rule: "bus-utilization-warning",
    severity: "warning" as const,
    message: (utilizationPct: number, baudrate: number) =>
      `Estimated CAN bus utilization is ${utilizationPct.toFixed(1)}% at ${baudrate} bps (exceeds 80% threshold).`,
  },
} as const;

export type CanDbcErrorCodeKey = keyof typeof CanDbcErrorCode;
