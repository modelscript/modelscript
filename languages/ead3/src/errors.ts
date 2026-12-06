// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for EAD3 XML (`@modelscript/ead3`). */
export const Ead3ErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "EAD1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `EAD3 XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: 1002,
    id: "EAD1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openName: string, closeName: string) =>
      `Mismatched closing tag '</${closeName}>' for opening tag '<${openName}>'.`,
  },
  MISSING_CONTROL: {
    code: 3001,
    id: "EAD3001",
    rule: "missing-control",
    severity: "error" as const,
    message: () => "Missing required <control> element inside <ead>.",
  },
  MISSING_ARCHDESC: {
    code: 3002,
    id: "EAD3002",
    rule: "missing-archdesc",
    severity: "error" as const,
    message: () => "Missing required <archdesc> element inside <ead>.",
  },
  MISSING_DID: {
    code: 3003,
    id: "EAD3003",
    rule: "missing-did",
    severity: "error" as const,
    message: (containerTag: string) => `Missing required <did> element inside <${containerTag}>.`,
  },
  MISSING_UNITTITLE: {
    code: 3004,
    id: "EAD3004",
    rule: "missing-unittitle",
    severity: "error" as const,
    message: (containerTag: string) => `Missing required <unittitle> element inside <did> of <${containerTag}>.`,
  },
  INVALID_LEVEL: {
    code: 4001,
    id: "EAD4001",
    rule: "invalid-level",
    severity: "error" as const,
    message: (tagName: string, value: string, allowed: readonly string[]) =>
      `Invalid @level='${value}' on <${tagName}>; expected one of ${allowed.join(", ")}.`,
  },
} as const;

export type Ead3ErrorKey = keyof typeof Ead3ErrorCode;
