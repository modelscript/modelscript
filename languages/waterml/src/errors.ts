// SPDX-License-Identifier: AGPL-3.0-or-later

import { WaterMlErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for OGC WaterML 2.0 documents (`@modelscript/waterml`). */
export const WaterMlLintRules = {
  EMPTY_COLLECTION: {
    code: WaterMlErrorCode.EMPTY_COLLECTION,
    rule: "empty-collection",
    severity: "error" as const,
    message: () => "WaterML collection has an unspecified ID or contains no observation time series.",
  },
  MISSING_SERIES_ID: {
    code: WaterMlErrorCode.MISSING_SERIES_ID,
    rule: "missing-series-id",
    severity: "error" as const,
    message: () => "Timeseries is missing a valid identifier (seriesId).",
  },
  NON_MONOTONIC_TIME: {
    code: WaterMlErrorCode.NON_MONOTONIC_TIME,
    rule: "non-monotonic-time",
    severity: "error" as const,
    message: (index: string, currTime: string, prevTime: string) =>
      `Non-monotonic timestamp detected at index ${index}: ${currTime} <= ${prevTime}.`,
  },
  NEGATIVE_OBSERVATION: {
    code: WaterMlErrorCode.NEGATIVE_OBSERVATION,
    rule: "negative-observation",
    severity: "warning" as const,
    message: (value: string, unit: string, index: string) =>
      `Negative streamflow discharge (${value} ${unit}) observed at index ${index}.`,
  },
  INVALID_RATING_CURVE: {
    code: WaterMlErrorCode.INVALID_RATING_CURVE,
    rule: "invalid-rating-curve",
    severity: "error" as const,
    message: (value: string) => `Rating curve coefficient 'a' or exponent 'b' must be positive (got ${value}).`,
  },
};
