// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/simula67` (SIM671001–SIM674002).
 */

export const Simula67ErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "SIM671001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in SIMULA 67 source: ${detail}.`,
  },
  UNBALANCED_BLOCK: {
    code: 1002,
    id: "SIM671002",
    rule: "unbalanced-block",
    severity: "error" as const,
    message: (detail: string) => `Unbalanced BEGIN/END block structure: ${detail}.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "SIM672001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string, scope: string) =>
      `Duplicate ${kind} declaration '${name}' in scope '${scope}'.`,
  },
  UNDEFINED_SYMBOL: {
    code: 2002,
    id: "SIM672002",
    rule: "undefined-symbol",
    severity: "error" as const,
    message: (name: string) => `Identifier '${name}' is not declared in the current SIMULA 67 scope.`,
  },
  UNDEFINED_REF_CLASS: {
    code: 2003,
    id: "SIM672003",
    rule: "undefined-ref-class",
    severity: "error" as const,
    message: (className: string, varName: string) =>
      `REF(${className}) on variable '${varName}' references undeclared class '${className}'.`,
  },
  DISCRETE_OP_OUTSIDE_SIMULATION: {
    code: 3001,
    id: "SIM673001",
    rule: "discrete-op-outside-simulation",
    severity: "error" as const,
    message: (op: string) => `Discrete-event primitive '${op}' requires a SIMULATION block or PROCESS class context.`,
  },
  INVALID_HOLD_DURATION: {
    code: 3002,
    id: "SIM673002",
    rule: "invalid-hold-duration",
    severity: "error" as const,
    message: (raw: string) => `HOLD duration '${raw}' must be a positive time interval (> 0).`,
  },
  INVALID_INSPECT_TARGET: {
    code: 3003,
    id: "SIM673003",
    rule: "invalid-inspect-target",
    severity: "error" as const,
    message: (target: string) => `INSPECT target '${target}' must be declared as a REF(...) reference variable.`,
  },
  INVALID_REF_ASSIGNMENT: {
    code: 3004,
    id: "SIM673004",
    rule: "invalid-ref-assignment",
    severity: "error" as const,
    message: (target: string, op: string, detail: string) => `Invalid assignment '${target} ${op} ...': ${detail}.`,
  },
  UNUSED_DECLARATION: {
    code: 4001,
    id: "SIM674001",
    rule: "unused-declaration",
    severity: "warning" as const,
    message: (name: string, kind: string) => `Declared ${kind} '${name}' is never referenced.`,
  },
  PASSIVATE_OUTSIDE_PROCESS: {
    code: 4002,
    id: "SIM674002",
    rule: "passivate-outside-process",
    severity: "warning" as const,
    message: () => `PASSIVATE called outside a PROCESS class; ensure active coroutine context exists.`,
  },
} as const;

export type Simula67ErrorCodeKey = keyof typeof Simula67ErrorCode;
