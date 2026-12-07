// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ZenerErrorDefinition {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: (...args: string[]) => string;
}

export const ZenerErrorCode = {
  PARSE_ERROR: {
    code: "Z1001",
    rule: "zener-parse-error",
    severity: "error",
    message: (detail: string): string => `Syntax error in Zener (.zen) source: ${detail}.`,
  },
  UNRESOLVED_LOAD: {
    code: "Z2001",
    rule: "zener-unresolved-load",
    severity: "error",
    message: (target: string): string => `Unable to resolve Zener load/module path '${target}'.`,
  },
  DUPLICATE_COMPONENT: {
    code: "Z2002",
    rule: "zener-duplicate-component",
    severity: "error",
    message: (name: string): string => `Component '${name}' is instantiated more than once in the same module scope.`,
  },
  SANDBOX_BUDGET_EXCEEDED: {
    code: "Z3001",
    rule: "zener-sandbox-budget",
    severity: "error",
    message: (reason: string): string => `Sandboxed Starlark elaboration aborted: ${reason}.`,
  },
  EVALUATION_ERROR: {
    code: "Z3002",
    rule: "zener-eval-error",
    severity: "error",
    message: (detail: string): string => `Zener Starlark evaluation error: ${detail}.`,
  },
  CHECK_FAILED: {
    code: "Z4001",
    rule: "zener-check-failed",
    severity: "error",
    message: (msg: string): string => `Zener design check failed: ${msg}.`,
  },
  DANGLING_NET: {
    code: "Z4002",
    rule: "zener-dangling-net",
    severity: "warning",
    message: (net: string): string => `Net '${net}' is connected to fewer than 2 component pins.`,
  },
  INVALID_PHYSICAL_VALUE: {
    code: "Z4003",
    rule: "zener-invalid-physical-value",
    severity: "warning",
    message: (comp: string, raw: string): string => `Component '${comp}' has unrecognized physical value '${raw}'.`,
  },
} as const;
