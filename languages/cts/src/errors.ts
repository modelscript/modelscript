// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for CITE/CTS Exchange `.cex` (`@modelscript/cts`). */
export const CtsErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "CTS1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `CEX syntax error: ${detail}.`,
  },
  UNKNOWN_BLOCK_HEADER: {
    code: 2001,
    id: "CTS2001",
    rule: "unknown-block-header",
    severity: "error" as const,
    message: (header: string) => `Unknown CEX block header '#!${header}'.`,
  },
  MALFORMED_CTS_URN: {
    code: 3001,
    id: "CTS3001",
    rule: "malformed-cts-urn",
    severity: "error" as const,
    message: (urn: string, reason: string) => `Malformed CTS URN '${urn}': ${reason}.`,
  },
  DUPLICATE_PASSAGE_URN: {
    code: 3002,
    id: "CTS3002",
    rule: "duplicate-passage-urn",
    severity: "error" as const,
    message: (urn: string) => `Duplicate passage URN '${urn}' in #!ctsdata block.`,
  },
  EMPTY_TEXT_PASSAGE: {
    code: 3003,
    id: "CTS3003",
    rule: "empty-text-passage",
    severity: "warning" as const,
    message: (urn: string) => `Empty text passage for CTS URN '${urn}' in #!ctsdata.`,
  },
} as const;

export type CtsErrorKey = keyof typeof CtsErrorCode;
