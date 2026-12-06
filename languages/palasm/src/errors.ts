// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic Error Codes for `@modelscript/palasm` (`PAL1001`–`PAL4002`).
 */

export interface PalasmErrorSpec {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: (...args: never[]) => string;
}

export const PalasmErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "PAL1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `PALASM/ABEL syntax error: ${detail}.`,
  },
  DUPLICATE_SYMBOL: {
    code: 2001,
    id: "PAL2001",
    rule: "duplicate-symbol",
    severity: "error" as const,
    message: (name: string, kind: string) => `Duplicate ${kind} declaration for signal '${name}'.`,
  },
  UNDEFINED_SIGNAL: {
    code: 2002,
    id: "PAL2002",
    rule: "undefined-signal",
    severity: "error" as const,
    message: (name: string) => `Signal '${name}' is referenced without a PIN or NODE declaration.`,
  },
  DUPLICATE_PIN_NUMBER: {
    code: 3001,
    id: "PAL3001",
    rule: "duplicate-pin-number",
    severity: "error" as const,
    message: (pinNumber: number, firstSignal: string, secondSignal: string) =>
      `Physical pin ${pinNumber} is assigned to both '${firstSignal}' and '${secondSignal}'.`,
  },
  INVALID_PIN_NUMBER: {
    code: 3002,
    id: "PAL3002",
    rule: "invalid-pin-number",
    severity: "error" as const,
    message: (pinNumber: number, signal: string) =>
      `Invalid physical pin number ${pinNumber} for signal '${signal}' (expected a positive integer).`,
  },
  REGISTERED_COMBINATORIAL_MISMATCH: {
    code: 3003,
    id: "PAL3003",
    rule: "registered-combinatorial-mismatch",
    severity: "warning" as const,
    message: (signal: string) =>
      `Registered assignment ':=' used on '${signal}' which is explicitly declared combinatorial.`,
  },
  MISSING_END: {
    code: 4001,
    id: "PAL4001",
    rule: "missing-end",
    severity: "warning" as const,
    message: (moduleName: string) => `ABEL module '${moduleName}' is missing a terminating END statement.`,
  },
  NO_EQUATIONS: {
    code: 4002,
    id: "PAL4002",
    rule: "no-equations",
    severity: "warning" as const,
    message: () => "PLD design contains no Boolean equations or state transitions.",
  },
} as const;

export type PalasmErrorKey = keyof typeof PalasmErrorCode;
