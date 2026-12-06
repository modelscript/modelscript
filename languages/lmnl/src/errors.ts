// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for LMNL (`@modelscript/lmnl`). */
export const LmnlErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "LMNL1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `LMNL syntax error near '${snippet}'.`,
  },
  UNCLOSED_TAG: {
    code: 2001,
    id: "LMNL2001",
    rule: "unclosed-tag",
    severity: "error" as const,
    message: (tagName: string) => `Unclosed LMNL range tag '[${tagName}}'.`,
  },
  MISMATCHED_TAG: {
    code: 2002,
    id: "LMNL2002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (closeName: string, expectedName?: string) =>
      expectedName
        ? `Mismatched LMNL closing tag '{${closeName}]' does not match open tag '[${expectedName}}'.`
        : `Unexpected LMNL closing tag '{${closeName}]' with no matching opening tag.`,
  },
  MALFORMED_ANNOTATION: {
    code: 2003,
    id: "LMNL2003",
    rule: "malformed-annotation",
    severity: "error" as const,
    message: (detail: string) => `Malformed LMNL annotation: ${detail}.`,
  },
} as const;

export type LmnlErrorKey = keyof typeof LmnlErrorCode;
