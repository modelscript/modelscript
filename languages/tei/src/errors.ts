// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for TEI P5 / EpiDoc XML (`@modelscript/tei`). */
export const TeiErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `TEI XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: 1002,
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openName: string, closeName: string) =>
      `Mismatched closing tag '</${closeName}>' for opening tag '<${openName}>'.`,
  },
  UNDECLARED_WITNESS: {
    code: 2001,
    rule: "undeclared-witness",
    severity: "error" as const,
    message: (siglum: string) => `Undeclared witness siglum '${siglum}' referenced in @wit attribute.`,
  },
  BROKEN_REFERENCE: {
    code: 2002,
    rule: "broken-reference",
    severity: "error" as const,
    message: (targetId: string, attrName: string) =>
      `Broken internal reference '#${targetId}' in @${attrName} attribute.`,
  },
  MISSING_TEI_HEADER: {
    code: 3001,
    rule: "missing-tei-header",
    severity: "error" as const,
    message: () => "Missing required <teiHeader> element inside <TEI>.",
  },
  EMPTY_APP: {
    code: 3002,
    rule: "empty-app",
    severity: "error" as const,
    message: () => "Empty <app> apparatus entry must contain at least one <lem> or <rdg>.",
  },
  INVALID_GAP_ATTRIBUTE: {
    code: 4001,
    rule: "invalid-gap-attribute",
    severity: "error" as const,
    message: (attrName: string, value: string) =>
      `Invalid <gap> attribute @${attrName}='${value}'; expected a positive numeric value.`,
  },
};
