// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for RTDS real-time EMT drafts (`@modelscript/rtds`). */
export const RtdsErrorCode = {
  INVALID_TIME_STEP: {
    code: "RTDS1001",
    rule: "invalid-time-step",
    severity: "error" as const,
    message: (timeStepSec: string) => `Invalid RTDS TIME_STEP (${timeStepSec} s); must be positive.`,
  },
  LARGE_TIME_STEP: {
    code: "RTDS1002",
    rule: "large-time-step",
    severity: "warning" as const,
    message: (timeStepUs: string) => `RTDS TIME_STEP (${timeStepUs} us) exceeds typical 50-100 us real-time EMT step.`,
  },
  DUPLICATE_COMPONENT_NAME: {
    code: "RTDS2001",
    rule: "duplicate-component-name",
    severity: "error" as const,
    message: (componentName: string) => `Duplicate component name '${componentName}'.`,
  },
  UNCONNECTED_COMPONENT: {
    code: "RTDS2002",
    rule: "unconnected-component",
    severity: "error" as const,
    message: (componentName: string) => `Component '${componentName}' has no connected nodes.`,
  },
  NEGATIVE_RLC_PARAMETER: {
    code: "RTDS3001",
    rule: "negative-rlc-parameter",
    severity: "error" as const,
    message: (componentName: string) => `Component '${componentName}' has negative R/L/C parameter.`,
  },
  MISSING_EXCITATION_SOURCE: {
    code: "RTDS4001",
    rule: "missing-excitation-source",
    severity: "warning" as const,
    message: () => "No SOURCE or IBR excitation component found in RTDS draft.",
  },
};
