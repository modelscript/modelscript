// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for IEEE C37.118 synchrophasor streams (`@modelscript/c37118`). */
export const C37118ErrorCode = {
  INVALID_IDCODE: {
    code: "C37_1001",
    rule: "invalid-idcode",
    severity: "error" as const,
    message: (idcode: string) => `Invalid PMU IDCODE ${idcode}; must be in [1, 65534].`,
  },
  INVALID_DATA_RATE: {
    code: "C37_1002",
    rule: "invalid-data-rate",
    severity: "error" as const,
    message: (dataRate: string) => `Invalid reporting rate ${dataRate} frames/s; must be positive.`,
  },
  DUPLICATE_PHASOR_NAME: {
    code: "C37_2001",
    rule: "duplicate-phasor-name",
    severity: "error" as const,
    message: (channelName: string) => `Duplicate phasor channel name '${channelName}'.`,
  },
  NON_POSITIVE_SCALE_FACTOR: {
    code: "C37_2002",
    rule: "non-positive-scale-factor",
    severity: "error" as const,
    message: (channelName: string, scaleFactor: string) =>
      `Phasor channel '${channelName}' has non-positive scaleFactor (${scaleFactor}).`,
  },
  FREQUENCY_DEVIATION: {
    code: "C37_3001",
    rule: "frequency-deviation",
    severity: "warning" as const,
    message: (timestamp: string, freqHz: string, fnom: string) =>
      `Frame '${timestamp}' frequency ${freqHz} Hz deviates >5 Hz from nominal ${fnom} Hz.`,
  },
  ROCOF_THRESHOLD_EXCEEDED: {
    code: "C37_3002",
    rule: "rocof-threshold-exceeded",
    severity: "warning" as const,
    message: (timestamp: string, rocofHzPerSec: string) =>
      `Frame '${timestamp}' ROCOF (${rocofHzPerSec} Hz/s) exceeds ±10 Hz/s threshold.`,
  },
};
