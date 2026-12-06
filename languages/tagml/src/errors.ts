// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for TAGML (`@modelscript/tagml`). */
export const TagmlErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "TML1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `TAGML syntax error near '${snippet}'.`,
  },
  UNCLOSED_TAG: {
    code: 2001,
    id: "TML2001",
    rule: "unclosed-tag",
    severity: "error" as const,
    message: (tagName: string) => `Unclosed TAGML opening tag '[${tagName}>'.`,
  },
  MISMATCHED_TAG: {
    code: 2002,
    id: "TML2002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (closeName: string, expectedName?: string) =>
      expectedName
        ? `Mismatched TAGML closing tag '<${closeName}]' does not match open tag '[${expectedName}>'.`
        : `Unexpected TAGML closing tag '<${closeName}]' with no matching opening tag.`,
  },
  MISMATCHED_LAYER: {
    code: 2003,
    id: "TML2003",
    rule: "mismatched-layer",
    severity: "error" as const,
    message: (tagName: string, closeLayers: string[], openLayers: string[]) =>
      `Layer mismatch on closing tag '<${tagName}+${closeLayers.join(",")}]'; expected '+${openLayers.join(",")}'.`,
  },
  INVALID_MILESTONE: {
    code: 2004,
    id: "TML2004",
    rule: "invalid-milestone",
    severity: "error" as const,
    message: (detail: string) => `Invalid TAGML milestone syntax: ${detail}.`,
  },
  DUPLICATE_ID: {
    code: 3001,
    id: "TML3001",
    rule: "duplicate-id",
    severity: "error" as const,
    message: (idValue: string) => `Duplicate @id='${idValue}' attribute in TAGML document.`,
  },
} as const;

export type TagmlErrorKey = keyof typeof TagmlErrorCode;
