// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes and diagnostic types for `@modelscript/gasp4` (GASP41001–GASP44002).
 */

export type Gasp4DiagnosticTag = "unnecessary" | "deprecated";

export interface Gasp4RelatedLocation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface Gasp4Diagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  tags?: Gasp4DiagnosticTag[] | undefined;
  relatedInformation?: Gasp4RelatedLocation[] | undefined;
}

export const Gasp4ErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "GASP41001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `GASP IV syntax error: ${detail}.`,
  },
  DUPLICATE_PARAMETER: {
    code: 2001,
    id: "GASP42001",
    rule: "duplicate-parameter",
    severity: "error" as const,
    message: (name: string) => `Duplicate PARAM declaration for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "GASP42002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Undefined symbol '${name}' referenced in GASP IV expression.`,
  },
  INVALID_STATE_INDEX: {
    code: 3001,
    id: "GASP43001",
    rule: "invalid-state-index",
    severity: "error" as const,
    message: (detail: string) => `Invalid GASP IV state/derivative usage: ${detail}.`,
  },
  UNCLOSED_SUBROUTINE: {
    code: 3002,
    id: "GASP43002",
    rule: "unclosed-subroutine",
    severity: "error" as const,
    message: (name: string) => `SUBROUTINE '${name}' is missing a terminating END statement.`,
  },
  MISSING_FIN: {
    code: 4001,
    id: "GASP44001",
    rule: "missing-fin",
    severity: "warning" as const,
    message: () => "GASP IV deck is missing a terminating FIN card.",
  },
  MISSING_STATE_SUBROUTINE: {
    code: 4002,
    id: "GASP44002",
    rule: "missing-state-subroutine",
    severity: "warning" as const,
    message: () => "Continuous state equations (SS/DD) appear without a SUBROUTINE STATE block.",
  },
} as const;
