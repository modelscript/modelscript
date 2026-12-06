// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/origen` (`ORI1001`–`ORI4002`).
 */

export const OrigenErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "ORI1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in ORIGEN deck: ${detail}.`,
  },
  DUPLICATE_NUCLIDE: {
    code: 2001,
    id: "ORI2001",
    rule: "duplicate-nuclide",
    severity: "error" as const,
    message: (zai: string) => `Duplicate nuclide ZAI entry '${zai}' in input inventory.`,
  },
  MISSING_INPUT_NUCLIDES: {
    code: 2002,
    id: "ORI2002",
    rule: "missing-input-nuclides",
    severity: "error" as const,
    message: () => "ORIGEN deck contains irradiation/decay steps without any input nuclide ZAI inventory.",
  },
  INVALID_ZAI: {
    code: 3001,
    id: "ORI3001",
    rule: "invalid-zai",
    severity: "error" as const,
    message: (zai: string, reason: string) => `Invalid ORIGEN ZAI nuclide identifier '${zai}': ${reason}.`,
  },
  NEGATIVE_CONCENTRATION: {
    code: 3002,
    id: "ORI3002",
    rule: "negative-concentration",
    severity: "error" as const,
    message: (zai: string, value: number) => `Nuclide '${zai}' has negative mass or concentration (${value}).`,
  },
  INVALID_STEP_TIME: {
    code: 3003,
    id: "ORI3003",
    rule: "invalid-step-time",
    severity: "error" as const,
    message: (card: string, time: number) =>
      `Invalid ${card} step duration (${time}); duration must be positive and finite.`,
  },
  MISSING_END: {
    code: 4001,
    id: "ORI4001",
    rule: "missing-end",
    severity: "warning" as const,
    message: () => "ORIGEN deck is missing a terminating END card.",
  },
  MISSING_OUT: {
    code: 4002,
    id: "ORI4002",
    rule: "missing-out",
    severity: "warning" as const,
    message: () => "ORIGEN deck does not specify an OUT output control card.",
  },
} as const;

export type OrigenErrorCodeEntry = (typeof OrigenErrorCode)[keyof typeof OrigenErrorCode];
