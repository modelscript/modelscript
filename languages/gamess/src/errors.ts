// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/gamess` (GMS1001–GMS4002).
 */

export type GamessDiagnosticSeverity = "error" | "warning" | "info";

export const GamessErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "GMS1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in GAMESS/MOPAC input deck: ${detail}.`,
  },
  UNCLOSED_GROUP: {
    code: 1002,
    id: "GMS1002",
    rule: "unclosed-group",
    severity: "error" as const,
    message: (groupName: string) => `GAMESS namelist group '${groupName}' is missing a terminating '$END'.`,
  },
  DUPLICATE_PARAMETER: {
    code: 2001,
    id: "GMS2001",
    rule: "duplicate-parameter",
    severity: "error" as const,
    message: (paramName: string, scopeName: string) =>
      `Duplicate parameter or keyword '${paramName}' in '${scopeName}'.`,
  },
  UNKNOWN_ELEMENT: {
    code: 2002,
    id: "GMS2002",
    rule: "unknown-element",
    severity: "error" as const,
    message: (symbol: string) => `Unknown chemical element symbol '${symbol}' in molecular geometry.`,
  },
  INVALID_ELECTRON_STATE: {
    code: 3001,
    id: "GMS3001",
    rule: "invalid-electron-state",
    severity: "error" as const,
    message: (detail: string) => `Invalid electronic charge/multiplicity or geometry state: ${detail}.`,
  },
  INVALID_ZMATRIX_REF: {
    code: 3002,
    id: "GMS3002",
    rule: "invalid-zmatrix-ref",
    severity: "error" as const,
    message: (atomIndex: number, refIndex: number) =>
      `Z-matrix atom #${atomIndex} references invalid prior atom index ${refIndex}.`,
  },
  MISSING_METHOD_KEYWORD: {
    code: 4001,
    id: "GMS4001",
    rule: "missing-method-keyword",
    severity: "warning" as const,
    message: (detail: string) => `Missing quantum chemistry method or control specification: ${detail}.`,
  },
  HIGH_RESOURCE_LIMIT: {
    code: 4002,
    id: "GMS4002",
    rule: "high-resource-limit",
    severity: "warning" as const,
    message: (detail: string) => `Resource or parameter advisory: ${detail}.`,
  },
} as const;

export type GamessErrorCodeKey = keyof typeof GamessErrorCode;
