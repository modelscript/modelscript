// SPDX-License-Identifier: AGPL-3.0-or-later

import { ComtradeErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for IEEE C37.111 / COMTRADE records (`@modelscript/comtrade`). */
export const ComtradeLintRules = {
  INDEX_MISMATCH: {
    code: ComtradeErrorCode.INDEX_MISMATCH,
    rule: "index-mismatch",
    severity: "error" as const,
    message: (nTotal: string, nAnalog: string, nDigital: string) =>
      `Declared total channels (${nTotal}) does not match sum of analog (${nAnalog}) + digital (${nDigital}) channels.`,
  },
  NON_MONOTONIC_TIME: {
    code: ComtradeErrorCode.NON_MONOTONIC_TIME,
    rule: "non-monotonic-time",
    severity: "error" as const,
    message: (sampleIndex: string, tCurr: string, tPrev: string) =>
      `Retrograde/non-monotonic timestamp at sample ${sampleIndex}: t=${tCurr} < tPrev=${tPrev}.`,
  },
  CHANNEL_COUNT_MISMATCH: {
    code: ComtradeErrorCode.CHANNEL_COUNT_MISMATCH,
    rule: "channel-count-mismatch",
    severity: "error" as const,
    message: (actualCount: string, expectedCount: string) =>
      `Data channel series count (${actualCount}) does not match CFG channel count (${expectedCount}).`,
  },
  INVALID_LINE_FREQUENCY: {
    code: ComtradeErrorCode.INVALID_LINE_FREQUENCY,
    rule: "invalid-line-frequency",
    severity: "error" as const,
    message: (lineFreq: string) => `Invalid non-positive line frequency (${lineFreq} Hz). Expected 50 or 60 Hz.`,
  },
  INVALID_SAMPLE_RATE: {
    code: ComtradeErrorCode.INVALID_SAMPLE_RATE,
    rule: "invalid-sample-rate",
    severity: "error" as const,
    message: () => "No valid positive sampling rates defined in COMTRADE configuration or zero time samples.",
  },
};
