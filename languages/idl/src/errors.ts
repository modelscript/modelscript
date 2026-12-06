// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/idl` (IDL1001–IDL4002).
 */

export type IdlSeverity = "error" | "warning" | "info";

export const IdlErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "IDL1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string): string => `Syntax error in IDL source: ${detail}.`,
  },
  UNCLOSED_BLOCK: {
    code: 1002,
    id: "IDL1002",
    rule: "unclosed-block",
    severity: "error" as const,
    message: (kind: string, name: string): string =>
      `Unclosed ${kind} block '${name}' is missing a matching END terminator.`,
  },
  DUPLICATE_ROUTINE: {
    code: 2001,
    id: "IDL2001",
    rule: "duplicate-routine",
    severity: "error" as const,
    message: (kind: string, name: string): string => `Duplicate ${kind.toUpperCase()} definition for '${name}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "IDL2002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string): string =>
      `Variable '${name}' is referenced before being defined or passed as a parameter.`,
  },
  INVALID_ARRAY_ALLOC: {
    code: 3001,
    id: "IDL3001",
    rule: "invalid-array-alloc",
    severity: "error" as const,
    message: (fnName: string, detail: string): string => `Invalid array allocation in ${fnName}(): ${detail}.`,
  },
  DOMAIN_ERROR: {
    code: 3002,
    id: "IDL3002",
    rule: "domain-error",
    severity: "error" as const,
    message: (detail: string): string => `Domain or structural error in IDL routine: ${detail}.`,
  },
  UNUSED_VARIABLE: {
    code: 4001,
    id: "IDL4001",
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string): string => `Assigned variable '${name}' is never referenced, returned, or output.`,
  },
  MISSING_END: {
    code: 4002,
    id: "IDL4002",
    rule: "missing-end",
    severity: "warning" as const,
    message: (): string => `IDL main program is missing a terminating END statement.`,
  },
} as const;

export type IdlErrorCodeKey = keyof typeof IdlErrorCode;
