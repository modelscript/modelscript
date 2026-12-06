// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for MODS XML (`@modelscript/mods`). */
export const ModsErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "MODS1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `MODS XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: 1002,
    id: "MODS1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openName: string, closeName: string) =>
      `Mismatched closing tag '</${closeName}>' for opening tag '<${openName}>'.`,
  },
  MISSING_TITLE_INFO: {
    code: 3001,
    id: "MODS3001",
    rule: "missing-title-info",
    severity: "error" as const,
    message: () => "Missing required <titleInfo> element inside <mods>.",
  },
  MISSING_TITLE: {
    code: 3002,
    id: "MODS3002",
    rule: "missing-title",
    severity: "error" as const,
    message: () => "Missing required <title> element inside <titleInfo>.",
  },
  INVALID_ROLE_TERM: {
    code: 4001,
    id: "MODS4001",
    rule: "invalid-role-term",
    severity: "error" as const,
    message: (detail: string) => `Invalid <roleTerm>: ${detail}.`,
  },
} as const;

export type ModsErrorKey = keyof typeof ModsErrorCode;
