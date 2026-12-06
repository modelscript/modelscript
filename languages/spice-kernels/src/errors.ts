// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/spice-kernels` (SPK1001–SPK4003).
 */

export const SpiceKernelsErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "SPK1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in SPICE text kernel: ${detail}.`,
  },
  UNTERMINATED_STRING: {
    code: 1002,
    id: "SPK1002",
    rule: "unterminated-string",
    severity: "error" as const,
    message: (detail: string) => `Unterminated string literal in SPICE text kernel: ${detail}.`,
  },
  UNCLOSED_VECTOR: {
    code: 1003,
    id: "SPK1003",
    rule: "unclosed-vector",
    severity: "error" as const,
    message: (key: string) => `Unclosed vector value list '(' for kernel variable '${key}'.`,
  },
  DUPLICATE_ASSIGNMENT: {
    code: 2001,
    id: "SPK2001",
    rule: "duplicate-assignment",
    severity: "error" as const,
    message: (key: string) => `Duplicate '=' assignment for kernel variable '${key}'; use '+=' to append elements.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "SPK2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Undefined SPICE path symbol '${name}' referenced in KERNELS_TO_LOAD.`,
  },
  INVALID_KERNEL_VALUE: {
    code: 3001,
    id: "SPK3001",
    rule: "invalid-kernel-value",
    severity: "error" as const,
    message: (key: string, detail: string) => `Invalid value for kernel variable '${key}': ${detail}.`,
  },
  MISSING_KPL_HEADER: {
    code: 4001,
    id: "SPK4001",
    rule: "missing-kpl-header",
    severity: "warning" as const,
    message: () => "Missing NAIF KPL/<TYPE> architecture header (e.g. KPL/PCK, KPL/FK, KPL/LSK).",
  },
  LONG_VARIABLE_NAME: {
    code: 4002,
    id: "SPK4002",
    rule: "long-variable-name",
    severity: "warning" as const,
    message: (key: string, len: number) =>
      `Kernel variable name '${key}' (${len} chars) exceeds the NAIF 32-character limit.`,
  },
  UNCLOSED_BEGINDATA: {
    code: 4003,
    id: "SPK4003",
    rule: "unclosed-begindata",
    severity: "warning" as const,
    message: () => "SPICE \\begindata section is not terminated by \\begintext.",
  },
} as const;

export type SpiceKernelsErrorCodeKey = keyof typeof SpiceKernelsErrorCode;
