// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/sdf` (SDF1001–SDF4002).
 */

export type SdfDiagnosticTag = "unnecessary" | "deprecated";

export interface SdfRelatedLocation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export const SdfErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "SDF1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in SDF file: ${detail}.`,
  },
  UNCLOSED_EXPR: {
    code: 1002,
    id: "SDF1002",
    rule: "unclosed-expression",
    severity: "error" as const,
    message: (detail: string) => `Unclosed S-expression in SDF file: ${detail}.`,
  },
  DUPLICATE_INSTANCE: {
    code: 2001,
    id: "SDF2001",
    rule: "duplicate-instance",
    severity: "error" as const,
    message: (instanceName: string) => `Duplicate CELL instance '${instanceName}' in DELAYFILE.`,
  },
  MISSING_CELLTYPE: {
    code: 2002,
    id: "SDF2002",
    rule: "missing-celltype",
    severity: "error" as const,
    message: (instanceName: string) => `CELL '${instanceName}' is missing a required CELLTYPE declaration.`,
  },
  INVALID_DELAY_TRIPLE: {
    code: 3001,
    id: "SDF3001",
    rule: "invalid-delay-triple",
    severity: "error" as const,
    message: (raw: string, reason: string) => `Invalid delay triple '${raw}': ${reason}.`,
  },
  INVALID_TIMESCALE: {
    code: 3002,
    id: "SDF3002",
    rule: "invalid-timescale",
    severity: "error" as const,
    message: (raw: string) =>
      `Invalid TIMESCALE specification '${raw}'. Expected a positive number with unit (s, ms, us, ns, ps, fs).`,
  },
  NEGATIVE_DELAY: {
    code: 3003,
    id: "SDF3003",
    rule: "negative-delay",
    severity: "warning" as const,
    message: (context: string, value: number) =>
      `Negative path delay (${value}) in '${context}' may cause non-causal timing behavior.`,
  },
  MISSING_TIMESCALE: {
    code: 4001,
    id: "SDF4001",
    rule: "missing-timescale",
    severity: "warning" as const,
    message: () => "DELAYFILE header is missing a TIMESCALE clause; defaulting to 1ns.",
  },
  EMPTY_CELL: {
    code: 4002,
    id: "SDF4002",
    rule: "empty-cell",
    severity: "info" as const,
    message: (instanceName: string) => `CELL '${instanceName}' contains neither DELAY nor TIMINGCHECK blocks.`,
  },
} as const;

export type SdfErrorCodeKey = keyof typeof SdfErrorCode;
