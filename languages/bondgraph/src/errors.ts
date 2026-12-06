// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/bondgraph` (BG1001-BG4002).
 */

export const BondgraphErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "BG1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in bond graph model: ${detail}.`,
  },
  DUPLICATE_NODE: {
    code: 2001,
    id: "BG2001",
    rule: "duplicate-node",
    severity: "error" as const,
    message: (name: string) => `Duplicate bond graph element or junction declaration '${name}'.`,
  },
  UNDEFINED_NODE: {
    code: 2002,
    id: "BG2002",
    rule: "undefined-node",
    severity: "error" as const,
    message: (name: string) => `Power bond references undeclared node '${name}'.`,
  },
  DUPLICATE_PARAM: {
    code: 2003,
    id: "BG2003",
    rule: "duplicate-param",
    severity: "error" as const,
    message: (name: string) => `Duplicate parameter or initial condition declaration '${name}'.`,
  },
  INVALID_BOND_TOPOLOGY: {
    code: 3001,
    id: "BG3001",
    rule: "invalid-bond-topology",
    severity: "error" as const,
    message: (detail: string) => `Invalid bond graph topology: ${detail}.`,
  },
  INVALID_PARAMETER_VALUE: {
    code: 3002,
    id: "BG3002",
    rule: "invalid-parameter-value",
    severity: "error" as const,
    message: (name: string, detail: string) => `Invalid parameter value for '${name}': ${detail}.`,
  },
  MISSING_END: {
    code: 4001,
    id: "BG4001",
    rule: "missing-end",
    severity: "warning" as const,
    message: () => "Bond graph model is missing a terminating END statement.",
  },
  DISCONNECTED_NODE: {
    code: 4002,
    id: "BG4002",
    rule: "disconnected-node",
    severity: "warning" as const,
    message: (name: string, kind: string) => `Bond graph ${kind} element '${name}' has no connected power bonds.`,
  },
} as const;

export type BondgraphErrorCodeKey = keyof typeof BondgraphErrorCode;
